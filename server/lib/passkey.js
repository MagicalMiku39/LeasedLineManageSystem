import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { db, nowIso } from './db.js';
import { assertNotLocked, attemptKey, clearFailures, currentSession, recordFailure, startSession, verifyUserCode } from './auth.js';
import { logSecurityEvent } from './security-log.js';

/**
 * 通行密钥 (WebAuthn passkeys). A passkey is a key pair kept by the phone, the computer or the
 * password manager; signing in proves the private key with a fingerprint, face or device PIN, so
 * it stands in for the password and the authenticator code together.
 *
 * The relying party is the address the page was opened at: a passkey made on llms.example.com
 * works there only. Browsers refuse passkeys on bare IP addresses and on pages whose certificate
 * they do not trust, so on https://IP:3443 the page falls back to the password, as before.
 */

const challengeMs = 5 * 60 * 1000;
const maxPendingChallenges = 2000;
// Adding a passkey right after signing in with password and code needs no second code.
export const freshLoginMs = 10 * 60 * 1000;
const maxPasskeysPerUser = 20;
const rpName = '专线台账管理系统';
const supportedAlgorithms = [-7, -8, -257];

db.exec(`
CREATE TABLE IF NOT EXISTS auth_passkey (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  algorithm INTEGER NOT NULL,
  rp_id TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  FOREIGN KEY(user_id) REFERENCES auth_user(id)
);
`);

if (!db.prepare("SELECT 1 FROM pragma_table_info('auth_user') WHERE name = 'webauthn_id'").get()) {
  db.exec('ALTER TABLE auth_user ADD COLUMN webauthn_id TEXT');
}

export class PasskeyError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------- relying party ----------

function isLocalName(hostname) {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

/**
 * Who the passkey belongs to, from the page's own address (the Origin header a browser always
 * sends with a POST). Answers { rpId, origin } or { reason } when passkeys cannot work here.
 * PASSKEY_RP_ID pins the domain when set.
 */
export function relyingParty(req) {
  const header = String(req.headers.origin || '');
  let url;
  try {
    url = new URL(header);
  } catch {
    return { reason: '浏览器没有提供页面地址，无法使用通行密钥' };
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(hostname)) return { reason: '用 IP 地址打开时不能使用通行密钥，请用域名访问' };
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalName(hostname))) {
    return { reason: '只有 HTTPS 页面才能使用通行密钥' };
  }
  const pinned = String(process.env.PASSKEY_RP_ID || '').trim().toLowerCase();
  if (pinned && hostname !== pinned && !hostname.endsWith(`.${pinned}`)) {
    return { reason: `通行密钥只能在 ${pinned} 上使用` };
  }
  return { rpId: pinned || hostname, origin: url.origin };
}

// ---------- challenges ----------

const pending = new Map();

function issueChallenge(entry) {
  const now = Date.now();
  for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
  while (pending.size >= maxPendingChallenges) pending.delete(pending.keys().next().value);
  const challenge = crypto.randomBytes(32).toString('base64url');
  pending.set(challenge, { ...entry, expires: now + challengeMs });
  return challenge;
}

// Each challenge answers once: a replayed response finds nothing.
function takeChallenge(challenge, purpose) {
  const entry = pending.get(challenge);
  pending.delete(challenge);
  if (!entry || entry.purpose !== purpose || entry.expires <= Date.now()) return null;
  return entry;
}

// ---------- CBOR (only what authenticators send: definite lengths) ----------

