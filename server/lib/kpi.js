import { Router } from 'express';
import { ensureGroupDirectory } from './groups.js';

// Default annual target (net additions: added minus cancelled lines) until one is set for the year.
export const annualNetTarget = 230;
// The first year the system kept a KPI for; the page offers every year from here to next year.
const firstKpiYear = 2026;
// A forecast is either lines expected to open or lines expected to be cancelled.
export const forecastKinds = ['added', 'cancelled'];
// How sure a forecast is, most sure first. The page names each level for its kind (已签约 for an
// addition, 已提交销户 for a cancellation); nothing is weighted, the levels are only added up apart.
export const confidenceLevels = ['certain', 'likely', 'possible', 'watch', 'unrated'];
const confidenceWords = {
  added: { certain: '已签约', likely: '已下单施工中', possible: '在谈', watch: '意向', unrated: '未评估' },
  cancelled: { certain: '已提交销户', likely: '基本确定', possible: '有销户风险', watch: '观察中', unrated: '未评估' }
};
const confidenceNames = (kind) => confidenceWords[kind] || confidenceWords.added;
const monthName = (year, month) => `${year}年${month}月`;

// Closing a forecast: it either came true (done) or will not (dropped). It is kept, out of the
// open list and out of every count, and can be reopened.
export const archiveStatuses = ['done', 'dropped'];
export const archiveWords = {
  added: { done: '已完结（已落地）', dropped: '未完结（未落地）' },
  cancelled: { done: '已完结（已销户）', dropped: '未完结（未销户）' }
};
export const archiveReasons = {
  added: ['客户无需求', '友商签约', '价格未谈拢', '资源或覆盖不具备', '项目暂停或延期', '登记有误或重复', '其他'],
  cancelled: ['挽留成功', '客户续约', '登记有误或重复', '其他']
};
const maxArchiveNote = 200;

