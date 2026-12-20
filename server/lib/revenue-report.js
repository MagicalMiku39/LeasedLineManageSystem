import { billableStatuses, cancelledStatuses } from './ledger-rules.js';
import { addCents, comparison, fail, money, netCents, previousMonth, productTaxRate, safeCents, share, toCents, validMonth } from './revenue-money.js';
import { ensureRevenueColumns, extensionRevenueRows, reportedExtensionPairs } from './extension-revenue.js';

const status = (line) => line.product_status_name ?? line.ledger_status ?? '';
const sum = (rows, key) => rows.reduce((total, row) => addCents(total, row[key]), 0);
const nullableSum = (rows, key) => rows.length ? sum(rows, key) : null;
const viewService = (row) => {
  const data = JSON.parse(row.data_json);
  return { ...data, id: row.id, version: row.version, grossAmount: money(data.grossCents), revenue: money(data.netCents),
    taxRate: 0.06, createdBy: row.created_by, updatedBy: row.updated_by, createdAt: row.created_at, updatedAt: row.updated_at };
};

/**
 * Whether a line was in service at the end of a month, read from the ledger as it is now: it
 * had started by then, and it is in service today or was cancelled only after that month. The
 * system keeps no month-end snapshots, so a line whose dates were changed later counts by its
 * new dates. A line in service with no start time counts as already open.
 */
export function inServiceAtMonthEnd(line, month) {
  const [year, number] = month.split('-').map(Number);
  const next = number === 12 ? `${year + 1}-01-01` : `${year}-${String(number + 1).padStart(2, '0')}-01`;
  const state = status(line);
  const cancelled = cancelledStatuses.includes(state);
  if (!cancelled && !billableStatuses.includes(state)) return false;
  if (line.start_time && String(line.start_time) >= next) return false;
  return !cancelled || (Boolean(line.status_time) && String(line.status_time) >= next);
}

/** 专线 ARPU: a month's line revenue over the lines in service at that month's end. */
export function arpuOf(lineCents, lineCount) {
  return lineCents === null || lineCents === undefined || !(lineCount > 0) ? null : money(Math.round(lineCents / lineCount));
}

export function estimateLine(line, month) {
  const billable = status(line) === '正常在用'
    || (['停机执行中', '停机'].includes(status(line)) && String(line.status_time || '').slice(0, 7) === month);
  const rate = productTaxRate(line.product_name);
  const monthly = toCents(Number(line.actual_monthly_fee) > 0 ? line.actual_monthly_fee : line.package_fee, '月资费', true);
  const oneTime = String(line.start_time || '').slice(0, 7) === month ? toCents(line.one_time_fee, '单次费用', true) : 0;
  const gross = billable ? addCents(monthly, oneTime) : 0;
  return { gross, net: rate === null ? null : netCents(gross, rate), rate, oneTime: billable ? oneTime : 0 };
}

const beijingMonth = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);

