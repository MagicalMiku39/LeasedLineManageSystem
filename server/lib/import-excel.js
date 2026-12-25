import XLSX from './xlsx.js';
import { db, makeBatchId, nowIso } from './db.js';
import { excelFieldMap, excelHeaders } from './field-map.js';
import {
  beijingYear,
  changeRecorder,
  computeYearNet,
  diffLine,
  importChangeSummary,
  previousFinishedBatchId,
  saveImportSummary
} from './ledger-changes.js';

const dbColumns = Object.values(excelFieldMap);

export function normalizeValue(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ');
  const text = String(value).trim();
  return text === '' ? null : text;
}

export function normalizeAmount(value) {
  const normalized = normalizeValue(value);
  if (normalized === null) return null;
  const number = Number(String(normalized).replace(/,/g, ''));
  return Number.isFinite(number) ? number : null;
}

export function rowToRecord(row) {
  const record = {};
  for (const [header, column] of Object.entries(excelFieldMap)) {
    record[column] = normalizeValue(row[header]);
  }
  record.total_arrears = normalizeAmount(row['总欠费']);
  record.package_fee = normalizeAmount(row['活动套餐资费']);
  record.ledger_status = record.product_status_name || null;
  return record;
}

export function validateHeaders(headers) {
  const missing = excelHeaders.filter((header) => !headers.includes(header));
  if (missing.length > 0) {
    throw new Error(`Excel 缺少必要字段：${missing.join('、')}`);
  }
}

function createInsertStatement() {
  const columns = [...dbColumns, 'ledger_status', 'import_batch_id', 'created_at', 'updated_at'];
  const placeholders = columns.map(() => '?').join(', ');
  return {
    columns,
    statement: db.prepare(`INSERT INTO leased_line (${columns.join(', ')}) VALUES (${placeholders})`)
  };
}

function createUpdateStatement() {
  const columns = [...dbColumns, 'ledger_status', 'import_batch_id', 'updated_at'];
  const assignments = columns
    .map((column) => (column === 'package_fee'
      ? `${column} = COALESCE(?, ${column})`
      : `${column} = ?`))
    .join(', ');
  return {
    columns,
    statement: db.prepare(`UPDATE leased_line SET ${assignments} WHERE id = ?`)
  };
}

const reportEvery = 500;

/** `onProgress` hears which step it is at and, while writing, how many rows are done. */
export function importExcel(filePath, fileName, onProgress = () => {}) {
  onProgress({ stage: 'reading' });
  const workbook = XLSX.readFile(filePath, { cellDates: true });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  validateHeaders(headers);

  const batchId = makeBatchId();
  const startedAt = nowIso();
  let successRows = 0;
  let failedRows = 0;
  let updatedRows = 0;

  db.prepare(
    `INSERT INTO import_batch
      (id, file_name, sheet_name, total_rows, imported_at, status, message)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(batchId, fileName, sheetName, rows.length, startedAt, 'running', '导入中');

  // The first import has nothing to compare against: it only sets the starting point.
  const previousBatchId = previousFinishedBatchId(batchId);
  const year = beijingYear();
  const netBefore = computeYearNet(db, year);
  const recordChange = changeRecorder(batchId, startedAt);

  const findExisting = db.prepare(
    `SELECT * FROM leased_line WHERE group_product_code = ? AND group_product_code IS NOT NULL AND group_product_code <> ''`
  );
  const insert = createInsertStatement();
  const update = createUpdateStatement();
  const log = db.prepare(
    `INSERT INTO import_row_log (batch_id, row_number, result, message, related_line_id)
     VALUES (?, ?, ?, ?, ?)`
  );

  // Taken for writing at once: another connection's change in between would otherwise end it.
  db.exec('BEGIN IMMEDIATE');
  try {
    rows.forEach((row, index) => {
      if (index % reportEvery === 0) onProgress({ stage: 'writing', done: index, total: rows.length });
      const excelRowNumber = index + 2;
      try {
        const record = rowToRecord(row);
        const existing = record.group_product_code ? findExisting.get(record.group_product_code) : null;
        const timestamp = nowIso();

        if (existing) {
          const current = { ...existing, ...record, id: existing.id };
          for (const change of diffLine(existing, record)) recordChange(current, change);
          if (previousBatchId && existing.import_batch_id !== previousBatchId) {
            recordChange(current, { type: 'restored', note: '上次导入的报表里没有这条，这次又出现了' });
          }
          const values = update.columns.map((column) => {
            if (column === 'import_batch_id') return batchId;
            if (column === 'updated_at') return timestamp;
            return record[column] ?? null;
          });
          update.statement.run(...values, existing.id);
          updatedRows += 1;
          log.run(batchId, excelRowNumber, 'updated', '已更新已有记录', existing.id);
        } else {
          const values = insert.columns.map((column) => {
            if (column === 'import_batch_id') return batchId;
            if (column === 'created_at' || column === 'updated_at') return timestamp;
            return record[column] ?? null;
          });
          const result = insert.statement.run(...values);
          successRows += 1;
          log.run(batchId, excelRowNumber, 'success', '已新增记录', Number(result.lastInsertRowid));
          if (previousBatchId) {
            recordChange({ ...record, id: Number(result.lastInsertRowid) }, {
              type: 'added',
              note: record.product_status_name ? `状态 ${record.product_status_name}` : ''
            });
          }
        }
      } catch (error) {
        failedRows += 1;
        log.run(batchId, excelRowNumber, 'failed', error.message, null);
      }
    });
    onProgress({ stage: 'finishing' });
    // In the previous report but not this one. The line itself stays as it was.
    if (previousBatchId) {
      const absent = db.prepare(
        `SELECT id, group_product_code, group_name, manager_name, product_status_name FROM leased_line
         WHERE import_batch_id = ? AND group_product_code IS NOT NULL AND group_product_code <> ''`
      ).all(previousBatchId);
      for (const line of absent) {
        recordChange(line, { type: 'missing', note: `这次的报表里没有这条，台账仍保留原状态${line.product_status_name ? ` ${line.product_status_name}` : ''}` });
      }
    }
    saveImportSummary({ batchId, year, netBefore, netAfter: computeYearNet(db, year), baseline: !previousBatchId });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.prepare('UPDATE import_batch SET status = ?, message = ? WHERE id = ?').run('failed', error.message, batchId);
    throw error;
  }

  db.prepare(
    `UPDATE import_batch
     SET success_rows = ?, failed_rows = ?, updated_rows = ?, status = ?, message = ?
     WHERE id = ?`
  ).run(successRows, failedRows, updatedRows, 'finished', '导入完成', batchId);

  return {
    batchId,
    sheetName,
    totalRows: rows.length,
    successRows,
    failedRows,
    updatedRows,
    changes: importChangeSummary(batchId)
  };
}