export function decodeCbor(bytes, start = 0) {
  const view = Buffer.from(bytes);
  let offset = start;

  function length(info) {
    if (info < 24) return info;
    if (info === 24) return view.readUInt8(offset++);
    if (info === 25) { const value = view.readUInt16BE(offset); offset += 2; return value; }
    if (info === 26) { const value = view.readUInt32BE(offset); offset += 4; return value; }
    if (info === 27) {
      const value = view.readBigUInt64BE(offset);
      offset += 8;
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR number too large');
      return Number(value);
    }
    throw new Error('CBOR indefinite length not supported');
  }

  function item(depth) {
    if (depth > 16) throw new Error('CBOR nested too deep');
    if (offset >= view.length) throw new Error('CBOR truncated');
    const initial = view.readUInt8(offset++);
    const major = initial >> 5;
    const info = initial & 0x1f;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22 || info === 23) return null;
      if (info === 25) { const value = view.readUInt16BE(offset); offset += 2; return value; }
      if (info === 26) { const value = view.readFloatBE(offset); offset += 4; return value; }
      if (info === 27) { const value = view.readDoubleBE(offset); offset += 8; return value; }
      throw new Error('CBOR simple value not supported');
    }
    const size = length(info);
    if (major === 0) return size;
    if (major === 1) return -1 - size;
    if (major === 2 || major === 3) {
      if (offset + size > view.length) throw new Error('CBOR truncated');
      const chunk = view.subarray(offset, offset + size);
      offset += size;
      return major === 2 ? Buffer.from(chunk) : chunk.toString('utf8');
    }
    if (major === 4) {
      const list = [];
      for (let index = 0; index < size; index += 1) list.push(item(depth + 1));
      return list;
    }
    if (major === 5) {
      const map = new Map();
      for (let index = 0; index < size; index += 1) {
        const key = item(depth + 1);
        map.set(key, item(depth + 1));
      }
      return map;
    }
    if (major === 6) return item(depth + 1);
    throw new Error('CBOR type not supported');
  }

  const value = item(0);
  return { value, end: offset };
}

// ---------- authenticator data and keys ----------

const flagUserPresent = 0x01;
const flagUserVerified = 0x04;
const flagAttested = 0x40;

function parseAuthenticatorData(buffer) {
  if (buffer.length < 37) throw new PasskeyError('通行密钥数据不完整');
  const result = {
    rpIdHash: buffer.subarray(0, 32),
    flags: buffer[32],
    signCount: buffer.readUInt32BE(33)
  };
  if (result.flags & flagAttested) {
    if (buffer.length < 55) throw new PasskeyError('通行密钥数据不完整');
    const idLength = buffer.readUInt16BE(53);
    const idEnd = 55 + idLength;
    if (buffer.length < idEnd) throw new PasskeyError('通行密钥数据不完整');
    result.credentialId = buffer.subarray(55, idEnd);
    result.publicKey = decodeCbor(buffer, idEnd).value;
  }
  return result;
}

/** A COSE public key from the authenticator as a Node key and its algorithm. */
export function coseToKey(cose) {
  if (!(cose instanceof Map)) throw new PasskeyError('通行密钥公钥格式不正确');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const b64 = (value) => Buffer.from(value).toString('base64url');
  let jwk;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    jwk = { kty: 'EC', crv: 'P-256', x: b64(cose.get(-2)), y: b64(cose.get(-3)) };
  } else if (kty === 1 && alg === -8 && cose.get(-1) === 6) {
    jwk = { kty: 'OKP', crv: 'Ed25519', x: b64(cose.get(-2)) };
  } else if (kty === 3 && alg === -257) {
    jwk = { kty: 'RSA', n: b64(cose.get(-1)), e: b64(cose.get(-2)) };
  } else {
    throw new PasskeyError('不支持这种通行密钥的签名算法');
  }
  try {
    return { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), algorithm: alg };
  } catch {
    throw new PasskeyError('通行密钥公钥格式不正确');
  }
}

function verifySignature(algorithm, publicKeyDer, data, signature) {
  const key = crypto.createPublicKey({ key: Buffer.from(publicKeyDer, 'base64'), format: 'der', type: 'spki' });
  try {
    if (algorithm === -8) return crypto.verify(null, data, key, signature);
    if (algorithm === -7) return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature);
    if (algorithm === -257) return crypto.verify('sha256', data, key, signature);
  } catch {
    return false;
  }
  return false;
}

