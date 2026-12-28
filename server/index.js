import express from 'express';
import multer from 'multer';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { db, dbPath, nowIso } from './lib/db.js';
import { createBackupRouter, createBackupService } from './lib/backup.js';
import { editableFields } from './lib/field-map.js';
import { ipFields } from './lib/ip-address.js';
import { compressAssets, compressJson } from './lib/compress.js';
import { createMonthlyReport } from './lib/monthly-report.js';
import { createImportJobs } from './lib/import-job.js';
import { lastImportAt, listBatchChanges, listLineChanges } from './lib/ledger-changes.js';
import {
  addedStatuses,
  billableStatuses,
  cancelledStatuses,
  kpiProductNames,
  kpiProductSqlList,
  normalStatus,
  stoppedStatus,
  stoppingStatus
} from './lib/ledger-rules.js';
import XLSX from './lib/xlsx.js';
import { createRevenueRouter } from './lib/revenue.js';
import { createWarningsRouter } from './lib/warnings.js';
import { createArrearsRouter } from './lib/arrears.js';
import { createContractsRouter } from './lib/contracts.js';
import { createKpiRouter } from './lib/kpi.js';
import { createPreferencesRouter } from './lib/preferences.js';
import { createStrategicRouter } from './lib/strategic.js';
import { createGroupsRouter, markStrategic } from './lib/groups.js';
import { createShareService } from './lib/share.js';
import { createExtensionRouter } from './lib/extension.js';
import { createFillPort, securityHeaders } from './lib/fill-port.js';
import { createAccessControl } from './lib/access-control.js';
import { createWorkbenchRouter } from './lib/workbench.js';
import { createZeroBillingRouter } from './lib/zero-billing.js';
import { clientCertPaths, createClientCertListener, requestSource } from './lib/client-cert.js';
import { readClientCertSettings } from './lib/client-cert-admin.js';
import { createClientCertRouter } from './lib/client-cert-router.js';
import { logSecurityEvent, securityLogHandler, securitySummaryHandler } from './lib/security-log.js';
import { createOffsiteRouter, createOffsiteService } from './lib/offsite.js';
import { createPageRoutes } from './lib/pages.js';
import {
  authStatus,
  changePassword,
  currentUser,
  loginAuth,
  logoutAuth,
  requireAuth,
  setupAuth,
  sessionKey,
  verifyUserCode
} from './lib/auth.js';
import {
  listPasskeys,
  loginOptions as passkeyLoginOptions,
  loginWithPasskey,
  passkeyStatus,
  registerOptions as passkeyRegisterOptions,
  registerPasskey,
  removePasskey,
  shouldSuggestPasskey
} from './lib/passkey.js';

const app = express();
const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || '0.0.0.0';
const httpsKeyFile = process.env.HTTPS_KEY_FILE || '';
const httpsCertFile = process.env.HTTPS_CERT_FILE || '';
const httpsPfxFile = process.env.HTTPS_PFX_FILE || '';
const httpsPfxPassphrase = process.env.HTTPS_PFX_PASSPHRASE || '';
const httpsEnabled = Boolean(httpsPfxFile || (httpsKeyFile && httpsCertFile));
const uploadDir = join(process.cwd(), 'uploads');
const distDir = join(process.cwd(), 'dist');

if (httpsEnabled && process.env.AUTH_COOKIE_SECURE === undefined) {
  process.env.AUTH_COOKIE_SECURE = 'true';
}

mkdirSync(uploadDir, { recursive: true });
// Ledger uploads from before they were deleted after import: multer's 32-hex-digit temporary
// names at the top of uploads/ (the revenue archive lives in its own folder and is kept).
for (const entry of readdirSync(uploadDir, { withFileTypes: true })) {
  if (entry.isFile() && /^[0-9a-f]{32}$/.test(entry.name)) rmSync(join(uploadDir, entry.name), { force: true });
}

/**
 * 台账状态 follows the report's 产品状态 and is no longer edited by hand. A line an earlier hand
 * edit left apart is brought back in line once, at start-up, with an entry in its change log.
 */
export function syncLedgerStatus(database = db) {
  const apart = database.prepare('SELECT id, ledger_status, product_status_name FROM leased_line WHERE ledger_status IS NOT product_status_name').all();
  if (!apart.length) return 0;
  const at = nowIso();
  const update = database.prepare('UPDATE leased_line SET ledger_status = ?, updated_at = ? WHERE id = ?');
  const log = database.prepare(`INSERT INTO change_log (leased_line_id, field_name, old_value, new_value, changed_by, change_source)
    VALUES (?, 'ledger_status', ?, ?, '系统', 'system')`);
  database.exec('BEGIN IMMEDIATE');
  try {
    for (const line of apart) {
      update.run(line.product_status_name, at, line.id);
      log.run(line.id, line.ledger_status, line.product_status_name);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return apart.length;
}
const resynced = syncLedgerStatus();
if (resynced) console.log(`台账状态 brought back to the report status on ${resynced} line(s)`);
const backups = createBackupService({ db, dbPath });
// Its connection, keys and recovery key live beside the database, never in it: a backup must not
// carry the key that opens it.
const offsite = createOffsiteService({ backups, dir: process.env.OFFSITE_DIR || join(dirname(dbPath), 'offsite') });

// Ledger imports run beside the service, so the pages stay usable meanwhile.
const imports = createImportJobs();
const maxLedgerUploadMb = 32;
const upload = multer({ dest: uploadDir, limits: { fileSize: maxLedgerUploadMb * 1024 * 1024, files: 1 } });

// Answers an upload the server refuses in the same JSON form as every other import error.
function receiveLedgerFile(req, res, next) {
  upload.single('file')(req, res, (error) => {
    if (!error) {
      next();
      return;
    }
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? `文件不能超过 ${maxLedgerUploadMb} MB` : `文件上传失败：${error.message}` });
  });
}

// This system is only ever used from its own pages: no other site may call it or frame it,
// and its pages load nothing from anywhere else.
app.disable('x-powered-by');
app.use((_req, res, next) => {
  for (const [name, value] of Object.entries(securityHeaders(httpsEnabled))) res.setHeader(name, value);
  next();
});
// Published on a domain behind one reverse proxy: company addresses get the system, everyone else
// only fill links (ALLOWED_IPS, see 部署说明 section 13). Without ALLOWED_IPS nothing changes.
const accessControl = createAccessControl({
  fillApp: () => fillPort.app(),
  fillPortOn: () => fillPort.readSettings().enabled
});
// Fill links on the system address open from anywhere: outsiders are let through to them (ALLOWED_IPS),
// or the domain is public behind Cloudflare and who gets in is decided there (Cloudflare Access).
const systemOpenOutside = () => accessControl.enabled || process.env.TRUST_PROXY === 'cloudflare';
app.use(accessControl.middleware);
app.use(imports.gate);
app.use(express.json({ limit: '2mb' }));
app.use(compressJson());

