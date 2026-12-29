import React, { useMemo, useState } from 'react';
import { arpuNote, DataTable, Loader, Metric } from './GroupRevenue.jsx';
import { GroupedBars } from './charts.jsx';
import CopyCode from './components/CopyCode.jsx';
import { confidenceName } from './kpiRows.js';
import { changeFieldLabels, changeTypeLabel } from './ledgerChanges.js';
import { saveWorkbook } from './saveFile.js';
import { beijingTime, money } from './utils.js';
import './operations.css';

const lineKinds = { active: '在用', cancelled: '已销户', other: '未开通或回退' };
const kindRanks = { active: 3, cancelled: 2, other: 1 };
const warningLevels = { cancel: '待销户', red: '红色', yellow: '黄色', green: '绿色' };
const day = (value) => (value ? String(value).slice(0, 10) : '—');
const count = (value) => (value == null ? '—' : Number(value).toLocaleString('zh-CN'));
const dataMonth = (value) => (/^\d{6}$/.test(value || '') ? `${value.slice(0, 4)}年${Number(value.slice(4))}月` : value || '');
const revenue = (value) => (value == null ? '—' : Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

/** The small marks beside a group's name: key-customer category, strategic, and not on the list. */
export function GroupBadges({ group }) {
  return (
    <>
      {group.keyCategory && <span className={`group-badge ${group.keyCategory.includes('139') ? 'group-badge-key139' : 'group-badge-key'}`}>{group.keyCategory}</span>}
      {group.strategic && <span className="group-badge group-badge-strategic">战客</span>}
      {!group.listed && <span className="group-badge group-badge-muted" title="台账里有这个集团的专线，但全量集团清单中没有它">未在清单</span>}
    </>
  );
}

/** The group's lines as an Excel file, codes kept as text. */
export async function exportGroupLines({ group, lines }) {
  const module = await import('xlsx');
  const XLSX = module.default || module;
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(lines.map((row) => ({
    集团产品编码: row.group_product_code, 类别: lineKinds[row.kind], 专线名称: row.group_user_name, 产品名称: row.product_name, 状态: row.status, 带宽: row.bandwidth,
    客户经理: row.manager_name, 开始时间: day(row.start_time), 状态时间: day(row.status_time), 月资费: row.monthly_fee, 欠费: row.total_arrears
  }))), '集团专线');
  await saveWorkbook(XLSX, book, `集团专线-${group.groupCode}.xlsx`);
}

function RevenueTrend({ state }) {
  const rows = (state.data?.trend || []).filter((row) => row.totalRevenue != null || row.lineRevenue != null);
  return (
    <section className="rev-section">
      <div className="rev-section-heading"><h3>收入</h3></div>
      {state.loading ? <Loader /> : rows.length ? (
        <GroupedBars
          label="月度集团收入与专线收入"
          series={[{ key: 'total', label: '集团收入' }, { key: 'line', label: '专线收入' }]}
          format={revenue}
          rows={rows.map((row) => ({ key: row.month, label: row.month, sublabel: row.managerName, note: arpuNote(row), values: { total: row.totalRevenue, line: row.lineRevenue } }))}
        />
      ) : <p className="group-empty">{state.error || '已导入的收入报表中没有这个集团'}</p>}
    </section>
  );
}

