import { jsonBody, requestJson } from './api.js';

// 通行密钥 in the browser: turns the server's options into WebAuthn calls and the answers back
// into JSON. Binary fields travel as base64url.

function toBuffer(value) {
  const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)).buffer;
}

function toBase64url(buffer) {
  if (!buffer) return null;
  let text = '';
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Whether this page can use passkeys at all: a browser that has them, on a domain over HTTPS. */
export function passkeySupported() {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) return false;
  if (!window.isSecureContext) return false;
  const host = window.location.hostname;
  return !ipv4.test(host) && !host.includes(':') && !host.startsWith('[');
}

/** A readable sentence for a failed or cancelled WebAuthn call. */
export function passkeyErrorMessage(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError') return '已取消，或者等待超时。可以再试一次，也可以改用账号密码登录。';
  if (name === 'InvalidStateError') return '这台设备上已经有本系统的通行密钥了。';
  if (name === 'SecurityError') return '当前网址不能使用通行密钥。请用域名并通过受信任的 HTTPS 证书访问。';
  if (name === 'NotSupportedError') return '这台设备或浏览器不支持通行密钥。';
  if (name === 'AbortError') return '操作已取消。';
  return error?.message || '通行密钥操作失败';
}

/** Signs in with any passkey of this system that the device holds; answers { user }. */
export async function signInWithPasskey() {
  const options = await requestJson('/auth/passkey/login-options', jsonBody('POST', {}));
  if (!options.available) throw new Error(options.reason || '当前网址不能使用通行密钥');
  const { publicKey } = options;
  const credential = await navigator.credentials.get({
    publicKey: {
      ...publicKey,
      challenge: toBuffer(publicKey.challenge),
      allowCredentials: []
    }
  });
  const { response } = credential;
  return requestJson('/auth/passkey/login', jsonBody('POST', {
    id: credential.id,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
      userHandle: toBase64url(response.userHandle)
    }
  }));
}

/** Creates a passkey on this device for the signed-in account. `code` only when asked for. */
export async function addPasskey({ name = '', code = '' } = {}) {
  const { publicKey } = await requestJson('/auth/passkeys/options', jsonBody('POST', { code }));
  const credential = await navigator.credentials.create({
    publicKey: {
      ...publicKey,
      challenge: toBuffer(publicKey.challenge),
      user: { ...publicKey.user, id: toBuffer(publicKey.user.id) },
      excludeCredentials: (publicKey.excludeCredentials || []).map((item) => ({ ...item, id: toBuffer(item.id) }))
    }
  });
  const { response } = credential;
  return requestJson('/auth/passkeys', jsonBody('POST', {
    name,
    credential: {
      id: credential.id,
      response: {
        clientDataJSON: toBase64url(response.clientDataJSON),
        attestationObject: toBase64url(response.attestationObject),
        transports: typeof response.getTransports === 'function' ? response.getTransports() : []
      }
    }
  }));
}

/** A default name for a passkey made on this device. */
export function deviceName() {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (/iPhone/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent)) return 'iPad';
  if (/Android/.test(agent)) return 'Android 手机';
  if (/Macintosh/.test(agent)) return 'Mac';
  if (/Windows/.test(agent)) return 'Windows 电脑';
  return '';
}

const skipKey = 'ledger-passkey-offer-skipped';
const skipDays = 30;

/** Whether "以后再说" was chosen on this device recently. */
export function offerSkipped() {
  try {
    const at = Number(localStorage.getItem(skipKey));
    return Number.isFinite(at) && Date.now() - at < skipDays * 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
}

export function skipOffer() {
  try {
    localStorage.setItem(skipKey, String(Date.now()));
  } catch {
    // Without storage the offer simply comes back next time.
  }
}
