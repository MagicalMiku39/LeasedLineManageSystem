import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import express from 'express';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib, { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createKpiRouter } from '../server/lib/kpi.js';
import XLSX from '../server/lib/xlsx.js';

const tempDir = mkdtempSync(join(tmpdir(), 'ledger-tests-'));
process.env.LEDGER_DB_PATH = join(tempDir, 'test.db');

const { db, makeBatchId, nowIso } = await import('../server/lib/db.js');
const auth = await import('../server/lib/auth.js');
const securityLog = await import('../server/lib/security-log.js');
const importer = await import('../server/lib/import-excel.js');
const { excelHeaders } = await import('../server/lib/field-map.js');
const serverModule = await import('../server/index.js');

const listener = serverModule.app.listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const baseUrl = `http://127.0.0.1:${listener.address().port}`;
let sessionCookie = '';

after(async () => {
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function totp(secret, time = Date.now()) {
  db.prepare('UPDATE auth_user SET totp_last_step = NULL').run();
  return totpRaw(secret, time);
}

function totpRaw(secret, time = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  }
  const counter = Math.floor(time / 1000 / 30);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', Buffer.from(bytes)).update(buffer).digest();
  const offset = hmac.at(-1) & 0xf;
  const value = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(value % 1000000).padStart(6, '0');
}

async function request(path, options = {}, authenticated = true) {
  const headers = new Headers(options.headers || {});
  if (authenticated && sessionCookie) headers.set('Cookie', sessionCookie);
  if (options.body && typeof options.body !== 'string' && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
    options = { ...options, body: JSON.stringify(options.body) };
  }
  return fetch(`${baseUrl}${path}`, { ...options, headers });
}

function writeWorkbook(path, values = {}) {
  const row = Object.fromEntries(excelHeaders.map((header) => [header, '']));
  Object.assign(row, values);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet([row]), 'Sheet1');
  XLSX.writeFile(workbook, path);
}

test('server helper functions cover coercion, periods, sorting and filters', () => {
  assert.equal(serverModule.numberOrNull('12.5'), 12.5);
  assert.equal(serverModule.numberOrNull(''), null);
  assert.equal(serverModule.numberOrNull('bad'), null);
  assert.deepEqual(serverModule.parseMultiValue(' A | | B '), ['A', 'B']);
  assert.deepEqual(serverModule.parseMultiValue(''), []);
  assert.equal(serverModule.isKpiMode({}), true);
  assert.equal(serverModule.isKpiMode({ kpiMode: '0' }), false);
  assert.equal(serverModule.leasedLineSource({ kpiMode: '0' }), 'leased_line');
  assert.deepEqual(serverModule.monthRange('2024-12'), {
    month: '2024-12', monthStart: '2024-12-01', nextMonthStart: '2025-01-01'
  });
  assert.deepEqual(serverModule.periodFromMonth('2024-04'), {
    month: '2024-04', year: 2024, quarter: 2,
    monthStart: '2024-04-01', nextMonthStart: '2024-05-01',
    quarterStart: '2024-04-01', nextQuarterStart: '2024-07-01',
    yearStart: '2024-01-01', nextYearStart: '2025-01-01'
  });
  assert.equal(serverModule.repairMojibake('ä¸­æ–‡'), '中文');
  assert.equal(serverModule.repairMojibake('正常'), '正常');
  assert.equal(serverModule.normalizeUploadedFilename('ä¸­æ–‡.xlsx'), '中文.xlsx');

  const order = serverModule.ledgerOrderBy({ sortBy: 'ledger_status', sortDirection: 'asc' });
  assert.equal(order.sortBy, 'ledger_status');
  assert.equal(order.sortDirection, 'asc');
  assert.match(order.sql, /COALESCE/);
  assert.equal(serverModule.ledgerOrderBy({ sortBy: 'DROP TABLE' }).sortBy, 'updated_at');

  const where = serverModule.buildLedgerWhere({
    kpiMode: '0', keyword: ' Acme ', region: 'East|West', groupCode: ' G ',
    zeroBilling: '是', contractEndFrom: '2024-01-01', contractEndTo: '2024-12-31',
    statFilter: 'stoppedInMonth', statMonth: '2024-04'
  });
  assert.match(where.sql, /group_name LIKE/);
  assert.match(where.sql, /region_name IN \(\?, \?\)/);
  assert.match(where.sql, /status_time >= \?/);
  assert.ok(where.params.includes('%Acme%'));
  assert.ok(where.params.includes('East'));
  assert.ok(where.params.includes('2024-04-01'));
});

test('database and import helpers normalize values and generate identifiers', () => {
  assert.match(nowIso(), /^\d{4}-\d{2}-\d{2}T/);
  assert.match(makeBatchId(), /^BATCH-\d{14}-[a-z0-9]{6}$/);
  assert.equal(importer.normalizeValue('  text  '), 'text');
  assert.equal(importer.normalizeValue('  '), null);
  assert.equal(importer.normalizeValue(new Date('2024-01-02T03:04:05Z')), '2024-01-02 03:04:05');
  assert.equal(importer.normalizeAmount('1,234.50'), 1234.5);
  assert.equal(importer.normalizeAmount('not-a-number'), null);
  assert.throws(() => importer.validateHeaders(['集团编码']), /Excel 缺少必要字段/);
  assert.doesNotThrow(() => importer.validateHeaders(excelHeaders));
  const record = importer.rowToRecord({ '总欠费': '2,000', '活动套餐资费': '99.5', '产品状态名称': '正常在用' });
  assert.equal(record.total_arrears, 2000);
  assert.equal(record.package_fee, 99.5);
  assert.equal(record.ledger_status, '正常在用');
});

test('authentication setup, login, session lookup and logout are enforced', async () => {
  assert.deepEqual(auth.authStatus(), { configured: false, sessionDays: 7 });
  assert.throws(() => auth.setupAuth({ username: 'ab', password: 'password1' }), /账号至少/);
  assert.throws(() => auth.setupAuth({ username: 'admin', password: 'short' }), /密码至少/);

  const setupResponse = await request('/api/auth/setup', {
    method: 'POST', body: { username: ' admin ', password: 'password1' }
  }, false);
  assert.equal(setupResponse.status, 200);
  const setup = await setupResponse.json();
  assert.equal(setup.username, 'admin');
  assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\//);
  assert.throws(() => auth.setupAuth({ username: 'other', password: 'password1' }), /管理员账号已创建/);

  const denied = await request('/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'wrongpass', code: '000000' }
  }, false);
  assert.equal(denied.status, 401);

  const login = await request('/api/auth/login', {
    method: 'POST', body: { username: 'admin', password: 'password1', code: totp(setup.totpSecret) }
  }, false);
  assert.equal(login.status, 200);
  sessionCookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(sessionCookie, /^ledger_session=/);
  assert.deepEqual((await login.json()).user, { username: 'admin' });

  const status = await request('/api/auth/status');
  assert.deepEqual((await status.json()).user, { username: 'admin' });
  const unauthenticated = await request('/api/health', {}, false);
  assert.equal(unauthenticated.status, 401);

  // An address that is nothing: a 404, never the home page. An unknown API still asks for a login first.
  assert.equal((await request('/api/no-such-thing', {}, false)).status, 401);
  const unknownApi = await request('/api/no-such-thing');
  assert.deepEqual([unknownApi.status, await unknownApi.json()], [404, { error: '接口不存在' }]);
  const unknownPage = await request('/adsfas', {}, false);
  assert.deepEqual([unknownPage.status, unknownPage.headers.get('content-security-policy') !== null], [404, true]);
  const notFound = await unknownPage.text();
  assert.match(notFound, /页面不存在/);
  // It shows the address asked for at the link's Z end, offers no button or link, and runs no script.
  assert.match(notFound, /<code>\/adsfas<\/code>/);
  assert.equal(/<a\s|<button|<script/i.test(notFound), false);
  // A Chinese address is shown as typed; anything that looks like markup is shown as text, never run.
  assert.match(await (await request(`/${encodeURIComponent('专线')}`, {}, false)).text(), /<code>\/专线<\/code>/);
  const hostile = await (await request('/%3Cscript%3Ealert(1)%3C%2Fscript%3E', {}, false)).text();
  assert.equal(hostile.includes('<script>'), false);
  assert.match(hostile, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('repeated failures lock only the source they came from, then expire', async () => {
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  const right = () => ({ username: 'admin', password: 'password1', code: totp(secret) });
  const wrong = { username: 'admin', password: 'wrongpass', code: '000000' };
  db.exec('DELETE FROM auth_attempt');

  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.throws(() => auth.loginAuth(wrong, 'ip:attacker'), /账号、密码或验证码错误/);
  }
  assert.throws(() => auth.loginAuth(right(), 'ip:attacker'), { status: 429, message: /尝试次数过多/ });
  assert.equal(auth.loginAuth(right(), 'ip:company').user.username, 'admin', 'another source can still log in');

  // A correct login clears earlier mistakes.
  for (let attempt = 0; attempt < 4; attempt += 1) assert.throws(() => auth.loginAuth(wrong, 'ip:typo'));
  auth.loginAuth(right(), 'ip:typo');
  for (let attempt = 0; attempt < 4; attempt += 1) assert.throws(() => auth.loginAuth(wrong, 'ip:typo'));
  assert.equal(auth.loginAuth(right(), 'ip:typo').user.username, 'admin');

  // Unknown accounts answer the same way and lock too.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.throws(() => auth.loginAuth({ ...wrong, username: 'nobody' }, 'ip:scan'), /账号、密码或验证码错误/);
  }
  assert.throws(() => auth.loginAuth({ ...wrong, username: 'nobody' }, 'ip:scan'), { status: 429 });

  // The extra authenticator check shares the limit.
  for (let attempt = 0; attempt < 5; attempt += 1) assert.equal(auth.verifyUserCode('admin', '000000', 'cert:AA'), false);
  assert.throws(() => auth.verifyUserCode('admin', totp(secret), 'cert:AA'), { status: 429 });
  assert.equal(auth.verifyUserCode('admin', totp(secret), 'ip:company'), true);

  // The lock runs out on its own, and the count starts over.
  const past = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  db.prepare('UPDATE auth_attempt SET locked_until = ?, updated_at = ?').run(past, past);
  assert.throws(() => auth.loginAuth(wrong, 'ip:attacker'), /账号、密码或验证码错误/);
  assert.equal(db.prepare('SELECT failures FROM auth_attempt WHERE attempt_key = ?').get('admin|ip:attacker').failures, 1);
  assert.equal(auth.loginAuth(right(), 'ip:attacker').user.username, 'admin');

  // Over HTTP the lock answers 429.
  db.exec('DELETE FROM auth_attempt');
  const post = (body) => request('/api/auth/login', { method: 'POST', body }, false);
  for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await post(wrong)).status, 401);
  assert.equal((await post(right())).status, 429);
  db.exec('DELETE FROM auth_attempt');
});

test('security log records logins and locks, never secrets, and stays out of reach of device certificates', async () => {
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  db.exec('DELETE FROM auth_attempt; DELETE FROM security_log;');
  const events = (category) => securityLog.listSecurityEvents({ category }).rows;

  auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.0.0.1');
  assert.throws(() => auth.loginAuth({ username: 'admin', password: 'typed-secret', code: '000000' }, 'ip:10.0.0.2'));
  assert.throws(() => auth.loginAuth({ username: 'my-password-in-the-wrong-box', password: 'x', code: '1' }, 'ip:10.0.0.3'));

  const [unknown, failed, success] = events('login');
  assert.deepEqual([success.event, success.username, success.source], ['login_success', 'admin', 'ip:10.0.0.1']);
  assert.deepEqual([failed.event, failed.username, failed.source], ['login_failed', 'admin', 'ip:10.0.0.2']);
  assert.deepEqual([unknown.username, unknown.detail], ['', '账号不存在'], 'an unknown name is not written down');
  const stored = JSON.stringify(db.prepare('SELECT * FROM security_log').all());
  assert.ok(!stored.includes('typed-secret') && !stored.includes('my-password-in-the-wrong-box') && !stored.includes('password1'));

  // A lock is recorded once, and attempts while locked add nothing.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.throws(() => auth.loginAuth({ username: 'admin', password: 'wrong', code: '0' }, 'ip:10.0.0.9'));
  }
  const before = events('login').length;
  assert.throws(() => auth.loginAuth({ username: 'admin', password: 'wrong', code: '0' }, 'ip:10.0.0.9'), { status: 429 });
  assert.equal(events('login').length, before);
  assert.equal(events('login').filter((row) => row.event === 'login_locked').length, 1);

  for (let attempt = 0; attempt < 5; attempt += 1) auth.verifyUserCode('admin', '000000', 'cert:AB');
  assert.equal(events('code').filter((row) => row.event === 'code_failed').length, 5);
  assert.equal(events('code').filter((row) => row.event === 'code_locked').length, 1);
  assert.equal(events('cert').length, 0);

  // Paging goes newest first without gaps.
  const all = securityLog.listSecurityEvents({ limit: 500 }).rows;
  const first = securityLog.listSecurityEvents({ limit: 3 });
  assert.equal(first.hasMore, true);
  const next = securityLog.listSecurityEvents({ limit: 3, before: first.rows[2].id });
  assert.deepEqual([...first.rows, ...next.rows].map((row) => row.id), all.slice(0, 6).map((row) => row.id));

  const response = await request('/api/settings/security-log?category=login&limit=2');
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.rows.length, 2);
  assert.equal(page.retentionDays, 180);
  assert.equal((await request('/api/settings/security-log', {}, false)).status, 401);

  let status = 0;
  securityLog.securityLogHandler(
    { query: {}, socket: { getPeerCertificate: () => ({ serialNumber: 'AB' }) } },
    { status(code) { status = code; return this; }, json() {} }
  );
  assert.equal(status, 403, 'a phone on the certificate port cannot read the log');

  // Old entries are removed.
  db.prepare('UPDATE security_log SET at = ? WHERE id = ?').run(new Date(Date.now() - 181 * 86400000).toISOString(), all[0].id);
  securityLog.pruneSecurityLog();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM security_log WHERE id = ?').get(all[0].id).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM security_log').get().count, all.length - 1);
  db.exec('DELETE FROM auth_attempt');
});

test('ledger upload refuses oversized files with a readable error and keeps nothing', async () => {
  const uploads = join(process.cwd(), 'uploads');
  const before = readdirSync(uploads).length;
  const form = new FormData();
  form.append('file', new Blob([Buffer.alloc(32 * 1024 * 1024 + 1)]), 'big.xlsx');
  const response = await request('/api/import', { method: 'POST', body: form });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /不能超过 32 MB/);
  assert.equal(readdirSync(uploads).length, before);

  const unauthenticated = new FormData();
  unauthenticated.append('file', new Blob(['x']), 'a.xlsx');
  assert.equal((await request('/api/import', { method: 'POST', body: unauthenticated }, false)).status, 401);
});

test('the Excel library is the patched release, reads files, and keeps codes and legacy text intact', () => {
  assert.ok(XLSX.version.startsWith('0.20.'), 'the patched SheetJS release, not the one published on npm');

  const file = join(tempDir, 'round-trip.xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([{ 集团编码: '00123', 金额: 0, 文本日期: '2026-11-02', 空: '' }]), 'S');
  XLSX.writeFile(book, file);
  const back = XLSX.readFile(file, { cellDates: true });
  assert.deepEqual(XLSX.utils.sheet_to_json(back.Sheets.S, { defval: '', raw: false }), [{ 集团编码: '00123', 金额: '0', 文本日期: '2026-11-02', 空: '' }]);

  // Older files store text in a codepage; without its tables, GBK bytes for 集团 come back garbled.
  const gbk = XLSX.read(Buffer.from([0xbc, 0xaf, 0xcd, 0xc5]), { type: 'buffer', codepage: 936 });
  assert.deepEqual(XLSX.utils.sheet_to_json(gbk.Sheets[gbk.SheetNames[0]], { header: 1 }), [['集团']]);
});

test('Excel import inserts and updates rows while preserving blank package fee', () => {
  const path = join(tempDir, 'import.xlsx');
  writeWorkbook(path, {
    '集团编码': 'G001', '集团名称': 'Acme', '集团产品编码': 'GP001',
    '产品名称': '互联网专线', '产品状态名称': '正常在用', '客户经理名称': 'Alice',
    '开始时间': '2024-04-10', '活动套餐资费': '1,200', '总欠费': '50'
  });
  const inserted = importer.importExcel(path, 'import.xlsx');
  assert.deepEqual({ totalRows: inserted.totalRows, successRows: inserted.successRows, failedRows: inserted.failedRows, updatedRows: inserted.updatedRows }, {
    totalRows: 1, successRows: 1, failedRows: 0, updatedRows: 0
  });
  assert.equal(db.prepare('SELECT package_fee FROM leased_line WHERE group_product_code = ?').get('GP001').package_fee, 1200);

  writeWorkbook(path, {
    '集团编码': 'G001', '集团名称': 'Acme Updated', '集团产品编码': 'GP001',
    '产品名称': '互联网专线', '产品状态名称': '正常在用', '客户经理名称': 'Alice'
  });
  const updated = importer.importExcel(path, 'import.xlsx');
  assert.equal(updated.updatedRows, 1);
  const row = db.prepare('SELECT group_name, package_fee FROM leased_line WHERE group_product_code = ?').get('GP001');
  assert.equal(row.group_name, 'Acme Updated');
  assert.equal(row.package_fee, 1200);
});

test('display settings are shared, checked, and fall back when unset', async () => {
  const path = '/api/settings/preferences';
  const put = (key, value) => request(`${path}/${key}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value }) });
  assert.equal((await fetch(`${baseUrl}${path}`)).status, 401);
  assert.deepEqual(await (await request(path)).json(), { updated: {}, operationsSections: null, defaultManagers: null });

  const sections = [{ key: 'kpi', visible: true }, { key: 'warnings', visible: false }];
  const saved = await (await put('operationsSections', sections)).json();
  assert.deepEqual(saved.operationsSections, sections);
  assert.ok(saved.updated.operationsSections.at);
  assert.equal((await put('operationsSections', [{ key: 'kpi', visible: false }])).status, 400);
  assert.equal((await put('operationsSections', [{ key: 'kpi' }, { key: 'kpi' }])).status, 400);
  assert.equal((await put('defaultManagers', [])).status, 400);
  assert.equal((await put('defaultManagers', ['甲|乙'])).status, 400);
  assert.equal((await put('constructor', [])).status, 404);
  assert.deepEqual((await (await put('defaultManagers', [' 甲 ', '乙', '甲', ''])).json()).defaultManagers, ['甲', '乙']);
  // They come with the sign-in state, and only to someone who is signed in.
  assert.deepEqual((await (await request('/api/auth/status')).json()).preferences.defaultManagers, ['甲', '乙']);
  assert.equal((await (await fetch(`${baseUrl}/api/auth/status`)).json()).preferences, undefined);
  // A refused value leaves the saved one alone, and each setting is kept apart.
  assert.deepEqual((({ operationsSections, defaultManagers }) => ({ operationsSections, defaultManagers }))(await (await request(path)).json()), { operationsSections: sections, defaultManagers: ['甲', '乙'] });

  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_status_name, manager_name, updated_at)
    VALUES ('PREF1', '甲', 'PREF-1', '正常在用', '设置经理', ?), ('PREF1', '甲', 'PREF-2', '正式销户', '设置经理', ?)`).run(nowIso(), nowIso());
  const { managers } = await (await request(`${path}/managers`)).json();
  assert.deepEqual(managers.find((row) => row.name === '设置经理'), { name: '设置经理', activeLines: 1 });
  db.exec("DELETE FROM leased_line WHERE group_code = 'PREF1'");

  await put('operationsSections', null);
  assert.equal((await (await put('defaultManagers', null)).json()).defaultManagers, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM app_preference').get().c, 0);
});

test('the search finds groups, lines and contracts by name or code, the exact code first', async () => {
  const search = async (words) => (await request(`/api/search?q=${encodeURIComponent(words)}`)).json();
  assert.equal((await fetch(`${baseUrl}/api/search?q=ab`)).status, 401);
  const insert = db.prepare("INSERT INTO leased_line (group_code, group_name, group_product_code, group_user_name, product_status_name, ipv4_address, updated_at) VALUES (?, ?, ?, ?, '正常在用', ?, '2026-01-01')");
  insert.run('FIND1', '查找集团100%', 'FINDP-10', '查找专线甲', '10.9.8.7');
  insert.run('FIND1', '查找集团100%', 'FINDP-1', '查找专线乙', null);
  db.prepare("INSERT INTO group_directory (group_code, group_name) VALUES ('FIND2', '查找集团乙'), ('FIND1', '清单里的名称')").run();
  const contract = Number(db.prepare("INSERT INTO contract (serial_no, contract_no, contract_name, group_name, created_at, updated_at) VALUES ('FJA-1', 'FHB-1', '查找合同', '查找集团乙', '', '')").run().lastInsertRowid);

  const byName = await search('查找');
  assert.deepEqual(byName.groups.map((row) => row.code).sort(), ['FIND1', 'FIND2']);
  assert.equal(byName.lines.length, 2);
  assert.deepEqual(byName.contracts.map((row) => row.id), [contract]);
  assert.deepEqual((await search('findp-1')).lines.map((row) => row.productCode), ['FINDP-1', 'FINDP-10']);
  assert.deepEqual((await search('10.9.8')).lines.map((row) => row.productCode), ['FINDP-10']);
  assert.deepEqual((await search('FHB-1')).contracts.map((row) => row.contractNo), ['FHB-1']);
  // A percent sign is a percent sign, and a single character is too little to search for.
  assert.deepEqual((await search('100%')).groups.map((row) => row.code), ['FIND1']);
  assert.deepEqual((await search('%%')).groups, []);
  assert.deepEqual(await search('查'), { words: '查', groups: [], lines: [], contracts: [] });
  db.exec("DELETE FROM contract WHERE serial_no = 'FJA-1'; DELETE FROM group_directory WHERE group_code LIKE 'FIND%'; DELETE FROM leased_line WHERE group_code = 'FIND1'");
});

test('a renewal reminder is due from its date until the date is cleared or moved on', async () => {
  const day = (offset) => new Date(Date.now() + (8 * 60 + offset * 24 * 60) * 60000).toISOString().slice(0, 10);
  const insert = db.prepare("INSERT INTO leased_line (group_code, group_product_code, product_name, product_status_name, renewal_reminder_date, updated_at) VALUES ('RENEW', ?, ?, ?, ?, '2026-01-01')");
  insert.run('RENEW-today', '互联网专线', '正常在用', day(0));
  insert.run('RENEW-past', '互联网专线', '停机', day(-40));
  insert.run('RENEW-soon', '互联网专线', '正常在用', day(20));
  insert.run('RENEW-later', '互联网专线', '正常在用', day(31));
  insert.run('RENEW-gone', '互联网专线', '正式销户', day(-1));
  insert.run('RENEW-none', '互联网专线', '正常在用', '');
  insert.run('RENEW-other', '其他产品', '正常在用', day(0));
  const due = async (kpi) => (await (await request(`/api/ledger?kpiMode=${kpi}&statFilter=renewalDue&groupCode=RENEW&sortBy=group_product_code&sortDirection=asc`)).json()).rows.map((row) => row.group_product_code);
  const summary = async (kpi) => (await (await request(`/api/workbench?kpiMode=${kpi}`)).json()).renewals;
  assert.deepEqual(await due(1), ['RENEW-past', 'RENEW-today']);
  assert.deepEqual(await due(0), ['RENEW-other', 'RENEW-past', 'RENEW-today']);
  assert.deepEqual([await summary(1), await summary(0)], [{ due: 2, soon: 1 }, { due: 3, soon: 1 }]);
  const { id } = db.prepare("SELECT id FROM leased_line WHERE group_product_code = 'RENEW-past'").get();
  assert.equal((await request(`/api/ledger/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ renewal_reminder_date: '' }) })).status, 200);
  assert.deepEqual(await due(1), ['RENEW-today']);
  db.exec("DELETE FROM change_log WHERE leased_line_id IN (SELECT id FROM leased_line WHERE group_code = 'RENEW')");
  db.exec("DELETE FROM leased_line WHERE group_code = 'RENEW'");
});

test('kept figures follow every change, also one written over another connection', async () => {
  const read = async (path) => (await request(path)).json();
  const seen = async () => {
    const [stats, options, groups] = [await read('/api/stats?month=2026-01&kpiMode=0'), await read('/api/options'), await read('/api/groups?kpiMode=0&search=KEPT')];
    return [stats.total, options.regions.includes('缓存区'), groups.total, groups.rows[0]?.activeLines ?? null];
  };
  const [total] = await seen();
  assert.deepEqual(await seen(), [total, false, 0, null]);
  const insert = "INSERT INTO leased_line (group_code, group_name, group_product_code, product_status_name, region_name, updated_at) VALUES ('KEPT1', 'KEPT', ?, '正常在用', '缓存区', '2026-01-01')";
  db.prepare(insert).run('KEPT-1');
  assert.deepEqual(await seen(), [total + 1, true, 1, 1]);
  // An import writes from its own thread, over its own connection.
  const other = new DatabaseSync(process.env.LEDGER_DB_PATH);
  other.prepare(insert).run('KEPT-2');
  other.close();
  assert.deepEqual(await seen(), [total + 2, true, 1, 2]);
  db.exec("DELETE FROM leased_line WHERE group_code = 'KEPT1'");
  assert.deepEqual(await seen(), [total, false, 0, null]);
});

test('protected ledger APIs cover list, edit, batch, stats, performance and export', async () => {
  db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status,
     manager_name, start_time, status_time, package_fee, actual_monthly_fee, one_time_fee, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('G002', 'Beta', 'GP002', '传输专线', '停机', '停机', 'Bob', '2024-04-03', '2024-04-20', 300, 500, 50, nowIso());
  db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('G003', 'Non KPI', 'GP003', '其他产品', '正常在用', '正常在用', 'Carol', nowIso());

  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const list = await request('/api/ledger?kpiMode=0&keyword=Beta&status=%E5%81%9C%E6%9C%BA&sortBy=group_name&sortDirection=asc&pageSize=10');
  const listData = await list.json();
  assert.equal(listData.total, 1);
  assert.equal(listData.rows[0].group_product_code, 'GP002');
  const id = listData.rows[0].id;

  // 突出战客: the full list's 战客 groups count until a strategic list is imported, then that list alone.
  const marks = async () => {
    const data = await (await request('/api/ledger?kpiMode=0&pageSize=100')).json();
    return { listed: data.strategicListed, codes: [...new Set(data.rows.filter((row) => row.strategic).map((row) => row.group_code))].sort() };
  };
  const betaCode = listData.rows[0].group_code;
  assert.notEqual(betaCode, 'G003');
  assert.deepEqual(await marks(), { listed: false, codes: [] });
  db.prepare("INSERT INTO group_directory (group_code, group_name, segment) VALUES (?, 'Beta', '战客')").run(betaCode);
  assert.deepEqual(await marks(), { listed: true, codes: [betaCode] });
  db.prepare("INSERT INTO strategic_customer (group_code, group_name, manager_name) VALUES ('G003', 'Non KPI', 'Carol')").run();
  assert.deepEqual(await marks(), { listed: true, codes: ['G003'] });
  db.prepare("DELETE FROM strategic_customer WHERE group_code = 'G003'").run();
  db.prepare('DELETE FROM group_directory WHERE group_code = ?').run(betaCode);

  const detail = await request(`/api/ledger/${id}`);
  assert.equal((await detail.json()).group_name, 'Beta');
  assert.equal((await request('/api/ledger/999999')).status, 404);

  const invalidPatch = await request(`/api/ledger/${id}`, { method: 'PATCH', body: { group_name: 'blocked' } });
  assert.equal(invalidPatch.status, 400);
  const patched = await request(`/api/ledger/${id}`, {
    method: 'PATCH', body: { actual_monthly_fee: '750.5', remark: 'reviewed' }
  });
  const patchedData = await patched.json();
  assert.equal(patchedData.actual_monthly_fee, 750.5);
  assert.equal(patchedData.remark, 'reviewed');

  const logs = await request(`/api/ledger/${id}/logs`);
  const logData = await logs.json();
  assert.deepEqual(new Set(logData.map((item) => item.field_name)), new Set(['actual_monthly_fee', 'remark']));
  assert.ok(logData.every((item) => item.change_source === 'manual'));

  assert.equal((await request('/api/ledger/batch', { method: 'PATCH', body: { ids: [], values: {} } })).status, 400);
  assert.equal((await request('/api/ledger/batch', { method: 'PATCH', body: { ids: [id], values: {} } })).status, 400);
  const batch = await request('/api/ledger/batch', {
    method: 'PATCH', body: { ids: [id, 999999], values: { project_name: 'Project X', one_time_fee: '80' } }
  });
  assert.equal((await batch.json()).updated, 2);

  const options = await request('/api/options');
  const optionsData = await options.json();
  assert.ok(optionsData.managers.includes('Bob'));
  assert.ok(optionsData.products.includes('其他产品'));

  const stats = await request('/api/stats?month=2024-04&kpiMode=1');
  const statsData = await stats.json();
  assert.equal(statsData.kpiMode, true);
  assert.equal(statsData.total, 2);
  assert.equal(statsData.stoppedInMonth, 1);
  assert.equal(statsData.expectedMonthlyBilling, 1950.5);
  assert.equal(statsData.expectedOneTimeBilling, 80);

  const performance = await request('/api/manager-performance?month=2024-04&managers=Bob&sort=monthScaleNet&kpiMode=1');
  const performanceData = await performance.json();
  assert.equal(performanceData.rows.length, 1);
  assert.equal(performanceData.rows[0].manager_name, 'Bob');
  assert.equal(performanceData.rows[0].month_added_count, 1);
  assert.equal(performanceData.rows[0].month_cancelled_count, 0);

  const imports = await request('/api/imports');
  assert.equal((await imports.json()).length, 2);
  const batchId = db.prepare('SELECT id FROM import_batch ORDER BY imported_at DESC LIMIT 1').get().id;
  const importRows = await request(`/api/imports/${batchId}/rows`);
  assert.equal((await importRows.json()).length, 1);

  const exported = await request('/api/ledger/export?kpiMode=0&keyword=Beta');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type'), /spreadsheetml/);
  const workbook = XLSX.read(Buffer.from(await exported.arrayBuffer()));
  const exportedRows = XLSX.utils.sheet_to_json(workbook.Sheets['台账导出']);
  assert.equal(exportedRows.length, 1);
  assert.equal(exportedRows[0]['集团名称'], 'Beta');
});

test('imports record what changed, keep the year net before and after, and notice lines that vanish', async () => {
  const path = join(tempDir, 'changes.xlsx');
  const year = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date());
  const line = (code, values = {}) => ({
    '集团编码': `G-${code}`, '集团名称': `集团${code}`, '集团产品编码': code, '产品名称': '互联网专线',
    '产品状态名称': '正常在用', '客户经理名称': '甲', '客户经理工号': 'A1', '开始时间': `${year}-02-01`, '活动套餐资费': '100', ...values
  });
  function importRows(rows) {
    const book = XLSX.utils.book_new();
    const headers = excelHeaders;
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows.map((row) => Object.fromEntries(headers.map((header) => [header, row[header] ?? '']))), { header: headers }), 'Sheet1');
    XLSX.writeFile(book, path);
    return importer.importExcel(path, 'changes.xlsx');
  }
  const byType = (batchId) => {
    const counts = {};
    for (const row of db.prepare('SELECT change_type, COUNT(*) c FROM ledger_change WHERE batch_id = ? GROUP BY change_type').all(batchId)) counts[row.change_type] = row.c;
    return counts;
  };

  const first = importRows([line('C1'), line('C2'), line('C3'), line('C4')]);
  // Lines from earlier tests are reported as gone once; these four are new.
  assert.equal(first.changes.counts.added, 4);
  const netAfterFirst = first.changes.netAfter;
  assert.equal(netAfterFirst - first.changes.netBefore, 4);

  const second = importRows([
    line('C1', { '产品状态名称': '正式销户', '状态时间': `${year}-03-01` }),
    line('C2', { '客户经理名称': '乙', '客户经理工号': 'B2', '活动套餐资费': '200' }),
    line('C3', { '活动套餐资费': '' }),
    line('C5')
  ]);
  assert.deepEqual(byType(second.batchId), { cancelled: 1, manager: 2, fee: 1, added: 1, missing: 1 });
  assert.equal(second.changes.counts.manager, 1, 'one line, even when name and job number both change');
  assert.equal(second.changes.netBefore, netAfterFirst);
  // C1 cancelled, C5 added: 新增 keeps C1 too, since it started this year, so the net moves by one each way.
  assert.equal(second.changes.netAfter, netAfterFirst + 1 - 1);

  const stored = (code, type) => db.prepare('SELECT * FROM ledger_change WHERE batch_id = ? AND group_product_code = ? AND change_type = ?').get(second.batchId, code, type);
  assert.deepEqual([stored('C1', 'cancelled').old_value, stored('C1', 'cancelled').new_value], ['正常在用', '正式销户']);
  assert.match(stored('C1', 'cancelled').note, /状态时间/);
  assert.deepEqual([stored('C2', 'fee').old_value, stored('C2', 'fee').new_value], ['100', '200']);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ledger_change WHERE batch_id = ? AND group_product_code = ?').get(second.batchId, 'C3').c, 0, 'a blank fee keeps the stored one, so nothing changed');
  assert.match(stored('C4', 'missing').note, /没有这条/);
  assert.equal(db.prepare('SELECT product_status_name AS s FROM leased_line WHERE group_product_code = ?').get('C4').s, '正常在用', 'a vanished line keeps its data');

  const third = importRows([line('C1', { '产品状态名称': '正式销户', '状态时间': `${year}-03-01` }), line('C2', { '客户经理名称': '乙', '客户经理工号': 'B2', '活动套餐资费': '200' }), line('C3'), line('C4'), line('C5')]);
  assert.deepEqual(byType(third.batchId), { restored: 1 }, 'an unchanged report records nothing but the line that came back');
  assert.equal(importRows([line('C1', { '产品状态名称': '正式销户', '状态时间': `${year}-03-01` }), line('C2', { '客户经理名称': '乙', '客户经理工号': 'B2', '活动套餐资费': '200' }), line('C3'), line('C4'), line('C5')]).changes.netBefore, third.changes.netAfter);

  const page = await (await request(`/api/imports/${second.batchId}/changes?limit=2`)).json();
  assert.equal(page.rows.length, 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.summary.netBefore, netAfterFirst);
  const rest = await (await request(`/api/imports/${second.batchId}/changes?limit=100&before=${page.rows[1].id}`)).json();
  assert.equal(page.rows.length + rest.rows.length, 6);
  const onlyCancelled = await (await request(`/api/imports/${second.batchId}/changes?type=cancelled`)).json();
  assert.deepEqual(onlyCancelled.rows.map((row) => row.group_product_code), ['C1']);
  assert.equal((await request(`/api/imports/${second.batchId}/changes`, {}, false)).status, 401);

  const lineId = db.prepare('SELECT id FROM leased_line WHERE group_product_code = ?').get('C2').id;
  const history = await (await request(`/api/ledger/${lineId}/changes`)).json();
  assert.ok(history.some((row) => row.change_type === 'fee' && row.new_value === '200'));
  assert.ok(history.some((row) => row.change_type === 'added'));

  const stats = await (await request(`/api/stats?month=${year}-01`)).json();
  assert.ok(stats.lastImportAt, 'pages can say how current the data is');
});

test('year and quarter export lists the added and cancelled lines behind the period totals', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const insert = db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status,
     manager_name, start_time, status_time, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('00123', 'Period New', 'PGP001', '互联网专线', '正常在用', '正常在用', 'Dan', `${today} 09:00:00`, `${today} 09:00:00`, nowIso());
  insert.run('00456', 'Period Closed', 'PGP002', '互联网专线', '正式销户', '正式销户', 'Dan', '2020-01-05', `${today} 10:00:00`, nowIso());
  insert.run('00789', 'Period Non KPI', 'PGP003', '其他产品', '正常在用', '正常在用', 'Dan', `${today} 11:00:00`, null, nowIso());

  async function exportedSheets(query) {
    const response = await request(`/api/ledger/export-period?${query}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /spreadsheetml/);
    assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''/);
    const workbook = XLSX.read(Buffer.from(await response.arrayBuffer()));
    assert.deepEqual(workbook.SheetNames, ['新增', '销户']);
    return {
      added: XLSX.utils.sheet_to_json(workbook.Sheets['新增'], { raw: false }),
      cancelled: XLSX.utils.sheet_to_json(workbook.Sheets['销户'], { raw: false })
    };
  }

  const stats = await (await request(`/api/stats?month=${today.slice(0, 7)}&kpiMode=1`)).json();
  const year = await exportedSheets('period=year&kpiMode=1');
  const quarter = await exportedSheets('period=quarter&kpiMode=1');
  assert.equal(year.added.length, stats.addedInCurrentYear);
  assert.equal(year.cancelled.length, stats.cancelledInCurrentYear);
  assert.equal(quarter.added.length, stats.addedInCurrentQuarter);
  assert.equal(quarter.cancelled.length, stats.cancelledInCurrentQuarter);

  assert.ok(year.added.some((row) => row['集团编码'] === '00123'));
  assert.ok(!year.added.some((row) => row['集团名称'] === 'Period Closed'));
  assert.ok(year.cancelled.some((row) => row['集团编码'] === '00456'));
  assert.ok(!year.added.some((row) => row['集团名称'] === 'Period Non KPI'));

  const allProducts = await exportedSheets('period=year&kpiMode=0');
  assert.ok(allProducts.added.some((row) => row['集团名称'] === 'Period Non KPI'));
});

test('KPI achievement counts this year net, matches groups and keeps forecasts', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const insert = db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status,
     manager_name, start_time, status_time, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('KPI001', 'Kpi Group', 'KGP001', '互联网专线', '正常在用', '正常在用', '张凯', `${today} 09:00:00`, null, nowIso());
  insert.run('KPI001', 'Kpi Group', 'KGP002', '传输专线', '正常在用', '正常在用', '张凯', `${today} 09:00:00`, null, nowIso());
  insert.run('KPI001', 'Kpi Group Old', 'KGP003', '传输专线', '正式销户', '正式销户', '冯琼', '2020-01-01', `${today} 09:00:00`, nowIso());

  const stats = await (await request(`/api/stats?month=${today.slice(0, 7)}&kpiMode=1`)).json();
  const overview = await (await request('/api/kpi?kpiMode=1')).json();
  assert.equal(overview.target, 230);
  // Forecasts can be set from this month to the end of next year.
  const thisYear = Number(today.slice(0, 4));
  const monthNow = Number(today.slice(5, 7));
  assert.equal(overview.currentMonth, monthNow);
  assert.deepEqual(overview.months[0], { year: thisYear, month: monthNow });
  assert.equal(overview.months.length, 12 - monthNow + 1 + 12);
  assert.deepEqual(overview.months.at(-1), { year: thisYear + 1, month: 12 });
  assert.equal(overview.actual.added, stats.addedInCurrentYear);
  assert.equal(overview.actual.cancelled, stats.cancelledInCurrentYear);
  assert.equal(overview.actual.net, stats.addedInCurrentYear - stats.cancelledInCurrentYear);
  // The month-by-month series adds up to the year's totals, this month included.
  assert.deepEqual(overview.monthly.map((row) => row.month), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(overview.monthly.reduce((sum, row) => sum + row.added, 0), overview.actual.added);
  assert.equal(overview.monthly.reduce((sum, row) => sum + row.cancelled, 0), overview.actual.cancelled);
  const thisMonth = overview.monthly[Number(today.slice(5, 7)) - 1];
  assert.ok(thisMonth.added >= 2 && thisMonth.cancelled >= 1);
  const zhang = overview.managers.find((row) => row.manager_name === '张凯');
  assert.ok(zhang.added >= 2);
  assert.equal(zhang.net, zhang.added - zhang.cancelled);
  assert.equal(overview.forecast.added, 0);

  const groups = await (await request('/api/kpi/groups?q=KPI00')).json();
  assert.deepEqual(groups.find((row) => row.group_code === 'KPI001'), { group_code: 'KPI001', group_name: 'Kpi Group', manager_name: '张凯', source: 'ledger' });
  assert.deepEqual(await (await request('/api/kpi/groups?q=')).json(), []);

  const invalid = [
    { group_code: '', product_type: '互联网专线', line_count: 1, month: 11 },
    { group_code: 'KPI001', product_type: '不存在', line_count: 1, month: 11 },
    { group_code: 'KPI001', product_type: '互联网专线', line_count: 1, year: thisYear - 1, month: 12 },
    { group_code: 'KPI001', product_type: '互联网专线', line_count: 1, month: 13 },
    { group_code: 'KPI001', product_type: '互联网专线', line_count: 1, month: 12, confidence: 'sure' },
    { group_code: 'KPI001', product_type: '互联网专线', line_count: 0, month: 12 },
    { group_code: 'NEW999', product_type: '互联网专线', line_count: 1, month: 12, group_name: '' }
  ];
  for (const body of invalid) {
    assert.equal((await request('/api/kpi/forecasts', { method: 'POST', body })).status, 400);
  }

  // A known group takes the ledger's name and manager, whatever the form sent.
  const known = await request('/api/kpi/forecasts', {
    method: 'POST', body: { group_code: 'KPI001', group_name: 'typed', manager_name: '王倩', product_type: '互联网专线', line_count: 3, month: 12 }
  });
  assert.equal(known.status, 201);
  const knownRow = await known.json();
  assert.equal(knownRow.group_name, 'Kpi Group');
  assert.equal(knownRow.manager_name, '张凯');
  const fresh = await request('/api/kpi/forecasts', {
    method: 'POST', body: { group_code: 'NEW999', group_name: '新集团', manager_name: '王倩', product_type: 'SPN专线', line_count: 2, month: 12 }
  });
  assert.equal(fresh.status, 201);
  const freshRow = await fresh.json();

  const cancel = await request('/api/kpi/forecasts', {
    method: 'POST', body: { kind: 'cancelled', group_code: 'KPI001', product_type: '传输专线', line_count: 1, month: 12 }
  });
  assert.equal(cancel.status, 201);
  assert.equal((await cancel.json()).kind, 'cancelled');
  assert.equal((await request('/api/kpi/forecasts', {
    method: 'POST', body: { kind: 'moved', group_code: 'KPI001', product_type: '传输专线', line_count: 1, month: 12 }
  })).status, 400);

  let next = await (await request('/api/kpi?kpiMode=1')).json();
  assert.equal(next.forecast.added, 5);
  assert.equal(next.forecast.cancelled, 1);
  assert.equal(next.forecast.net, 4);
  assert.deepEqual(next.forecast.byMonth, { 12: { added: 5, cancelled: 1 } });
  assert.deepEqual(next.forecast.byConfidence.unrated, { added: 5, cancelled: 1 }, 'a forecast sent without a confidence level waits to be rated');
  assert.equal(next.forecast.expectedNet, next.actual.net + 5 - 1);

  // The year's target is editable and replaces the default.
  assert.equal((await request('/api/kpi/target', { method: 'PUT', body: { target: 0 } })).status, 400);
  assert.equal((await request('/api/kpi/target', { method: 'PUT', body: { target: 2.5 } })).status, 400);
  assert.equal((await request('/api/kpi/target', { method: 'PUT', body: { target: 260 } })).status, 200);
  next = await (await request('/api/kpi?kpiMode=1')).json();
  assert.equal(next.target, 260);
  assert.equal(next.defaultTarget, 230);

  assert.equal((await request(`/api/kpi/forecasts/${knownRow.id}`, { method: 'PATCH', body: { landed: true } })).status, 200);
  assert.equal((await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'PATCH', body: { line_count: 4 } })).status, 200);
  assert.equal((await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'PATCH', body: { line_count: -1 } })).status, 400);
  next = await (await request('/api/kpi?kpiMode=1')).json();
  assert.equal(next.forecast.added, 4);
  assert.equal(next.forecasts.find((row) => row.id === knownRow.id).landed, true);

  // Progress: partial landing lowers what still counts, and each update keeps its server time.
  const progressUrl = `/api/kpi/forecasts/${freshRow.id}/progress`;
  const update = (body) => request(progressUrl, { method: 'POST', body });
  assert.equal((await update({ note: '   ' })).status, 400);
  assert.equal((await update({ note: 'x'.repeat(501) })).status, 400);
  assert.equal((await update({ note: '超出', landed_count: 5 })).status, 400);
  assert.equal((await update({ note: '负数', landed_count: -1 })).status, 400);
  assert.equal((await update({ note: '小数', landed_count: 1.5 })).status, 400);
  assert.equal((await request('/api/kpi/forecasts/999999/progress', { method: 'POST', body: { note: 'x' } })).status, 404);
  assert.equal((await request('/api/kpi/forecasts/999999/progress')).status, 404);

  const beforeUpdate = Date.now();
  const noted = await update({ note: '已签合同，等施工', created_at: '2000-01-01T00:00:00Z' });
  assert.equal(noted.status, 201);
  const notedRow = await noted.json();
  assert.equal(notedRow.landed_count, 0, 'leaving the count out keeps it as it was');
  assert.equal(notedRow.latest_note, '已签合同，等施工');
  const stamped = new Date(notedRow.latest_at).getTime();
  assert.ok(stamped >= beforeUpdate - 1000 && stamped <= Date.now() + 1000, 'the time is the server clock, not the request');

  assert.equal((await update({ note: '开通 3 条', landed_count: 3 })).status, 201);
  next = await (await request('/api/kpi?kpiMode=1')).json();
  const partial = next.forecasts.find((row) => row.id === freshRow.id);
  assert.deepEqual([partial.line_count, partial.landed_count, partial.remaining, partial.landed], [4, 3, 1, false]);
  assert.equal(partial.latest_note, '开通 3 条');
  assert.equal(next.forecast.added, 1, 'only the part not yet landed still counts');
  assert.deepEqual(next.forecast.byMonth[12], { added: 1, cancelled: 1 });
  assert.equal(next.forecast.expectedNet, next.actual.net + 1 - 1);

  const history = await (await request(progressUrl)).json();
  // Changing the line count leaves its own line in the history.
  assert.deepEqual(history.entries.map((entry) => entry.note), ['开通 3 条', '已签合同，等施工', '预计条数：2 → 4']);
  assert.deepEqual(history.entries.map((entry) => entry.landed_count), [3, 0, 0]);
  assert.equal(history.entries[0].created_by, 'admin');

  assert.equal((await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'PATCH', body: { line_count: 2 } })).status, 400, 'fewer lines than have landed');

  // The one-click buttons act on the whole forecast and leave a trace.
  assert.equal((await (await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'PATCH', body: { landed: true } })).json()).remaining, 0);
  assert.equal((await (await request(progressUrl)).json()).entries[0].note, '标记为全部落地');
  const restored = await (await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'PATCH', body: { landed: false } })).json();
  assert.deepEqual([restored.landed_count, restored.remaining], [0, 4]);
  assert.equal(restored.latest_note, '恢复为预计');

  assert.equal((await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM kpi_forecast_progress WHERE forecast_id = ?').get(freshRow.id).count, 0, 'its history goes with it');
  assert.equal((await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'DELETE' })).status, 404);
  assert.equal((await request(`/api/kpi/forecasts/${freshRow.id}`, { method: 'DELETE' })).status, 404);
  next = await (await request('/api/kpi?kpiMode=1')).json();
  assert.equal(next.forecast.added, 0);
  assert.equal(next.forecast.cancelled, 1);
  assert.equal(next.forecasts.length, 2);
});