app.get('/api/auth/status', (req, res) => {
  res.json({ ...authStatus(), ...passkeyStatus(), user: currentUser(req) });
});

app.post('/api/auth/setup', (req, res) => {
  try {
    res.json(setupAuth(req.body || {}));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const result = loginAuth(req.body || {}, requestSource(req));
    res.setHeader('Set-Cookie', result.cookie);
    res.json({ user: result.user, suggestPasskey: shouldSuggestPasskey(result.userId, req) });
  } catch (error) {
    if (error.status) console.warn(`Login locked from ${requestSource(req)}`);
    res.status(error.status || 401).json({ error: error.message });
  }
});

// 通行密钥: signing in needs no account name, the passkey says whose it is.
app.post('/api/auth/passkey/login-options', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(passkeyLoginOptions(req));
});

app.post('/api/auth/passkey/login', (req, res) => {
  try {
    const result = loginWithPasskey(req.body || {}, requestSource(req));
    res.setHeader('Set-Cookie', result.cookie);
    res.json({ user: result.user });
  } catch (error) {
    if (error.status === 429) console.warn(`Passkey login locked from ${requestSource(req)}`);
    res.status(error.status || 401).json({ error: error.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  logoutAuth(req, res);
  res.json({ ok: true });
});

// A fill link carries its token in the address: keep it out of the Referer sent to other sites.
app.use(['/fill', '/api/fill'], (_req, res, next) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// The optional outside port that serves fill links and nothing else.
const fillPort = createFillPort({ db, distDir, secure: () => httpsEnabled, gate: imports.gate });

// While the separate fill port is on, fill links are answered there and nowhere else: this app
// (the main port, and the device certificate port that serves the same app) stops serving them.
const fillOnlyOnFillPortMessage = '填报链接只能通过填报地址打开';
app.use(['/fill', '/api/fill'], (_req, res, next) => {
  if (!fillPort.readSettings().enabled) return next();
  res.status(404).json({ error: fillOnlyOnFillPortMessage });
});

// Fill links are reached with their token alone, so they sit in front of the login check.
const shareService = createShareService({
  db,
  linkBase: fillPort.linkBase,
  openOutside: systemOpenOutside,
  currentUser,
  updateLine,
  kpi: () => kpiRouter,
  extensions: () => extensionRouter.service,
  productTypes: kpiProductNames,
  logEvent: logSecurityEvent
});
app.use('/api/fill', shareService.publicRouter);
fillPort.attach(shareService.publicRouter);

app.use('/api', requireAuth);
app.use('/api/settings/fill-port', fillPort.createRouter({
  currentUser,
  verifyCode: verifyUserCode,
  logEvent: logSecurityEvent,
  otherPorts: () => [readClientCertSettings(clientCertFiles).port],
  openOutside: systemOpenOutside
}));
app.use('/api/share-links', shareService.adminRouter);

const passkeyRoute = (handler) => (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(handler(req));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message, ...(error.codeRequired ? { codeRequired: true } : {}) });
  }
};
// POST so the browser sends Origin, which tells the address the passkeys are for.
app.post('/api/auth/passkeys/list', passkeyRoute((req) => listPasskeys(req)));
app.post('/api/auth/passkeys/options', passkeyRoute((req) => passkeyRegisterOptions(req, req.body || {}, requestSource(req))));
app.post('/api/auth/passkeys', passkeyRoute((req) => registerPasskey(req, req.body || {}, requestSource(req))));
app.delete('/api/auth/passkeys/:id', passkeyRoute((req) => removePasskey(req, req.params.id, requestSource(req))));

app.post('/api/auth/password', (req, res) => {
  try {
    res.json(changePassword(req, req.body || {}, requestSource(req)));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
  }
});

export function numberOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const amountFields = new Set([
  'actual_monthly_fee',
  'actual_yearly_fee',
  'one_time_fee'
]);
const amountLabels = { actual_monthly_fee: '实际月资费', actual_yearly_fee: '实际年资费', one_time_fee: '单次出账费用' };

/**
 * An amount typed by hand: 1200, 1,200, 1200元 or ¥1200. Anything else is refused with a reason,
 * never saved as empty: an amount the server cannot read used to wipe the one already there.
 */
export function parseAmount(value, label = '金额') {
  if (value === undefined || value === null) return { value: null };
  const typed = String(value).trim();
  const text = typed.replace(/^[¥￥]\s*/, '').replace(/\s*元$/, '').replace(/[,，\s]/g, '');
  if (text === '') return { value: null };
  if (!/^-?\d+(\.\d+)?$/.test(text)) return { error: `${label}“${typed}”不是有效的金额` };
  const number = Number(text);
  if (number < 0) return { error: `${label}不能为负数` };
  return { value: Math.round(number * 100) / 100 };
}

// What the change log keeps for a value: text as written, so 1200 reads 1200 and not 1200.0.
const logText = (value) => (value === null || value === undefined ? null : String(value));

const originalLedgerColumns = [
  'group_code',
  'group_name',
  'node_code',
  'node_name',
  'region_name',
  'group_product_code',
  'group_user_name',
  'group_product_account_id',
  'payment_method',
  'payment_method_name',
  'product_name',
  'product_category',
  'start_time',
  'end_time',
  'status_time',
  'product_status',
  'product_status_name',
  'is_group_tagged',
  'group_level',
  'industry_code_1',
  'industry_name_1',
  'industry_code_2',
  'industry_name_2',
  'manager_job_no',
  'manager_name',
  'total_arrears',
  'source_created_time',
  'last_month_status',
  'two_months_ago_status',
  'bandwidth',
  'is_zero_billing_recent_6m',
  'package_code',
  'package_name',
  'package_fee',
  'package_effective_time',
  'package_expire_time',
  'a_end_address',
  'z_end_address'
];

const manualLedgerColumns = [
  'actual_monthly_fee',
  'actual_yearly_fee',
  'one_time_fee',
  'one_time_fee_name',
  'one_time_fee_billing_month',
  'contract_no',
  'contract_start_date',
  'contract_end_date',
  'renewal_status',
  'renewal_reminder_date',
  'customer_contact',
  'customer_phone',
  'operation_owner',
  'business_owner',
  'project_name',
  'ledger_status',
  'remark',
  'ipv4_address',
  'ipv4_mask',
  'ipv4_gateway',
  'ipv6_address',
  'ipv6_prefix',
  'ipv6_gateway',
  'dns_servers',
  'updated_at'
];

const ledgerSortableColumns = new Set([...originalLedgerColumns, ...manualLedgerColumns]);

export function ledgerOrderBy(query) {
  const sortBy = ledgerSortableColumns.has(query.sortBy) ? query.sortBy : 'updated_at';
  const direction = query.sortDirection === 'asc' ? 'ASC' : 'DESC';
  const expression = sortBy === 'ledger_status'
    ? "COALESCE(NULLIF(ledger_status, ''), product_status_name)"
    : sortBy;

  return {
    sortBy,
    sortDirection: direction.toLowerCase(),
    sql: `ORDER BY CASE WHEN ${expression} IS NULL OR TRIM(CAST(${expression} AS TEXT)) = '' THEN 1 ELSE 0 END ASC, ${expression} ${direction}, id DESC`
  };
}

export function isKpiMode(query) {
  return String(query.kpiMode ?? '1') !== '0';
}

export function leasedLineSource(query) {
  return isKpiMode(query)
    ? `(SELECT * FROM leased_line WHERE product_name IN (${kpiProductSqlList}))`
    : 'leased_line';
}

export function monthRange(month) {
  const candidate = String(month || '').slice(0, 7);
  const normalized = /^\d{4}-(0[1-9]|1[0-2])$/.test(candidate)
    ? candidate
    : new Date().toISOString().slice(0, 7);
  const monthStart = `${normalized}-01`;
  const year = Number(normalized.slice(0, 4));
  const monthNumber = Number(normalized.slice(5, 7));
  const nextYear = monthNumber === 12 ? year + 1 : year;
  const nextMonthNumber = monthNumber === 12 ? 1 : monthNumber + 1;
  return {
    month: normalized,
    monthStart,
    nextMonthStart: `${nextYear}-${String(nextMonthNumber).padStart(2, '0')}-01`
  };
}

function currentShanghaiPeriod() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date());
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const currentMonth = Number(parts.find((part) => part.type === 'month')?.value);
  const quarter = Math.floor((currentMonth - 1) / 3) + 1;
  const quarterStartMonth = (quarter - 1) * 3 + 1;
  const nextQuarterMonth = quarterStartMonth + 3;
  const quarterStart = `${year}-${String(quarterStartMonth).padStart(2, '0')}-01`;
  const nextQuarterStart = nextQuarterMonth > 12
    ? `${year + 1}-01-01`
    : `${year}-${String(nextQuarterMonth).padStart(2, '0')}-01`;
  return {
    year,
    quarter,
    yearStart: `${year}-01-01`,
    nextYearStart: `${year + 1}-01-01`,
    quarterStart,
    nextQuarterStart
  };
}

