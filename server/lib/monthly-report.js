import { Router } from 'express';
import XLSX from './xlsx.js';
import { addedStatuses, cancelledStatuses, stoppedStatus } from './ledger-rules.js';
import { inServiceAtMonthEnd } from './revenue-report.js';
import { stoppedDays, warningLevel } from './warnings.js';
import { arrearsLevels } from './arrears.js';
import { bullet, documentBuffer, heading, paragraph, table, title } from './docx.js';

/**
 * 专线经营月报: one month's figures gathered once, then written out as a Word report to present
 * and an Excel workbook with every detail. It adds no figures of its own: counts follow the same
 * rules as the ledger and KPI pages, revenue and ARPU are the revenue page's, penetration is the
 * strategic page's, and everything follows the KPI switch. What only exists as it is today (the
 * warnings, penetration, forecasts) is labelled as such.
 */

const statusName = "COALESCE(product_status_name, ledger_status, '')";
const monthlyFee = 'CASE WHEN COALESCE(actual_monthly_fee, 0) > 0 THEN actual_monthly_fee ELSE COALESCE(package_fee, 0) END';
const marks = (values) => values.map(() => '?').join(', ');
const levelLabels = { cancel: '待销户（满 180 天）', red: '红色（150–179 天）', yellow: '黄色（90–149 天）', green: '绿色（90 天以内）' };

function beijingToday(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Months as the report says them: 2026-01…2026-06 and 2026-08 read "1–6、8 月".
function monthSpans(months) {
  const spans = [];
  for (const number of months.map((month) => Number(month.slice(5)))) {
    const last = spans.at(-1);
    if (last && number === last[1] + 1) last[1] = number;
    else spans.push([number, number]);
  }
  return spans.length ? `${spans.map(([from, to]) => (from === to ? from : `${from}–${to}`)).join('、')} 月` : '';
}

export function monthPeriod(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw Object.assign(new Error('月份格式应为 年-月'), { status: 400 });
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5, 7));
  const pad = (value) => String(value).padStart(2, '0');
  const next = number === 12 ? `${year + 1}-01` : `${year}-${pad(number + 1)}`;
  const previous = number === 1 ? `${year - 1}-12` : `${year}-${pad(number - 1)}`;
  const lastDay = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return { month, year, number, previous, monthStart: `${month}-01`, nextMonthStart: `${next}-01`, monthEnd: `${month}-${pad(lastDay)}`, yearStart: `${year}-01-01` };
}

