import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempDir = mkdtempSync(join(tmpdir(), 'ledger-passkey-'));
process.env.LEDGER_DB_PATH = join(tempDir, 'test.db');

const { db } = await import('../server/lib/db.js');
const passkey = await import('../server/lib/passkey.js');
const serverModule = await import('../server/index.js');

const listener = serverModule.app.listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const baseUrl = `http://127.0.0.1:${listener.address().port}`;
const origin = 'https://llms.example.com';
const rpId = 'llms.example.com';

after(async () => {
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

// ---------- a software authenticator ----------

function cborHead(major, length) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  if (length < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(length, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(length, 1); return b;
}

function cbor(value) {
  if (Number.isInteger(value)) return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === 'string') { const b = Buffer.from(value); return Buffer.concat([cborHead(3, b.length), b]); }
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [key, item] of value) parts.push(cbor(key), cbor(item));
    return Buffer.concat(parts);
  }
  throw new Error('unsupported');
}

function makeAuthenticator(kind = 'ec') {
  const pair = kind === 'ed'
    ? crypto.generateKeyPairSync('ed25519')
    : kind === 'rsa'
      ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
      : crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const b = (text) => Buffer.from(text, 'base64url');
  const cose = kind === 'ed'
    ? new Map([[1, 1], [3, -8], [-1, 6], [-2, b(jwk.x)]])
    : kind === 'rsa'
      ? new Map([[1, 3], [3, -257], [-1, b(jwk.n)], [-2, b(jwk.e)]])
      : new Map([[1, 2], [3, -7], [-1, 1], [-2, b(jwk.x)], [-3, b(jwk.y)]]);
  return { kind, privateKey: pair.privateKey, cose, credentialId: crypto.randomBytes(16), counter: 0, userHandle: '' };
}

function authData({ rp = rpId, flags = 0x05, counter = 0, attested = null } = {}) {
  const head = Buffer.alloc(37);
  crypto.createHash('sha256').update(rp).digest().copy(head, 0);
  head[32] = flags | (attested ? 0x40 : 0);
  head.writeUInt32BE(counter, 33);
  if (!attested) return head;
  const length = Buffer.alloc(2);
  length.writeUInt16BE(attested.credentialId.length);
  return Buffer.concat([head, Buffer.alloc(16), length, attested.credentialId, cbor(attested.cose)]);
}

function clientData(type, challenge, pageOrigin = origin) {
  return Buffer.from(JSON.stringify({ type, challenge, origin: pageOrigin, crossOrigin: false }));
}

function create(authenticator, options, { pageOrigin = origin, flags = 0x05 } = {}) {
  const data = authData({ rp: options.publicKey.rp.id, flags, attested: authenticator });
  authenticator.userHandle = options.publicKey.user.id;
  return {
    id: authenticator.credentialId.toString('base64url'),
    response: {
      clientDataJSON: clientData('webauthn.create', options.publicKey.challenge, pageOrigin).toString('base64url'),
      attestationObject: cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]])).toString('base64url'),
      transports: ['internal', 'hybrid']
    }
  };
}

function sign(authenticator, options, { pageOrigin = origin, rp = options.publicKey.rpId, flags = 0x05, counter } = {}) {
  if (counter === undefined) {
    if (authenticator.kind !== 'ed') authenticator.counter += 1;
    counter = authenticator.counter;
  }
  const data = authData({ rp, flags, counter });
  const client = clientData('webauthn.get', options.publicKey.challenge, pageOrigin);
  const signed = Buffer.concat([data, crypto.createHash('sha256').update(client).digest()]);
  const signature = authenticator.kind === 'ed'
    ? crypto.sign(null, signed, authenticator.privateKey)
    : crypto.sign('sha256', signed, authenticator.privateKey);
  return {
    id: authenticator.credentialId.toString('base64url'),
    response: {
      clientDataJSON: client.toString('base64url'),
      authenticatorData: data.toString('base64url'),
      signature: signature.toString('base64url'),
      userHandle: authenticator.userHandle
    }
  };
}

// ---------- HTTP ----------