export function periodFromMonth(month) {
  const { month: normalized, monthStart, nextMonthStart } = monthRange(month);
  const year = Number(normalized.slice(0, 4));
  const currentMonth = Number(normalized.slice(5, 7));
  const quarter = Math.floor((currentMonth - 1) / 3) + 1;
  const quarterStartMonth = (quarter - 1) * 3 + 1;
  const nextQuarterMonth = quarterStartMonth + 3;
  const quarterStart = `${year}-${String(quarterStartMonth).padStart(2, '0')}-01`;
  const nextQuarterStart = nextQuarterMonth > 12
    ? `${year + 1}-01-01`
    : `${year}-${String(nextQuarterMonth).padStart(2, '0')}-01`;
  return {
    month: normalized,
    year,
    quarter,
    monthStart,
    nextMonthStart,
    quarterStart,
    nextQuarterStart,
    yearStart: `${year}-01-01`,
    nextYearStart: `${year + 1}-01-01`
  };
}

export function repairMojibake(value) {
  if (typeof value !== 'string' || !/[\u00c0-\u00ff]/.test(value)) return value;
  const windows1252Bytes = new Map([
    [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
    [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
    [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
    [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
    [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
    [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f]
  ]);
  const bytes = [...value].map((char) => windows1252Bytes.get(char.codePointAt(0)) ?? char.charCodeAt(0));
  if (bytes.some((byte) => byte > 0xff)) return value;
  const decoded = Buffer.from(bytes).toString('utf8');
  return /[\u3400-\u9fff]/.test(decoded) ? decoded : value;
}

export function normalizeUploadedFilename(filename) {
  return repairMojibake(String(filename || ''));
}

export function parseMultiValue(value) {
  if (!value) return [];
  return String(value).split('|').map((item) => item.trim()).filter(Boolean);
}

export function buildLedgerWhere(query) {
  const where = [];
  const params = [];

  if (isKpiMode(query)) {
    where.push(`product_name IN (${kpiProductSqlList})`);
  }

  if (query.keyword) {
    const keyword = `%${query.keyword.trim()}%`;
    where.push(`(
      group_code LIKE ? OR group_name LIKE ? OR group_product_code LIKE ? OR
      group_user_name LIKE ? OR group_product_account_id LIKE ? OR product_name LIKE ? OR
      manager_name LIKE ? OR a_end_address LIKE ? OR z_end_address LIKE ? OR
      ipv4_address LIKE ? OR ipv6_address LIKE ? OR ipv4_gateway LIKE ? OR ipv6_gateway LIKE ?
    )`);
    params.push(...Array(13).fill(keyword));
  }

  const exactFilters = {
    region: 'region_name',
    product: 'product_name',
    category: 'product_category',
    status: 'product_status_name',
    manager: 'manager_name',
    ledgerStatus: 'ledger_status'
  };

  for (const [key, column] of Object.entries(exactFilters)) {
    const values = parseMultiValue(query[key]);
    if (values.length > 0) {
      where.push(`${column} IN (${values.map(() => '?').join(', ')})`);
      params.push(...values);
    }
  }

  const likeFilters = {
    groupCode: 'group_code',
    groupProductCode: 'group_product_code',
    bandwidth: 'bandwidth'
  };

  for (const [key, column] of Object.entries(likeFilters)) {
    if (query[key]) {
      where.push(`${column} LIKE ?`);
      params.push(`%${query[key].trim()}%`);
    }
  }

  if (query.zeroBilling) {
    where.push('is_zero_billing_recent_6m = ?');
    params.push(query.zeroBilling);
  }

  if (query.contractEndFrom) {
    where.push('contract_end_date >= ?');
    params.push(query.contractEndFrom);
  }

  if (query.contractEndTo) {
    where.push('contract_end_date <= ?');
    params.push(query.contractEndTo);
  }

  if (query.statFilter) {
    const { monthStart, nextMonthStart } = monthRange(query.statMonth);
    if (query.statFilter === 'active') {
      where.push('COALESCE(product_status_name, ledger_status, \'\') = ?');
      params.push(normalStatus);
    } else if (query.statFilter === 'cancelled') {
      where.push(`COALESCE(product_status_name, ledger_status, '') IN (${cancelledStatuses.map(() => '?').join(', ')})`);
      params.push(...cancelledStatuses);
    } else if (query.statFilter === 'addedInMonth') {
      where.push(`start_time >= ? AND start_time < ? AND COALESCE(product_status_name, ledger_status, '') IN (${addedStatuses.map(() => '?').join(', ')})`);
      params.push(monthStart, nextMonthStart, ...addedStatuses);
    } else if (query.statFilter === 'cancelledInMonth') {
      where.push(`status_time >= ? AND status_time < ? AND COALESCE(product_status_name, ledger_status, '') IN (${cancelledStatuses.map(() => '?').join(', ')})`);
      params.push(monthStart, nextMonthStart, ...cancelledStatuses);
    } else if (query.statFilter === 'stoppedInMonth') {
      where.push('status_time >= ? AND status_time < ? AND COALESCE(product_status_name, ledger_status, \'\') = ?');
      params.push(monthStart, nextMonthStart, stoppedStatus);
    }
  }

  return {
    sql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
    params
  };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: nowIso() });
});

app.post('/api/import', receiveLedgerFile, async (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: '请上传 Excel 文件' });
    return;
  }

  const fileName = normalizeUploadedFilename(req.file.originalname);
  // A failed backup is reported but does not hold the import up.
  let backup = null;
  let backupError = '';
  async function before() {
    try {
      backup = await backups.create('ledger-import', { detail: fileName, createdBy: currentUser(req)?.username || '' });
    } catch (error) {
      backupError = error.message;
      console.error(`Backup before import failed: ${error.message}`);
    }
  }

  try {
    const result = await imports.run({ id: req.get('x-progress-id'), filePath: req.file.path, fileName, before });
    arrearsRouter.afterImport();
    res.json({ ...result, forecastSuggestions: kpiRouter.countSuggestions(), backup: backup?.name ?? null, backupError });
  } catch (error) {
    res.status(400).json({ error: error.message });
  } finally {
    // The upload is a full customer list; once read, its rows live in the database (and the
    // backup made just before), so the file itself is not kept.
    rmSync(req.file.path, { force: true });
  }
});

