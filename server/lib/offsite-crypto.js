import crypto from 'node:crypto';
import { createReadStream, createWriteStream, openSync, closeSync, readSync, rmSync, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

/**
 * How an offsite backup is sealed: AES-256-GCM, with a key drawn from the recovery key and a salt
 * of the file's own. The file is: mark, salt, nonce, sealed data, tag. Whoever has the recovery key
 * can open it with nothing but this file; without it nobody can.
 */
const mark = Buffer.from('LLOFFS01');
const saltSize = 16;
const nonceSize = 12;
const tagSize = 16;
const headerSize = mark.length + saltSize + nonceSize;

// 32 letters and digits that cannot be mistaken for one another: 160 bits.
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const keyLength = 32;

export function generateRecoveryKey() {
  const text = [...crypto.randomBytes(keyLength)].map((byte) => alphabet[byte % alphabet.length]).join('');
  return text.match(/.{4}/g).join('-');
}

/** The key as typed, with or without dashes and in any case; null when it cannot be one. */
export function readRecoveryKey(value) {
  const text = String(value ?? '').toUpperCase().replace(/[\s-]/g, '');
  return text.length === keyLength && [...text].every((char) => alphabet.includes(char)) ? text : null;
}

function keyFor(recoveryKey, salt) {
  const text = readRecoveryKey(recoveryKey);
  if (!text) throw new Error('恢复密钥格式不正确：应为 32 位字母和数字');
  return Buffer.from(crypto.hkdfSync('sha256', text, salt, 'leased-line offsite backup', 32));
}

export async function encryptFile(source, target, recoveryKey) {
  const salt = crypto.randomBytes(saltSize);
  const nonce = crypto.randomBytes(nonceSize);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(recoveryKey, salt), nonce);
  const header = Buffer.concat([mark, salt, nonce]);
  cipher.setAAD(header);
  try {
    const out = createWriteStream(target, { mode: 0o600 });
    out.write(header);
    await pipeline(createReadStream(source), cipher, out);
    await appendFile(target, cipher.getAuthTag());
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  }
}

/** Opens a sealed file into `target`, which exists afterwards only if every byte checked out. */
export async function decryptFile(source, target, recoveryKey) {
  const size = statSync(source).size;
  const header = Buffer.alloc(headerSize);
  const tag = Buffer.alloc(tagSize);
  const file = openSync(source, 'r');
  try {
    readSync(file, header, 0, headerSize, 0);
    if (size < headerSize + tagSize || !header.subarray(0, mark.length).equals(mark)) throw new Error('这个文件不是本系统的异地备份');
    readSync(file, tag, 0, tagSize, size - tagSize);
  } finally {
    closeSync(file);
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(recoveryKey, header.subarray(mark.length, mark.length + saltSize)), header.subarray(mark.length + saltSize));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    // `end` is the last byte read; an empty body would have it before `start`.
    const body = size - headerSize - tagSize;
    await pipeline(body > 0 ? createReadStream(source, { start: headerSize, end: headerSize + body - 1 }) : [], decipher, createWriteStream(target, { mode: 0o600 }));
  } catch (error) {
    rmSync(target, { force: true });
    if (/authenticate|auth/i.test(error.message)) throw new Error('恢复密钥不对，或者文件已损坏');
    throw error;
  }
}