// Today in Beijing: the month decides which forecast months are open and which are overdue.
function beijingToday(date = new Date()) {
  const [year, month, day] = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(date).split('-').map(Number);
  const dayOfYear = (Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86400000 + 1;
  const daysInYear = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86400000;
  return { year, month, day, dayOfYear, daysInYear };
}

// Forecasts can be entered from this month to the end of the year, and for any month of next
// year, which is kept apart as next year's reserve and never counts toward this year.
export function openForecastMonths(today = beijingToday()) {
  const months = [];
  for (let month = today.month; month <= 12; month += 1) months.push({ year: today.year, month });
  for (let month = 1; month <= 12; month += 1) months.push({ year: today.year + 1, month });
  return months;
}

const groupMatchLimit = 20;
const maxProgressNote = 500;
const maxCarryOver = 500;

function placeholders(values) {
  return values.map(() => '?').join(', ');
}

/**
 * KPI achievement: this year's net additions so far (same periods, status sets and KPI scope as
 * the ledger's year totals), per manager, plus hand-entered forecasts of lines still to open or
 * to be cancelled. A forecast marked as landed stays on record but no longer counts, since the
 * real line is then already in the actual numbers.
 */
export function createKpiRouter({ db, leasedLineSource, currentUser, currentPeriod, addedStatuses, cancelledStatuses, productTypes, today = beijingToday }) {
  const router = Router();
  db.exec(`CREATE TABLE IF NOT EXISTS kpi_forecast (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    group_code TEXT NOT NULL,
    group_name TEXT NOT NULL,
    manager_name TEXT NOT NULL,
    product_type TEXT NOT NULL,
    line_count INTEGER NOT NULL CHECK(line_count > 0),
    landed INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  // Tables created before forecasts of cancellations existed hold additions only.
  const forecastColumns = db.prepare('PRAGMA table_info(kpi_forecast)').all().map((column) => column.name);
  if (!forecastColumns.includes('kind')) {
    db.exec("ALTER TABLE kpi_forecast ADD COLUMN kind TEXT NOT NULL DEFAULT 'added'");
  }
  // Tables from before partial progress: a forecast marked as landed had landed in full.
  if (!forecastColumns.includes('landed_count')) {
    db.exec(`ALTER TABLE kpi_forecast ADD COLUMN landed_count INTEGER NOT NULL DEFAULT 0;
      UPDATE kpi_forecast SET landed_count = line_count WHERE landed = 1;`);
  }
  // Forecasts from before confidence levels wait for someone to rate them.
  if (!forecastColumns.includes('confidence')) {
    db.exec("ALTER TABLE kpi_forecast ADD COLUMN confidence TEXT NOT NULL DEFAULT 'unrated'");
  }
  // From before archiving: a forecast that had fully landed was done, and is archived as such.
  if (!forecastColumns.includes('archive_status')) {
    db.exec(`ALTER TABLE kpi_forecast ADD COLUMN archive_status TEXT;
      ALTER TABLE kpi_forecast ADD COLUMN archive_reason TEXT;
      ALTER TABLE kpi_forecast ADD COLUMN archive_note TEXT;
      ALTER TABLE kpi_forecast ADD COLUMN archived_at TEXT;
      ALTER TABLE kpi_forecast ADD COLUMN archived_by TEXT;
      ALTER TABLE kpi_forecast ADD COLUMN landed_before_archive INTEGER;
      UPDATE kpi_forecast SET archive_status = 'done', archived_at = updated_at, archived_by = '', landed_before_archive = landed_count
        WHERE landed_count >= line_count;`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS kpi_forecast_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    forecast_id INTEGER NOT NULL REFERENCES kpi_forecast(id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    landed_count INTEGER,
    created_by TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_kpi_forecast_progress_forecast ON kpi_forecast_progress(forecast_id, id);
  CREATE TABLE IF NOT EXISTS kpi_forecast_match (
    forecast_id INTEGER NOT NULL REFERENCES kpi_forecast(id) ON DELETE CASCADE,
    line_id INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('confirmed', 'dismissed')),
    decided_by TEXT,
    decided_at TEXT NOT NULL,
    PRIMARY KEY (forecast_id, line_id)
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS kpi_target (
    year INTEGER PRIMARY KEY,
    net_target INTEGER NOT NULL CHECK(net_target > 0),
    updated_by TEXT,
    updated_at TEXT NOT NULL
  )`);

  // A finished year's result as it stood when someone settled it: target, managers and months, for
  // the KPI products and for all products. Later imports no longer change what the page shows.
  db.exec(`CREATE TABLE IF NOT EXISTS kpi_year_freeze (
    year INTEGER PRIMARY KEY,
    net_target INTEGER NOT NULL,
    data TEXT NOT NULL,
    last_import_at TEXT,
    frozen_by TEXT,
    frozen_at TEXT NOT NULL
  )`);

  function targetFor(year) {
    return db.prepare('SELECT net_target FROM kpi_target WHERE year = ?').get(year)?.net_target ?? annualNetTarget;
  }

  function lastImportAt() {
    return db.prepare("SELECT MAX(imported_at) AS at FROM import_batch WHERE status = 'finished'").get().at ?? null;
  }

  // Every year the page can show: from the first with a KPI to next year.
  function kpiYears() {
    const next = currentPeriod().year + 1;
    const first = db.prepare(`SELECT MIN(year) AS year FROM (
      SELECT year FROM kpi_target UNION ALL SELECT year FROM kpi_forecast UNION ALL SELECT year FROM kpi_year_freeze)`).get().year;
    const start = Math.min(firstKpiYear, first ?? firstKpiYear, next - 1);
    return Array.from({ length: next - start + 1 }, (_, index) => start + index);
  }

  /** The year's additions and cancellations as the ledger has them now, by manager and by month. */
  function ledgerActuals(year, query) {
    const source = leasedLineSource(query);
    const statusName = "COALESCE(product_status_name, ledger_status, '')";
    const range = [`${year}-01-01`, `${year + 1}-01-01`];
    const managers = db.prepare(
      `SELECT COALESCE(NULLIF(manager_name, ''), '未填写') AS manager_name,
              SUM(CASE WHEN start_time >= ? AND start_time < ? AND ${statusName} IN (${placeholders(addedStatuses)}) THEN 1 ELSE 0 END) AS added,
              SUM(CASE WHEN status_time >= ? AND status_time < ? AND ${statusName} IN (${placeholders(cancelledStatuses)}) THEN 1 ELSE 0 END) AS cancelled
       FROM ${source}
       GROUP BY COALESCE(NULLIF(manager_name, ''), '未填写')`
    ).all(...range, ...addedStatuses, ...range, ...cancelledStatuses)
      .filter((row) => row.added > 0 || row.cancelled > 0)
      .map((row) => ({ ...row, net: row.added - row.cancelled }));
    // The same lines by month of their start / status time, for the year's trend.
    const perMonth = (column, statuses) => Object.fromEntries(db.prepare(
      `SELECT CAST(substr(${column}, 6, 2) AS INTEGER) AS month, COUNT(*) AS count
       FROM ${source}
       WHERE ${column} >= ? AND ${column} < ? AND ${statusName} IN (${placeholders(statuses)})
       GROUP BY month`
    ).all(...range, ...statuses).map((row) => [row.month, row.count]));
    const addedByMonth = perMonth('start_time', addedStatuses);
    const cancelledByMonth = perMonth('status_time', cancelledStatuses);
    const monthly = Array.from({ length: 12 }, (_, index) => ({
      month: index + 1,
      added: addedByMonth[index + 1] ?? 0,
      cancelled: cancelledByMonth[index + 1] ?? 0
    }));
    return { managers, monthly };
  }

  function totalsOf(managers) {
    const added = managers.reduce((sum, row) => sum + row.added, 0);
    const cancelled = managers.reduce((sum, row) => sum + row.cancelled, 0);
    return { added, cancelled, net: added - cancelled };
  }

  const scopeOf = (query) => (String(query?.kpiMode ?? '1') === '0' ? 'all' : 'kpi');

  /** A settled year's result for the KPI switch, or null while the year still follows the ledger. */
  function settledYear(year, query) {
    const row = db.prepare('SELECT * FROM kpi_year_freeze WHERE year = ?').get(year);
    if (!row) return null;
    const { managers, monthly } = JSON.parse(row.data)[scopeOf(query)];
    return { managers, monthly, target: row.net_target, at: row.frozen_at, by: row.frozen_by || '', lastImportAt: row.last_import_at };
  }

  ensureGroupDirectory(db);

  // A group with no lines yet, as the full group list has it.
  function directoryGroup(groupCode) {
    return db.prepare("SELECT group_code, COALESCE(group_name, '') AS group_name, COALESCE(manager_name, '') AS manager_name FROM group_directory WHERE group_code = ?").get(groupCode) || null;
  }

  // The group's name and manager as the ledger has them; with several, the one on most lines.
  function ledgerGroup(groupCode) {
    return db.prepare(
      `SELECT group_code, COALESCE(group_name, '') AS group_name, COALESCE(manager_name, '') AS manager_name,
              COUNT(*) AS line_count, MAX(updated_at) AS latest
       FROM leased_line
       WHERE group_code = ?
       GROUP BY group_name, manager_name
       ORDER BY line_count DESC, latest DESC, manager_name ASC
       LIMIT 1`
    ).get(groupCode) || null;
  }

  const forecastSelect = `SELECT f.id, f.year, f.month, f.kind, f.group_code, f.group_name, f.manager_name, f.product_type,
      f.line_count, f.landed_count, f.confidence, f.created_at, f.updated_at,
      f.archive_status, f.archive_reason, f.archive_note, f.archived_at, f.archived_by,
      (SELECT note FROM kpi_forecast_progress p WHERE p.forecast_id = f.id ORDER BY p.id DESC LIMIT 1) AS latest_note,
      (SELECT created_at FROM kpi_forecast_progress p WHERE p.forecast_id = f.id ORDER BY p.id DESC LIMIT 1) AS latest_at
    FROM kpi_forecast f`;

  // Only the part not yet in the ledger still counts as a forecast. One whose month has passed
  // with part of it still to land is overdue; it keeps counting until it lands or is moved.
  function withRemaining(row) {
    // An archived forecast counts for nothing any more, whatever is left of it.
    if (row.archive_status) return { ...row, remaining: 0, landed: row.archive_status === 'done', overdue: false, archived: true };
    const remaining = Math.max(row.line_count - row.landed_count, 0);
    const now = today();
    const overdue = remaining > 0 && (row.year < now.year || (row.year === now.year && row.month < now.month));
    return { ...row, remaining, landed: remaining === 0, overdue, archived: false };
  }

  function isOpenMonth(year, month) {
    return openForecastMonths(today()).some((item) => item.year === year && item.month === month);
  }

  function forecastRows(year) {
    return db.prepare(`${forecastSelect} WHERE f.year = ? AND f.archive_status IS NULL ORDER BY f.month ASC, f.kind ASC, f.id ASC`).all(year).map(withRemaining);
  }

  // This year's archive also holds next year's reserve, as its lists do; a past year has its own.
  function archivedRows(year) {
    const upTo = year === currentPeriod().year ? year + 1 : year;
    return db.prepare(`${forecastSelect} WHERE f.archive_status IS NOT NULL AND f.year BETWEEN ? AND ? ORDER BY f.archived_at DESC, f.id DESC LIMIT 500`)
      .all(year, upTo).map(withRemaining);
  }

  // Forecasts of finished years still open: neither landed nor archived nor moved to a new month.
  function leftoverRows() {
    return db.prepare(`${forecastSelect} WHERE f.year < ? AND f.archive_status IS NULL ORDER BY f.year ASC, f.month ASC, f.id ASC`)
      .all(currentPeriod().year).map(withRemaining).filter((row) => row.remaining > 0);
  }

  function forecastRow(id) {
    const row = db.prepare(`${forecastSelect} WHERE f.id = ?`).get(id);
    return row ? withRemaining(row) : null;
  }

  function saveProgress(id, { note, landedCount, lineCount, username, alsoInTransaction }) {
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE kpi_forecast SET line_count = ?, landed_count = ?, landed = ?, updated_at = ? WHERE id = ?')
        .run(lineCount, landedCount, landedCount >= lineCount ? 1 : 0, now, id);
      if (note) {
        db.prepare('INSERT INTO kpi_forecast_progress (forecast_id, note, landed_count, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, note, landedCount, username, now);
      }
      alsoInTransaction?.(now);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Lines a later import brought in (or cancelled) in the forecast's group: likely what it
   * predicted. Only ever a suggestion for a person to confirm. A line counts once: one confirmed
   * elsewhere is not offered again, and one dismissed here is not offered here again. Outside the
   * KPI products a line would not move the KPI, so it is not offered either.
   */
  function suggestionsFor(forecast) {
    if (forecast.remaining <= 0) return [];
    const statuses = forecast.kind === 'cancelled' ? cancelledStatuses : addedStatuses;
    return db.prepare(
      `SELECT l.id AS line_id, l.group_product_code, l.product_name, l.start_time, l.status_time, l.manager_name,
              COALESCE(l.product_status_name, l.ledger_status, '') AS status, MIN(c.created_at) AS imported_at
       FROM ledger_change c
       JOIN leased_line l ON l.id = c.line_id
       WHERE c.change_type = ? AND c.created_at >= ? AND l.group_code = ?
         AND l.product_name IN (${placeholders(productTypes)})
         AND COALESCE(l.product_status_name, l.ledger_status, '') IN (${placeholders(statuses)})
         AND NOT EXISTS (SELECT 1 FROM kpi_forecast_match m WHERE m.line_id = l.id AND m.status = 'confirmed')
         AND NOT EXISTS (SELECT 1 FROM kpi_forecast_match m WHERE m.line_id = l.id AND m.forecast_id = ?)
       GROUP BY l.id
       ORDER BY imported_at ASC, l.id ASC`
    ).all(forecast.kind, forecast.created_at, forecast.group_code, ...productTypes, ...statuses, forecast.id)
      .map((line) => ({ ...line, sameProduct: line.product_name === forecast.product_type }));
  }

  // For the monthly report: a year's net target as set on the KPI page, and its settled result.
  router.targetFor = (year) => targetFor(year);
  router.settledYear = settledYear;
  /** Forecasts with something to look at, for the notice after an import. December's lines can
      arrive in January, so the finished years' open forecasts count too. */
  router.countSuggestions = () => [...leftoverRows(), ...forecastRows(currentPeriod().year)]
    .reduce((sum, forecast) => sum + Math.min(suggestionsFor(forecast).length, forecast.remaining), 0);

  /** The KPI page's figures for a year, this year unless told otherwise; the workbench shows the same ones. */
  router.overview = (query, year = currentPeriod().year) => {
    const thisYear = currentPeriod().year;
    const phase = year < thisYear ? 'past' : year > thisYear ? 'next' : 'current';
    const live = ledgerActuals(year, query);
    const settled = settledYear(year, query);
    const { managers, monthly } = settled || live;
    const actual = totalsOf(managers);
    const forecasts = forecastRows(year).map((row) => ({ ...row, suggestions: suggestionsFor(row).length }));
    const reserve = (phase === 'current' ? forecastRows(year + 1) : []).map((row) => ({ ...row, suggestions: suggestionsFor(row).length }));
    const pending = forecasts.filter((row) => !row.landed);
    const total = (rows) => rows.reduce((sum, row) => sum + row.remaining, 0);
    const split = (rows) => ({
      added: total(rows.filter((row) => row.kind === 'added')),
      cancelled: total(rows.filter((row) => row.kind === 'cancelled'))
    });
    const byMonth = Object.fromEntries([...new Set(pending.map((row) => row.month))].sort((a, b) => a - b)
      .map((month) => [month, split(pending.filter((row) => row.month === month))]));
    const byConfidence = Object.fromEntries(confidenceLevels
      .map((level) => [level, split(pending.filter((row) => (row.confidence || 'unrated') === level))]));
    const overdue = pending.filter((row) => row.overdue);
    const forecastAdded = total(pending.filter((row) => row.kind === 'added'));
    const forecastCancelled = total(pending.filter((row) => row.kind === 'cancelled'));
    // What finished years left open, by year: work for the page to point at.
    const leftover = Object.values(leftoverRows().reduce((years, row) => {
      const entry = years[row.year] ||= { year: row.year, forecasts: 0, added: 0, cancelled: 0, suggestions: 0 };
      entry.forecasts += 1;
      entry[row.kind === 'cancelled' ? 'cancelled' : 'added'] += row.remaining;
      entry.suggestions += Math.min(suggestionsFor(row).length, row.remaining);
      return years;
    }, {}));

    // How much of the year has gone by, against how much of the target is done.
    const now = today();
    const target = settled?.target ?? targetFor(year);
    const elapsed = phase === 'current' && now.year === year ? now.dayOfYear / now.daysInYear : null;

    return {
      year,
      thisYear,
      years: kpiYears(),
      phase,
      lastImportAt: lastImportAt(),
      target,
      targetSet: Boolean(settled || db.prepare('SELECT 1 FROM kpi_target WHERE year = ?').get(year)),
      defaultTarget: annualNetTarget,
      // The settled result, with what the ledger comes to now, so a later change can be seen.
      settled: settled && { at: settled.at, by: settled.by, lastImportAt: settled.lastImportAt, live: totalsOf(live.managers) },
      leftover,
      currentMonth: phase === 'current' && now.year === year ? now.month : null,
      months: openForecastMonths(now),
      confidenceLevels,
      productTypes,
      archived: archivedRows(year),
      archiveReasons,
      archiveWords,
      // Everyone a forecast for a new group can be put under: every manager the ledger or the full
      // group list names, whatever the KPI scope and whether or not they have lines this year.
      managerNames: db.prepare(
        `SELECT name FROM (
           SELECT TRIM(manager_name) AS name FROM leased_line
           UNION SELECT TRIM(manager_name) FROM group_directory
         ) WHERE COALESCE(name, '') <> '' ORDER BY name`
      ).all().map((row) => row.name),
      actual,
      monthly,
      pace: elapsed === null ? null : { elapsed, dayOfYear: now.dayOfYear, daysInYear: now.daysInYear, expected: Math.round(target * elapsed) },
      forecast: {
        added: forecastAdded,
        cancelled: forecastCancelled,
        net: forecastAdded - forecastCancelled,
        byMonth,
        byConfidence,
        overdue: { forecasts: overdue.length, ...split(overdue) },
        expectedNet: actual.net + forecastAdded - forecastCancelled
      },
      managers,
      forecasts,
      reserve
    };
  };

  router.get('/', (req, res) => {
    const year = req.query.year === undefined ? currentPeriod().year : Number(req.query.year);
    if (!kpiYears().includes(year)) return res.status(400).json({ error: '没有这个年度的 KPI' });
    res.json(router.overview(req.query, year));
  });

  // A year's target, editable on the page: next year's can be set ahead; a settled year's is fixed.
  router.put('/target', (req, res) => {
    const target = Number(req.body?.target);
    if (!Number.isSafeInteger(target) || target <= 0) return res.status(400).json({ error: '年度目标须为正整数' });
    const year = req.body?.year === undefined ? currentPeriod().year : Number(req.body.year);
    if (!kpiYears().includes(year)) return res.status(400).json({ error: '没有这个年度的 KPI' });
    if (settledYear(year)) return res.status(409).json({ error: `${year} 年已定格，取消定格后才能修改目标` });
    db.prepare(`INSERT INTO kpi_target (year, net_target, updated_by, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(year) DO UPDATE SET net_target = excluded.net_target, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(year, target, currentUser(req)?.username || '', new Date().toISOString());
    res.json({ year, target });
  });

  // Settling a finished year keeps its result as it is now; undoing it goes back to the ledger.
  router.post('/years/:year/settle', (req, res) => {
    const year = Number(req.params.year);
    if (!kpiYears().includes(year)) return res.status(400).json({ error: '没有这个年度的 KPI' });
    if (year >= currentPeriod().year) return res.status(400).json({ error: `${year} 年还没有结束，不能定格` });
    if (settledYear(year)) return res.status(409).json({ error: `${year} 年已经定格` });
    const data = { kpi: ledgerActuals(year, { kpiMode: '1' }), all: ledgerActuals(year, { kpiMode: '0' }) };
    db.prepare('INSERT INTO kpi_year_freeze (year, net_target, data, last_import_at, frozen_by, frozen_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(year, targetFor(year), JSON.stringify(data), lastImportAt(), currentUser(req)?.username || '', new Date().toISOString());
    res.status(201).json({ year });
  });

  router.delete('/years/:year/settle', (req, res) => {
    const year = Number(req.params.year);
    const result = db.prepare('DELETE FROM kpi_year_freeze WHERE year = ?').run(Number.isSafeInteger(year) ? year : 0);
    if (result.changes === 0) return res.status(404).json({ error: '这个年度没有定格' });
    res.json({ year });
  });

  // Moves several unfinished forecasts to one new month at once: all of them or none.
  router.post('/forecasts/carry-over', (req, res) => {
    const ids = [...new Set(Array.isArray(req.body?.ids) ? req.body.ids : [])];
    const year = Number(req.body?.year);
    const month = Number(req.body?.month);
    if (!ids.length || ids.length > maxCarryOver || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) return res.status(400).json({ error: '请选择要顺延的预计任务' });
    if (!isOpenMonth(year, month)) return res.status(400).json({ error: '预计月份只能选本月到明年年底' });
    const rows = ids.map((id) => forecastRow(id));
    if (rows.some((row) => !row || row.archived || row.remaining <= 0)) return res.status(409).json({ error: '有预计任务已经落地、归档或删除，请刷新后再试' });
    const now = new Date().toISOString();
    const username = currentUser(req)?.username || '';
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        if (row.year === year && row.month === month) continue;
        db.prepare('UPDATE kpi_forecast SET year = ?, month = ?, updated_at = ? WHERE id = ?').run(year, month, now, row.id);
        db.prepare('INSERT INTO kpi_forecast_progress (forecast_id, note, landed_count, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(row.id, `预计月份：${monthName(row.year, row.month)} → ${monthName(year, month)}（批量顺延）`, row.landed_count, username, now);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    res.json({ moved: rows.length });
  });

  // Group lookup for the forecast form: code or name, one row per group code. Groups with lines
  // come from the ledger; the full group list adds the ones that have none yet.
  router.get('/groups', (req, res) => {
    const keyword = String(req.query.q || '').trim();
    if (!keyword) return res.json([]);
    const rows = db.prepare(
      `SELECT group_code, COALESCE(group_name, '') AS group_name, COALESCE(manager_name, '') AS manager_name,
              COUNT(*) AS line_count, MAX(updated_at) AS latest
       FROM leased_line
       WHERE group_code IS NOT NULL AND group_code <> '' AND (group_code LIKE ? OR group_name LIKE ?)
       GROUP BY group_code, group_name, manager_name
       ORDER BY CASE WHEN group_code LIKE ? THEN 0 ELSE 1 END, group_code ASC, line_count DESC, latest DESC
       LIMIT 400`
    ).all(`%${keyword}%`, `%${keyword}%`, `${keyword}%`);
    const groups = [];
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.group_code)) continue;
      seen.add(row.group_code);
      // The same choice a saved forecast makes, so what the form shows is what gets kept.
      const chosen = ledgerGroup(row.group_code) || row;
      groups.push({ group_code: row.group_code, group_name: chosen.group_name, manager_name: chosen.manager_name, source: 'ledger' });
      if (groups.length >= groupMatchLimit) break;
    }
    const listed = db.prepare(
      `SELECT group_code, COALESCE(group_name, '') AS group_name, COALESCE(manager_name, '') AS manager_name
       FROM group_directory
       WHERE (group_code LIKE ? OR group_name LIKE ?) AND group_code NOT IN (SELECT group_code FROM leased_line WHERE group_code IS NOT NULL)
       ORDER BY CASE WHEN group_code = ? THEN 0 WHEN group_code LIKE ? THEN 1 ELSE 2 END, group_code ASC
       LIMIT ?`
    ).all(`%${keyword}%`, `%${keyword}%`, keyword, `${keyword}%`, groupMatchLimit);
    for (const row of listed) groups.push({ ...row, source: 'directory' });
    res.json(groups);
  });

  /**
   * Registers a forecast. `manager` fixes whose forecast it is (a fill link is one manager's);
   * without it the group's own manager is used. Returns the HTTP status and the JSON to answer with.
   */
  function createForecast(body = {}, username = '', manager = '') {
    const fail = (error) => ({ status: 400, json: { error } });
    const groupCode = String(body.group_code ?? '').trim();
    const productType = String(body.product_type ?? '').trim();
    const kind = body.kind ?? 'added';
    const year = body.year === undefined ? currentPeriod().year : Number(body.year);
    const month = Number(body.month);
    const lineCount = Number(body.line_count);
    const confidence = body.confidence ?? 'unrated';
    if (!forecastKinds.includes(kind)) return fail('预计类别只能是新增或销户');
    if (!groupCode) return fail('请填写集团编码');
    if (!productTypes.includes(productType)) return fail('请选择产品类型');
    if (!isOpenMonth(year, month)) return fail('预计月份只能选本月到明年年底');
    if (!Number.isSafeInteger(lineCount) || lineCount <= 0) return fail('预计条数须为正整数');
    if (!confidenceLevels.includes(confidence)) return fail('把握度不正确');

    // A group in the ledger keeps the ledger's name and manager; one only on the full group list
    // keeps the list's; any other group is entered by hand.
    const known = ledgerGroup(groupCode) || directoryGroup(groupCode);
    const groupName = known ? known.group_name : String(body.group_name ?? '').trim();
    const managerName = manager || (known ? known.manager_name : String(body.manager_name ?? '').trim());
    if (!groupName) return fail('台账和全量集团清单中都没有该集团，请填写集团名称');
    if (!managerName) return fail('台账和全量集团清单中都没有该集团，请填写客户经理');

    const now = new Date().toISOString();
    const result = db.prepare(
      `INSERT INTO kpi_forecast (year, month, kind, group_code, group_name, manager_name, product_type, line_count, landed, confidence, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    ).run(year, month, kind, groupCode, groupName, managerName, productType, lineCount, confidence, username, now, now);
    return { status: 201, json: db.prepare('SELECT * FROM kpi_forecast WHERE id = ?').get(Number(result.lastInsertRowid)) };
  }
  router.createForecast = createForecast;

  router.post('/forecasts', (req, res) => {
    const result = createForecast(req.body || {}, currentUser(req)?.username || '');
    res.status(result.status).json(result.json);
  });

  /** Closes a forecast: done lands whatever was left; dropped keeps what landed and needs a reason. */
  router.post('/forecasts/:id/archive', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '预计记录不正确' });
    const existing = db.prepare('SELECT * FROM kpi_forecast WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: '预计记录不存在' });
    if (existing.archive_status) return res.status(409).json({ error: '这条预计已经归档' });
    const status = String(req.body?.status ?? '');
    const reason = String(req.body?.reason ?? '').trim();
    const note = String(req.body?.note ?? '').trim();
    const reasons = archiveReasons[existing.kind] || archiveReasons.added;
    if (!archiveStatuses.includes(status)) return res.status(400).json({ error: '请选择已完结或未完结' });
    if (status === 'dropped' && !reasons.includes(reason)) return res.status(400).json({ error: '请选择未完结的原因' });
    if (status === 'dropped' && reason === '其他' && !note) return res.status(400).json({ error: '原因选“其他”时请填写说明' });
    if (note.length > maxArchiveNote) return res.status(400).json({ error: `说明不能超过 ${maxArchiveNote} 字` });
    const words = archiveWords[existing.kind] || archiveWords.added;
    const doneWord = existing.kind === 'cancelled' ? '已销户' : '已落地';
    // The final count can be given: done with fewer lines than forecast, or dropped after some
    // landed. Without one, done lands everything and dropped keeps what had landed.
    let landedCount = status === 'done' ? existing.line_count : existing.landed_count;
    const given = req.body?.landed_count;
    if (given !== undefined && given !== null && given !== '') {
      landedCount = Number(given);
      if (!Number.isSafeInteger(landedCount) || landedCount < 0 || landedCount > existing.line_count) {
        return res.status(400).json({ error: `最终${doneWord}条数须为 0–${existing.line_count} 的整数` });
      }
    }
    if (status === 'done' && landedCount === 0) return res.status(400).json({ error: `已完结至少要有 1 条${doneWord}；一条都没有请选未完结` });
    const parts = [`归档：${words[status]}`];
    if (status === 'dropped') parts.push(`原因：${reason}`);
    if (landedCount !== existing.landed_count) parts.push(`${doneWord} ${existing.landed_count} → ${landedCount}`);
    if (landedCount < existing.line_count) parts.push(`实际${doneWord.slice(1)} ${landedCount} 条（预计 ${existing.line_count} 条），其余 ${existing.line_count - landedCount} 条不再计入`);
    if (note) parts.push(note);
    const username = currentUser(req)?.username || '';
    saveProgress(id, {
      note: parts.join('；'),
      landedCount,
      lineCount: existing.line_count,
      username,
      alsoInTransaction: (at) => db.prepare(
        `UPDATE kpi_forecast SET archive_status = ?, archive_reason = ?, archive_note = ?, archived_at = ?, archived_by = ?, landed_before_archive = ? WHERE id = ?`
      ).run(status, status === 'dropped' ? reason : null, note || null, at, username, existing.landed_count, id)
    });
    res.json(forecastRow(id));
  });

  /** Reopens an archived forecast, with what had landed before it was closed. */
  router.post('/forecasts/:id/restore', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '预计记录不正确' });
    const existing = db.prepare('SELECT * FROM kpi_forecast WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: '预计记录不存在' });
    if (!existing.archive_status) return res.status(409).json({ error: '这条预计没有归档' });
    const words = archiveWords[existing.kind] || archiveWords.added;
    const landedCount = Math.min(existing.landed_before_archive ?? existing.landed_count, existing.line_count);
    saveProgress(id, {
      note: `取消归档（原为${words[existing.archive_status]}${existing.archive_reason ? `，${existing.archive_reason}` : ''}）`,
      landedCount,
      lineCount: existing.line_count,
      username: currentUser(req)?.username || '',
      alsoInTransaction: () => db.prepare(
        'UPDATE kpi_forecast SET archive_status = NULL, archive_reason = NULL, archive_note = NULL, archived_at = NULL, archived_by = NULL, landed_before_archive = NULL WHERE id = ?'
      ).run(id)
    });
    res.json(forecastRow(id));
  });

  router.patch('/forecasts/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '预计记录不正确' });
    const existing = db.prepare('SELECT * FROM kpi_forecast WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: '预计记录不存在' });
    if (existing.archive_status) return res.status(409).json({ error: '这条预计已经归档，请先取消归档再修改' });
    const body = req.body || {};
    let lineCount = existing.line_count;
    let landedCount = existing.landed_count;
    let note = '';
    let restoring = false;
    // Rating a forecast or moving its month leaves a line in its progress, like any other change.
    const notes = [];
    let confidence = existing.confidence || 'unrated';
    let year = existing.year;
    let month = existing.month;
    if (Object.hasOwn(body, 'confidence')) {
      if (!confidenceLevels.includes(body.confidence)) return res.status(400).json({ error: '把握度不正确' });
      if (body.confidence !== confidence) notes.push(`把握度：${confidenceNames(existing.kind)[confidence]} → ${confidenceNames(existing.kind)[body.confidence]}`);
      confidence = body.confidence;
    }
    if (Object.hasOwn(body, 'month')) {
      const nextYear = body.year === undefined ? existing.year : Number(body.year);
      const nextMonth = Number(body.month);
      if (nextYear !== existing.year || nextMonth !== existing.month) {
        if (!isOpenMonth(nextYear, nextMonth)) return res.status(400).json({ error: '预计月份只能选本月到明年年底' });
        notes.push(`预计月份：${monthName(existing.year, existing.month)} → ${monthName(nextYear, nextMonth)}`);
        year = nextYear;
        month = nextMonth;
      }
    }
    if (Object.hasOwn(body, 'line_count')) {
      lineCount = Number(body.line_count);
      if (!Number.isSafeInteger(lineCount) || lineCount <= 0) return res.status(400).json({ error: '预计条数须为正整数' });
      if (lineCount < landedCount) return res.status(400).json({ error: `已${existing.kind === 'cancelled' ? '销户' : '落地'} ${landedCount} 条，预计条数不能更少` });
      if (lineCount !== existing.line_count) notes.push(`预计条数：${existing.line_count} → ${lineCount}`);
    }
    let productType = existing.product_type;
    if (Object.hasOwn(body, 'product_type')) {
      const next = String(body.product_type ?? '').trim();
      if (!productTypes.includes(next)) return res.status(400).json({ error: '请选择产品类型' });
      if (next !== productType) notes.push(`产品类型：${productType} → ${next}`);
      productType = next;
    }
    // A forecast entered against the wrong group can be moved to the right one, as long as the
    // ledger or the full group list knows it; its name and manager follow the group.
    let group = { code: existing.group_code, name: existing.group_name, manager: existing.manager_name };
    if (Object.hasOwn(body, 'group_code')) {
      const code = String(body.group_code ?? '').trim();
      if (!code) return res.status(400).json({ error: '请填写集团编码' });
      if (code !== existing.group_code) {
        const known = ledgerGroup(code) || directoryGroup(code);
        if (!known) return res.status(400).json({ error: '台账和全量集团清单中都没有这个集团编码，不能改到这个集团' });
        notes.push(`集团：${existing.group_name}（${existing.group_code}）→ ${known.group_name}（${code}）`);
        if (known.manager_name && known.manager_name !== existing.manager_name) notes.push(`客户经理：${existing.manager_name} → ${known.manager_name}`);
        group = { code, name: known.group_name, manager: known.manager_name || existing.manager_name };
      }
    }
    // The one-click shortcut: everything landed, or back to all forecast. It leaves a trace too.
    if (Object.hasOwn(body, 'landed')) {
      if (typeof body.landed !== 'boolean') return res.status(400).json({ error: '落地状态不正确' });
      landedCount = body.landed ? lineCount : 0;
      restoring = !body.landed;
      const doneWord = existing.kind === 'cancelled' ? '全部销户' : '全部落地';
      if (landedCount !== existing.landed_count) note = body.landed ? `标记为${doneWord}` : '恢复为预计';
    }
    saveProgress(id, {
      note: [...notes, note].filter(Boolean).join('；'),
      landedCount,
      lineCount,
      username: currentUser(req)?.username || '',
      // Back to all forecast: lines confirmed for it are free to be suggested again.
      alsoInTransaction: () => {
        db.prepare('UPDATE kpi_forecast SET confidence = ?, year = ?, month = ?, product_type = ?, group_code = ?, group_name = ?, manager_name = ? WHERE id = ?')
          .run(confidence, year, month, productType, group.code, group.name, group.manager, id);
        // Lines suggested for the old group or product say nothing about the new ones.
        if (group.code !== existing.group_code || productType !== existing.product_type) {
          db.prepare("DELETE FROM kpi_forecast_match WHERE forecast_id = ? AND status = 'dismissed'").run(id);
        }
        if (restoring) db.prepare("DELETE FROM kpi_forecast_match WHERE forecast_id = ? AND status = 'confirmed'").run(id);
      }
    });
    res.json(forecastRow(id));
  });

  router.get('/forecasts/:id/progress', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '预计记录不正确' });
    const forecast = forecastRow(id);
    if (!forecast) return res.status(404).json({ error: '预计记录不存在' });
    const entries = db.prepare(
      'SELECT id, note, landed_count, created_by, created_at FROM kpi_forecast_progress WHERE forecast_id = ? ORDER BY id DESC'
    ).all(id);
    res.json({ forecast, entries, suggestions: suggestionsFor(forecast) });
  });

  // A person's answer to one suggestion. Only what is currently on offer can be answered.
  router.post('/forecasts/:id/matches', (req, res) => {
    const id = Number(req.params.id);
    const lineId = Number(req.body?.line_id);
    const action = req.body?.action;
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(lineId) || lineId <= 0) return res.status(400).json({ error: '记录不正确' });
    if (!['confirm', 'dismiss'].includes(action)) return res.status(400).json({ error: '操作不正确' });
    const forecast = forecastRow(id);
    if (!forecast) return res.status(404).json({ error: '预计记录不存在' });
    const line = suggestionsFor(forecast).find((item) => item.line_id === lineId);
    if (!line) return res.status(409).json({ error: '这条建议已经不存在，请刷新后再看' });
    const username = currentUser(req)?.username || '';
    const saveMatch = (status, at) => db.prepare(
      'INSERT INTO kpi_forecast_match (forecast_id, line_id, status, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, lineId, status, username, at);
    if (action === 'dismiss') {
      saveMatch('dismissed', new Date().toISOString());
    } else {
      const word = forecast.kind === 'cancelled' ? '销户' : '落地';
      saveProgress(id, {
        note: `确认${word} 1 条：${line.group_product_code}（${line.product_name}）`,
        landedCount: forecast.landed_count + 1,
        lineCount: forecast.line_count,
        username,
        alsoInTransaction: (at) => saveMatch('confirmed', at)
      });
    }
    res.json({ forecast: forecastRow(id), suggestions: suggestionsFor(forecastRow(id)) });
  });

  // The time is the server's own, so a phone with a wrong clock cannot misdate an update.
  function addProgress(id, body = {}, username = '') {
    const fail = (error, status = 400) => ({ status, json: { error } });
    if (!Number.isSafeInteger(id) || id <= 0) return fail('预计记录不正确');
    const existing = db.prepare('SELECT * FROM kpi_forecast WHERE id = ?').get(id);
    if (!existing) return fail('预计记录不存在', 404);
    if (existing.archive_status) return fail('这条预计已经归档，请先取消归档再更新进展', 409);
    const note = String(body.note ?? '').trim();
    if (!note) return fail('请填写进展说明');
    if (note.length > maxProgressNote) return fail(`进展说明不能超过 ${maxProgressNote} 字`);
    let landedCount = existing.landed_count;
    const given = body.landed_count;
    if (given !== undefined && given !== null && given !== '') {
      landedCount = Number(given);
      if (!Number.isSafeInteger(landedCount) || landedCount < 0 || landedCount > existing.line_count) {
        return fail(`已落地条数须为 0–${existing.line_count} 的整数`);
      }
    }
    saveProgress(id, { note, landedCount, lineCount: existing.line_count, username });
    return { status: 201, json: forecastRow(id) };
  }
  router.addProgress = addProgress;
  router.forecastsOf = (manager) => db.prepare(`${forecastSelect} WHERE f.manager_name = ? AND f.archive_status IS NULL ORDER BY f.year, f.month, f.id`).all(manager).map(withRemaining);
  router.openMonths = () => openForecastMonths(today());

  router.post('/forecasts/:id/progress', (req, res) => {
    const result = addProgress(Number(req.params.id), req.body || {}, currentUser(req)?.username || '');
    res.status(result.status).json(result.json);
  });

  router.delete('/forecasts/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '预计记录不正确' });
    const result = db.prepare('DELETE FROM kpi_forecast WHERE id = ?').run(id);
    if (result.changes === 0) return res.status(404).json({ error: '预计记录不存在' });
    res.json({ id });
  });

  return router;
}