// How far an import has come, asked for by the page that started it.
app.get('/api/import/progress/:id', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(imports.progress(req.params.id));
});

app.get('/api/imports', (_req, res) => {
  const rows = db.prepare('SELECT * FROM import_batch ORDER BY imported_at DESC LIMIT 30').all();
  res.json(rows.map((row) => ({
    ...row,
    file_name: repairMojibake(row.file_name),
    sheet_name: repairMojibake(row.sheet_name),
    message: repairMojibake(row.message)
  })));
});

app.get('/api/imports/:id/changes', (req, res) => {
  res.json(listBatchChanges(req.params.id, req.query));
});

app.get('/api/imports/:id/rows', (req, res) => {
  const rows = db.prepare(
    `SELECT row_number, result, message, related_line_id
     FROM import_row_log
     WHERE batch_id = ?
     ORDER BY row_number ASC
     LIMIT 100`
  ).all(req.params.id);
  res.json(rows.map((row) => ({
    ...row,
    result: repairMojibake(row.result),
    message: repairMojibake(row.message)
  })));
});

app.get('/api/ledger', (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(100, Math.max(10, Number(req.query.pageSize || 20)));
  const offset = (page - 1) * pageSize;
  const where = buildLedgerWhere(req.query);
  const order = ledgerOrderBy(req.query);

  const total = db.prepare(`SELECT COUNT(*) AS count FROM leased_line ${where.sql}`).get(...where.params).count;
  const rows = db.prepare(
    `SELECT
      id, ${[...originalLedgerColumns, ...manualLedgerColumns].join(', ')}
     FROM leased_line
     ${where.sql}
     ${order.sql}
     LIMIT ? OFFSET ?`
  ).all(...where.params, pageSize, offset);
  const marked = markStrategic(db, rows);

  res.json({
    rows: marked.rows,
    strategicListed: marked.listed,
    page,
    pageSize,
    total,
    sortBy: order.sortBy,
    sortDirection: order.sortDirection,
    kpiMode: isKpiMode(req.query)
  });
});

const exportColumns = [
  ['集团编码', 'group_code'],
  ['集团名称', 'group_name'],
  ['归属节点', 'node_code'],
  ['节点名称', 'node_name'],
  ['归属区分', 'region_name'],
  ['集团产品编码', 'group_product_code'],
  ['集团用户名称', 'group_user_name'],
  ['集团产品账户ID', 'group_product_account_id'],
  ['付费方式', 'payment_method'],
  ['付费方式名称', 'payment_method_name'],
  ['产品名称', 'product_name'],
  ['产品大类', 'product_category'],
  ['开始时间', 'start_time'],
  ['结束时间', 'end_time'],
  ['状态时间', 'status_time'],
  ['产品状态', 'product_status'],
  ['产品状态名称', 'product_status_name'],
  ['集团是否打标', 'is_group_tagged'],
  ['集团级别', 'group_level'],
  ['集团行业类别1', 'industry_code_1'],
  ['行业类别名称1', 'industry_name_1'],
  ['集团行业类别2', 'industry_code_2'],
  ['行业类别名称2', 'industry_name_2'],
  ['客户经理工号', 'manager_job_no'],
  ['客户经理名称', 'manager_name'],
  ['总欠费', 'total_arrears'],
  ['创建时间', 'source_created_time'],
  ['上月状态', 'last_month_status'],
  ['上上月状态', 'two_months_ago_status'],
  ['专线带宽', 'bandwidth'],
  ['最近半年是否出账为0', 'is_zero_billing_recent_6m'],
  ['活动套餐', 'package_code'],
  ['活动套餐名称', 'package_name'],
  ['活动套餐资费', 'package_fee'],
  ['活动套餐生效时间', 'package_effective_time'],
  ['活动套餐失效时间', 'package_expire_time'],
  ['A端地址', 'a_end_address'],
  ['Z端地址', 'z_end_address'],
  ['实际月资费', 'actual_monthly_fee'],
  ['实际年资费', 'actual_yearly_fee'],
  ['单次出账费用', 'one_time_fee'],
  ['单次费用名称', 'one_time_fee_name'],
  ['单次费用出账月份', 'one_time_fee_billing_month'],
  ['合同编号', 'contract_no'],
  ['合同期开始', 'contract_start_date'],
  ['合同期结束', 'contract_end_date'],
  ['是否续约', 'renewal_status'],
  ['续约提醒日期', 'renewal_reminder_date'],
  ['客户联系人', 'customer_contact'],
  ['联系电话', 'customer_phone'],
  ['运维负责人', 'operation_owner'],
  ['商务负责人', 'business_owner'],
  ['项目归属', 'project_name'],
  ['台账状态', 'ledger_status'],
  ['备注', 'remark'],
  ['IPv4地址', 'ipv4_address'],
  ['IPv4子网掩码', 'ipv4_mask'],
  ['IPv4网关', 'ipv4_gateway'],
  ['IPv6地址', 'ipv6_address'],
  ['IPv6前缀长度', 'ipv6_prefix'],
  ['IPv6网关', 'ipv6_gateway'],
  ['DNS', 'dns_servers']
];

