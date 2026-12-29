import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react';
import { isAbort, requestJson } from './api.js';
import { GroupedBars } from './charts.jsx';
import CopyCode from './components/CopyCode.jsx';
import { InlineError } from './components/Feedback.jsx';
import { useLeaving } from './components/motion.js';
import { useReturnFocus } from './components/useReturnFocus.js';
import GroupProfile, { exportGroupLines, GroupBadges } from './GroupProfile.jsx';
import { arpuNote, exportGroupProducts, GroupDetail, Loader } from './GroupRevenue.jsx';
import { confidenceName } from './kpiRows.js';
import { statusTone } from './ledger/config.js';
import { displayMoney, money } from './utils.js';

// As long as the panel's width takes to change (.group-panel in app.css).
const expandMs = 420;
const linesShown = 6;
const productsShown = 5;
const strategicStatus = { penetrated: '已渗透', lost: '已流失', untouched: '未渗透' };
const kindOrder = { active: 0, other: 1, cancelled: 2 };
const tone = (value) => (value > 0 ? 'rev-positive' : value < 0 ? 'rev-negative' : undefined);
const signed = (value) => (value == null ? '—' : `${value > 0 ? '+' : ''}${displayMoney(value)}`);
const percent = (value) => (value == null ? '' : `${value > 0 ? '+' : ''}${(value * 100).toFixed(2)}%`);

// Reads `path`, and never hands out the answer for a group that has since been replaced.
function useGroupData(path, revision) {
  const [state, setState] = useState({ path: '', data: null, error: '' });
  useEffect(() => {
    const controller = new AbortController();
    requestJson(path, { signal: controller.signal })
      .then((data) => setState({ path, data, error: '' }))
      .catch((error) => { if (!isAbort(error)) setState({ path, data: null, error: error.message }); });
    return () => controller.abort();
  }, [path, revision]);
  return state.path === path ? { ...state, loading: false } : { data: null, error: '', loading: true };
}

function Figure({ label, value, note, className }) {
  return <div><dt>{label}</dt><dd className={className}>{value}</dd>{note && <dd className="panel-figure-note">{note}</dd>}</div>;
}

function RevenueSection({ state, month }) {
  if (state.loading) return <section><h3>收入</h3><p className="empty-small">正在读取收入…</p></section>;
  const data = state.data;
  if (!data) return <section><h3>收入</h3><p className="empty-small">{state.error}</p></section>;
  const { group } = data;
  const trend = data.trend.filter((row) => row.totalRevenue != null || row.lineRevenue != null);
  const products = data.products.filter((row) => row.revenue != null).sort((a, b) => b.revenue - a.revenue);
  return (
    <section>
      <h3>收入 <span>{month || data.trend.at(-1)?.month}</span></h3>
      {group.hasReport === false && <p className="drawer-note">这个月的收入报表中没有这个集团</p>}
      <dl className="panel-figures">
        <Figure label="集团收入" value={displayMoney(group.totalRevenue)} />
        <Figure label="专线收入" value={displayMoney(group.lineRevenue)} />
        <Figure label="较上月变化" value={signed(group.change)} className={tone(group.change)} note={percent(group.changeRate)} />
      </dl>
      {trend.length > 1 && (
        <GroupedBars
          label="月度集团收入与专线收入"
          series={[{ key: 'total', label: '集团收入' }, { key: 'line', label: '专线收入' }]}
          format={displayMoney}
          rows={trend.map((row) => ({ key: row.month, label: row.month, note: arpuNote(row), values: { total: row.totalRevenue, line: row.lineRevenue } }))}
        />
      )}
      {products.length > 0 && (
        <ul className="panel-list">
          {products.slice(0, productsShown).map((row) => (
            <li key={`${row.productId}|${row.productName}|${row.category}`}>
              <span><strong>{row.productName || '未填写'}</strong><small>{row.category}</small></span>
              <span className="panel-amount">{displayMoney(row.revenue)}</span>
            </li>
          ))}
        </ul>
      )}
      {products.length > productsShown && <p className="panel-more">另有 {products.length - productsShown} 个产品</p>}
    </section>
  );
}

function OverviewSection({ data }) {
  const { group } = data;
  return (
    <section>
      <h3>专线概况</h3>
      <dl className="panel-figures">
        <Figure label="在用专线" value={group.activeLines} />
        <Figure label="已销户专线" value={group.cancelledLines} />
        <Figure label="在用月资费" value={money(group.activeMonthlyFee)} />
        <Figure label="总欠费" value={money(group.totalArrears)} className={group.totalArrears > 0 ? 'rev-negative' : undefined} />
        <Figure label="专线 ARPU" value={displayMoney(group.arpu)} note={data.arpuMonth} />
        {group.strategicStatus && <Figure label="战客渗透" value={strategicStatus[group.strategicStatus]} />}
      </dl>
    </section>
  );
}