test('new lines are offered to the forecast they may answer, and nothing counts until confirmed', async () => {
  const path = join(tempDir, 'suggest.xlsx');
  const year = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date());
  const line = (code, values = {}) => ({
    '集团编码': 'SUG1', '集团名称': '建议集团', '集团产品编码': code, '产品名称': '互联网专线',
    '产品状态名称': '正常在用', '客户经理名称': '甲', '开始时间': `${year}-02-01`, ...values
  });
  const importRows = (rows) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows.map((row) => Object.fromEntries(excelHeaders.map((header) => [header, row[header] ?? '']))), { header: excelHeaders }), 'Sheet1');
    XLSX.writeFile(book, path);
    return importer.importExcel(path, 'suggest.xlsx');
  };
  const overview = async () => (await request('/api/kpi?kpiMode=1')).json();
  const forecastIn = (data, id) => data.forecasts.find((row) => row.id === id);
  const create = async (body) => (await (await request('/api/kpi/forecasts', { method: 'POST', body: { group_code: 'SUG1', group_name: '建议集团', manager_name: '甲', month: 12, ...body } })).json()).id;
  const decide = (id, lineId, action) => request(`/api/kpi/forecasts/${id}/matches`, { method: 'POST', body: { line_id: lineId, action } });
  const lineIdOf = (code) => db.prepare('SELECT id FROM leased_line WHERE group_product_code = ?').get(code).id;

  importRows([line('OLD1'), line('OLD2')]);
  const first = await create({ product_type: '互联网专线', line_count: 2 });
  const second = await create({ product_type: '互联网专线', line_count: 1 });
  const cancelling = await create({ kind: 'cancelled', product_type: '互联网专线', line_count: 1 });
  const before = (await overview()).forecast;
  assert.equal(forecastIn(await overview(), first).suggestions, 0, 'lines already there are not news');

  // The next report: another KPI product is offered with a flag; a non-KPI line and another group's are not.
  importRows([
    line('OLD1'),
    line('OLD2', { '产品状态名称': '正式销户', '状态时间': `${year}-10-01` }),
    line('NEW1'),
    line('NEW2', { '产品名称': '传输专线' }),
    line('NEW3', { '产品名称': '其他产品' }),
    line('NEW4', { '集团编码': 'SUG2', '集团名称': '别的集团' })
  ]);
  let data = await overview();
  assert.equal(forecastIn(data, first).suggestions, 2);
  assert.equal(forecastIn(data, second).suggestions, 2);
  assert.equal(forecastIn(data, cancelling).suggestions, 1);
  assert.equal(forecastIn(data, first).landed_count, 0, 'nothing lands on its own');
  assert.deepEqual([data.forecast.added, data.forecast.cancelled], [before.added, before.cancelled], 'suggestions alone change no number');

  const detail = await (await request(`/api/kpi/forecasts/${first}/progress`)).json();
  assert.deepEqual(Object.fromEntries(detail.suggestions.map((item) => [item.group_product_code, item.sameProduct])), { NEW1: true, NEW2: false });

  assert.equal((await decide(first, lineIdOf('NEW3'), 'confirm')).status, 409, 'only what is on offer can be answered');
  assert.equal((await decide(first, lineIdOf('NEW1'), 'other')).status, 400);
  assert.equal((await decide(999999, lineIdOf('NEW1'), 'confirm')).status, 404);

  // Confirming counts one line, leaves a trace, and takes the line off every other forecast.
  const confirmed = await decide(first, lineIdOf('NEW1'), 'confirm');
  assert.equal(confirmed.status, 200);
  const afterConfirm = await confirmed.json();
  assert.deepEqual([afterConfirm.forecast.landed_count, afterConfirm.forecast.remaining], [1, 1]);
  assert.match(afterConfirm.forecast.latest_note, /确认落地 1 条：NEW1/);
  data = await overview();
  assert.equal(data.forecast.added, before.added - 1);
  assert.equal(forecastIn(data, second).suggestions, 1, 'NEW2 is still open; NEW1 is taken');
  assert.equal((await decide(second, lineIdOf('NEW1'), 'confirm')).status, 409, 'a line counts once');

  // Dismissing affects only that forecast.
  assert.equal((await decide(first, lineIdOf('NEW2'), 'dismiss')).status, 200);
  data = await overview();
  assert.equal(forecastIn(data, first).suggestions, 0);
  assert.equal(forecastIn(data, first).landed_count, 1);
  assert.equal(forecastIn(data, second).suggestions, 1);

  // A filled forecast stops asking, and answering it is refused.
  assert.equal((await decide(second, lineIdOf('NEW2'), 'confirm')).status, 200);
  assert.equal(forecastIn(await overview(), second).suggestions, 0);
  assert.equal((await decide(second, lineIdOf('NEW2'), 'confirm')).status, 409);

  // A cancellation forecast is offered the line that was cancelled.
  const cancelDetail = await (await request(`/api/kpi/forecasts/${cancelling}/progress`)).json();
  assert.deepEqual(cancelDetail.suggestions.map((item) => item.group_product_code), ['OLD2']);
  const cancelConfirmed = await (await decide(cancelling, lineIdOf('OLD2'), 'confirm')).json();
  assert.match(cancelConfirmed.forecast.latest_note, /确认销户 1 条：OLD2/);

  // Back to all forecast frees its confirmed lines to be offered again.
  const restored = await (await request(`/api/kpi/forecasts/${second}`, { method: 'PATCH', body: { landed: false } })).json();
  assert.equal(restored.landed_count, 0);
  assert.equal(forecastIn(await overview(), second).suggestions, 1);

  // Through the real upload route the answer says how many are waiting. The uploaded file is
  // deleted once it has been read: the customer list is not kept on disk.
  const uploads = join(process.cwd(), 'uploads');
  const existing = new Set(readdirSync(uploads));
  importRows([line('OLD1'), line('OLD2', { '产品状态名称': '正式销户', '状态时间': `${year}-10-01` }), line('NEW1'), line('NEW2', { '产品名称': '传输专线' }), line('NEW3', { '产品名称': '其他产品' }), line('NEW4', { '集团编码': 'SUG2', '集团名称': '别的集团' })]);
  const form = new FormData();
  form.append('file', new Blob([readFileSync(path)]), 'suggest.xlsx');
  const uploaded = await request('/api/import', { method: 'POST', body: form });
  assert.deepEqual(readdirSync(uploads).filter((name) => !existing.has(name)), [], 'the upload is gone after the import');
  assert.equal(uploaded.status, 200);
  assert.equal((await uploaded.json()).forecastSuggestions, 1);

  assert.equal((await request(`/api/kpi/forecasts/${first}`, { method: 'DELETE' })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM kpi_forecast_match WHERE forecast_id = ?').get(first).c, 0);
  for (const id of [second, cancelling]) await request(`/api/kpi/forecasts/${id}`, { method: 'DELETE' });
});

test('backups are readable copies, kept by kind, and weekly ones fall due after seven days', async () => {
  const { createBackupService } = await import('../server/lib/backup.js');
  const { dbPath } = await import('../server/lib/db.js');
  const dir = join(tempDir, 'backup-unit');
  let clock = new Date('2026-11-01T00:00:00Z');
  const backups = createBackupService({ db, dbPath, dir, now: () => clock });

  assert.equal(backups.weeklyDue(), true, 'no weekly backup yet');
  const weekly = await backups.create('weekly', { detail: '测试' });
  assert.equal(backups.weeklyDue(), false);
  clock = new Date('2026-11-07T23:59:59Z');
  assert.equal(backups.weeklyDue(), false);
  clock = new Date('2026-11-08T00:00:00Z');
  assert.equal(backups.weeklyDue(), true);

  // The file unpacks into a database with the same data.
  const lines = db.prepare('SELECT COUNT(*) AS c FROM leased_line').get().c;
  const copyPath = join(tempDir, 'backup-copy.db');
  writeFileSync(copyPath, gunzipSync(readFileSync(join(dir, weekly.name))));
  const copy = new DatabaseSync(copyPath, { readOnly: true });
  assert.equal(copy.prepare('SELECT COUNT(*) AS c FROM leased_line').get().c, lines);
  copy.close();
  assert.equal(weekly.counts.leasedLines, lines);
  assert.ok(weekly.size > 0 && weekly.databaseSize > 0);

  // Each kind keeps its own newest few; the oldest manual one goes, the weekly one stays.
  const manual = [];
  for (let index = 0; index < 11; index += 1) {
    clock = new Date(clock.getTime() + 1000);
    manual.push(await backups.create('manual'));
  }
  const kept = backups.list();
  assert.equal(kept.filter((item) => item.reason === 'manual').length, 10);
  assert.ok(!kept.some((item) => item.name === manual[0].name));
  assert.ok(kept.some((item) => item.name === weekly.name));
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.db.gz')).length, 11);
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('.')).length, 0, 'no temporary files left');
  assert.equal(backups.file('../ledger.db'), null);
  assert.equal(backups.file(manual[0].name), null);
  assert.ok(backups.file(weekly.name));
  await assert.rejects(backups.create('nope'), /未知的备份原因/);
});

test('a rollback puts one kind of data back, backs up first, and can itself be undone', async () => {
  const { createBackupService } = await import('../server/lib/backup.js');
  const { dbPath } = await import('../server/lib/db.js');
  const backups = createBackupService({ db, dbPath, dir: join(tempDir, 'backup-restore') });
  const at = nowIso();
  const lineId = Number(db.prepare("INSERT INTO leased_line (group_code, group_product_code, product_name, product_status_name, updated_at) VALUES ('RSG', 'RS1', '互联网专线', '正常在用', ?)").run(at).lastInsertRowid);
  db.prepare("INSERT INTO line_warning_mark (line_id, mark, updated_at) VALUES (?, 'remind', ?)").run(lineId, at);
  db.prepare("INSERT INTO strategic_customer (group_code, group_name, manager_name) VALUES ('RSG1', '战客一', '冯琼')").run();
  const users = db.prepare('SELECT COUNT(*) AS c FROM auth_user').get().c;
  const backup = await backups.create('manual');

  // After the backup: a wrong import changes a line and adds one, a manual edit, a forecast, a new strategic group.
  db.prepare("UPDATE leased_line SET product_status_name = '正式销户', updated_at = ? WHERE id = ?").run(`${at}x`, lineId);
  db.prepare("INSERT INTO leased_line (group_code, group_product_code, product_name, product_status_name) VALUES ('RSG', 'RS2', '互联网专线', '正常在用')").run();
  db.prepare("INSERT INTO import_batch (id, file_name, status, imported_at) VALUES ('RS-BATCH', '导错的清单.xlsx', 'finished', ?)").run(at);
  db.prepare("INSERT INTO change_log (leased_line_id, field_name, old_value, new_value, changed_by) VALUES (?, 'remark', '', '手工', 'admin')").run(lineId);
  db.prepare("INSERT INTO kpi_forecast (year, month, group_code, group_name, manager_name, product_type, line_count, created_at, updated_at, kind) VALUES (2026, 12, 'RSG', '集团', '冯琼', '互联网专线', 1, ?, ?, 'added')").run(at, at);
  db.prepare("INSERT INTO strategic_customer (group_code, group_name, manager_name) VALUES ('RSG2', '战客二', '冯琼')").run();

  const preview = await backups.preview(backup.name, 'ledger');
  assert.deepEqual(preview.imports.map((item) => item.fileName), ['导错的清单.xlsx']);
  assert.deepEqual([preview.linesAdded, preview.linesChanged, preview.linesRemoved, preview.manualEdits, preview.forecastsChanged], [1, 1, 0, 1, 1]);
  const lineRow = preview.tables.find((row) => row.table === 'leased_line');
  assert.equal(lineRow.current, lineRow.backup + 1);
  await assert.rejects(backups.preview(backup.name, 'everything'), /请选择要回退的数据范围/);
  await assert.rejects(backups.restore('ledger-20260101T000000Z-manual-000000.db.gz', 'ledger'), /找不到/);

  const status = (code) => db.prepare('SELECT product_status_name AS s FROM leased_line WHERE group_product_code = ?').get(code)?.s ?? null;
  const result = await backups.restore(backup.name, 'ledger');
  assert.equal(result.before.reason, 'before-restore');
  assert.deepEqual([status('RS1'), status('RS2')], ['正常在用', null]);
  assert.equal(db.prepare('SELECT mark FROM line_warning_mark WHERE line_id = ?').get(lineId).mark, 'remind', 'marks come back with their line');
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM import_batch WHERE id = 'RS-BATCH'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM kpi_forecast WHERE group_code = 'RSG'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM strategic_customer WHERE group_code = 'RSG2'").get().c, 1, 'the strategic list is not part of 台账类数据');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM auth_user').get().c, users);

  // Rolling back to the "before" backup undoes the rollback.
  await backups.restore(result.before.name, 'ledger');
  assert.deepEqual([status('RS1'), status('RS2')], ['正式销户', '正常在用']);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM kpi_forecast WHERE group_code = 'RSG'").get().c, 1);

  await backups.restore(backup.name, 'strategic');
  assert.deepEqual(db.prepare("SELECT group_code FROM strategic_customer WHERE group_code LIKE 'RSG%' ORDER BY 1").all().map((row) => row.group_code), ['RSG1']);
  assert.equal(status('RS2'), '正常在用', 'the ledger is not part of 战客清单');
  assert.equal(backups.list().filter((item) => item.reason === 'before-restore').length, 3);

  await backups.restore(backup.name, 'ledger');
  db.prepare('DELETE FROM leased_line WHERE id = ?').run(lineId);
  db.exec("DELETE FROM strategic_customer WHERE group_code LIKE 'RSG%'");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM leased_line WHERE group_product_code LIKE 'RS%'").get().c, 0);
});

test('imports back up first, and a backup downloads only with the authenticator code', async () => {
  const listed = async () => (await (await request('/api/settings/backups')).json()).backups;
  const before = await listed();

  // A file that fails to import still gets its backup first.
  const uploads = join(process.cwd(), 'uploads');
  const existing = new Set(readdirSync(uploads));
  const form = new FormData();
  form.append('file', new Blob(['not a workbook']), 'broken.xlsx');
  const failed = await request('/api/import', { method: 'POST', body: form });
  for (const name of readdirSync(uploads)) if (!existing.has(name)) rmSync(join(uploads, name), { force: true });
  assert.equal(failed.status, 400);
  let after = await listed();
  assert.equal(after.length, before.length + 1);
  assert.deepEqual([after[0].reason, after[0].detail], ['ledger-import', 'broken.xlsx']);

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['集团编码', '集团名称', '客户经理'], ['BK001', '备份测试', '冯琼']]), 'S');
  const strategicForm = new FormData();
  strategicForm.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), 'zk.xlsx');
  const { token } = await (await request('/api/strategic/preview', { method: 'POST', body: strategicForm })).json();
  const committed = await (await request('/api/strategic/commit', { method: 'POST', body: { token } })).json();
  assert.ok(committed.backup);
  assert.equal(committed.backupError, '');
  after = await listed();
  assert.equal(after[0].reason, 'strategic-import');
  assert.equal(after[0].counts.strategicCustomers, 0, 'taken before the list was replaced');
  db.exec('DELETE FROM strategic_customer; DELETE FROM strategic_import');

  const manual = await request('/api/settings/backups', { method: 'POST' });
  assert.equal(manual.status, 201);
  const { name } = await manual.json();

  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  assert.equal((await request(`/api/settings/backups/${name}/download`, { method: 'POST', body: { code: '000000' } })).status, 403);
  assert.equal((await request('/api/settings/backups/..%2Fledger.db/download', { method: 'POST', body: { code: totp(secret) } })).status, 404);
  const download = await request(`/api/settings/backups/${name}/download`, { method: 'POST', body: { code: totp(secret) } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), new RegExp(name.replaceAll('.', '\\.')));
  assert.ok(gunzipSync(Buffer.from(await download.arrayBuffer())).subarray(0, 15).toString() === 'SQLite format 3');
  // Rolling back over HTTP needs the code too, and is logged.
  const scopeOnly = await request(`/api/settings/backups/${name}/restore-preview`, { method: 'POST', body: { scope: 'strategic' } });
  assert.equal(scopeOnly.status, 200);
  assert.equal((await scopeOnly.json()).tables.length, 2);
  assert.equal((await request(`/api/settings/backups/${name}/restore`, { method: 'POST', body: { scope: 'strategic', code: '000000' } })).status, 403);
  assert.equal((await request(`/api/settings/backups/${name}/restore`, { method: 'POST', body: { scope: 'all', code: totp(secret) } })).status, 400);
  const rolledBack = await request(`/api/settings/backups/${name}/restore`, { method: 'POST', body: { scope: 'strategic', code: totp(secret) } });
  assert.equal(rolledBack.status, 200);
  const restoredResult = await rolledBack.json();
  assert.equal(restoredResult.before.reason, 'before-restore');

  const events = db.prepare("SELECT event, detail FROM security_log WHERE event LIKE 'backup_%' ORDER BY id").all();
  assert.deepEqual(events.map((row) => row.event), ['backup_created', 'backup_downloaded', 'backup_restored']);
  assert.deepEqual(events.slice(0, 2).map((row) => row.detail), [name, name]);
  assert.match(events[2].detail, new RegExp(`战客清单回退到 ${name.replaceAll('.', '\\.')}.*${restoredResult.before.name.replaceAll('.', '\\.')}`));
  assert.equal((await request('/api/settings/backups', {}, false)).status, 401);
  db.exec("DELETE FROM auth_attempt; DELETE FROM security_log WHERE event LIKE 'code_%' OR event LIKE 'backup_%'");
});

test('status changes are sorted into 转正常, 转复机, 转销户, 转停机 and the rest', async () => {
  const { statusChangeType, diffLine } = await import('../server/lib/ledger-changes.js');
  const cases = [
    ['临时生成资料', '正常在用', 'normalized'],
    ['停机', '正常在用', 'resumed'],
    ['停机执行中', '正常在用', 'resumed'],
    ['正常在用', '销户(订单处理中)', 'cancelled'],
    ['停机执行中', '正式销户', 'cancelled'],
    ['停机', '欠费销户', 'cancelled'],
    ['销户(订单处理中)', '正式销户', 'status'],
    ['临时生成资料', '正式销户', 'status'],
    ['正常在用', '停机执行中', 'stopped'],
    ['停机执行中', '停机', 'stopped'],
    ['正常在用', '回退（注销）', 'status'],
    ['', '正常在用', 'status']
  ];
  for (const [from, to, expected] of cases) assert.equal(statusChangeType(from, to), expected, `${from || '空'} → ${to}`);
  const [change] = diffLine({ product_status_name: '停机' }, { product_status_name: '正常在用', status_time: '2026-11-01' });
  assert.deepEqual([change.type, change.oldValue, change.newValue], ['resumed', '停机', '正常在用']);
});

test('a database that ran the v2.1.4beta branch keeps its old tables aside and imports work', async () => {
  const { createStrategicRouter } = await import('../server/lib/strategic.js');
  const old = new DatabaseSync(':memory:');
  old.exec('PRAGMA foreign_keys = ON;');
  // The beta's own tables, under the name the release uses too.
  old.exec(`CREATE TABLE strategic_import (
      id TEXT PRIMARY KEY, file_name TEXT NOT NULL, sheet_name TEXT NOT NULL,
      created_by TEXT NOT NULL, created_at TEXT NOT NULL, committed_at TEXT,
      status TEXT NOT NULL, base_id TEXT, rows_json TEXT NOT NULL,
      source_rows INTEGER NOT NULL, duplicate_rows INTEGER NOT NULL);
    CREATE TABLE strategic_group (
      group_code TEXT PRIMARY KEY, group_name TEXT NOT NULL, manager_name TEXT NOT NULL,
      region_name TEXT NOT NULL, extra_json TEXT NOT NULL, batch_id TEXT NOT NULL REFERENCES strategic_import(id));
    INSERT INTO strategic_import VALUES ('B1', 'beta.xlsx', 'S', 'admin', 'x', 'x', 'committed', NULL, '[]', 1, 0);
    INSERT INTO strategic_group VALUES ('G1', '旧战客', '甲', '', '{}', 'B1');
    CREATE TABLE leased_line (id INTEGER PRIMARY KEY, group_code TEXT, group_name TEXT, group_product_code TEXT, group_user_name TEXT,
      product_name TEXT, product_status_name TEXT, ledger_status TEXT, bandwidth TEXT, manager_name TEXT,
      start_time TEXT, status_time TEXT, actual_monthly_fee REAL, package_fee REAL);
    INSERT INTO leased_line (group_code, product_status_name, product_name) VALUES ('BG1', '正常在用', '互联网专线');`);
  const deps = { db: old, leasedLineSource: () => 'leased_line', currentUser: () => ({ username: 'admin' }) };
  const app = express();
  app.use(express.json());
  app.use('/s', createStrategicRouter(deps));
  createStrategicRouter(deps); // A second start changes nothing.
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/s`;
  try {
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'strategic%' ORDER BY name").all().map((row) => row.name);
    assert.deepEqual(tables, ['strategic_customer', 'strategic_group', 'strategic_import', 'strategic_import_v214beta']);
    assert.equal(old.prepare('SELECT file_name FROM strategic_import_v214beta').get().file_name, 'beta.xlsx', 'the beta rows are kept');
    assert.match(old.prepare("SELECT sql FROM sqlite_master WHERE name = 'strategic_group'").get().sql, /REFERENCES "?strategic_import_v214beta"?/);

    const empty = await fetch(base);
    assert.equal(empty.status, 200, await empty.clone().text());
    assert.equal((await empty.json()).list, null);

    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['集团编码', '集团名称', '客户经理'], ['BG1', '战客', '冯琼']]), 'S');
    const form = new FormData();
    form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), 'zk.xlsx');
    const { token } = await (await fetch(`${base}/preview`, { method: 'POST', body: form })).json();
    const committed = await fetch(`${base}/commit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    assert.equal(committed.status, 200);
    const listed = await (await fetch(base)).json();
    assert.equal(listed.list.row_count, 1);
    assert.equal(listed.groups[0].status, 'penetrated');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    old.close();
  }
});

test('strategic customer list sorts groups into penetrated, lost and untouched', async () => {
  const insert = db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, package_fee, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const line = (group, code, product, status, start = '2025-03-01', statusTime = null, fee = 100) =>
    insert.run(group, `台账${group}`, code, product, status, status, '张凯', start, statusTime, fee, nowIso());
  line('ZK001', 'ZKL1', '互联网专线', '正常在用');
  line('ZK001', 'ZKL2', '传输专线', '正式销户', '2024-01-01', '2026-02-01');
  line('ZK002', 'ZKL3', '互联网专线', '欠费销户', '2024-01-01', '2026-05-06');
  line('ZK003', 'ZKL4', '互联网专线', '回退（注销）');
  line('00ZK5', 'ZKL5', '其他产品', '停机');

  // A title row above the header, rows with missing fields, a duplicate, and a code with leading zeros.
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['2026年战客名单'],
    ['序号', '集团编码', '集团名称', '客户经理'],
    [1, 'ZK001', '战客一', '冯琼'],
    [2, 'ZK002', '战客二', '王倩'],
    [3, 'ZK003', '战客三', '冯琼'],
    [4, 'ZK004', '战客四', '王倩'],
    [5, '00ZK5', '战客五', '冯琼'],
    [6, '', '没有编码', '冯琼'],
    [7, 'ZK006', '', ''],
    [8, 'ZK001', '重复', '王倩']
  ]), '名单');
  const preview = async (bytes, name = 'zk.xlsx') => {
    const form = new FormData();
    form.append('file', new Blob([bytes]), name);
    return request('/api/strategic/preview', { method: 'POST', body: form });
  };
  const bytes = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });

  assert.equal((await request('/api/strategic?kpiMode=1')).status, 200);
  assert.equal((await request('/api/strategic?kpiMode=1', {}, false)).status, 401);

  const noCodeBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(noCodeBook, XLSX.utils.aoa_to_sheet([['名称'], ['某集团']]), 'S');
  const refused = await preview(XLSX.write(noCodeBook, { type: 'buffer', bookType: 'xlsx' }));
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /集团编码/);
  const twoColumnBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(twoColumnBook, XLSX.utils.aoa_to_sheet([['集团编码', '集团名称'], ['ZK001', '战客一']]), 'S');
  const twoColumns = await preview(XLSX.write(twoColumnBook, { type: 'buffer', bookType: 'xlsx' }));
  assert.equal(twoColumns.status, 400);
  assert.match((await twoColumns.json()).error, /缺少“客户经理”列/);

  // The template has the three required columns, 集团编码 formatted as text, and no sample groups.
  const template = await request('/api/strategic/template');
  assert.equal(template.status, 200);
  assert.match(template.headers.get('content-disposition'), /strategic-customer-template\.xlsx/);
  const templateBook = XLSX.read(Buffer.from(await template.arrayBuffer()), { type: 'buffer', cellNF: true, sheetStubs: true });
  assert.deepEqual(templateBook.SheetNames, ['战客清单', '填写说明']);
  assert.deepEqual(XLSX.utils.sheet_to_json(templateBook.Sheets['战客清单'], { header: 1 })[0], ['集团编码', '集团名称', '客户经理']);
  assert.equal(templateBook.Sheets['战客清单'].A2.z, '@');
  assert.equal((await (await preview(Buffer.from(await (await request('/api/strategic/template')).arrayBuffer()))).json()).error, '清单里没有战客集团');

  const previewResponse = await preview(bytes);
  assert.equal(previewResponse.status, 200);
  const shown = await previewResponse.json();
  assert.deepEqual([shown.rowCount, shown.incomplete, shown.duplicates, shown.inLedger, shown.replacing], [5, 2, 1, 4, false]);
  assert.deepEqual(shown.incompleteRows, [{ row: 8, missing: ['集团编码'] }, { row: 9, missing: ['集团名称', '客户经理'] }]);
  assert.equal(shown.columns.manager_name, '客户经理');
  assert.equal((await (await request('/api/strategic?kpiMode=1')).json()).groups.length, 0, 'a preview changes nothing');

  assert.equal((await request('/api/strategic/commit', { method: 'POST', body: { token: 'nope' } })).status, 409);
  const committed = await request('/api/strategic/commit', { method: 'POST', body: { token: shown.token } });
  assert.equal(committed.status, 200);
  assert.equal((await request('/api/strategic/commit', { method: 'POST', body: { token: shown.token } })).status, 409, 'a preview is used once');

  const byCode = (data) => Object.fromEntries(data.groups.map((row) => [row.groupCode, row]));
  let data = await (await request('/api/strategic?kpiMode=1')).json();
  let groups = byCode(data);
  assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([code, row]) => [code, row.status])), {
    ZK001: 'penetrated', ZK002: 'lost', ZK003: 'untouched', ZK004: 'untouched', '00ZK5': 'untouched'
  });
  assert.deepEqual([groups.ZK001.activeLines, groups.ZK001.cancelledLines, groups.ZK001.activeMonthlyFee], [1, 1, 100]);
  assert.equal(groups.ZK001.managerName, '冯琼', 'the manager comes from the list, not the ledger');
  assert.equal(groups.ZK002.managerName, '王倩');
  assert.equal(groups.ZK002.lastCancelledAt, '2026-05-06');
  assert.deepEqual([data.summary.total, data.summary.penetrated, data.summary.lost, data.summary.untouched], [5, 1, 1, 3]);
  assert.equal(data.summary.penetrationRate, 0.2);
  assert.equal(data.list.row_count, 5);

  // Outside the KPI products the stopped line counts, and leading zeros still match.
  data = await (await request('/api/strategic?kpiMode=0')).json();
  assert.equal(byCode(data)['00ZK5'].status, 'penetrated');

  const detail = await (await request('/api/strategic/groups/ZK001?kpiMode=1')).json();
  assert.equal(detail.group.status, 'penetrated');
  assert.deepEqual(detail.lines.map((row) => [row.group_product_code, row.kind]), [['ZKL1', 'active'], ['ZKL2', 'cancelled']]);
  assert.equal((await request('/api/strategic/groups/NOTLISTED')).status, 404);

  // A new list replaces the old one as a whole.
  const smaller = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(smaller, XLSX.utils.aoa_to_sheet([['集团编码', '集团名称', '客户经理'], ['ZK002', '战客二', '王倩'], ['ZK009', '新战客', '冯琼']]), 'S');
  const second = await (await preview(XLSX.write(smaller, { type: 'buffer', bookType: 'xlsx' }))).json();
  assert.deepEqual([second.replacing, second.added, second.removed], [true, 1, 4]);
  await request('/api/strategic/commit', { method: 'POST', body: { token: second.token } });
  data = await (await request('/api/strategic?kpiMode=1')).json();
  assert.deepEqual(data.groups.map((row) => row.groupCode).sort(), ['ZK002', 'ZK009']);
  db.exec("DELETE FROM strategic_customer; DELETE FROM leased_line WHERE group_product_code LIKE 'ZKL%'");
});