app.get('/api/ledger/export', (req, res) => {
  const where = buildLedgerWhere(req.query);
  const order = ledgerOrderBy(req.query);
  const rows = db.prepare(
    `SELECT ${exportColumns.map(([, column]) => column).join(', ')}
     FROM leased_line
     ${where.sql}
     ${order.sql}`
  ).all(...where.params);

  const data = rows.map((row) => {
    const item = {};
    for (const [label, column] of exportColumns) {
      item[label] = row[column] ?? '';
    }
    return item;
  });

  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(data);
  XLSX.utils.book_append_sheet(workbook, worksheet, '台账导出');
  // A whole ledger runs to a hundred megabytes; packed it is half of that.
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
  const filename = `leased-line-export-${new Date().toISOString().slice(0, 10)}.xlsx`;

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

// The lines behind the current year / quarter totals on the ledger page: same periods (Beijing
// time), status sets and KPI scope as /api/stats, one sheet for added and one for cancelled.
app.get('/api/ledger/export-period', (req, res) => {
  const scope = req.query.period === 'quarter' ? 'quarter' : 'year';
  const period = currentShanghaiPeriod();
  const [start, end] = scope === 'quarter'
    ? [period.quarterStart, period.nextQuarterStart]
    : [period.yearStart, period.nextYearStart];
  const source = leasedLineSource(req.query);
  const columns = exportColumns.map(([, column]) => column).join(', ');
  const selectRows = (timeColumn, statuses) => db.prepare(
    `SELECT ${columns}
     FROM ${source}
     WHERE ${timeColumn} >= ? AND ${timeColumn} < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${statuses.map(() => '?').join(', ')})
     ORDER BY ${timeColumn} ASC, id ASC`
  ).all(start, end, ...statuses);
  const toSheet = (rows) => XLSX.utils.json_to_sheet(
    rows.map((row) => Object.fromEntries(exportColumns.map(([label, column]) => [label, row[column] ?? '']))),
    { header: exportColumns.map(([label]) => label) }
  );

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, toSheet(selectRows('start_time', addedStatuses)), '新增');
  XLSX.utils.book_append_sheet(workbook, toSheet(selectRows('status_time', cancelledStatuses)), '销户');
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  const label = scope === 'quarter' ? `${period.year}年第${period.quarter}季度` : `${period.year}年`;
  const asciiName = scope === 'quarter' ? `${period.year}-Q${period.quarter}` : `${period.year}`;

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="leased-line-added-cancelled-${asciiName}.xlsx"; filename*=UTF-8''${encodeURIComponent(`${label}新增销户专线.xlsx`)}`
  );
  res.send(buffer);
});

app.patch('/api/ledger/batch', (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length === 0) {
    res.status(400).json({ error: '请选择需要批量更新的记录' });
    return;
  }

  const updates = {};
  for (const field of editableFields) {
    if (Object.hasOwn(ipFields, field)) continue;
    if (Object.hasOwn(req.body.values || {}, field) && req.body.values[field] !== '') {
      if (amountFields.has(field)) {
        const amount = parseAmount(req.body.values[field], amountLabels[field]);
        if (amount.error) return res.status(400).json({ error: amount.error });
        updates[field] = amount.value;
        continue;
      }
      updates[field] = req.body.values[field] || null;
    }
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: '没有可批量更新的字段' });
    return;
  }

  updates.updated_at = nowIso();
  // The change log names the account that made the edit.
  const editor = currentUser(req)?.username || 'admin';
  const columns = Object.keys(updates);
  const assignments = columns.map((column) => `${column} = ?`).join(', ');
  const update = db.prepare(`UPDATE leased_line SET ${assignments} WHERE id = ?`);
  const log = db.prepare(
    `INSERT INTO change_log (leased_line_id, field_name, old_value, new_value, changed_by, change_source)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  db.exec('BEGIN');
  try {
    for (const id of ids) {
      const existing = db.prepare('SELECT * FROM leased_line WHERE id = ?').get(id);
      if (!existing) continue;
      update.run(...columns.map((column) => updates[column]), id);
      for (const [field, value] of Object.entries(updates)) {
        if (field === 'updated_at') continue;
        if (String(existing[field] ?? '') !== String(value ?? '')) {
          log.run(id, field, logText(existing[field]), logText(value), editor, 'batch');
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    res.status(500).json({ error: error.message });
    return;
  }

  res.json({ updated: ids.length });
});

app.get('/api/ledger/:id/changes', (req, res) => {
  res.json(listLineChanges(Number(req.params.id)));
});

app.get('/api/ledger/:id/logs', (req, res) => {
  const logs = db.prepare(
    `SELECT id, field_name, old_value, new_value, changed_by, changed_at, change_source
     FROM change_log
     WHERE leased_line_id = ?
     ORDER BY changed_at DESC, id DESC
     LIMIT 50`
  ).all(req.params.id);
  res.json(logs);
});

app.get('/api/ledger/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM leased_line WHERE id = ?').get(req.params.id);
  if (!row) {
    res.status(404).json({ error: '记录不存在' });
    return;
  }
  res.json(row);
});

/**
 * Edits one line's hand-kept fields and logs each change. `fields` narrows what may be written
 * (a fill link allows fewer), `by` and `source` say who did it. Returns the status and JSON.
 */
export function updateLine(id, body = {}, { fields = editableFields, by = 'admin', source = 'manual' } = {}) {
  const existing = db.prepare('SELECT * FROM leased_line WHERE id = ?').get(id);
  if (!existing) return { status: 404, json: { error: '记录不存在' } };

  const updates = {};
  for (const field of editableFields) {
    if (fields.includes(field) && Object.hasOwn(body, field)) {
      if (Object.hasOwn(ipFields, field)) {
        const checked = ipFields[field](body[field]);
        if (checked.error) return { status: 400, json: { error: checked.error } };
        updates[field] = checked.value;
        continue;
      }
      if (amountFields.has(field)) {
        const amount = parseAmount(body[field], amountLabels[field]);
        if (amount.error) return { status: 400, json: { error: amount.error } };
        updates[field] = amount.value;
        continue;
      }
      updates[field] = body[field] || null;
    }
  }

  if (Object.keys(updates).length === 0) return { status: 400, json: { error: '没有可更新字段' } };

  updates.updated_at = nowIso();
  const columns = Object.keys(updates);
  const assignments = columns.map((column) => `${column} = ?`).join(', ');
  db.prepare(`UPDATE leased_line SET ${assignments} WHERE id = ?`).run(...columns.map((column) => updates[column]), id);

  const log = db.prepare(
    `INSERT INTO change_log (leased_line_id, field_name, old_value, new_value, changed_by, change_source)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const changes = [];
  for (const [field, value] of Object.entries(updates)) {
    if (field === 'updated_at') continue;
    if (String(existing[field] ?? '') !== String(value ?? '')) {
      log.run(id, field, logText(existing[field]), logText(value), by, source);
      changes.push({ field, from: existing[field] ?? null, to: value ?? null });
    }
  }

  return { status: 200, json: db.prepare('SELECT * FROM leased_line WHERE id = ?').get(id), changes };
}

app.patch('/api/ledger/:id', (req, res) => {
  const result = updateLine(req.params.id, req.body || {}, { by: currentUser(req)?.username || 'admin' });
  res.status(result.status).json(result.json);
});

app.get('/api/options', (_req, res) => {
  const optionFields = {
    regions: 'region_name',
    products: 'product_name',
    categories: 'product_category',
    statuses: 'product_status_name',
    managers: 'manager_name',
    ledgerStatuses: 'ledger_status',
    bandwidths: 'bandwidth',
    zeroBillingOptions: 'is_zero_billing_recent_6m'
  };
  const result = {};
  for (const [key, column] of Object.entries(optionFields)) {
    result[key] = db.prepare(
      `SELECT DISTINCT ${column} AS value FROM leased_line
       WHERE ${column} IS NOT NULL AND ${column} <> ''
       ORDER BY ${column} LIMIT 200`
    ).all().map((row) => row.value);
  }
  res.json(result);
});

app.get('/api/manager-performance', (req, res) => {
  try {
    const period = periodFromMonth(req.query.month);
    const source = leasedLineSource(req.query);
    const selectedManagers = parseMultiValue(req.query.managers);
    const managerWhere = selectedManagers.length > 0
      ? `WHERE manager_name IN (${selectedManagers.map(() => '?').join(', ')})`
      : '';
    const sortMap = {
      monthScaleNet: 'month_scale_net',
      monthIncomeNet: 'month_income_net',
      quarterScaleNet: 'quarter_scale_net',
      quarterIncomeNet: 'quarter_income_net',
      yearScaleNet: 'year_scale_net',
      yearIncomeNet: 'year_income_net'
    };
    const sortColumn = sortMap[req.query.sort] || sortMap.yearScaleNet;

    function metricSql(prefix, startField, start, end, statuses) {
      const placeholders = statuses.map(() => '?').join(', ');
      return {
        count: `SUM(CASE WHEN ${startField} >= ? AND ${startField} < ? AND status_name IN (${placeholders}) THEN 1 ELSE 0 END) AS ${prefix}_count`,
        income: `SUM(CASE WHEN ${startField} >= ? AND ${startField} < ? AND status_name IN (${placeholders}) THEN monthly_fee ELSE 0 END) AS ${prefix}_income`,
        params: [start, end, ...statuses, start, end, ...statuses]
      };
    }

    const monthAdded = metricSql('month_added', 'start_time', period.monthStart, period.nextMonthStart, addedStatuses);
    const monthCancelled = metricSql('month_cancelled', 'status_time', period.monthStart, period.nextMonthStart, cancelledStatuses);
    const quarterAdded = metricSql('quarter_added', 'start_time', period.quarterStart, period.nextQuarterStart, addedStatuses);
    const quarterCancelled = metricSql('quarter_cancelled', 'status_time', period.quarterStart, period.nextQuarterStart, cancelledStatuses);
    const yearAdded = metricSql('year_added', 'start_time', period.yearStart, period.nextYearStart, addedStatuses);
    const yearCancelled = metricSql('year_cancelled', 'status_time', period.yearStart, period.nextYearStart, cancelledStatuses);

    const metrics = [
      monthAdded,
      monthCancelled,
      quarterAdded,
      quarterCancelled,
      yearAdded,
      yearCancelled
    ];
    const metricColumns = metrics.flatMap((metric) => [metric.count, metric.income]).join(',\n        ');
    const metricParams = metrics.flatMap((metric) => metric.params);

    const rows = db.prepare(
      `WITH base AS (
         SELECT
           COALESCE(NULLIF(manager_name, ''), '未填写') AS manager_name,
           start_time,
           status_time,
           COALESCE(product_status_name, ledger_status, '') AS status_name,
           CASE WHEN COALESCE(actual_monthly_fee, 0) > 0 THEN actual_monthly_fee ELSE COALESCE(package_fee, 0) END AS monthly_fee
         FROM ${source}
         ${managerWhere}
       ),
       summary AS (
         SELECT
           manager_name,
           ${metricColumns}
         FROM base
         GROUP BY manager_name
       )
       SELECT
         manager_name,
         COALESCE(month_added_count, 0) AS month_added_count,
         COALESCE(month_cancelled_count, 0) AS month_cancelled_count,
         COALESCE(month_added_count, 0) - COALESCE(month_cancelled_count, 0) AS month_scale_net,
         COALESCE(month_added_income, 0) AS month_added_income,
         COALESCE(month_cancelled_income, 0) AS month_cancelled_income,
         COALESCE(month_added_income, 0) - COALESCE(month_cancelled_income, 0) AS month_income_net,
         COALESCE(quarter_added_count, 0) AS quarter_added_count,
         COALESCE(quarter_cancelled_count, 0) AS quarter_cancelled_count,
         COALESCE(quarter_added_count, 0) - COALESCE(quarter_cancelled_count, 0) AS quarter_scale_net,
         COALESCE(quarter_added_income, 0) AS quarter_added_income,
         COALESCE(quarter_cancelled_income, 0) AS quarter_cancelled_income,
         COALESCE(quarter_added_income, 0) - COALESCE(quarter_cancelled_income, 0) AS quarter_income_net,
         COALESCE(year_added_count, 0) AS year_added_count,
         COALESCE(year_cancelled_count, 0) AS year_cancelled_count,
         COALESCE(year_added_count, 0) - COALESCE(year_cancelled_count, 0) AS year_scale_net,
         COALESCE(year_added_income, 0) AS year_added_income,
         COALESCE(year_cancelled_income, 0) AS year_cancelled_income,
         COALESCE(year_added_income, 0) - COALESCE(year_cancelled_income, 0) AS year_income_net
       FROM summary
       ORDER BY ${sortColumn} DESC, manager_name ASC`
    ).all(...selectedManagers, ...metricParams);

    // 专线 ARPU for the chosen month, by the manager the revenue report names for each group.
    const arpu = revenueRouter.arpu(req.query, period.month);
    for (const row of rows) {
      const entry = arpu.managers.get(row.manager_name);
      row.arpu = entry?.arpu ?? null;
      row.arpu_line_count = entry?.monthEndLineCount ?? null;
    }

    res.json({
      month: period.month,
      year: period.year,
      quarter: period.quarter,
      arpuMonth: arpu.month,
      selectedManagers,
      sort: req.query.sort || 'yearScaleNet',
      kpiMode: isKpiMode(req.query),
      rows
    });
  } catch (error) {
    console.error('manager-performance failed:', error);
    res.status(500).json({ error: `客户经理统计失败：${error.message}` });
  }
});

// The lines behind one manager's net figures: added by start time, cancelled by status time,
// each marked with the periods (month, quarter, year) of the chosen month it counts in.
app.get('/api/manager-performance/lines', (req, res) => {
  let period;
  try {
    period = periodFromMonth(req.query.month);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }
  const manager = String(req.query.manager ?? '');
  const marks = (values) => values.map(() => '?').join(', ');
  const rows = db.prepare(
    `SELECT id, group_code, group_name, group_product_code, group_user_name, product_name,
            COALESCE(product_status_name, ledger_status, '') AS status_name, start_time, status_time,
            CASE WHEN COALESCE(actual_monthly_fee, 0) > 0 THEN actual_monthly_fee ELSE COALESCE(package_fee, 0) END AS monthly_fee
     FROM ${leasedLineSource(req.query)}
     WHERE COALESCE(NULLIF(manager_name, ''), '未填写') = ?
       AND ((start_time >= ? AND start_time < ? AND COALESCE(product_status_name, ledger_status, '') IN (${marks(addedStatuses)}))
         OR (status_time >= ? AND status_time < ? AND COALESCE(product_status_name, ledger_status, '') IN (${marks(cancelledStatuses)})))`
  ).all(manager, period.yearStart, period.nextYearStart, ...addedStatuses, period.yearStart, period.nextYearStart, ...cancelledStatuses);
  const ranges = [
    ['month', period.monthStart, period.nextMonthStart],
    ['quarter', period.quarterStart, period.nextQuarterStart],
    ['year', period.yearStart, period.nextYearStart]
  ];
  const periodsOf = (value) => ranges.filter(([, start, end]) => value && value >= start && value < end).map(([key]) => key);
  const list = (timeField, statuses) => rows
    .filter((row) => statuses.includes(row.status_name) && periodsOf(row[timeField]).length > 0)
    .map((row) => ({ ...row, periods: periodsOf(row[timeField]) }))
    .sort((a, b) => String(b[timeField]).localeCompare(String(a[timeField])) || a.id - b.id);
  res.json({
    manager,
    month: period.month,
    year: period.year,
    quarter: period.quarter,
    added: list('start_time', addedStatuses),
    cancelled: list('status_time', cancelledStatuses)
  });
});

app.get('/api/stats', (req, res) => {
  const { month, monthStart, nextMonthStart } = monthRange(req.query.month);
  const currentPeriod = currentShanghaiPeriod();
  const source = leasedLineSource(req.query);
  const addedPlaceholders = addedStatuses.map(() => '?').join(', ');
  const cancelledPlaceholders = cancelledStatuses.map(() => '?').join(', ');
  const billablePlaceholders = billableStatuses.map(() => '?').join(', ');

  const total = db.prepare(`SELECT COUNT(*) AS count FROM ${source}`).get().count;
  // The same status test as the list a card opens (statFilter active / cancelled), so the number
  // on a card is the number of lines it shows.
  const active = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE COALESCE(product_status_name, ledger_status, '') = ?`
  ).get(normalStatus).count;
  const cancelled = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE COALESCE(product_status_name, ledger_status, '') IN (${cancelledPlaceholders})`
  ).get(...cancelledStatuses).count;
  const addedInMonth = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE start_time >= ? AND start_time < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${addedPlaceholders})`
  ).get(monthStart, nextMonthStart, ...addedStatuses).count;
  const cancelledInMonth = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE status_time >= ? AND status_time < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${cancelledPlaceholders})`
  ).get(monthStart, nextMonthStart, ...cancelledStatuses).count;
  const stoppedInMonth = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE status_time >= ? AND status_time < ?
       AND COALESCE(product_status_name, ledger_status, '') = ?`
  ).get(monthStart, nextMonthStart, stoppedStatus).count;
  const addedInCurrentYear = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE start_time >= ? AND start_time < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${addedPlaceholders})`
  ).get(currentPeriod.yearStart, currentPeriod.nextYearStart, ...addedStatuses).count;
  const cancelledInCurrentYear = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE status_time >= ? AND status_time < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${cancelledPlaceholders})`
  ).get(currentPeriod.yearStart, currentPeriod.nextYearStart, ...cancelledStatuses).count;
  const addedInCurrentQuarter = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE start_time >= ? AND start_time < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${addedPlaceholders})`
  ).get(currentPeriod.quarterStart, currentPeriod.nextQuarterStart, ...addedStatuses).count;
  const cancelledInCurrentQuarter = db.prepare(
    `SELECT COUNT(*) AS count FROM ${source}
     WHERE status_time >= ? AND status_time < ?
       AND COALESCE(product_status_name, ledger_status, '') IN (${cancelledPlaceholders})`
  ).get(currentPeriod.quarterStart, currentPeriod.nextQuarterStart, ...cancelledStatuses).count;
  const expectedMonthlyBilling = db.prepare(
    `SELECT COALESCE(SUM(
       CASE
         WHEN COALESCE(product_status_name, ledger_status, '') = ?
           THEN CASE WHEN COALESCE(actual_monthly_fee, 0) > 0 THEN actual_monthly_fee ELSE COALESCE(package_fee, 0) END
         WHEN COALESCE(product_status_name, ledger_status, '') IN (?, ?)
           AND status_time >= ? AND status_time < ?
           THEN CASE WHEN COALESCE(actual_monthly_fee, 0) > 0 THEN actual_monthly_fee ELSE COALESCE(package_fee, 0) END
         ELSE 0
       END
     ), 0) AS amount
     FROM ${source}
     WHERE COALESCE(product_status_name, ledger_status, '') IN (${billablePlaceholders})`
  ).get(normalStatus, stoppingStatus, stoppedStatus, monthStart, nextMonthStart, ...billableStatuses).amount;
  const expectedOneTimeBilling = db.prepare(
    `SELECT COALESCE(SUM(
       CASE
         WHEN start_time >= ? AND start_time < ?
           AND (
             COALESCE(product_status_name, ledger_status, '') = ?
             OR (
               COALESCE(product_status_name, ledger_status, '') IN (?, ?)
               AND status_time >= ? AND status_time < ?
             )
           )
           THEN COALESCE(one_time_fee, 0)
         ELSE 0
       END
     ), 0) AS amount
     FROM ${source}
     WHERE COALESCE(product_status_name, ledger_status, '') IN (${billablePlaceholders})`
  ).get(
    monthStart,
    nextMonthStart,
    normalStatus,
    stoppingStatus,
    stoppedStatus,
    monthStart,
    nextMonthStart,
    ...billableStatuses
  ).amount;

  const byProduct = db.prepare(
    `SELECT COALESCE(product_name, '未填写') AS name, COUNT(*) AS count
     FROM ${source} GROUP BY COALESCE(product_name, '未填写')
     ORDER BY count DESC LIMIT 8`
  ).all();

  res.json({
    month,
    kpiMode: isKpiMode(req.query),
    lastImportAt: lastImportAt(),
    total,
    active,
    cancelled,
    addedInMonth,
    cancelledInMonth,
    stoppedInMonth,
    currentYear: currentPeriod.year,
    currentQuarter: currentPeriod.quarter,
    addedInCurrentYear,
    cancelledInCurrentYear,
    addedInCurrentQuarter,
    cancelledInCurrentQuarter,
    expectedMonthlyBilling,
    expectedOneTimeBilling,
    expectedTotalBilling: expectedMonthlyBilling + expectedOneTimeBilling,
    byProduct
  });
});

const revenueRouter = createRevenueRouter({
  db, uploadDir, leasedLineSource,
  beforeCommit: ({ username, detail }) => backups.create('revenue-import', { detail, createdBy: username })
});
app.use('/api/revenue', revenueRouter);
const extensionRouter = createExtensionRouter({ db, currentUser });
app.use('/api/extensions', extensionRouter);
const arrearsRouter = createArrearsRouter({ db, leasedLineSource, currentUser });
app.use('/api/arrears', arrearsRouter);
app.use('/api/warnings', createWarningsRouter({ db, leasedLineSource, currentUser, fillLinks: shareService.forMail, arrears: arrearsRouter }));
const zeroBillingRouter = createZeroBillingRouter({
  db, leasedLineSource, currentUser, asOf: arrearsRouter.asOf,
  // Each group's 专线收入 in the latest imported report.
  groupRevenue: (query) => {
    const month = [...revenueRouter.months()].sort().at(-1);
    if (!month) return null;
    const { groups } = revenueRouter.summary({ month, kpiMode: query?.kpiMode ?? '1' });
    return { month, byGroup: new Map(groups.map((group) => [group.groupCode, group.lineRevenue])) };
  }
});
app.use('/api/zero-billing', zeroBillingRouter);
const clientCertFiles = clientCertPaths();
const clientCertListener = createClientCertListener({ app, paths: clientCertFiles });
app.use('/api/settings/client-certs', createClientCertRouter({
  paths: clientCertFiles,
  listener: clientCertListener,
  currentUser,
  verifyCode: verifyUserCode,
  logEvent: logSecurityEvent
}));
app.get('/api/settings/security-log', securityLogHandler);
app.get('/api/settings/security-log/summary', (req, res) => securitySummaryHandler(req, res, currentUser(req)?.username || ''));
const contractsRouter = createContractsRouter({
  db,
  currentUser,
  updateLine,
  normalizeFileName: normalizeUploadedFilename,
  beforeImport: (req, fileName) => backups.create('contract-import', { detail: fileName, createdBy: currentUser(req)?.username || '' })
});
app.use('/api/contracts', contractsRouter);
app.use('/api/settings/backups', createBackupRouter({
  backups, currentUser, verifyCode: verifyUserCode, sessionKey, logEvent: logSecurityEvent,
  // Lines and contracts roll back apart: afterwards the lines' contract fields follow the matches again.
  afterRestore: (scope) => { if (scope === 'ledger' || scope === 'contracts') contractsRouter.syncAll(); }
}));
app.use('/api/settings/offsite', createOffsiteRouter({ offsite, currentUser, verifyCode: verifyUserCode, logEvent: logSecurityEvent }));
const kpiRouter = createKpiRouter({
  db,
  leasedLineSource,
  currentUser,
  currentPeriod: currentShanghaiPeriod,
  addedStatuses,
  cancelledStatuses,
  productTypes: kpiProductNames
});
app.use('/api/kpi', kpiRouter);
const strategicRouter = createStrategicRouter({
  db,
  leasedLineSource,
  currentUser,
  normalizeFileName: normalizeUploadedFilename,
  beforeReplace: (req, fileName) => backups.create('strategic-import', { detail: fileName, createdBy: currentUser(req)?.username || '' })
});
app.use('/api/strategic', strategicRouter);
app.use('/api/groups', createGroupsRouter({
  db,
  leasedLineSource,
  currentUser,
  normalizeFileName: normalizeUploadedFilename,
  arpu: (query) => revenueRouter.arpu(query),
  beforeReplace: (req, fileName) => backups.create('group-import', { detail: fileName, createdBy: currentUser(req)?.username || '' })
}));
app.use('/api/workbench', createWorkbenchRouter({ db, leasedLineSource, kpi: kpiRouter, strategic: strategicRouter, contracts: contractsRouter, arrears: arrearsRouter, zeroBilling: zeroBillingRouter, repairName: repairMojibake }));
// After the group directory's own tables exist: its managers are among those to choose from.
app.use('/api/settings/preferences', createPreferencesRouter({ db, currentUser }));
// 专线经营月报: one month as a Word report and an Excel workbook.
app.use('/api/reports', createMonthlyReport({ db, leasedLineSource, kpi: kpiRouter, revenue: revenueRouter, strategic: strategicRouter, arrears: arrearsRouter }));

// The built pages; any other address, page or API, answers 404 instead of falling back to the home page.
app.use(createPageRoutes({ distDir, compress: compressAssets(distDir) }));

// An error no route expected still answers in JSON, so the page can say what went wrong
// instead of a bare status code; the full trace goes to the service log.
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error(`${req.method} ${req.originalUrl} failed:`, error);
  res.status(500).json({ error: `服务器处理出错：${error.message}` });
});

// Opens the fill port when the saved settings say so. A problem here must not take the main
// port down: the fill port simply stays closed.
function startFillPort(tls) {
  fillPort.configure({ tls, host, reservedPorts: [port, Number(process.env.HTTP_REDIRECT_PORT)].filter(Boolean) });
  const settings = fillPort.readSettings();
  if (!settings.enabled) return;
  fillPort.start(settings.port)
    .then(() => console.log(`Fill port listening on ${tls ? 'https' : 'http'}://${host}:${settings.port}`))
    .catch((error) => console.error(`Fill port not started: ${error.message}`));
}