/** Everything known about one group; its name and manager stand in the panel's own header. */
export default function GroupProfile({ data, revenueState, onOpenLine }) {
  const { group, lines, warnings, changes, forecasts, statuses, products } = data;
  const [showMore, setShowMore] = useState(false);
  const rankedLines = useMemo(() => lines.map((line) => ({ ...line, kindRank: kindRanks[line.kind] })), [lines]);
  const more = group.more;
  return (
    <>
      <section className="rev-metrics rev-metrics-five" aria-label="集团概览">
        <Metric label="在用专线" value={group.activeLines} note="正常在用、停机执行中、停机" />
        <Metric label="已销户专线" value={group.cancelledLines} />
        <Metric label="在用月资费" value={money(group.activeMonthlyFee)} note="实际月资费优先，否则活动套餐资费" />
        <Metric label="总欠费" value={money(group.totalArrears)} className={group.totalArrears > 0 ? 'rev-negative' : ''} />
        <Metric
          label={data.arpuMonth ? `专线 ARPU（${data.arpuMonth}）` : '专线 ARPU'}
          value={group.arpu == null ? '—' : revenue(group.arpu)}
          note={!data.arpuMonth ? '还没有导入收入报表' : group.arpu == null ? (group.arpuLineCount === null ? '这个月的收入报表中没有这个集团' : '月底没有在用专线，无法计算') : `专线收入 ÷ 月底在用专线 ${group.arpuLineCount} 条`}
        />
      </section>

      {more && (
        <section className="group-more">
          <button type="button" className="text-button" aria-expanded={showMore} onClick={() => setShowMore((value) => !value)}>
            {showMore ? '收起更多信息' : '显示更多信息'}
          </button>
          {showMore && (
            <dl className="strategic-preview">
              <dt>微网格</dt><dd>{more.microGrid || '—'}</dd>
              <dt>入网时间</dt><dd>{day(more.joinedAt)}</dd>
              <dt>成员到达数</dt><dd>{count(more.memberCount)}</dd>
              <dt>企业员工数</dt><dd>{count(more.employeeCount)}</dd>
              <dt>移动成员数</dt><dd>{count(more.mobileMemberCount)}</dd>
              <dt>成员出账金额</dt><dd>{more.memberBilling == null ? '—' : money(more.memberBilling)}</dd>
              <dt>数据月份</dt><dd>{dataMonth(group.dataMonth) || '—'}（来自全量集团清单）</dd>
            </dl>
          )}
        </section>
      )}

      <section className="rev-section">
        <div className="rev-section-heading"><h3>专线 <span>{lines.length}</span></h3></div>
        {lines.length ? (
          <>
            <div className="group-tallies">
              <p><span>状态</span>{statuses.map((item) => <span key={item.name} className="group-tally">{item.name} <strong>{item.count}</strong></span>)}</p>
              {products.length > 0 && <p><span>在用产品</span>{products.map((item) => <span key={item.name} className="group-tally">{item.name} <strong>{item.count}</strong></span>)}</p>}
            </div>
            <DataTable rows={rankedLines} rowKey="id" initialSort="kindRank" columns={[
              { key: 'group_product_code', label: '集团产品编码', render: (row) => <CopyCode value={row.group_product_code} label="集团产品编码"><button className="rev-link" onClick={() => onOpenLine(row.id)}>{row.group_product_code || `记录 ${row.id}`}</button></CopyCode> },
              { key: 'kindRank', label: '类别', render: (row) => <span className={row.kind === 'active' ? 'rev-positive' : row.kind === 'cancelled' ? 'rev-negative' : ''}>{lineKinds[row.kind]}</span> },
              { key: 'group_user_name', label: '专线名称' },
              { key: 'product_name', label: '产品名称' },
              { key: 'status', label: '状态' },
              { key: 'bandwidth', label: '带宽' },
              { key: 'manager_name', label: '客户经理' },
              { key: 'start_time', label: '开始时间', render: (row) => day(row.start_time) },
              { key: 'status_time', label: '状态时间', render: (row) => day(row.status_time) },
              { key: 'monthly_fee', label: '月资费', numeric: true, render: (row) => money(row.monthly_fee) },
              { key: 'total_arrears', label: '欠费', numeric: true, render: (row) => <span className={row.total_arrears > 0 ? 'rev-negative' : ''}>{money(row.total_arrears)}</span> }
            ]} />
          </>
        ) : <p className="group-empty">{group.inLedger ? '当前台账范围内没有这个集团的专线（可关闭 KPI统计模式 查看全部产品）' : '尚未开通专线：台账中没有这个集团的专线'}</p>}
      </section>

      <section className="rev-section">
        <div className="rev-section-heading"><h3>欠费销户风险 <span>{warnings.length}</span></h3><span className="rev-caption">截至 {data.warningsAsOf}</span></div>
        {warnings.length ? (
          <DataTable rows={warnings} rowKey="id" initialSort="stopped_days" columns={[
            { key: 'group_product_code', label: '集团产品编码', render: (row) => <button className="rev-link" onClick={() => onOpenLine(row.id)}>{row.group_product_code || `记录 ${row.id}`}</button> },
            { key: 'product_name', label: '产品名称' },
            { key: 'stopped_days', label: '停机时长', numeric: true, render: (row) => <span className={`operations-duration operations-level-${row.warning_level}`}>{row.stopped_days} 天</span> },
            { key: 'warning_level', label: '预警等级', sortable: false, render: (row) => <span className={`operations-risk operations-level-${row.warning_level}`}>{warningLevels[row.warning_level]}</span> },
            { key: 'status_time', label: '停机时间', render: (row) => day(row.status_time) },
            { key: 'total_arrears', label: '总欠费', numeric: true, render: (row) => money(row.total_arrears) }
          ]} />
        ) : <p className="group-empty">没有停机且欠费的专线</p>}
      </section>

      <RevenueTrend state={revenueState} />

      <section className="rev-section">
        <div className="rev-section-heading"><h3>KPI 预计任务 <span>{forecasts.length}</span></h3></div>
        {forecasts.length ? (
          <DataTable rows={forecasts} rowKey="id" initialSort="id" columns={[
            { key: 'id', label: '月份', render: (row) => `${row.year}年${row.month}月` },
            { key: 'kind', label: '类别', render: (row) => <span className={row.kind === 'cancelled' ? 'rev-negative' : 'rev-positive'}>{row.kind === 'cancelled' ? '预计销户' : '预计新增'}</span> },
            { key: 'confidence', label: '把握度', sortable: false, render: (row) => confidenceName(row.kind, row.confidence) },
            { key: 'product_type', label: '产品类型' },
            { key: 'line_count', label: '条数', numeric: true },
            { key: 'landed_count', label: '已落地', numeric: true },
            { key: 'archive_status', label: '状态', sortable: false, render: (row) => (row.archive_status ? `已归档 · ${row.archive_status === 'done' ? '已完结' : '未完结'}${row.archive_reason ? `（${row.archive_reason}）` : ''}` : '进行中') },
            { key: 'latest_note', label: '最新进展', sortable: false, render: (row) => (row.latest_note ? <span className="group-wrap" title={row.latest_note}>{row.latest_note}<small>{beijingTime(row.latest_at)}</small></span> : '—') }
          ]} />
        ) : <p className="group-empty">没有登记这个集团的预计任务</p>}
      </section>

      <section className="rev-section">
        <div className="rev-section-heading"><h3>最近导入变化 <span>{changes.length}</span></h3></div>
        {changes.length ? (
          <DataTable rows={changes} rowKey="id" initialSort="id" columns={[
            { key: 'id', label: '时间', render: (row) => beijingTime(row.created_at) },
            { key: 'change_type', label: '变化', render: (row) => changeTypeLabel(row.change_type) },
            { key: 'group_product_code', label: '集团产品编码', render: (row) => (row.line_id ? <button className="rev-link" onClick={() => onOpenLine(row.line_id)}>{row.group_product_code || `记录 ${row.line_id}`}</button> : row.group_product_code || '—') },
            { key: 'field_name', label: '内容', sortable: false, render: (row) => (row.field_name
              ? <span className="group-wrap">{changeFieldLabels[row.field_name] || row.field_name}：{row.old_value || '—'} → {row.new_value || '—'}</span>
              : row.note || '—') }
          ]} />
        ) : <p className="group-empty">最近的导入没有改动这个集团的专线</p>}
      </section>
    </>
  );
}