function bytes(value, what) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(value) || value.length > 16384) {
    throw new PasskeyError(`通行密钥数据不完整（${what}）`);
  }
  return Buffer.from(value, 'base64url');
}

function readClientData(encoded, type, purpose) {
  const raw = bytes(encoded, 'clientDataJSON');
  let data;
  try {
    data = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new PasskeyError('通行密钥数据不完整');
  }
  if (data?.type !== type) throw new PasskeyError('通行密钥数据不正确');
  const entry = takeChallenge(String(data.challenge || ''), purpose);
  if (!entry) throw new PasskeyError('操作已超时，请重试', 400);
  if (data.origin !== entry.origin || data.crossOrigin === true) throw new PasskeyError('页面地址不符，请从系统自己的网址操作');
  return { raw, entry };
}

function userHandle(userId) {
  const row = db.prepare('SELECT webauthn_id FROM auth_user WHERE id = ?').get(userId);
  if (row?.webauthn_id) return row.webauthn_id;
  const handle = crypto.randomBytes(32).toString('base64url');
  db.prepare('UPDATE auth_user SET webauthn_id = ? WHERE id = ? AND webauthn_id IS NULL').run(handle, userId);
  return db.prepare('SELECT webauthn_id FROM auth_user WHERE id = ?').get(userId).webauthn_id;
}

function cleanName(value, userId) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  if (name) return name;
  const count = db.prepare('SELECT COUNT(*) AS count FROM auth_passkey WHERE user_id = ?').get(userId).count;
  return `通行密钥 ${count + 1}`;
}

// ---------- public API ----------

/** Whether any passkey exists, so the login page can offer it first. */
export function passkeyStatus() {
  return { passkeys: db.prepare('SELECT COUNT(*) AS count FROM auth_passkey').get().count > 0 };
}

/** Options for navigator.credentials.get on the login page. No account name is needed. */
export function loginOptions(req) {
  const party = relyingParty(req);
  if (!party.rpId) return { available: false, reason: party.reason };
  const challenge = issueChallenge({ purpose: 'login', rpId: party.rpId, origin: party.origin });
  return {
    available: true,
    publicKey: { challenge, rpId: party.rpId, timeout: challengeMs, userVerification: 'required', allowCredentials: [] }
  };
}

/** Checks a signed login challenge and opens a session. Counted against the source's lockout. */
export function loginWithPasskey(body, source = '') {
  const key = attemptKey('passkey', source);
  assertNotLocked(key);
  const fail = (message, detail) => {
    const locked = recordFailure(key);
    logSecurityEvent('passkey_failed', { username: detail.username || '', source, detail: detail.reason });
    if (locked) logSecurityEvent('login_locked', { username: detail.username || '', source, detail: '通行密钥连续失败 5 次，锁定 15 分钟' });
    throw new PasskeyError(message, 401);
  };
  const response = body?.response || {};
  let client;
  try {
    client = readClientData(response.clientDataJSON, 'webauthn.get', 'login');
  } catch (error) {
    fail(error.message, { reason: error.message });
  }
  const credentialId = String(body?.id || '');
  const stored = db.prepare(
    `SELECT p.*, u.username, u.webauthn_id FROM auth_passkey p JOIN auth_user u ON u.id = p.user_id WHERE p.credential_id = ?`
  ).get(credentialId);
  if (!stored) fail('这个通行密钥已删除或不属于本系统，请改用账号密码登录', { reason: '未知的通行密钥' });
  if (stored.rp_id !== client.entry.rpId) fail('这个通行密钥是在其他网址创建的', { username: stored.username, reason: `创建于 ${stored.rp_id}` });

  let authData;
  let signature;
  try {
    authData = bytes(response.authenticatorData, 'authenticatorData');
    signature = bytes(response.signature, 'signature');
  } catch (error) {
    fail(error.message, { username: stored.username, reason: '数据不完整' });
  }
  let parsed;
  try {
    parsed = parseAuthenticatorData(authData);
  } catch {
    fail('通行密钥数据不完整', { username: stored.username, reason: '数据不完整' });
  }
  const expectedHash = crypto.createHash('sha256').update(stored.rp_id).digest();
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedHash)) fail('通行密钥数据不正确', { username: stored.username, reason: '网址校验不符' });
  if (!(parsed.flags & flagUserPresent) || !(parsed.flags & flagUserVerified)) {
    fail('需要在设备上验证指纹、面容或锁屏密码', { username: stored.username, reason: '未验证用户' });
  }
  if (response.userHandle && response.userHandle !== stored.webauthn_id) fail('通行密钥数据不正确', { username: stored.username, reason: '账号不符' });

  const signed = Buffer.concat([authData, crypto.createHash('sha256').update(client.raw).digest()]);
  if (!verifySignature(stored.algorithm, stored.public_key, signed, signature)) fail('通行密钥签名不正确', { username: stored.username, reason: '签名错误' });

  // A counter that goes backwards means the key was copied; synced passkeys always send 0.
  if ((parsed.signCount > 0 || stored.sign_count > 0) && parsed.signCount <= stored.sign_count) {
    fail('这个通行密钥可能被复制过，已拒绝。请改用账号密码登录后删除它', { username: stored.username, reason: '计数器回退' });
  }

  clearFailures(key);
  db.prepare('UPDATE auth_passkey SET sign_count = ?, last_used_at = ? WHERE id = ?').run(parsed.signCount, nowIso(), stored.id);
  logSecurityEvent('login_success', { username: stored.username, source, detail: `通行密钥：${stored.name}` });
  return startSession({ id: stored.user_id, username: stored.username });
}