// Money in 元 with separators; a missing figure is a dash, a real zero stays 0.00.
export const yuan = (value) => (value === null || value === undefined ? '—' : Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const percent = (value) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`);
const signed = (value) => (value > 0 ? `+${value}` : String(value));
const signedYuan = (value) => (value === null || value === undefined ? '—' : `${value > 0 ? '+' : ''}${yuan(value)}`);

export function createMonthlyReport({ db, leasedLineSource, kpi, revenue, strategic, arrears = null, now = () => new Date() }) {
  function lineCounts(source, from, to) {
    const count = (column, statuses) => db.prepare(
      `SELECT COUNT(*) AS n FROM ${source} WHERE ${column} >= ? AND ${column} < ? AND ${statusName} IN (${marks(statuses)})`
    ).get(from, to, ...statuses).n;
    const added = count('start_time', addedStatuses);
    const cancelled = count('status_time', cancelledStatuses);
    return { added, cancelled, net: added - cancelled };
  }

  /** Everything the report says about `month`, as plain data. */
  function collect(month, query = {}) {
    const period = monthPeriod(month);
    const kpiMode = String(query.kpiMode ?? '1') !== '0';
    const source = leasedLineSource({ kpiMode: kpiMode ? '1' : '0' });
    const today = beijingToday(now());
    const currentYear = Number(today.slice(0, 4));

    // 规模: the month, the month before, and the year up to the month's end.
    const thisMonth = lineCounts(source, period.monthStart, period.nextMonthStart);
    const lastMonth = lineCounts(source, monthPeriod(period.previous).monthStart, period.monthStart);
    // December's year figures are the year's result: once settled on the KPI page, that one is used.
    const settled = period.number === 12 ? kpi.settledYear?.(period.year, { kpiMode: kpiMode ? '1' : '0' }) ?? null : null;
    const settledOf = new Map((settled?.managers || []).map((row) => [row.manager_name, row]));
    const settledSum = (field) => settled.managers.reduce((sum, row) => sum + row[field], 0);
    const yearToDate = settled
      ? { added: settledSum('added'), cancelled: settledSum('cancelled'), net: settledSum('net') }
      : lineCounts(source, period.yearStart, period.nextMonthStart);
    const stopped = db.prepare(`SELECT COUNT(*) AS n FROM ${source} WHERE status_time >= ? AND status_time < ? AND ${statusName} = ?`)
      .get(period.monthStart, period.nextMonthStart, stoppedStatus).n;
    const dated = db.prepare(`SELECT product_status_name, ledger_status, start_time, status_time FROM ${source}`).all();
    const inService = dated.filter((line) => inServiceAtMonthEnd(line, month)).length;

    // KPI: the year's target against the year up to the month's end.
    const target = kpi.targetFor(period.year);
    const monthsLeft = 12 - period.number;
    const gap = target - yearToDate.net;
    const forecast = period.year === currentYear ? kpi.overview({ kpiMode: kpiMode ? '1' : '0' }).forecast : null;
    const kpiPart = {
      target, gap, monthsLeft,
      perMonth: gap > 0 && monthsLeft > 0 ? Math.ceil(gap / monthsLeft) : 0,
      completion: target > 0 ? yearToDate.net / target : null,
      expectedByNow: Math.round((target * period.number) / 12),
      forecast: forecast && { added: forecast.added, cancelled: forecast.cancelled, expectedNet: forecast.expectedNet }
    };

    // 客户经理: the month and the year, and ARPU from the revenue report where there is one.
    const arpu = revenue.arpu({ kpiMode: kpiMode ? '1' : '0' }, month);
    // 年度平均专线 ARPU from January to this month, as the KPI page works it out.
    const yearArpu = revenue.yearArpu({ year: String(period.year), through: month });
    const yearArpuOf = new Map(yearArpu.managers.map((row) => [row.name, row.arpu]));
    const managerLines = db.prepare(
      `SELECT COALESCE(NULLIF(manager_name, ''), '未填写') AS name,
        SUM(CASE WHEN start_time >= ? AND start_time < ? AND ${statusName} IN (${marks(addedStatuses)}) THEN 1 ELSE 0 END) AS monthAdded,
        SUM(CASE WHEN status_time >= ? AND status_time < ? AND ${statusName} IN (${marks(cancelledStatuses)}) THEN 1 ELSE 0 END) AS monthCancelled,
        SUM(CASE WHEN start_time >= ? AND start_time < ? AND ${statusName} IN (${marks(addedStatuses)}) THEN ${monthlyFee} ELSE 0 END)
          - SUM(CASE WHEN status_time >= ? AND status_time < ? AND ${statusName} IN (${marks(cancelledStatuses)}) THEN ${monthlyFee} ELSE 0 END) AS monthFeeNet,
        SUM(CASE WHEN start_time >= ? AND start_time < ? AND ${statusName} IN (${marks(addedStatuses)}) THEN 1 ELSE 0 END) AS yearAdded,
        SUM(CASE WHEN status_time >= ? AND status_time < ? AND ${statusName} IN (${marks(cancelledStatuses)}) THEN 1 ELSE 0 END) AS yearCancelled
       FROM ${source} GROUP BY 1`
    ).all(
      period.monthStart, period.nextMonthStart, ...addedStatuses,
      period.monthStart, period.nextMonthStart, ...cancelledStatuses,
      period.monthStart, period.nextMonthStart, ...addedStatuses,
      period.monthStart, period.nextMonthStart, ...cancelledStatuses,
      period.yearStart, period.nextMonthStart, ...addedStatuses,
      period.yearStart, period.nextMonthStart, ...cancelledStatuses
    );
    if (settled) {
      for (const row of managerLines) {
        row.yearAdded = settledOf.get(row.name)?.added ?? 0;
        row.yearCancelled = settledOf.get(row.name)?.cancelled ?? 0;
        settledOf.delete(row.name);
      }
      // A manager in the settled result whose lines have all moved to someone else since.
      for (const [name, row] of settledOf) managerLines.push({ name, monthAdded: 0, monthCancelled: 0, monthFeeNet: 0, yearAdded: row.added, yearCancelled: row.cancelled });
    }
    const managers = managerLines.map((row) => ({
      ...row,
      monthNet: row.monthAdded - row.monthCancelled,
      yearNet: row.yearAdded - row.yearCancelled,
      monthFeeNet: Math.round(row.monthFeeNet * 100) / 100,
      arpu: arpu.managers.get(row.name)?.arpu ?? null,
      yearArpu: yearArpu.monthCount ? yearArpuOf.get(row.name) ?? null : null
    })).filter((row) => row.monthAdded || row.monthCancelled || row.yearAdded || row.yearCancelled)
      .sort((a, b) => b.yearNet - a.yearNet || b.monthNet - a.monthNet || a.name.localeCompare(b.name, 'zh-CN'));

    // 集团收入: the revenue page's summary for the month, when its report has been imported.
    let revenuePart = null;
    if (revenue.months().includes(month)) {
      const summary = revenue.summary({ month, kpiMode: kpiMode ? '1' : '0' });
      const groups = summary.groups.map((group) => ({
        code: group.groupCode, name: group.groupName, manager: group.managerName,
        total: group.totalRevenue, line: group.lineRevenue, arpu: group.arpu,
        previous: group.previousRevenue, change: group.change, changeRate: group.changeRate
      }));
      revenuePart = {
        total: summary.summary.totalRevenue, line: summary.summary.lineRevenue, arpu: summary.summary.arpu,
        monthEndLineCount: summary.summary.monthEndLineCount, previous: summary.summary.previousRevenue,
        change: summary.summary.change, changeRate: summary.summary.changeRate, groupCount: summary.summary.groupCount,
        groups: groups.sort((a, b) => (b.total ?? 0) - (a.total ?? 0)),
        declines: groups.filter((group) => group.change !== null && group.change < 0).sort((a, b) => a.change - b.change).slice(0, 5),
        // 收入异动 as the revenue page shows it, at its default threshold of 30%.
        alerts: revenue.alerts({ month, kpiMode: kpiMode ? '1' : '0', threshold: 30 })
      };
    }

    // 欠费销户预警: the lines stopped with arrears today, their days counted to the month's end
    // (or to today, for the current month).
    const asOf = period.monthEnd < today ? period.monthEnd : today;
    const warningRows = db.prepare(
      `SELECT group_code, group_name, group_product_code, product_name, manager_name, status_time, total_arrears
       FROM ${source} WHERE product_status_name = '停机' AND total_arrears > 0`
    ).all().flatMap((row) => {
      const days = stoppedDays(row.status_time, asOf);
      return days === null ? [] : [{ ...row, days, level: warningLevel(days) }];
    }).sort((a, b) => b.days - a.days || b.total_arrears - a.total_arrears);
    const byLevel = Object.fromEntries(Object.keys(levelLabels).map((level) => {
      const rows = warningRows.filter((row) => row.level === level);
      return [level, { count: rows.length, arrears: Math.round(rows.reduce((sum, row) => sum + row.total_arrears, 0) * 100) / 100 }];
    }));

    // Detail of the month's added and cancelled lines.
    const detail = (column, statuses) => db.prepare(
      `SELECT group_code, group_name, group_product_code, group_user_name, product_name, bandwidth, manager_name, ${column} AS at, ${statusName} AS status, ${monthlyFee} AS fee
       FROM ${source} WHERE ${column} >= ? AND ${column} < ? AND ${statusName} IN (${marks(statuses)}) ORDER BY ${column}, id`
    ).all(period.monthStart, period.nextMonthStart, ...statuses);

    const lastImport = db.prepare("SELECT MAX(imported_at) AS at FROM import_batch WHERE status = 'finished'").get().at ?? null;
    const data = {
      month, period, kpiMode, today, lastImport, generatedAt: now().toISOString(),
      scale: { thisMonth, lastMonth, yearToDate, stopped, inService },
      kpi: kpiPart, managers, revenue: revenuePart, yearArpu,
      warnings: { asOf, rows: warningRows, byLevel, arrears: Math.round(warningRows.reduce((sum, row) => sum + row.total_arrears, 0) * 100) / 100 },
      // Lines in service that owe, as the ledger has them now.
      arrears: arrears && { asOf: arrears.asOf(), rows: arrears.rows({ kpiMode: kpiMode ? '1' : '0' }), summary: arrears.summary({ kpiMode: kpiMode ? '1' : '0' }) },
      strategic: strategic.summary({ kpiMode: kpiMode ? '1' : '0' }),
      added: detail('start_time', addedStatuses),
      cancelled: detail('status_time', cancelledStatuses)
    };
    data.highlights = highlights(data);
    return data;
  }

  const router = Router();
  router.get('/monthly', (req, res) => {
    try {
      const month = String(req.query.month || '');
      const data = collect(month, req.query);
      const format = req.query.format === 'docx' ? 'docx' : 'xlsx';
      const label = `专线经营月报-${month}${data.kpiMode ? '' : '-全部产品'}`;
      const buffer = format === 'docx' ? reportDocument(data) : reportWorkbook(data);
      res.setHeader('Content-Type', format === 'docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="monthly-report-${month}.${format}"; filename*=UTF-8''${encodeURIComponent(`${label}.${format}`)}`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(buffer);
    } catch (error) {
      res.status(error.status || 500).json({ error: error.status ? error.message : `月报生成失败：${error.message}` });
    }
  });
  router.collect = collect;
  return router;
}

