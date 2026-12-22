import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import XLSX from './xlsx.js';
import { cancelledStatuses, kpiProductNames } from './ledger-rules.js';

const maxUploadMb = 32;
const previewMinutes = 15;
const headerSearchRows = 10;
const maxShown = 50;
const maxText = 1000;
const searchLimit = 100;
const nearDays = 60;

// The contract ledger's own columns, in its order: field, column name, how it is read.
export const contractColumns = [
  ['district', '区县', 'text'],
  ['ledger_month', '月份', 'text'],
  ['serial_no', '合同序号', 'code'],
  ['group_name', '集团名称', 'text'],
  ['group_code', '集团编号', 'code'],
  ['product_name', '产品名称', 'text'],
  ['contract_name', '合同名称', 'text'],
  ['contract_type', '合同类型', 'text'],
  ['contract_no', '合同编号', 'code'],
  ['months', '合同有效期/月', 'number'],
  ['total_amount', '合同总金额', 'number'],
  ['pay_cycle', '缴费周期', 'text'],
  ['signed_date', '签署日期', 'date'],
  ['start_date', '合同生效日期', 'date'],
  ['end_date', '合同结束日期', 'date'],
  ['creator', '创建人', 'text'],
  ['renewal_codes', '续签产品编码', 'text'],
  ['status_text', '状态', 'text'],
  ['change_type', '合同变更类型', 'text'],
  ['agreement_change_type', '协议变更类型', 'text'],
  ['change_no', '变更单号', 'code'],
  ['remark', '备注', 'text'],
  ['paper_archived', '纸质合同归档', 'text'],
  ['paper_archived_date', '纸质合同归档时间', 'date'],
  ['approved_date', '审批时间', 'date'],
  ['extended_date', '顺延时间', 'date'],
  ['approver', '审批人', 'text'],
  ['description', '说明', 'text'],
  ['agreement_change_date', '协议变更时间', 'date'],
  ['approval_opinion', '审批意见', 'text'],
  ['grid', '网格', 'text']
];
// Other names the same columns go by; spaces and full-width marks are ignored when comparing.
const aliases = { group_code: ['集团编码'], end_date: ['合同到期日期', '合同到期时间'], start_date: ['合同开始日期'], months: ['合同有效期', '合同有效期(月)'] };
const labels = Object.fromEntries(contractColumns.map(([field, label]) => [field, label]));
const headerKey = (value) => String(value ?? '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')').replace(/／/g, '/');

// How far a contract is from its end, and what stands in the way of a reminder; the three `due`
// ones are to act on. Whether it is in force is worked out apart, see `validity`.
export const contractStates = {
  due30: '30 天内到期',
  due60: '31–60 天到期',
  due90: '61–90 天到期',
  active: '90 天以后到期',
  expired: '已到期，待匹配',
  renewed: '已续约，无到期日',
  replaced: '已签新合同',
  ended: '不续约',
  cancelled: '专线已销户',
  undated: '未填结束日期',
  noline: '非十类专线，无需匹配'
};
// 状态: worked out from the dates, extensions included.
export const contractValidities = { valid: '生效中', invalid: '已失效', pending: '未生效' };
const dueStates = ['due30', 'due60', 'due90'];

const validDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const dayNumber = (value) => Date.parse(`${value}T00:00:00Z`) / 86400000;
const beijingDay = (date = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

/** A date as Excel keeps it (a day number) or as typed: 2026-6-16, 2026/6/16, 2026年6月16日, 20260616. */
export function readDate(value, date1904 = false) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && value < 10000000) {
    const parts = XLSX.SSF.parse_date_code(value, { date1904 });
    const text = parts ? `${parts.y}-${String(parts.m).padStart(2, '0')}-${String(parts.d).padStart(2, '0')}` : '';
    return validDate(text) && value > 0 ? text : undefined;
  }
  const match = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:[\sT].*)?$/.exec(String(value).trim()) || /^(\d{4})(\d{2})(\d{2})$/.exec(String(value).trim());
  const text = match ? `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}` : '';
  return validDate(text) ? text : undefined;
}

function readNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  const text = String(value).trim().replace(/^[¥￥]\s*/, '').replace(/\s*(?:元|个?月)$/, '').replace(/[,，\s]/g, '');
  if (!text) return null;
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
}

// The same day `months` later; the 31st becomes the month's last day where there is none.
export function addMonths(date, months) {
  const [year, month, day] = date.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString().slice(0, 10);
}

const productKey = (value) => String(value ?? '').replace(/\s+/g, '').toUpperCase();
const tenProducts = kpiProductNames.map(productKey);
// Contracts name products loosely (“OTN专线”, “数据专线”), so a name is also known by its kind.
// Security and voice add-ons that carry a line's name are not lines of their own.
const productKinds = ['OTN', 'SPN', 'MPLS', '跨国', '国际', '跨省', '传输', '互联网', '数据专线'];
const notALine = /IDC|数据中心|卫士|语音|PBX/;
const kindOf = (key) => productKinds.find((kind) => key.includes(kind)) || null;

/** Whether a name is one of the ten products the KPI counts, however the contract words it. */
export function isTenProduct(name) {
  const key = productKey(name);
  if (notALine.test(key) || key.length < 2) return false;
  if (key === '专线' || tenProducts.some((product) => product.includes(key) || key.includes(product))) return true;
  return /专线|专网|电路/.test(key) && kindOf(key) !== null;
}