test('the workbench sums up the latest import, KPI progress, open warnings and strategic changes', async () => {
  const path = join(tempDir, 'workbench.xlsx');
  const year = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date());
  const line = (code, values = {}) => ({
    '集团编码': 'WB1', '集团名称': '工作台集团', '集团产品编码': code, '产品名称': '互联网专线',
    '产品状态名称': '正常在用', '客户经理名称': '甲', '客户经理工号': 'A1', '开始时间': `${year}-02-01`, '活动套餐资费': '100', ...values
  });
  function importRows(rows) {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows.map((row) => Object.fromEntries(excelHeaders.map((header) => [header, row[header] ?? '']))), { header: excelHeaders }), 'Sheet1');
    XLSX.writeFile(book, path);
    return importer.importExcel(path, 'workbench.xlsx');
  }
  db.exec("INSERT INTO strategic_customer (group_code, group_name, manager_name) VALUES ('WB1', '战客甲', '冯琼'), ('WB2', '战客乙', '王倩'), ('WB3', '战客丙', '王倩')");
  importRows([line('WBL1'), line('WBL3', { '集团编码': 'WB3' })]);
  const latest = importRows([
    line('WBL1', { '产品状态名称': '正式销户', '状态时间': `${year}-03-01` }),
    line('WBL2', { '集团编码': 'WB2' }),
    line('WBL3', { '集团编码': 'WB3', '产品状态名称': '停机', '状态时间': `${year}-03-01`, '总欠费': '50' })
  ]);

  const read = async () => (await request('/api/workbench?kpiMode=1')).json();
  const data = await read();
  assert.equal(data.latestImport.id, latest.batchId);
  assert.equal(data.latestImport.fileName, 'workbench.xlsx');
  assert.deepEqual([data.latestImport.changes.counts.added, data.latestImport.changes.counts.cancelled, data.latestImport.changes.counts.stopped], [1, 1, 1]);

  // WB1 lost its only line, WB2 got its first, WB3 still has a line in service (停机 counts).
  assert.equal(data.strategic.listed, true);
  const moves = Object.fromEntries(data.strategic.changes.map((row) => [row.groupCode, `${row.from}→${row.to}`]));
  assert.deepEqual(moves, { WB1: 'penetrated→lost', WB2: 'untouched→penetrated' });
  const wb1 = data.strategic.changes.find((row) => row.groupCode === 'WB1');
  assert.deepEqual(wb1.lines.map((item) => [item.groupProductCode, item.before, item.after]), [['WBL1', '正常在用', '正式销户']]);
  assert.equal(data.strategic.changes.find((row) => row.groupCode === 'WB2').lines[0].before, null, 'a new line has no state before');

  // The KPI figures are the KPI page's own.
  const kpi = await (await request('/api/kpi?kpiMode=1')).json();
  assert.deepEqual(data.kpi.actual, kpi.actual);
  assert.equal(data.kpi.target, kpi.target);
  assert.equal(data.kpi.gap, kpi.target - kpi.actual.net);
  assert.equal(data.kpi.gapAfterForecast, kpi.target - kpi.forecast.expectedNet);
  assert.equal(data.kpi.perMonth, data.kpi.gap > 0 ? Math.ceil(data.kpi.gap / data.kpi.monthsLeft) : 0);
  assert.ok(data.kpi.monthsLeft >= 1 && data.kpi.monthsLeft <= 12);

  // An unmarked warning line counts until someone marks it.
  const stopped = db.prepare("SELECT id FROM leased_line WHERE group_product_code = 'WBL3'").get().id;
  assert.ok(data.warnings.unmarked >= 1);
  assert.equal(data.warnings.unmarked, Object.values(data.warnings.byLevel).reduce((sum, value) => sum + value, 0));
  await request(`/api/warnings/${stopped}`, { method: 'PATCH', body: { mark: 'remind' } });
  assert.equal((await read()).warnings.unmarked, data.warnings.unmarked - 1);

  // Without a strategic list there is nothing to compare.
  db.exec("DELETE FROM strategic_customer WHERE group_code LIKE 'WB%'");
  const withoutList = await read();
  assert.deepEqual([withoutList.strategic.listed, withoutList.strategic.changes.length], [false, 0]);
  assert.equal((await request('/api/workbench', {}, false)).status, 401);
  db.exec("DELETE FROM line_warning_mark WHERE line_id IN (SELECT id FROM leased_line WHERE group_product_code LIKE 'WBL%'); DELETE FROM leased_line WHERE group_product_code LIKE 'WBL%'");
});

test('KPI forecasts carry a confidence level, open months, overdue marks, next year reserve and time pace', async () => {
  const { createKpiRouter: kpiRouterFor } = await import('../server/lib/kpi.js');
  const rules = await import('../server/lib/ledger-rules.js');
  // A fixed day, so the calendar rules do not depend on when the tests run.
  const today = () => ({ year: 2026, month: 11, day: 10, dayOfYear: 314, daysInYear: 365 });
  const router = kpiRouterFor({
    db,
    leasedLineSource: serverModule.leasedLineSource,
    currentUser: () => null,
    currentPeriod: () => ({ year: 2026, yearStart: '2026-01-01', nextYearStart: '2027-01-01' }),
    addedStatuses: rules.addedStatuses,
    cancelledStatuses: rules.cancelledStatuses,
    productTypes: rules.kpiProductNames,
    today
  });
  const insert = db.prepare(`INSERT INTO kpi_forecast (year, month, kind, group_code, group_name, manager_name, product_type, line_count, landed_count, confidence, created_at, updated_at)
    VALUES (?, ?, ?, 'CONF', '把握集团', '甲', '互联网专线', ?, ?, ?, ?, ?)`);
  const at = nowIso();
  insert.run(2026, 9, 'added', 3, 1, 'possible', at, at); // two of three still to land, and September has passed
  insert.run(2026, 12, 'added', 4, 0, 'certain', at, at);
  insert.run(2026, 12, 'cancelled', 1, 0, 'likely', at, at);
  insert.run(2026, 10, 'added', 2, 2, 'watch', at, at); // landed in full: not overdue
  insert.run(2027, 3, 'added', 5, 0, 'watch', at, at); // next year's reserve
  const base = router.overview({ kpiMode: '1' });
  const mine = (rows) => rows.filter((row) => row.group_code === 'CONF');

  assert.deepEqual(base.months.slice(0, 3), [{ year: 2026, month: 11 }, { year: 2026, month: 12 }, { year: 2027, month: 1 }]);
  assert.equal(base.currentMonth, 11);
  assert.deepEqual(mine(base.forecasts).map((row) => [row.month, row.overdue]), [[9, true], [10, false], [12, false], [12, false]]);
  assert.ok(base.forecast.overdue.forecasts >= 1 && base.forecast.overdue.added >= 2);
  assert.deepEqual(mine(base.reserve).map((row) => [row.year, row.month, row.confidence]), [[2027, 3, 'watch']]);
  assert.ok(!base.forecasts.some((row) => row.year === 2027), 'the reserve never counts toward this year');
  assert.ok(base.forecast.byConfidence.certain.added >= 4);
  assert.ok(base.forecast.byConfidence.likely.cancelled >= 1);
  assert.ok(base.forecast.byConfidence.possible.added >= 2);
  assert.equal(Object.values(base.forecast.byConfidence).reduce((sum, level) => sum + level.added, 0), base.forecast.added);
  assert.deepEqual(base.pace, { elapsed: 314 / 365, dayOfYear: 314, daysInYear: 365, expected: Math.round(base.target * 314 / 365) });

  // Over HTTP: rating and moving a forecast are checked and leave a line in its progress.
  const created = await request('/api/kpi/forecasts', {
    method: 'POST', body: { group_code: 'CONF2', group_name: '把握集团二', manager_name: '甲', product_type: '互联网专线', line_count: 1, month: 12, confidence: 'possible' }
  });
  assert.equal(created.status, 201);
  const id = (await created.json()).id;
  const patch = (body) => request(`/api/kpi/forecasts/${id}`, { method: 'PATCH', body });
  assert.equal((await patch({ confidence: 'sure' })).status, 400);
  assert.equal((await patch({ year: 2000, month: 12 })).status, 400);
  const rated = await patch({ confidence: 'certain' });
  assert.equal(rated.status, 200);
  assert.equal((await rated.json()).confidence, 'certain');
  const thisYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date()));
  const moved = await patch({ year: thisYear + 1, month: 2 });
  assert.equal(moved.status, 200);
  const movedRow = await moved.json();
  assert.deepEqual([movedRow.year, movedRow.month], [thisYear + 1, 2]);
  const notes = (await (await request(`/api/kpi/forecasts/${id}/progress`)).json()).entries.map((entry) => entry.note);
  assert.deepEqual(notes, [`预计月份：${thisYear}年12月 → ${thisYear + 1}年2月`, '把握度：在谈 → 已签约']);

  db.exec("DELETE FROM kpi_forecast WHERE group_code IN ('CONF', 'CONF2')");
});

test('KPI across years: next year set up ahead, a past year still shown, its open forecasts carried over and its result settled', async () => {
  const rules = await import('../server/lib/ledger-rules.js');
  const { createMonthlyReport } = await import('../server/lib/monthly-report.js');
  // A clock of its own: December 2041, then January 2042.
  let now = { year: 2041, month: 12, day: 22, dayOfYear: 356, daysInYear: 365 };
  const router = createKpiRouter({
    db, leasedLineSource: serverModule.leasedLineSource, currentUser: () => ({ username: 'tester' }),
    currentPeriod: () => ({ year: now.year }), addedStatuses: rules.addedStatuses, cancelledStatuses: rules.cancelledStatuses,
    productTypes: rules.kpiProductNames, today: () => now
  });
  const app = express();
  app.use(express.json());
  app.use('/kpi', router);
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}/kpi${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, updated_at)
    VALUES ('YR1', '跨年集团', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const line = (code, status, manager, start, statusTime = null, product = '互联网专线') => insert.run(code, product, status, status, manager, start, statusTime, nowIso());
  try {
    line('YRL1', '正常在用', '跨年甲', '2041-03-05');
    line('YRL2', '正常在用', '跨年甲', '2041-12-31');
    line('YRL3', '正式销户', '跨年乙', '2039-05-01', '2041-06-10');
    line('YRL4', '正常在用', '跨年乙', '2041-04-01', null, '非KPI产品');

    // December: next year's target can be set, this year is not over.
    let view = (await call('')).body;
    assert.deepEqual([view.year, view.phase, view.targetSet, view.actual.net], [2041, 'current', false, 1]);
    assert.deepEqual([view.years[0], view.years.at(-1)], [2026, 2042]);
    assert.equal((await call('/target', 'PUT', { target: 300, year: 2042 })).status, 200);
    assert.equal((await call('/target', 'PUT', { target: 300, year: 2043 })).status, 400);
    view = (await call('?year=2042')).body;
    assert.deepEqual([view.phase, view.target, view.targetSet, view.actual.net, view.pace, view.reserve.length], ['next', 300, true, 0, null, 0]);
    assert.equal((await call('')).body.target, 230, "this year's target is untouched");
    assert.equal((await call('?year=2043')).status, 400);
    assert.equal((await call('?year=abc')).status, 400);
    assert.equal((await call('/years/2041/settle', 'POST')).status, 400, 'a year still running is not settled');
    const forecast = async (count, kind = 'added') => (await call('/forecasts', 'POST', { group_code: 'YR1', product_type: '互联网专线', line_count: count, month: 12, kind, confidence: 'certain' })).body.id;
    const [first, second, dropped] = [await forecast(3), await forecast(1, 'cancelled'), await forecast(5)];
    await call(`/forecasts/${first}/progress`, 'POST', { note: '开通一条', landed_count: 1 });
    await call(`/forecasts/${dropped}/archive`, 'POST', { status: 'dropped', reason: '客户无需求' });

    // January: the new year starts from its own target, and last year's open forecasts are pointed out.
    now = { year: 2042, month: 1, day: 5, dayOfYear: 5, daysInYear: 365 };
    view = (await call('')).body;
    assert.deepEqual([view.year, view.target, view.actual.net, view.forecasts.length, view.archived.length], [2042, 300, 0, 0, 0]);
    assert.deepEqual(view.leftover.find((item) => item.year === 2041), { year: 2041, forecasts: 2, added: 2, cancelled: 1, suggestions: 0 });
    let last = (await call('?year=2041')).body;
    assert.deepEqual([last.phase, last.target, last.actual, last.pace, last.currentMonth], ['past', 230, { added: 2, cancelled: 1, net: 1 }, null, null]);
    assert.deepEqual([last.forecasts.length, last.archived.length, last.settled], [2, 1, null]);

    // A December line that only arrives in January is still offered against last year's forecast.
    const before = router.countSuggestions();
    line('YRL5', '正常在用', '跨年甲', '2041-12-30');
    const arrived = db.prepare("SELECT id FROM leased_line WHERE group_product_code = 'YRL5'").get().id;
    db.prepare("INSERT INTO ledger_change (batch_id, line_id, change_type, created_at) VALUES ('yr', ?, 'added', ?)").run(arrived, new Date(Date.now() + 1000).toISOString());
    assert.equal(router.countSuggestions(), before + 1);
    assert.equal((await call('')).body.leftover.find((item) => item.year === 2041).suggestions, 1);

    // Carried over together: all or none, each with a note.
    assert.equal((await call('/forecasts/carry-over', 'POST', { ids: [], year: 2042, month: 1 })).status, 400);
    assert.equal((await call('/forecasts/carry-over', 'POST', { ids: [first], year: 2041, month: 12 })).status, 400, 'not to a month gone by');
    assert.equal((await call('/forecasts/carry-over', 'POST', { ids: [first, dropped], year: 2042, month: 2 })).status, 409);
    assert.equal((await call('?year=2041')).body.forecasts.length, 2, 'nothing moved when one could not');
    assert.deepEqual((await call('/forecasts/carry-over', 'POST', { ids: [first, second], year: 2042, month: 2 })).body, { moved: 2 });
    view = (await call('')).body;
    assert.deepEqual(view.forecasts.map((row) => [row.month, row.remaining, row.overdue, row.latest_note]), [
      [2, 2, false, '预计月份：2041年12月 → 2042年2月（批量顺延）'], [2, 1, false, '预计月份：2041年12月 → 2042年2月（批量顺延）']
    ]);
    assert.equal(view.leftover.some((item) => item.year === 2041), false);

    // Settled: later changes to the ledger no longer move the result, and are shown beside it.
    assert.equal((await call('/years/2041/settle', 'POST')).status, 201);
    assert.equal((await call('/years/2041/settle', 'POST')).status, 409);
    assert.equal((await call('/target', 'PUT', { target: 10, year: 2041 })).status, 409);
    db.exec("UPDATE leased_line SET manager_name = '跨年丙' WHERE group_product_code = 'YRL1'; DELETE FROM leased_line WHERE group_product_code = 'YRL2'");
    last = (await call('?year=2041')).body;
    assert.deepEqual(last.actual, { added: 3, cancelled: 1, net: 2 });
    assert.deepEqual([last.settled.by, last.settled.live], ['tester', { added: 2, cancelled: 1, net: 1 }]);
    assert.deepEqual(last.managers.map((row) => [row.manager_name, row.net]).sort(), [['跨年乙', -1], ['跨年甲', 3]].sort());
    assert.deepEqual([last.monthly[2].added, last.monthly[11].added], [1, 2]);
    assert.deepEqual((await call('?year=2041&kpiMode=0')).body.actual, { added: 4, cancelled: 1, net: 3 }, 'all products are settled too');

    // December's report gives the settled year; earlier months still follow the ledger.
    const report = createMonthlyReport({
      db, leasedLineSource: serverModule.leasedLineSource, kpi: router, now: () => new Date('2042-01-06T04:00:00Z'),
      revenue: { arpu: () => ({ managers: new Map() }), yearArpu: () => ({ year: 2041, monthCount: 0, managers: [], missingMonths: [] }), months: () => [] },
      strategic: { summary: () => ({ total: 0 }) }
    });
    const december = report.collect('2041-12');
    assert.deepEqual([december.scale.yearToDate, december.kpi.gap], [{ added: 3, cancelled: 1, net: 2 }, 228]);
    assert.deepEqual(december.managers.map((row) => [row.name, row.yearNet]), [['跨年甲', 3], ['跨年乙', -1]]);
    assert.equal(report.collect('2041-11').scale.yearToDate.added, 1);

    // Undone, the year follows the ledger again.
    assert.equal((await call('/years/2041/settle', 'DELETE')).status, 200);
    assert.equal((await call('/years/2041/settle', 'DELETE')).status, 404);
    assert.deepEqual((await call('?year=2041')).body.actual, { added: 2, cancelled: 1, net: 1 });
  } finally {
    listener.close();
    listener.closeAllConnections();
    db.exec("DELETE FROM ledger_change WHERE batch_id = 'yr'; DELETE FROM leased_line WHERE group_code = 'YR1'; DELETE FROM kpi_forecast WHERE group_code = 'YR1'; DELETE FROM kpi_target WHERE year > 2040; DELETE FROM kpi_year_freeze WHERE year > 2040");
  }
});

test('existing forecasts marked as landed count as fully landed after the upgrade', () => {
  const old = new DatabaseSync(':memory:');
  old.exec(`CREATE TABLE kpi_forecast (id INTEGER PRIMARY KEY AUTOINCREMENT, year INTEGER NOT NULL, month INTEGER NOT NULL,
    group_code TEXT NOT NULL, group_name TEXT NOT NULL, manager_name TEXT NOT NULL, product_type TEXT NOT NULL,
    line_count INTEGER NOT NULL CHECK(line_count > 0), landed INTEGER NOT NULL DEFAULT 0, created_by TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'added');
    INSERT INTO kpi_forecast (year, month, group_code, group_name, manager_name, product_type, line_count, landed, created_at, updated_at) VALUES
      (2026, 11, 'A', 'n', 'm', 'SPN专线', 3, 1, 'x', 'x'),
      (2026, 12, 'B', 'n', 'm', 'SPN专线', 2, 0, 'x', 'x');`);
  const deps = { db: old, leasedLineSource: () => 'x', currentUser: () => null, currentPeriod: () => ({}), addedStatuses: [], cancelledStatuses: [], productTypes: [] };
  createKpiRouter(deps);
  createKpiRouter(deps); // A second start changes nothing.
  assert.deepEqual(old.prepare('SELECT group_code, line_count, landed_count FROM kpi_forecast ORDER BY id').all().map((row) => ({ ...row })), [
    { group_code: 'A', line_count: 3, landed_count: 3 },
    { group_code: 'B', line_count: 2, landed_count: 0 }
  ]);
  assert.deepEqual(old.prepare('SELECT group_code, archive_status, landed_before_archive FROM kpi_forecast ORDER BY id').all().map((row) => ({ ...row })), [
    { group_code: 'A', archive_status: 'done', landed_before_archive: 3 },
    { group_code: 'B', archive_status: null, landed_before_archive: null }
  ], 'a forecast that had fully landed is archived as done');
  old.close();
});

test('warning day boundaries, KPI scope, authentication and persistent marks', async () => {
  const { stoppedDays, warningLevel } = await import('../server/lib/warnings.js');
  assert.equal(stoppedDays('2026-10-22 23:59:59', '2026-10-23'), 1);
  assert.equal(stoppedDays('2026-10-23 00:00:00', '2026-10-23'), 0);
  assert.equal(stoppedDays('2025-12-31', '2026-01-01'), 1);
  assert.equal(stoppedDays('2024-02-28', '2024-03-01'), 2);
  assert.equal(stoppedDays('2026-02-29', '2026-10-23'), null);
  assert.equal(stoppedDays('', '2026-10-23'), null);
  assert.equal(stoppedDays('2026-10-24', '2026-10-23'), null);
  assert.equal(stoppedDays('2026-10-22', 'invalid'), null);
  for (const [days, level] of [[0, 'green'], [89, 'green'], [90, 'yellow'], [149, 'yellow'], [150, 'red'], [179, 'red'], [180, 'cancel'], [181, 'cancel']]) {
    assert.equal(warningLevel(days), level);
  }
  const insert = db.prepare(`INSERT INTO leased_line(group_product_code, product_name, product_status_name, status_time, total_arrears)
    VALUES (?, ?, ?, ?, ?)`);
  const line = Number(insert.run('WARN-1', '互联网专线', '停机', '2026-10-22', 100).lastInsertRowid);
  insert.run('WARN-2', 'IMS语音专线', '停机', '2025-12-31', 90);
  insert.run('WARN-3', '互联网专线', '停机', '2026-10-23', 100);
  insert.run('WARN-4', '互联网专线', '停机', '2026-02-01', 0);
  insert.run('WARN-5', '互联网专线', '停机执行中', '2026-02-01', 100);
  insert.run('WARN-6', '互联网专线', '停机', '', 100);
  insert.run('WARN-7', '互联网专线', '停机', '2026-10-24', 100);
  insert.run('WARN-8', '互联网专线', '停机', '2026-10-01', -1);
  const boundaries = [89, 90, 149, 150, 179, 180, 181];
  for (const days of boundaries) {
    const start = new Date(Date.UTC(2026, 9, 23) - days * 86400000).toISOString().slice(0, 10);
    insert.run(`WARN-DAY-${days}`, '互联网专线', '停机', start, 100);
  }
  assert.equal((await request('/api/warnings', {}, false)).status, 401);
  assert.equal((await request(`/api/warnings/${line}`, { method: 'PATCH', body: { mark: 'ignore' } }, false)).status, 401);
  const active = await (await request('/api/warnings?asOf=2026-10-23')).json();
  assert.deepEqual(active.rows.map((row) => row.stopped_days), [181, 180, 179, 150, 149, 90, 89, 1, 0]);
  assert.deepEqual(active.rows.map((row) => row.warning_level), ['cancel', 'cancel', 'red', 'red', 'yellow', 'yellow', 'green', 'green', 'green']);
  assert.equal(active.asOf, '2026-10-23');
  assert.equal(active.invalidDates, 2);
  const all = await (await request('/api/warnings?asOf=2026-10-23&kpiMode=0')).json();
  assert.equal(all.rows.length, active.rows.length + 1);
  assert.equal(all.rows[0].product_name, 'IMS语音专线');
  for (const mark of ['ignore', 'remind', 'unmarked']) {
    assert.equal((await request(`/api/warnings/${line}`, { method: 'PATCH', body: { mark } })).status, 200);
    db.prepare('UPDATE leased_line SET total_arrears = 200 WHERE id = ?').run(line);
    const saved = await (await request('/api/warnings?asOf=2026-10-23')).json();
    assert.equal(saved.rows.find((row) => row.id === line).mark, mark);
  }
  for (const asOf of ['2026-13-01', '2026-02-29', '2026-10', 'invalid', '']) {
    assert.equal((await request(`/api/warnings?asOf=${asOf}`)).status, 400);
  }
  const defaultDate = await (await request('/api/warnings')).json();
  assert.match(defaultDate.asOf, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await request(`/api/warnings/${line}`, { method: 'PATCH', body: { mark: 'bad' } })).status, 400);
  assert.equal((await request('/api/warnings/999999', { method: 'PATCH', body: { mark: 'ignore' } })).status, 404);
  db.prepare("DELETE FROM leased_line WHERE group_product_code LIKE 'WARN-%'").run();
});

test('warning mail recipient mapping, preview validation, duplicate control and failed sends', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  let copies = ['audit@example.com'];
  t.mock.method(agentMail, 'defaultCc', () => copies);
  t.mock.method(agentMail, 'status', async () => ({ available: true, loggedIn: true }));
  let calls = 0;
  const sentReports = [];
  t.mock.method(agentMail, 'send', async (report) => { calls++; sentReports.push(report); return { queued: true }; });
  const insert = db.prepare(`INSERT INTO leased_line(group_product_code, group_code, group_name, manager_name, manager_job_no,
    product_name, product_status_name, status_time, total_arrears) VALUES (?, '00012', '测试集团', '同名经理', ?, '互联网专线', '停机', '2026-04-26', 100)`);
  const line = Number(insert.run('MAIL-1', '00123').lastInsertRowid);
  insert.run('MAIL-2', '00456');
  const preview = () => request(`/api/warnings/${line}/reminder/preview`, { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '1' } });
  const send = (previewId) => request(`/api/warnings/${line}/reminder`, { method: 'POST', body: { previewId } });
  const setContact = (email) => request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:00123', email } });
  assert.equal((await request('/api/warnings/mail/contacts', {}, false)).status, 401);
  assert.equal((await preview()).status, 400);
  assert.equal((await setContact('bad\n@example.com')).status, 400);
  assert.equal((await setContact('a@example.com;b@example.com')).status, 400);
  assert.equal((await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:missing', email: 'a@example.com' } })).status, 400);
  assert.equal((await setContact('manager@example.com')).status, 200);
  const contacts = await (await request('/api/warnings/mail/contacts')).json();
  assert.equal(contacts.find((row) => row.key === 'job:00123').email, 'manager@example.com');
  assert.equal(contacts.find((row) => row.key === 'job:00456').email, '');
  assert.equal((await (await request('/api/warnings/mail/status')).json()).loggedIn, true);
  const stale = await (await preview()).json();
  assert.equal(stale.recipient, 'manager@example.com');
  assert.match(stale.body, /停机时长：180 天/);
  assert.match(stale.body, /按业务流程办理销户/);
  await setContact('new@example.com');
  assert.equal((await send(stale.id)).status, 409);
  const expired = await (await preview()).json();
  db.prepare("UPDATE warning_mail_delivery SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(expired.id);
  assert.equal((await send(expired.id)).status, 409);
  const otherActor = await (await preview()).json();
  db.prepare("UPDATE warning_mail_delivery SET actor='another-user' WHERE id=?").run(otherActor.id);
  assert.equal((await send(otherActor.id)).status, 400);
  const changedLine = await (await preview()).json();
  db.prepare('UPDATE leased_line SET total_arrears=101 WHERE id=?').run(line);
  assert.equal((await send(changedLine.id)).status, 409);
  const ready = await (await preview()).json();
  assert.deepEqual(ready.cc, ['audit@example.com']);
  copies = ['updated@example.com'];
  assert.equal((await send(ready.id)).status, 409);
  copies = ['audit@example.com'];
  let completeSend;
  let started;
  const pendingStarted = new Promise((resolve) => { started = resolve; });
  agentMail.send = async (report) => {
    calls++; sentReports.push(report); started();
    await new Promise((resolve) => { completeSend = resolve; });
    return { queued: true };
  };
  const pending = send(ready.id);
  await pendingStarted;
  assert.equal((await send(ready.id)).status, 409);
  completeSend();
  assert.equal((await pending).status, 200);
  assert.equal((await send(ready.id)).status, 200);
  assert.equal(calls, 1);
  assert.equal(sentReports[0].recipient, 'new@example.com');
  assert.deepEqual(sentReports[0].cc, ['audit@example.com']);
  assert.equal(db.prepare('SELECT mark FROM line_warning_mark WHERE line_id=?').get(line).mark, 'remind');
  const duplicate = await (await preview()).json();
  assert.equal((await send(duplicate.id)).status, 409);
  assert.equal(calls, 1);
  assert.equal((await (await request(`/api/warnings/${line}/mail-history`)).json()).some((row) => row.status === 'queued' && row.recipient === 'new@example.com'), true);
  assert.equal(db.prepare('SELECT actor FROM warning_mail_delivery WHERE id=?').get(ready.id).actor, db.prepare('SELECT username FROM auth_user LIMIT 1').get().username);
  db.prepare('DELETE FROM line_warning_mark WHERE line_id=?').run(line);
  db.prepare('UPDATE leased_line SET total_arrears=201 WHERE id=?').run(line);
  agentMail.send = async () => { throw Object.assign(new Error('授权失效'), { uncertain: false }); };
  const failed = await (await preview()).json();
  assert.equal((await send(failed.id)).status, 502);
  assert.equal(db.prepare('SELECT status FROM warning_mail_delivery WHERE id=?').get(failed.id).status, 'failed');
  assert.equal(db.prepare('SELECT mark FROM line_warning_mark WHERE line_id=?').get(line), undefined);
  db.prepare('UPDATE leased_line SET total_arrears=202 WHERE id=?').run(line);
  agentMail.send = async () => { throw Object.assign(new Error('网络超时'), { uncertain: true }); };
  const uncertain = await (await preview()).json();
  const result = await send(uncertain.id);
  assert.equal(result.status, 502);
  assert.equal((await result.json()).status, 'unknown');
  assert.equal((await send(uncertain.id)).status, 409);
  const retry = await (await preview()).json();
  assert.equal((await send(retry.id)).status, 409);
  db.prepare("DELETE FROM leased_line WHERE group_product_code LIKE 'MAIL-%'").run();
});

test('full group list: import, ledger-first managers, key categories, profile and the strategic fallback', async () => {
  const insert = db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, package_fee, total_arrears, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const line = (group, code, status, manager, arrears = 0, statusTime = null) =>
    insert.run(group, `台账${group}`, code, '互联网专线', status, status, manager, '2025-03-01', statusTime, 100, arrears, nowIso());
  line('GD001', 'GDL1', '正常在用', '台账经理');
  line('GD001', 'GDL2', '正常在用', '台账经理');
  line('GD001', 'GDL3', '停机', '另一位', 300, '2026-01-01');
  line('GD002', 'GDL4', '正式销户', '李四', 0, '2026-02-01');
  line('GD009', 'GDL5', '正常在用', '赵六');

  const header = ['集团编码', '集团名称', '集团级别', '集团客户经理标识', '集团客户经理名称', '微网格名称', '入网时间', '成员到达数', '企业员工数', '移动成员数', '成员出账金额', '商客战客集团标识', '数据月份'];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([header,
    ['GD001', '清单一', 'A', 'd1', '清单经理', '某微网格', '2004-01-01 00:00:00', '112', '100', '', '12832.72', '战客', '202605']
  ]), '要客清单2');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([header,
    ['GD001', '清单一', 'A', 'd1', '清单经理', '某微网格', '2004-01-01 00:00:00', '112', '100', '', '12832.72', '战客', '202605'],
    ['GD002', '清单二', 'B', 'd2', '李四', '', '2010-05-01 00:00:00', '3', '', '', '', '商客', '202605'],
    ['GD003', '清单三', 'C', 'd3', '王五', '某微网格', '2012-05-01 00:00:00', '9', '20', '9', '59.1', '战客', '202605'],
    ['0GD04', '清单四', 'D', 'd4', '王五', '', '2015-05-01 00:00:00', '1', '', '', '', '商客', '202605'],
    ['GD005', '没有经理', 'D', '', '', '', '', '', '', '', '', '商客', '202605'],
    ['GD001', '重复', 'A', 'd1', '清单经理', '', '', '', '', '', '', '战客', '202605']
  ]), '全量集团');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['集团名称', '集团ID', '客户类别', '客户经理工号', '客户经理姓名'],
    ['清单三', 'GD003', '要客', 'd3', '王五'],
    ['不在清单', 'GDX99', '139要客', 'd9', '某人']
  ]), '要客清单1');
  const upload = async (bytes, name = 'groups.xlsx') => {
    const form = new FormData();
    form.append('file', new Blob([bytes]), name);
    return request('/api/groups/preview', { method: 'POST', body: form });
  };

  assert.equal((await request('/api/groups', {}, false)).status, 401);
  const bad = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(bad, XLSX.utils.aoa_to_sheet([['集团编码', '集团名称'], ['GD001', '清单一']]), 'S');
  const refused = await upload(XLSX.write(bad, { type: 'buffer', bookType: 'xlsx' }));
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /缺少“集团客户经理名称”列/);

  const preview = await (await upload(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))).json();
  assert.deepEqual(
    [preview.sheetName, preview.rowCount, preview.incomplete, preview.duplicates, preview.keyMatched, preview.keyUnmatched, preview.dataMonth],
    ['全量集团', 4, 1, 1, 1, 1, '202605']
  );
  assert.deepEqual(preview.keySheets, ['要客清单1']);
  assert.deepEqual(preview.ignoredSheets, ['要客清单2']);
  assert.deepEqual([preview.added, preview.removed, preview.replacing, preview.inLedger, preview.ledgerMismatch, preview.strategic], [4, 0, false, 2, 1, 2]);
  assert.equal(preview.ledgerUnlisted >= 1, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM group_directory').get().count, 0, 'a preview changes nothing');

  const committed = await request('/api/groups/commit', { method: 'POST', body: { token: preview.token } });
  assert.equal(committed.status, 200);
  const done = await committed.json();
  assert.match(done.backup, /group-import/);
  assert.equal((await request('/api/groups/commit', { method: 'POST', body: { token: preview.token } })).status, 409);

  const list = async (query) => (await request(`/api/groups?kpiMode=0&${query}`)).json();
  const all = await list('search=GD0');
  const byCode = Object.fromEntries(all.rows.map((row) => [row.groupCode, row]));
  // The ledger's manager wins, by most lines; the list's stays visible and the difference is flagged.
  assert.deepEqual(
    [byCode.GD001.managerName, byCode.GD001.directoryManager, byCode.GD001.managerMismatch, byCode.GD001.activeLines, byCode.GD001.groupName],
    ['台账经理', '清单经理', true, 3, '台账GD001']
  );
  assert.deepEqual([byCode.GD002.managerMismatch, byCode.GD002.activeLines, byCode.GD002.cancelledLines], [false, 0, 1]);
  assert.deepEqual([byCode.GD003.managerName, byCode.GD003.inLedger, byCode.GD003.keyCategory, byCode.GD003.groupName], ['王五', false, '要客', '清单三']);
  assert.equal(byCode['0GD04'].listed, true, 'leading zeros stay');
  assert.deepEqual([byCode.GD009.listed, byCode.GD009.managerName], [false, '赵六']);
  assert.equal(all.rows[0].groupCode, 'GD001', 'groups with lines in service come first');
  assert.equal(all.list.row_count, 4);
  assert.deepEqual((await list('search=GD0&lines=none')).rows.map((row) => row.groupCode).sort(), ['0GD04', 'GD003']);
  assert.deepEqual((await list('search=GD0&lines=inactive')).rows.map((row) => row.groupCode), ['GD002']);
  assert.deepEqual((await list('search=GD0&mark=mismatch')).rows.map((row) => row.groupCode), ['GD001']);
  assert.deepEqual((await list('search=GD0&mark=unlisted')).rows.map((row) => row.groupCode), ['GD009']);
  assert.deepEqual((await list('search=GD0&mark=key')).rows.map((row) => row.groupCode), ['GD003']);
  assert.deepEqual((await list('search=GD0&level=B')).rows.map((row) => row.groupCode), ['GD002']);
  assert.equal((await list('search=王五')).total, 2);
  assert.equal((await request('/api/groups/export?kpiMode=0&search=GD0')).status, 200);

  const profile = await (await request('/api/groups/GD001?kpiMode=0')).json();
  assert.deepEqual([profile.group.managerName, profile.group.level, profile.group.segment, profile.lines.length, profile.group.totalArrears], ['台账经理', 'A', '战客', 3, 300]);
  assert.deepEqual([profile.warnings.length, profile.warnings[0].group_product_code], [1, 'GDL3']);
  assert.deepEqual(profile.statuses.find((item) => item.name === '正常在用'), { name: '正常在用', count: 2 });
  assert.equal(profile.group.more.memberCount, 112);
  const empty = await (await request('/api/groups/GD003?kpiMode=0')).json();
  assert.deepEqual([empty.lines.length, empty.group.inLedger, empty.group.keyCategory], [0, false, '要客']);
  assert.equal((await request('/api/groups/NOPE')).status, 404);

  // With no strategic list imported, the full list's 战客 groups stand in for it.
  const kept = db.prepare('SELECT * FROM strategic_customer').all();
  db.exec('DELETE FROM strategic_customer');
  const fallback = await (await request('/api/strategic?kpiMode=0')).json();
  assert.deepEqual([fallback.from, fallback.list, fallback.summary.total], ['directory', null, 2]);
  const standIn = Object.fromEntries(fallback.groups.map((row) => [row.groupCode, row]));
  assert.deepEqual([standIn.GD001.status, standIn.GD001.managerName, standIn.GD003.status, standIn.GD003.managerName], ['penetrated', '台账经理', 'untouched', '王五']);
  assert.equal((await (await request('/api/groups/GD003?kpiMode=0')).json()).group.strategicStatus, 'untouched');
  assert.equal((await request('/api/strategic/groups/GD001?kpiMode=0')).status, 200);
  const restoreRow = db.prepare('INSERT INTO strategic_customer (group_code, group_name, manager_name, import_id) VALUES (?, ?, ?, ?)');
  for (const row of kept) restoreRow.run(row.group_code, row.group_name, row.manager_name, row.import_id);
  if (kept.length) {
    assert.equal((await (await request('/api/strategic?kpiMode=0')).json()).from, 'strategic');
    assert.equal((await (await request('/api/groups/GD001?kpiMode=0')).json()).group.strategic, false, 'an imported strategic list decides');
  }

  // Every import replaces the whole list.
  const next = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(next, XLSX.utils.aoa_to_sheet([['集团编码', '集团名称', '集团客户经理名称'], ['GD002', '清单二', '新经理']]), '全量集团');
  const second = await (await upload(XLSX.write(next, { type: 'buffer', bookType: 'xlsx' }))).json();
  assert.deepEqual([second.added, second.removed, second.managerChanged, second.replacing], [0, 3, 1, true]);
  assert.equal((await request('/api/groups/commit', { method: 'POST', body: { token: second.token } })).status, 200);
  assert.equal((await request('/api/groups/GD003')).status, 404);
  assert.equal((await (await request('/api/groups/GD001?kpiMode=0')).json()).group.listed, false);

  const scopes = (await (await request('/api/settings/backups')).json()).scopes.map((item) => item.key);
  assert.equal(scopes.includes('groups'), true);

  db.exec("DELETE FROM leased_line WHERE group_product_code LIKE 'GDL%'; DELETE FROM group_directory; DELETE FROM group_directory_import;");
});