function LinesSection({ data, onOpenLine }) {
  const lines = [...data.lines].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind]);
  return (
    <section>
      <h3>专线 <span>{lines.length}</span></h3>
      {lines.length === 0 && <p className="empty-small">{data.group.inLedger ? '当前台账范围内没有这个集团的专线' : '尚未开通专线'}</p>}
      <ul className="panel-list">
        {lines.slice(0, linesShown).map((line) => (
          <li key={line.id}>
            <button type="button" onClick={() => onOpenLine(line.id)}>
              <span><strong>{line.group_user_name || line.product_name || '未填写专线名称'}</strong><small>{line.group_product_code || `记录 ${line.id}`} · {line.product_name || '—'}</small></span>
              <span className={`status-dot ${statusTone(line.status)}`}>{line.status || '—'}</span>
              <span className="panel-amount">{money(line.monthly_fee)}</span>
            </button>
          </li>
        ))}
      </ul>
      {lines.length > linesShown && <p className="panel-more">另有 {lines.length - linesShown} 条</p>}
    </section>
  );
}

function WarningsSection({ warnings, onOpenLine }) {
  if (!warnings.length) return null;
  return (
    <section>
      <h3>欠费销户风险 <span>{warnings.length}</span></h3>
      <ul className="panel-list">
        {warnings.slice(0, linesShown).map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => onOpenLine(row.id)}>
              <span><strong>{row.group_product_code || `记录 ${row.id}`}</strong><small>{row.product_name || '—'}</small></span>
              <span className={`operations-duration operations-level-${row.warning_level}`}>停机 {row.stopped_days} 天</span>
              <span className="panel-amount">{money(row.total_arrears)}</span>
            </button>
          </li>
        ))}
      </ul>
      {warnings.length > linesShown && <p className="panel-more">另有 {warnings.length - linesShown} 条</p>}
    </section>
  );
}

function ForecastsSection({ forecasts }) {
  const open = forecasts.filter((row) => !row.archive_status);
  if (!open.length) return null;
  return (
    <section>
      <h3>进行中的预计任务 <span>{open.length}</span></h3>
      <ul className="panel-list">
        {open.slice(0, linesShown).map((row) => (
          <li key={row.id}>
            <span><strong>{row.year}年{row.month}月 · {row.product_type || '—'}</strong><small>{confidenceName(row.kind, row.confidence)}{row.latest_note ? ` · ${row.latest_note}` : ''}</small></span>
            <span className={row.kind === 'cancelled' ? 'rev-negative' : 'rev-positive'}>{row.kind === 'cancelled' ? '预计销户' : '预计新增'} {row.line_count} 条</span>
          </li>
        ))}
      </ul>
      {open.length > linesShown && <p className="panel-more">另有 {open.length - linesShown} 条</p>}
    </section>
  );
}

// Everything about the group: its profile, or its revenue in one month.
function FullContent({ tab, month, months, profile, revenue, onView, onOpenLine, onRevenueChanged }) {
  const [exportError, setExportError] = useState('');
  const state = tab === 'revenue' ? revenue : profile;
  const shownMonth = month || months[0];
  async function exportShown() {
    setExportError('');
    try {
      if (tab === 'revenue') await exportGroupProducts(revenue.data, shownMonth);
      else await exportGroupLines(profile.data);
    } catch (error) {
      setExportError(`导出失败：${error.message}`);
    }
  }
  const rows = tab === 'revenue' ? revenue.data?.products : profile.data?.lines;
  return (
    <>
      <div className="panel-toolbar">
        <div className="rev-segment" role="group" aria-label="集团信息">
          <button type="button" aria-pressed={tab === 'profile'} onClick={() => onView({ tab: 'profile' })}>集团档案</button>
          <button type="button" aria-pressed={tab === 'revenue'} onClick={() => onView({ tab: 'revenue' })}>收入详情</button>
        </div>
        {tab === 'revenue' && months.length > 0 && (
          <label className="rev-month">收入月份
            <select value={shownMonth} onChange={(event) => onView({ month: event.target.value })}>{months.map((item) => <option key={item}>{item}</option>)}</select>
          </label>
        )}
        <button type="button" className="panel-export" disabled={!rows?.length} onClick={exportShown}><Download size={16} />{tab === 'revenue' ? '导出产品收入' : '导出专线'}</button>
      </div>
      <InlineError message={exportError} />
      {state.loading ? <Loader /> : !state.data ? <p className="group-empty">{state.error}</p> : tab === 'revenue'
        ? <GroupDetail data={revenue.data} month={shownMonth} onOpenLine={onOpenLine} onRefresh={onRevenueChanged} />
        : <GroupProfile data={profile.data} revenueState={revenue} onOpenLine={onOpenLine} />}
    </>
  );
}

/**
 * One group in layers over the page it was opened from: half the page first, all of it once
 * 展开 at its left edge is clicked, and back again with 缩回. It is shared by every page that
 * names a group; a line opened from it lies on top of it.
 */
export default function GroupPanel({ target, ...props }) {
  const { shown, leaving } = useLeaving(target);
  useReturnFocus(Boolean(target));
  return shown ? <Panel target={shown} leaving={leaving} {...props} /> : null;
}

