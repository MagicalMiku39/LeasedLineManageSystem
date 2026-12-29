import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckSquare, Columns3, Search, SlidersHorizontal, X } from 'lucide-react';
import DateInput from '../components/DateInput.jsx';
import { InlineError } from '../components/Feedback.jsx';
import MultiSelectFilter from '../components/MultiSelectFilter.jsx';
import { useDismiss } from '../components/useDismiss.js';
import { emptyMark, money } from '../utils.js';
import { readStoredJson, writeStoredJson } from './columnSettings.js';
import { advancedFilterKeys, ledgerPageSize, statCards, strategicMarkStorageKey, tableColumns } from './config.js';
import LedgerTable from './LedgerTable.jsx';
import { countActiveFilters } from './query.js';

// The search box: what is typed shows at once, and the ledger is searched once typing pauses,
// not on every key. Enter searches straight away; a filter cleared elsewhere empties the box.
const searchPauseMs = 300;
function KeywordSearch({ value, onChange }) {
  const [typed, setTyped] = useState(value);
  const committed = useRef(value);
  const latestOnChange = useRef(onChange);
  latestOnChange.current = onChange;
  const commit = (text) => {
    if (text === committed.current) return;
    committed.current = text;
    latestOnChange.current(text);
  };
  useEffect(() => {
    if (value !== committed.current) {
      committed.current = value;
      setTyped(value);
    }
  }, [value]);
  useEffect(() => {
    if (typed === committed.current) return undefined;
    const timer = setTimeout(() => commit(typed), searchPauseMs);
    return () => clearTimeout(timer);
  }, [typed]);
  return (
    <label className="search-box">
      <Search size={16} aria-hidden="true" />
      <input
        aria-label="搜索台账"
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') commit(typed); }}
        placeholder="搜索集团编码、集团产品编码、客户、产品、经理、地址"
      />
    </label>
  );
}

function hasAnyFilter(filters) {
  return Object.values(filters).some((value) => (Array.isArray(value) ? value.length > 0 : Boolean(value)));
}

// A figure; a new value fades in where the old one was. Until the statistics arrive it is a dash.
function Figure({ value, unit }) {
  return <strong key={value ?? ''}>{value ?? emptyMark}{unit && value !== undefined && <small> {unit}</small>}</strong>;
}

// The clickable statistics, with the quarter and year totals under the two monthly ones. A
// statistic filters the ledger only when it is clicked.
function LedgerOverview({ stats, statsError, onRetryStats, activeStat, onApplyStat }) {
  return (
    <section className="ledger-overview" aria-label="台账统计">
      <InlineError message={statsError && `统计读取失败：${statsError}`} onRetry={onRetryStats} />
      <div className="stat-strip">
        {statCards.map((card) => {
          const active = card.filter ? activeStat === card.filter : !activeStat;
          return (
            <button
              key={card.label}
              type="button"
              className={`stat-cell${active ? ' active' : ''}`}
              aria-pressed={active}
              title={card.filter ? `只看${card.label}` : '清空筛选，查看全部专线'}
              onClick={() => onApplyStat(card.filter)}
            >
              <span>{card.label}</span>
              <Figure value={stats ? stats[card.field] || 0 : undefined} />
              {stats && card.period && (
                <span className={`stat-period ${card.period.tone}`}>
                  <span>{stats.currentQuarter} 季度 <b>{stats[card.period.quarter] || 0}</b></span>
                  <span>{stats.currentYear} 年 <b>{stats[card.period.year] || 0}</b></span>
                </span>
              )}
            </button>
          );
        })}
        <div className="stat-cell stat-cell-static">
          <span>预计总出账</span>
          <Figure value={stats ? money(stats.expectedTotalBilling) : undefined} unit="元" />
        </div>
      </div>
    </section>
  );
}