/** After a password login: whether to offer adding a passkey for this address. */
export function shouldSuggestPasskey(userId, req) {
  const party = relyingParty(req);
  if (!party.rpId) return false;
  return !db.prepare('SELECT 1 FROM auth_passkey WHERE user_id = ? AND rp_id = ?').get(userId, party.rpId);
}

function signedInSession(req) {
  const session = currentSession(req);
  if (!session) throw new PasskeyError('未登录', 401);
  return session;
}

function isFresh(session) {
  return Date.now() - new Date(session.startedAt).getTime() < freshLoginMs;
}

/** The signed-in account's passkeys, and what adding one here would need. */
export function listPasskeys(req) {
  const session = signedInSession(req);
  const party = relyingParty(req);
  const items = db.prepare(
    'SELECT id, name, rp_id, created_at, last_used_at FROM auth_passkey WHERE user_id = ? ORDER BY id'
  ).all(session.userId).map((row) => ({ id: row.id, name: row.name, rpId: row.rp_id, createdAt: row.created_at, lastUsedAt: row.last_used_at }));
  return {
    items,
    available: Boolean(party.rpId),
    reason: party.reason || '',
    rpId: party.rpId || '',
    codeRequired: !isFresh(session),
    hasPasskeyHere: Boolean(party.rpId) && items.some((item) => item.rpId === party.rpId)
  };
}

/**
 * Options for navigator.credentials.create. Within ten minutes of signing in nothing more is
 * asked; later the authenticator code is, so a session left open cannot quietly add a key.
 */
export function registerOptions(req, { code } = {}, source = '') {
  const session = signedInSession(req);
  const party = relyingParty(req);
  if (!party.rpId) throw new PasskeyError(party.reason);
  if (!isFresh(session)) {
    if (!String(code || '').trim()) throw Object.assign(new PasskeyError('请输入 Google Authenticator 验证码'), { codeRequired: true });
    if (!verifyUserCode(session.username, code, source)) throw new PasskeyError('验证码错误', 403);
  }
  const existing = db.prepare('SELECT credential_id, transports FROM auth_passkey WHERE user_id = ? AND rp_id = ?').all(session.userId, party.rpId);
  if (db.prepare('SELECT COUNT(*) AS count FROM auth_passkey WHERE user_id = ?').get(session.userId).count >= maxPasskeysPerUser) {
    throw new PasskeyError(`最多保存 ${maxPasskeysPerUser} 个通行密钥，请先删除不用的`);
  }
  const challenge = issueChallenge({ purpose: 'register', rpId: party.rpId, origin: party.origin, userId: session.userId });
  return {
    publicKey: {
      challenge,
      rp: { id: party.rpId, name: rpName },
      user: { id: userHandle(session.userId), name: session.username, displayName: session.username },
      pubKeyCredParams: supportedAlgorithms.map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      timeout: challengeMs,
      excludeCredentials: existing.map((row) => ({
        type: 'public-key',
        id: row.credential_id,
        ...(row.transports ? { transports: JSON.parse(row.transports) } : {})
      }))
    }
  };
}

