import { readFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { clientAddress, createConnectionGuard } from './client-cert.js';

/**
 * Who may reach the system when it is published on a domain behind one plain reverse proxy
 * (宝塔面板: a site, its certificate and a single proxy to this port, nothing else).
 *
 * With ALLOWED_IPS set, the system itself decides by the visitor's real address
 * (TRUST_PROXY=loopback): the listed addresses get everything; anyone else gets fill links only
 * (served by the fill-only app, limited per address) and a 403 for every other path. Devices on
 * the device certificate port are let through: their certificate is the gate there.
 * Unset, nothing changes.
 */

// What a fill link needs and nothing more: its page, its API and the page's own files.
const fillPaths = /^\/(fill\/[A-Za-z0-9_-]+\/?|api\/fill(\/.*)?|assets\/.*)$/;
const acmePath = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{1,255})$/;

export const outsideLimits = { maxPerIp: 20, perIpPerMinute: 300 };
export const outsideRefusal = '仅允许公司网络访问';

/** Reads "1.2.3.4, 10.0.0.0/24, 2001:db8::/48" into a matcher. A bad entry stops the start. */
export function parseAllowedAddresses(text) {
  const list = new BlockList();
  const entries = String(text || '').split(/[\s,;]+/).filter(Boolean);
  for (const entry of entries) {
    const [address, prefix] = entry.split('/');
    const family = isIP(address);
    if (!family) throw new Error(`ALLOWED_IPS 里的 “${entry}” 不是有效的 IP 地址`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) {
      list.addAddress(address, type);
      continue;
    }
    const bits = Number(prefix);
    if (!/^\d+$/.test(prefix) || bits > (family === 4 ? 32 : 128)) throw new Error(`ALLOWED_IPS 里的 “${entry}” 网段写法不正确`);
    list.addSubnet(address, bits, type);
  }
  return { count: entries.length, allows: (ip) => matches(list, ip) };
}

function matches(list, ip) {
  const plain = String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  const family = isIP(plain);
  if (!family) return false;
  return list.check(plain, family === 4 ? 'ipv4' : 'ipv6');
}

function fromDeviceCertificate(req) {
  return typeof req.socket.getPeerCertificate === 'function' && Boolean(req.socket.getPeerCertificate()?.serialNumber);
}

/**
 * The middleware that goes first on the main app. `fillApp()` is the fill port's app (fill page,
 * fill API, its files, 404 for the rest); `fillPortOn()` says the separate fill port is in use,
 * in which case fill links are answered there only and this app refuses them as before.
 */
export function createAccessControl({ allowedIps = process.env.ALLOWED_IPS, acmeWebroot = process.env.ACME_WEBROOT, fillApp, fillPortOn = () => false, limits = outsideLimits }) {
  const allowed = parseAllowedAddresses(allowedIps);
  const enabled = allowed.count > 0;
  const guard = createConnectionGuard(limits);

  async function serveAcme(token, res) {
    try {
      const body = await readFile(join(acmeWebroot, '.well-known', 'acme-challenge', token));
      res.status(200).type('text/plain').send(body);
    } catch {
      res.status(404).type('text/plain').send('Not found');
    }
  }

  function middleware(req, res, next) {
    // Certificate renewal (Let's Encrypt file check) has to work from anywhere, proxy or not.
    const acme = acmeWebroot && req.method === 'GET' ? acmePath.exec(req.path) : null;
    if (acme) return void serveAcme(acme[1], res);
    if (!enabled || fromDeviceCertificate(req)) return next();

    const ip = clientAddress(req);
    if (allowed.allows(ip)) return next();
    if (!fillPaths.test(req.path) || fillPortOn()) {
      res.status(403).type('text/plain').send(outsideRefusal);
      return;
    }
    if (!guard.admit(ip)) {
      res.status(429).json({ error: '请求太频繁，请稍后再试' });
      return;
    }
    res.once('close', () => guard.release(ip));
    const app = fillApp();
    if (!app) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    app(req, res, next);
  }

  return { enabled, middleware };
}