test('changing the password needs the current one and a code, and signs out the other sessions', async () => {
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  const change = (body, cookie = sessionCookie) => fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body)
  });
  const other = auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.9.9.9').cookie.split(';')[0];
  const otherWorks = async () => (await fetch(`${baseUrl}/api/health`, { headers: { Cookie: other } })).status;
  assert.equal(await otherWorks(), 200);

  assert.equal((await fetch(`${baseUrl}/api/auth/password`, { method: 'POST' })).status, 401);
  const short = await change({ currentPassword: 'password1', newPassword: 'short', code: totp(secret) });
  assert.equal(short.status, 400);
  assert.match((await short.json()).error, /至少需要 8 个字符/);
  const wrong = await change({ currentPassword: 'not-it-at-all', newPassword: 'password2', code: totp(secret) });
  assert.equal(wrong.status, 400);
  assert.match((await wrong.json()).error, /当前密码或验证码错误/);
  assert.equal((await change({ currentPassword: 'password1', newPassword: 'password2', code: '000000' })).status, 400);
  const same = await change({ currentPassword: 'password1', newPassword: 'password1', code: totp(secret) });
  assert.match((await same.json()).error, /不能与当前密码相同/);
  assert.equal(await otherWorks(), 200, 'failed attempts end nothing');

  const done = await change({ currentPassword: 'password1', newPassword: 'password2', code: totp(secret) });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).signedOut >= 1, true);
  assert.equal(await otherWorks(), 401, 'other sessions end');
  assert.equal((await request('/api/health')).status, 200, 'the session making the change stays');
  assert.throws(() => auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.9.9.8'), /账号、密码或验证码错误/);
  assert.equal(Boolean(auth.loginAuth({ username: 'admin', password: 'password2', code: totp(secret) }, 'ip:10.9.9.8').cookie), true);

  const events = db.prepare("SELECT event FROM security_log WHERE event LIKE 'password_%' ORDER BY id").all().map((row) => row.event);
  assert.deepEqual(events.slice(-3), ['password_change_failed', 'password_change_failed', 'password_changed']);
  const logged = await (await request('/api/settings/security-log?category=account')).json();
  assert.equal(JSON.stringify(logged).includes('password2'), false, 'the log never holds a password');

  // Put the test password back for the tests after this one.
  assert.equal((await change({ currentPassword: 'password2', newPassword: 'password1', code: totp(secret) })).status, 200);
  db.exec("DELETE FROM auth_attempt");
});

test('a manager\'s net figures open into the added and cancelled lines behind them', async () => {
  const insert = db.prepare(`INSERT INTO leased_line
    (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, package_fee, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const line = (code, status, start, statusTime, fee) => insert.run('ML001', '明细集团', code, '互联网专线', status, status, '明细经理', start, statusTime, fee, nowIso());
  line('MLL1', '正常在用', '2031-05-10 00:00:00', '2031-05-10 00:00:00', 100);
  line('MLL2', '正常在用', '2031-04-02 00:00:00', '2031-04-02 00:00:00', 200);
  line('MLL3', '正常在用', '2031-01-15 00:00:00', '2031-01-15 00:00:00', 300);
  line('MLL4', '正式销户', '2029-01-01 00:00:00', '2031-05-20 00:00:00', 50);
  line('MLL5', '正式销户', '2031-02-01 00:00:00', '2031-03-01 00:00:00', 60);
  line('MLL6', '临时生成资料', '2031-05-01 00:00:00', '2031-05-01 00:00:00', 70);
  line('MLL7', '正常在用', '2030-12-31 00:00:00', '2030-12-31 00:00:00', 80);

  const query = 'month=2031-05&kpiMode=0';
  const row = (await (await request(`/api/manager-performance?${query}&managers=${encodeURIComponent('明细经理')}`)).json()).rows[0];
  const lines = await (await request(`/api/manager-performance/lines?${query}&manager=${encodeURIComponent('明细经理')}`)).json();
  const codes = (list, period) => list.filter((item) => item.periods.includes(period)).map((item) => item.group_product_code).sort();
  // Every period's list has exactly the lines its count is made of.
  for (const period of ['month', 'quarter', 'year']) {
    assert.equal(codes(lines.added, period).length, row[`${period}_added_count`], `${period} added`);
    assert.equal(codes(lines.cancelled, period).length, row[`${period}_cancelled_count`], `${period} cancelled`);
  }
  assert.deepEqual(codes(lines.added, 'month'), ['MLL1']);
  assert.deepEqual(codes(lines.added, 'quarter'), ['MLL1', 'MLL2']);
  // A line opened and cancelled within the year is in both lists; one never in service is in neither.
  assert.deepEqual(codes(lines.added, 'year'), ['MLL1', 'MLL2', 'MLL3', 'MLL5']);
  assert.deepEqual(codes(lines.cancelled, 'month'), ['MLL4']);
  assert.deepEqual(codes(lines.cancelled, 'year'), ['MLL4', 'MLL5']);
  assert.equal(lines.added[0].group_product_code, 'MLL1', 'newest first');
  assert.equal(lines.added.find((item) => item.group_product_code === 'MLL2').monthly_fee, 200);
  assert.deepEqual((await (await request(`/api/manager-performance/lines?${query}&manager=nobody`)).json()).added, []);
  assert.equal((await request(`/api/manager-performance/lines?${query}&manager=x`, {}, false)).status, 401);
  db.exec("DELETE FROM leased_line WHERE group_product_code LIKE 'MLL%'");
});

test('KPI forecasts find groups on the full group list that have no lines yet', async () => {
  db.exec("DELETE FROM group_directory");
  const add = db.prepare('INSERT INTO group_directory (group_code, group_name, manager_name, segment) VALUES (?, ?, ?, ?)');
  add.run('DIR001', '清单集团一', '清单经理', '商客');
  add.run('KPI001', '清单里的旧名字', '清单经理', '商客');

  const found = await (await request(`/api/kpi/groups?q=${encodeURIComponent('清单集团')}`)).json();
  assert.deepEqual(found, [{ group_code: 'DIR001', group_name: '清单集团一', manager_name: '清单经理', source: 'directory' }]);
  // A group with lines is offered once, as the ledger has it.
  const both = (await (await request('/api/kpi/groups?q=KPI001')).json()).filter((item) => item.group_code === 'KPI001');
  assert.deepEqual(both.map((item) => item.source), ['ledger']);

  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const body = { group_code: 'DIR001', product_type: '互联网专线', kind: 'added', year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, line_count: 2, confidence: 'likely' };
  const created = await request('/api/kpi/forecasts', { method: 'POST', body });
  assert.equal(created.status, 201);
  const forecast = await created.json();
  assert.deepEqual([forecast.group_name, forecast.manager_name], ['清单集团一', '清单经理']);
  const unknown = await request('/api/kpi/forecasts', { method: 'POST', body: { ...body, group_code: 'NOWHERE1' } });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /台账和全量集团清单中都没有该集团/);
  db.prepare('DELETE FROM kpi_forecast WHERE id = ?').run(forecast.id);
  db.exec("DELETE FROM group_directory");
});

test('prospects: groups with no line in service, ranked, per manager, with follow-up marks', async () => {
  db.exec("DELETE FROM group_directory; DELETE FROM group_followup");
  const add = db.prepare('INSERT INTO group_directory (group_code, group_name, manager_name, group_level, segment, key_category, employee_count, member_billing) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  add.run('PR001', '潜客战客', '潜客经理', 'B', '战客', '', 50, 100);
  add.run('PR002', '潜客要客', '潜客经理', 'C', '商客', '要客', 900, null);
  add.run('PR003', '潜客大户', '另一经理', 'A', '商客', '', 5000, 8000);
  add.run('PR004', '潜客小户', '另一经理', 'D', '商客', '', null, null);
  add.run('PR005', '潜客流失', '清单经理', 'A', '商客', '', 10, 10);
  add.run('PR006', '潜客在用', '清单经理', 'A', '战客', '', 10, 10);
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, updated_at)
    VALUES (?, ?, ?, '互联网专线', ?, ?, ?, '2025-01-01', '2026-02-01', ?)`);
  insert.run('PR005', '潜客流失', 'PRL1', '正式销户', '正式销户', '台账经理', nowIso());
  insert.run('PR006', '潜客在用', 'PRL2', '正常在用', '正常在用', '台账经理', nowIso());
  // No strategic list of its own here: the full list's 战客 mark decides.
  const kept = db.prepare('SELECT * FROM strategic_customer').all();
  db.exec('DELETE FROM strategic_customer');

  const list = async (query = '') => (await request(`/api/groups/prospects?kpiMode=0&search=PR0${query}`)).json();
  assert.equal((await request('/api/groups/prospects', {}, false)).status, 401);
  const never = await list();
  // Strategic first, then key customers, then by level and size; a missing figure sorts last.
  assert.deepEqual(never.rows.map((row) => row.groupCode), ['PR001', 'PR002', 'PR003', 'PR004']);
  assert.deepEqual([never.rows[3].employeeCount, never.rows[3].memberBilling], [null, null]);
  assert.deepEqual((await list('&sort=employees')).rows.map((row) => row.groupCode), ['PR003', 'PR002', 'PR001', 'PR004']);
  assert.deepEqual((await list('&sort=billing')).rows.map((row) => row.groupCode), ['PR003', 'PR001', 'PR002', 'PR004']);
  assert.deepEqual((await list('&focus=key')).rows.map((row) => row.groupCode), ['PR002']);
  assert.deepEqual((await list('&focus=a')).rows.map((row) => row.groupCode), ['PR003']);
  assert.deepEqual((await list(`&manager=${encodeURIComponent('另一经理')}`)).rows.map((row) => row.groupCode), ['PR003', 'PR004']);
  // A group whose lines are all cancelled is lost, under the ledger's manager; one in service is neither.
  const lost = await list('&type=lost');
  assert.deepEqual(lost.rows.map((row) => [row.groupCode, row.managerName, row.cancelledLines]), [['PR005', '台账经理', 1]]);
  const mine = never.managers.find((row) => row.name === '潜客经理');
  assert.deepEqual([mine.never, mine.neverStrategic, mine.neverKey, mine.neverA, mine.lost], [2, 1, 1, 0, 0]);
  assert.equal(never.managers.find((row) => row.name === '台账经理').lost, 1);
  assert.equal(never.managers[0].name, '潜客经理', 'managers with the most key prospects come first');

  const follow = (code, body) => request(`/api/groups/${code}/followup`, { method: 'PUT', body });
  assert.equal((await follow('PR003', { status: 'nonsense' })).status, 400);
  assert.equal((await follow('NOPE99', { status: 'contacted' })).status, 404);
  assert.equal((await follow('PR003', { status: 'contacted', note: '已约下周拜访' })).status, 200);
  assert.equal((await follow('PR004', { status: 'excluded' })).status, 200);
  const after = await list();
  assert.deepEqual(after.rows.map((row) => row.groupCode), ['PR001', 'PR002', 'PR003'], 'excluded groups leave the list');
  assert.deepEqual([after.rows[2].followStatus, after.rows[2].followNote], ['contacted', '已约下周拜访']);
  assert.deepEqual((await list('&follow=excluded')).rows.map((row) => row.groupCode), ['PR004']);
  assert.deepEqual((await list('&follow=none')).rows.map((row) => row.groupCode), ['PR001', 'PR002']);
  assert.equal(after.summary.never, never.summary.never - 1);
  // The mark survives a replacement of the full list, and clearing it removes the row.
  db.exec("UPDATE group_directory SET import_id = 99");
  assert.equal((await follow('PR003', { status: '', note: '' })).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM group_followup WHERE group_code = 'PR003'").get().count, 0);
  assert.equal((await request('/api/groups/prospects/export?kpiMode=0&search=PR0')).status, 200);

  const restore = db.prepare('INSERT INTO strategic_customer (group_code, group_name, manager_name, import_id) VALUES (?, ?, ?, ?)');
  for (const row of kept) restore.run(row.group_code, row.group_name, row.manager_name, row.import_id);
  db.exec("DELETE FROM leased_line WHERE group_product_code LIKE 'PRL%'; DELETE FROM group_directory; DELETE FROM group_followup");
});

test('arrears summary mail: one message per manager, sent by hand, marks its lines', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  t.mock.method(agentMail, 'defaultCc', () => ['audit@example.com']);
  const sent = [];
  t.mock.method(agentMail, 'send', async (report) => { sent.push(report); return { queued: true }; });
  const insert = db.prepare(`INSERT INTO leased_line(group_product_code, group_code, group_name, manager_name, manager_job_no,
    product_name, product_status_name, status_time, total_arrears, start_time) VALUES (?, ?, ?, ?, ?, '互联网专线', ?, ?, ?, ?)`);
  const a1 = Number(insert.run('DG-1', 'DG01', '汇总集团甲', '汇总经理', 'DJ1', '停机', '2026-01-01', 300, '2025-01-01').lastInsertRowid);
  const a2 = Number(insert.run('DG-2', 'DG02', '汇总集团乙', '汇总经理', 'DJ1', '停机', '2026-09-01', 50.5, '2025-01-01').lastInsertRowid);
  const ignored = Number(insert.run('DG-3', 'DG02', '汇总集团乙', '汇总经理', 'DJ1', '停机', '2026-08-01', 70, '2025-01-01').lastInsertRowid);
  const b1 = Number(insert.run('DG-4', 'DG03', '汇总集团丙', '没邮箱经理', 'DJ2', '停机', '2026-07-01', 10, '2025-01-01').lastInsertRowid);
  insert.run('DG-5', 'DG01', '汇总集团甲', '汇总经理', 'DJ1', '正常在用', '2026-10-05', 0, '2026-10-05');
  await request(`/api/warnings/${ignored}`, { method: 'PATCH', body: { mark: 'ignore' } });
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:DJ1', email: 'manager@example.com' } });

  const preview = async () => (await request('/api/warnings/digest/preview', { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '0' } })).json();
  assert.equal((await request('/api/warnings/digest/preview', { method: 'POST', body: { asOf: 'bad' } })).status, 400);
  const first = await preview();
  const mine = first.managers.find((item) => item.manager === '汇总经理');
  const other = first.managers.find((item) => item.manager === '没邮箱经理');
  assert.deepEqual([mine.lineCount, mine.totalArrears, mine.recipient, mine.problem, Boolean(mine.id)], [2, 350.5, 'manager@example.com', '', true]);
  assert.deepEqual(mine.levels, { cancel: 1, red: 0, yellow: 0, green: 1 });
  assert.deepEqual([other.id, other.problem, other.lineCount], [null, '未设置邮箱', 1]);
  // One message lists every line, most urgent first, and leaves the ignored one out.
  assert.match(mine.subject, /欠费停机预警汇总｜汇总经理｜2 条｜2026-10-23/);
  assert.ok(mine.body.indexOf('DG-1') > 0 && mine.body.indexOf('DG-1') < mine.body.indexOf('DG-2'));
  assert.equal(mine.body.includes('DG-3'), false);
  assert.match(mine.body, /欠费合计 350\.50 元/);
  assert.match(mine.body, /本月（2026-10）：新增 1 条，销户 0 条，净增 \+1 条/);
  assert.equal(sent.length, 0, 'a preview sends nothing');

  const send = (id) => request(`/api/warnings/digest/${id}/send`, { method: 'POST' });
  assert.equal((await send('no-such-id')).status, 400);
  const done = await send(mine.id);
  assert.equal(done.status, 200);
  assert.deepEqual((await done.json()).lineIds.sort(), [a1, a2].sort());
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].recipient, sent[0].cc], ['manager@example.com', ['audit@example.com']]);
  const marks = Object.fromEntries(db.prepare('SELECT line_id, mark FROM line_warning_mark WHERE line_id IN (?, ?, ?, ?)').all(a1, a2, ignored, b1).map((row) => [row.line_id, row.mark]));
  assert.deepEqual(marks, { [a1]: 'remind', [a2]: 'remind', [ignored]: 'ignore' });
  // The same content is not offered twice; a change to the lines makes a new one that can be sent.
  const again = (await preview()).managers.find((item) => item.manager === '汇总经理');
  assert.deepEqual([again.id, again.problem], [null, '相同内容已发送过']);
  db.prepare('UPDATE leased_line SET total_arrears = 301 WHERE id = ?').run(a1);
  const changed = (await preview()).managers.find((item) => item.manager === '汇总经理');
  assert.equal(Boolean(changed.id), true);
  db.prepare('UPDATE leased_line SET total_arrears = 302 WHERE id = ?').run(a1);
  assert.equal((await send(changed.id)).status, 409, 'a stale preview is refused');
  assert.equal(sent.length, 1);
  const history = await (await request('/api/warnings/digest/history')).json();
  assert.deepEqual([history[0].manager_name, history[0].status, history[0].lineCount, history[0].recipient], ['汇总经理', 'queued', 2, 'manager@example.com']);

  db.exec("DELETE FROM line_warning_mark WHERE line_id IN (SELECT id FROM leased_line WHERE group_product_code LIKE 'DG-%'); DELETE FROM leased_line WHERE group_product_code LIKE 'DG-%'; DELETE FROM warning_mail_digest; DELETE FROM warning_mail_contact WHERE manager_key = 'job:DJ1'");
});

test('fill links: one manager fills their own lines and forecasts without an account, within limits, all logged', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, updated_at)
    VALUES (?, ?, ?, '互联网专线', ?, ?, ?, '2025-01-01', ?)`);
  const mine = Number(insert.run('SH001', '填报集团', 'SHL1', '正常在用', '正常在用', '填报经理', nowIso()).lastInsertRowid);
  const cancelled = Number(insert.run('SH001', '填报集团', 'SHL2', '正式销户', '正式销户', '填报经理', nowIso()).lastInsertRowid);
  const theirs = Number(insert.run('SH002', '别人的集团', 'SHL3', '正常在用', '正常在用', '别的经理', nowIso()).lastInsertRowid);
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const forecastBody = { product_type: '互联网专线', kind: 'added', year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, line_count: 3, confidence: 'likely' };
  const myForecast = (await (await request('/api/kpi/forecasts', { method: 'POST', body: { ...forecastBody, group_code: 'SH001' } })).json()).id;
  const theirForecast = (await (await request('/api/kpi/forecasts', { method: 'POST', body: { ...forecastBody, group_code: 'SH002' } })).json()).id;

  // Making a link needs a login; the link itself is then used with no session at all.
  assert.equal((await request('/api/share-links', { method: 'POST', body: { manager: '填报经理', scopes: ['ledger'], days: 3 } }, false)).status, 401);
  assert.equal((await request('/api/share-links', { method: 'POST', body: { manager: '', scopes: ['ledger'], days: 3 } })).status, 400);
  assert.equal((await request('/api/share-links', { method: 'POST', body: { manager: '填报经理', scopes: ['nonsense'], days: 3 } })).status, 400);
  assert.equal((await request('/api/share-links', { method: 'POST', body: { manager: '填报经理', scopes: ['ledger'], days: 99 } })).status, 400);
  const make = async (scopes, days = 3) => (await request('/api/share-links', { method: 'POST', body: { manager: '填报经理', scopes, days, note: '请本周内填完' } })).json();
  const full = await make(['ledger', 'progress', 'report']);
  assert.match(full.path, /^\/fill\/[A-Za-z0-9_-]{43}$/);
  const token = full.path.slice('/fill/'.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM share_link WHERE token_hash = ?').get(token).count, 0, 'the token itself is not stored');
  const open = (path = '', options = {}) => request(`/api/fill/${token}${path}`, options, false);

  const page = await (await open()).json();
  assert.deepEqual([page.manager, page.note, page.scopes], ['填报经理', '请本周内填完', ['ledger', 'progress', 'report']]);
  // Only this manager's lines in service, and only this manager's forecasts.
  assert.deepEqual(page.lines.map((line) => line.group_product_code), ['SHL1']);
  assert.deepEqual(page.forecasts.map((item) => item.id), [myForecast]);
  assert.equal(JSON.stringify(page).includes('别人的集团'), false);
  assert.equal((await request('/api/fill/not-a-real-token', {}, false)).status, 404);

  const edit = (id, body, tokenPath = '') => open(`${tokenPath}/lines/${id}`, { method: 'POST', body });
  const saved = await edit(mine, { contract_no: 'HT-2026-001', actual_monthly_fee: '1200', customer_contact: '王工', product_status_name: '正式销户', manager_name: '别的经理' });
  assert.equal(saved.status, 200);
  const after = db.prepare('SELECT contract_no, actual_monthly_fee, customer_contact, product_status_name, manager_name FROM leased_line WHERE id = ?').get(mine);
  // Fields outside the allowed ones are ignored, whatever the request carries.
  assert.deepEqual({ ...after }, { contract_no: 'HT-2026-001', actual_monthly_fee: 1200, customer_contact: '王工', product_status_name: '正常在用', manager_name: '填报经理' });
  const logged = db.prepare("SELECT field_name, changed_by, change_source FROM change_log WHERE leased_line_id = ? ORDER BY id").all(mine);
  assert.deepEqual(logged.map((row) => [row.field_name, row.changed_by, row.change_source]).sort(), [
    ['actual_monthly_fee', '填报链接·填报经理', 'share'], ['contract_no', '填报链接·填报经理', 'share'], ['customer_contact', '填报链接·填报经理', 'share']
  ]);
  assert.equal((await edit(theirs, { contract_no: 'X' })).status, 404, 'another manager\'s line');
  assert.equal(db.prepare('SELECT contract_no FROM leased_line WHERE id = ?').get(theirs).contract_no, null);
  assert.equal((await edit(mine, { contract_start_date: '明天' })).status, 400);
  assert.equal((await edit(mine, { actual_monthly_fee: '-5' })).status, 400);
  assert.equal((await edit(mine, { remark: 'x'.repeat(201) })).status, 400);

  const progress = (id, body) => open(`/forecasts/${id}/progress`, { method: 'POST', body });
  assert.equal((await progress(myForecast, { note: '客户已签合同', landed_count: 1 })).status, 201);
  assert.equal((await progress(myForecast, { note: '' })).status, 400);
  assert.equal((await progress(theirForecast, { note: '不该写进去' })).status, 404);
  const entry = db.prepare('SELECT note, landed_count, created_by FROM kpi_forecast_progress WHERE forecast_id = ? ORDER BY id DESC LIMIT 1').get(myForecast);
  assert.deepEqual({ ...entry }, { note: '客户已签合同', landed_count: 1, created_by: '填报链接·填报经理' });

  // A new forecast is always this manager's, whoever the group's own manager is.
  const reported = await open('/forecasts', { method: 'POST', body: { ...forecastBody, group_code: 'SH002', manager_name: '别的经理', line_count: 2 } });
  assert.equal(reported.status, 201);
  const made = await reported.json();
  assert.deepEqual([made.manager_name, made.group_name, made.created_by], ['填报经理', '别人的集团', '填报链接·填报经理']);
  assert.deepEqual((await (await open(`/groups?q=${encodeURIComponent('填报集')}`)).json()).map((row) => row.group_code), ['SH001']);

  // A link carries only what it was made for.
  const ledgerOnly = (await make(['ledger'])).path.slice(6);
  assert.equal((await request(`/api/fill/${ledgerOnly}/forecasts`, { method: 'POST', body: { ...forecastBody, group_code: 'SH001' } }, false)).status, 403);
  assert.equal((await request(`/api/fill/${ledgerOnly}/forecasts/${myForecast}/progress`, { method: 'POST', body: { note: 'x' } }, false)).status, 403);
  assert.deepEqual((await (await request(`/api/fill/${ledgerOnly}`, {}, false)).json()).forecasts, []);

  // Everything written through the link is on record.
  const submissions = await (await request(`/api/share-links/submissions?link=${full.id}`)).json();
  assert.deepEqual(submissions.map((row) => row.kind).sort(), ['ledger', 'progress', 'report']);
  assert.match(submissions.find((row) => row.kind === 'ledger').summary, /SHL1.*合同编号 空 → HT-2026-001/);
  const listed = (await (await request('/api/share-links')).json()).links.find((item) => item.id === full.id);
  assert.deepEqual([listed.state, listed.submitCount, listed.openCount >= 1, listed.path], ['active', 3, true, undefined]);
  const events = db.prepare("SELECT event FROM security_log WHERE event LIKE 'share_%'").all().map((row) => row.event);
  assert.equal(events.filter((event) => event === 'share_submitted').length, 3);
  assert.equal(events.includes('share_created'), true);

  // Expired and revoked links stop working, for reading and for writing.
  db.prepare('UPDATE share_link SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), full.id);
  assert.equal((await open()).status, 410);
  assert.equal((await edit(mine, { contract_no: 'LATE' })).status, 410);
  assert.equal(db.prepare('SELECT contract_no FROM leased_line WHERE id = ?').get(mine).contract_no, 'HT-2026-001');
  const other = await make(['ledger']);
  assert.equal((await request(`/api/share-links/${other.id}/revoke`, { method: 'POST' })).status, 200);
  const revoked = await request(`/api/fill/${other.path.slice(6)}`, {}, false);
  assert.equal(revoked.status, 410);
  assert.match((await revoked.json()).error, /已被作废/);

  db.exec("DELETE FROM share_submission; DELETE FROM share_link_source; DELETE FROM share_link");
  db.prepare('DELETE FROM kpi_forecast WHERE id IN (?, ?, ?)').run(myForecast, theirForecast, made.id);
  db.prepare('DELETE FROM change_log WHERE leased_line_id IN (?, ?, ?)').run(mine, cancelled, theirs);
  db.exec("DELETE FROM leased_line WHERE group_product_code LIKE 'SHL%'");
});

test('fill links by mail: each manager gets their own link, with no copies, and failures leave no stray link', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  const sent = [];
  let failure = null;
  t.mock.method(agentMail, 'defaultCc', () => ['audit@example.com']);
  t.mock.method(agentMail, 'send', async (message) => { if (failure) throw failure; sent.push(message); return { queued: true }; });
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, manager_name, manager_job_no, updated_at)
    VALUES ('SM001', '邮件集团', ?, '互联网专线', '正常在用', ?, ?, ?)`);
  insert.run('SML1', '邮件经理甲', 'SJ1', nowIso());
  insert.run('SML2', '邮件经理乙', '', nowIso());
  insert.run('SML3', '没邮箱经理乙', 'SJ3', nowIso());
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:SJ1', email: 'jia@example.com' } });
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'name:邮件经理乙', email: 'yi@example.com' } });

  const listed = await (await request('/api/share-links')).json();
  assert.deepEqual([listed.emails['邮件经理甲'], listed.emails['邮件经理乙'], listed.emails['没邮箱经理乙']], ['jia@example.com', 'yi@example.com', undefined]);

  const send = (manager, extra = {}) => request('/api/share-links/send', { method: 'POST', body: { manager, scopes: ['ledger', 'progress'], days: 7, note: '请周五前填完', origin: 'https://ledger.example.com:3443', ...extra } });
  assert.equal((await request('/api/share-links/send', { method: 'POST', body: { manager: '邮件经理甲', scopes: ['ledger'], days: 7, origin: 'https://x' } }, false)).status, 401);
  assert.equal((await send('邮件经理甲', { origin: 'javascript:alert(1)' })).status, 400);
  const noAddress = await send('没邮箱经理乙');
  assert.equal(noAddress.status, 400);
  assert.match((await noAddress.json()).error, /还没有设置 没邮箱经理乙 的邮箱/);
  assert.equal((await send('邮件经理甲', { scopes: [] })).status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM share_link').get().count, 0, 'a refused request makes no link');

  const first = await send('邮件经理甲');
  assert.equal(first.status, 201);
  const made = await first.json();
  assert.deepEqual([made.recipient, made.sentTo, made.state, made.path], ['jia@example.com', 'jia@example.com', 'active', undefined]);
  assert.equal((await send('邮件经理乙')).status, 201);
  assert.deepEqual(sent.map((message) => [message.recipient, message.copy, message.cc]), [['jia@example.com', false, undefined], ['yi@example.com', false, undefined]]);
  // The mailed link is that manager's own and works.
  const link = /https:\/\/ledger\.example\.com:3443\/fill\/([A-Za-z0-9_-]{43})/.exec(sent[0].body);
  assert.match(sent[0].body, /需要在能打开专线台账管理系统的网络内使用/, 'links on the system address work only where the system opens');
  assert.ok(link, 'the message carries the link');
  assert.match(sent[0].subject, /专线填报链接｜邮件经理甲｜有效期至 /);
  assert.match(sent[0].body, /台账补充信息、商机进度/);
  assert.match(sent[0].body, /说明：请周五前填完/);
  const page = await (await request(`/api/fill/${link[1]}`, {}, false)).json();
  assert.deepEqual([page.manager, page.lines.map((line) => line.group_product_code)], ['邮件经理甲', ['SML1']]);
  assert.notEqual(link[1], /fill\/([A-Za-z0-9_-]{43})/.exec(sent[1].body)[1], 'each manager has a different link');

  // A message that certainly did not go out leaves no link behind; an unknown result keeps it.
  failure = Object.assign(new Error('授权失效'), { uncertain: false });
  const failed = await send('邮件经理甲');
  assert.equal(failed.status, 502);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM share_link').get().count, 2);
  failure = Object.assign(new Error('网络超时'), { uncertain: true });
  const unknown = await send('邮件经理甲');
  assert.deepEqual([unknown.status, (await unknown.json()).status], [502, 'unknown']);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM share_link WHERE sent_to IS NULL').get().count, 1);
  failure = null;
  const logged = db.prepare("SELECT detail FROM security_log WHERE event = 'share_created' ORDER BY id DESC LIMIT 4").all().map((row) => row.detail);
  assert.equal(logged.some((detail) => /已邮件发送至 jia@example\.com/.test(detail)), true);
  assert.equal(JSON.stringify(logged).includes(link[1]), false, 'the log never holds a link');

  db.exec("DELETE FROM share_link_source; DELETE FROM share_link; DELETE FROM leased_line WHERE group_product_code LIKE 'SML%'; DELETE FROM warning_mail_contact WHERE manager_key IN ('job:SJ1', 'name:邮件经理乙')");
});

test('the arrears summary can carry the manager\'s own fill link', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  t.mock.method(agentMail, 'defaultCc', () => ['audit@example.com']);
  const sent = [];
  let failure = null;
  t.mock.method(agentMail, 'send', async (message) => { if (failure) throw failure; sent.push(message); return { queued: true }; });
  const insert = db.prepare(`INSERT INTO leased_line(group_product_code, group_code, group_name, manager_name, manager_job_no,
    product_name, product_status_name, status_time, total_arrears, start_time) VALUES (?, 'DL01', '附链集团', '附链经理', 'DLJ', '互联网专线', '停机', '2026-06-01', ?, '2025-01-01')`);
  insert.run('DL-1', 100);
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:DLJ', email: 'dl@example.com' } });
  const preview = async () => (await request('/api/warnings/digest/preview', { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '0' } })).json();
  const send = (id, body) => request(`/api/warnings/digest/${id}/send`, { method: 'POST', body });
  const mine = (data) => data.managers.find((item) => item.manager === '附链经理');

  const first = await preview();
  assert.deepEqual(first.fillLink, { days: 7, scopes: ['台账补充信息', '商机进度'], base: '', openOutside: false });
  // A bad address makes no link and sends nothing; the preview can still be sent.
  const refused = await send(mine(first).id, { withLink: true, origin: 'not-a-url' });
  assert.equal(refused.status, 400);
  assert.deepEqual([sent.length, db.prepare('SELECT COUNT(*) AS count FROM share_link').get().count], [0, 0]);
  // A send that certainly failed leaves no link behind.
  failure = Object.assign(new Error('授权失效'), { uncertain: false });
  assert.equal((await send(mine(first).id, { withLink: true, origin: 'https://ledger.example.com:3443' })).status, 502);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM share_link').get().count, 0);
  failure = null;

  db.prepare("UPDATE leased_line SET total_arrears = 120 WHERE group_product_code = 'DL-1'").run();
  const done = await send(mine(await preview()).id, { withLink: true, origin: 'https://ledger.example.com:3443' });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).withLink, true);
  const link = /https:\/\/ledger\.example\.com:3443\/fill\/([A-Za-z0-9_-]{43})/.exec(sent[0].body);
  assert.ok(link, 'the summary ends with the link');
  assert.ok(sent[0].body.indexOf('欠费合计') < sent[0].body.indexOf(link[0]), 'after the arrears lines');
  const page = await (await request(`/api/fill/${link[1]}`, {}, false)).json();
  assert.deepEqual([page.manager, page.scopes, page.lines.map((line) => line.group_product_code)], ['附链经理', ['ledger', 'progress'], ['DL-1']]);
  const stored = db.prepare('SELECT manager_name, sent_to FROM share_link').all().map((row) => ({ ...row }));
  assert.deepEqual(stored, [{ manager_name: '附链经理', sent_to: 'dl@example.com' }]);

  // Without the option the summary is as before and no link is made.
  db.prepare("UPDATE leased_line SET total_arrears = 130 WHERE group_product_code = 'DL-1'").run();
  assert.equal((await send(mine(await preview()).id, {})).status, 200);
  assert.equal(sent[1].body.includes('/fill/'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM share_link').get().count, 1);

  db.exec("DELETE FROM share_link_source; DELETE FROM share_link; DELETE FROM warning_mail_digest; DELETE FROM line_warning_mark WHERE line_id IN (SELECT id FROM leased_line WHERE group_product_code LIKE 'DL-%'); DELETE FROM leased_line WHERE group_product_code LIKE 'DL-%'; DELETE FROM warning_mail_contact WHERE manager_key = 'job:DLJ'");
});

