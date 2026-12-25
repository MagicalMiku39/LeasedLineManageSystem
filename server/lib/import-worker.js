import { parentPort, workerData } from 'node:worker_threads';
import { db } from './db.js';
import { importExcel } from './import-excel.js';

// One ledger import on a thread of its own, with its own connection to the database: reading the
// workbook and writing its rows takes long enough that everyone else would be kept waiting.
let answer;
try {
  answer = { result: importExcel(workerData.filePath, workerData.fileName, (progress) => parentPort.postMessage({ progress })) };
} catch (error) {
  answer = { error: error.message };
}
db.close();
parentPort.postMessage(answer);
