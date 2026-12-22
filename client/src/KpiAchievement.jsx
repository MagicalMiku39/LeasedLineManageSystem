import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Archive, ChevronDown, ChevronUp, ListChecks, Pencil, Plus, Search, Undo2, UsersRound } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import { InlineError } from './components/Feedback.jsx';
import KpiArchive from './KpiArchive.jsx';
import KpiForecastEdit from './KpiForecastEdit.jsx';
import KpiProgress from './KpiProgress.jsx';
import { KpiCarryOver, KpiYearSettle, KpiYearSwitch } from './KpiYearEnd.jsx';
import { confidenceName, confidenceOrder, forecastState, gapSteps, kpiManagerRows } from './kpiRows.js';
import { dataFreshness } from './ledgerChanges.js';
import { saveWorkbook } from './saveFile.js';
import { defaultManagers } from './ledger/config.js';
import { KpiTrendChart, PaceCompare, PolarityBar, SegmentBar, SegmentLegend } from './charts.jsx';
import { beijingMonth, beijingTime, displayMoney, netClass, signedNumber } from './utils.js';

const emptyForm = { kind: 'added', group_code: '', group_name: '', manager_name: '', product_type: '', line_count: '', month: '', confidence: '' };
const kindLabels = { added: '新增', cancelled: '销户' };
// A month choice is kept as "year-month"; next year's months are its reserve.
const monthKey = (item) => `${item.year}-${item.month}`;
const monthLabel = (item, thisYear) => (item.year === thisYear ? `${item.month}月` : `${item.year}年${item.month}月（明年储备）`);
// How an archived forecast ended, in a few words.
const archiveShort = { done: '已完结', dropped: '未完结' };

function percent(value, target) {
  if (!target) return '—';
  return `${((value / target) * 100).toFixed(1)}%`;
}

function gapText(gap) {
  return gap > 0 ? `还差 ${gap}` : gap < 0 ? `超出 ${-gap}` : '正好达成';
}

// Months as the page says them: 2026-01…2026-06 and 2026-08 read "1–6、8 月".
function monthSpans(months) {
  const numbers = months.map((month) => Number(month.slice(5)));
  const spans = [];
  for (const number of numbers) {
    const last = spans.at(-1);
    if (last && number === last[1] + 1) last[1] = number;
    else spans.push([number, number]);
  }
  return spans.length ? `${spans.map(([from, to]) => (from === to ? from : `${from}–${to}`)).join('、')} 月` : '';
}

// 年度平均专线 ARPU: the year's average monthly 专线收入 over its average month-end lines in service
// (ten KPI products), over the months with a revenue report. Each month is listed so it can be checked.
function YearArpu({ year, state, onRetry }) {
  const { data, loading, error } = state;
  return (
    <div className="kpi-arpu">
      <h4>年度平均专线 ARPU</h4>
      {error ? <InlineError message={error} onRetry={onRetry} />
        : loading && !data ? <p className="operations-rule">读取中…</p>
        : !data?.monthCount ? <p className="operations-rule">{year} 年还没有导入集团收入报表，暂无法计算。</p>
        : <>
          {data.missingMonths.length > 0 && <p className="kpi-arpu-missing" role="status">缺少 {monthSpans(data.missingMonths)}的收入报表，这几个月未计入。</p>}
          <div className="kpi-metrics kpi-arpu-metrics">
            <Metric label="年度平均 ARPU（元）" value={displayMoney(data.arpu)} note={`按 ${data.monthCount} 个月（${monthSpans(data.months.map((row) => row.month))}）`} />
            <Metric label="月均专线收入（元）" value={displayMoney(data.averageLineRevenue)} note={`合计 ${displayMoney(data.totalLineRevenue)}`} />
            <Metric label="月均存量专线（条）" value={data.averageLineCount.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} note="KPI 十类产品，月底正常在用、停机执行中、停机" />
          </div>
          <details className="kpi-arpu-months">
            <summary>按月明细</summary>
            <div className="table-scroll">
              <table className="data-table kpi-table">
                <thead><tr><th>月份</th><th className="num">专线收入（元）</th><th className="num">月底存量专线</th><th className="num">当月 ARPU（元）</th></tr></thead>
                <tbody>
                  {data.months.map((row) => <tr key={row.month}><td>{row.month}</td><td className="num">{displayMoney(row.lineRevenue)}</td><td className="num">{row.lineCount}</td><td className="num">{displayMoney(row.arpu)}</td></tr>)}
                </tbody>
              </table>
            </div>
          </details>
        </>}
    </div>
  );
}

function Metric({ label, value, className, note }) {
  return (
    <div className="kpi-metric">
      <span>{label}</span>
      <strong className={className}>{value}</strong>
      {note && <small>{note}</small>}
    </div>
  );
}