test('a fill link lets a manager fill in the product code, account and downstream unit of their own 延伸 projects, and nothing else', async (t) => {
  serverModule.shareService.resetLimits();
  const add = async (body) => (await request('/api/extensions', { method: 'POST', body: { source: 'manual', billing_month: '2026-11', line_type: '数据专线', confirmRepeat: true, ...body } })).json();
  const pending = await add({ group_code: 'EF001', group_name: '延填集团一', manager_name: '延填经理', billing_amount: 2601 });
  const second = await add({ group_code: 'EF002', group_name: '延填集团二', manager_name: '延填经理', billing_amount: 100 });
  const complete = await add({ group_code: 'EF003', group_name: '延填集团三', manager_name: '延填经理', product_code: '2705400000001', product_account: '93001', downstream_kind: 'self' });
  const theirs = await add({ group_code: 'EF004', group_name: '别人的延伸', manager_name: '别的经理', billing_amount: 50 });
  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, updated_at)
    VALUES ('EF001', '延填集团一', 'EFL1', '数据专线', '正常在用', '正常在用', '延填经理', ?)`).run(nowIso());

  const make = async (scopes) => (await (await request('/api/share-links', { method: 'POST', body: { manager: '延填经理', scopes, days: 3 } })).json()).path.slice('/fill/'.length);
  const token = await make(['extension']);
  const ledgerOnly = await make(['ledger']);
  const page = await (await request(`/api/fill/${token}`, {}, false)).json();
  // Only this manager's projects still missing something; no mail text or amounts beyond the facts shown.
  assert.deepEqual(page.extensions.map((item) => item.group_code).sort(), ['EF001', 'EF002']);
  assert.deepEqual(Object.keys(page.downstreamKinds), ['self', 'supplier', 'other']);
  assert.equal(Object.hasOwn(page.extensions[0], 'mail_text'), false);
  assert.deepEqual((await (await request(`/api/fill/${ledgerOnly}`, {}, false)).json()).extensions, []);

  const fill = (id, body, link = token) => request(`/api/fill/${link}/extensions/${id}`, { method: 'POST', body }, false);
  assert.equal((await fill(pending.id, { product_code: '1' }, ledgerOnly)).status, 403, 'a link without this scope cannot write it');
  assert.equal((await fill(theirs.id, { product_code: '1' })).status, 404, 'another manager\'s project reads as missing');
  assert.equal((await fill(pending.id, { product_code: 'pg.dt.zx.hlw' })).status, 400, 'the product code is the number');
  assert.equal((await fill(pending.id, { downstream_kind: 'other' })).status, 400, 'a named unit needs its name');
  // Only the three fields are taken: an amount or group sent along is ignored.
  const saved = await (await fill(pending.id, { product_code: '2705404918972', downstream_kind: 'other', downstream_name: '某某通信工程公司', billing_amount: 1, group_name: '改名' })).json();
  assert.deepEqual([saved.changed, saved.row.downstream, saved.row.missing, saved.row.billing_amount, saved.row.group_name], [3, '某某通信工程公司', ['产品账户'], 2601, '延填集团一']);
  const finished = await (await fill(pending.id, { product_account: '93009' })).json();
  assert.deepEqual(finished.row.missing, []);

  // Logged on the project, and as a submission of the link.
  const history = await (await request(`/api/extensions/${pending.id}/log`)).json();
  assert.deepEqual(history.filter((entry) => entry.action === 'edit').map((entry) => [entry.field_name, entry.changed_by]).sort(), [
    ['downstream_kind', '填报链接·延填经理'], ['downstream_name', '填报链接·延填经理'], ['product_account', '填报链接·延填经理'], ['product_code', '填报链接·延填经理']
  ]);
  const submissions = db.prepare("SELECT kind, summary FROM share_submission WHERE kind = 'extension' ORDER BY id").all();
  assert.equal(submissions.length, 2);
  assert.match(submissions[0].summary, /^延伸项目 延填集团一：.*下游单位 空 → 其他单位/);
  // Filled in: no longer listed next time.
  assert.deepEqual((await (await request(`/api/fill/${token}`, {}, false)).json()).extensions.map((item) => item.group_code), ['EF002']);

  // The arrears summary's link carries this scope for a manager with 延伸 projects to fill in.
  const { agentMail } = await import('../server/lib/agent-mail.js');
  t.mock.method(agentMail, 'defaultCc', () => ['audit@example.com']);
  const sent = [];
  t.mock.method(agentMail, 'send', async (message) => { sent.push(message); return { queued: true }; });
  db.prepare(`INSERT INTO leased_line(group_product_code, group_code, group_name, manager_name, manager_job_no, product_name, product_status_name, status_time, total_arrears, start_time)
    VALUES ('EF-ARR', 'EF001', '延填集团一', '延填经理', 'EFJ', '数据专线', '停机', '2026-06-01', 100, '2025-01-01')`).run();
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:EFJ', email: 'ef@example.com' } });
  const preview = await (await request('/api/warnings/digest/preview', { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '0' } })).json();
  const mine = preview.managers.find((item) => item.manager === '延填经理');
  assert.equal((await request(`/api/warnings/digest/${mine.id}/send`, { method: 'POST', body: { withLink: true, origin: 'https://ledger.example.com:3443' } })).status, 200);
  assert.match(sent[0].body, /补充专线延伸项目的产品编码、产品账户和下游单位/);
  const mailed = /\/fill\/([A-Za-z0-9_-]{43})/.exec(sent[0].body)[1];
  assert.deepEqual((await (await request(`/api/fill/${mailed}`, {}, false)).json()).scopes, ['ledger', 'progress', 'extension']);

  db.exec("DELETE FROM share_submission; DELETE FROM share_link_source; DELETE FROM share_link; DELETE FROM warning_mail_digest; DELETE FROM line_warning_mark WHERE line_id IN (SELECT id FROM leased_line WHERE group_code LIKE 'EF%'); DELETE FROM leased_line WHERE group_code LIKE 'EF%'; DELETE FROM warning_mail_contact WHERE manager_key = 'job:EFJ'; DELETE FROM line_extension; DELETE FROM line_extension_log");
  assert.ok(complete.id && second.id);
});

test('the fill port serves fill links and nothing else, and mailed links use its public address', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  const sent = [];
  t.mock.method(agentMail, 'send', async (message) => { sent.push(message); return { queued: true }; });
  const net = await import('node:net');
  const freePort = () => new Promise((resolve) => { const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });
  const fillPort = serverModule.fillPort;
  fillPort.configure({ tls: null, host: '127.0.0.1', reservedPorts: [listener.address().port] });
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  const save = (body) => request('/api/settings/fill-port', { method: 'PUT', body: { code: totp(secret), ...body } });
  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, manager_name, manager_job_no, updated_at)
    VALUES ('FP001', '端口集团', 'FPL1', '互联网专线', '正常在用', '端口经理', 'FPJ', ?)`).run(nowIso());
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:FPJ', email: 'fp@example.com' } });

  // Off by default; changing it needs a login and the authenticator code.
  const before = await (await request('/api/settings/fill-port')).json();
  assert.deepEqual([before.settings.enabled, before.listener.running], [false, false]);
  assert.equal((await request('/api/settings/fill-port', {}, false)).status, 401);
  const port = await freePort();
  assert.equal((await request('/api/settings/fill-port', { method: 'PUT', body: { code: '000000', enabled: true, port, publicUrl: 'https://fill.example.com:9443' } })).status, 403);
  assert.equal((await save({ enabled: true, port: 80, publicUrl: 'https://fill.example.com' })).status, 400);
  assert.equal((await save({ enabled: true, port: listener.address().port, publicUrl: 'https://fill.example.com' })).status, 400, 'the main port is taken');
  assert.equal((await save({ enabled: true, port, publicUrl: '' })).status, 400, 'an address is needed to mail links');
  assert.equal((await save({ enabled: true, port, publicUrl: 'https://fill.example.com/some/path' })).status, 400);
  assert.equal(fillPort.status().running, false);
  db.exec("DELETE FROM auth_attempt");

  const opened = await save({ enabled: true, port, publicUrl: 'https://fill.example.com:9443/' });
  assert.equal(opened.status, 200);
  assert.deepEqual([(await opened.json()).listener.port, fillPort.readSettings().publicUrl], [port, 'https://fill.example.com:9443']);
  const outside = (path, options = {}) => fetch(`http://127.0.0.1:${port}${path}`, options);

  // Nothing of the system is on this port: not the pages, not the login, not any other API.
  for (const path of ['/', '/index.html', '/api/health', '/api/auth/status', '/api/ledger', '/api/share-links', '/api/settings/fill-port', '/api/groups', '/fill/', '/assets/../index.html']) {
    assert.equal((await outside(path)).status, 404, path);
  }
  assert.equal((await outside('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
  assert.equal((await outside('/api/ledger', { headers: { Cookie: sessionCookie } })).status, 404, 'a real session opens nothing here either');
  // The 404 here is the system's designed page, naming the address, with no link back into the system.
  const missing = await outside('/no-such-page');
  const missingBody = await missing.text();
  assert.match(missing.headers.get('content-type'), /text\/html/);
  assert.match(missingBody, /<code>\/no-such-page<\/code>/);
  assert.equal(/<a\s|<script/i.test(missingBody), false);
  const unknown = await outside('/api/fill/not-a-real-token');
  assert.deepEqual([unknown.status, unknown.headers.get('referrer-policy'), unknown.headers.get('x-powered-by')], [404, 'no-referrer', null]);

  // A mailed link starts with the public address, and works through the port.
  const mailed = await request('/api/share-links/send', { method: 'POST', body: { manager: '端口经理', scopes: ['ledger'], days: 3, origin: 'https://10.0.0.5:3443' } });
  assert.equal(mailed.status, 201);
  const link = /https:\/\/fill\.example\.com:9443\/fill\/([A-Za-z0-9_-]{43})/.exec(sent[0].body);
  assert.doesNotMatch(sent[0].body, /网络内使用/, 'a link on the fill port opens anywhere');
  assert.ok(link, 'the public address, not the one the sender was using');
  assert.equal((await (await request('/api/share-links')).json()).linkBase, 'https://fill.example.com:9443');
  const page = await outside(`/api/fill/${link[1]}`);
  assert.equal(page.status, 200);
  assert.deepEqual((await page.json()).lines.map((line) => line.group_product_code), ['FPL1']);
  const lineId = db.prepare("SELECT id FROM leased_line WHERE group_product_code = 'FPL1'").get().id;
  const filled = await outside(`/api/fill/${link[1]}/lines/${lineId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contract_no: 'FP-1' }) });
  assert.equal(filled.status, 200);
  assert.equal(db.prepare('SELECT contract_no FROM leased_line WHERE id = ?').get(lineId).contract_no, 'FP-1');
  const tooBig = await outside(`/api/fill/${link[1]}/lines/${lineId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ remark: 'x'.repeat(100000) }) });
  assert.equal(tooBig.status, 413);
  const shell = await outside(`/fill/${link[1]}`);
  assert.equal([200, 404].includes(shell.status), true, 'the page itself, where the client has been built');
  // While the port is on, the main port no longer answers fill links: the fill port is the only way in.
  for (const path of [`/api/fill/${link[1]}`, `/fill/${link[1]}`]) {
    const refused = await request(path);
    assert.equal(refused.status, 404, path);
    assert.equal((await refused.json()).error, '填报链接只能通过填报地址打开', path);
  }
  const mainWrite = await request(`/api/fill/${link[1]}/lines/${lineId}`, { method: 'POST', body: { contract_no: 'FP-2' } });
  assert.equal(mainWrite.status, 404);
  assert.equal(db.prepare('SELECT contract_no FROM leased_line WHERE id = ?').get(lineId).contract_no, 'FP-1');

  // Closing it takes effect at once, and links go back to the sender's own address.
  assert.equal((await save({ enabled: false, port, publicUrl: 'https://fill.example.com:9443' })).status, 200);
  await assert.rejects(outside('/api/fill/x'));
  const servedAgain = await request(`/api/fill/${link[1]}`);
  assert.equal(servedAgain.status, 200, 'with the port off, the main port serves fill links again');
  assert.equal((await (await request('/api/share-links')).json()).linkBase, '');
  assert.equal((await (await request('/api/share-links')).json()).openOutside, false, 'without ALLOWED_IPS the system address is not open to everyone');
  assert.equal((await (await request('/api/settings/fill-port')).json()).openOutside, false);
  const trustBefore = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = 'cloudflare';
  try {
    assert.equal((await (await request('/api/share-links')).json()).openOutside, true, 'behind Cloudflare the domain is public');
  } finally {
    if (trustBefore === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = trustBefore;
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM security_log WHERE event = 'fill_port_changed'").get().count, 2);

  db.exec("DELETE FROM share_submission; DELETE FROM share_link_source; DELETE FROM share_link; DELETE FROM fill_port_settings; DELETE FROM change_log WHERE leased_line_id IN (SELECT id FROM leased_line WHERE group_product_code = 'FPL1'); DELETE FROM leased_line WHERE group_product_code = 'FPL1'; DELETE FROM warning_mail_contact WHERE manager_key = 'job:FPJ'; DELETE FROM auth_attempt");
});

test('an authenticator code works once: a second use is refused everywhere and logged', async () => {
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  db.prepare('UPDATE auth_user SET totp_last_step = NULL').run();
  const code = totpRaw(secret);
  // Used to sign in...
  assert.equal(Boolean(auth.loginAuth({ username: 'admin', password: 'password1', code }, 'ip:10.7.0.1').cookie), true);
  // ...it cannot sign in again, confirm a setting, or change the password.
  assert.throws(() => auth.loginAuth({ username: 'admin', password: 'password1', code }, 'ip:10.7.0.2'), /这个验证码已经用过/);
  assert.throws(() => auth.verifyUserCode('admin', code, 'ip:10.7.0.2'), (error) => error.status === 403 && /已经用过/.test(error.message));
  const settings = await request('/api/settings/fill-port', { method: 'PUT', body: { code, enabled: false, port: 9443, publicUrl: '' } });
  assert.equal(settings.status, 403);
  assert.match((await settings.json()).error, /已经用过/);
  const password = await request('/api/auth/password', { method: 'POST', body: { currentPassword: 'password1', newPassword: 'password9', code } });
  assert.match((await password.json()).error, /已经用过/);
  assert.equal(Boolean(auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.7.0.3').cookie), true, 'the password did not change');
  // An older code is refused once a newer one has been used.
  db.prepare('UPDATE auth_user SET totp_last_step = NULL').run();
  assert.equal(auth.verifyUserCode('admin', totpRaw(secret), 'ip:10.7.0.4'), true);
  assert.throws(() => auth.verifyUserCode('admin', totpRaw(secret, Date.now() - 30000), 'ip:10.7.0.4'), /已经用过/);
  // A reused code is not a wrong one: it does not count towards the lockout, and a wrong
  // password never uses the code up.
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM auth_attempt WHERE attempt_key LIKE '%10.7.0.%'").get().count, 0);
  db.prepare('UPDATE auth_user SET totp_last_step = NULL').run();
  const fresh = totpRaw(secret);
  assert.throws(() => auth.loginAuth({ username: 'admin', password: 'wrong-password', code: fresh }, 'ip:10.7.0.5'), /账号、密码或验证码错误/);
  assert.equal(Boolean(auth.loginAuth({ username: 'admin', password: 'password1', code: fresh }, 'ip:10.7.0.5').cookie), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM security_log WHERE event = 'code_reused'").get().count >= 4, true);
  db.exec("DELETE FROM auth_attempt");
});

test('every response carries the security headers and no other site may call the API', async () => {
  for (const path of ['/api/health', '/api/auth/status', '/api/ledger?page=1', '/api/fill/none']) {
    const response = await request(path);
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/, path);
    assert.equal(response.headers.get('x-frame-options'), 'DENY', path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(response.headers.get('x-powered-by'), null, path);
    assert.equal(response.headers.get('access-control-allow-origin'), null, path);
  }
  assert.equal((await request('/api/ledger?page=1')).headers.get('referrer-policy'), 'same-origin');
  // The page may read back only its own temporary files (the Android app saves exports that way),
  // and still runs no script but its own.
  const policy = (await request('/api/health')).headers.get('content-security-policy');
  assert.match(policy, /connect-src 'self' blob:;/);
  assert.match(policy, /script-src 'self';/);
  assert.equal((await request('/api/fill/none')).headers.get('referrer-policy'), 'no-referrer');
  // A browser's cross-site preflight gets no permission to go on.
  const preflight = await request('/api/ledger', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'PATCH' } });
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  assert.equal(preflight.headers.get('access-control-allow-methods'), null);
  const { securityHeaders } = await import('../server/lib/fill-port.js');
  assert.equal(securityHeaders(true)['Strict-Transport-Security'], 'max-age=15552000');
  assert.equal(securityHeaders(false)['Strict-Transport-Security'], undefined);
  db.exec("DELETE FROM security_log WHERE event = 'share_bad_token'");
});

test('odd use of fill links is logged, and the next login is told what happened', async () => {
  db.exec("DELETE FROM security_log WHERE event LIKE 'share_%'");
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  // The login that the summary counts from, and the one doing the looking.
  auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.8.0.1');
  const events = (name) => db.prepare('SELECT source, username, detail FROM security_log WHERE event = ? ORDER BY id').all(name).map((row) => ({ ...row }));
  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, manager_name, updated_at)
    VALUES ('AU001', '审计集团', 'AUL1', '互联网专线', '正常在用', '审计经理', ?)`).run(nowIso());
  const made = await (await request('/api/share-links', { method: 'POST', body: { manager: '审计经理', scopes: ['ledger'], days: 3 } })).json();
  const token = made.path.slice(6);
  const openFrom = (ip) => { db.prepare('UPDATE share_link_source SET source = ? WHERE link_id = ? AND source LIKE ?').run(`ip:${ip}`, made.id, 'ip:%127.0.0.1'); return request(`/api/fill/${token}`, {}, false); };

  // The first address is routine, a few more are noted, more than that is flagged.
  await request(`/api/fill/${token}`, {}, false);
  await request(`/api/fill/${token}`, {}, false);
  assert.deepEqual(events('share_opened').map((row) => [row.username, row.detail]), [['填报链接·审计经理', '首次打开']]);
  await openFrom('10.1.1.1');
  await openFrom('10.1.1.2');
  assert.equal(events('share_opened_new').length, 2);
  assert.equal(events('share_opened_many').length, 0);
  await openFrom('10.1.1.3');
  assert.deepEqual(events('share_opened_many').map((row) => row.detail), ['从新的地址打开，此前已有 3 个不同地址']);
  assert.equal((await (await request('/api/share-links')).json()).links.find((link) => link.id === made.id).sourceCount, 4);

  // An expired link being tried is logged once, not on every click.
  db.prepare('UPDATE share_link SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), made.id);
  for (let index = 0; index < 3; index += 1) assert.equal((await request(`/api/fill/${token}`, {}, false)).status, 410);
  assert.deepEqual(events('share_denied').map((row) => row.detail), ['使用已过期的链接']);

  // Wrong tokens are each on record, and the one that trips the limit is logged as a block.
  serverModule.shareService.resetLimits();
  db.exec("DELETE FROM security_log WHERE event IN ('share_bad_token', 'share_blocked')");
  let statuses = [];
  for (let index = 0; index < 22; index += 1) statuses.push((await request(`/api/fill/wrong-token-${index}`, {}, false)).status);
  assert.deepEqual([statuses.filter((status) => status === 404).length, statuses.filter((status) => status === 429).length], [20, 2]);
  assert.equal(events('share_bad_token').length, 20);
  assert.equal(events('share_blocked').length, 1);
  assert.match(events('share_blocked')[0].detail, /连续 20 次无效链接，15 分钟内不再响应/);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM security_log WHERE event LIKE 'share_%'").all()).includes(token), false, 'no token in the log');

  // Signing in again shows what happened since the login before.
  auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.8.0.1');
  assert.equal((await request('/api/settings/security-log/summary', {}, false)).status, 401);
  const summary = await (await request('/api/settings/security-log/summary')).json();
  const counts = Object.fromEntries(summary.items.map((item) => [item.event, item.count]));
  assert.deepEqual([counts.share_bad_token, counts.share_blocked, counts.share_denied, counts.share_opened_many, counts.share_opened], [20, 1, 1, 1, undefined]);
  assert.equal(summary.total >= 23, true);
  assert.ok(summary.since && summary.latestId > 0);
  // After one more login with nothing in between, there is nothing to report.
  auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.8.0.1');
  auth.loginAuth({ username: 'admin', password: 'password1', code: totp(secret) }, 'ip:10.8.0.1');
  assert.deepEqual((await (await request('/api/settings/security-log/summary')).json()).items, []);
  const log = await (await request('/api/settings/security-log?category=share')).json();
  assert.equal(log.rows.some((row) => row.event === 'share_blocked'), true);

  serverModule.shareService.resetLimits();
  db.exec("DELETE FROM share_link_source; DELETE FROM share_link; DELETE FROM leased_line WHERE group_product_code = 'AUL1'; DELETE FROM auth_attempt");
});

test('a backup can be deleted, with the authenticator code, and the deletion is logged', async () => {
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  const made = await (await request('/api/settings/backups', { method: 'POST' })).json();
  const kept = await (await request('/api/settings/backups', { method: 'POST' })).json();
  const names = async () => (await (await request('/api/settings/backups')).json()).backups.map((item) => item.name);
  assert.equal((await names()).includes(made.name), true);
  const remove = (name, body) => request(`/api/settings/backups/${name}`, { method: 'DELETE', body });

  assert.equal((await request(`/api/settings/backups/${made.name}`, { method: 'DELETE' }, false)).status, 401);
  assert.equal((await remove(made.name, { code: '000000' })).status, 403);
  assert.equal((await remove('..%2Fledger.db', { code: totp(secret) })).status, 404);
  assert.equal((await remove('ledger-20200101T000000Z-manual-abcdef.db.gz', { code: totp(secret) })).status, 404);
  assert.equal((await names()).includes(made.name), true, 'refused requests delete nothing');

  const done = await remove(made.name, { code: totp(secret) });
  assert.equal(done.status, 200);
  const answer = await done.json();
  assert.equal(answer.deleted, made.name);
  assert.ok(answer.deleteCodeFreeMs > 4 * 60 * 1000, 'a correct code covers the next deletions for 5 minutes');
  assert.ok((await (await request('/api/settings/backups')).json()).deleteCodeFreeMs > 0, 'the page is told, so it does not ask');
  const after = await names();
  assert.deepEqual([after.includes(made.name), after.includes(kept.name)], [false, true]);
  const dir = (await (await request('/api/settings/backups')).json()).dir;
  assert.equal(readdirSync(dir).some((file) => file.startsWith(made.name)), false, 'the file and its description are both gone');
  // It can no longer be downloaded or rolled back to.
  assert.equal((await request(`/api/settings/backups/${made.name}/download`, { method: 'POST', body: { code: totp(secret) } })).status, 404);
  assert.equal((await request(`/api/settings/backups/${made.name}/restore-preview`, { method: 'POST', body: { scope: 'ledger' } })).status >= 400, true);
  assert.equal((await remove(made.name, { code: totp(secret) })).status, 404);
  const logged = db.prepare("SELECT detail FROM security_log WHERE event = 'backup_deleted'").all();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].detail.includes(made.name), true);
  // Within the 5 minutes the next one goes without a code, and the log says so.
  assert.equal((await remove(kept.name, {})).status, 200);
  assert.equal((await names()).includes(kept.name), false);
  assert.match(db.prepare("SELECT detail FROM security_log WHERE event = 'backup_deleted' ORDER BY id DESC LIMIT 1").get().detail, /5 分钟内已验证，未再次输入验证码/);
  db.exec("DELETE FROM auth_attempt");
});

test('a wrong revenue report can be taken back: each import is preceded by a backup, and 集团收入 rolls back on its own', async () => {
  const secret = db.prepare('SELECT totp_secret FROM auth_user WHERE username = ?').get('admin').totp_secret;
  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, updated_at)
    VALUES ('RB001', '回退集团', 'RBL1', '数据专线', '正常在用', '正常在用', '回退经理', '2025-01-01', ?)`).run(nowIso());
  const importReport = async (amount, fileName) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([{ 月份: 203103, 集团编码: 'RB001', 集团名称: '回退集团', 集团客户经理ID: 'RM1', 集团客户经理: '回退经理',
      产品大类ID: 'SJZX', 产品大类名称: '数据专线', 政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: amount }]), 'BOSS');
    const form = new FormData();
    form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), fileName);
    const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
    const done = await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } });
    assert.equal(done.status, 200);
  };
  const revenueBackups = async () => (await (await request('/api/settings/backups')).json()).backups.filter((item) => item.reason === 'revenue-import');
  const lineRevenue = async () => (await (await request('/api/revenue/summary?month=2031-03&kpiMode=0')).json()).groups.find((item) => item.groupCode === 'RB001')?.lineRevenue;
  const before = (await revenueBackups()).length;

  await importReport(1000, '正确的收入.xlsx');
  await importReport(9999, '错误的收入.xlsx');
  assert.equal(await lineRevenue(), 9999);
  const made = await revenueBackups();
  assert.equal(made.length, before + 2, 'one backup before each import');
  assert.match(made[0].detail, /错误的收入\.xlsx（2031-03）/);
  const status = await (await request('/api/settings/backups')).json();
  assert.equal(status.scopes.some((scope) => scope.key === 'revenue' && scope.label === '集团收入'), true);

  // What rolling back would undo: the wrong import, named.
  const preview = await (await request(`/api/settings/backups/${made[0].name}/restore-preview`, { method: 'POST', body: { scope: 'revenue' } })).json();
  assert.deepEqual(preview.imports.map((item) => item.fileName), ['错误的收入.xlsx（2031-03）']);
  const restored = await request(`/api/settings/backups/${made[0].name}/restore`, { method: 'POST', body: { scope: 'revenue', code: totp(secret) } });
  assert.equal(restored.status, 200);
  assert.equal(await lineRevenue(), 1000, 'the figures are those from before the wrong import');
  // The ledger is not part of it.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leased_line WHERE group_product_code = 'RBL1'").get().n, 1);

  db.exec("DELETE FROM auth_attempt; DELETE FROM revenue_service; DELETE FROM revenue_audit; DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_product_code = 'RBL1'");
});

test('the 5-minute code window covers deleting only, for the same login session, and then ends', async () => {
  const { createBackupRouter } = await import('../server/lib/backup.js');
  let clock = 1_000_000;
  const removed = [];
  const backups = {
    list: () => [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }].map((item) => ({ ...item, reason: 'manual' })),
    remove: async (name) => removed.push(name),
    file: () => 'unused',
    status: () => ({ backups: [] })
  };
  const app = express();
  app.use(express.json());
  app.use('/b', createBackupRouter({
    backups, currentUser: () => ({ username: 'admin' }), verifyCode: (_user, code) => code === '123456',
    sessionKey: (req) => String(req.headers['x-session'] || ''), now: () => clock
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/b`;
  const call = (path, method, session, body = {}) => fetch(`${url}${path}`, { method, headers: { 'content-type': 'application/json', 'x-session': session }, body: JSON.stringify(body) });

  assert.equal((await call('/a', 'DELETE', 's1')).status, 403, 'no code, no window yet');
  assert.equal((await call('/a', 'DELETE', 's1', { code: '123456' })).status, 200);
  assert.equal((await call('/b', 'DELETE', 's1')).status, 200, 'same session, inside the window');
  assert.equal((await call('/c', 'DELETE', 's2')).status, 403, 'another session has its own');
  assert.equal((await call('/c/download', 'POST', 's1')).status, 403, 'downloading still asks every time');
  assert.equal((await call('/c', 'DELETE', 's1', { code: '000000' })).status, 403, 'a wrong code typed in is still refused');
  clock += 5 * 60 * 1000 + 1;
  assert.equal((await call('/c', 'DELETE', 's1')).status, 403, 'after 5 minutes the code is asked again');
  assert.deepEqual(removed, ['a', 'b']);
  server.close();
});

test('the lettered product code is stored but not shown: not in exports, searches or warning mails', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  t.mock.method(agentMail, 'defaultCc', () => ['audit@example.com']);
  const id = Number(db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_code, product_name, product_status_name, manager_name, manager_job_no, status_time, total_arrears, updated_at)
    VALUES ('PC001', '编码集团', '2705404918972', 'pg.dt.zx.hlw', '互联网专线', '停机', '编码经理', 'PCJ', '2026-06-01', 50, ?)`).run(nowIso()).lastInsertRowid);
  await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:PCJ', email: 'pc@example.com' } });
  assert.equal(db.prepare('SELECT product_code FROM leased_line WHERE id = ?').get(id).product_code, 'pg.dt.zx.hlw', 'still kept in the data');

  // The ledger finds the line by its number, not by the lettered code.
  const search = async (word) => (await (await request(`/api/ledger?kpiMode=0&keyword=${encodeURIComponent(word)}`)).json()).total;
  assert.deepEqual([await search('2705404918972'), await search('pg.dt.zx.hlw')], [1, 0]);
  assert.equal((await (await request('/api/ledger?kpiMode=0&keyword=2705404918972&productCode=nothing-like-it')).json()).total, 1, 'the old filter no longer narrows anything');

  const exported = XLSX.read(Buffer.from(await (await request('/api/ledger/export?kpiMode=0&keyword=2705404918972')).arrayBuffer()), { type: 'buffer' });
  const sheet = XLSX.utils.sheet_to_json(exported.Sheets[exported.SheetNames[0]], { header: 1, raw: false });
  assert.deepEqual([sheet[0].includes('集团产品编码'), sheet[0].includes('产品编码'), JSON.stringify(sheet).includes('pg.dt.zx.hlw')], [true, false, false]);

  const warnings = await (await request('/api/warnings?kpiMode=0&asOf=2026-10-23')).json();
  const row = warnings.rows.find((item) => item.id === id);
  assert.deepEqual([row.group_product_code, row.product_name, Object.hasOwn(row, 'product_code')], ['2705404918972', '互联网专线', false]);
  const single = await (await request(`/api/warnings/${id}/reminder/preview`, { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '0' } })).json();
  assert.deepEqual([single.body.includes('集团产品编码：2705404918972'), single.body.includes('pg.dt.zx.hlw'), /\n产品编码：/.test(single.body)], [true, false, false]);
  const digest = (await (await request('/api/warnings/digest/preview', { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '0' } })).json()).managers.find((item) => item.manager === '编码经理');
  assert.deepEqual([digest.body.includes('集团产品编码 2705404918972'), digest.body.includes('pg.dt.zx.hlw'), digest.body.includes('｜产品编码')], [true, false, false]);

  db.exec("DELETE FROM warning_mail_delivery WHERE line_id IN (SELECT id FROM leased_line WHERE group_code = 'PC001'); DELETE FROM warning_mail_digest; DELETE FROM leased_line WHERE group_code = 'PC001'; DELETE FROM warning_mail_contact WHERE manager_key = 'job:PCJ'");
});

test('the group pages and the manager page show ARPU from the revenue report', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, updated_at)
    VALUES (?, ?, ?, '互联网专线', ?, ?, ?, ?, ?, ?)`);
  const line = (group, code, status, manager, start, statusTime = null) => insert.run(group, `台账${group}`, code, status, status, manager, start, statusTime, nowIso());
  line('AR001', 'ARL1', '正常在用', '收入经理', '2025-01-01');
  line('AR001', 'ARL2', '正常在用', '收入经理', '2025-01-01');
  line('AR001', 'ARL3', '正式销户', '收入经理', '2025-01-01', '2031-03-20');
  line('AR002', 'ARL4', '正常在用', '收入经理', '2025-01-01');
  line('AR003', 'ARL5', '正常在用', '别的收入经理', '2025-01-01');
  const row = (extra) => ({ 月份: 203103, 集团编码: 'AR001', 集团名称: '收入集团一', 集团客户经理ID: 'RM1', 集团客户经理: '收入经理', 产品大类ID: 'HLZX', 产品大类名称: '互联网专线',
    政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: 0, ...extra });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([
    row({ 计算后信息化收入: 500 }),
    row({ 政企分类产品: '其他', 产品大类ID: 'YUN', 产品大类名称: '云服务', 计算后信息化收入: 900 }),
    row({ 集团编码: 'AR002', 集团名称: '收入集团二', 计算后信息化收入: 100 }),
    row({ 月份: 203102, 计算后信息化收入: 300 })
  ]), 'BOSS');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '收入.xlsx');
  const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
  assert.equal((await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } })).status, 200);

  // The group list and the profile carry the latest reported month's ARPU.
  const list = await (await request('/api/groups?kpiMode=0&search=AR00')).json();
  const byCode = Object.fromEntries(list.rows.map((item) => [item.groupCode, item]));
  assert.equal(list.arpuMonth, '2031-03');
  // 500 of line revenue over the 2 lines still in service at the end of March.
  assert.deepEqual([byCode.AR001.arpu, byCode.AR001.arpuLineCount], [250, 2]);
  assert.deepEqual([byCode.AR002.arpu, byCode.AR002.arpuLineCount], [100, 1]);
  // In the ledger but not in the report: no figure, rather than zero.
  assert.deepEqual([byCode.AR003.arpu, byCode.AR003.arpuLineCount], [null, null]);
  const profile = await (await request('/api/groups/AR001?kpiMode=0')).json();
  assert.deepEqual([profile.arpuMonth, profile.group.arpu, profile.group.arpuLineCount], ['2031-03', 250, 2]);

  // The manager page: the chosen month's line revenue over that manager's lines at its end.
  const managers = async (month) => (await request(`/api/manager-performance?kpiMode=0&month=${month}&managers=${encodeURIComponent('收入经理|别的收入经理')}`)).json();
  const march = await managers('2031-03');
  const named = (data, name) => data.rows.find((item) => item.manager_name === name);
  assert.equal(march.arpuMonth, '2031-03');
  assert.deepEqual([named(march, '收入经理').arpu, named(march, '收入经理').arpu_line_count], [200, 3]);
  assert.deepEqual([named(march, '别的收入经理').arpu, named(march, '别的收入经理').arpu_line_count], [null, null]);
  // February: the line cancelled in March still counted then, and AR002's line counts though
  // February's report leaves AR002 out: 300 over 4 lines.
  const february = await managers('2031-02');
  assert.deepEqual([named(february, '收入经理').arpu, named(february, '收入经理').arpu_line_count], [75, 4]);
  // A month with no report says so instead of showing numbers.
  const january = await managers('2031-01');
  assert.deepEqual([january.arpuMonth, named(january, '收入经理').arpu], [null, null]);

  db.exec("DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_product_code LIKE 'ARL%'");
});

test('专线延伸服务 from 专线延伸台账 is filled in by hand: it counts in no 集团收入 figure, and a group\'s detail lists it for reference', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, updated_at)
    VALUES (?, ?, ?, '互联网专线', '正常在用', '正常在用', '延伸经理', '2025-01-01', ?)`);
  insert.run('EX001', '延伸集团一', 'EXL1', nowIso());
  insert.run('EX001', '延伸集团一', 'EXL2', nowIso());
  const row = (extra) => ({ 月份: 203103, 集团编码: 'EX001', 集团名称: '延伸集团一', 集团客户经理ID: 'EM1', 集团客户经理: '延伸经理', 产品大类ID: 'SJZX', 产品大类名称: '数据专线',
    政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: 0, ...extra });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([
    row({ 计算后信息化收入: 1000 }),
    row({ 政企分类产品: '其他', 产品大类ID: 'YUN', 产品大类名称: '云服务', 计算后信息化收入: 300 }),
    // This group's report already carries its extension service.
    row({ 集团编码: 'EX002', 集团名称: '延伸集团二', 产品大类ID: 'YS', 产品大类名称: '专线延伸服务', 计算后信息化收入: 500 })
  ]), 'BOSS');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '收入.xlsx');
  const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
  assert.equal((await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } })).status, 200);

  const add = async (body) => {
    const response = await request('/api/extensions', { method: 'POST', body: { source: 'manual', confirmRepeat: true, ...body } });
    assert.equal(response.status, 201);
    return response.json();
  };
  await add({ group_code: 'EX001', group_name: '延伸集团一', billing_amount: 1060, billing_month: '2031-03', line_type: '数据专线' });
  await add({ group_code: 'EX001', group_name: '延伸集团一', billing_amount: 106, billing_month: '2031-03', line_type: '互联网专线' });
  await add({ group_code: 'EX002', group_name: '延伸集团二', billing_amount: 530, billing_month: '2031-03', line_type: '数据专线' });
  await add({ group_code: 'EX003', group_name: '延伸集团三', manager_name: '延伸经理', billing_amount: 212, billing_month: '2031-03', line_type: '数据专线' });
  await add({ group_code: 'EX001', group_name: '延伸集团一', billing_amount: 2120, billing_month: '2031-05', line_type: '数据专线' });
  await add({ group_code: 'EX001', group_name: '延伸集团一', billing_month: '2031-03', line_type: '数据专线' });

  // The 延伸台账 keeps each project's revenue itself: its 出账金额 less 6%.
  const states = (await (await request('/api/extensions')).json()).rows.map((item) => [item.group_code, item.billing_month, item.billing_amount, item.revenue.state, item.revenue.revenue]);
  assert.deepEqual(states.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [
    ['EX001', '2031-03', 1060, 'recorded', 1000],
    ['EX001', '2031-03', 106, 'recorded', 100],
    ['EX001', '2031-03', null, 'incomplete', null],
    ['EX001', '2031-05', 2120, 'recorded', 2000],
    ['EX002', '2031-03', 530, 'recorded', 500],
    ['EX003', '2031-03', 212, 'recorded', 200]
  ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));

  // 集团收入 is the report (and confirmed 补录) only: 专线收入 is the report's 专线 category.
  const summary = await (await request('/api/revenue/summary?month=2031-03&kpiMode=0')).json();
  const groups = Object.fromEntries(summary.groups.map((item) => [item.groupCode, item]));
  assert.deepEqual([groups.EX001.reportRevenue, groups.EX001.lineRevenue, groups.EX001.totalRevenue, groups.EX001.extensionRevenue], [1300, 1000, 1300, undefined]);
  // ARPU: 1000 of line revenue over the group's 2 lines.
  assert.deepEqual([groups.EX001.arpu, groups.EX001.monthEndLineCount], [500, 2]);
  assert.equal(groups.EX002.lineRevenue, 500);
  // A group with no report rows that month is not listed for its 延伸 projects.
  assert.equal(groups.EX003, undefined);
  assert.deepEqual([summary.summary.lineRevenue, summary.summary.reportRevenue, summary.summary.totalRevenue, summary.summary.extensionRevenue], [1500, 1800, 1800, undefined]);
  assert.deepEqual(summary.managers.map((item) => [item.id, item.name, item.lineRevenue, item.totalRevenue]), [['EM1', '延伸经理', 1500, 1800]]);
  assert.deepEqual(summary.trend.find((item) => item.month === '2031-03').lineRevenue, 1500);

  // The group detail: products are the report's; the 延伸 projects are listed, counted nowhere.
  const detail = await (await request('/api/revenue/groups/EX001?month=2031-03&kpiMode=0')).json();
  const products = Object.fromEntries(detail.products.map((item) => [item.productName, item.revenue]));
  assert.deepEqual(products, { 数据专线: 1000, 云服务: 300 });
  assert.deepEqual(detail.extensions.map((item) => [item.lineType, item.grossAmount, item.revenue, item.inReport]), [['数据专线', 1060, 1000, false], ['互联网专线', 106, 100, false]]);
  assert.equal(detail.reconciliation.extensionNet, 1100);
  assert.equal(detail.reconciliation.reportLineRevenue, 1000);
  assert.equal(detail.reconciliation.messages.some((message) => message.includes('不计入集团收入')), true);
  const other = await (await request('/api/revenue/groups/EX002?month=2031-03&kpiMode=0')).json();
  assert.deepEqual([other.reconciliation.extensionNet, other.extensions.map((item) => item.inReport)], [0, [true]]);
  assert.equal((await request('/api/revenue/groups/EX003?month=2031-03&kpiMode=0')).status, 400);

  db.exec("DELETE FROM line_extension; DELETE FROM line_extension_log; DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_product_code LIKE 'EXL%'");
});