/** The month's main points, in words, from the figures alone; nothing is said without data. */
export function highlights(data) {
  const { scale, kpi } = data;
  const points = [];
  points.push(`本月新增 ${scale.thisMonth.added} 条、销户 ${scale.thisMonth.cancelled} 条，净增 ${signed(scale.thisMonth.net)} 条（上月净增 ${signed(scale.lastMonth.net)} 条）；月底在用专线 ${scale.inService} 条。`);
  if (kpi.gap > 0) {
    points.push(`${data.period.year} 年累计净增 ${signed(scale.yearToDate.net)} 条，年度目标 ${kpi.target} 条，完成 ${percent(kpi.completion)}；还差 ${kpi.gap} 条${kpi.monthsLeft > 0 ? `，剩余 ${kpi.monthsLeft} 个月平均每月需净增 ${kpi.perMonth} 条` : ''}。`);
  } else {
    points.push(`${data.period.year} 年累计净增 ${signed(scale.yearToDate.net)} 条，已完成年度目标 ${kpi.target} 条${kpi.gap < 0 ? `，超出 ${-kpi.gap} 条` : ''}。`);
  }
  const lead = scale.yearToDate.net - kpi.expectedByNow;
  points.push(`按时间进度到本月底应完成 ${kpi.expectedByNow} 条，${lead >= 0 ? `领先 ${lead} 条` : `落后 ${-lead} 条`}。`);
  if (kpi.forecast) points.push(`已登记尚未落地的预计新增 ${kpi.forecast.added} 条、预计销户 ${kpi.forecast.cancelled} 条，全部落地后年度净增预计 ${signed(kpi.forecast.expectedNet)} 条（按生成报告时的登记）。`);
  const best = data.managers.filter((row) => row.monthNet > 0).sort((a, b) => b.monthNet - a.monthNet)[0];
  const worst = data.managers.filter((row) => row.monthCancelled > 0).sort((a, b) => b.monthCancelled - a.monthCancelled)[0];
  if (best || worst) points.push([best && `本月净增最多的是 ${best.name}（${signed(best.monthNet)} 条）`, worst && `销户最多的是 ${worst.name}（${worst.monthCancelled} 条）`].filter(Boolean).join('；') + '。');
  if (data.revenue) {
    const r = data.revenue;
    points.push(`集团信息化收入 ${yuan(r.total)} 元${r.change === null ? '' : `，较上月 ${signedYuan(r.change)} 元${r.changeRate === null ? '' : `（${r.changeRate > 0 ? '+' : ''}${percent(r.changeRate)}）`}`}；专线收入 ${yuan(r.line)} 元，专线 ARPU ${yuan(r.arpu)} 元。`);
    const a = r.alerts;
    if (a.items.length) points.push(`专线收入异动的集团 ${a.items.length} 个：环比下降 ${a.threshold}% 以上 ${a.counts.decline} 个、有在用专线但无专线收入 ${a.counts.noRevenue} 个、连续两个月下滑 ${a.counts.falling} 个。`);
    const drop = r.declines[0];
    if (drop) points.push(`收入下降最多的集团是 ${drop.name}（${signedYuan(drop.change)} 元${drop.changeRate === null ? '' : `，${percent(drop.changeRate)}`}）。`);
  } else {
    points.push(`${data.month} 的集团收入报表尚未导入，本报告不含收入和 ARPU。`);
  }
  const y = data.yearArpu;
  if (y.monthCount) points.push(`${y.year} 年截至本月平均专线 ARPU ${yuan(y.arpu)} 元（按 ${y.monthCount} 个月：月均专线收入 ${yuan(y.averageLineRevenue)} 元、月均存量专线 ${y.averageLineCount} 条）${y.missingMonths.length ? `；缺少 ${monthSpans(y.missingMonths)}的收入报表，未计入` : ''}。`);
  const warn = data.warnings;
  if (warn.rows.length) points.push(`停机且有欠费的专线 ${warn.rows.length} 条，合计欠费 ${yuan(warn.arrears)} 元；其中满 180 天待销户 ${warn.byLevel.cancel.count} 条。`);
  else points.push('目前没有停机且有欠费的专线。');
  if (data.arrears?.summary.lines) {
    const owing = data.arrears.summary;
    points.push(`仍在使用但已欠费的专线 ${owing.lines} 条，涉及 ${owing.groups} 个集团，合计欠费 ${yuan(owing.total)} 元；其中约合 3 个月及以上资费 ${owing.byLevel.m6 + owing.byLevel.m3} 条${owing.stopping ? `，正在执行停机 ${owing.stopping} 条` : ''}（按 ${data.arrears.asOf} 导入的台账）。`);
  }
  const s = data.strategic;
  if (s.total) points.push(`战客集团 ${s.total} 个，已渗透 ${s.penetrated} 个，渗透率 ${percent(s.penetrationRate)}；已流失 ${s.lost} 个，未渗透 ${s.untouched} 个（当前）。`);
  return points;
}

