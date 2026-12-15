import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createAccessControl, outsideRefusal, parseAllowedAddresses } from '../server/lib/access-control.js';

// A stand-in for the system: the main app answers "main", the fill-only app answers "fill".
async function serve(options) {
  const fillApp = express();
  fillApp.use((req, res) => res.status(200).send(`fill ${req.path}`));
  const app = express();
  const access = createAccessControl({ fillApp: () => fillApp, ...options });
  app.use(access.middleware);
  app.use((req, res) => res.status(200).send(`main ${req.path}`));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  // Every request arrives from this machine, as from the reverse proxy, which names the visitor.
  const visit = async (path, visitor) => {
    const response = await fetch(`${base}${path}`, { headers: visitor ? { 'X-Real-IP': visitor } : {} });
    return [response.status, await response.text()];
  };
  return { visit, base, close: () => new Promise((resolve) => server.close(resolve)), access };
}

function withTrustProxy(run) {
  return async () => {
    const before = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = 'loopback';
    try {
      await run();
    } finally {
      if (before === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = before;
    }
  };
}

test('ALLOWED_IPS takes addresses and ranges, IPv4 and IPv6, and refuses anything else', () => {
  const allowed = parseAllowedAddresses('203.0.113.7, 198.51.100.0/24;2001:db8::/48');
  assert.equal(allowed.allows('203.0.113.7'), true);
  assert.equal(allowed.allows('::ffff:203.0.113.7'), true);
  assert.equal(allowed.allows('198.51.100.200'), true);
  assert.equal(allowed.allows('2001:db8::1'), true);
  assert.equal(allowed.allows('203.0.113.8'), false);
  assert.equal(allowed.allows('198.51.101.1'), false);
  assert.equal(allowed.allows(''), false);
  assert.throws(() => parseAllowedAddresses('203.0.113.300'), /不是有效的 IP 地址/);
  assert.throws(() => parseAllowedAddresses('198.51.100.0/33'), /网段写法不正确/);
  assert.equal(parseAllowedAddresses('').count, 0);
});

test('company addresses get the system, everyone else fill links only', withTrustProxy(async () => {
  const { visit, close } = await serve({ allowedIps: '203.0.113.7', acmeWebroot: '' });
  try {
    assert.deepEqual(await visit('/api/ledger', '203.0.113.7'), [200, 'main /api/ledger']);
    assert.deepEqual(await visit('/fill/abcDEF_1', '203.0.113.7'), [200, 'main /fill/abcDEF_1'], 'the company uses the system as before');
    for (const path of ['/', '/api/auth/status', '/api/ledger', '/api/settings/fill-port', '/fill', '/fill/abc/../../api/ledger', '/index.html']) {
      assert.deepEqual(await visit(path, '198.51.100.9'), [403, outsideRefusal], path);
    }
    assert.deepEqual(await visit('/fill/abcDEF_1', '198.51.100.9'), [200, 'fill /fill/abcDEF_1']);
    assert.deepEqual(await visit('/api/fill/abcDEF_1/lines/3', '198.51.100.9'), [200, 'fill /api/fill/abcDEF_1/lines/3']);
    assert.deepEqual(await visit('/assets/index-abc.js', '198.51.100.9'), [200, 'fill /assets/index-abc.js']);
    // Without the proxy's header the address is this machine, which is not on the list.
    assert.deepEqual(await visit('/api/ledger'), [403, outsideRefusal]);
  } finally {
    await close();
  }
}));

test('outside visitors are limited per real address; the company is not', withTrustProxy(async () => {
  const { visit, close } = await serve({ allowedIps: '203.0.113.7', acmeWebroot: '', limits: { maxPerIp: 20, perIpPerMinute: 3 } });
  try {
    const first = [];
    for (let i = 0; i < 4; i += 1) first.push((await visit('/api/fill/x', '198.51.100.9'))[0]);
    assert.deepEqual(first, [200, 200, 200, 429]);
    assert.equal((await visit('/api/fill/x', '198.51.100.10'))[0], 200, 'another visitor has their own allowance');
    for (let i = 0; i < 5; i += 1) assert.equal((await visit('/assets/a.js', '203.0.113.7'))[0], 200);
  } finally {
    await close();
  }
}));

test('with the separate fill port on, fill links are refused here', withTrustProxy(async () => {
  const { visit, close } = await serve({ allowedIps: '203.0.113.7', acmeWebroot: '', fillPortOn: () => true });
  try {
    assert.deepEqual(await visit('/fill/abcDEF_1', '198.51.100.9'), [403, outsideRefusal]);
  } finally {
    await close();
  }
}));

test('certificate renewal files are served to anyone, and nothing else from that folder', withTrustProxy(async () => {
  const webroot = mkdtempSync(join(tmpdir(), 'acme-'));
  mkdirSync(join(webroot, '.well-known', 'acme-challenge'), { recursive: true });
  writeFileSync(join(webroot, '.well-known', 'acme-challenge', 'tok_EN-1'), 'tok_EN-1.thumbprint');
  writeFileSync(join(webroot, 'secret.txt'), 'no');
  const { visit, close } = await serve({ allowedIps: '203.0.113.7', acmeWebroot: webroot });
  try {
    assert.deepEqual(await visit('/.well-known/acme-challenge/tok_EN-1', '198.51.100.9'), [200, 'tok_EN-1.thumbprint']);
    assert.equal((await visit('/.well-known/acme-challenge/missing', '198.51.100.9'))[0], 404);
    assert.equal((await visit('/.well-known/acme-challenge/..%2F..%2Fsecret.txt', '198.51.100.9'))[0], 403);
    assert.equal((await visit('/secret.txt', '198.51.100.9'))[0], 403);
  } finally {
    await close();
    rmSync(webroot, { recursive: true, force: true });
  }
}));

test('without ALLOWED_IPS nothing changes, and device certificates pass on their own', withTrustProxy(async () => {
  const open = await serve({ allowedIps: '', acmeWebroot: '' });
  try {
    assert.deepEqual(await open.visit('/api/ledger', '198.51.100.9'), [200, 'main /api/ledger']);
  } finally {
    await open.close();
  }
  const { middleware } = createAccessControl({ allowedIps: '203.0.113.7', acmeWebroot: '', fillApp: () => null });
  let passed = false;
  const fromPhone = { method: 'GET', path: '/api/ledger', headers: {}, socket: { remoteAddress: '198.51.100.9', getPeerCertificate: () => ({ serialNumber: 'AB01' }) } };
  middleware(fromPhone, {}, () => { passed = true; });
  assert.equal(passed, true);
}));

test('behind Cloudflare the company is recognised, and a forged header from outside is not', async () => {
  const before = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = 'cloudflare';
  const { base, close } = await serve({ allowedIps: '203.0.113.7', acmeWebroot: '' });
  const visit = async (path, headers) => {
    const response = await fetch(`${base}${path}`, { headers });
    return [response.status, await response.text()];
  };
  try {
    assert.deepEqual(await visit('/api/ledger', { 'X-Real-IP': '172.70.1.1', 'CF-Connecting-IP': '203.0.113.7' }), [200, 'main /api/ledger']);
    assert.deepEqual(await visit('/api/ledger', { 'X-Real-IP': '172.70.1.1', 'CF-Connecting-IP': '198.51.100.9' }), [403, outsideRefusal]);
    assert.deepEqual(await visit('/fill/abcDEF_1', { 'X-Real-IP': '172.70.1.1', 'CF-Connecting-IP': '198.51.100.9' }), [200, 'fill /fill/abcDEF_1']);
    // Someone going straight to the server with a made-up header stays an outsider.
    assert.deepEqual(await visit('/api/ledger', { 'X-Real-IP': '198.51.100.9', 'CF-Connecting-IP': '203.0.113.7' }), [403, outsideRefusal]);
  } finally {
    await close();
    if (before === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = before;
  }
});