/** Saves a new passkey from navigator.credentials.create's answer. */
export function registerPasskey(req, body, source = '') {
  const session = signedInSession(req);
  const credential = body?.credential || {};
  const response = credential.response || {};
  const { entry } = readClientData(response.clientDataJSON, 'webauthn.create', 'register');
  if (entry.userId !== session.userId) throw new PasskeyError('登录状态已变化，请重试');

  let attestation;
  try {
    attestation = decodeCbor(bytes(response.attestationObject, 'attestationObject')).value;
  } catch (error) {
    throw error instanceof PasskeyError ? error : new PasskeyError('通行密钥数据不完整');
  }
  const authData = attestation instanceof Map ? attestation.get('authData') : null;
  if (!Buffer.isBuffer(authData)) throw new PasskeyError('通行密钥数据不完整');
  let parsed;
  try {
    parsed = parseAuthenticatorData(authData);
  } catch (error) {
    throw error instanceof PasskeyError ? error : new PasskeyError('通行密钥数据不完整');
  }
  const expectedHash = crypto.createHash('sha256').update(entry.rpId).digest();
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedHash)) throw new PasskeyError('通行密钥数据不正确');
  if (!(parsed.flags & flagUserPresent) || !(parsed.flags & flagUserVerified)) throw new PasskeyError('需要在设备上验证指纹、面容或锁屏密码');
  if (!parsed.credentialId || !parsed.publicKey) throw new PasskeyError('通行密钥数据不完整');
  const credentialId = parsed.credentialId.toString('base64url');
  if (credential.id && credential.id !== credentialId) throw new PasskeyError('通行密钥数据不正确');

  const { key, algorithm } = coseToKey(parsed.publicKey);
  const publicKey = key.export({ format: 'der', type: 'spki' }).toString('base64');
  if (db.prepare('SELECT 1 FROM auth_passkey WHERE credential_id = ?').get(credentialId)) throw new PasskeyError('这个通行密钥已经添加过');
  const transports = Array.isArray(response.transports)
    ? response.transports.filter((item) => typeof item === 'string' && /^[a-z-]{1,20}$/.test(item)).slice(0, 8)
    : [];
  const name = cleanName(body?.name, session.userId);
  const result = db.prepare(
    `INSERT INTO auth_passkey (user_id, credential_id, public_key, algorithm, rp_id, sign_count, transports, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(session.userId, credentialId, publicKey, algorithm, entry.rpId, parsed.signCount, transports.length ? JSON.stringify(transports) : null, name, nowIso());
  logSecurityEvent('passkey_added', { username: session.username, source, detail: `${name}（${entry.rpId}）` });
  return { id: Number(result.lastInsertRowid), name, rpId: entry.rpId };
}

/** Removes one of the signed-in account's passkeys. */
export function removePasskey(req, id, source = '') {
  const session = signedInSession(req);
  const row = db.prepare('SELECT id, name FROM auth_passkey WHERE id = ? AND user_id = ?').get(Number(id), session.userId);
  if (!row) throw new PasskeyError('通行密钥不存在', 404);
  db.prepare('DELETE FROM auth_passkey WHERE id = ?').run(row.id);
  logSecurityEvent('passkey_removed', { username: session.username, source, detail: row.name });
  return { ok: true };
}