function Panel({ target, leaving, covered, onTop, kpiMode, refreshToken, onClose, onOpenLine, onRevenueChanged }) {
  const { groupCode, revenueFirst } = target;
  // Another group starts over at half the page.
  const fresh = { target, expanded: false, tab: revenueFirst ? 'revenue' : 'profile', month: target.month };
  const [kept, setKept] = useState(fresh);
  const view = kept.target === target ? kept : fresh;
  const { expanded, tab, month } = view;
  const changeView = (change) => setKept({ ...view, ...change });
  // While the panel grows or shrinks, its content already has the width it will end up with, so
  // nothing is laid out again and again on the way.
  const [moving, setMoving] = useState(null);
  const scope = kpiMode ? '1' : '0';
  const profile = useGroupData(`/groups/${encodeURIComponent(groupCode)}?kpiMode=${scope}`, refreshToken);
  const revenue = useGroupData(`/revenue/groups/${encodeURIComponent(groupCode)}?kpiMode=${scope}${month ? `&month=${month}` : ''}`, refreshToken);
  const [months, setMonths] = useState([]);
  const closeButton = useRef(null);
  const body = useRef(null);

  function toggle() {
    setMoving(expanded ? 'var(--half)' : `${document.documentElement.clientWidth}px`);
    changeView({ expanded: !expanded });
  }

  useEffect(() => {
    if (!moving) return undefined;
    const timer = setTimeout(() => setMoving(null), expandMs);
    return () => clearTimeout(timer);
  }, [moving]);

  // Over the whole page there is one scroll bar, the panel's; the page underneath keeps its place
  // and the room its own bar takes.
  useEffect(() => {
    const root = document.documentElement;
    if (!expanded || leaving || window.innerWidth === root.clientWidth) return undefined;
    root.style.scrollbarGutter = 'stable';
    root.style.overflow = 'hidden';
    return () => {
      root.style.overflow = '';
      root.style.scrollbarGutter = '';
    };
  }, [expanded, leaving]);

  useEffect(() => {
    if (revenue.data) setMonths(revenue.data.trend.map((row) => row.month).reverse());
  }, [revenue.data]);

  useEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
    body.current?.scrollTo(0, 0);
  }, [target]);

  useEffect(() => {
    if (leaving || covered) return undefined;
    function onKeyDown(event) {
      // One layer at a time; a field being filled in keeps its own Escape.
      if (event.key !== 'Escape' || event.target.closest?.('input, select, textarea')) return;
      if (expanded) toggle();
      else onClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  const group = profile.data?.group;
  // A group only the revenue report knows has no profile; the report still names it.
  const name = group?.groupName || revenue.data?.group.groupName;
  const manager = group?.managerName || revenue.data?.group.managerName;
  const revenueSection = <RevenueSection state={revenue} month={month} />;

  return (
    <aside
      className={['drawer group-panel', onTop && 'on-top', expanded && 'expanded', leaving && 'leaving'].filter(Boolean).join(' ')}
      aria-label="集团信息"
      inert={leaving || covered}
    >
      <div className="drawer-header">
        <button type="button" className="panel-handle" aria-expanded={expanded} title={expanded ? '缩回半屏' : '展开全部集团信息'} onClick={toggle}>
          {expanded ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}<span>{expanded ? '缩回' : '展开'}</span>
        </button>
        <div className="group-panel-title">
          <p><CopyCode always value={groupCode} label="集团编码" /></p>
          <h2>{name || (profile.loading || revenue.loading ? '正在读取…' : '未填写集团名称')}{group && <GroupBadges group={group} />}</h2>
          <p className="group-panel-facts">
            客户经理 {manager || '未知'}
            {group?.managerMismatch && <span className="group-note">（全量清单登记为 {group.directoryManager}）</span>}
            {group?.level && ` · 集团级别 ${group.level}`}
            {group?.segment && ` · ${group.segment}`}
            {expanded && group?.strategicStatus && ` · 战客专线${strategicStatus[group.strategicStatus]}`}
          </p>
        </div>
        <div className="drawer-tools">
          <button type="button" ref={closeButton} className="icon-button" onClick={onClose} title="关闭" aria-label="关闭集团信息"><X size={18} /></button>
        </div>
      </div>
      {expanded ? (
        <div className="panel-full revenue-page" ref={body} style={moving ? { width: moving } : undefined}>
          <FullContent
            tab={tab}
            month={month}
            months={months}
            profile={profile}
            revenue={revenue}
            onView={changeView}
            onOpenLine={onOpenLine}
            onRevenueChanged={onRevenueChanged}
          />
        </div>
      ) : (
      <div className="drawer-body" ref={body} style={moving ? { width: moving } : undefined}>
        {revenueFirst && revenueSection}
        {profile.loading ? <section><p className="empty-small">正在读取集团…</p></section> : !profile.data ? <section><h3>专线概况</h3><p className="empty-small">{profile.error}</p></section> : (
          <>
            <OverviewSection data={profile.data} />
            <WarningsSection warnings={profile.data.warnings} onOpenLine={onOpenLine} />
            <LinesSection data={profile.data} onOpenLine={onOpenLine} />
            <ForecastsSection forecasts={profile.data.forecasts} />
          </>
        )}
        {!revenueFirst && revenueSection}
      </div>
      )}
    </aside>
  );
}