const scopeText = (data) => (data.kpiMode ? 'KPI 统计模式（十类 KPI 产品）' : '全部产品');

/** The Word report: the points first, then a few summary tables; the full lists are in Excel. */
export function reportDocument(data) {
  const [year, month] = [data.period.year, data.period.number];
  const parts = [
    title(`专线经营月报 · ${year} 年 ${month} 月`),
    paragraph(`统计范围：${scopeText(data)}　台账数据截至：${data.lastImport ? data.lastImport.slice(0, 10) : '—'}　生成日期：${data.today}`, { muted: true }),
    heading('一、本月要点'),
    ...data.highlights.map(bullet),
    heading('二、规模与 KPI'),
    table(
      [{ label: '指标' }, { label: '本月', align: 'right' }, { label: '上月', align: 'right' }, { label: `${year} 年累计`, align: 'right' }],
      [
        ['新增（条）', data.scale.thisMonth.added, data.scale.lastMonth.added, data.scale.yearToDate.added],
        ['销户（条）', data.scale.thisMonth.cancelled, data.scale.lastMonth.cancelled, data.scale.yearToDate.cancelled],
        ['净增（条）', signed(data.scale.thisMonth.net), signed(data.scale.lastMonth.net), signed(data.scale.yearToDate.net)]
      ].map((row) => row.map(String))
    ),
    table(
      [{ label: '年度目标（条）', align: 'right' }, { label: '完成率', align: 'right' }, { label: '还差（条）', align: 'right' }, { label: '每月需净增（条）', align: 'right' }, { label: '月底在用专线', align: 'right' }],
      [[String(data.kpi.target), percent(data.kpi.completion), String(Math.max(data.kpi.gap, 0)), String(data.kpi.perMonth), String(data.scale.inService)]]
    ),
    heading('三、客户经理'),
    data.managers.length
      ? table(
        [{ label: '客户经理', width: 0.16 }, { label: '本月新增', align: 'right', width: 0.11 }, { label: '本月销户', align: 'right', width: 0.11 }, { label: '本月净增', align: 'right', width: 0.11 }, { label: '年度净增', align: 'right', width: 0.11 }, { label: '本月 ARPU（元）', align: 'right', width: 0.2 }, { label: '年度 ARPU（元）', align: 'right', width: 0.2 }],
        data.managers.map((row) => [row.name, String(row.monthAdded), String(row.monthCancelled), signed(row.monthNet), signed(row.yearNet), yuan(row.arpu), yuan(row.yearArpu)])
      )
      : paragraph('本年度暂无新增或销户。', { muted: true }),
    heading('四、集团收入')
  ];
  if (data.revenue) {
    const r = data.revenue;
    parts.push(
      table(
        [{ label: '集团信息化收入（元）', align: 'right', width: 0.26 }, { label: '较上月（元）', align: 'right', width: 0.18 }, { label: '环比', align: 'right', width: 0.12 }, { label: '专线收入（元）', align: 'right', width: 0.22 }, { label: '专线 ARPU（元）', align: 'right', width: 0.22 }],
        [[yuan(r.total), signedYuan(r.change), percent(r.changeRate), yuan(r.line), yuan(r.arpu)]]
      ),
      heading('收入前十的集团', 2),
      table(
        [{ label: '集团', width: 0.42 }, { label: '客户经理', width: 0.14 }, { label: '本月收入（元）', align: 'right', width: 0.17 }, { label: '较上月（元）', align: 'right', width: 0.17 }, { label: '环比', align: 'right', width: 0.1 }],
        r.groups.slice(0, 10).map((group) => [group.name || group.code, group.manager || '—', yuan(group.total), signedYuan(group.change), percent(group.changeRate)])
      )
    );
    if (r.declines.length) {
      parts.push(heading('收入下降最多的集团', 2), table(
        [{ label: '集团', width: 0.42 }, { label: '客户经理', width: 0.14 }, { label: '本月收入（元）', align: 'right', width: 0.17 }, { label: '较上月（元）', align: 'right', width: 0.17 }, { label: '环比', align: 'right', width: 0.1 }],
        r.declines.map((group) => [group.name || group.code, group.manager || '—', yuan(group.total), signedYuan(group.change), percent(group.changeRate)])
      ));
    }
    if (r.alerts.items.length) {
      const kindText = { decline: '环比下降', noRevenue: '有线无收入', falling: '连续下滑' };
      parts.push(heading(`专线收入异动（${r.alerts.items.length} 个集团）`, 2), table(
        [{ label: '集团', width: 0.34 }, { label: '客户经理', width: 0.12 }, { label: '异动', width: 0.16 }, { label: '本月专线收入（元）', align: 'right', width: 0.21 }, { label: '较上月（元）', align: 'right', width: 0.17 }],
        r.alerts.items.slice(0, 10).map((item) => [item.groupName || item.groupCode, item.managerName || '—', item.kinds.map((key) => kindText[key]).join('、'), yuan(item.lineRevenue), signedYuan(item.change)])
      ));
      if (r.alerts.items.length > 10) parts.push(paragraph(`另有 ${r.alerts.items.length - 10} 个，见 Excel 月报“收入异动”表。`, { muted: true }));
    }
  } else {
    parts.push(paragraph(`${data.month} 的集团收入报表尚未导入。`, { muted: true }));
  }
  parts.push(
    heading('五、欠费销户预警'),
    paragraph(`停机且有欠费的专线，停机天数计算到 ${data.warnings.asOf}（按当前台账状态）。`, { muted: true }),
    table(
      [{ label: '等级' }, { label: '条数', align: 'right' }, { label: '欠费合计（元）', align: 'right' }],
      [...Object.entries(levelLabels).map(([level, label]) => [label, String(data.warnings.byLevel[level].count), yuan(data.warnings.byLevel[level].arrears)]),
        ['合计', String(data.warnings.rows.length), yuan(data.warnings.arrears)]]
    ),
    ...(data.arrears?.summary.lines ? [
      heading('在用专线欠费', 2),
      table(
        [{ label: '欠费约合' }, { label: '条数', align: 'right' }, { label: '欠费合计（元）', align: 'right' }],
        [...Object.entries(arrearsLevels).filter(([level]) => data.arrears.summary.byLevel[level] > 0).map(([level, label]) => [label, String(data.arrears.summary.byLevel[level]), yuan(data.arrears.rows.filter((row) => row.level === level).reduce((sum, row) => sum + row.total_arrears, 0))]),
          ['合计', String(data.arrears.summary.lines), yuan(data.arrears.summary.total)]]
      )
    ] : []),
    heading('六、战客专线渗透（当前）'),
    data.strategic.total
      ? table(
        [{ label: '战客集团', align: 'right' }, { label: '已渗透', align: 'right' }, { label: '已流失', align: 'right' }, { label: '未渗透', align: 'right' }, { label: '渗透率', align: 'right' }],
        [[String(data.strategic.total), String(data.strategic.penetrated), String(data.strategic.lost), String(data.strategic.untouched), percent(data.strategic.penetrationRate)]]
      )
      : paragraph('暂无战客集团。', { muted: true }),
    paragraph('口径：新增按开始时间、销户按状态时间归入月份，与台账和 KPI 达成页一致；收入为报表信息化收入，不含专线延伸台账；欠费预警、战客渗透和预计任务为生成报告时的状态。明细见同月的 Excel 月报。', { muted: true })
  );
  return documentBuffer(parts);
}