function AdvancedFilters({ filters, options, onChange }) {
  const textField = (key, label, placeholder) => (
    <label>
      {label}
      <input value={filters[key]} onChange={(event) => onChange(key, event.target.value)} placeholder={placeholder} />
    </label>
  );
  const dateField = (key, label) => (
    <label>
      {label}
      <DateInput value={filters[key]} onChange={(event) => onChange(key, event.target.value)} />
    </label>
  );

  return (
    <div className="advanced-filters" id="ledger-advanced-filters">
      {textField('groupCode', '集团编码', '支持模糊匹配')}
      {textField('groupProductCode', '集团产品编码', '支持模糊匹配')}
      {textField('bandwidth', '专线带宽', '如 10M、100')}
      <label>
        最近半年出账为 0
        <select value={filters.zeroBilling} onChange={(event) => onChange('zeroBilling', event.target.value)}>
          <option value="">全部</option>
          {(options.zeroBillingOptions || []).map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      </label>
      {dateField('contractEndFrom', '合同到期起')}
      {dateField('contractEndTo', '合同到期止')}
    </div>
  );
}

function ColumnMenu({ columns }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(wrap, open, close);

  return (
    <div className="column-menu-wrap" ref={wrap}>
      <button type="button" aria-expanded={open} aria-controls="ledger-column-menu" onClick={() => setOpen(!open)}>
        <Columns3 size={16} /> 显示字段
      </button>
      {open && (
        <div className="column-menu" id="ledger-column-menu">
          {columns.allColumns.map((column) => (
            <label key={column.key}>
              <input type="checkbox" checked={columns.isVisible(column.key)} onChange={() => columns.toggleColumn(column.key)} />
              {column.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function Pager({ page, totalPages, total, updating, onPage }) {
  const first = total === 0 ? 0 : (page - 1) * ledgerPageSize + 1;
  const last = Math.min(total, page * ledgerPageSize);
  return (
    <div className="pager">
      <span className="pager-range">{total === 0 ? '无记录' : `第 ${first}–${last} 条，共 ${total} 条`}{updating && <em>正在更新</em>}</span>
      <button disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      <span>{page} / {totalPages}</span>
      <button disabled={page >= totalPages} onClick={() => onPage(page + 1)}>下一页</button>
    </div>
  );
}

export default function LedgerView({
  stats,
  statsError,
  onRetryStats,
  filters,
  options,
  onFilterChange,
  onClearFilters,
  onApplyStat,
  showAdvanced,
  onToggleAdvanced,
  ledger,
  columns,
  onBatchEdit,
  onOpenRow
}) {
  const filtered = hasAnyFilter(filters);
  // The lines whose reminder has come, with the date beside them whether or not its column is on.
  const renewals = filters.statFilter === 'renewalDue';
  // That one has a mark of its own in the row, so it is not counted a second time.
  const advancedFilterCount = countActiveFilters(filters, advancedFilterKeys) - (renewals ? 1 : 0);
  const shownColumns = renewals && !columns.isVisible('renewal_reminder_date')
    ? [...columns.activeColumns.slice(0, 2), tableColumns.find((column) => column.key === 'renewal_reminder_date'), ...columns.activeColumns.slice(2)]
    : columns.activeColumns;
  // Off unless this browser turned it on.
  const [markStrategic, setMarkStrategic] = useState(() => readStoredJson(window.localStorage, strategicMarkStorageKey) === true);
  const changeMark = (on) => {
    setMarkStrategic(on);
    writeStoredJson(window.localStorage, strategicMarkStorageKey, on);
  };
  const marking = markStrategic && ledger.strategicListed;

  return (
    <main className="page ledger-page">
      <LedgerOverview
        stats={stats}
        statsError={statsError}
        onRetryStats={onRetryStats}
        activeStat={filters.statFilter}
        onApplyStat={onApplyStat}
      />

      <section className="toolbar" aria-label="台账筛选">
        <KeywordSearch value={filters.keyword} onChange={(value) => onFilterChange('keyword', value)} />
        <MultiSelectFilter label="归属区分" value={filters.region} options={options.regions || []} onChange={(value) => onFilterChange('region', value)} />
        <MultiSelectFilter label="产品名称" value={filters.product} options={options.products || []} onChange={(value) => onFilterChange('product', value)} />
        <MultiSelectFilter label="产品状态" value={filters.status} options={options.statuses || []} onChange={(value) => onFilterChange('status', value)} />
        <MultiSelectFilter label="客户经理" value={filters.manager} options={options.managers || []} onChange={(value) => onFilterChange('manager', value)} />
        <button
          type="button"
          className={`advanced-toggle${showAdvanced ? ' active' : ''}`}
          aria-expanded={showAdvanced}
          aria-controls="ledger-advanced-filters"
          onClick={onToggleAdvanced}
        >
          <SlidersHorizontal size={16} />
          高级筛选
          {advancedFilterCount > 0 && <span className="count-badge">{advancedFilterCount}</span>}
        </button>
        {renewals && (
          <button type="button" className="filter-chip" title="取消这项筛选" onClick={() => onFilterChange('statFilter', '')}>续约提醒已到日期 <X size={14} aria-hidden="true" /></button>
        )}
        <button type="button" onClick={onClearFilters} disabled={!filtered}>清空筛选</button>
        <div className="table-actions">
          <span className="table-count">{ledger.selectedIds.length > 0 ? `已选 ${ledger.selectedIds.length} 条` : `共 ${ledger.total} 条`}</span>
          <label
            className={`kpi-mode-toggle strategic-toggle${marking ? ' active' : ''}`}
            title={ledger.strategicListed ? undefined : '还没有战客集团，请先导入战客清单或全量集团清单'}
          >
            <span>突出战客</span>
            <input type="checkbox" role="switch" checked={marking} disabled={!ledger.strategicListed} onChange={(event) => changeMark(event.target.checked)} />
            <span className="kpi-toggle-track" aria-hidden="true">
              <span className="kpi-toggle-thumb" />
            </span>
          </label>
          <button type="button" disabled={ledger.selectedIds.length === 0} onClick={onBatchEdit} title={ledger.selectedIds.length === 0 ? '先勾选需要编辑的记录' : undefined}>
            <CheckSquare size={16} /> 批量编辑
          </button>
          <ColumnMenu columns={columns} />
        </div>
      </section>
      {showAdvanced && <AdvancedFilters filters={filters} options={options} onChange={onFilterChange} />}

      <section className="ledger-list" aria-label="专线列表">
        <InlineError message={ledger.error && `台账读取失败：${ledger.error}`} onRetry={ledger.reload} />

        <div className="table-scroll" aria-busy={ledger.loading}>
          <LedgerTable
            columns={shownColumns}
            rows={ledger.rows}
            sort={ledger.sort}
            onSort={ledger.toggleSort}
            onMoveColumn={columns.moveColumn}
            selectedIds={ledger.selectedIds}
            onToggleRow={ledger.toggleRow}
            onToggleAll={ledger.toggleAllRows}
            onOpenRow={onOpenRow}
            markStrategic={marking}
            loading={ledger.loading && !ledger.loaded}
            emptyText={renewals ? '没有到日期的续约提醒' : filtered ? '没有符合当前筛选条件的专线' : '暂无数据，请先导入 Excel'}
          />
        </div>

        <Pager page={ledger.page} totalPages={ledger.totalPages} total={ledger.total} updating={ledger.loading && ledger.loaded} onPage={ledger.setPage} />
      </section>
    </main>
  );
}
