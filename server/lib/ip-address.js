import { isIP, isIPv4, isIPv6 } from 'node:net';

/**
 * IP settings kept by hand on a line. Each cleaner takes what was typed and returns
 * { value } (tidied, or null when empty) or { error } naming what is wrong.
 */
const blank = (raw) => String(raw ?? '').trim() === '';
const items = (raw) => String(raw ?? '').trim().split(/[\s,，;；、]+/).filter(Boolean);

// One or more addresses, each optionally with a prefix length (10.1.1.1/30, 240e:1::1/64).
export function cleanAddresses(raw, version) {
  if (blank(raw)) return { value: null };
  if (String(raw).length > 500) return { error: `IPv${version} 地址不能超过 500 字` };
  const valid = version === 4 ? isIPv4 : isIPv6;
  const maxPrefix = version === 4 ? 32 : 128;
  const list = items(raw);
  for (const item of list) {
    const [address, prefix, extra] = item.split('/');
    const prefixOk = prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= maxPrefix);
    if (extra !== undefined || !valid(address) || !prefixOk) return { error: `“${item}”不是有效的 IPv${version} 地址` };
  }
  return { value: [...new Set(list)].join('、') };
}

// One address, no prefix: a gateway.
function cleanSingle(raw, version, label) {
  if (blank(raw)) return { value: null };
  const value = String(raw).trim();
  const valid = version === 4 ? isIPv4 : isIPv6;
  return valid(value) ? { value } : { error: `${label}“${value}”不是有效的 IPv${version} 地址` };
}

const maskFromBits = (bits) => [0, 1, 2, 3].map((index) => {
  const left = Math.max(0, Math.min(8, bits - index * 8));
  return (0xff << (8 - left)) & 0xff;
}).join('.');

/**
 * IPv4 mask, typed as 255.255.255.252, /30 or 30. Kept as the dotted mask; a dotted mask must
 * be a run of ones then zeros.
 */
export function cleanIPv4Mask(raw) {
  if (blank(raw)) return { value: null };
  const value = String(raw).trim().replace(/^\//, '');
  if (/^\d{1,2}$/.test(value)) {
    const bits = Number(value);
    return bits <= 32 ? { value: maskFromBits(bits) } : { error: `子网掩码位数“${value}”应在 0 到 32 之间` };
  }
  if (!isIPv4(value)) return { error: `“${String(raw).trim()}”不是有效的子网掩码` };
  const binary = value.split('.').map((part) => Number(part).toString(2).padStart(8, '0')).join('');
  return /^1*0*$/.test(binary) ? { value } : { error: `“${value}”不是有效的子网掩码` };
}

// IPv6 prefix length, typed as 64 or /64, kept as the number.
export function cleanIPv6Prefix(raw) {
  if (blank(raw)) return { value: null };
  const value = String(raw).trim().replace(/^\//, '');
  return /^\d{1,3}$/.test(value) && Number(value) <= 128 ? { value: String(Number(value)) } : { error: `IPv6 前缀长度“${String(raw).trim()}”应在 0 到 128 之间` };
}

// DNS servers: one or more addresses of either version.
export function cleanDns(raw) {
  if (blank(raw)) return { value: null };
  if (String(raw).length > 300) return { error: 'DNS 不能超过 300 字' };
  const list = items(raw);
  const wrong = list.find((item) => !isIP(item));
  return wrong ? { error: `DNS“${wrong}”不是有效的 IP 地址` } : { value: [...new Set(list)].join('、') };
}

/** Each hand-kept IP field and how what is typed into it is checked. */
export const ipFields = {
  ipv4_address: (raw) => cleanAddresses(raw, 4),
  ipv4_mask: cleanIPv4Mask,
  ipv4_gateway: (raw) => cleanSingle(raw, 4, 'IPv4 网关'),
  ipv6_address: (raw) => cleanAddresses(raw, 6),
  ipv6_prefix: cleanIPv6Prefix,
  ipv6_gateway: (raw) => cleanSingle(raw, 6, 'IPv6 网关'),
  dns_servers: cleanDns
};
export const ipFieldNames = Object.keys(ipFields);