/**
 * The products one 产品名称 cell names, as in “传输专线+IDC”: those of the ten, which lines are
 * matched for, and the rest, which are left out. Counts and remarks in brackets (“传输专线（2条）”,
 * “传输专线*2”) are not part of a name.
 */
export function contractProducts(value) {
  const names = [...new Set(String(value ?? '').replace(/[（(【[][^）)】\]]*[）)】\]]/g, '').split(/[+＋、，,;；/／&＆|\n]|和|及/)
    .map((name) => name.trim().replace(/\s*(?:[*×xX]\s*\d+|\d+\s*[条个项])$/, '').trim()).filter(Boolean))];
  return { lines: names.filter(isTenProduct), ignored: names.filter((name) => !isTenProduct(name)) };
}

/** Which of the contract's products a line is: the same name, one name within the other, or the same kind. */
export function productOf(names, lineProduct) {
  const line = productKey(lineProduct);
  const same = names.find((name) => productKey(name) === line);
  if (line && same) return { name: same, exact: true };
  if (!isTenProduct(lineProduct)) return null;
  const kind = kindOf(line);
  const near = names.filter((name) => {
    const key = productKey(name);
    if (key === '专线') return true;
    return line.includes(key) || key.includes(line) || kindOf(key) === kind || (kindOf(key) === '数据专线' && kind !== '互联网' && line !== '跨省互联网专线');
  }).sort((a, b) => Number(kindOf(productKey(b)) === kind) - Number(kindOf(productKey(a)) === kind) || b.length - a.length)[0];
  return near ? { name: near, exact: false } : null;
}

const shiftDays = (date, days) => new Date((dayNumber(date) + days) * 86400000).toISOString().slice(0, 10);

/**
 * How long a contract runs, to extend it by the same again: whole months where its dates (or its
 * 有效期) say so, days otherwise. A contract may end on its anniversary (1/1 to 1/1) or the day
 * before (1/1 to 12/31); each later term ends the same way.
 */
export function contractTerm(row) {
  const { start_date: start, end_date: end } = row;
  if (start && end && end > start) {
    const count = (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(end.slice(5, 7)) - Number(start.slice(5, 7));
    for (const months of [count, count + 1]) {
      if (months <= 0) continue;
      if (addMonths(start, months) === end) return { months, dayBefore: false };
      if (shiftDays(addMonths(start, months), -1) === end) return { months, dayBefore: true };
    }
  }
  if (Number.isInteger(row.months) && row.months > 0) return { months: row.months };
  return start && end && end > start ? { days: dayNumber(end) - dayNumber(start) } : null;
}

/** The contract's dates after `times` extensions, counted from `base` (its own end, or one agreed since). */
export function extendedTerm(row, base, times) {
  const term = contractTerm(row);
  if (!term) return null;
  const endAfter = (count) => {
    if (count === 0) return base;
    if (term.days) return shiftDays(base, term.days * count);
    // Counted from the start, so a month's last day does not drift.
    if (term.dayBefore !== undefined && base === row.end_date) {
      const end = addMonths(row.start_date, term.months * (count + 1));
      return term.dayBefore ? shiftDays(end, -1) : end;
    }
    return addMonths(base, term.months * count);
  };
  const before = endAfter(times - 1);
  return { start: term.dayBefore ? shiftDays(before, 1) : before, end: endAfter(times) };
}

/**
 * Reads a contract ledger: one contract per row, on every sheet that has both a 合同编号 and a
 * 集团名称 (or 集团编号) column. Codes stay text. A cell that cannot be read is left out and
 * reported; a row without a contract number and serial, without a group, or ending before it
 * starts, is not taken.
 */
export function parseContractWorkbook(buffer) {
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch {
    throw new Error('无法读取 Excel 文件，请检查文件是否损坏或加密');
  }
  const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904);
  const rows = [];
  const rejected = [];
  const issues = [];
  const seen = new Set();
  const fields = new Set();
  const sheets = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet['!ref']) continue;
    const cells = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: true });
    const firstRow = XLSX.utils.decode_range(sheet['!ref']).s.r;
    const locate = (row) => {
      const names = row.map(headerKey);
      return Object.fromEntries(contractColumns.map(([field, label]) => [field, names.findIndex((name) => name && [label, ...(aliases[field] || [])].map(headerKey).includes(name))]));
    };
    const headerIndex = cells.slice(0, headerSearchRows).findIndex((row) => {
      const at = locate(row);
      return at.contract_no >= 0 && (at.group_name >= 0 || at.group_code >= 0);
    });
    if (headerIndex < 0) continue;
    sheets.push(sheetName);
    const position = locate(cells[headerIndex]);
    for (const [field] of contractColumns) if (position[field] >= 0) fields.add(field);
    cells.slice(headerIndex + 1).forEach((row, index) => {
      if (!row.some((cell) => cell !== null && String(cell).trim() !== '')) return;
      const at = `${workbook.SheetNames.length > 1 ? `${sheetName} ` : ''}第 ${firstRow + headerIndex + index + 2} 行`;
      const values = {};
      for (const [field, label, kind] of contractColumns) {
        const raw = position[field] >= 0 ? row[position[field]] : null;
        if (raw === null || String(raw).trim() === '') continue;
        if (kind === 'date' || kind === 'number') {
          const value = kind === 'date' ? readDate(raw, date1904) : readNumber(raw);
          if (value === undefined) issues.push(`${at}“${label}”的内容“${String(raw).trim().slice(0, 30)}”无法识别，已留空`);
          else if (value !== null) values[field] = value;
        } else {
          // The two words the system works out itself are not kept as something the ledger said.
          if (field === 'status_text' && Object.values(contractValidities).includes(String(raw).trim())) continue;
          values[field] = (kind === 'code' ? String(raw).replace(/\s+/g, '') : String(raw).trim()).slice(0, maxText);
        }
      }
      if (!values.contract_no && !values.serial_no) return rejected.push(`${at}没有合同编号和合同序号`);
      if (!values.group_name && !values.group_code) return rejected.push(`${at}没有集团名称和集团编号`);
      // A contract without an end date but with its length has one worked out, and marked as such.
      if (!values.end_date && values.start_date && Number.isInteger(values.months) && values.months > 0 && values.months <= 600) {
        values.end_date = addMonths(values.start_date, values.months);
        values.end_estimated = 1;
        issues.push(`${at}没有合同结束日期，按生效日期加 ${values.months} 个月推算为 ${values.end_date}`);
      }
      if (values.start_date && values.end_date && values.end_date < values.start_date) return rejected.push(`${at}合同结束日期 ${values.end_date} 早于生效日期 ${values.start_date}`);
      const key = values.serial_no ? `s:${values.serial_no}` : `n:${values.contract_no}`;
      if (seen.has(key)) return rejected.push(`${at}${values.serial_no ? `合同序号 ${values.serial_no}` : `合同编号 ${values.contract_no}`} 在文件里重复，只保留第一行`);
      seen.add(key);
      rows.push(values);
    });
  }
  if (!sheets.length) throw new Error('没有找到“合同编号”和“集团名称”列，请使用合同台账模板');
  const missing = contractColumns.filter(([field]) => !fields.has(field)).map(([, label]) => label);
  return { rows, rejected, issues, sheets, missing };
}