/** The Excel report: the same overview, then every list in full. */
export function reportWorkbook(data) {
  const book = XLSX.utils.book_new();
  const overview = [
    ['专线经营月报', `${data.period.year} 年 ${data.period.number} 月`],
    ['统计范围', scopeText(data)],
    ['台账数据截至', data.lastImport ? data.lastImport.slice(0, 10) : '—'],
    ['生成日期', data.today],
    [],
    ['本月要点'],
    ...data.highlights.map((point, index) => [`${index + 1}`, point]),
    [],
    ['指标', '本月', '上月', `${data.period.year} 年累计`],
    ['新增（条）', data.scale.thisMonth.added, data.scale.lastMonth.added, data.scale.yearToDate.added],
    ['销户（条）', data.scale.thisMonth.cancelled, data.scale.lastMonth.cancelled, data.scale.yearToDate.cancelled],
    ['净增（条）', data.scale.thisMonth.net, data.scale.lastMonth.net, data.scale.yearToDate.net],
    ['停机（条）', data.scale.stopped],
    ['月底在用专线（条）', data.scale.inService],
    [],
    ['年度目标（条）', data.kpi.target],
    ['完成率', data.kpi.completion === null ? '—' : Math.round(data.kpi.completion * 1000) / 10 + '%'],
    ['还差（条）', Math.max(data.kpi.gap, 0)],
    ['每月需净增（条）', data.kpi.perMonth]
  ];
  if (data.revenue) {
    overview.push([], ['集团信息化收入（元）', data.revenue.total], ['较上月（元）', data.revenue.change ?? '—'], ['专线收入（元）', data.revenue.line], ['专线 ARPU（元）', data.revenue.arpu ?? '—']);
  }
  if (data.yearArpu.monthCount) {
    const y = data.yearArpu;
    overview.push([], ['年度平均专线 ARPU（元）', y.arpu ?? '—'], ['计入月份', monthSpans(y.months.map((row) => row.month))], ['缺少报表的月份', y.missingMonths.length ? monthSpans(y.missingMonths) : '无'],
      ['月均专线收入（元）', y.averageLineRevenue], ['月均存量专线（条）', y.averageLineCount]);
  }
  const overviewSheet = XLSX.utils.aoa_to_sheet(overview);
  overviewSheet['!cols'] = [{ wch: 20 }, { wch: 90 }, { wch: 12 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(book, overviewSheet, '概览');

  const sheet = (rows, name, widths) => {
    const made = XLSX.utils.json_to_sheet(rows.length ? rows : [{ 说明: '没有记录' }]);
    if (widths) made['!cols'] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(book, made, name);
  };
  sheet(data.managers.map((row) => ({
    客户经理: row.name, 本月新增: row.monthAdded, 本月销户: row.monthCancelled, 本月净增: row.monthNet,
    本月月资费净增: row.monthFeeNet, 年度新增: row.yearAdded, 年度销户: row.yearCancelled, 年度净增: row.yearNet, 本月专线ARPU: row.arpu ?? '', 年度平均专线ARPU: row.yearArpu ?? ''
  })), '客户经理', [12, 10, 10, 10, 14, 10, 10, 10, 14, 16]);
  const lineRow = (row, timeLabel) => ({
    集团编码: row.group_code ?? '', 集团名称: row.group_name ?? '', 集团产品编码: row.group_product_code ?? '', 专线名称: row.group_user_name ?? '',
    产品名称: row.product_name ?? '', 带宽: row.bandwidth ?? '', 客户经理: row.manager_name ?? '', [timeLabel]: row.at ?? '', 状态: row.status ?? '', 月资费: row.fee ?? 0
  });
  sheet(data.added.map((row) => lineRow(row, '开始时间')), '本月新增', [14, 28, 16, 24, 14, 10, 10, 20, 12, 10]);
  sheet(data.cancelled.map((row) => lineRow(row, '状态时间')), '本月销户', [14, 28, 16, 24, 14, 10, 10, 20, 12, 10]);
  if (data.revenue) {
    sheet(data.revenue.groups.map((group) => ({
      集团编码: group.code, 集团名称: group.name ?? '', 客户经理: group.manager ?? '', 本月信息化收入: group.total ?? '',
      专线收入: group.line ?? '', 专线ARPU: group.arpu ?? '', 上月收入: group.previous ?? '', 较上月: group.change ?? '',
      环比: group.changeRate === null ? '' : Math.round(group.changeRate * 1000) / 10 + '%'
    })), '集团收入', [14, 28, 10, 14, 12, 12, 12, 12, 10]);
    const kindText = { decline: '环比下降', noRevenue: '有线无收入', falling: '连续下滑' };
    sheet(data.revenue.alerts.items.map((item) => ({
      集团编码: item.groupCode, 集团名称: item.groupName ?? '', 客户经理: item.managerName ?? '', 异动: item.kinds.map((key) => kindText[key]).join('、'),
      本月专线收入: item.lineRevenue ?? '', 上月专线收入: item.previousLineRevenue ?? '', 前月专线收入: item.beforeLineRevenue ?? '',
      较上月: item.change ?? '', 环比: item.changeRate === null ? '' : Math.round(item.changeRate * 1000) / 10 + '%', 整月正常在用专线: item.billingLineCount, 月底在用专线: item.monthEndLineCount
    })), '收入异动', [14, 28, 10, 18, 14, 14, 14, 12, 10, 12]);
  }
  sheet(data.warnings.rows.map((row) => ({
    集团编码: row.group_code ?? '', 集团名称: row.group_name ?? '', 集团产品编码: row.group_product_code ?? '', 产品名称: row.product_name ?? '',
    客户经理: row.manager_name ?? '', 状态时间: row.status_time ?? '', 停机天数: row.days, 预警等级: levelLabels[row.level], 总欠费: row.total_arrears
  })), '欠费预警', [14, 28, 16, 14, 10, 20, 10, 18, 10]);

  if (data.arrears) {
    sheet(data.arrears.rows.map((row) => ({
      集团编码: row.group_code ?? '', 集团名称: row.group_name ?? '', 集团产品编码: row.group_product_code ?? '', 产品名称: row.product_name ?? '',
      客户经理: row.manager_name ?? '', 状态: row.status, 总欠费: row.total_arrears, 月资费: row.monthly_fee || '', 约合月数: row.months ?? '',
      催缴: { remind: '已催缴', ignore: '忽略', unmarked: '待催缴' }[row.mark]
    })), '在用欠费', [14, 28, 16, 14, 10, 12, 12, 10, 10, 10]);
  }

  // Codes stay text, so leading zeros survive.
  for (const name of book.SheetNames) {
    const ws = book.Sheets[name];
    const header = XLSX.utils.sheet_to_json(ws, { header: 1 })[0] || [];
    for (const label of ['集团编码', '集团产品编码']) {
      const column = header.indexOf(label);
      if (column < 0) continue;
      const range = XLSX.utils.decode_range(ws['!ref']);
      for (let row = 1; row <= range.e.r; row += 1) {
        const cell = ws[XLSX.utils.encode_cell({ r: row, c: column })];
        if (cell) { cell.t = 's'; cell.v = String(cell.v); cell.z = '@'; }
      }
    }
  }
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}