export function startServer() {
backups.startWeekly();
contractsRouter.startDaily();
offsite.startDaily();
if (httpsEnabled) {
  const httpsOptions = httpsPfxFile
    ? { pfx: readFileSync(httpsPfxFile), passphrase: httpsPfxPassphrase }
    : { key: readFileSync(httpsKeyFile), cert: readFileSync(httpsCertFile) };
  const server = https.createServer(httpsOptions, app);

  server.listen(port, host, () => {
    console.log(`HTTPS server listening on https://${host}:${port}`);
  });

  clientCertListener.configure({
    tls: httpsOptions,
    host,
    reservedPorts: [port, Number(process.env.HTTP_REDIRECT_PORT)].filter(Boolean)
  });
  const clientCertSettings = readClientCertSettings(clientCertFiles);
  if (clientCertSettings.enabled) {
    // A problem here must not take the main port down: this port simply stays closed.
    clientCertListener.start(clientCertSettings.port)
      .then(() => console.log(`Client certificate HTTPS listening on https://${host}:${clientCertSettings.port}`))
      .catch((error) => console.error(`Client certificate port not started: ${error.message}`));
  }
  startFillPort(httpsOptions);

  if (process.env.HTTP_REDIRECT_PORT) {
    const redirectPort = Number(process.env.HTTP_REDIRECT_PORT);
    http.createServer((req, res) => {
      const hostname = String(req.headers.host || '').split(':')[0] || 'localhost';
      res.writeHead(301, { Location: `https://${hostname}:${port}${req.url || '/'}` });
      res.end();
    }).listen(redirectPort, host, () => {
      console.log(`HTTP redirect listening on http://${host}:${redirectPort}`);
    });
  }
  return server;
} else {
  startFillPort(null);
  return app.listen(port, host, () => {
    console.log(`HTTP server listening on http://${host}:${port}`);
  });
}
}

export { app, fillPort, shareService };

const isMainModule = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) startServer();