export function createRevenueQueries({ db, leasedLineSource, currentMonth = beijingMonth }) {
  const activeMonths = () => db.prepare('SELECT month, batch_id FROM revenue_batch_month WHERE active = 1 ORDER BY month DESC').all();
  let aggregateCache = { key: null, rows: [] };
  let managerCache = { key: null, rows: [] };
  function meta() {
    ensureRevenueColumns(db);
    const months = activeMonths();
    const key = JSON.stringify(months);
    if (managerCache.key !== key) managerCache = { key, rows: db.prepare(`SELECT DISTINCT r.manager_id AS id, r.manager_name AS name FROM revenue_source_row r
        JOIN revenue_batch_month b ON b.batch_id = r.batch_id AND b.month = r.month AND b.active = 1
        WHERE r.group_code <> '' ORDER BY name, id`).all() };
    return {
      months: months.map((row) => row.month),
      managers: managerCache.rows,
      batches: db.prepare(`SELECT b.id, b.file_name AS fileName, b.status, b.created_by AS createdBy,
        b.created_at AS createdAt, b.committed_at AS committedAt,
        (SELECT group_concat(month, ', ') FROM revenue_batch_month WHERE batch_id = b.id) AS months,
        (SELECT group_concat(month, ', ') FROM revenue_batch_month WHERE batch_id = b.id AND active = 1) AS activeMonths,
        (SELECT COUNT(*) FROM revenue_source_row WHERE batch_id = b.id) AS rowCount
        FROM revenue_batch b ORDER BY b.created_at DESC LIMIT 100`).all()
    };
  }

  /**
   * What the figures depend on besides the report rows: the ledger (lines and their dates), the
   * 延伸 projects and the registered services. When none of these changed, the work below is
   * reused instead of done again on every page load.
   */
  const hasTable = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  function dataVersion() {
    const stamp = (table, extra = '') => (hasTable(table) ? db.prepare(`SELECT COUNT(*) AS c, MAX(updated_at) AS m${extra} FROM ${table}`).get() : null);
    return [stamp('leased_line'), stamp('line_extension'), stamp('revenue_service', ', SUM(version) AS v, SUM(deleted) AS d')];
  }
  const baseCache = new Map();
  function cacheKey(query) {
    ensureRevenueColumns(db);
    const kpi = String(query.kpiMode ?? '1') !== '0' ? '1' : '0';
    return { kpi, months: activeMonths(), key: JSON.stringify([kpi, activeMonths(), dataVersion()]) };
  }

  function context(query) {
    const { kpi, months, key } = cacheKey(query);
    const month = query.month ? validMonth(query.month) : months[0]?.month ?? null;
    const cached = baseCache.get(kpi);
    if (cached?.key === key) return { ...cached.value, month };
    const value = build(months, query);
    baseCache.set(kpi, { key, value });
    return { ...value, month };
  }

  function build(months, query) {
    const batches = new Map(months.map((item) => [item.month, item.batch_id]));
    const services = db.prepare('SELECT * FROM revenue_service WHERE deleted = 0').all().map(viewService);
    // Committed source rows are immutable; active batch identities invalidate this cache.
    const cacheKey = JSON.stringify(months);
    if (aggregateCache.key !== cacheKey) aggregateCache = { key: cacheKey, rows: db.prepare(`SELECT r.month, r.group_code AS groupCode,
      r.group_name AS groupName, r.manager_id AS managerId, r.manager_name AS managerName,
      SUM(r.revenue) AS reportCents,
      SUM(CASE WHEN r.category = '专线' THEN r.revenue ELSE 0 END) AS lineCents
      FROM revenue_source_row r JOIN revenue_batch_month b ON b.batch_id = r.batch_id AND b.month = r.month AND b.active = 1
      WHERE r.group_code <> '' GROUP BY r.month, r.group_code`).all() };
    const aggregates = aggregateCache.rows.map((row) => ({ ...row,
        reportCents: safeCents(row.reportCents), lineCents: safeCents(row.lineCents), supplementCents: 0, needsReviewCount: 0 }));
    const indexed = new Map(aggregates.map((row) => [JSON.stringify([row.month, row.groupCode]), row]));
    for (const service of services) {
      const group = indexed.get(JSON.stringify([service.month, service.groupCode]));
      if (!group) continue;
      if (service.needsReview) group.needsReviewCount++;
      if (service.coverage === 'excluded' && service.confirmed && !service.needsReview && service.confirmedBatchId === batches.get(service.month)) {
        group.supplementCents = addCents(group.supplementCents, service.netCents);
      }
    }
    // 专线延伸服务 from 专线延伸台账 is filled in by hand, not imported with the report, so it counts
    // in no 集团收入 figure: the 延伸台账 keeps its own record. A group's detail still lists its
    // projects for reference. A group whose report already has a 延伸服务 row is marked so.
    const reportedExtensions = reportedExtensionPairs(db, months.map((item) => item.month));
    const extensions = extensionRevenueRows(db, months.map((item) => item.month)).map((item) => ({
      ...item, inReport: reportedExtensions.has(`${item.month}|${item.groupCode}`)
    }));
    for (const group of aggregates) group.totalCents = addCents(group.reportCents, group.supplementCents);
    const lineCounts = new Map(db.prepare(`SELECT group_code, COUNT(*) AS total,
      SUM(CASE WHEN COALESCE(product_status_name, ledger_status, '') = '正常在用' THEN 1 ELSE 0 END) AS active
      FROM ${leasedLineSource(query)} GROUP BY group_code`).all().map((row) => [row.group_code, row]));
    const matchedGroups = new Set(db.prepare("SELECT DISTINCT group_code FROM leased_line WHERE group_code <> ''").all().map((row) => row.group_code));
    // Lines in service at each month's end, per group, worked out once per month asked for.
    const dated = db.prepare(`SELECT group_code, product_status_name, ledger_status, start_time, status_time
      FROM ${leasedLineSource(query)} WHERE COALESCE(group_code, '') <> ''`).all();
    const monthEnds = new Map();
    const countsAt = (period) => {
      if (!monthEnds.has(period)) {
        const counts = new Map();
        for (const line of dated) if (inServiceAtMonthEnd(line, period)) counts.set(line.group_code, (counts.get(line.group_code) || 0) + 1);
        monthEnds.set(period, counts);
      }
      return monthEnds.get(period);
    };
    const linesAt = (period, groupCode) => countsAt(period).get(groupCode) || 0;
    // ARPU's lines: only the ten KPI products, whatever the KPI switch, and frozen once a month is
    // over and has its report, so later changes to the ledger leave past months as they were.
    const arpu = arpuLines(months.map((item) => item.month));
    // A set of groups' ARPU for a month: their line revenue together over their lines together,
    // plus the lines of groups in service that month's report leaves out (`absent`), which have no revenue.
    const arpuFor = (rows, period, absent = []) => {
      const lineCount = rows.reduce((total, row) => total + arpu.linesAt(period, row.groupCode), 0) + absent.reduce((total, row) => total + row.count, 0);
      return { monthEndLineCount: lineCount, arpu: rows.length ? arpuOf(sum(rows, 'lineCents'), lineCount) : null };
    };
    // Groups with lines in service at a month's end that the month's report does not list, each under
    // its ledger manager (and that manager's id in the reports, where the reports name them).
    const idByName = new Map(aggregates.filter((row) => row.managerName).map((row) => [row.managerName, row.managerId]));
    const absentAt = (period) => {
      const reported = new Set(aggregates.filter((row) => row.month === period).map((row) => row.groupCode));
      return [...arpu.groupsAt(period)].filter(([code]) => !reported.has(code))
        .map(([code, group]) => ({ groupCode: code, managerName: group.manager, managerId: idByName.get(group.manager) ?? null, count: group.count }));
    };
    return { months, batches, services, extensions, aggregates, indexed, lineCounts, matchedGroups, linesAt, arpu, arpuFor, absentAt };
  }

  /**
   * Month-end lines in service (正常在用, 停机执行中, 停机) of the ten KPI products, per group, with
   * the ledger's manager of each group. A month that has ended and has a report is written down the
   * first time it is needed and read back from then on; any other month is worked out from the ledger.
   */
  function arpuLines(reportMonths) {
    const thisMonth = currentMonth();
    const frozen = new Map();
    const readFrozen = (period) => db.prepare('SELECT group_code, manager_name, line_count FROM revenue_line_snapshot WHERE month = ?').all(period);
    const frozenMonths = new Set(db.prepare('SELECT month FROM revenue_line_snapshot_month').all().map((row) => row.month));
    let dated = null;
    const live = (period) => {
      dated ??= db.prepare(`SELECT group_code, manager_name, product_status_name, ledger_status, start_time, status_time
        FROM ${leasedLineSource({ kpiMode: '1' })} WHERE COALESCE(group_code, '') <> ''`).all();
      const groups = new Map();
      const managers = new Map();
      for (const line of dated) {
        const names = managers.get(line.group_code) || new Map();
        const name = String(line.manager_name ?? '').trim();
        if (name) names.set(name, (names.get(name) || 0) + 1);
        managers.set(line.group_code, names);
        if (inServiceAtMonthEnd(line, period)) groups.set(line.group_code, (groups.get(line.group_code) || 0) + 1);
      }
      const managerOf = (code) => [...(managers.get(code) || new Map()).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
      return [...groups].map(([code, count]) => ({ group_code: code, manager_name: managerOf(code), line_count: count }));
    };
    for (const period of reportMonths) {
      if (period >= thisMonth || frozenMonths.has(period)) continue;
      const rows = live(period);
      const at = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        // Another request may have written it in the meantime: the first one stands.
        if (!db.prepare('SELECT 1 FROM revenue_line_snapshot_month WHERE month = ?').get(period)) {
          const insert = db.prepare('INSERT INTO revenue_line_snapshot (month, group_code, manager_name, line_count) VALUES (?, ?, ?, ?)');
          for (const row of rows) insert.run(period, row.group_code, row.manager_name, row.line_count);
          db.prepare('INSERT INTO revenue_line_snapshot_month (month, line_total, created_at) VALUES (?, ?, ?)')
            .run(period, rows.reduce((total, row) => total + row.line_count, 0), at);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      frozenMonths.add(period);
    }
    const groupsAt = (period) => {
      if (!frozen.has(period)) {
        const rows = frozenMonths.has(period) ? readFrozen(period) : live(period);
        frozen.set(period, new Map(rows.map((row) => [row.group_code, { count: row.line_count, manager: row.manager_name }])));
      }
      return frozen.get(period);
    };
    return {
      groupsAt,
      linesAt: (period, code) => groupsAt(period).get(code)?.count || 0,
      totalAt: (period) => [...groupsAt(period).values()].reduce((total, row) => total + row.count, 0),
      frozenAt: (period) => frozenMonths.has(period)
    };
  }

  function groupView(group, ctx, month) {
    const before = ctx.indexed.get(JSON.stringify([previousMonth(month), group.groupCode]));
    return { groupCode: group.groupCode, groupName: group.groupName, managerId: group.managerId, managerName: group.managerName,
      reportRevenue: money(group.reportCents), totalRevenue: money(group.totalCents), lineRevenue: money(group.lineCents),
      supplementRevenue: money(group.supplementCents), lineShare: share(group.lineCents, group.totalCents),
      ...ctx.arpuFor([group], month),
      currentLineCount: ctx.lineCounts.get(group.groupCode)?.active ?? 0, currentTotalLineCount: ctx.lineCounts.get(group.groupCode)?.total ?? 0,
      matched: ctx.matchedGroups.has(group.groupCode), needsReviewCount: group.needsReviewCount, hasReport: true,
      managerChanged: Boolean(before && before.managerId !== group.managerId), previousManagerName: before?.managerName ?? null,
      ...comparison(group.totalCents, before?.totalCents ?? null) };
  }

  /**
   * 收入异动: groups whose 专线收入 points to trouble in a month, in three kinds —
   * decline: down by the threshold or more on the month before (default 30%);
   * noRevenue: lines in service at the month's end in the ledger, yet no 专线收入 in the report;
   * falling: down two months running.
   * Figures are the revenue page's own (report 专线 category); the line count follows the KPI switch.
   */
  function alerts(query = {}) {
    const ctx = context(query);
    const { month } = ctx;
    const percentGiven = Number(query.threshold ?? 30);
    const threshold = (Number.isFinite(percentGiven) ? Math.min(Math.max(percentGiven, 1), 100) : 30) / 100;
    const empty = { month, previousMonth: month ? previousMonth(month) : null, threshold: threshold * 100, hasPrevious: false, items: [], counts: { decline: 0, noRevenue: 0, falling: 0 } };
    if (!month || !ctx.batches.has(month)) return empty;
    const prior = previousMonth(month);
    const prior2 = previousMonth(prior);
    const at = (period, code) => ctx.indexed.get(JSON.stringify([period, code]));
    const lineOf = (period, code) => (ctx.batches.has(period) ? at(period, code)?.lineCents ?? 0 : null);

    // The ledger's name and manager for a group the report does not name this month.
    const ledger = new Map();
    for (const row of db.prepare(`SELECT group_code, group_name, manager_name, COUNT(*) AS n FROM ${leasedLineSource(query)}
      WHERE COALESCE(group_code, '') <> '' GROUP BY group_code, group_name, manager_name ORDER BY n DESC`).all()) {
      if (!ledger.has(row.group_code)) ledger.set(row.group_code, { name: row.group_name, manager: row.manager_name });
    }
    const idByName = new Map(ctx.aggregates.filter((row) => row.managerName).map((row) => [row.managerName, row.managerId]));
    const selected = String(query.managers ?? '').split('|').filter(Boolean);
    // Lines that should have billed all month: 正常在用 now and opened before the month began. A stopped
    // line bills nothing, and one opened during the month may not have billed yet.
    const billing = new Map(db.prepare(`SELECT group_code, COUNT(*) AS n FROM ${leasedLineSource(query)}
      WHERE COALESCE(product_status_name, ledger_status, '') = '正常在用' AND (start_time IS NULL OR start_time < ?) AND COALESCE(group_code, '') <> ''
      GROUP BY group_code`).all(`${month}-01`).map((row) => [row.group_code, row.n]));

    const codes = new Set([...ctx.aggregates.filter((row) => [month, prior].includes(row.month)).map((row) => row.groupCode), ...ledger.keys()]);
    const items = [];
    for (const code of codes) {
      const current = lineOf(month, code);
      const previous = lineOf(prior, code);
      const before = lineOf(prior2, code);
      const lines = ctx.linesAt(month, code);
      const kinds = [];
      if (previous !== null && previous > 0 && (current - previous) / previous <= -threshold) kinds.push('decline');
      const billingLines = billing.get(code) || 0;
      if (billingLines > 0 && current <= 0) kinds.push('noRevenue');
      if (before !== null && previous !== null && before > previous && previous > current) kinds.push('falling');
      if (!kinds.length) continue;
      const named = at(month, code) || at(prior, code) || at(prior2, code);
      const fromLedger = ledger.get(code);
      const managerName = named?.managerName ?? fromLedger?.manager ?? null;
      const managerId = named?.managerId ?? idByName.get(managerName) ?? null;
      if (selected.length && !selected.includes(managerId)) continue;
      items.push({
        groupCode: code, groupName: named?.groupName ?? fromLedger?.name ?? '', managerName, managerId, kinds,
        lineRevenue: money(current), previousLineRevenue: money(previous), beforeLineRevenue: money(before),
        change: previous === null ? null : money(addCents(current, -previous)),
        changeRate: previous > 0 ? (current - previous) / previous : null,
        monthEndLineCount: lines, billingLineCount: billingLines, inLedger: ctx.matchedGroups.has(code), inReport: Boolean(named)
      });
    }
    items.sort((a, b) => (a.change ?? 0) - (b.change ?? 0) || b.monthEndLineCount - a.monthEndLineCount || a.groupCode.localeCompare(b.groupCode));
    const count = (kind) => items.filter((item) => item.kinds.includes(kind)).length;
    return { ...empty, hasPrevious: ctx.batches.has(prior), items, counts: { decline: count('decline'), noRevenue: count('noRevenue'), falling: count('falling') } };
  }

  /**
   * A year's average 专线 ARPU: the average monthly 专线收入 over the average month-end lines in
   * service, across the months of that year with a revenue report (up to `through` when given).
   * Revenue is the report's 专线 category for all groups, with nothing added by hand; lines are the
   * ten KPI products whatever the KPI switch, frozen once a month is over. A month without a report
   * is left out of both and listed as missing. Managers: a group's revenue and lines go to its
   * manager in that month's report, or to its ledger manager when the report does not name it.
   */
  function yearArpu(query = {}) {
    const ctx = context({ kpiMode: '1' });
    const thisMonth = currentMonth();
    const year = /^\d{4}$/.test(String(query.year ?? '')) ? String(query.year) : thisMonth.slice(0, 4);
    const through = /^\d{4}-\d{2}$/.test(String(query.through ?? '')) && String(query.through).startsWith(`${year}-`) ? String(query.through) : null;
    const months = [...ctx.batches.keys()].filter((month) => month.startsWith(`${year}-`) && (!through || month <= through)).sort();
    // The months that should have a report by now: all of a past year, up to last month this year.
    const lastFull = year < thisMonth.slice(0, 4) ? 12 : year === thisMonth.slice(0, 4) ? Number(thisMonth.slice(5)) - 1 : 0;
    const lastExpected = through ? Number(through.slice(5)) : Math.max(lastFull, months.length ? Number(months.at(-1).slice(5)) : 0);
    const missingMonths = Array.from({ length: lastExpected }, (_, index) => `${year}-${String(index + 1).padStart(2, '0')}`)
      .filter((month) => !ctx.batches.has(month));

    const managers = new Map();
    const credit = (name, cents, lines) => {
      const key = name || '未填写客户经理';
      const entry = managers.get(key) || { name: key, cents: 0, lineMonths: 0 };
      entry.cents = addCents(entry.cents, cents);
      entry.lineMonths += lines;
      managers.set(key, entry);
    };
    const rows = months.map((month) => {
      const reported = ctx.aggregates.filter((row) => row.month === month);
      const lines = ctx.arpu.groupsAt(month);
      for (const row of reported) credit(row.managerName, row.lineCents, lines.get(row.groupCode)?.count || 0);
      const inReport = new Set(reported.map((row) => row.groupCode));
      for (const [code, group] of lines) if (!inReport.has(code)) credit(group.manager, 0, group.count);
      const lineCents = sum(reported, 'lineCents');
      const lineCount = ctx.arpu.totalAt(month);
      return { month, lineRevenue: money(lineCents), lineCount, arpu: arpuOf(lineCents, lineCount), frozen: ctx.arpu.frozenAt(month), lineCents };
    });
    const count = rows.length;
    const averages = (cents, lineMonths) => ({
      totalLineRevenue: count ? money(cents) : null,
      averageLineRevenue: count ? money(Math.round(cents / count)) : null,
      averageLineCount: count ? Math.round((lineMonths / count) * 10) / 10 : null,
      // 平均收入 / 平均条数 = 全年专线收入 / 各月条数之和.
      arpu: count ? arpuOf(cents, lineMonths) : null
    });
    return {
      year: Number(year), through, monthCount: count, missingMonths,
      ...averages(rows.reduce((total, row) => addCents(total, row.lineCents), 0), rows.reduce((total, row) => total + row.lineCount, 0)),
      months: rows.map(({ lineCents, ...row }) => row),
      managers: [...managers.values()].map((entry) => ({ name: entry.name, lineMonths: entry.lineMonths, ...averages(entry.cents, entry.lineMonths) }))
        .sort((a, b) => (b.totalLineRevenue ?? 0) - (a.totalLineRevenue ?? 0) || a.name.localeCompare(b.name))
    };
  }

  function summary(query = {}) {
    const ctx = context(query);
    const { month } = ctx;
    if (!month) return { month: null, previousMonth: null, summary: { totalRevenue: null, lineRevenue: null, supplementRevenue: 0,
      groupCount: 0, ungroupedRevenue: 0, previousRevenue: null, change: null, changeRate: null }, managers: [], groups: [], trend: [] };
    const selected = String(query.managers ?? '').split('|').filter(Boolean);
    const keyword = String(query.keyword ?? '').trim().toLocaleLowerCase();
    const inScope = (row) => (!selected.length || selected.includes(row.managerId))
      && (!keyword || `${row.groupCode} ${row.groupName}`.toLocaleLowerCase().includes(keyword));
    const current = ctx.aggregates.filter((row) => row.month === month && inScope(row));
    // ARPU counts every line in service, also in groups the report leaves out that month.
    const absentIn = (period) => ctx.absentAt(period).filter((row) => (!selected.length || selected.includes(row.managerId))
      && (!keyword || row.groupCode.toLocaleLowerCase().includes(keyword)));
    const absent = absentIn(month);
    const priorMonth = previousMonth(month);
    const prior = ctx.aggregates.filter((row) => row.month === priorMonth && inScope(row));
    const total = ctx.batches.has(month) ? sum(current, 'totalCents') : null;
    const previous = ctx.batches.has(priorMonth) && prior.length ? sum(prior, 'totalCents') : null;
    const managerIds = [...new Set(current.map((row) => row.managerId))];
    const managers = managerIds.map((id) => {
      const rows = current.filter((row) => row.managerId === id);
      const older = prior.filter((row) => row.managerId === id);
      const value = sum(rows, 'totalCents'), line = sum(rows, 'lineCents');
      return { id, name: rows[0].managerName || '未填写客户经理', groupCount: rows.length,
        totalRevenue: money(value), lineRevenue: money(line), supplementRevenue: money(sum(rows, 'supplementCents')),
        lineShare: share(line, value), ...ctx.arpuFor(rows, month, absent.filter((row) => row.managerId === id)), ...comparison(value, nullableSum(older, 'totalCents')) };
    });
    const ungrouped = db.prepare(`SELECT COALESCE(SUM(json_extract(r.data_json, '$.revenue')),0) AS total FROM revenue_source_row r
      JOIN revenue_batch_month b ON b.batch_id = r.batch_id AND b.month = r.month AND b.active = 1
      WHERE r.month = ? AND r.group_code = ''`).get(month).total;
    return { month, previousMonth: priorMonth,
      summary: { totalRevenue: money(total), reportRevenue: ctx.batches.has(month) ? money(sum(current, 'reportCents')) : null,
        lineRevenue: ctx.batches.has(month) ? money(sum(current, 'lineCents')) : null,
        supplementRevenue: money(sum(current, 'supplementCents')), groupCount: current.length,
        ...ctx.arpuFor(current, month, absent),
        ungroupedRevenue: money(ungrouped), ungroupedScope: '全报表', ...comparison(total, previous) },
      managers, groups: current.map((row) => groupView(row, ctx, month)),
      trend: ctx.months.map(({ month: period }) => {
        const scoped = ctx.aggregates.filter((row) => row.month === period && inScope(row));
        return { month: period, totalRevenue: money(nullableSum(scoped, 'totalCents')), lineRevenue: money(nullableSum(scoped, 'lineCents')), ...ctx.arpuFor(scoped, period, absentIn(period)) };
      }).reverse() };
  }

  function detail(code, query = {}) {
    const ctx = context(query);
    const { month } = ctx;
    if (!month) fail('尚无收入报表，请先导入');
    const history = ctx.aggregates.filter((row) => row.groupCode === code).sort((a, b) => a.month.localeCompare(b.month));
    if (!history.length) fail('集团不存在于有效收入报表');
    const current = ctx.indexed.get(JSON.stringify([month, code]));
    const group = current ? groupView(current, ctx, month) : { groupCode: code, groupName: history.at(-1).groupName,
      managerName: null, managerId: null, hasReport: false, totalRevenue: null, lineRevenue: null, reportRevenue: null,
      supplementRevenue: 0, lineShare: null, previousRevenue: null, change: null, changeRate: null,
      monthEndLineCount: ctx.arpu.linesAt(month, code), arpu: null,
      currentLineCount: ctx.lineCounts.get(code)?.active ?? 0, matched: ctx.matchedGroups.has(code) };
    const getRows = (period) => db.prepare(`SELECT r.id, r.data_json FROM revenue_source_row r
      JOIN revenue_batch_month b ON b.batch_id = r.batch_id AND b.month = r.month AND b.active = 1
      WHERE r.month = ? AND r.group_code = ? ORDER BY r.row_number`).all(period, code)
      .map((row) => ({ ...JSON.parse(row.data_json), id: row.id }));
    const rows = getRows(month), oldRows = getRows(previousMonth(month));
    const productsByKey = (items) => {
      const result = new Map();
      for (const row of items) {
        const key = JSON.stringify([row.productId, row.productName, row.category]);
        const entry = result.get(key) || { productId: row.productId, productName: row.productName, category: row.category, cents: 0 };
        entry.cents = addCents(entry.cents, row.revenue);
        result.set(key, entry);
      }
      return result;
    };
    const thisProducts = productsByKey(rows), oldProducts = productsByKey(oldRows);
    const products = [...new Set([...thisProducts.keys(), ...oldProducts.keys()])].map((key) => {
      const item = thisProducts.get(key), before = oldProducts.get(key);
      return { ...(item || before), revenue: money(item?.cents ?? null), ...comparison(item?.cents ?? null, before?.cents ?? null) };
    });
    const lines = db.prepare(`SELECT * FROM ${leasedLineSource(query)} WHERE group_code = ? ORDER BY group_product_code, id`).all(code);
    const estimates = lines.map((line) => estimateLine(line, month));
    const gross = sum(estimates, 'gross');
    const net = estimates.some((item) => item.net === null && item.gross !== 0) ? null : sum(estimates.map((item) => ({ net: item.net ?? 0 })), 'net');
    const services = ctx.services.filter((service) => service.groupCode === code && (service.month === month
      || (service.frequency === 'monthly' && service.month < month && (!service.endMonth || service.endMonth >= month))))
      .map((service) => ({ ...service, projected: service.month !== month }));
    const confirmedServices = services.filter((service) => !service.projected && service.confirmed && !service.needsReview
      && service.coverage !== 'pending' && service.confirmedBatchId === ctx.batches.get(month));
    const serviceNet = sum(confirmedServices, 'netCents');
    const includedServices = confirmedServices.filter((service) => service.coverage === 'included');
    const serviceScopeUnknown = includedServices.some((service) => !rows.some((row) => row.id === service.sourceRowId));
    const outsideLineServices = includedServices.filter((service) => rows.some((row) => row.id === service.sourceRowId && row.category !== '专线'));
    const includedOutsideLineNet = sum(outsideLineServices, 'netCents');
    const referenceDifference = current && net !== null && !serviceScopeUnknown
      ? addCents(current.lineCents, current.supplementCents, includedOutsideLineNet, -net, -serviceNet) : null;
    const tolerance = db.prepare('SELECT tolerance_cents FROM revenue_settings WHERE id = 1').get().tolerance_cents;
    const messages = ['缺少所选月份的历史台账快照，以下金额为当前台账推算。',
      '报表专线与台账产品映射尚未核验，参考差额不代表准确对账结果。'];
    if (String(query.kpiMode ?? '1') !== '0') messages.push('台账预计值仅包含 KPI 十类产品，报表专线收入保留完整分类，范围可能不同。');
    if (!ctx.matchedGroups.has(code)) messages.push('该集团尚未关联到当前专线台账。');
    if (!current) messages.push('该集团在所选月份无报表记录。');
    if (estimates.some((item) => item.oneTime !== 0)) messages.push('单次费用暂按所属产品税率除税；如存在独立税种，需要另行核验。');
    if (net === null) messages.push('部分台账产品名称为空，预计税后金额无法完整计算。');
    const adjustment = rows.reduce((value, row) => addCents(value, row.adjustment, -row.adjustmentTax), 0);
    if (adjustment !== 0) messages.push(`报表包含税后调账 ${money(adjustment)}，需纳入差额核验。`);
    const taxMismatchCount = rows.filter((row) => {
      const rate = productTaxRate(row.productName);
      return rate !== null && (Math.abs(addCents(row.gross, -netCents(row.gross, rate), -row.tax)) > tolerance
        || Math.abs(addCents(row.adjustment, -netCents(row.adjustment, rate), -row.adjustmentTax)) > tolerance);
    }).length;
    if (taxMismatchCount) messages.push(`${taxMismatchCount} 行实际税费与配置税率推算有差异，保留报表原值，请核验。`);
    if (services.some((service) => service.needsReview)) messages.push('报表已修订，已有延伸服务需重新核验是否包含。');
    if (serviceScopeUnknown) messages.push('已包含服务尚未关联报表源行，无法确定专线收入是否已覆盖该服务，参考差额暂不计算。');
    if (includedOutsideLineNet !== 0) messages.push(`核对时另计非专线报表分类中的已登记服务 ${money(includedOutsideLineNet)}；集团实际收入不重复增加。`);
    // The 延伸台账's own figure for this group and month, shown for reference only.
    const extensionNet = sum(ctx.extensions.filter((item) => item.groupCode === code && item.month === month && !item.inReport), 'netCents');
    if (extensionNet !== 0) messages.push(`专线延伸台账本月记有该集团的延伸服务 ${money(extensionNet).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 元（出账金额除税 6%），不计入集团收入，以延伸台账为准。`);
    if (referenceDifference > tolerance) messages.push('参考收入高于台账推算；核验产品范围、调账和资费后，可检查是否存在尚未登记的专线延伸服务。');
    if (referenceDifference !== null && referenceDifference < -tolerance) messages.push('参考收入低于台账推算，请核验减免、调账、状态时间或资费变化。');
    const extensions = ctx.extensions.filter((item) => item.groupCode === code && item.month === month)
      .map((item) => ({ id: item.id, lineType: item.lineType, grossAmount: money(item.grossCents), revenue: money(item.netCents), inReport: item.inReport }));
    return { group, products, lines, services, extensions,
      trend: ctx.months.slice().reverse().map(({ month: period }) => {
        const row = ctx.indexed.get(JSON.stringify([period, code]));
        return { month: period, totalRevenue: money(row?.totalCents ?? null), lineRevenue: money(row?.lineCents ?? null), managerName: row?.managerName ?? null,
          monthEndLineCount: ctx.arpu.linesAt(period, code), arpu: row ? arpuOf(row.lineCents, ctx.arpu.linesAt(period, code)) : null };
      }),
      sourceRows: rows.map((row) => ({ ...row, gross: money(row.gross), tax: money(row.tax), adjustment: money(row.adjustment),
        adjustmentTax: money(row.adjustmentTax), revenue: money(row.revenue) })),
      reconciliation: { status: 'insufficient', grossEstimate: money(gross), netEstimate: money(net),
        reportLineRevenue: group.lineRevenue, serviceNet: money(serviceNet), extensionNet: money(extensionNet), difference: null,
        referenceDifference: money(referenceDifference), tolerance: money(tolerance), messages,
        taxMismatchCount, adjustment: money(adjustment), projectedServiceNet: money(sum(services.filter((service) => service.projected), 'netCents')) },
      audit: db.prepare(`SELECT action, actor, created_at AS createdAt, entity_id AS entityId FROM revenue_audit
        WHERE entity_type = 'service' AND entity_id IN (SELECT id FROM revenue_service WHERE group_code = ?)
        ORDER BY id DESC LIMIT 100`).all(code) };
  }
  return { meta, summary, detail, alerts, yearArpu, cacheKey: (query = {}) => cacheKey(query).key };
}