test('revenue figures come from plain columns and are reused until the data behind them changes, and big answers are gzipped', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, updated_at)
    VALUES ('CA001', '缓存集团', ?, '互联网专线', '正常在用', '正常在用', '缓存经理', '2025-01-01', ?)`);
  insert.run('CAL1', nowIso());
  insert.run('CAL2', nowIso());
  const row = (extra) => ({ 月份: 203103, 集团编码: 'CA001', 集团名称: '缓存集团', 集团客户经理ID: 'CM1', 集团客户经理: '缓存经理', 产品大类ID: 'SJZX', 产品大类名称: '数据专线',
    政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: 1000, ...extra });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([row(), row({ 政企分类产品: '其他', 产品大类名称: '云服务', 计算后信息化收入: 300 })]), 'BOSS');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '收入.xlsx');
  const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
  assert.equal((await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } })).status, 200);

  // Each report row carries its figures in plain columns as soon as it is stored.
  const stored = db.prepare("SELECT revenue, category, product_name, manager_id, group_name, extracted FROM revenue_source_row WHERE group_code = 'CA001' ORDER BY id").all().map((item) => ({ ...item }));
  assert.deepEqual(stored, [
    { revenue: 100000, category: '专线', product_name: '数据专线', manager_id: 'CM1', group_name: '缓存集团', extracted: 1 },
    { revenue: 30000, category: '其他', product_name: '云服务', manager_id: 'CM1', group_name: '缓存集团', extracted: 1 }
  ]);
  const group = async () => (await (await request('/api/revenue/summary?month=2031-03&kpiMode=0')).json()).groups.find((item) => item.groupCode === 'CA001');
  assert.deepEqual([(await group()).lineRevenue, (await group()).arpu], [1000, 500]);

  // Rows from before the columns existed (or put back by a restore) are filled in on the next read.
  db.exec("UPDATE revenue_source_row SET revenue = NULL, category = NULL, product_name = NULL, manager_id = NULL, manager_name = NULL, group_name = NULL, extracted = NULL WHERE group_code = 'CA001'");
  db.prepare("UPDATE leased_line SET updated_at = ? WHERE group_product_code = 'CAL1'").run('2099-01-01T00:00:00.000Z');
  assert.deepEqual([(await group()).lineRevenue, (await group()).totalRevenue], [1000, 1300]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM revenue_source_row WHERE extracted IS NULL").get().n, 0);

  // A new 延伸 project shows at once in the group's detail (the cached figures are dropped when the
  // data changes), and leaves its revenue as it was.
  await request('/api/extensions', { method: 'POST', body: { source: 'manual', group_code: 'CA001', group_name: '缓存集团', billing_amount: 1060, billing_month: '2031-03', line_type: '数据专线' } });
  assert.equal((await (await request('/api/revenue/groups/CA001?month=2031-03&kpiMode=0')).json()).reconciliation.extensionNet, 1000);
  assert.deepEqual([(await group()).lineRevenue, (await group()).arpu], [1000, 500]);
  // So does a ledger change (an import moving a line's start after March): one line at month end.
  db.prepare("UPDATE leased_line SET start_time = '2031-05-01', updated_at = ? WHERE group_product_code = 'CAL2'").run('2099-01-02T00:00:00.000Z');
  assert.deepEqual([(await group()).monthEndLineCount, (await group()).arpu], [1, 1000]);
  // …and the group list's ARPU, which reuses the same figures.
  const listed = (await (await request('/api/groups?kpiMode=0&search=CA001')).json()).rows.find((item) => item.groupCode === 'CA001');
  assert.deepEqual([listed.arpu, listed.arpuLineCount], [1000, 1]);

  // A large JSON answer goes gzipped to a browser that accepts it; a small one goes as it is.
  const raw = (path, encoding) => new Promise((resolve, reject) => {
    http.get(`${baseUrl}${path}`, { headers: { cookie: sessionCookie, 'accept-encoding': encoding } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const big = await raw('/api/revenue/groups/CA001?month=2031-03&kpiMode=0', 'gzip, deflate');
  assert.equal(big.headers['content-encoding'], 'gzip');
  assert.equal(JSON.parse(zlib.gunzipSync(big.body).toString()).group.groupCode, 'CA001');
  const plainBig = await raw('/api/revenue/groups/CA001?month=2031-03&kpiMode=0', 'identity');
  assert.equal(plainBig.headers['content-encoding'], undefined);
  assert.equal(JSON.parse(plainBig.body.toString()).group.groupCode, 'CA001');
  const small = await raw('/api/health', 'gzip');
  assert.equal(small.headers['content-encoding'], undefined);

  db.exec("DELETE FROM line_extension; DELETE FROM line_extension_log; DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_product_code LIKE 'CAL%'");
});

test('built scripts and styles are served gzipped, packed once, with a working ETag', async () => {
  const { compressAssets } = await import('../server/lib/compress.js');
  const folder = mkdtempSync(join(tmpdir(), 'ledger-assets-'));
  mkdirSync(join(folder, 'assets'));
  writeFileSync(join(folder, 'assets', 'index-abc.js'), 'console.log("hello");'.repeat(200));
  const app = express();
  app.use(compressAssets(folder));
  app.use((_req, res) => res.status(404).end());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const get = (path, headers) => new Promise((resolve, reject) => {
    http.get(`${url}${path}`, { headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const first = await get('/assets/index-abc.js', { 'accept-encoding': 'gzip' });
  assert.deepEqual([first.status, first.headers['content-encoding'], first.headers['content-type']], [200, 'gzip', 'text/javascript; charset=utf-8']);
  assert.equal(zlib.gunzipSync(first.body).toString(), 'console.log("hello");'.repeat(200));
  assert.ok(first.body.length < 400, 'much smaller than the 4,200-byte file');
  assert.equal((await get('/assets/index-abc.js', { 'accept-encoding': 'gzip', 'if-none-match': first.headers.etag })).status, 304);
  // Without gzip, or outside the folder, it is left to the ordinary handlers.
  assert.equal((await get('/assets/index-abc.js', { 'accept-encoding': 'identity' })).status, 404);
  assert.equal((await get('/assets/..%2F..%2Fsecret.js', { 'accept-encoding': 'gzip' })).status, 404);
  server.close();
  rmSync(folder, { recursive: true, force: true });
});

test('a registered forecast can be changed: month, count, product type, confidence and group, each noted', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, manager_name, updated_at)
    VALUES (?, ?, ?, '互联网专线', '正常在用', ?, ?)`);
  insert.run('FE001', '原集团', 'FEL1', '原经理', nowIso());
  insert.run('FE002', '新集团', 'FEL2', '新经理', nowIso());
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const made = await (await request('/api/kpi/forecasts', { method: 'POST', body: { group_code: 'FE001', product_type: '互联网专线', kind: 'added', year, month, line_count: 3, confidence: 'possible' } })).json();
  const change = (body) => request(`/api/kpi/forecasts/${made.id}`, { method: 'PATCH', body });
  const notes = async () => (await (await request(`/api/kpi/forecasts/${made.id}/progress`)).json()).entries.map((entry) => entry.note);

  assert.equal((await change({ product_type: '不存在的产品' })).status, 400);
  assert.equal((await change({ group_code: 'NOWHERE' })).status, 400);
  assert.equal((await change({ line_count: 0 })).status, 400);
  assert.equal((await change({ year: year - 1, month: 1 })).status, 400, 'only open months');

  const saved = await change({ year: year + 1, month: 2, line_count: 5, product_type: '传输专线', confidence: 'certain', group_code: 'FE002' });
  assert.equal(saved.status, 200);
  const row = db.prepare('SELECT year, month, line_count, product_type, confidence, group_code, group_name, manager_name FROM kpi_forecast WHERE id = ?').get(made.id);
  assert.deepEqual({ ...row }, { year: year + 1, month: 2, line_count: 5, product_type: '传输专线', confidence: 'certain', group_code: 'FE002', group_name: '新集团', manager_name: '新经理' });
  const written = (await notes())[0];
  for (const part of [`预计月份：${year}年${month}月 → ${year + 1}年2月`, '预计条数：3 → 5', '产品类型：互联网专线 → 传输专线', '把握度：在谈 → 已签约', '集团：原集团（FE001）→ 新集团（FE002）', '客户经理：原经理 → 新经理']) {
    assert.equal(written.includes(part), true, part);
  }
  // Moved into next year, it is a reserve now, not this year's forecast.
  const overview = await (await request('/api/kpi?kpiMode=0')).json();
  assert.deepEqual([overview.forecasts.some((item) => item.id === made.id), overview.reserve.some((item) => item.id === made.id)], [false, true]);

  // Nothing changed means nothing written.
  const before = (await notes()).length;
  assert.equal((await change({ line_count: 5, product_type: '传输专线' })).status, 200);
  assert.equal((await notes()).length, before);
  // The count cannot go below what has landed.
  await request(`/api/kpi/forecasts/${made.id}/progress`, { method: 'POST', body: { note: '开通 2 条', landed_count: 2 } });
  const tooFew = await change({ line_count: 1 });
  assert.equal(tooFew.status, 400);
  assert.match((await tooFew.json()).error, /已落地 2 条/);

  db.prepare('DELETE FROM kpi_forecast WHERE id = ?').run(made.id);
  db.exec("DELETE FROM leased_line WHERE group_product_code LIKE 'FEL%'");
});

test('the KPI form offers every manager, not only those with lines this year', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, manager_name, start_time, updated_at)
    VALUES (?, '名单集团', ?, ?, '正常在用', ?, '2015-01-01', ?)`);
  // An old line in a KPI product, a line outside the KPI products, and a name with spaces around it.
  insert.run('MN001', 'MNL1', '互联网专线', '老线经理', nowIso());
  insert.run('MN002', 'MNL2', '其他产品', '非KPI经理', nowIso());
  insert.run('MN003', 'MNL3', '互联网专线', ' 带空格经理 ', nowIso());
  insert.run('MN004', 'MNL4', '互联网专线', '', nowIso());
  db.prepare('INSERT INTO group_directory (group_code, group_name, manager_name) VALUES (?, ?, ?)').run('MN900', '清单集团', '只在清单经理');

  const names = (await (await request('/api/kpi?kpiMode=1')).json()).managerNames;
  for (const name of ['老线经理', '非KPI经理', '带空格经理', '只在清单经理']) assert.equal(names.includes(name), true, name);
  assert.equal(names.includes(''), false);
  assert.equal(names.includes(' 带空格经理 '), false);
  assert.equal(new Set(names).size, names.length, 'each name once');

  db.exec("DELETE FROM leased_line WHERE group_product_code LIKE 'MNL%'; DELETE FROM group_directory WHERE group_code = 'MN900'");
});

test('a forecast is archived, not deleted: done or dropped with a reason, out of every count, and can be reopened', async () => {
  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, manager_name, updated_at)
    VALUES ('AC001', '归档集团', 'ACL1', '互联网专线', '正常在用', '归档经理', ?)`).run(nowIso());
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const body = { group_code: 'AC001', product_type: '互联网专线', year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, confidence: 'likely' };
  const make = async (extra) => (await (await request('/api/kpi/forecasts', { method: 'POST', body: { ...body, kind: 'added', line_count: 4, ...extra } })).json()).id;
  const won = await make();
  const lost = await make();
  const goneAway = await make({ kind: 'cancelled', line_count: 2 });
  await request(`/api/kpi/forecasts/${lost}/progress`, { method: 'POST', body: { note: '先开通 1 条', landed_count: 1 } });
  const overview = async () => (await request('/api/kpi?kpiMode=0')).json();
  const before = await overview();
  const archive = (id, payload) => request(`/api/kpi/forecasts/${id}/archive`, { method: 'POST', body: payload });

  assert.equal((await archive(won, { status: 'maybe' })).status, 400);
  assert.equal((await archive(lost, { status: 'dropped' })).status, 400, 'dropped needs a reason');
  assert.equal((await archive(lost, { status: 'dropped', reason: '挽留成功' })).status, 400, 'a reason for the other kind');
  assert.equal((await archive(lost, { status: 'dropped', reason: '其他' })).status, 400, '其他 needs words');
  assert.equal((await archive(lost, { status: 'dropped', reason: '友商签约', note: 'x'.repeat(201) })).status, 400);

  // Done: what was left lands. Dropped: what landed stays, the rest stops counting.
  assert.equal((await archive(won, { status: 'done', note: '合同已签' })).status, 200);
  assert.equal((await archive(lost, { status: 'dropped', reason: '友商签约', note: '对方报价更低' })).status, 200);
  assert.equal((await archive(goneAway, { status: 'dropped', reason: '挽留成功' })).status, 200);
  assert.equal((await archive(won, { status: 'done' })).status, 409, 'once only');
  const rows = Object.fromEntries(db.prepare('SELECT id, landed_count, archive_status, archive_reason, archive_note FROM kpi_forecast WHERE id IN (?, ?, ?)').all(won, lost, goneAway).map((row) => [row.id, { ...row }]));
  assert.deepEqual(rows[won], { id: won, landed_count: 4, archive_status: 'done', archive_reason: null, archive_note: '合同已签' });
  assert.deepEqual(rows[lost], { id: lost, landed_count: 1, archive_status: 'dropped', archive_reason: '友商签约', archive_note: '对方报价更低' });

  const after = await overview();
  const ids = (list) => list.map((row) => row.id);
  for (const id of [won, lost, goneAway]) assert.equal(ids(after.forecasts).includes(id), false, 'out of the open list');
  assert.deepEqual(ids(after.archived).filter((id) => [won, lost, goneAway].includes(id)).sort(), [won, lost, goneAway].sort());
  // Out of every forecast figure: 4 + 3 left to add and 2 to cancel, all gone.
  assert.equal(after.forecast.added, before.forecast.added - 7);
  assert.equal(after.forecast.cancelled, before.forecast.cancelled - 2);
  const notes = async (id) => (await (await request(`/api/kpi/forecasts/${id}/progress`)).json()).entries.map((entry) => entry.note);
  assert.equal((await notes(won))[0], '归档：已完结（已落地）；已落地 0 → 4；合同已签');
  assert.equal((await notes(lost))[0], '归档：未完结（未落地）；原因：友商签约；实际落地 1 条（预计 4 条），其余 3 条不再计入；对方报价更低');
  assert.equal((await notes(goneAway))[0], '归档：未完结（未销户）；原因：挽留成功；实际销户 0 条（预计 2 条），其余 2 条不再计入');

  // An archived forecast takes no edits or progress until it is reopened.
  assert.equal((await request(`/api/kpi/forecasts/${lost}`, { method: 'PATCH', body: { line_count: 6 } })).status, 409);
  assert.equal((await request(`/api/kpi/forecasts/${lost}/progress`, { method: 'POST', body: { note: '还在谈' } })).status, 409);
  // Nor does it reach a fill link.
  const link = (await (await request('/api/share-links', { method: 'POST', body: { manager: '归档经理', scopes: ['progress'], days: 1 } })).json()).path.slice(6);
  assert.deepEqual((await (await request(`/api/fill/${link}`, {}, false)).json()).forecasts, []);
  assert.equal((await request(`/api/fill/${link}/forecasts/${lost}/progress`, { method: 'POST', body: { note: 'x' } }, false)).status, 404);

  // Reopening brings back what had landed before it was closed.
  assert.equal((await request(`/api/kpi/forecasts/${won}/restore`, { method: 'POST' })).status, 200);
  assert.equal((await request(`/api/kpi/forecasts/${won}/restore`, { method: 'POST' })).status, 409);
  const reopened = db.prepare('SELECT landed_count, archive_status, archived_at FROM kpi_forecast WHERE id = ?').get(won);
  assert.deepEqual({ ...reopened }, { landed_count: 0, archive_status: null, archived_at: null });
  assert.equal((await notes(won))[0], '取消归档（原为已完结（已落地））');
  assert.equal((await overview()).forecast.added, before.forecast.added - 3, 'counts again');

  // Done with fewer lines than forecast: what landed counts, the rest stops counting.
  const partial = await make({ line_count: 10 });
  assert.equal((await archive(partial, { status: 'done', landed_count: 11 })).status, 400);
  assert.equal((await archive(partial, { status: 'done', landed_count: 0 })).status, 400, 'done needs at least one');
  assert.equal((await archive(partial, { status: 'done', landed_count: 'x' })).status, 400);
  const addedBefore = (await overview()).forecast.added;
  assert.equal((await archive(partial, { status: 'done', landed_count: 5, note: '客户只要 5 条' })).status, 200);
  assert.deepEqual({ ...db.prepare('SELECT landed_count, archive_status, landed_before_archive FROM kpi_forecast WHERE id = ?').get(partial) }, { landed_count: 5, archive_status: 'done', landed_before_archive: 0 });
  assert.equal((await notes(partial))[0], '归档：已完结（已落地）；已落地 0 → 5；实际落地 5 条（预计 10 条），其余 5 条不再计入；客户只要 5 条');
  assert.equal((await overview()).forecast.added, addedBefore - 10, 'none of the ten counts as forecast any more');
  // Dropped can set the count too, up or down from what was recorded.
  const dropped = await make({ line_count: 6 });
  assert.equal((await archive(dropped, { status: 'dropped', reason: '客户无需求', landed_count: 2 })).status, 200);
  assert.equal(db.prepare('SELECT landed_count FROM kpi_forecast WHERE id = ?').get(dropped).landed_count, 2);
  assert.equal((await request(`/api/kpi/forecasts/${dropped}/restore`, { method: 'POST' })).status, 200);
  assert.equal(db.prepare('SELECT landed_count FROM kpi_forecast WHERE id = ?').get(dropped).landed_count, 0, 'reopening goes back to before');
  db.prepare('DELETE FROM kpi_forecast WHERE id IN (?, ?)').run(partial, dropped);

  // The group profile says how each one ended.
  const profile = await (await request('/api/groups/AC001?kpiMode=0')).json();
  const status = Object.fromEntries(profile.forecasts.map((row) => [row.id, [row.archive_status, row.archive_reason]]));
  assert.deepEqual([status[won], status[lost]], [[null, null], ['dropped', '友商签约']]);

  db.exec("DELETE FROM share_link_source; DELETE FROM share_link");
  db.prepare('DELETE FROM kpi_forecast WHERE id IN (?, ?, ?)').run(won, lost, goneAway);
  db.exec("DELETE FROM leased_line WHERE group_product_code = 'ACL1'");
});

const extensionMail = `政企客户部：
        我司重要集团客户武汉百佳妇产医院有限公司，集团编码：1270103117，有专线延伸服务项目建档需求，专线延伸合同金额：2601元，项目责任人：客户经理周明，项目由铁通执行交付。当前已联系属地交付商完成项目结算材料，详见附件，该项目移动侧利润5%。
        订购资费档次：数据专线延伸服务档次二150元/次，15次；数据专线延伸服务档次一9元/次，39次；折扣100%，总出账价格：2601元。售前确认书金额：2470.90元。
        现申请产品建档，妥否，请批示！`;

test('a 专线延伸 filing mail is read out field by field, and what does not add up is said', async () => {
  const { parseExtensionMail, mailText } = await import('../server/lib/extension-parse.js');
  const { draft, missing, warnings, tierTotal } = parseExtensionMail(extensionMail);
  assert.deepEqual({ ...draft, tiers: undefined }, {
    group_code: '1270103117', group_name: '武汉百佳妇产医院有限公司', manager_name: '周明',
    contract_amount: 2601, billing_amount: 2601, presale_amount: 2470.9, discount: 100, profit_rate: 5, deliverer: '铁通', line_type: '数据专线', tiers: undefined
  });
  assert.deepEqual(draft.tiers, [
    { name: '数据专线延伸服务档次二', level: 2, price: 150, times: 15, subtotal: 2250 },
    { name: '数据专线延伸服务档次一', level: 1, price: 9, times: 39, subtotal: 351 }
  ]);
  assert.deepEqual([missing, warnings, tierTotal], [[], [], 2601]);

  // The same mail as HTML, with thousands separators.
  const html = '<div>我司重要集团客户武汉百佳妇产医院有限公司，集团编码：1270103117，</div><p>合同金额：2,601元&nbsp;项目责任人：客户经理周明，项目由铁通执行交付。</p><p>订购资费档次：数据专线延伸服务档次二150元/次，15次；数据专线延伸服务档次一9元/次，39次；折扣100%，总出账价格：2,601.00元。</p>';
  assert.equal(mailText(html).includes('<'), false);
  const fromHtml = parseExtensionMail(html);
  assert.deepEqual([fromHtml.draft.contract_amount, fromHtml.draft.billing_amount, fromHtml.draft.tiers.length], [2601, 2601, 2]);
  // Missing figures stay empty, never 0, and are listed.
  const thin = parseExtensionMail('集团客户某某公司，集团编码：123456789，项目由铁通执行交付。');
  assert.deepEqual([thin.draft.contract_amount, thin.draft.billing_amount, thin.draft.manager_name], [null, null, '']);
  assert.deepEqual(thin.missing, ['客户经理', '合同金额', '出账金额', '售前确认书金额', '订购资费档次', '专线类型（数据专线或互联网专线）']);
  assert.equal(parseExtensionMail('互联网专线延伸服务档次一 9元/次，2次').draft.line_type, '互联网专线');
  // Figures that do not add up are pointed out.
  const off = parseExtensionMail(extensionMail.replace('总出账价格：2601元', '总出账价格：2700元'));
  assert.deepEqual(off.warnings, ['各档次合计 2601 元（折扣后），与出账金额 2700 元不一致', '合同金额 2601 元与出账金额 2700 元不一致']);
});

test('专线延伸台账: read from the mailbox, checked, saved once per mail, filled in later, every change logged', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  const searches = [];
  t.mock.method(agentMail, 'search', async (options) => {
    searches.push(options);
    return [
      { message_id: 'msg_ext1', subject: '关于武汉百佳妇产医院专线延伸建档的请示', from: { name: '周明', email: 'zm@example.com' }, created_at: '2026-11-20T02:00:00Z', snippet: '我司重要集团客户<b>武汉百佳</b>' },
      { message_id: 'msg_ext2', subject: '另一封', from: { email: 'x@example.com' }, created_at: '2026-11-21T02:00:00Z', snippet: '' }
    ];
  });
  t.mock.method(agentMail, 'read', async (id) => ({
    message_id: id, subject: '关于武汉百佳妇产医院专线延伸建档的请示', from: { name: '周明', email: 'zm@example.com' }, created_at: '2026-11-20T02:00:00Z',
    body: extensionMail, body_format: 'PLAIN', attachments: [{ filename: '结算材料.pdf', attachment_id: 'att_1' }]
  }));
  db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, group_product_account_id, product_name, product_status_name, manager_name, updated_at)
    VALUES ('1270103117', '武汉百佳妇产医院有限公司', '2705404918972', '9300123', '互联网专线', '正常在用', '王某', ?)`).run(nowIso());

  assert.equal((await request('/api/extensions/mail', {}, false)).status, 401);
  const list = await (await request('/api/extensions/mail')).json();
  assert.deepEqual([list.q, searches[0].q, list.messages.length, list.messages[0].snippet, list.messages[0].importedId], ['专线延伸', '专线延伸', 2, '我司重要集团客户武汉百佳', null]);

  const parsed = await (await request('/api/extensions/mail/msg_ext1/parse', { method: 'POST' })).json();
  assert.deepEqual([parsed.draft.group_code, parsed.draft.billing_amount, parsed.mail.attachments, parsed.importedId], ['1270103117', 2601, ['结算材料.pdf'], null]);
  assert.deepEqual([parsed.draft.billing_month, parsed.draft.line_type], ['2026-11', '数据专线'], 'billed in the month the mail came, under the line product it names');
  // The mail's manager differs from the ledger's: said, not silently changed.
  assert.deepEqual(parsed.warnings, ['邮件写的客户经理是 周明，台账中是 王某']);
  assert.equal((await request('/api/extensions/mail/bad id/parse', { method: 'POST' })).status, 400);

  // Saving: what the mail said, as checked by a person; the three later fields start empty.
  const save = (body) => request('/api/extensions', { method: 'POST', body });
  assert.equal((await save({ source: 'manual' })).status, 400, 'a group is needed');
  assert.equal((await save({ ...parsed.draft, contract_amount: -1, source: 'manual' })).status, 400);
  assert.equal((await save({ ...parsed.draft, source: 'mail', mail: { id: 'not-an-id' } })).status, 400);
  const created = await save({ ...parsed.draft, source: 'mail', mail: parsed.mail, text: parsed.text });
  assert.equal(created.status, 201);
  const row = await created.json();
  assert.deepEqual([row.group_name, row.manager_name, row.billing_amount, row.tiers.length, row.mail_attachments, row.missing], ['武汉百佳妇产医院有限公司', '周明', 2601, 2, ['结算材料.pdf'], ['产品编码', '产品账户', '下游单位']]);
  assert.equal((await save({ ...parsed.draft, source: 'mail', mail: parsed.mail })).status, 409, 'one mail, one record');
  // An entered mail is no longer listed, unless asked for.
  const after = await (await request('/api/extensions/mail')).json();
  assert.deepEqual([after.messages.map((item) => item.id), after.hidden], [['msg_ext2'], { imported: 1, skipped: 0 }]);
  assert.equal((await (await request('/api/extensions/mail?all=1')).json()).messages[0].importedId, row.id);

  // Filling in the rest: the product code is the number, and it finds its line.
  const patch = (body) => request(`/api/extensions/${row.id}`, { method: 'PATCH', body });
  assert.equal((await patch({ product_code: 'pg.dt.zx.hlw' })).status, 400);
  assert.equal((await patch({ downstream_kind: 'nonsense' })).status, 400);
  assert.equal((await patch({ downstream_kind: 'other' })).status, 400, 'a named unit needs its name');
  const filled = await (await patch({ product_code: '2705404918972', product_account: '9300123', downstream_kind: 'supplier' })).json();
  assert.deepEqual([filled.downstream, filled.missing, filled.line.group_product_code, filled.changed], ['供应商安排', [], '2705404918972', 3]);
  const named = await (await patch({ downstream_kind: 'other', downstream_name: '某某通信工程公司' })).json();
  assert.equal(named.downstream, '某某通信工程公司');
  const self = await (await patch({ downstream_kind: 'self', downstream_name: '不该留下' })).json();
  assert.deepEqual([self.downstream, self.downstream_name], ['自施工', null]);
  const tiers = await (await patch({ tiers: [{ name: '档次一', price: 9, times: 40 }] })).json();
  assert.deepEqual(tiers.tiers, [{ name: '档次一', price: 9, times: 40, subtotal: 360 }]);
  assert.equal((await patch({ tiers: [{ name: '档次一', price: 9, times: 0 }] })).status, 400);

  const history = await (await request(`/api/extensions/${row.id}/log`)).json();
  const fields = history.filter((entry) => entry.action === 'edit').map((entry) => entry.field_name);
  for (const field of ['product_code', 'product_account', 'downstream_kind', 'downstream_name', 'tiers']) assert.equal(fields.includes(field), true, field);
  assert.equal(history.at(-1).action, '从邮件录入');
  assert.equal((await (await request(`/api/extensions/${row.id}/text`)).json()).text.includes('武汉百佳妇产医院有限公司'), true);

  // Pasted text and a blank record take the same path.
  const pasted = await (await request('/api/extensions/parse', { method: 'POST', body: { text: extensionMail } })).json();
  assert.equal(pasted.draft.presale_amount, 2470.9);
  assert.equal((await request('/api/extensions/parse', { method: 'POST', body: { text: ' ' } })).status, 400);
  assert.equal((await save({ group_name: '手动集团', source: 'manual' })).status, 400, 'a billing month and line type are needed');
  assert.equal((await save({ group_name: '手动集团', source: 'manual', billing_month: '2026-13', line_type: '数据专线' })).status, 400);
  const manual = await (await save({ group_name: '手动集团', source: 'manual', billing_month: '2026-10', line_type: '互联网专线' })).json();

  const ledger = await (await request('/api/extensions')).json();
  assert.deepEqual([ledger.summary.count, ledger.summary.billing, ledger.summary.incomplete], [2, 2601, 1]);
  const exportedRows = async (query = '') => {
    const response = await request(`/api/extensions/export/xlsx${query}`);
    assert.equal(response.status, 200);
    const book = XLSX.read(Buffer.from(await response.arrayBuffer()));
    return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { raw: false });
  };
  const everything = await exportedRows();
  assert.deepEqual(everything.map((item) => item.集团名称).sort(), ['手动集团', '武汉百佳妇产医院有限公司'].sort());
  assert.equal(everything.find((item) => item.集团名称 === '武汉百佳妇产医院有限公司').集团编码, '1270103117');
  // The export follows the page's filter: only the rows it is showing.
  assert.deepEqual((await exportedRows(`?ids=${manual.id}`)).map((item) => item.集团名称), ['手动集团']);
  assert.deepEqual(await exportedRows('?ids='), []);
  assert.equal((await request(`/api/extensions/${manual.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM line_extension_log WHERE extension_id = ? AND action = 'delete'").get(manual.id).count, 1, 'the deletion stays on record');

  const scopes = (await (await request('/api/settings/backups')).json()).scopes.find((scope) => scope.key === 'ledger').tables;
  assert.equal(scopes.includes('专线延伸台账'), true);

  db.exec("DELETE FROM line_extension; DELETE FROM line_extension_log; DELETE FROM line_extension_mail; DELETE FROM leased_line WHERE group_product_code = '2705404918972'");
});

test('专线延伸台账: a mail forwarded twice is pointed out, set aside on request, and not entered twice without a yes', async (t) => {
  const { agentMail } = await import('../server/lib/agent-mail.js');
  const subject = '关于武汉百佳妇产医院专线延伸建档的请示';
  const mails = {
    msg_dup1: { subject: `转发：${subject}`, created_at: '2026-11-22T02:00:00Z' },
    msg_dup2: { subject: `Fw: 转发：${subject}`, created_at: '2026-11-22T03:00:00Z' },
    msg_other: { subject: '另一个项目', created_at: '2026-11-22T04:00:00Z' }
  };
  t.mock.method(agentMail, 'search', async () => Object.entries(mails).map(([message_id, item]) => ({ message_id, subject: item.subject, from: { email: 'x@example.com' }, created_at: item.created_at, snippet: '' })));
  t.mock.method(agentMail, 'read', async (id) => ({ message_id: id, subject: mails[id].subject, from: { email: 'x@example.com' }, created_at: mails[id].created_at, body: extensionMail, body_format: 'PLAIN', attachments: [] }));
  const list = async (query = '') => (await request(`/api/extensions/mail${query}`)).json();
  const save = (body) => request('/api/extensions', { method: 'POST', body });

  // Two copies with the same subject under different forward prefixes: both say so; the third does not.
  let listed = await list();
  const notes = Object.fromEntries(listed.messages.map((item) => [item.id, item.repeats]));
  assert.deepEqual(notes, { msg_dup1: ['还有 1 封主题相同的邮件，可能是重复转发'], msg_dup2: ['还有 1 封主题相同的邮件，可能是重复转发'], msg_other: [] });

  // Reading one copy, then the other: the second knows the first says the same.
  const first = await (await request('/api/extensions/mail/msg_dup1/parse', { method: 'POST' })).json();
  assert.deepEqual(first.repeats, []);
  const second = await (await request('/api/extensions/mail/msg_dup2/parse', { method: 'POST' })).json();
  assert.deepEqual(second.repeats, [`另一封邮件“转发：${subject}”的内容与这封相同，尚未录入`]);

  // The first is entered; the second is now a repeat of a project in the ledger.
  assert.equal((await save({ ...first.draft, source: 'mail', mail: first.mail, text: first.text })).status, 201);
  listed = await list();
  assert.deepEqual(listed.messages.map((item) => item.id), ['msg_dup2', 'msg_other']);
  assert.equal(listed.messages[0].repeats.length, 2);
  assert.match(listed.messages[0].repeats[0], /^与已录入的项目“武汉百佳妇产医院有限公司”（\d{4}-\d{2}-\d{2} 录入）的邮件主题相同/);
  assert.match(listed.messages[0].repeats[1], /^内容与已录入的项目/);
  const again = await (await request('/api/extensions/mail/msg_dup2/parse', { method: 'POST' })).json();
  assert.match(again.repeats[0], /^已经录入过内容相同的项目“武汉百佳妇产医院有限公司”/);

  // Saving it anyway is stopped until the person says it is not a repeat; pasted text the same.
  const refused = await save({ ...again.draft, source: 'mail', mail: again.mail });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).repeat, true);
  const pasted = await (await request('/api/extensions/parse', { method: 'POST', body: { text: extensionMail } })).json();
  assert.equal(pasted.repeats.length, 1);
  assert.equal((await save({ ...pasted.draft, source: 'paste' })).status, 409);
  const confirmed = await save({ ...pasted.draft, source: 'paste', confirmRepeat: true });
  assert.equal(confirmed.status, 201);
  db.prepare('DELETE FROM line_extension WHERE id = ?').run((await confirmed.json()).id);

  // Set aside as a repeat: gone from the list, counted, shown on request, and can be brought back.
  assert.equal((await request('/api/extensions/mail/bad id/skip', { method: 'POST', body: {} })).status, 400);
  assert.equal((await request('/api/extensions/mail/msg_dup2/skip', { method: 'POST', body: { reason: '重复邮件' } })).status, 200);
  listed = await list();
  assert.deepEqual([listed.messages.map((item) => item.id), listed.hidden], [['msg_other'], { imported: 1, skipped: 1 }]);
  const all = await list('?all=1');
  assert.deepEqual(all.messages.find((item) => item.id === 'msg_dup2').skipped.reason, '重复邮件');
  assert.equal((await request('/api/extensions/mail/msg_dup2/skip', { method: 'DELETE' })).status, 200);
  assert.deepEqual((await list()).messages.map((item) => item.id), ['msg_dup2', 'msg_other']);
  // The mailbox itself is only ever searched and read.
  assert.equal(typeof agentMail.trash, 'undefined');

  db.exec('DELETE FROM line_extension; DELETE FROM line_extension_log; DELETE FROM line_extension_mail');
});

