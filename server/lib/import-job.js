import { Worker } from 'node:worker_threads';

const keepMs = 60 * 1000;
const idPattern = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Ledger imports in the background, one at a time, with how far each has come. Reading goes on as
 * usual meanwhile (the database keeps showing the state before the import until it is done);
 * changes wait their turn in `gate`, so nothing is written in between.
 */
export function createImportJobs({ start = (workerData) => new Worker(new URL('./import-worker.js', import.meta.url), { workerData }) } = {}) {
  let last = Promise.resolve();
  let active = 0;
  const progress = new Map();

  function report(id, value) {
    if (idPattern.test(String(id || ''))) progress.set(id, value);
  }
  function finished(id) {
    if (progress.has(id)) setTimeout(() => progress.delete(id), keepMs).unref();
  }

  function work(id, filePath, fileName) {
    return new Promise((resolve, reject) => {
      const worker = start({ filePath, fileName });
      worker.on('message', (message) => {
        if (message.progress) report(id, message.progress);
        else if (message.error !== undefined) reject(new Error(message.error));
        else resolve(message.result);
      });
      worker.on('error', reject);
      worker.on('exit', () => reject(new Error('导入意外中断，请重试')));
    });
  }

  /** `before` (the backup) and the import itself, after any import already under way. */
  function run({ id, filePath, fileName, before }) {
    active += 1;
    const turn = last.then(async () => {
      report(id, { stage: 'backup' });
      await before?.();
      report(id, { stage: 'reading' });
      return work(id, filePath, fileName);
    }).finally(() => { active -= 1; finished(id); });
    last = turn.catch(() => {});
    return turn;
  }

  /** Lets reading through and holds changes back until the imports are done. */
  function gate(req, _res, next) {
    if (!active || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.originalUrl.split('?')[0] === '/api/import') next();
    else last.then(() => next());
  }

  return { run, gate, progress: (id) => progress.get(id) ?? null };
}