/**
 * 合同台账: contracts imported from the contract ledger and matched by hand to the lines they
 * cover, one or many. A match is kept by 集团产品编码, so it survives a rollback of the line
 * ledger, and writes the contract's number and dates onto the line. Unless a new end is given, by
 * the import or by hand, a contract past its end whose lines are still there is extended by its
 * own length, as often as needed. A renewal signed as a contract of its own has its own number:
 * once the lines are matched to it, the old one is no longer extended.
 */
export function createContractsRouter({ db, currentUser, updateLine, normalizeFileName = (name) => name, beforeImport = async () => null, today = beijingDay }) {
  const router = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxUploadMb * 1024 * 1024, files: 1, fields: 0 } });
  const previews = new Map();
  const fieldNames = contractColumns.map(([field]) => field);
  db.exec(`
  CREATE TABLE IF NOT EXISTS contract_import (
    id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT, added INTEGER NOT NULL, updated INTEGER NOT NULL,
    imported_by TEXT, imported_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS contract (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ${contractColumns.map(([field, , kind]) => `${field} ${kind === 'number' ? 'REAL' : 'TEXT'}`).join(', ')},
    end_estimated INTEGER NOT NULL DEFAULT 0,
    renewal TEXT CHECK(renewal IN ('renewed', 'ended')), renewal_until TEXT, renewal_note TEXT, renewal_by TEXT, renewal_at TEXT,
    import_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_contract_serial ON contract(serial_no);
  CREATE INDEX IF NOT EXISTS idx_contract_no ON contract(contract_no);
  CREATE TABLE IF NOT EXISTS contract_line (
    contract_id INTEGER NOT NULL REFERENCES contract(id) ON DELETE CASCADE,
    group_product_code TEXT NOT NULL, matched_by TEXT, matched_at TEXT NOT NULL,
    PRIMARY KEY (contract_id, group_product_code)
  );
  CREATE INDEX IF NOT EXISTS idx_contract_line_code ON contract_line(group_product_code);
  CREATE TABLE IF NOT EXISTS contract_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, contract_id INTEGER NOT NULL REFERENCES contract(id) ON DELETE CASCADE,
    detail TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_contract_log_contract ON contract_log(contract_id, id);
  `);

  const lineStatus = "COALESCE(l.product_status_name, l.ledger_status, '')";
  const who = (req) => currentUser(req)?.username || '';
  const isCancelled = (status) => cancelledStatuses.includes(status);

  function log(id, detail, by) {
    db.prepare('INSERT INTO contract_log (contract_id, detail, created_by, created_at) VALUES (?, ?, ?, ?)').run(id, detail, by, new Date().toISOString());
  }

  function transaction(work) {
    db.exec('BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // The end agreed for the contract: as registered with its renewal, as the ledger extended it, or
  // its own. The extension by default comes on top of this one.
  function agreedEnd(row) {
    if (row.renewal === 'renewed' && row.renewal_until) return { end: row.renewal_until, from: 'manual' };
    if (row.renewal !== 'ended' && row.extended_date && row.end_date && row.extended_date > row.end_date) return { end: row.extended_date, from: 'import' };
    return { end: row.end_date, from: null };
  }

  // What the imported ledger itself says about renewal; a registration on the page comes first.
  // 生效中 and 已失效 in its 状态 are left aside: they are worked out from the dates.
  function renewalOf(row) {
    if (row.renewal) return { value: row.renewal, from: 'manual' };
    if (/不续|终止|解约|解除|作废|注销/.test(row.status_text || '') || /不续[签约]/.test(`${row.remark || ''} ${row.description || ''}`)) return { value: 'ended', from: 'import' };
    if (/^已续[签约]/.test(row.status_text || '') || row.extended_date) return { value: 'renewed', from: 'import' };
    return { value: null, from: null };
  }

  function linesByContract() {
    const map = new Map();
    for (const row of db.prepare(
      `SELECT m.contract_id, m.group_product_code, l.id, ${lineStatus} AS status, l.manager_name
       FROM contract_line m LEFT JOIN leased_line l ON l.group_product_code = m.group_product_code
       ORDER BY m.contract_id, m.group_product_code`
    ).all()) {
      if (!map.has(row.contract_id)) map.set(row.contract_id, []);
      map.get(row.contract_id).push(row);
    }
    return map;
  }

  /** Every contract with its lines counted, its state today and whom it belongs to. */
  function overview() {
    const now = today();
    const contracts = db.prepare('SELECT * FROM contract').all();
    const matched = linesByContract();
    // For each line, when its contracts end: a later one means the earlier was signed anew.
    const byLine = new Map();
    const byId = new Map(contracts.map((row) => [row.id, row]));
    for (const [id, lines] of matched) {
      for (const line of lines) {
        if (!byLine.has(line.group_product_code)) byLine.set(line.group_product_code, []);
        byLine.get(line.group_product_code).push(byId.get(id));
      }
    }
    const groups = new Map(db.prepare(
      `SELECT group_code, manager_name FROM (
         SELECT group_code, manager_name, COUNT(*) AS n FROM leased_line
         WHERE COALESCE(group_code, '') <> '' AND COALESCE(manager_name, '') <> '' GROUP BY group_code, manager_name ORDER BY n ASC
       )`
    ).all().map((row) => [row.group_code, row.manager_name]));
    return contracts.map((row) => {
      const lines = matched.get(row.id) || [];
      const found = lines.filter((line) => line.id);
      const open = found.filter((line) => !isCancelled(line.status));
      const agreed = agreedEnd(row);
      const renewal = renewalOf(row);
      const later = (line) => byLine.get(line.group_product_code).find((other) => other.id !== row.id && agreed.end && (agreedEnd(other).end || '') > agreed.end);
      const replacedBy = open.length && open.every(later) ? later(open[0]) : null;
      const cancelled = found.length > 0 && !open.length;
      // Registered as renewed with no date: one more term at once. Past its end: as many as needed.
      const extends_ = !cancelled && !replacedBy && renewal.value !== 'ended' && Boolean(agreed.end);
      let times = extends_ && renewal.value === 'renewed' && !agreed.from ? 1 : 0;
      const agreedTimes = times;
      let term = { start: agreed.from ? row.end_date : row.start_date, end: agreed.end };
      if (times) term = extendedTerm(row, agreed.end, times) || term;
      if (extends_ && (open.length || renewal.value === 'renewed') && contractTerm(row)) {
        while (term.end < now && times < 1000) { times += 1; term = extendedTerm(row, agreed.end, times); }
      }
      const extended = times > agreedTimes ? 'auto' : agreed.from || (times ? renewal.from : null);
      const end = term.end;
      const daysLeft = end ? dayNumber(end) - dayNumber(now) : null;
      const products = contractProducts(row.product_name);
      const onlyIgnored = !lines.length && !products.lines.length && products.ignored.length > 0;
      let state;
      if (cancelled) state = 'cancelled';
      else if (renewal.value === 'ended') state = 'ended';
      else if (replacedBy) state = 'replaced';
      else if (onlyIgnored) state = 'noline';
      else if (daysLeft === null) state = 'undated';
      // Renewed, but with nothing to say until when.
      else if (!contractTerm(row) && ((renewal.value === 'renewed' && !agreed.from) || (daysLeft < 0 && open.length))) state = 'renewed';
      else if (daysLeft < 0) state = 'expired';
      else state = daysLeft <= 30 ? 'due30' : daysLeft <= 60 ? 'due60' : daysLeft <= 90 ? 'due90' : 'active';
      // In force from its start to its end, extensions included; over once its lines are cancelled.
      const validity = cancelled ? 'invalid' : state === 'renewed' ? 'valid' : daysLeft === null ? null
        : daysLeft < 0 ? 'invalid' : row.start_date && row.start_date > now ? 'pending' : 'valid';
      const proposal = row.end_date ? extendedTerm(row, row.end_date, 1) : null;
      const managers = [...new Set((open.length ? open : found).map((line) => line.manager_name).filter(Boolean))];
      return {
        ...row,
        agreed_end: agreed.end, effective_start: term.start, effective_end: end, extended, default_until: (extended === 'auto' ? end : proposal?.end) ?? null,
        days_left: daysLeft, state, validity, due: dueStates.includes(state),
        renewal_value: renewal.value, renewal_from: renewal.from,
        replaced_by: replacedBy ? replacedBy.contract_no || replacedBy.serial_no : null,
        line_count: lines.length, open_count: open.length, cancelled_count: found.length - open.length,
        line_codes: lines.map((line) => line.group_product_code),
        // Matching is still to do only where it says something: not for a contract let go.
        unmatched: !lines.length && state !== 'ended' && state !== 'noline',
        products: products.lines, ignored_products: products.ignored,
        managers: managers.length ? managers : [groups.get(row.group_code)].filter(Boolean)
      };
    });
  }

  function summaryOf(rows) {
    const count = (test) => rows.filter(test).length;
    return {
      total: rows.length,
      due30: count((row) => row.state === 'due30'), due60: count((row) => row.state === 'due60'), due90: count((row) => row.state === 'due90'),
      due: count((row) => row.due), unmatched: count((row) => row.unmatched), expired: count((row) => row.state === 'expired')
    };
  }
  router.summary = () => summaryOf(overview());

  /**
   * Puts the number and the dates in force of the contract agreed to run longest onto each line. A
   * line left with no contract is cleared, but only of what a match had written (`previous`), never
   * of what was typed in for it. With `onlyStale`, only dates of the same contract that an extension
   * has moved on are written.
   */
  function syncLines(codes, by, previous = new Set(), onlyStale = false) {
    const wantedCodes = new Set(codes);
    if (!wantedCodes.size) return;
    const owners = new Map();
    for (const row of overview()) {
      for (const code of row.line_codes) {
        if (!wantedCodes.has(code)) continue;
        const best = owners.get(code);
        if (!best || (row.agreed_end || '') > (best.agreed_end || '') || ((row.agreed_end || '') === (best.agreed_end || '') && row.id > best.id)) owners.set(code, row);
      }
    }
    const find = db.prepare('SELECT id, contract_no, contract_start_date, contract_end_date FROM leased_line WHERE group_product_code = ?');
    for (const code of wantedCodes) {
      const line = find.get(code);
      if (!line) continue;
      const contract = owners.get(code);
      if (onlyStale && !(contract?.extended && line.contract_no === numberOf(contract) && line.contract_end_date && line.contract_end_date < contract.effective_end)) continue;
      let wanted;
      if (contract) {
        wanted = { contract_no: numberOf(contract), contract_start_date: contract.effective_start, contract_end_date: contract.effective_end };
        // A date the contract lacks leaves one typed in for the line alone.
        if (!previous.has(line.contract_no)) wanted = Object.fromEntries(Object.entries(wanted).filter(([, value]) => value));
      } else if (line.contract_no && previous.has(line.contract_no)) wanted = { contract_no: null, contract_start_date: null, contract_end_date: null };
      if (!wanted || Object.keys(wanted).every((field) => (line[field] || null) === (wanted[field] || null))) continue;
      updateLine(line.id, wanted, { fields: Object.keys(wanted), by, source: 'contract' });
    }
  }
  const numberOf = (row) => row.contract_no || row.serial_no;

  /** After a rollback: the lines' contract fields again say what the matches say. */
  router.syncAll = (by = 'system') => {
    const matched = db.prepare('SELECT DISTINCT group_product_code FROM contract_line').all().map((row) => row.group_product_code);
    // Lines whose contract number came from a match that no longer exists.
    const orphans = db.prepare(
      `SELECT l.group_product_code, l.contract_no FROM leased_line l
       WHERE COALESCE(l.contract_no, '') <> '' AND l.group_product_code NOT IN (SELECT group_product_code FROM contract_line)
         AND (SELECT g.change_source || '|' || COALESCE(g.new_value, '') FROM change_log g
              WHERE g.leased_line_id = l.id AND g.field_name = 'contract_no' ORDER BY g.id DESC LIMIT 1) = 'contract|' || l.contract_no`
    ).all();
    transaction(() => syncLines([...matched, ...orphans.map((row) => row.group_product_code)], by, new Set(orphans.map((row) => row.contract_no))));
  };

  /** Contracts extended since the lines were last written: their lines take the new dates. */
  router.syncExtended = (by = 'system') => transaction(() => syncLines(db.prepare('SELECT DISTINCT group_product_code FROM contract_line').all().map((row) => row.group_product_code), by, new Set(), true));
  router.startDaily = (log = console) => {
    const check = () => { try { router.syncExtended(); } catch (error) { log.error(`Contract dates not updated: ${error.message}`); } };
    setTimeout(check, 60 * 1000).unref();
    setInterval(check, 6 * 60 * 60 * 1000).unref();
  };

  router.get('/', (_req, res) => {
    const rows = overview();
    // What needs doing first: the nearest end on top, contracts without one last.
    const rank = (row) => (row.due ? 0 : row.unmatched ? 1 : 2);
    rows.sort((a, b) => rank(a) - rank(b) || (a.effective_end || '9999').localeCompare(b.effective_end || '9999') || b.id - a.id);
    res.json({
      today: today(),
      states: contractStates,
      validities: contractValidities,
      columns: contractColumns.map(([field, label, kind]) => ({ field, label, kind })),
      summary: summaryOf(rows),
      latestImport: db.prepare('SELECT file_name, added, updated, imported_by, imported_at FROM contract_import ORDER BY id DESC LIMIT 1').get() ?? null,
      rows
    });
  });

  // A row of the file belongs to a contract already here by its serial, or by its number when
  // only one contract has it and that one was kept without a serial (or the row has none).
  function existingFor(row) {
    if (row.serial_no) {
      const same = db.prepare('SELECT * FROM contract WHERE serial_no = ? ORDER BY id LIMIT 1').get(row.serial_no);
      if (same) return same;
    }
    if (!row.contract_no) return null;
    const byNumber = db.prepare('SELECT * FROM contract WHERE contract_no = ?').all(row.contract_no);
    return byNumber.length === 1 && (!row.serial_no || !byNumber[0].serial_no) ? byNumber[0] : null;
  }

  // Only cells with content are taken: an empty one never clears what is there.
  function changesFor(existing, row) {
    const incoming = { ...row };
    // A worked-out end date does not replace a real one.
    if (row.end_estimated && existing.end_date && !existing.end_estimated) delete incoming.end_date;
    return fieldNames.filter((field) => incoming[field] !== undefined && String(incoming[field]) !== String(existing[field] ?? ''))
      .map((field) => ({ field, label: labels[field], from: existing[field] ?? null, to: incoming[field] }));
  }

  function compare(rows) {
    const plan = rows.map((row) => {
      const existing = existingFor(row);
      return existing ? { row, id: existing.id, changes: changesFor(existing, row) } : { row, id: null, changes: [] };
    });
    // Two rows leading to the same contract would overwrite each other: the first one keeps it.
    const taken = new Set();
    for (const item of plan) {
      if (item.id && taken.has(item.id)) Object.assign(item, { id: null, changes: [] });
      else if (item.id) taken.add(item.id);
    }
    return plan;
  }

  router.post('/preview', (req, res) => {
    upload.single('file')(req, res, (error) => {
      if (error) {
        const tooLarge = error.code === 'LIMIT_FILE_SIZE';
        return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? `文件不能超过 ${maxUploadMb} MB` : `文件上传失败：${error.message}` });
      }
      if (!req.file) return res.status(400).json({ error: '请选择合同台账 Excel 文件' });
      let parsed;
      try {
        parsed = parseContractWorkbook(req.file.buffer);
      } catch (parseError) {
        return res.status(400).json({ error: parseError.message });
      }
      if (!parsed.rows.length) return res.status(400).json({ error: `没有可以导入的合同${parsed.rejected.length ? `：${parsed.rejected.slice(0, 5).join('；')}` : ''}` });
      const now = Date.now();
      for (const [key, item] of previews) if (item.expiresAt < now) previews.delete(key);
      const token = crypto.randomUUID();
      const fileName = normalizeFileName(req.file.originalname);
      previews.set(token, { rows: parsed.rows, fileName, expiresAt: now + previewMinutes * 60 * 1000 });
      const plan = compare(parsed.rows);
      const changed = plan.filter((item) => item.id && item.changes.length);
      const codes = new Set(db.prepare("SELECT DISTINCT group_code FROM leased_line WHERE COALESCE(group_code, '') <> ''").all().map((row) => row.group_code));
      const names = new Set(db.prepare("SELECT DISTINCT group_name FROM leased_line WHERE COALESCE(group_name, '') <> ''").all().map((row) => row.group_name));
      const numbers = new Map();
      for (const row of parsed.rows) if (row.contract_no) numbers.set(row.contract_no, (numbers.get(row.contract_no) || 0) + 1);
      const cut = (list) => ({ count: list.length, shown: list.slice(0, maxShown) });
      res.json({
        token, fileName, sheets: parsed.sheets, missing: parsed.missing, rowCount: parsed.rows.length,
        added: plan.filter((item) => !item.id).length,
        updated: changed.length,
        unchanged: plan.filter((item) => item.id && !item.changes.length).length,
        changes: cut(changed.map((item) => ({ contract: numberOf(item.row), groupName: item.row.group_name || '', changes: item.changes }))),
        rejected: cut(parsed.rejected),
        issues: cut(parsed.issues),
        ignoredOnly: cut(parsed.rows.filter((row) => { const products = contractProducts(row.product_name); return !products.lines.length && products.ignored.length; }).map((row) => `${numberOf(row)} ${row.group_name || ''}（${row.product_name}）`)),
        repeatedNumbers: cut([...numbers].filter(([, count]) => count > 1).map(([number, count]) => `${number}（${count} 行）`)),
        unknownGroups: cut([...new Set(parsed.rows.filter((row) => !codes.has(row.group_code) && !names.has(row.group_name)).map((row) => `${row.group_name || '未填名称'}（${row.group_code || '未填编号'}）`))])
      });
    });
  });

  router.post('/commit', async (req, res) => {
    const token = String(req.body?.token || '');
    const preview = previews.get(token);
    if (!preview || preview.expiresAt < Date.now()) return res.status(409).json({ error: '预览已过期，请重新选择文件' });
    previews.delete(token);
    let backup = null;
    let backupError = '';
    try {
      backup = await beforeImport(req, preview.fileName);
    } catch (error) {
      backupError = error.message;
    }
    const by = who(req);
    const now = new Date().toISOString();
    const result = transaction(() => {
      const plan = compare(preview.rows);
      const added = plan.filter((item) => !item.id);
      const updated = plan.filter((item) => item.id && item.changes.length);
      const importId = Number(db.prepare('INSERT INTO contract_import (file_name, added, updated, imported_by, imported_at) VALUES (?, ?, ?, ?, ?)')
        .run(preview.fileName, added.length, updated.length, by, now).lastInsertRowid);
      const insert = db.prepare(`INSERT INTO contract (${fieldNames.join(', ')}, end_estimated, import_id, created_at, updated_at) VALUES (${fieldNames.map(() => '?').join(', ')}, ?, ?, ?, ?)`);
      for (const { row } of added) {
        const id = Number(insert.run(...fieldNames.map((field) => row[field] ?? null), row.end_estimated ? 1 : 0, importId, now, now).lastInsertRowid);
        log(id, `从 ${preview.fileName} 导入`, by);
      }
      const touched = [];
      const numbers = new Set();
      for (const { id, row, changes } of updated) {
        const old = db.prepare('SELECT * FROM contract WHERE id = ?').get(id);
        const estimated = changes.some((change) => change.field === 'end_date') ? (row.end_estimated ? 1 : 0) : old.end_estimated;
        db.prepare(`UPDATE contract SET ${changes.map((change) => `${change.field} = ?`).join(', ')}, end_estimated = ?, updated_at = ? WHERE id = ?`)
          .run(...changes.map((change) => change.to), estimated, now, id);
        touched.push(id);
        numbers.add(numberOf(old));
        log(id, `从 ${preview.fileName} 更新：${changes.map((change) => `${change.label} ${change.from ?? '空'} → ${change.to}`).join('；')}`, by);
      }
      const linesOf = db.prepare('SELECT group_product_code FROM contract_line WHERE contract_id = ?');
      syncLines(touched.flatMap((id) => linesOf.all(id).map((line) => line.group_product_code)), by, numbers);
      return { added: added.length, updated: updated.length };
    });
    res.json({ ...result, backup: backup?.name ?? null, backupError });
  });

  function contractOf(req, res) {
    const id = Number(req.params.id);
    const row = Number.isSafeInteger(id) ? db.prepare('SELECT * FROM contract WHERE id = ?').get(id) : null;
    if (!row) res.status(404).json({ error: '这份合同不存在，可能已被删除' });
    return row;
  }

  const lineFields = `l.id, l.group_product_code, l.group_code, l.group_name, l.group_user_name, l.product_name, l.bandwidth, ${lineStatus} AS status,
    l.start_time, l.manager_name, l.a_end_address, l.z_end_address, l.contract_no, l.contract_end_date, l.renewal_status`;

  function matchedLines(id) {
    const found = db.prepare(`SELECT m.group_product_code AS code, m.matched_by, m.matched_at, ${lineFields}
      FROM contract_line m LEFT JOIN leased_line l ON l.group_product_code = m.group_product_code
      WHERE m.contract_id = ? ORDER BY m.group_product_code`).all(id);
    return found.map(({ code, ...line }) => ({ ...line, group_product_code: code, status: line.id ? line.status : '', missing: !line.id, cancelled: Boolean(line.id) && isCancelled(line.status) }));
  }

  router.get('/:id', (req, res) => {
    const row = contractOf(req, res);
    if (!row) return;
    res.json({
      contract: overview().find((item) => item.id === row.id),
      lines: matchedLines(row.id),
      logs: db.prepare('SELECT id, detail, created_by, created_at FROM contract_log WHERE contract_id = ? ORDER BY id DESC LIMIT 100').all(row.id)
    });
  });

  /**
   * Lines to choose from: the contract's group (by code, or by name where the code is unknown), or
   * a search over the whole ledger. The likelier ones come first, saying why; nothing is chosen.
   */
  router.get('/:id/candidates', (req, res) => {
    const row = contractOf(req, res);
    if (!row) return;
    const keyword = String(req.query.q || '').trim();
    let lines;
    if (keyword) {
      const like = `%${keyword.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      const columns = ['group_product_code', 'group_code', 'group_name', 'group_user_name', 'a_end_address', 'z_end_address'];
      lines = db.prepare(`SELECT ${lineFields} FROM leased_line l WHERE COALESCE(l.group_product_code, '') <> '' AND (${columns.map((column) => `l.${column} LIKE ? ESCAPE '\\'`).join(' OR ')}) ORDER BY l.group_code, l.id LIMIT ${searchLimit}`)
        .all(...columns.map(() => like));
    } else {
      const inGroup = (column, value) => (value ? db.prepare(`SELECT ${lineFields} FROM leased_line l WHERE l.${column} = ? AND COALESCE(l.group_product_code, '') <> ''`).all(value) : []);
      lines = inGroup('group_code', row.group_code);
      if (!lines.length) lines = inGroup('group_name', row.group_name);
    }
    const products = contractProducts(row.product_name);
    const renewed = new Set((row.renewal_codes || '').match(/\d{6,}/g) || []);
    const others = new Map();
    for (const item of db.prepare('SELECT m.group_product_code AS code, c.contract_no, c.serial_no FROM contract_line m JOIN contract c ON c.id = m.contract_id WHERE m.contract_id <> ?').all(row.id)) {
      others.set(item.code, [...(others.get(item.code) || []), numberOf(item)]);
    }
    const ranked = lines.map((line) => {
      const reasons = [];
      let score = 0;
      if (renewed.has(line.group_product_code)) { reasons.push('续签产品编码一致'); score += 8; }
      if (row.contract_no && line.contract_no === row.contract_no) { reasons.push('合同编号一致'); score += 4; }
      const started = String(line.start_time || '').slice(0, 10);
      if (row.start_date && validDate(started) && Math.abs(dayNumber(started) - dayNumber(row.start_date)) <= nearDays) { reasons.push('开通时间接近'); score += 1; }
      const product = productOf(products.lines, line.product_name);
      if (product) { reasons.push(product.exact ? '产品一致' : '产品相近'); score += product.exact ? 3 : 2; }
      const cancelled = isCancelled(line.status);
      return { ...line, cancelled, reasons, score, product: product?.name ?? null, ten: isTenProduct(line.product_name), contracts: others.get(line.group_product_code) || [] };
    }).sort((a, b) => Number(b.ten) - Number(a.ten) || Number(a.cancelled) - Number(b.cancelled) || b.score - a.score || String(b.start_time || '').localeCompare(String(a.start_time || '')) || a.id - b.id);
    res.json({ products: products.lines, ignored: products.ignored, lines: ranked, limited: Boolean(keyword) && lines.length >= searchLimit });
  });

  // The whole set of lines the contract covers, as chosen by hand; an empty one undoes the match.
  router.put('/:id/lines', (req, res) => {
    const row = contractOf(req, res);
    if (!row) return;
    const codes = Array.isArray(req.body?.codes) ? [...new Set(req.body.codes.map((code) => String(code).trim()).filter(Boolean))] : null;
    if (!codes) return res.status(400).json({ error: '请选择要匹配的专线' });
    const before = db.prepare('SELECT group_product_code FROM contract_line WHERE contract_id = ?').all(row.id).map((line) => line.group_product_code);
    const known = db.prepare('SELECT 1 FROM leased_line WHERE group_product_code = ?');
    const unknown = codes.filter((code) => !before.includes(code) && !known.get(code));
    if (unknown.length) return res.status(400).json({ error: `台账里没有这些专线：${unknown.slice(0, 5).join('、')}` });
    const added = codes.filter((code) => !before.includes(code));
    const removed = before.filter((code) => !codes.includes(code));
    const by = who(req);
    if (added.length || removed.length) {
      transaction(() => {
        const now = new Date().toISOString();
        const insert = db.prepare('INSERT INTO contract_line (contract_id, group_product_code, matched_by, matched_at) VALUES (?, ?, ?, ?)');
        for (const code of added) insert.run(row.id, code, by, now);
        const drop = db.prepare('DELETE FROM contract_line WHERE contract_id = ? AND group_product_code = ?');
        for (const code of removed) drop.run(row.id, code);
        log(row.id, [added.length ? `匹配专线：${added.join('、')}` : '', removed.length ? `取消匹配：${removed.join('、')}` : ''].filter(Boolean).join('；'), by);
        syncLines([...added, ...removed], by, new Set([numberOf(row)]));
      });
    }
    res.json({ added: added.length, removed: removed.length, contract: overview().find((item) => item.id === row.id) });
  });

  // Registers whether the contract was renewed; no status goes back to the default rule.
  router.put('/:id/renewal', (req, res) => {
    const row = contractOf(req, res);
    if (!row) return;
    const status = req.body?.status || null;
    const until = String(req.body?.until || '').trim() || null;
    const note = String(req.body?.note || '').trim().slice(0, 200) || null;
    if (status !== null && !['renewed', 'ended'].includes(status)) return res.status(400).json({ error: '请选择已续约或不续约' });
    if (until && status !== 'renewed') return res.status(400).json({ error: '只有已续约才需要填写续约到期日' });
    if (until && !validDate(until)) return res.status(400).json({ error: '续约到期日不正确' });
    if (until && row.end_date && until <= row.end_date) return res.status(400).json({ error: `续约到期日须晚于合同结束日期 ${row.end_date}` });
    const by = who(req);
    const now = new Date().toISOString();
    transaction(() => {
      db.prepare('UPDATE contract SET renewal = ?, renewal_until = ?, renewal_note = ?, renewal_by = ?, renewal_at = ?, updated_at = ? WHERE id = ?')
        .run(status, until, status ? note : null, status ? by : null, status ? now : null, now, row.id);
      const text = { renewed: `登记已续约${until ? `，续约至 ${until}` : ''}`, ended: '登记不续约' }[status] || '取消续约登记';
      log(row.id, `${text}${status && note ? `（${note}）` : ''}`, by);
      syncLines(db.prepare('SELECT group_product_code FROM contract_line WHERE contract_id = ?').all(row.id).map((line) => line.group_product_code), by);
    });
    res.json({ contract: overview().find((item) => item.id === row.id) });
  });

  router.delete('/:id', (req, res) => {
    const row = contractOf(req, res);
    if (!row) return;
    const codes = db.prepare('SELECT group_product_code FROM contract_line WHERE contract_id = ?').all(row.id).map((line) => line.group_product_code);
    transaction(() => {
      db.prepare('DELETE FROM contract WHERE id = ?').run(row.id);
      syncLines(codes, who(req), new Set([numberOf(row)]));
    });
    res.json({ id: row.id });
  });

  return router;
}