async function call(path, { method = 'POST', body, cookie = '', pageOrigin = origin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (pageOrigin) headers.Origin = pageOrigin;
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null, cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
}

function totp(secret) {
  db.prepare('UPDATE auth_user SET totp_last_step = NULL').run();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const hmac = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = hmac.at(-1) & 0xf;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

let secret = '';
let session = '';

test('passkeys: the login page offers them only once one exists, and a password login suggests adding one', async () => {
  const setup = await call('/api/auth/setup', { body: { username: 'owner01', password: 'password1' } });
  assert.equal(setup.status, 200);
  secret = setup.data.totpSecret;
  assert.equal((await call('/api/auth/status', { method: 'GET' })).data.passkeys, false);

  const login = await call('/api/auth/login', { body: { username: 'owner01', password: 'password1', code: totp(secret) } });
  assert.equal(login.status, 200);
  assert.equal(login.data.suggestPasskey, true);
  session = login.cookie;

  // On an IP address there is nothing to suggest: browsers refuse passkeys there.
  const byIp = await call('/api/auth/login', { body: { username: 'owner01', password: 'password1', code: totp(secret) }, pageOrigin: 'https://10.0.0.8:3443' });
  assert.equal(byIp.data.suggestPasskey, false);
});

test('passkeys: the relying party is the domain the page is on; IP addresses and plain HTTP fall back to the password', () => {
  const party = (value) => passkey.relyingParty({ headers: value ? { origin: value } : {} });
  assert.deepEqual(party('https://llms.example.com'), { rpId: 'llms.example.com', origin: 'https://llms.example.com' });
  assert.deepEqual(party('https://llms.example.com:8443'), { rpId: 'llms.example.com', origin: 'https://llms.example.com:8443' });
  assert.deepEqual(party('http://localhost:5173'), { rpId: 'localhost', origin: 'http://localhost:5173' });
  assert.match(party('https://10.1.2.3:3443').reason, /IP 地址/);
  assert.match(party('https://[::1]:3443').reason, /IP 地址/);
  assert.match(party('http://llms.example.com').reason, /HTTPS/);
  assert.match(party('').reason, /页面地址/);
  assert.match(party('null').reason, /页面地址/);
  process.env.PASSKEY_RP_ID = 'example.com';
  try {
    assert.equal(party('https://llms.example.com').rpId, 'example.com');
    assert.match(party('https://evil.test').reason, /example\.com/);
  } finally {
    delete process.env.PASSKEY_RP_ID;
  }
});

const phone = makeAuthenticator('ec');

test('passkeys: added right after signing in without a code, later only with one', async () => {
  const listed = await call('/api/auth/passkeys/list', { body: {}, cookie: session });
  assert.equal(listed.data.available, true);
  assert.equal(listed.data.codeRequired, false);
  assert.equal(listed.data.hasPasskeyHere, false);

  assert.equal((await call('/api/auth/passkeys/options', { body: {} })).status, 401, 'signed in only');
  const ipOptions = await call('/api/auth/passkeys/options', { body: {}, cookie: session, pageOrigin: 'https://10.0.0.8:3443' });
  assert.equal(ipOptions.status, 400);

  const options = await call('/api/auth/passkeys/options', { body: {}, cookie: session });
  assert.equal(options.status, 200);
  assert.equal(options.data.publicKey.rp.id, rpId);
  assert.equal(options.data.publicKey.authenticatorSelection.userVerification, 'required');
  assert.equal(options.data.publicKey.authenticatorSelection.residentKey, 'required');

  // An answer made for another page is refused, and uses up the challenge.
  const wrongPage = await call('/api/auth/passkeys', { body: { name: 'x', credential: create(phone, options.data, { pageOrigin: 'https://evil.test' }) }, cookie: session });
  assert.equal(wrongPage.status, 400);
  const replay = await call('/api/auth/passkeys', { body: { name: 'x', credential: create(phone, options.data) }, cookie: session });
  assert.equal(replay.status, 400);
  assert.match(replay.data.error, /超时/);

  const again = await call('/api/auth/passkeys/options', { body: {}, cookie: session });
  const noVerify = await call('/api/auth/passkeys', { body: { credential: create(phone, again.data, { flags: 0x01 }) }, cookie: session });
  assert.equal(noVerify.status, 400, 'fingerprint, face or PIN is required');

  const third = await call('/api/auth/passkeys/options', { body: {}, cookie: session });
  const added = await call('/api/auth/passkeys', { body: { name: '  我的手机\u0007 ', credential: create(phone, third.data) }, cookie: session });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.name, '我的手机');
  assert.equal(added.data.rpId, rpId);

  const status = await call('/api/auth/status', { method: 'GET' });
  assert.equal(status.data.passkeys, true);
  const after = await call('/api/auth/passkeys/list', { body: {}, cookie: session });
  assert.equal(after.data.items.length, 1);
  assert.equal(after.data.hasPasskeyHere, true);
  const fourth = await call('/api/auth/passkeys/options', { body: {}, cookie: session });
  assert.equal(fourth.data.publicKey.excludeCredentials[0].id, phone.credentialId.toString('base64url'));

  // Ten minutes after signing in, adding one asks for the authenticator code.
  db.prepare("UPDATE auth_session SET created_at = ?").run(new Date(Date.now() - passkey.freshLoginMs - 1000).toISOString());
  const stale = await call('/api/auth/passkeys/list', { body: {}, cookie: session });
  assert.equal(stale.data.codeRequired, true);
  const noCode = await call('/api/auth/passkeys/options', { body: {}, cookie: session });
  assert.equal(noCode.status, 400);
  assert.equal(noCode.data.codeRequired, true);
  const badCode = await call('/api/auth/passkeys/options', { body: { code: '000000' }, cookie: session });
  assert.equal(badCode.status, 403);
  const withCode = await call('/api/auth/passkeys/options', { body: { code: totp(secret) }, cookie: session });
  assert.equal(withCode.status, 200);
});

test('passkeys: sign in with no account name; wrong page, missing verification, replays and copies are refused', async () => {
  const options = async (pageOrigin = origin) => (await call('/api/auth/passkey/login-options', { body: {}, pageOrigin })).data;
  const login = (body, pageOrigin = origin) => call('/api/auth/passkey/login', { body, pageOrigin });

  const ip = await options('https://10.0.0.8:3443');
  assert.equal(ip.available, false);

  const first = await options();
  assert.equal(first.available, true);
  assert.deepEqual(first.publicKey.allowCredentials, []);
  const ok = await login(sign(phone, first));
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.user.username, 'owner01');
  assert.match(ok.cookie, /^ledger_session=/);
  const me = await call('/api/auth/status', { method: 'GET', cookie: ok.cookie });
  assert.equal(me.data.user.username, 'owner01');

  const replayed = await login(sign(phone, first));
  assert.equal(replayed.status, 401, 'a challenge answers once');

  const other = await options();
  assert.equal((await login(sign(phone, other, { pageOrigin: 'https://evil.test' }))).status, 401);
  assert.equal((await login(sign(phone, await options(), { rp: 'evil.test' }))).status, 401);
  assert.equal((await login(sign(phone, await options(), { flags: 0x01 }))).status, 401);
  const unknown = makeAuthenticator('ec');
  const stranger = await login(sign(unknown, await options()));
  assert.equal(stranger.status, 401);
  assert.match(stranger.data.error, /改用账号密码/);

  // Five failures from one address lock it (checked on its own below); start the count again.
  db.prepare('DELETE FROM auth_attempt').run();
  const forged = sign(phone, await options());
  forged.response.signature = sign(unknown, await options()).response.signature;
  assert.equal((await login(forged)).status, 401);

  const copied = await login(sign(phone, await options(), { counter: 1 }));
  assert.equal(copied.status, 401, 'a counter going backwards means a copied key');

  const events = db.prepare("SELECT event, detail FROM security_log WHERE event IN ('login_success', 'passkey_failed', 'passkey_added') ORDER BY id").all();
  assert.ok(events.some((row) => row.event === 'login_success' && /通行密钥：我的手机/.test(row.detail)));
  assert.ok(events.some((row) => row.event === 'passkey_added'));
  assert.ok(events.filter((row) => row.event === 'passkey_failed').length >= 5);
});