function useGroupMatches(keyword) {
  const [state, setState] = useState({ keyword: '', groups: [] });
  useEffect(() => {
    const term = keyword.trim();
    if (!term) {
      setState({ keyword: '', groups: [] });
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      requestJson(`/kpi/groups?${new URLSearchParams({ q: term })}`, { signal: controller.signal })
        .then((groups) => setState({ keyword: term, groups }))
        .catch((error) => { if (!isAbort(error)) setState({ keyword: term, groups: [] }); });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [keyword]);
  return state;
}

// What the forecast list can be narrowed to by state.
const listStates = [
  { key: '', label: '全部状态', test: () => true },
  { key: 'open', label: '未落地（含部分落地）', test: (row) => !row.landed },
  { key: 'overdue', label: '逾期', test: (row) => row.overdue },
  { key: 'landed', label: '已全部落地', test: (row) => row.landed }
];

export default function KpiAchievement({ ref, kpiMode, refreshToken, onOpenGroup, prefill }) {
  const [data, setData] = useState(null);
  // The year chosen on the page; null follows the calendar.
  const [chosenYear, setChosenYear] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [scope, setScope] = useState('defaults');
  const [form, setForm] = useState(emptyForm);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState(null);
  // The forecast being archived, and whether the archived list is open.
  const [archiving, setArchiving] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  const [targetDraft, setTargetDraft] = useState(null);
  const [targetError, setTargetError] = useState('');
  const [targetSaving, setTargetSaving] = useState(false);
  const [progressId, setProgressId] = useState(null);
  const [yearArpu, setYearArpu] = useState({ data: null, loading: true, error: '' });
  const [yearArpuRetry, setYearArpuRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    requestJson(`/kpi?${new URLSearchParams({ kpiMode: kpiMode ? '1' : '0', ...(chosenYear ? { year: chosenYear } : {}) })}`, { signal: controller.signal })
      .then((value) => {
        setData(value);
        setLoading(false);
      })
      .catch((err) => {
        if (isAbort(err)) return;
        setError(`KPI 数据加载失败：${err.message}`);
        setLoading(false);
      });
    return () => controller.abort();
  }, [kpiMode, refreshToken, revision, chosenYear]);

  // A finished year shows its result; next year is there to be set up ahead.
  const past = data?.phase === 'past';
  const ahead = data?.phase === 'next';

  // The year's average ARPU counts the ten KPI products whatever the KPI switch.
  const year = ahead ? null : data?.year;
  useEffect(() => {
    if (!year) {
      setYearArpu({ data: null, loading: false, error: '' });
      return undefined;
    }
    const controller = new AbortController();
    setYearArpu((current) => ({ data: current.data?.year === year ? current.data : null, loading: true, error: '' }));
    requestJson(`/revenue/year-arpu?${new URLSearchParams({ year })}`, { signal: controller.signal })
      .then((value) => setYearArpu({ data: value, loading: false, error: '' }))
      .catch((err) => { if (!isAbort(err)) setYearArpu({ data: null, loading: false, error: `年度 ARPU 读取失败：${err.message}` }); });
    return () => controller.abort();
  }, [year, refreshToken, revision, yearArpuRetry]);
  const managerArpu = useMemo(() => new Map((yearArpu.data?.managers || []).map((row) => [row.name, row])), [yearArpu.data]);

  const reload = () => setRevision((value) => value + 1);
  function chooseYear(next) {
    setTargetDraft(null);
    setTargetError('');
    setFormError('');
    setForm((current) => ({ ...current, month: '' }));
    setChosenYear(next === data?.thisYear ? null : next);
  }
  const forecasts = data?.forecasts || [];
  // What a finished year left open can no longer add to its result.
  const managerRows = useMemo(() => kpiManagerRows(data?.managers || [], past ? [] : forecasts, scope), [data, past, forecasts, scope]);
  const scopeTotal = useMemo(() => managerRows.reduce((sum, row) => ({
    added: sum.added + row.added,
    cancelled: sum.cancelled + row.cancelled,
    net: sum.net + row.net,
    forecastAdded: sum.forecastAdded + row.forecastAdded,
    forecastCancelled: sum.forecastCancelled + row.forecastCancelled,
    expectedNet: sum.expectedNet + row.expectedNet
  }), { added: 0, cancelled: 0, net: 0, forecastAdded: 0, forecastCancelled: 0, expectedNet: 0 }), [managerRows]);
  // The rows shown together: their revenue over their line-months, as each row's own figure is.
  const scopeArpu = useMemo(() => {
    const rows = managerRows.map((row) => managerArpu.get(row.manager_name)).filter(Boolean);
    const lineMonths = rows.reduce((sum, row) => sum + row.lineMonths, 0);
    return yearArpu.data?.monthCount && lineMonths > 0 ? Math.round((rows.reduce((sum, row) => sum + row.totalLineRevenue, 0) / lineMonths) * 100) / 100 : null;
  }, [managerRows, managerArpu, yearArpu.data]);

  // A group handed over from the prospect list: start a forecast of new lines for it.
  const formElement = useRef(null);
  const usedPrefill = useRef(null);
  useEffect(() => {
    if (!prefill?.groupCode || usedPrefill.current === prefill || !data) return;
    if (data.phase !== 'current') {
      setChosenYear(null);
      return;
    }
    usedPrefill.current = prefill;
    setForm({ ...emptyForm, group_code: prefill.groupCode });
    formElement.current?.scrollIntoView({ block: 'center' });
  }, [prefill, data]);

  const matches = useGroupMatches(form.group_code);
  const code = form.group_code.trim();
  const matched = matches.groups.find((group) => group.group_code === code) || null;
  // Only after the lookup for this exact code came back empty is the group treated as new.
  const unknownGroup = Boolean(code) && matches.keyword === code && !matched;
  const managerChoices = useMemo(
    // The 18 first, then every other manager the ledger or the full group list names.
    () => [...new Set([...defaultManagers, ...(data?.managerNames || []).filter((name) => !defaultManagers.includes(name)).sort((a, b) => a.localeCompare(b, 'zh-CN'))])],
    [data]
  );

  useImperativeHandle(ref, () => ({
    refresh: reload,
    exportData: async () => {
      if (loading || !data) return;
      try {
        const module = await import('xlsx');
        const XLSX = module.default || module;
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(managerRows.map((row) => ({
          客户经理: row.manager_name, 新增: row.added, 销户: row.cancelled, 净增: row.net,
          ...(past ? {} : { 预计新增: row.forecastAdded, 预计销户: row.forecastCancelled, 预计净增: row.expectedNet }),
          年度平均专线ARPU: managerArpu.get(row.manager_name)?.arpu ?? null
        }))), '客户经理净增');
        XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([...forecasts, ...(data.reserve || []), ...(data.archived || [])].map((row) => ({
          预计类别: kindLabels[row.kind], 月份: `${row.year}年${row.month}月`, 把握度: confidenceName(row.kind, row.confidence),
          集团编码: row.group_code, 集团名称: row.group_name, 客户经理: row.manager_name,
          产品类型: row.product_type, 条数: row.line_count, 已落地条数: row.landed_count,
          状态: row.archived
            ? `已归档 · ${data.archiveWords?.[row.kind]?.[row.archive_status] || archiveShort[row.archive_status]}${row.archive_reason ? ` · ${row.archive_reason}` : ''}${row.archive_note ? ` · ${row.archive_note}` : ''}`
            : row.year > data.year ? '明年储备' : row.overdue ? `逾期 · ${forecastState(row)}` : forecastState(row),
          最新进展: row.latest_note || '', 进展更新时间: row.latest_at ? beijingTime(row.latest_at) : ''
        })), { header: ['预计类别', '月份', '把握度', '集团编码', '集团名称', '客户经理', '产品类型', '条数', '已落地条数', '状态', '最新进展', '进展更新时间'] }), '预计新增与销户');
        await saveWorkbook(XLSX, book, `KPI达成-${data.year}.xlsx`);
      } catch (err) { setError(`导出失败：${err.message}`); }
    }
  }), [loading, data, managerRows, forecasts]);

  function updateForm(field, value) {
    setFormError('');
    setForm((current) => ({ ...current, [field]: value }));
  }

  async function addForecast(event) {
    event.preventDefault();
    setFormError('');
    // A new group's manager has to be someone the system knows, not a misspelling.
    if (unknownGroup && !managerChoices.includes(form.manager_name.trim())) {
      setFormError('请从列表中选择客户经理：台账和全量集团清单中没有这个名字');
      return;
    }
    setSaving(true);
    try {
      await requestJson('/kpi/forecasts', jsonBody('POST', {
        kind: form.kind,
        group_code: code,
        group_name: matched ? matched.group_name : form.group_name.trim(),
        manager_name: matched ? matched.manager_name : form.manager_name.trim(),
        product_type: form.product_type,
        line_count: Number(form.line_count),
        year: Number(form.month.split('-')[0]),
        month: Number(form.month.split('-')[1]),
        confidence: form.confidence
      }));
      setForm((current) => ({ ...emptyForm, kind: current.kind, product_type: current.product_type, month: current.month }));
      reload();
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  // The forecast whose edit form is open.
  const [editing, setEditing] = useState(null);

  async function changeForecast(row, request, action = '') {
    setBusyId(row.id);
    setError('');
    try {
      await requestJson(`/kpi/forecasts/${row.id}${action ? `/${action}` : ''}`, request);
      reload();
    } catch (err) {
      setError(`预计记录保存失败：${err.message}`);
    } finally {
      setBusyId(null);
    }
  }

  async function saveTarget(event) {
    event.preventDefault();
    setTargetError('');
    setTargetSaving(true);
    try {
      await requestJson('/kpi/target', jsonBody('PUT', { target: Number(targetDraft), year: data.year }));
      setTargetDraft(null);
      reload();
    } catch (err) {
      setTargetError(err.message);
    } finally {
      setTargetSaving(false);
    }
  }

  const suggestionTotal = forecasts.reduce((sum, row) => sum + (row.suggestions || 0), 0);
  const target = data?.target;
  const actual = data?.actual;
  const forecast = data?.forecast;
  const show = (value) => (loading || !data ? '—' : value);
  const gap = forecast ? target - forecast.expectedNet : 0;
  const monthNote = (field) => {
    const parts = Object.entries(forecast.byMonth).filter(([, value]) => value[field] > 0).map(([month, value]) => `${month}月 ${value[field]}`);
    return parts.length ? parts.join(' · ') : '暂无';
  };
  const kindLabel = kindLabels[form.kind];
  const currentMonth = past ? 12 : data?.currentMonth ?? Number(beijingMonth().slice(5, 7));
  const formMonths = (data?.months || []).filter((item) => !ahead || item.year === data.year);
  const leftover = (data?.leftover || []).filter((item) => item.year !== data.year);
  const reserve = data?.reserve || [];
  // Narrowing the list while filling in progress; the figures above always count every forecast.
  const [listSearch, setListSearch] = useState('');
  const [listManager, setListManager] = useState('');
  const [listState, setListState] = useState('');
  const listManagers = useMemo(
    () => [...new Set([...forecasts, ...reserve].map((row) => row.manager_name).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    [forecasts, reserve]
  );
  const filtering = Boolean(listSearch.trim() || listManager || listState);
  const shows = (row) => {
    const words = listSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const text = `${row.group_name} ${row.group_code} ${row.manager_name} ${row.product_type} ${row.latest_note || ''}`.toLowerCase();
    return (!listManager || row.manager_name === listManager)
      && listStates.find((item) => item.key === listState).test(row)
      && words.every((word) => text.includes(word));
  };
  const shownForecasts = filtering ? forecasts.filter(shows) : forecasts;
  const shownReserve = filtering ? reserve.filter(shows) : reserve;
  const archived = data?.archived || [];
  // The state filter is about open forecasts; search and manager narrow the archive too.
  const shownArchived = filtering ? archived.filter((row) => (!listManager || row.manager_name === listManager)
    && listSearch.trim().toLowerCase().split(/\s+/).filter(Boolean).every((word) => `${row.group_name} ${row.group_code} ${row.manager_name} ${row.product_type} ${row.archive_reason || ''} ${row.archive_note || ''}`.toLowerCase().includes(word))) : archived;
  // A manager who no longer has any forecast cannot stay selected.
  useEffect(() => {
    if (listManager && !listManagers.includes(listManager)) setListManager('');
  }, [listManager, listManagers]);
  const overdue = forecast?.overdue;
  // The gap closed step by step, surest forecasts first; and the same as one bar the target long.
  const steps = data ? gapSteps(actual.net, target, forecast.byConfidence) : [];
  const finalGap = steps.length ? steps[steps.length - 1].gap : 0;
  const bridge = data ? [
    { key: 'done', label: '已完成', value: Math.max(actual.net, 0), tone: 'tier-done' },
    ...steps.map((step) => ({ key: step.level, label: confidenceName('added', step.level), value: Math.max(step.net, 0), tone: `tier-${step.level}` })),
    { key: 'gap', label: '仍缺', value: Math.max(finalGap, 0), tone: 'tier-gap' }
  ] : [];
  const monthRows = useMemo(() => {
    let running = 0;
    return (data?.monthly || []).map((row) => {
      running += row.added - row.cancelled;
      return { ...row, net: row.added - row.cancelled, cumulative: running };
    });
  }, [data]);
  // One scale for every manager's bar, so lengths compare across rows.
  const polarityMax = Math.max(0, ...managerRows.map((row) => Math.max(row.added, row.cancelled)));

  // This year's forecasts and next year's reserve share one table layout.
  const forecastHead = (
    <thead>
      <tr>
        <th>类别</th>
        <th>月份</th>
        <th>把握度</th>
        <th>集团</th>
        <th>客户经理</th>
        <th>类型</th>
        <th className="num">条数</th>
        <th className="num">已落地</th>
        <th>最新进展</th>
        <th className="kpi-actions-cell">操作</th>
      </tr>
    </thead>
  );

  const forecastRow = (row) => (
    <tr
      key={row.id}
      className={`kpi-forecast-row${row.landed ? ' kpi-landed' : ''}${row.overdue ? ' kpi-overdue' : ''}`}
      tabIndex={0}
      title="查看和更新进展"
      onClick={() => setProgressId(row.id)}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          setProgressId(row.id);
        }
      }}
    >
      <td className={row.landed ? undefined : row.kind === 'cancelled' ? 'kpi-cancelled' : 'kpi-added'}>{kindLabels[row.kind]}</td>
      <td onClick={(event) => event.stopPropagation()}>
        <span className="kpi-month">
          {row.year === data.year ? `${row.month}月` : `${row.year}年${row.month}月`}
          {row.overdue && <span className="status-pill kpi-overdue-pill">逾期</span>}
        </span>
        {row.overdue && (
          <select
            className="kpi-inline-select"
            aria-label="改到新的月份"
            value=""
            disabled={busyId !== null}
            onChange={(event) => {
              const [year, month] = event.target.value.split('-').map(Number);
              changeForecast(row, jsonBody('PATCH', { year, month }));
            }}
          >
            <option value="">改到…</option>
            {data.months.map((item) => <option key={monthKey(item)} value={monthKey(item)}>{monthLabel(item, data.thisYear)}</option>)}
          </select>
        )}
      </td>
      <td onClick={(event) => event.stopPropagation()}>
        <select
          className={`kpi-inline-select${(row.confidence || 'unrated') === 'unrated' ? ' kpi-unrated' : ''}`}
          aria-label="把握度"
          value={row.confidence || 'unrated'}
          disabled={busyId !== null || row.landed}
          onChange={(event) => changeForecast(row, jsonBody('PATCH', { confidence: event.target.value }))}
        >
          {confidenceOrder.map((level) => <option key={level} value={level}>{confidenceName(row.kind, level)}</option>)}
        </select>
      </td>
      <td className="kpi-wrap kpi-group-cell">
        <strong>{row.group_name}</strong>
        <small>{onOpenGroup
          ? <button type="button" className="group-link" title="查看集团档案" onClick={(event) => { event.stopPropagation(); onOpenGroup(row.group_code); }}>{row.group_code} · 集团档案</button>
          : row.group_code}</small>
        {row.suggestions > 0 && <span className="status-pill kpi-suggestion-pill">可能已{row.kind === 'cancelled' ? '销户' : '落地'} {row.suggestions}</span>}
      </td>
      <td>{row.manager_name}</td>
      <td className="kpi-wrap kpi-type-cell">{row.product_type}</td>
      <td className="num">{row.line_count}</td>
      <td className="num">{row.landed_count}</td>
      <td className="kpi-wrap kpi-note-cell" title={row.latest_note || undefined}>
        <span className="kpi-note-text">{row.latest_note || '—'}</span>
        {row.latest_at && <small>{beijingTime(row.latest_at)}</small>}
      </td>
      <td className="kpi-actions-cell" onClick={(event) => event.stopPropagation()}>
        <div className="kpi-row-actions">
          <button type="button" disabled={busyId !== null} title="修改月份、条数、产品类型、把握度或集团" onClick={() => setEditing(row)}>
            <Pencil size={14} /> 修改
          </button>
          <button
            type="button"
            className={row.landed ? 'kpi-archive-ready' : undefined}
            disabled={busyId !== null}
            title={row.landed ? '已全部落地，可以归档为已完结' : '结束这条预计：已完结或未完结，不会删除'}
            onClick={() => setArchiving(row)}
          >
            <Archive size={14} /> 归档
          </button>
        </div>
      </td>
    </tr>
  );

  return (
    <>
      <section className="operations-heading">
        <div>
          <h2>KPI 达成</h2>
          <p className="operations-rule">
            {data ? `${data.year} 年度目标净增 ${target} 条 · ${dataFreshness(data.lastImportAt)}` : ''}
          </p>
        </div>
        {data && <KpiYearSwitch years={data.years} thisYear={data.thisYear} value={chosenYear ?? data.thisYear} onChange={chooseYear} />}
      </section>
      <InlineError message={error} onRetry={reload} />
      {!loading && leftover.map((item) => (
        <p key={item.year} className="kpi-leftover" role="status">
          <span className="status-pill kpi-overdue-pill">{item.year} 年遗留 {item.forecasts} 项</span>
          预计新增 {item.added} 条、预计销户 {item.cancelled} 条没有落地，不计入 {data.year} 年{item.suggestions > 0 ? `；其中 ${item.suggestions} 条导入后可能已落地，待确认` : ''}。
          <button type="button" onClick={() => chooseYear(item.year)}>去处理</button>
        </p>
      ))}

      <div className="kpi-columns">
        <section className="kpi-panel" aria-label="年度净增">
          <h3>年度净增</h3>
          <div className="kpi-metrics">
            {targetDraft === null ? (
              <div className="kpi-metric">
                <span className="kpi-target-label">
                  年度目标
                  {!data?.settled && (
                    <button type="button" className="text-button" disabled={!data || loading} title={`修改 ${data?.year ?? '本'} 年度目标`} onClick={() => { setTargetError(''); setTargetDraft(String(target)); }}>
                      <Pencil size={13} /> 修改
                    </button>
                  )}
                </span>
                <strong>{show(target)}</strong>
                {data && !loading && (data.targetSet ? target !== data.defaultTarget && <small>默认 {data.defaultTarget}</small> : <small>尚未设置，按默认值</small>)}
              </div>
            ) : (
              <form className="kpi-metric kpi-target-form" onSubmit={saveTarget}>
                <label>
                  <span>{data.year} 年度目标（净增条数）</span>
                  <input type="number" min="1" step="1" inputMode="numeric" value={targetDraft} onChange={(event) => setTargetDraft(event.target.value)} autoFocus required />
                </label>
                <div className="kpi-target-actions">
                  <button type="submit" className="primary" disabled={targetSaving}>{targetSaving ? '保存中…' : '保存'}</button>
                  <button type="button" disabled={targetSaving} onClick={() => { setTargetDraft(null); setTargetError(''); }}>取消</button>
                </div>
                {targetError && <small role="alert" className="operations-error">{targetError}</small>}
              </form>
            )}
            <Metric label="已新增" value={show(actual?.added)} className="kpi-added" />
            <Metric label="已销户" value={show(actual?.cancelled)} className="kpi-cancelled" />
            <Metric label="年度净增" value={show(signedNumber(actual?.net))} className={actual ? netClass(actual.net) : undefined} note={actual ? `完成 ${percent(actual.net, target)}` : undefined} />
          </div>

          {data?.pace && !loading && (
            <div className="kpi-pace">
              <h4>时间进度对比</h4>
              <PaceCompare pace={data.pace} value={actual.net} target={target} />
            </div>
          )}
          {data && !ahead && <YearArpu year={data.year} state={yearArpu} onRetry={() => setYearArpuRetry((value) => value + 1)} />}
        </section>

        {past ? <KpiYearSettle key={data.year} data={data} disabled={loading} onChanged={reload} /> : <section className="kpi-panel" aria-label="预计达成">
          <h3>预计达成</h3>
          <div className="kpi-metrics">
            <Metric label="当前净增" value={show(signedNumber(actual?.net))} className={actual ? netClass(actual.net) : undefined} />
            <Metric label="预计新增" value={show(forecast?.added)} className="kpi-added" note={forecast ? monthNote('added') : undefined} />
            <Metric label="预计销户" value={show(forecast?.cancelled)} className="kpi-cancelled" note={forecast ? monthNote('cancelled') : undefined} />
            <Metric label="预计年度净增" value={show(signedNumber(forecast?.expectedNet))} className={forecast ? netClass(forecast.expectedNet) : undefined} />
            <Metric
              label="预计完成率"
              value={show(percent(forecast?.expectedNet, target))}
              note={forecast ? (gap > 0 ? `距目标还差 ${gap} 条` : `超出目标 ${-gap} 条`) : undefined}
            />
          </div>
          {data && !loading && (
            <div className="kpi-bridge">
              <div className="kpi-bridge-head">
                <h4>缺口测算</h4>
                <span>整条为目标 {target}；预计按把握度从高到低累加，每档为预计新增减预计销户</span>
              </div>
              <SegmentBar label="缺口测算" segments={bridge} printValues />
              <SegmentLegend segments={bridge} />
              <div className="table-scroll kpi-steps">
                <table className="data-table kpi-table">
                  <thead>
                    <tr><th>累加到</th><th className="num kpi-step-detail">预计新增</th><th className="num kpi-step-detail">预计销户</th><th className="num">预计年度净增</th><th className="num">距目标</th></tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>只算已完成</td><td className="num kpi-step-detail">—</td><td className="num kpi-step-detail">—</td>
                      <td className="num">{actual.net}</td>
                      <td className={`num ${target - actual.net > 0 ? 'net-negative' : 'net-positive'}`}>{gapText(target - actual.net)}</td>
                    </tr>
                    {steps.map((step) => (
                      <tr key={step.level}>
                        <td>+ {confidenceName('added', step.level)}{step.level !== 'unrated' && <small className="kpi-step-alt"> / {confidenceName('cancelled', step.level)}</small>}</td>
                        <td className="num kpi-added kpi-step-detail">{step.added}</td>
                        <td className="num kpi-cancelled kpi-step-detail">{step.cancelled}</td>
                        <td className="num">{step.expected}</td>
                        <td className={`num ${step.gap > 0 ? 'net-negative' : 'net-positive'}`}>{gapText(step.gap)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>}
      </div>

      {data?.monthly && !loading && !ahead && (
        <section className="kpi-panel kpi-wide" aria-label="年度走势">
          <div className="kpi-trend">
            <h3>年度走势</h3>
            <KpiTrendChart monthly={data.monthly} currentMonth={currentMonth} target={target} forecastByMonth={past ? {} : forecast.byMonth} />
            <details className="chart-table">
              <summary>查看每月数字</summary>
              <div className="table-scroll">
                <table className="data-table kpi-table">
                  <thead>
                    <tr><th>月份</th><th className="num">新增</th><th className="num">销户</th><th className="num">当月净增</th><th className="num">累计净增</th><th className="num">目标进度</th></tr>
                  </thead>
                  <tbody>
                    {monthRows.map((row) => (
                      <tr key={row.month}>
                        <td>{row.month} 月</td>
                        <td className="num kpi-added">{row.added}</td>
                        <td className="num kpi-cancelled">{row.cancelled}</td>
                        <td className={`num ${netClass(row.net)}`}>{signedNumber(row.net)}</td>
                        <td className="num">{row.month <= currentMonth ? row.cumulative : '—'}</td>
                        <td className="num">{Math.round((target * row.month) / 12)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        </section>
      )}

      <section className="kpi-panel kpi-wide" aria-label="客户经理净增">
        <div className="kpi-table-head">
          <h3>客户经理净增</h3>
          <div className="scope-actions" role="group" aria-label="客户经理范围">
            <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
              <UsersRound size={15} /> 查看全部客户经理
            </button>
            <button type="button" aria-pressed={scope === 'defaults'} onClick={() => setScope('defaults')}>
              <ListChecks size={15} /> 指定18位客户经理
            </button>
          </div>
        </div>
        <div className="table-scroll kpi-table-scroll">
          <table className="data-table kpi-table">
            <thead>
              <tr>
                <th>客户经理</th>
                <th className="num">新增</th>
                <th className="num">销户</th>
                <th className="num">净增</th>
                <th className="kpi-polarity-head"><span className="kpi-polarity-key"><i className="kpi-key-cancelled" />销户 · 新增<i className="kpi-key-added" /></span></th>
                {!past && <th className="num">预计新增</th>}
                {!past && <th className="num">预计销户</th>}
                {!past && <th className="num">预计净增</th>}
                <th className="num" title="本年度已导入收入报表月份的专线收入 ÷ 各月月底存量专线（KPI 十类产品）">年度 ARPU（元）</th>
              </tr>
            </thead>
            <tbody>
              {!loading && data && managerRows.map((row) => (
                <tr key={row.manager_name}>
                  <td>{row.manager_name}</td>
                  <td className="num kpi-added">{row.added}</td>
                  <td className="num kpi-cancelled">{row.cancelled}</td>
                  <td className={`num ${netClass(row.net)}`}><strong>{signedNumber(row.net)}</strong></td>
                  <td className="kpi-polarity-cell"><PolarityBar added={row.added} cancelled={row.cancelled} max={polarityMax} /></td>
                  {!past && <td className="num">{row.forecastAdded}</td>}
                  {!past && <td className="num">{row.forecastCancelled}</td>}
                  {!past && <td className={`num ${netClass(row.expectedNet)}`}>{signedNumber(row.expectedNet)}</td>}
                  <td className="num">{yearArpu.data?.monthCount ? displayMoney(managerArpu.get(row.manager_name)?.arpu) : '—'}</td>
                </tr>
              ))}
              {(loading || !data || managerRows.length === 0) && (
                <tr className="state-row">
                  <td colSpan={past ? 6 : 9} className="empty">{loading ? '正在统计…' : error ? '加载失败，请重试' : '本年度暂无新增或销户'}</td>
                </tr>
              )}
            </tbody>
            {!loading && data && managerRows.length > 0 && (
              <tfoot>
                <tr>
                  <td>{scope === 'defaults' ? '18 人合计' : '合计'}</td>
                  <td className="num">{scopeTotal.added}</td>
                  <td className="num">{scopeTotal.cancelled}</td>
                  <td className={`num ${netClass(scopeTotal.net)}`}>{signedNumber(scopeTotal.net)}</td>
                  <td />
                  {!past && <td className="num">{scopeTotal.forecastAdded}</td>}
                  {!past && <td className="num">{scopeTotal.forecastCancelled}</td>}
                  {!past && <td className={`num ${netClass(scopeTotal.expectedNet)}`}>{signedNumber(scopeTotal.expectedNet)}</td>}
                  <td className="num">{displayMoney(scopeArpu)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </section>

      <section className="kpi-panel kpi-wide" aria-label="预计任务">
        <h3>预计任务</h3>
        {!past && <form className="kpi-form" ref={formElement} onSubmit={addForecast}>
          <h4>填写预计新增或销户</h4>
          <div className="scope-actions kpi-kind" role="group" aria-label="预计类别">
            {Object.entries(kindLabels).map(([kind, label]) => (
              <button key={kind} type="button" aria-pressed={form.kind === kind} onClick={() => updateForm('kind', kind)}>预计{label}</button>
            ))}
          </div>
          <label>
            集团编码
            <input
              list="kpi-group-options"
              value={form.group_code}
              placeholder="输入编码或名称查找"
              autoComplete="off"
              onChange={(event) => updateForm('group_code', event.target.value)}
              required
            />
            <datalist id="kpi-group-options">
              {matches.groups.map((group) => (
                <option key={group.group_code} value={group.group_code}>{`${group.group_name} · ${group.manager_name || '未填写'}${group.source === 'directory' ? ' · 未开通专线' : ''}`}</option>
              ))}
            </datalist>
          </label>
          <label>
            集团名称
            <input
              value={matched ? matched.group_name : form.group_name}
              readOnly={!unknownGroup}
              placeholder={unknownGroup ? '新集团，请填写名称' : '选中集团编码后自动带出'}
              onChange={(event) => updateForm('group_name', event.target.value)}
              required={unknownGroup}
            />
          </label>
          <label>
            客户经理
            {unknownGroup ? (
              <>
                <input
                  list="kpi-manager-options"
                  value={form.manager_name}
                  placeholder={`输入姓名查找，共 ${managerChoices.length} 位`}
                  autoComplete="off"
                  onChange={(event) => updateForm('manager_name', event.target.value)}
                  required
                />
                <datalist id="kpi-manager-options">
                  {managerChoices.map((name) => <option key={name} value={name} />)}
                </datalist>
              </>
            ) : (
              <input value={matched ? matched.manager_name || '未填写' : ''} readOnly placeholder="选中集团编码后自动带出" />
            )}
          </label>
          <label>
            预计{kindLabel}类型
            <select value={form.product_type} onChange={(event) => updateForm('product_type', event.target.value)} required>
              <option value="">选择产品类型</option>
              {(data?.productTypes || []).map((type) => <option key={type} value={type}>{type}</option>)}
            </select>
          </label>
          <label>
            预计{kindLabel}条数
            <input type="number" min="1" step="1" inputMode="numeric" value={form.line_count} onChange={(event) => updateForm('line_count', event.target.value)} required />
          </label>
          <label>
            预计{kindLabel}月份
            <select value={form.month} onChange={(event) => updateForm('month', event.target.value)} required>
              <option value="">选择月份</option>
              {formMonths.map((item) => <option key={monthKey(item)} value={monthKey(item)}>{ahead ? `${item.month}月` : monthLabel(item, data.thisYear)}</option>)}
            </select>
          </label>
          <label>
            把握度
            <select value={form.confidence} onChange={(event) => updateForm('confidence', event.target.value)} required>
              <option value="">选择把握度</option>
              {confidenceOrder.filter((level) => level !== 'unrated').map((level) => <option key={level} value={level}>{confidenceName(form.kind, level)}</option>)}
            </select>
          </label>
          {matched?.source === 'directory' && <p className="kpi-form-hint">该集团来自全量集团清单，台账中还没有它的专线；名称和客户经理取自清单。</p>}
          {unknownGroup && <p className="kpi-form-hint">台账和全量集团清单中都没有该集团编码，按新集团登记，请手动填写名称并选择客户经理。</p>}
          {formError && <p role="alert" className="operations-error kpi-form-hint">{formError}</p>}
          <div className="kpi-form-actions">
            <button type="submit" className="primary" disabled={saving || !data || (Boolean(code) && !matched && !unknownGroup)}>
              <Plus size={16} /> {saving ? '保存中…' : `添加预计${kindLabel}`}
            </button>
          </div>
        </form>}

        {overdue?.forecasts > 0 && (
          <p className="kpi-overdue-note" role="status">
            <span className="status-pill kpi-overdue-pill">逾期 {overdue.forecasts}</span>
            这些预计的月份已过，还有新增 {overdue.added} 条、销户 {overdue.cancelled} 条没有落地。请更新进展、确认落地，或在“月份”里改到新的月份。
          </p>
        )}
        {!loading && forecasts.length + reserve.length > 0 && (
          <div className="kpi-list-filters" role="search" aria-label="筛选预计任务">
            <label className="kpi-list-search">
              <Search size={16} aria-hidden="true" />
              <input aria-label="搜索预计任务" placeholder="集团名称、集团编码、客户经理、产品类型或进展" value={listSearch} onChange={(event) => setListSearch(event.target.value)} />
            </label>
            <select aria-label="按客户经理筛选" value={listManager} onChange={(event) => setListManager(event.target.value)}>
              <option value="">全部客户经理</option>
              {listManagers.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
            <select aria-label="按状态筛选" value={listState} onChange={(event) => setListState(event.target.value)}>
              {listStates.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
            {filtering && (
              <>
                <span className="kpi-list-count" role="status">显示 {shownForecasts.length + shownReserve.length} / {forecasts.length + reserve.length} 条</span>
                <button type="button" className="text-button" onClick={() => { setListSearch(''); setListManager(''); setListState(''); }}>清除筛选</button>
              </>
            )}
          </div>
        )}
        {past && !loading && <KpiCarryOver rows={shownForecasts.filter((row) => row.remaining > 0)} months={data.months} disabled={busyId !== null} onChanged={reload} />}
        <div className="table-scroll kpi-table-scroll">
          <table className="data-table kpi-table">
            {forecastHead}
            <tbody>
              {!loading && shownForecasts.map(forecastRow)}
              {(loading || shownForecasts.length === 0) && (
                <tr className="state-row">
                  <td colSpan="10" className="empty">{loading ? '正在加载…' : forecasts.length === 0 ? (past ? `${data.year} 年没有未处理的预计任务` : '暂无预计新增或销户，可在上方填写') : '没有符合筛选条件的预计任务'}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {!loading && reserve.length > 0 && (
          <>
            <h4 className="kpi-reserve-title">明年储备 <span>{filtering ? `${shownReserve.length} / ` : ''}{reserve.length} 条 · 不计入 {data.year} 年 KPI</span></h4>
            <div className="table-scroll kpi-table-scroll">
              <table className="data-table kpi-table">
                {forecastHead}
                <tbody>
                  {shownReserve.map(forecastRow)}
                  {shownReserve.length === 0 && <tr className="state-row"><td colSpan="10" className="empty">没有符合筛选条件的储备</td></tr>}
                </tbody>
              </table>
            </div>
          </>
        )}
        {!loading && archived.length > 0 && (
          <>
            <button type="button" className="kpi-archived-toggle" aria-expanded={showArchived} onClick={() => setShowArchived((value) => !value)}>
              {showArchived ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              已归档 <span>{filtering ? `${shownArchived.length} / ` : ''}{archived.length} 条 · 已完结 {archived.filter((row) => row.archive_status === 'done').length}，未完结 {archived.filter((row) => row.archive_status === 'dropped').length} · 不计入预计</span>
            </button>
            {showArchived && (
              <div className="table-scroll kpi-table-scroll">
                <table className="data-table kpi-table kpi-archived-table">
                  <thead><tr><th>类别</th><th>月份</th><th>集团</th><th>客户经理</th><th>产品类型</th><th className="num">条数</th><th className="num">已落地</th><th>结果</th><th>原因与说明</th><th>归档时间</th><th className="kpi-actions-cell">操作</th></tr></thead>
                  <tbody>
                    {shownArchived.map((row) => (
                      <tr key={row.id} className="kpi-forecast-row" tabIndex={0} title="查看进展" onClick={() => setProgressId(row.id)}>
                        <td>{kindLabels[row.kind]}</td>
                        <td>{row.year === data.year ? `${row.month}月` : `${row.year}年${row.month}月`}</td>
                        <td className="kpi-wrap kpi-group-cell"><strong>{row.group_name}</strong><small>{row.group_code}</small></td>
                        <td>{row.manager_name}</td>
                        <td className="kpi-wrap kpi-type-cell">{row.product_type}</td>
                        <td className="num">{row.line_count}</td>
                        <td className="num">{row.landed_count}</td>
                        <td><span className={`status-pill kpi-archive-${row.archive_status}`}>{archiveShort[row.archive_status]}</span></td>
                        <td className="kpi-wrap kpi-note-cell">{row.archive_reason || (row.archive_note ? '' : '—')}{row.archive_reason && row.archive_note ? '：' : ''}{row.archive_note || ''}</td>
                        <td>{beijingTime(row.archived_at)}</td>
                        <td className="kpi-actions-cell" onClick={(event) => event.stopPropagation()}>
                          <div className="kpi-row-actions">
                            <button type="button" disabled={busyId !== null} title="重新放回预计列表" onClick={() => changeForecast(row, { method: 'POST' }, 'restore')}><Undo2 size={14} /> 取消归档</button>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {shownArchived.length === 0 && <tr className="state-row"><td colSpan="11" className="empty">没有符合筛选条件的归档</td></tr>}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        {suggestionTotal > 0 && <p className="kpi-suggestion-note" role="status">导入后发现可能对应预计任务的专线，点击带标记的任务确认。确认前不会改动任何数字。</p>}
      </section>
      {archiving && (
        <KpiArchive
          row={archiving}
          reasons={data?.archiveReasons?.[archiving.kind] || []}
          words={data?.archiveWords?.[archiving.kind] || { done: '已完结', dropped: '未完结' }}
          onClose={() => setArchiving(null)}
          onSaved={() => { setArchiving(null); reload(); }}
        />
      )}
      {editing && (
        <KpiForecastEdit
          row={editing}
          months={data?.months || []}
          productTypes={data?.productTypes || []}
          currentYear={data?.thisYear}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); }}
        />
      )}
      {progressId !== null && <KpiProgress forecastId={progressId} onClose={() => setProgressId(null)} onChanged={reload} />}
    </>
  );
}