test('a line keeps hand-entered IPv4 and IPv6 addresses: checked, tidied, logged, searchable and exported', async () => {
  const id = Number(db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, a_end_address, z_end_address, updated_at)
    VALUES ('IP001', '地址集团', 'IPL1', '互联网专线', '正常在用', '某某路1号机房', '某某大道100号', ?)`).run(nowIso()).lastInsertRowid);
  const patch = (body) => request(`/api/ledger/${id}`, { method: 'PATCH', body });

  // Several addresses, any separator, with or without a prefix length; repeats dropped.
  const saved = await (await patch({ ipv4_address: '10.1.1.1/30，10.1.1.2 10.1.1.1/30', ipv6_address: '240e:1::1/64' })).json();
  assert.deepEqual([saved.ipv4_address, saved.ipv6_address, saved.a_end_address], ['10.1.1.1/30、10.1.1.2', '240e:1::1/64', '某某路1号机房']);
  for (const [field, value] of [['ipv4_address', '10.1.1.256'], ['ipv4_address', '10.1.1.1/33'], ['ipv4_address', '240e:1::1'], ['ipv6_address', '10.1.1.1'], ['ipv6_address', '240e::1/129'], ['ipv4_address', '10.1.1.1/30/1']]) {
    const refused = await patch({ [field]: value });
    assert.equal(refused.status, 400, `${field} ${value}`);
    assert.match((await refused.json()).error, /不是有效的 IPv[46] 地址/);
  }
  assert.equal(db.prepare('SELECT ipv4_address FROM leased_line WHERE id = ?').get(id).ipv4_address, '10.1.1.1/30、10.1.1.2', 'a refused edit changes nothing');
  // Clearing is allowed.
  assert.equal((await (await patch({ ipv6_address: '' })).json()).ipv6_address, null);

  const logged = db.prepare("SELECT field_name, new_value FROM change_log WHERE leased_line_id = ? ORDER BY id").all(id).map((row) => [row.field_name, row.new_value]);
  assert.deepEqual(logged, [['ipv4_address', '10.1.1.1/30、10.1.1.2'], ['ipv6_address', '240e:1::1/64'], ['ipv6_address', null]]);

  // Mask, gateways, IPv6 prefix and DNS: a mask may be typed as bits and is kept dotted.
  const network = await (await patch({ ipv4_mask: '/30', ipv4_gateway: ' 10.1.1.1 ', ipv6_prefix: '/64', ipv6_gateway: '240e:1::1', dns_servers: '114.114.114.114，2400:3200::1 114.114.114.114' })).json();
  assert.deepEqual([network.ipv4_mask, network.ipv4_gateway, network.ipv6_prefix, network.ipv6_gateway, network.dns_servers],
    ['255.255.255.252', '10.1.1.1', '64', '240e:1::1', '114.114.114.114、2400:3200::1']);
  assert.equal((await (await patch({ ipv4_mask: '255.255.255.0' })).json()).ipv4_mask, '255.255.255.0');
  for (const [field, value, message] of [
    ['ipv4_mask', '255.255.0.255', /不是有效的子网掩码/], ['ipv4_mask', '33', /0 到 32/], ['ipv4_gateway', '10.1.1.1/30', /IPv4 网关/],
    ['ipv4_gateway', '10.1.1.1 10.1.1.2', /IPv4 网关/], ['ipv6_prefix', '129', /0 到 128/], ['ipv6_gateway', '10.1.1.1', /IPv6 网关/], ['dns_servers', 'dns.example.com', /DNS/]
  ]) {
    const refused = await patch({ [field]: value });
    assert.equal(refused.status, 400, `${field} ${value}`);
    assert.match((await refused.json()).error, message);
  }
  assert.equal((await (await request('/api/ledger?kpiMode=0&keyword=240e:1::1')).json()).total, 1, 'found by gateway too');

  // Found by address in the ledger search, listed and exported with the line.
  const found = await (await request('/api/ledger?kpiMode=0&keyword=10.1.1.2')).json();
  assert.deepEqual(found.rows.map((row) => [row.group_product_code, row.ipv4_address, row.a_end_address, row.z_end_address]), [['IPL1', '10.1.1.1/30、10.1.1.2', '某某路1号机房', '某某大道100号']]);
  const exported = await request('/api/ledger/export?kpiMode=0&keyword=IPL1');
  const book = XLSX.read(Buffer.from(await exported.arrayBuffer()));
  const sheetRows = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]);
  assert.deepEqual([sheetRows[0].IPv4地址, sheetRows[0].IPv4子网掩码, sheetRows[0].IPv4网关, sheetRows[0].IPv6前缀长度, sheetRows[0].DNS, sheetRows[0].A端地址],
    ['10.1.1.1/30、10.1.1.2', '255.255.255.0', '10.1.1.1', '64', '114.114.114.114、2400:3200::1', '某某路1号机房']);

  // Batch edit never sets one address on many lines.
  await request('/api/ledger/batch', { method: 'PATCH', body: { ids: [id], values: { ipv4_address: '1.1.1.1', remark: '批量' } } });
  assert.equal(db.prepare('SELECT ipv4_address FROM leased_line WHERE id = ?').get(id).ipv4_address, '10.1.1.1/30、10.1.1.2');

  db.exec(`DELETE FROM change_log WHERE leased_line_id = ${id}; DELETE FROM leased_line WHERE id = ${id}`);
});

test('amounts typed by hand are read with commas and 元, refused when unreadable instead of wiped, and edits name the account', async () => {
  const id = Number(db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, actual_monthly_fee, updated_at)
    VALUES ('AM001', '金额集团', 'AML1', '互联网专线', '正常在用', 800, ?)`).run(nowIso()).lastInsertRowid);
  const patch = (body) => request(`/api/ledger/${id}`, { method: 'PATCH', body });
  const fee = () => db.prepare('SELECT actual_monthly_fee, actual_yearly_fee, one_time_fee FROM leased_line WHERE id = ?').get(id);
  assert.equal(serverModule.parseAmount('1,200').value, 1200);
  assert.equal(serverModule.parseAmount('¥ 88.5').value, 88.5);
  assert.equal(serverModule.parseAmount('').value, null);

  assert.equal((await patch({ actual_monthly_fee: '1,200', actual_yearly_fee: '14400元', one_time_fee: '￥500.5' })).status, 200);
  assert.deepEqual({ ...fee() }, { actual_monthly_fee: 1200, actual_yearly_fee: 14400, one_time_fee: 500.5 });
  for (const typed of ['一千二', '1200/月', '12.5.3', '-100']) {
    const refused = await patch({ actual_monthly_fee: typed });
    assert.equal(refused.status, 400, typed);
    assert.match((await refused.json()).error, /实际月资费/);
  }
  assert.equal(fee().actual_monthly_fee, 1200, 'an unreadable amount leaves the one there alone');
  // Clearing on purpose still works.
  assert.equal((await (await patch({ one_time_fee: '' })).json()).one_time_fee, null);
  // Batch edit reads amounts the same way.
  assert.equal((await request('/api/ledger/batch', { method: 'PATCH', body: { ids: [id], values: { actual_monthly_fee: 'abc' } } })).status, 400);
  assert.equal((await request('/api/ledger/batch', { method: 'PATCH', body: { ids: [id], values: { actual_monthly_fee: '1,300' } } })).status, 200);
  assert.equal(fee().actual_monthly_fee, 1300);

  // The change log names the signed-in account, for single and batch edits alike.
  const account = (await (await request('/api/auth/status')).json()).user.username;
  const editors = db.prepare('SELECT DISTINCT changed_by, change_source FROM change_log WHERE leased_line_id = ? ORDER BY change_source').all(id).map((row) => [row.changed_by, row.change_source]);
  assert.deepEqual(editors, [[account, 'batch'], [account, 'manual']]);
  // Amounts read in the log as typed numbers: 800 → 1200, not 800.0 → 1200.0.
  assert.deepEqual({ ...db.prepare("SELECT old_value, new_value FROM change_log WHERE leased_line_id = ? AND field_name = 'actual_monthly_fee' ORDER BY id LIMIT 1").get(id) }, { old_value: '800', new_value: '1200' });

  db.exec(`DELETE FROM change_log WHERE leased_line_id = ${id}; DELETE FROM leased_line WHERE id = ${id}`);
});

test('a 提醒/忽略 mark covers one stop: when the line stops again later it shows as unmarked', async () => {
  const id = Number(db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, status_time, total_arrears, manager_name, updated_at)
    VALUES ('WM001', '标注集团', 'WML1', '互联网专线', '停机', '2026-03-01 00:00:00', 300, '标注经理', ?)`).run(nowIso()).lastInsertRowid);
  const markOf = async () => (await (await request('/api/warnings?asOf=2026-10-01&kpiMode=1')).json()).rows.find((row) => row.id === id)?.mark;
  const unmarked = async () => (await (await request('/api/workbench?kpiMode=1')).json()).warnings.unmarked;
  const before = await unmarked();

  assert.equal((await request(`/api/warnings/${id}`, { method: 'PATCH', body: { mark: 'ignore' } })).status, 200);
  assert.equal(await markOf(), 'ignore');
  assert.equal(await unmarked(), before - 1);
  assert.equal(db.prepare('SELECT status_time FROM line_warning_mark WHERE line_id = ?').get(id).status_time, '2026-03-01 00:00:00', 'the mark keeps the stop it was for');

  // The line came back and stopped again: the old 忽略 no longer hides it.
  db.prepare("UPDATE leased_line SET status_time = '2026-08-15 00:00:00' WHERE id = ?").run(id);
  assert.equal(await markOf(), 'unmarked');
  assert.equal(await unmarked(), before);
  // Marking it again covers the new stop.
  await request(`/api/warnings/${id}`, { method: 'PATCH', body: { mark: 'remind' } });
  assert.equal(await markOf(), 'remind');
  // A mark brought back by a rollback without its stop still counts, as before.
  db.prepare('UPDATE line_warning_mark SET status_time = NULL WHERE line_id = ?').run(id);
  assert.equal(await markOf(), 'remind');

  db.exec(`DELETE FROM line_warning_mark WHERE line_id = ${id}; DELETE FROM leased_line WHERE id = ${id}`);
});

test('台账状态 follows the report: not editable, re-synced once with a log entry, and the home cards count what their lists show', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, updated_at)
    VALUES ('LS001', '状态集团', ?, '互联网专线', ?, ?, ?)`);
  // One line an earlier hand edit left apart from the report, as could exist before this change.
  const apart = Number(insert.run('LSL1', '停机', '正常在用', nowIso()).lastInsertRowid);
  const inLine = Number(insert.run('LSL2', '正式销户', '正式销户', nowIso()).lastInsertRowid);

  // The home cards and the lists they open agree, whatever 台账状态 says.
  const stats = await (await request('/api/stats?kpiMode=0')).json();
  const listed = async (filter) => (await (await request(`/api/ledger?kpiMode=0&statFilter=${filter}&pageSize=100`)).json()).total;
  assert.equal(stats.active, await listed('active'));
  assert.equal(stats.cancelled, await listed('cancelled'));

  // Brought back in line once, logged as following the report; lines already in line are untouched.
  assert.equal(serverModule.syncLedgerStatus(db), 1);
  assert.equal(db.prepare('SELECT ledger_status FROM leased_line WHERE id = ?').get(apart).ledger_status, '停机');
  assert.deepEqual({ ...db.prepare('SELECT old_value, new_value, changed_by, change_source FROM change_log WHERE leased_line_id = ?').get(apart) },
    { old_value: '正常在用', new_value: '停机', changed_by: '系统', change_source: 'system' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM change_log WHERE leased_line_id = ?').get(inLine).n, 0);
  assert.equal(serverModule.syncLedgerStatus(db), 0, 'nothing left to do the second time');

  // It can no longer be edited, alone or in a batch; other fields still can.
  assert.equal((await request(`/api/ledger/${apart}`, { method: 'PATCH', body: { ledger_status: '正常在用' } })).status, 400);
  assert.equal((await request('/api/ledger/batch', { method: 'PATCH', body: { ids: [apart], values: { ledger_status: '正常在用' } } })).status, 400);
  const mixed = await (await request(`/api/ledger/${apart}`, { method: 'PATCH', body: { ledger_status: '正常在用', remark: '只改备注' } })).json();
  assert.deepEqual([mixed.ledger_status, mixed.remark], ['停机', '只改备注']);

  db.exec(`DELETE FROM change_log WHERE leased_line_id IN (${apart}, ${inLine}); DELETE FROM leased_line WHERE id IN (${apart}, ${inLine})`);
});

test('the monthly report gives the month in Word and Excel from the same figures as the pages', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, actual_monthly_fee, total_arrears, updated_at)
    VALUES (?, ?, ?, '互联网专线', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const line = (code, status, manager, start, statusTime = null, fee = 1000, arrears = 0) => insert.run('MR001', '月报集团', code, status, status, manager, start, statusTime, fee, arrears, nowIso());
  line('0MRL1', '正常在用', '月报经理甲', '2031-03-05');
  line('MRL2', '正常在用', '月报经理甲', '2031-03-20', null, 800);
  line('MRL3', '正式销户', '月报经理乙', '2030-05-01', '2031-03-10', 600);
  line('MRL4', '正常在用', '月报经理乙', '2031-02-10', null, 1000, 3000);
  line('MRL5', '停机', '月报经理乙', '2025-01-01', '2026-01-01', 500, 1234.5);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([
    { 月份: 203103, 集团编码: 'MR001', 集团名称: '月报集团', 集团客户经理ID: 'MR1', 集团客户经理: '月报经理甲', 产品大类ID: 'HLZX', 产品大类名称: '互联网专线', 政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: 3000 },
    { 月份: 203102, 集团编码: 'MR001', 集团名称: '月报集团', 集团客户经理ID: 'MR1', 集团客户经理: '月报经理甲', 产品大类ID: 'HLZX', 产品大类名称: '互联网专线', 政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: 4000 }
  ]), 'BOSS');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '收入.xlsx');
  const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
  assert.equal((await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } })).status, 200);

  assert.equal((await request('/api/reports/monthly?month=2031-3&format=xlsx', {}, true)).status, 400, 'a month must be 年-月');
  assert.equal((await request('/api/reports/monthly?month=2031-03', {}, false)).status, 401);

  // Excel: the overview and every list, codes kept as text.
  const excel = await request('/api/reports/monthly?month=2031-03&format=xlsx&kpiMode=0');
  assert.equal(excel.status, 200);
  assert.match(decodeURIComponent(excel.headers.get('content-disposition')), /专线经营月报-2031-03-全部产品\.xlsx/);
  const workbook = XLSX.read(Buffer.from(await excel.arrayBuffer()));
  assert.deepEqual(workbook.SheetNames, ['概览', '客户经理', '本月新增', '本月销户', '集团收入', '收入异动', '欠费预警', '在用欠费']);
  const rows = (name) => XLSX.utils.sheet_to_json(workbook.Sheets[name]);
  const mine = (list) => list.filter((row) => String(row.集团编码 ?? '').startsWith('MR') || String(row.客户经理 ?? '').startsWith('月报'));
  assert.deepEqual(mine(rows('本月新增')).map((row) => row.集团产品编码).sort(), ['0MRL1', 'MRL2']);
  assert.deepEqual(mine(rows('本月销户')).map((row) => row.集团产品编码), ['MRL3']);
  const managers = Object.fromEntries(mine(rows('客户经理')).map((row) => [row.客户经理, [row.本月新增, row.本月销户, row.本月净增, row.年度净增, row.本月月资费净增]]));
  assert.deepEqual(managers, { 月报经理甲: [2, 0, 2, 2, 1800], 月报经理乙: [0, 1, -1, 0, -600] });
  // 年度平均专线 ARPU to March: 7000 of 专线收入 over 3 + 4 month-end lines, all under the report's manager.
  const yearly = Object.fromEntries(mine(rows('客户经理')).map((row) => [row.客户经理, row.年度平均专线ARPU]));
  assert.deepEqual(yearly, { 月报经理甲: 1000, 月报经理乙: '' });
  const revenueRow = rows('集团收入').find((row) => row.集团编码 === 'MR001');
  assert.deepEqual([revenueRow.本月信息化收入, revenueRow.上月收入, revenueRow.较上月, revenueRow.环比], [3000, 4000, -1000, '-25%']);
  assert.ok(mine(rows('欠费预警')).some((row) => row.集团产品编码 === 'MRL5' && row.预警等级 === '待销户（满 180 天）'));
  assert.deepEqual(mine(rows('在用欠费')).map((row) => [row.集团产品编码, row.总欠费, row.约合月数, row.催缴]), [['MRL4', 3000, 3, '待催缴']]);

  // The points are worked out from the figures, and say nothing the data does not hold.
  const overviewText = XLSX.utils.sheet_to_json(workbook.Sheets['概览'], { header: 1 }).flat().join('\n');
  assert.match(overviewText, /本月新增 \d+ 条、销户 \d+ 条/);
  assert.match(overviewText, /收入下降最多的集团是 月报集团（-1,000\.00 元，-25\.0%）/);
  assert.match(overviewText, /2031 年截至本月平均专线 ARPU [\d,.]+ 元（按 2 个月：.*）；缺少 1 月的收入报表，未计入。/);

  // Word: a real .docx with the same points and tables.
  const word = await request('/api/reports/monthly?month=2031-03&format=docx&kpiMode=0');
  assert.equal(word.status, 200);
  assert.match(word.headers.get('content-type'), /wordprocessingml\.document/);
  const zipped = XLSX.CFB.read(Buffer.from(await word.arrayBuffer()), { type: 'buffer' });
  const part = (name) => Buffer.from(zipped.FileIndex[zipped.FullPaths.indexOf(`Root Entry/${name}`)].content).toString('utf8');
  assert.match(part('[Content_Types].xml'), /wordprocessingml\.document\.main\+xml/);
  const document = part('word/document.xml');
  assert.match(document, /专线经营月报 · 2031 年 3 月/);
  assert.match(document, /收入下降最多的集团是 月报集团/);
  assert.match(document, /月报经理甲/);
  assert.equal(document.includes('<script'), false);

  // A month without a revenue report says so instead of showing figures.
  const without = XLSX.read(Buffer.from(await (await request('/api/reports/monthly?month=2031-01&format=xlsx&kpiMode=0')).arrayBuffer()));
  assert.equal(without.SheetNames.includes('集团收入'), false);
  assert.match(XLSX.utils.sheet_to_json(without.Sheets['概览'], { header: 1 }).flat().join('\n'), /2031-01 的集团收入报表尚未导入/);

  db.exec("DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_code = 'MR001'");
});

test('收入异动 lists groups whose 专线收入 fell by the threshold, fell two months running, or is missing for lines in service', async () => {
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, updated_at)
    VALUES (?, ?, ?, '互联网专线', '正常在用', '正常在用', ?, ?, ?)`);
  insert.run('AL3', '异动三', 'ALL3', '异动经理甲', '2030-01-01', nowIso());
  insert.run('AL4', '只在台账', 'ALL4', '异动经理乙', '2030-01-01', nowIso());
  insert.run('AL5', '月底才开通', 'ALL5', '异动经理乙', '2031-03-20', nowIso());
  const row = (month, code, revenue, manager = ['AM1', '异动经理甲']) => ({ 月份: month, 集团编码: code, 集团名称: `集团${code}`, 集团客户经理ID: manager[0], 集团客户经理: manager[1],
    产品大类ID: 'HLZX', 产品大类名称: '互联网专线', 政企分类产品: '专线', 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: revenue });
  const series = { AL1: [1000, 900, 500], AL2: [1000, 1000, 800], AL3: [700, 600, null], AL6: [500, 700, 900] };
  const rows = [];
  for (const [code, values] of Object.entries(series)) {
    values.forEach((value, index) => { if (value !== null) rows.push(row(203101 + index, code, value, code === 'AL6' ? ['AM2', '异动经理乙'] : undefined)); });
  }
  rows.push(row(203103, 'AL9', 100, ['AM2', '异动经理乙']));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), 'BOSS');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '收入.xlsx');
  const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
  assert.equal((await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } })).status, 200);

  const alerts = async (extra = '') => (await request(`/api/revenue/alerts?month=2031-03&kpiMode=0${extra}`)).json();
  // Other tests leave lines behind in this database: only this test's groups are looked at.
  const kindsOf = (data) => Object.fromEntries(data.items.filter((item) => item.groupCode.startsWith('AL')).map((item) => [item.groupCode, item.kinds]));
  const at30 = await alerts();
  assert.deepEqual(kindsOf(at30), {
    AL1: ['decline', 'falling'],        // 900 → 500, and 1000 → 900 → 500
    AL3: ['decline', 'noRevenue', 'falling'], // 700 → 600 → nothing, with a line in service all month
    AL4: ['noRevenue']                  // lines in service, never in the report
  });
  assert.deepEqual([at30.threshold, at30.hasPrevious], [30, true]);
  assert.equal(at30.counts.falling, at30.items.filter((item) => item.kinds.includes('falling')).length);
  const al1 = at30.items.find((item) => item.groupCode === 'AL1');
  assert.deepEqual([al1.lineRevenue, al1.previousLineRevenue, al1.beforeLineRevenue, al1.change, Math.round(al1.changeRate * 1000) / 1000, al1.inReport], [500, 900, 1000, -400, -0.444, true]);
  assert.deepEqual([at30.items.find((item) => item.groupCode === 'AL4').inReport, at30.items.find((item) => item.groupCode === 'AL4').managerName], [false, '异动经理乙']);
  // AL5 opened late in the month and AL6 is rising: neither is listed. A lower threshold adds AL2 (-20%).
  assert.deepEqual(Object.keys(kindsOf(await alerts('&threshold=20'))).sort(), ['AL1', 'AL2', 'AL3', 'AL4']);
  // The manager filter of the revenue page applies, by the report's manager id (the ledger's name for AL4).
  assert.deepEqual(Object.keys(kindsOf(await alerts('&managers=AM2'))), ['AL4']);
  // A month whose previous report is missing can only show lines without revenue.
  const first = await alerts().then(() => request('/api/revenue/alerts?month=2031-01&kpiMode=0')).then((response) => response.json());
  assert.equal(first.hasPrevious, false);
  assert.ok(first.items.every((item) => item.kinds.join() === 'noRevenue'));

  db.exec("DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_code LIKE 'AL%'");
});

test('年度平均专线 ARPU is the months\' average 专线收入 over their average month-end lines in service', async () => {
  const row = (month, category, revenue) => ({ 月份: month, 集团编码: 'YA1', 集团名称: '年度集团', 集团客户经理ID: 'Y1', 集团客户经理: '年度经理',
    产品大类ID: category === '专线' ? 'HLZX' : 'YUN', 产品大类名称: category === '专线' ? '互联网专线' : '云服务', 政企分类产品: category, 出账金额: '0', 税费: '0', 调账金额: '0', 调账税费: '0', 计算后信息化收入: revenue });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([row(203103, '专线', 3000), row(203103, '其他', 1000), row(203104, '专线', 5000)]), 'BOSS');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '收入.xlsx');
  const preview = await (await request('/api/revenue/imports/preview', { method: 'POST', body: form })).json();
  assert.equal((await request(`/api/revenue/imports/${preview.id}/commit`, { method: 'POST', body: { replace: true } })).status, 200);
  const yearArpu = async () => (await request('/api/revenue/year-arpu?year=2031&kpiMode=0')).json();
  // Lines other tests left behind count too: only what this test adds is compared.
  const before = await yearArpu();
  assert.deepEqual(before.months.map((item) => item.month), ['2031-03', '2031-04']);

  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, status_time, updated_at)
    VALUES ('YA1', '年度集团', ?, '互联网专线', ?, ?, '年度经理', ?, ?, ?)`);
  insert.run('YAL1', '正常在用', '正常在用', '2030-01-01', null, nowIso());
  insert.run('YAL2', '停机', '停机', '2030-01-01', '2030-06-01', nowIso());
  insert.run('YAL3', '正式销户', '正式销户', '2030-01-01', '2031-04-15', nowIso());  // in service at March's end only
  insert.run('YAL4', '停机执行中', '停机执行中', '2031-03-05', '2031-03-20', nowIso());
  insert.run('YAL5', '正常在用', '正常在用', '2031-05-02', null, nowIso());        // opened after April
  const after = await yearArpu();
  assert.deepEqual(after.months.map((item, index) => item.lineCount - before.months[index].lineCount), [4, 3]);
  assert.deepEqual(after.months.map((item) => item.lineRevenue), [3000, 5000]); // 专线 only
  const lineMonths = after.months.reduce((total, item) => total + item.lineCount, 0);
  assert.equal(after.monthCount, 2);
  assert.equal(after.totalLineRevenue, 8000);
  assert.equal(after.averageLineRevenue, 4000);
  assert.equal(after.averageLineCount, Math.round((lineMonths / 2) * 10) / 10);
  assert.equal(after.arpu, Math.round((8000 / lineMonths) * 100) / 100);
  // A year without a report shows nothing rather than a zero.
  const empty = await (await request('/api/revenue/year-arpu?year=2032&kpiMode=0')).json();
  assert.deepEqual([empty.monthCount, empty.arpu, empty.averageLineRevenue, empty.averageLineCount], [0, null, null, null]);

  db.exec("DELETE FROM revenue_source_row; DELETE FROM revenue_batch_month; DELETE FROM revenue_batch; DELETE FROM leased_line WHERE group_code = 'YA1'");
});

