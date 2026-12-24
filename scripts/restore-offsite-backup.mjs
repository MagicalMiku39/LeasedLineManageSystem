// Opens an offsite backup with the recovery key, on any machine with Node 24 and this project:
//   node scripts/restore-offsite-backup.mjs 备份文件.db.gz.enc [输出文件.db]
// It only writes the output file; putting it in place of a database is left to a person.
import { createReadStream, createWriteStream, existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { decryptFile } from '../server/lib/offsite-crypto.js';

const [source, target = 'ledger-restored.db'] = process.argv.slice(2);

async function main() {
  if (!source) throw new Error('用法：node scripts/restore-offsite-backup.mjs 备份文件.db.gz.enc [输出文件.db]');
  if (!existsSync(source)) throw new Error(`找不到文件：${resolve(source)}`);
  if (existsSync(target)) throw new Error(`输出文件已存在，不会覆盖：${resolve(target)}`);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const key = await input.question('恢复密钥：');
  input.close();
  const packed = `${target}.gz.tmp`;
  try {
    await decryptFile(source, packed, key);
    await pipeline(createReadStream(packed), createGunzip(), createWriteStream(target, { mode: 0o600 }));
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  } finally {
    rmSync(packed, { force: true });
  }
  const copy = new DatabaseSync(target, { readOnly: true });
  const ok = Object.values(copy.prepare('PRAGMA quick_check(1)').get())[0] === 'ok';
  const lines = copy.prepare('SELECT COUNT(*) AS n FROM leased_line').get().n;
  const last = copy.prepare("SELECT MAX(imported_at) AS at FROM import_batch WHERE status = 'finished'").get().at;
  copy.close();
  if (!ok) throw new Error('数据库检查没有通过，请换一份备份');
  console.log(`已还原：${resolve(target)}`);
  console.log(`台账专线 ${lines} 条，最近一次台账导入 ${last ?? '无'}`);
  console.log('停止服务后，用它替换 data/ledger.db，并删除 ledger.db-wal 和 ledger.db-shm，再启动服务。');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