test('passkeys: failed passkey logins lock that source for 15 minutes like passwords do', async () => {
  const source = 'ip:203.0.113.9';
  const bad = () => passkey.loginWithPasskey({ id: 'nope', response: {} }, source);
  for (let attempt = 0; attempt < 5; attempt += 1) assert.throws(bad, { status: 401 });
  assert.throws(bad, { status: 429 });
  // Other sources are not affected.
  const options = passkey.loginOptions({ headers: { origin } });
  assert.equal(passkey.loginWithPasskey(sign(phone, options), 'ip:198.51.100.1').user.username, 'owner01');
});

test('passkeys: Ed25519 and RSA keys work too, and a removed passkey no longer signs in', async () => {
  db.prepare('DELETE FROM auth_attempt').run();
  for (const kind of ['ed', 'rsa']) {
    const key = makeAuthenticator(kind);
    const options = await call('/api/auth/passkeys/options', { body: { code: totp(secret) }, cookie: session });
    const added = await call('/api/auth/passkeys', { body: { name: '', credential: create(key, options.data) }, cookie: session });
    assert.equal(added.status, 200, JSON.stringify(added.data));
    assert.match(added.data.name, /^通行密钥 \d+$/);
    const login = await call('/api/auth/passkey/login-options', { body: {} });
    assert.equal((await call('/api/auth/passkey/login', { body: sign(key, login.data) })).status, 200, kind);
  }

  const listed = await call('/api/auth/passkeys/list', { body: {}, cookie: session });
  const target = listed.data.items.find((item) => item.name === '我的手机');
  assert.equal((await call(`/api/auth/passkeys/${target.id}`, { method: 'DELETE' })).status, 401);
  assert.equal((await call(`/api/auth/passkeys/${target.id}`, { method: 'DELETE', cookie: session })).status, 200);
  assert.equal((await call(`/api/auth/passkeys/${target.id}`, { method: 'DELETE', cookie: session })).status, 404);
  const login = await call('/api/auth/passkey/login-options', { body: {} });
  assert.equal((await call('/api/auth/passkey/login', { body: sign(phone, login.data) })).status, 401);
});

test('passkeys: the CBOR reader refuses malformed input instead of looping or overreading', () => {
  assert.throws(() => passkey.decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])), /truncated/);
  assert.throws(() => passkey.decodeCbor(Buffer.from([0x9f])), /indefinite/);
  assert.throws(() => passkey.decodeCbor(Buffer.alloc(40, 0x81)), /deep/);
  assert.deepEqual(passkey.decodeCbor(Buffer.from([0x82, 0x01, 0x20])).value, [1, -1]);
});