test('合同台账: read from its own template, matched by hand, reminded by end date, renewed unless cancelled', async () => {
  const { addMonths, contractColumns, contractProducts, createContractsRouter, extendedTerm, productOf, parseContractWorkbook, readDate } = await import('../server/lib/contracts.js');
  assert.deepEqual([46189, '2026-6-16', '2026/06/16', '2026年6月16日', '20260616', '2026-06-16 00:00:00'].map((value) => readDate(value)), Array(6).fill('2026-06-16'));
  assert.deepEqual([readDate(''), readDate('待定'), readDate('2026-02-30')], [null, undefined, undefined]);
  assert.deepEqual([addMonths('2026-06-16', 24), addMonths('2026-01-31', 1)], ['2028-06-16', '2026-02-28']);

  // The user's own example: two years, 1/1 to 1/1, go on as two more. The day-before style and month ends keep theirs.
  const extend = (start_date, end_date, times, months) => extendedTerm({ start_date, end_date, months }, end_date, times);
  assert.deepEqual(extend('2025-01-01', '2027-01-01', 1), { start: '2027-01-01', end: '2029-01-01' });
  assert.deepEqual(extend('2025-01-01', '2026-12-31', 1), { start: '2027-01-01', end: '2028-12-31' });
  assert.deepEqual(extend('2025-03-01', '2026-02-28', 2), { start: '2027-03-01', end: '2028-02-29' });
  assert.deepEqual(extend('2026-01-01', '2026-01-11', 1), { start: '2026-01-11', end: '2026-01-21' });
  assert.deepEqual(extend(undefined, '2026-01-31', 1, 12), { start: '2026-01-31', end: '2027-01-31' });
  assert.equal(extend(undefined, '2026-01-31', 1), null);

  // One cell may name several products; IDC is left out.
  const split = (value) => { const { lines, ignored } = contractProducts(value); return [lines, ignored]; };
  assert.deepEqual(split('传输专线+IDC'), [['传输专线'], ['IDC']]);
  assert.deepEqual(split('互联网专线（2条）、传输专线*3，IDC机柜 / MPLS VPN专线'), [['互联网专线', '传输专线', 'MPLS VPN专线'], ['IDC机柜']]);
  assert.deepEqual([split('idc'), split('OTN政企专网'), split(null)], [[[], ['idc']], [['OTN政企专网'], []], [[], []]]);
  assert.deepEqual(productOf(['互联网', '传输专线'], '传输专线'), { name: '传输专线', exact: true });
  assert.deepEqual(productOf(['互联网', '传输专线'], '互联网专线'), { name: '互联网', exact: false });
  assert.equal(productOf(['传输专线'], '互联网专线'), null);
  // Only the ten products count, however a contract words them; the many others are left out.
  assert.deepEqual(split('云服务+短信、省内专线卫士，IMS语音专线/互联网电视'), [[], ['云服务', '短信', '省内专线卫士', 'IMS语音专线', '互联网电视']]);
  assert.deepEqual(split('OTN专线+数据专线+跨国专线+SPN+专线')[0], ['OTN专线', '数据专线', '跨国专线', 'SPN', '专线']);
  const { kpiProductNames } = await import('../server/lib/ledger-rules.js');
  for (const name of kpiProductNames) {
    assert.deepEqual(split(name), [[name], []]);
    assert.deepEqual(productOf([name], name), { name, exact: true });
  }
  assert.deepEqual(productOf(['OTN专线', '互联网专线'], 'OTN政企专网'), { name: 'OTN专线', exact: false });
  assert.deepEqual(productOf(['数据专线'], '传输专线'), { name: '数据专线', exact: false });
  assert.deepEqual([productOf(['数据专线'], '互联网专线'), productOf(['互联网专线'], '省内专线卫士')], [null, null]);

  const headers = contractColumns.map(([, label]) => label);
  const sheet = (rows) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, ...rows.map((row) => headers.map((label) => row[label] ?? null))]), 'Sheet1');
    return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
  };
  const base = { 集团名称: '合同测试集团', 集团编号: 32700099001, 产品名称: '互联网专线' };
  const first = sheet([
    { ...base, 合同序号: 'CT-1', 合同编号: 'HT001', '合同有效期/月': 24, 合同总金额: '468,000', 合同生效日期: 46189, 合同结束日期: 46920, 备注: '新签' },
    { ...base, 合同序号: 'CT-2', 合同编号: 'HT002', '合同有效期/月': 12, 合同生效日期: '2025-07-01' },
    { ...base, 合同序号: 'CT-3', 合同编号: 'HT003', 合同生效日期: '2026-05-01', 合同结束日期: '2026-01-01' },
    { ...base, 合同序号: 'CT-1', 合同编号: 'HT004' },
    { ...base },
    { 合同序号: 'CT-6', 合同编号: 'HT006' },
    { ...base, 合同序号: 'CT-7', 合同编号: 'HT007', 合同结束日期: '待定', 续签产品编码: '9900000000003' }
  ]);
  const parsed = parseContractWorkbook(first);
  assert.deepEqual(parsed.rows.map((row) => [row.serial_no, row.group_code, row.total_amount ?? null, row.end_date ?? null, row.end_estimated ?? 0]), [
    ['CT-1', '32700099001', 468000, '2028-06-16', 0], ['CT-2', '32700099001', null, '2026-07-01', 1], ['CT-7', '32700099001', null, null, 0]
  ]);
  assert.equal(parsed.rejected.length, 4);
  assert.match(parsed.rejected[0], /第 4 行合同结束日期 2026-01-01 早于/);
  assert.equal(parsed.issues.length, 2);
  assert.throws(() => parseContractWorkbook(sheet([]).subarray(0, 0)), /无法读取|没有找到/);

  const line = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, product_name, product_status_name, ledger_status, manager_name, start_time, updated_at)
    VALUES (?, ?, ?, '互联网专线', ?, ?, ?, ?, ?)`);
  const add = (code, status = '正常在用', start = '2024-01-01 00:00:00', group = '32700099001') => line.run(group, group === '32700099001' ? '合同测试集团' : '另一集团', code, status, status, '合同经理', start, nowIso());
  ['9900000000001', '9900000000002', '9900000000003'].forEach((code) => add(code));
  db.exec("UPDATE leased_line SET start_time = '2026-06-20 00:00:00' WHERE group_product_code = '9900000000002'");
  add('9900000000004', '正常在用', '2024-01-01 00:00:00', '32700099002');

  const upload = async (buffer) => {
    const form = new FormData();
    form.append('file', new Blob([buffer]), '合同台账.xlsx');
    return request('/api/contracts/preview', { method: 'POST', body: form });
  };
  const list = async () => (await request('/api/contracts')).json();
  const put = (id, path, body) => request(`/api/contracts/${id}/${path}`, { method: 'PUT', body });
  const fields = (code) => ({ ...db.prepare('SELECT contract_no, contract_start_date, contract_end_date FROM leased_line WHERE group_product_code = ?').get(code) });
  try {
    assert.equal((await request('/api/contracts', {}, false)).status, 401);
    const preview = await (await upload(first)).json();
    assert.deepEqual([preview.added, preview.updated, preview.rejected.count, preview.unknownGroups.count], [3, 0, 4, 0]);
    assert.equal((await list()).rows.length, 0, 'a preview writes nothing');
    const done = await (await request('/api/contracts/commit', { method: 'POST', body: { token: preview.token } })).json();
    assert.deepEqual([done.added, done.updated, done.backupError, Boolean(done.backup)], [3, 0, '', true]);
    assert.equal((await request('/api/contracts/commit', { method: 'POST', body: { token: preview.token } })).status, 409);
    const byNumber = async () => Object.fromEntries((await list()).rows.map((row) => [row.contract_no, row]));
    let all = await byNumber();
    assert.ok(Object.values(all).every((row) => row.unmatched && row.managers[0] === '合同经理'));

    // Candidates: the group's lines, the likelier first and saying why; a search reaches other groups.
    const candidates = async (id, q = '') => (await (await request(`/api/contracts/${id}/candidates?${new URLSearchParams({ q })}`)).json()).lines;
    let options = await candidates(all.HT001.id);
    assert.deepEqual([options.length, options[0].group_product_code, options[0].reasons], [3, '9900000000002', ['开通时间接近', '产品一致']]);
    assert.equal((await candidates(all.HT007.id))[0].reasons[0], '续签产品编码一致');
    assert.deepEqual((await candidates(all.HT001.id, '9900000000004')).map((row) => row.group_name), ['另一集团']);

    // “传输专线+IDC”: 传输专线 lines come first, each line says which product it is. IDC alone wants no line.
    const mixed = await (await upload(sheet([
      { ...base, 合同序号: 'CT-20', 合同编号: 'HT020', 产品名称: '传输专线+IDC', 合同结束日期: '2025-01-01' },
      { ...base, 合同序号: 'CT-21', 合同编号: 'HT021', 产品名称: 'IDC', 合同结束日期: '2025-01-01' }
    ]))).json();
    assert.deepEqual(mixed.ignoredOnly.shown, ['HT021 合同测试集团（IDC）']);
    await request('/api/contracts/commit', { method: 'POST', body: { token: mixed.token } });
    all = await byNumber();
    assert.deepEqual([all.HT020.unmatched, all.HT020.products, all.HT020.ignored_products], [true, ['传输专线'], ['IDC']]);
    assert.deepEqual([all.HT021.unmatched, all.HT021.state, all.HT021.due], [false, 'noline', false]);
    db.exec("UPDATE leased_line SET product_name = '传输专线' WHERE group_product_code = '9900000000003'");
    const options20 = await candidates(all.HT020.id);
    assert.deepEqual(options20.map((row) => row.product), ['传输专线', null, null]);
    assert.deepEqual([options20[0].group_product_code, options20[0].reasons], ['9900000000003', ['产品一致']]);
    db.exec("UPDATE leased_line SET product_name = '互联网专线' WHERE group_product_code = '9900000000003'");

    // One contract, two lines, one of another group; the lines take its number and dates.
    assert.equal((await put(all.HT001.id, 'lines', { codes: ['nope'] })).status, 400);
    assert.equal((await put(all.HT001.id, 'lines', { codes: ['9900000000001', '9900000000004'] })).status, 200);
    assert.deepEqual(fields('9900000000001'), { contract_no: 'HT001', contract_start_date: '2026-06-16', contract_end_date: '2028-06-16' });
    assert.equal(db.prepare("SELECT change_source FROM change_log WHERE new_value = 'HT001' LIMIT 1").get().change_source, 'contract');
    // The line's contract is the one that runs longest, whichever was matched last.
    await put(all.HT002.id, 'lines', { codes: ['9900000000001'] });
    assert.equal(fields('9900000000001').contract_no, 'HT001');
    all = await byNumber();
    assert.deepEqual([all.HT001.line_count, all.HT002.state, all.HT002.replaced_by], [2, 'replaced', 'HT001']);
    assert.equal(all.HT002.effective_end, '2026-07-01', 'a contract signed anew is not extended');
    // Undone, the line falls back to its other contract, and to nothing without one.
    await put(all.HT001.id, 'lines', { codes: ['9900000000004'] });
    assert.equal(fields('9900000000001').contract_no, 'HT002');
    await put(all.HT002.id, 'lines', { codes: [] });
    assert.deepEqual(fields('9900000000001'), { contract_no: null, contract_start_date: null, contract_end_date: null });
    // What was typed in by hand is not cleared by a match that never wrote it.
    db.exec("UPDATE leased_line SET contract_no = 'HAND', contract_end_date = '2030-01-01' WHERE group_product_code = '9900000000003'");
    await put(all.HT007.id, 'lines', { codes: ['9900000000003'] });
    assert.deepEqual([fields('9900000000003').contract_no, fields('9900000000003').contract_end_date], ['HT007', '2030-01-01'], 'the contract has no end date of its own');
    assert.equal((await byNumber()).HT007.state, 'undated');

    // Imported again: matched by serial, empty cells keep what is there, changes reach the lines.
    const again = await (await upload(sheet([{ ...base, 合同序号: 'CT-1', 合同编号: 'HT001', 合同结束日期: '2029-06-16' }, { ...base, 合同序号: 'CT-2', 合同编号: 'HT002' }]))).json();
    assert.deepEqual([again.added, again.updated, again.unchanged], [0, 1, 1]);
    assert.deepEqual(again.changes.shown[0].changes.map((change) => [change.label, change.from, change.to]), [['合同结束日期', '2028-06-16', '2029-06-16']]);
    await request('/api/contracts/commit', { method: 'POST', body: { token: again.token } });
    all = await byNumber();
    assert.deepEqual([all.HT001.end_date, all.HT001.total_amount, all.HT001.line_count], ['2029-06-16', 468000, 1]);
    assert.equal(fields('9900000000004').contract_end_date, '2029-06-16');

    // States by date, on a clock of its own: 合同 HT002 runs 2025-07-01 to 2026-07-01, twelve months.
    let now = '2026-04-02';
    const states = createContractsRouter({ db, currentUser: () => ({ username: 'tester' }), updateLine: serverModule.updateLine, today: () => now });
    const app = express();
    app.use(express.json());
    app.use('/c', states);
    const own = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => own.once('listening', resolve));
    const call = (path, method = 'GET', body) => fetch(`http://127.0.0.1:${own.address().port}/c${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const real = async (number) => (await (await call('/')).json()).rows.find((row) => row.contract_no === number);
    const setLines = (codes) => call(`/${all.HT002.id}/lines`, 'PUT', { codes });
    const renew = (body) => call(`/${all.HT002.id}/renewal`, 'PUT', body);
    const at = async (day) => { now = day; const row = await real('HT002'); return [row.validity, row.state, row.effective_end, row.extended]; };
    try {
      await setLines(['9900000000001']);
      assert.deepEqual(await at('2025-06-30'), ['pending', 'active', '2026-07-01', null]);
      assert.deepEqual(await at('2026-04-01'), ['valid', 'active', '2026-07-01', null], '91 days left');
      assert.deepEqual(await at('2026-04-02'), ['valid', 'due90', '2026-07-01', null], '90 days left');
      assert.equal((await at('2026-05-02'))[1], 'due60');
      assert.equal((await at('2026-06-01'))[1], 'due30');
      assert.deepEqual(await at('2026-07-01'), ['valid', 'due30', '2026-07-01', null], 'the last day itself');
      // Past its end with the line still there: extended by its own twelve months, as often as needed,
      // and each new end is reminded of like the first.
      assert.deepEqual(await at('2026-07-02'), ['valid', 'active', '2027-07-01', 'auto']);
      assert.equal((await real('HT002')).effective_start, '2026-07-01');
      assert.equal((await at('2027-06-15'))[1], 'due30');
      assert.deepEqual(await at('2028-07-02'), ['valid', 'active', '2029-07-01', 'auto']);
      assert.equal((await real('HT002')).default_until, '2029-07-01', 'the term it is in, not one gone by');
      // The line follows without anyone touching the contract; a date typed in since stays.
      await at('2026-07-02');
      states.syncExtended();
      assert.deepEqual(fields('9900000000001'), { contract_no: 'HT002', contract_start_date: '2026-07-01', contract_end_date: '2027-07-01' });
      db.exec("UPDATE leased_line SET contract_end_date = '2031-01-01' WHERE group_product_code = '9900000000001'");
      await at('2027-07-02');
      states.syncExtended();
      assert.equal(fields('9900000000001').contract_end_date, '2031-01-01');
      // Without a line nothing says it goes on: it is over, and asks for one.
      await at('2026-07-02');
      await setLines([]);
      assert.deepEqual(await at('2026-07-02'), ['invalid', 'expired', '2026-07-01', null]);
      assert.equal((await real('HT002')).unmatched, true);
      await setLines(['9900000000001']);

      // Registered by hand. Not renewed: in force to its end, over after it.
      assert.equal((await renew({ status: 'maybe' })).status, 400);
      assert.equal((await renew({ status: 'renewed', until: '2026-07-01' })).status, 400);
      assert.equal((await renew({ status: 'ended', note: '客户搬迁' })).status, 200);
      assert.deepEqual(await at('2026-06-20'), ['valid', 'ended', '2026-07-01', null]);
      assert.deepEqual(await at('2026-07-02'), ['invalid', 'ended', '2026-07-01', null]);
      // Renewed with no date: the same term again, already before the end. With one: until that day, then by the term.
      await renew({ status: 'renewed' });
      assert.deepEqual(await at('2026-06-20'), ['valid', 'active', '2027-07-01', 'manual']);
      assert.equal((await real('HT002')).default_until, '2027-07-01');
      await renew({ status: 'renewed', until: '2026-12-31' });
      assert.deepEqual(await at('2026-12-15'), ['valid', 'due30', '2026-12-31', 'manual']);
      assert.equal(fields('9900000000001').contract_end_date, '2026-12-31');
      assert.deepEqual(await at('2027-01-01'), ['valid', 'active', '2027-12-31', 'auto']);
      await renew({ status: null });
      // The ledger's 顺延时间 stands in place of the default; its 生效中 / 已失效 are worked out here instead.
      db.prepare("UPDATE contract SET extended_date = '2026-10-01' WHERE id = ?").run(all.HT002.id);
      assert.deepEqual(await at('2026-07-02'), ['valid', 'active', '2026-10-01', 'import']);
      db.prepare('UPDATE contract SET extended_date = NULL WHERE id = ?').run(all.HT002.id);
      assert.equal(parseContractWorkbook(sheet([{ ...base, 合同序号: 'CT-9', 合同编号: 'HT009', 状态: '已失效' }])).rows[0].status_text, undefined);

      // A renewal signed under its own number: once the line is matched to it, the old one just ends.
      await call(`/${all.HT001.id}/lines`, 'PUT', { codes: ['9900000000001', '9900000000004'] });
      assert.deepEqual(await at('2026-06-20'), ['valid', 'replaced', '2026-07-01', null]);
      assert.deepEqual(await at('2026-07-02'), ['invalid', 'replaced', '2026-07-01', null]);
      assert.equal(fields('9900000000001').contract_no, 'HT001');
      await call(`/${all.HT001.id}/lines`, 'PUT', { codes: ['9900000000004'] });

      // A cancelled line ends it, whatever was registered.
      db.exec("UPDATE leased_line SET product_status_name = '正式销户' WHERE group_product_code = '9900000000001'");
      await renew({ status: 'renewed' });
      assert.deepEqual((await at('2026-06-20')).slice(0, 2), ['invalid', 'cancelled']);
      const detail = await (await call(`/${all.HT002.id}`)).json();
      assert.equal(detail.lines[0].cancelled, true);
      assert.match(detail.logs.map((item) => item.detail).join('|'), /登记不续约（客户搬迁）/);
    } finally {
      own.close();
      own.closeAllConnections();
    }

    // The home page counts the same; the ledger's list can be rolled back and set right again.
    assert.deepEqual((await (await request('/api/workbench')).json()).contracts, (await list()).summary);
    db.exec("UPDATE leased_line SET contract_no = NULL, contract_end_date = NULL WHERE group_product_code = '9900000000004'; DELETE FROM contract_line WHERE group_product_code = '9900000000001'");
    states.syncAll();
    assert.equal(fields('9900000000004').contract_no, 'HT001');
    assert.equal(fields('9900000000001').contract_no, null, 'a number left by a match that is gone');

    // Contracts roll back on their own; afterwards the lines say what the matches say.
    const { createBackupService } = await import('../server/lib/backup.js');
    const store = createBackupService({ db, dbPath: process.env.LEDGER_DB_PATH, dir: join(tempDir, 'contract-backups') });
    const kept = await store.create('manual');
    await put(all.HT001.id, 'lines', { codes: [] });
    assert.equal(fields('9900000000004').contract_no, null);
    const undone = await store.restore(kept.name, 'contracts');
    assert.deepEqual(undone.imports, []);
    states.syncAll();
    assert.deepEqual([(await byNumber()).HT001.line_count, fields('9900000000004').contract_no], [1, 'HT001']);

    assert.equal((await request(`/api/contracts/${all.HT001.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(fields('9900000000004').contract_no, null);
    assert.equal((await request(`/api/contracts/${all.HT001.id}`)).status, 404);
  } finally {
    db.exec("DELETE FROM contract; DELETE FROM contract_import; DELETE FROM change_log WHERE leased_line_id IN (SELECT id FROM leased_line WHERE group_product_code LIKE '990000000000_'); DELETE FROM leased_line WHERE group_product_code LIKE '990000000000_'");
  }
});

test('在用欠费催缴: lines in service that owe, in months of their fee, marked at what they owe, mailed like the warnings', async (t) => {
  const { arrearsLevel } = await import('../server/lib/arrears.js');
  const { agentMail } = await import('../server/lib/agent-mail.js');
  assert.deepEqual([6, 5.99, 3, 1, 0.5, null].map(arrearsLevel), ['m6', 'm3', 'm3', 'm1', 'm0', 'none']);
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, manager_name, manager_job_no, product_name, product_status_name, ledger_status, package_fee, actual_monthly_fee, total_arrears, status_time, updated_at)
    VALUES (?, ?, ?, '催缴经理', 'CJ1', ?, ?, ?, ?, ?, ?, '2025-01-01', ?)`);
  const add = (group, code, status, fee, arrears, actual = null, product = '互联网专线') => Number(insert.run(group, `集团${group}`, code, product, status, status, fee, actual, arrears, nowIso()).lastInsertRowid);
  const year = add('AR1', 'ARL1', '正常在用', 590, 7080);
  const three = add('AR1', 'ARL2', '正常在用', 100, 600, 200); // the actual fee comes first
  const stopping = add('AR2', 'ARL3', '停机执行中', 0, 50);
  add('AR2', 'ARL4', '停机', 100, 500); // the warning page's
  add('AR2', 'ARL5', '正常在用', 100, 0);
  add('AR2', 'ARL6', '正常在用', 100, 100, null, '非KPI产品');
  const list = async (kpiMode = '1') => (await (await request(`/api/arrears?kpiMode=${kpiMode}`)).json()).rows.filter((row) => row.group_code?.startsWith('AR'));
  const byCode = async () => Object.fromEntries((await list()).map((row) => [row.group_product_code, row]));
  const mark = (ids, value) => request('/api/arrears', { method: 'PATCH', body: { ids, mark: value } });
  const sent = [];
  t.mock.method(agentMail, 'send', async (message) => { sent.push(message); return { queued: true }; });
  t.mock.method(agentMail, 'defaultCc', () => ['cc@example.com']);
  try {
    assert.equal((await request('/api/arrears', {}, false)).status, 401);
    assert.deepEqual((await list()).map((row) => [row.group_product_code, row.months, row.level, row.mark]), [
      ['ARL1', 12, 'm6', 'unmarked'], ['ARL2', 3, 'm3', 'unmarked'], ['ARL3', null, 'none', 'unmarked']
    ]);
    assert.equal((await list('0')).length, 4, 'every product without the KPI switch');

    // All or none; only lines that owe now.
    assert.equal((await mark([], 'remind')).status, 400);
    assert.equal((await mark([year], 'paid')).status, 400);
    assert.equal((await mark([year, 99999999], 'remind')).status, 409);
    assert.equal((await byCode()).ARL1.mark, 'unmarked');
    assert.equal((await mark([year, three], 'remind')).status, 200);
    assert.equal((await mark([stopping], 'ignore')).status, 200);
    assert.deepEqual(Object.values(await byCode()).map((row) => row.mark), ['remind', 'remind', 'ignore']);

    // Owing more, a line is to be chased again; after paying in part, any increase counts from there.
    const router = (await import('../server/lib/arrears.js')).createArrearsRouter({ db, leasedLineSource: serverModule.leasedLineSource, currentUser: () => null });
    const owe = (code, amount) => { db.prepare('UPDATE leased_line SET total_arrears = ? WHERE group_product_code = ?').run(amount, code); router.afterImport(); };
    owe('ARL1', 7670);
    assert.deepEqual([(await byCode()).ARL1.mark, (await byCode()).ARL1.raised, (await byCode()).ARL1.last_mark], ['unmarked', 590, 'remind']);
    owe('ARL2', 200);
    assert.equal((await byCode()).ARL2.mark, 'remind');
    owe('ARL2', 400);
    assert.equal((await byCode()).ARL2.mark, 'unmarked');
    // Paid up, then owing again: nothing is left of the old mark.
    owe('ARL3', 0);
    owe('ARL3', 10);
    assert.deepEqual([(await byCode()).ARL3.mark, (await byCode()).ARL3.last_mark], ['unmarked', null]);

    // The home page and the monthly report count the same lines.
    const home = (await (await request('/api/workbench?kpiMode=1')).json()).arrears;
    assert.equal(home.lines, (await (await request('/api/arrears?kpiMode=1')).json()).rows.length);

    // One line's mail, previewed and sent through the same checks as a warning.
    const preview = (id) => request(`/api/warnings/${id}/reminder/preview`, { method: 'POST', body: { kind: 'arrears', kpiMode: '1' } });
    assert.match((await (await preview(year)).json()).error, /请先在客户经理邮箱设置中填写/);
    await request('/api/warnings/mail/contacts', { method: 'PUT', body: { key: 'job:CJ1', email: 'chase@example.com' } });
    const one = await (await preview(year)).json();
    assert.match(one.subject, /^在用专线欠费催缴｜集团AR1｜/);
    assert.match(one.body, /总欠费：7,670\.00 元\n月资费：590\.00 元，欠费约合 13 个月/);
    assert.equal(sent.length, 0, 'a preview sends nothing');
    // The debt changed since the preview: it has to be looked at again.
    owe('ARL1', 8260);
    assert.equal((await request(`/api/warnings/${year}/reminder`, { method: 'POST', body: { previewId: one.id } })).status, 409);
    const fresh = await (await preview(year)).json();
    assert.equal((await request(`/api/warnings/${year}/reminder`, { method: 'POST', body: { previewId: fresh.id } })).status, 200);
    assert.deepEqual([sent.length, sent[0].recipient, (await byCode()).ARL1.mark], [1, 'chase@example.com', 'remind']);
    assert.equal(db.prepare('SELECT 1 FROM line_warning_mark WHERE line_id = ?').get(year), undefined, 'the warning page has its own marks');

    // One summary per manager, without what is ignored; the stopped lines are in the other one.
    await mark([three], 'ignore');
    const digest = await (await request('/api/warnings/digest/preview', { method: 'POST', body: { kind: 'arrears', kpiMode: '1' } })).json();
    const mine = digest.managers.find((item) => item.manager === '催缴经理');
    assert.deepEqual([mine.lineCount, mine.totalArrears, mine.levels.m6, mine.levels.none], [2, 8270, 1, 1]);
    assert.match(mine.body, /其中 1 条正在执行停机，请优先处理/);
    assert.ok(!mine.body.includes('ARL2') && !mine.body.includes('ARL4'));
    assert.equal((await request(`/api/warnings/digest/${mine.id}/send`, { method: 'POST', body: {} })).status, 200);
    assert.deepEqual([sent.length, (await byCode()).ARL3.mark, (await byCode()).ARL2.mark], [2, 'remind', 'ignore']);
    assert.equal((await (await request('/api/warnings/digest/history')).json())[0].kind, 'arrears');
    const stopped = await (await request('/api/warnings/digest/preview', { method: 'POST', body: { asOf: '2026-10-23', kpiMode: '1' } })).json();
    assert.ok(stopped.managers.find((item) => item.manager === '催缴经理').body.includes('ARL4'));
  } finally {
    db.exec("DELETE FROM warning_mail_digest WHERE manager_name = '催缴经理'; DELETE FROM warning_mail_delivery WHERE line_id IN (SELECT id FROM leased_line WHERE group_product_code LIKE 'ARL_'); DELETE FROM warning_mail_contact WHERE manager_key = 'job:CJ1'; DELETE FROM leased_line WHERE group_product_code LIKE 'ARL_'");
  }
});

test('零出账核查: lines in service with a fee that billed nothing for half a year, checked by hand', async () => {
  const { createZeroBillingRouter, halfYearBefore } = await import('../server/lib/zero-billing.js');
  assert.deepEqual(['2026-12-24', '2026-03-15', '2026-08-31'].map(halfYearBefore), ['2026-06-24', '2025-09-15', '2026-02-28']);
  const insert = db.prepare(`INSERT INTO leased_line (group_code, group_name, group_product_code, manager_name, product_name, product_status_name, ledger_status, package_fee, is_zero_billing_recent_6m, start_time, updated_at)
    VALUES ('ZB1', '零账集团', ?, '零账经理', '互联网专线', ?, ?, ?, ?, ?, ?)`);
  const add = (code, fee, zero = '是', start = '2020-01-01 00:00:00', status = '正常在用') => insert.run(code, status, status, fee, zero, start, nowIso());
  add('ZBL1', 300);
  add('ZBL2', 0);
  add('ZBL3', 200, '是', '2030-01-01 00:00:00');
  add('ZBL4', 100, '否');
  add('ZBL5', 100, '是', '2020-01-01 00:00:00', '停机');
  const list = async () => (await (await request('/api/zero-billing')).json()).rows.filter((row) => row.group_code === 'ZB1');
  const check = (id, body) => request(`/api/zero-billing/${id}`, { method: 'PATCH', body });
  try {
    assert.equal((await request('/api/zero-billing', {}, false)).status, 401);
    const rows = await list();
    assert.deepEqual(rows.map((row) => [row.group_product_code, row.suspect, row.result]), [['ZBL1', true, 'unchecked'], ['ZBL3', false, 'unchecked'], ['ZBL2', false, 'unchecked']]);
    const before = (await (await request('/api/workbench')).json()).zeroBilling;
    assert.ok(before.unchecked >= 1);
    const id = rows[0].id;
    assert.equal((await check(id, { result: 'maybe' })).status, 400);
    assert.equal((await check(id, { result: 'normal', note: 'x'.repeat(201) })).status, 400);
    assert.equal((await check(99999999, { result: 'normal' })).status, 404);
    const saved = await (await check(id, { result: 'missing', note: '已报账务' })).json();
    assert.deepEqual([saved.result, saved.note, Boolean(saved.checked_by)], ['missing', '已报账务', true]);
    let home = (await (await request('/api/workbench')).json()).zeroBilling;
    assert.deepEqual([home.unchecked, home.open], [before.unchecked - 1, before.open], 'found unbilled, it is still open');
    await check(id, { result: 'normal', note: '合并出账' });
    home = (await (await request('/api/workbench')).json()).zeroBilling;
    assert.deepEqual([home.open, home.monthlyFee], [before.open - 1, before.monthlyFee - 300]);
    await check(id, { result: 'unchecked' });
    assert.deepEqual([(await list())[0].result, (await list())[0].note], ['unchecked', null]);
    // With a revenue report, each line says whether its group was billed for lines at all.
    const router = createZeroBillingRouter({ db, leasedLineSource: serverModule.leasedLineSource, currentUser: () => null, asOf: () => '2026-12-24', groupRevenue: () => ({ month: '2026-11', byGroup: new Map([['ZB1', 1234.5]]) }) });
    const app = express();
    app.use('/z', router);
    const own = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => own.once('listening', resolve));
    const body = await (await fetch(`http://127.0.0.1:${own.address().port}/z`)).json();
    own.close();
    own.closeAllConnections();
    assert.deepEqual([body.revenueMonth, body.rows.find((row) => row.group_product_code === 'ZBL1').group_line_revenue], ['2026-11', 1234.5]);
  } finally {
    db.exec("DELETE FROM leased_line WHERE group_code = 'ZB1'");
  }
});

test('异地备份: sealed, sent under a temporary name, checked, thinned out, brought back and opened; nightly with retries', async () => {
  const { OffsiteError, checkConnection, createOffsiteService, explain, fingerprintOf, parseListing } = await import('../server/lib/offsite.js');
  const { decryptFile, encryptFile, generateRecoveryKey, readRecoveryKey } = await import('../server/lib/offsite-crypto.js');
  const { createBackupService } = await import('../server/lib/backup.js');
  const { copyFileSync, existsSync, renameSync, statSync } = await import('node:fs');

  // Sealing: the key is needed, and any change to the file is noticed.
  const key = generateRecoveryKey();
  assert.match(key, /^([2-9A-HJ-NP-Z]{4}-){7}[2-9A-HJ-NP-Z]{4}$/);
  assert.equal(readRecoveryKey(` ${key.toLowerCase().replaceAll('-', ' ')} `), key.replaceAll('-', ''));
  assert.equal(readRecoveryKey('ABCD'), null);
  const file = (name) => join(tempDir, `seal-${name}`);
  for (const [name, content] of [['big', crypto.randomBytes(300000)], ['empty', Buffer.alloc(0)]]) {
    writeFileSync(file(name), content);
    await encryptFile(file(name), file(`${name}.enc`), key);
    await decryptFile(file(`${name}.enc`), file(`${name}.out`), key);
    assert.deepEqual(readFileSync(file(`${name}.out`)), content);
  }
  assert.equal(readFileSync(file('big.enc')).includes(readFileSync(file('big')).subarray(0, 32)), false);
  await assert.rejects(decryptFile(file('big.enc'), file('wrong'), generateRecoveryKey()), /恢复密钥不对/);
  const bent = readFileSync(file('big.enc'));
  bent[1000] ^= 1;
  writeFileSync(file('bent.enc'), bent);
  await assert.rejects(decryptFile(file('bent.enc'), file('bent'), key), /文件已损坏/);
  assert.equal(existsSync(file('bent')), false, 'nothing half-opened is left');
  await assert.rejects(decryptFile(file('big'), file('bent'), key), /不是本系统的异地备份/);

  // Nothing typed can become an option or a command.
  const good = { host: '10.0.0.8', port: 22, user: 'ledger-backup', dir: 'backups/ledger/', keep: 30 };
  assert.deepEqual(checkConnection(good), { ...good, dir: 'backups/ledger' });
  for (const bad of [{ host: '-oProxyCommand=x' }, { host: 'a b' }, { host: 'localhost' }, { host: '127.0.0.1' }, { port: 0 }, { user: '-l' }, { user: 'a;b' }, { dir: '../x' }, { dir: 'a\nrm x' }, { dir: 'a b' }, { keep: 1 }]) {
    assert.throws(() => checkConnection({ ...good, ...bad }), OffsiteError, JSON.stringify(bad));
  }
  assert.deepEqual(parseListing('sftp> ls -l\ndrwx------    2 1001 1001  4096 Dec 24 02:00 old\n-rw-------    ? 1001     1001        26 Dec 24 02:00 a.enc\n-rw-r--r-- 1 u g 7 Dec 24 2025 b.enc\n'), [{ name: 'a.enc', size: 26 }, { name: 'b.enc', size: 7 }]);
  assert.match(explain('u@h: Permission denied (publickey).'), /拒绝了登录/);
  assert.match(explain('Host key verification failed.\nConnection closed'), /指纹/);
  assert.match(explain('ssh: connect to host h port 22: Connection refused'), /拒绝连接/);
  assert.match(explain('ssh: connect to host h port 22: Connection timed out\nConnection closed'), /连不上/);
  for (const lost of ['Connection to 10.0.0.8 port 22 timed out\nConnection closed', 'Timeout, server h not responding.', 'client_loop: send disconnect: Broken pipe', 'Connection to 10.0.0.8 closed by remote host.']) assert.match(explain(lost), /连接中断/);
  assert.deepEqual([/对方服务器写入失败/, /连接中断/].map((words, i) => words.test(explain('remote file "x": Failure', i === 1))), [true, true]);
  assert.match(explain('Couldn\'t write to "verify.part": No space left on device', true), /这台服务器的磁盘已满/);

  // The other server, played by a folder that takes the same SFTP commands.
  const remote = join(tempDir, 'offsite-remote');
  mkdirSync(remote);
  const fault = { next: null, cut: false };
  const scripts = [];
  const transport = {
    scan: async () => ({ type: 'ssh-ed25519', key: Buffer.alloc(51, 7).toString('base64') }),
    keygen: async (path) => { writeFileSync(path, 'private'); writeFileSync(`${path}.pub`, 'ssh-ed25519 AAAA leased-line-backup\n'); },
    sftp: async (_settings, { cwd }, commands, { signal } = {}) => {
      scripts.push(commands);
      if (fault.next) { const message = fault.next; fault.next = null; throw new OffsiteError(message); }
      let at = remote;
      let out = '';
      for (const line of commands) {
        const quiet = line.startsWith('-');
        const [verb, a, b] = line.replace(/^-/, '').split(' ');
        try {
          if (verb === 'mkdir') mkdirSync(join(remote, a));
          else if (verb === 'cd') at = join(remote, a);
          else if (verb === 'put') { copyFileSync(join(cwd, a), join(at, b)); if (fault.cut) writeFileSync(join(at, b), 'short'); }
          else if (verb === 'reget') {
            // A slow line: so much arrives, from where the last one stopped, and then it breaks.
            const whole = readFileSync(join(at, a));
            const have = existsSync(join(cwd, b)) ? statSync(join(cwd, b)).size : 0;
            const size = fault.line ? Math.min(whole.length, have + fault.line.shift()) : whole.length;
            writeFileSync(join(cwd, b), whole.subarray(0, size));
            if (fault.hold) await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new OffsiteError('已取消'), { cancelled: true }))); fault.hold(); });
            if (size < whole.length) throw Object.assign(new OffsiteError('中断'), { interrupted: true });
          }
          else if (verb === 'rename') renameSync(join(at, a), join(at, b));
          else if (verb === 'rm') { if (a.includes('*')) readdirSync(at).filter((name) => name.endsWith('.part')).forEach((name) => rmSync(join(at, name))); else rmSync(join(at, a)); }
          else if (verb === 'ls') out += readdirSync(at).map((name) => `-rw-------    1 1001 1001 ${statSync(join(at, name)).size} Dec 24 02:00 ${name}\n`).join('');
          else throw new Error(`unknown ${verb}`);
        } catch (error) { if (!quiet) throw error instanceof OffsiteError ? error : new OffsiteError(error.message); }
      }
      return out;
    }
  };
  let clock = new Date('2026-12-24T10:00:00Z'); // 18:00 in Beijing
  const now = () => clock;
  const backups = createBackupService({ db, dbPath: process.env.LEDGER_DB_PATH, dir: join(tempDir, 'offsite-local'), now });
  const dir = join(tempDir, 'offsite-settings');
  const offsite = createOffsiteService({ backups, dir, transport, now, log: { error: () => {} }, limits: { stallMs: 1000, totalMs: 60000, pauseMs: 1, tries: 3 } });
  const kept = () => readdirSync(join(remote, 'backups/ledger')).sort();

  assert.deepEqual([offsite.status().configured, offsite.due(), offsite.alert()], [false, false, null]);
  await assert.rejects(offsite.save({ ...good, keep: 3 }), /指纹/);
  const hostKey = await offsite.scan('10.0.0.8', 22);
  assert.match(fingerprintOf(hostKey.key), /^SHA256:[A-Za-z0-9+/]{43}$/);
  const saved = await offsite.save({ ...good, keep: 3, hostKey });
  assert.equal(saved.created, true);
  assert.equal(JSON.stringify(offsite.status()).includes(saved.recoveryKey), false, 'the page is not told the recovery key unasked');
  assert.match(offsite.status().publicKey, /^ssh-ed25519 /);
  assert.equal(offsite.due(), false, 'off until turned on');

  // Turning it on tries the connection first.
  fault.next = '对方服务器拒绝了登录';
  await assert.rejects(offsite.setEnabled(true), /拒绝了登录/);
  assert.equal(offsite.status().settings.enabled, false);
  await offsite.setEnabled(true);
  assert.deepEqual(kept(), [], 'the test leaves nothing behind');
  assert.equal(offsite.due(), true);

  // One night: sealed, whole, brought back and opened.
  await offsite.start('upload', offsite.nightly);
  const lines = db.prepare('SELECT COUNT(*) AS n FROM leased_line').get().n;
  let { state } = offsite.status();
  assert.deepEqual([kept().length, kept()[0], state.verifiedName, state.verifiedLines, state.error], [1, state.name, state.name, lines, null]);
  assert.equal(readFileSync(join(remote, 'backups/ledger', state.name)).subarray(0, 8).toString(), 'LLOFFS01');
  assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'id_ed25519', 'id_ed25519.pub', 'known_hosts', 'state.json'], 'no copies left on this side');
  const put = scripts.find((commands) => commands.some((line) => line.startsWith('put ledger-')));
  assert.ok(put.findIndex((line) => line.startsWith('put')) < put.findIndex((line) => line.startsWith('rename')));

  // Once a day, from two in the morning; three are kept, the oldest go, other files are left alone.
  writeFileSync(join(remote, 'backups/ledger', 'someone-else.txt'), 'x');
  assert.equal(offsite.due(), false);
  clock = new Date('2026-12-24T17:30:00Z'); // 01:30 the next day
  assert.equal(offsite.due(), false);
  for (const day of ['24T18:30', '25T18:30', '26T18:30']) {
    clock = new Date(`2026-12-${day}:00Z`);
    assert.equal(offsite.due(), true, day);
    await offsite.start('upload', offsite.nightly);
  }
  assert.equal(kept().filter((name) => name.endsWith('.enc')).length, 3);
  assert.ok(kept().includes('someone-else.txt') && !kept().includes(state.name));

  // A transfer cut short does not count, and is tried again two hours later.
  clock = new Date('2026-12-27T18:30:00Z');
  fault.cut = true;
  await assert.rejects(offsite.start('upload', offsite.upload), /大小不对/);
  fault.cut = false;
  assert.equal(offsite.due(), false);
  clock = new Date('2026-12-27T20:31:00Z');
  assert.equal(offsite.due(), true);
  assert.equal(offsite.alert(), null, 'one failed night is not worth a notice yet');
  clock = new Date('2026-12-28T20:31:00Z');
  assert.match(offsite.alert(), /异地备份已超过 2 天没有成功：传到对方服务器的文件大小不对/);
  await offsite.start('upload', offsite.upload);
  assert.equal(offsite.alert(), null);

  // A copy that will not open is said so. Two jobs never run at once.
  const newest = offsite.status().state.name;
  writeFileSync(join(remote, 'backups/ledger', newest), 'LLOFFS01 damaged beyond use, but long enough to have a tag at its end');
  await assert.rejects(offsite.start('verify', offsite.verify), /文件已损坏/);
  assert.match(offsite.alert(), /取回检查没有通过/);
  assert.deepEqual([offsite.checkDue(), readdirSync(dir).includes('verify.part')], [false, false], 'not again the same night, and nothing kept of a damaged one');
  clock = new Date('2026-12-31T20:31:00Z');
  assert.equal(offsite.checkDue(), true, 'three days later');

  // A slow line that keeps breaking: every piece goes on from the last, however many it takes.
  await offsite.start('upload', offsite.upload);
  const { size } = offsite.status().state;
  const piece = Math.ceil(size / 6);
  fault.line = [piece, 0, 0, piece, piece, 0, piece, piece, size];
  await offsite.start('verify', offsite.verify);
  assert.deepEqual([fault.line.length, offsite.status().state.verifiedName, offsite.status().state.verifyError, offsite.alert()], [0, offsite.status().state.name, null, null]);

  // One that gives nothing more is said so, with what has arrived; the next check goes on from it.
  fault.line = [piece * 2, 0, 0, 0];
  await assert.rejects(offsite.start('verify', offsite.verify), /取回时中断，重试后仍没有新数据：已取回 \d+\.\d \/ \d+\.\d MB，下次接着取/);
  assert.equal(statSync(join(dir, 'verify.part')).size, piece * 2);
  assert.equal(offsite.checkDue(), false);
  clock = new Date('2027-01-01T18:30:00Z');
  assert.equal(offsite.checkDue(), true, 'the next night, since part of it is here');
  writeFileSync(join(dir, 'ledger-20261220T020000Z-daily-abcdef.db.gz.enc'), 'left by an older version');
  fault.line = [size];
  const begun = offsite.status().state.fetching.name;
  await offsite.start('upload', offsite.nightly);
  assert.deepEqual([fault.line.length, offsite.status().state.verifiedName, offsite.status().state.name === begun], [0, begun, false]);
  assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'id_ed25519', 'id_ed25519.pub', 'known_hosts', 'state.json'], 'older leftovers are cleared too');
  fault.line = [0, 0, 0];
  await assert.rejects(offsite.start('verify', offsite.verify), /一直取不到数据/);

  // A check can be stopped, which is no failure; a backup does not wait for it, and it goes on after.
  const before = offsite.status().state.verifyFailedAt;
  fault.line = [piece];
  let held = new Promise((resolve) => { fault.hold = resolve; });
  let check = offsite.start('verify', offsite.verify);
  await held;
  assert.deepEqual([offsite.status().running, offsite.status().progress], ['verify', { received: piece, size: offsite.status().state.size }]);
  offsite.cancelCheck();
  await assert.rejects(check, /已取消/);
  assert.deepEqual([offsite.status().running, offsite.status().state.verifyFailedAt, statSync(join(dir, 'verify.part')).size], [null, before, piece]);
  assert.throws(() => offsite.cancelCheck(), /没有正在进行/);
  fault.line = [0, size];
  held = new Promise((resolve) => { fault.hold = resolve; });
  check = offsite.start('verify', offsite.verify);
  await held;
  fault.hold = null;
  const older = offsite.status().state.name;
  const backup = offsite.start('upload', offsite.backupNow);
  await assert.rejects(check, /已取消/);
  await backup;
  assert.notEqual(offsite.status().state.name, older);
  assert.deepEqual([offsite.status().state.verifiedName, offsite.status().state.verifyError, offsite.status().running], [older, null, null]);
  fault.line = null;

  const slow = offsite.start('upload', () => new Promise((resolve) => { setTimeout(resolve, 20); }));
  assert.throws(() => offsite.start('verify', offsite.verify), /正在进行/);
  await slow;

  // Another server has to be compared and tried anew; the recovery key stays, for the older copies.
  await assert.rejects(offsite.save({ ...good, host: '10.0.0.9', keep: 3 }), /指纹/);
  const moved = await offsite.save({ ...good, host: '10.0.0.9', keep: 3, hostKey });
  assert.deepEqual([moved.created, moved.recoveryKey, offsite.status().settings.enabled, offsite.status().state.name], [false, saved.recoveryKey, false, undefined]);

  // Over HTTP: signed in, and with the code where it matters.
  assert.equal((await request('/api/settings/offsite', {}, false)).status, 401);
  const shown = await (await request('/api/settings/offsite')).json();
  assert.equal(shown.configured, false);
  assert.deepEqual(await (await request('/api/settings/offsite/alert')).json(), { text: null });
  assert.equal((await request('/api/settings/offsite', { method: 'PUT', body: { ...good, host: '-x' } })).status, 400);
  assert.equal((await request('/api/settings/offsite', { method: 'PUT', body: { ...good, hostKey, code: '000000' } })).status, 403);
  assert.equal((await request('/api/settings/offsite/enabled', { method: 'POST', body: { enabled: true, code: '000000' } })).status, 403);
  assert.equal((await request('/api/settings/offsite/recovery-key', { method: 'POST', body: { code: '000000' } })).status, 403);
  assert.equal((await request('/api/settings/offsite/run', { method: 'POST', body: {} })).status, 400);
  assert.equal((await request('/api/settings/offsite/verify/cancel', { method: 'POST', body: {} })).status, 400, 'nothing to stop');
});

test('an import runs beside the service: how far it is can be asked, changes wait for it, failures are told', async () => {
  const { createImportJobs } = await import('../server/lib/import-job.js');
  const { EventEmitter } = await import('node:events');
  const workers = [];
  const jobs = createImportJobs({ start: (data) => { const worker = new EventEmitter(); workers.push({ worker, data }); return worker; } });
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
  let changed = 0;
  const change = (method, url = '/api/kpi/forecasts') => jobs.gate({ method, originalUrl: url }, null, () => { changed += 1; });

  change('POST');
  assert.equal(changed, 1, 'nothing under way: straight through');
  const first = jobs.run({ id: 'import-one', filePath: 'a', fileName: 'a.xlsx', before: async () => { assert.deepEqual(jobs.progress('import-one'), { stage: 'backup' }); } });
  const second = jobs.run({ id: 'import-two', filePath: 'b', fileName: 'b.xlsx' });
  await settle();
  assert.deepEqual([workers.length, workers[0].data, jobs.progress('import-one')], [1, { filePath: 'a', fileName: 'a.xlsx' }, { stage: 'reading' }]);
  workers[0].worker.emit('message', { progress: { stage: 'writing', done: 500, total: 2000 } });
  assert.deepEqual([jobs.progress('import-one'), jobs.progress('unknown-id')], [{ stage: 'writing', done: 500, total: 2000 }, null]);
  change('GET');
  assert.equal(changed, 2, 'reading goes on');
  change('PATCH');
  change('POST', '/api/import');
  assert.equal(changed, 3, 'a change waits; another import has its own turn');
  workers[0].worker.emit('message', { result: { successRows: 3 } });
  assert.deepEqual(await first, { successRows: 3 });
  await settle();
  assert.deepEqual([workers.length, changed], [2, 3], 'one at a time');
  workers[1].worker.emit('message', { error: 'Excel 缺少必要字段：集团编码' });
  await assert.rejects(second, /缺少必要字段/);
  await settle();
  assert.equal(changed, 4, 'the change that waited is made');
  const third = jobs.run({ id: 'bad id!', filePath: 'c', fileName: 'c.xlsx' });
  await settle();
  workers[2].worker.emit('exit', 1);
  await assert.rejects(third, /意外中断/);

  // For real, over HTTP, on a thread of its own.
  const { excelHeaders } = await import('../server/lib/field-map.js');
  const book = XLSX.utils.book_new();
  const row = { ...Object.fromEntries(excelHeaders.map((name) => [name, ''])), 集团产品编码: 'WORKER-1', 集团名称: '后台导入' };
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([row]), 'S');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '后台.xlsx');
  const answer = await request('/api/import', { method: 'POST', body: form, headers: { 'X-Progress-Id': 'progress-test-1' } });
  assert.equal(answer.status, 200);
  assert.deepEqual([(await answer.json()).successRows, db.prepare("SELECT group_name FROM leased_line WHERE group_product_code = 'WORKER-1'").get().group_name], [1, '后台导入']);
  assert.deepEqual(await (await request('/api/import/progress/progress-test-1')).json(), { stage: 'finishing' });
  assert.equal(await (await request('/api/import/progress/nobody-knows')).json(), null);
  assert.equal((await request('/api/import/progress/progress-test-1', {}, false)).status, 401);
});

test('logout invalidates the session cookie', async () => {
  const response = await request('/api/auth/logout', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  const denied = await request('/api/health');
  assert.equal(denied.status, 401);
});
