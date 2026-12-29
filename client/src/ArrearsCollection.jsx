import React, { useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { BellOff, Check, Mail, MailPlus, Search } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import { SegmentBar, SegmentLegend } from './charts.jsx';
import CopyCode from './components/CopyCode.jsx';
import { InlineError } from './components/Feedback.jsx';
import { PageSide } from './components/PageHead.jsx';
import { saveWorkbook } from './saveFile.js';
import { beijingTime, displayMoney, money } from './utils.js';
import { WarningDigestDialog, WarningMailDialog, WarningMailSettings } from './WarningMail.jsx';

const markLabels = { unmarked: '待催缴', remind: '已催缴', ignore: '忽略' };
// From the longest owing to the shortest, in the warning page's colours.
const levelTones = { m6: 'cancel', m3: 'red', m1: 'yellow', m0: 'green', none: 'none' };
const levelOrder = Object.keys(levelTones);
const cents = (value) => Math.round(Number(value || 0) * 100);
const sumOf = (rows) => rows.reduce((sum, row) => sum + cents(row.total_arrears), 0) / 100;
const monthsText = (row) => (row.months === null ? '—' : `${row.months} 个月`);

// A group's lines as one row, since it is the customer who is chased.
function byGroup(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.group_code || `line-${row.id}`;
    if (!groups.has(key)) groups.set(key, { key, group_code: row.group_code, group_name: row.group_name, rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    total: sumOf(group.rows),
    worst: group.rows[0],
    managers: [...new Set(group.rows.map((row) => row.manager_name).filter(Boolean))],
    marks: Object.fromEntries(Object.keys(markLabels).map((mark) => [mark, group.rows.filter((row) => row.mark === mark).length])),
    stopping: group.rows.filter((row) => row.status === '停机执行中').length
  })).sort((a, b) => b.total - a.total);
}

function MarkNote({ row }) {
  if (row.raised !== null) return <small className="ext-missing">{markLabels[row.last_mark]}后又增加 {money(row.raised)}</small>;
  return row.mark === 'unmarked' ? null : <small>{beijingTime(row.marked_at).slice(0, 10)}{row.marked_by ? ` · ${row.marked_by}` : ''}</small>;
}

/**
 * 在用欠费催缴: lines that owe while still in service, by customer or by line, the ones owing most
 * months first. Lines already stopped are on 欠费销户预警.
 */
export default function ArrearsCollection({ ref, kpiMode, refreshToken, onOpenLine, onOpenGroup }) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [view, setView] = useState('groups');
  const [keyword, setKeyword] = useState('');
  const [mark, setMark] = useState('active');
  const [level, setLevel] = useState('all');
  const [status, setStatus] = useState('all');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mailRow, setMailRow] = useState(null);
  const [showDigest, setShowDigest] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const reload = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: '' }));
    requestJson(`/arrears?${new URLSearchParams({ kpiMode: kpiMode ? '1' : '0' })}`, { signal: controller.signal })
      .then((data) => setState({ loading: false, data, error: '' }))
      .catch((failure) => { if (!isAbort(failure)) setState({ loading: false, data: null, error: failure.message }); });
    return () => controller.abort();
  }, [kpiMode, refreshToken, revision]);

  const { data, loading } = state;
  const all = data?.rows || [];
  const levels = data?.levels || {};
  const unleveled = useMemo(() => {
    const word = keyword.trim().toLowerCase();
    return all.filter((row) => (mark === 'all' || (mark === 'active' ? row.mark !== 'ignore' : row.mark === mark))
      && (status === 'all' || row.status === status)
      && [row.group_code, row.group_name, row.group_product_code, row.group_product_account_id, row.manager_name].some((value) => String(value || '').toLowerCase().includes(word)));
  }, [all, keyword, mark, status]);
  const rows = useMemo(() => unleveled.filter((row) => level === 'all' || row.level === level), [unleveled, level]);
  const groups = useMemo(() => byGroup(rows), [rows]);
  const segments = levelOrder.filter((key) => key !== 'none' || unleveled.some((row) => row.level === 'none'))
    .map((key) => ({ key, label: levels[key] || key, value: unleveled.filter((row) => row.level === key).length, tone: key === 'none' ? 'tier-unrated' : `level-${levelTones[key]}` }));
  const toggleLevel = (key) => setLevel((current) => (current === key ? 'all' : key));

  useImperativeHandle(ref, () => ({
    refresh: reload,
    exportData: async () => {
      if (loading || !rows.length) return;
      setError('');
      try {
        const module = await import('xlsx');
        const XLSX = module.default || module;
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(groups.map((group) => ({
          集团编码: group.group_code || '', 集团名称: group.group_name || '', 客户经理: group.managers.join('、'), 欠费专线: group.rows.length,
          欠费合计: group.total, 最长约合月数: group.worst.months ?? '', 停机执行中: group.stopping, 待催缴: group.marks.unmarked, 已催缴: group.marks.remind, 忽略: group.marks.ignore
        }))), '按集团');
        XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows.map((row) => ({
          集团编码: row.group_code || '', 集团名称: row.group_name || '', 集团产品编码: row.group_product_code || '', 产品账户: row.group_product_account_id || '',
          产品名称: row.product_name || '', 客户经理: row.manager_name || '', 状态: row.status, 总欠费: row.total_arrears, 月资费: row.monthly_fee || '',
          约合月数: row.months ?? '', 标注: markLabels[row.mark], 标注时间: row.mark === 'unmarked' ? '' : beijingTime(row.marked_at)
        }))), '按专线');
        await saveWorkbook(XLSX, book, `在用欠费催缴-${data.asOf}.xlsx`);
      } catch (failure) { setError(`导出失败：${failure.message}`); }
    }
  }), [rows, groups, loading, data]);

  async function saveMark(ids, next) {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const { rows: changed } = await requestJson('/arrears', jsonBody('PATCH', { ids, mark: next }));
      const byId = new Map(changed.map((row) => [row.id, row]));
      setState((current) => ({ ...current, data: { ...current.data, rows: current.data.rows.map((row) => byId.get(row.id) || row) } }));
    } catch (failure) { setError(`标注保存失败：${failure.message}`); }
    finally { setSaving(false); }
  }

  const actions = (ids, marks) => (
    <>
      <button type="button" title="已联系客户催缴；欠费再增加时会重新变为待催缴" disabled={saving || !(marks.unmarked + marks.ignore)} onClick={() => saveMark(ids, 'remind')}><Check size={14} />已催缴</button>
      <button type="button" title="不再提醒，直到欠费再增加" disabled={saving || !(marks.unmarked + marks.remind)} onClick={() => saveMark(ids, 'ignore')}><BellOff size={14} />忽略</button>
      {marks.remind + marks.ignore > 0 && <button type="button" disabled={saving} onClick={() => saveMark(ids, 'unmarked')}>重置</button>}
    </>
  );
  const groupLink = (row) => (row.group_code && onOpenGroup
    ? <button type="button" className="group-link" title="查看集团档案" onClick={() => onOpenGroup(row.group_code)}>{row.group_code} · 集团档案</button>
    : row.group_code || '—');
  const months = (row) => <span className={`operations-duration operations-level-${levelTones[row.level]}`}>{monthsText(row)}</span>;
  const empty = loading ? '正在加载…' : state.error ? '加载失败，请重试' : all.length ? '没有符合条件的专线' : '没有欠费的在用专线';

  return (
    <>
      <PageSide>
        {data && <span className="subtle">数据截至 {data.asOf} 导入的台账</span>}
        <div className="scope-actions" role="group" aria-label="显示方式">
          <button type="button" aria-pressed={view === 'groups'} onClick={() => setView('groups')}>按集团</button>
          <button type="button" aria-pressed={view === 'lines'} onClick={() => setView('lines')}>按专线</button>
        </div>
      </PageSide>
      <section className="operations-summary" aria-label="欠费概览">
        <div><span>欠费专线</span><strong>{data ? all.length : '—'}</strong></div>
        <div><span>涉及集团</span><strong>{data ? new Set(all.map((row) => row.group_code).filter(Boolean)).size : '—'}</strong></div>
        <div><span>欠费合计（元）</span><strong>{data ? money(sumOf(all)) : '—'}</strong></div>
        <div><span>待催缴专线</span><strong className="operations-remind">{data ? all.filter((row) => row.mark === 'unmarked').length : '—'}</strong></div>
      </section>
      {data && all.length > 0 && (
        <section className="operations-levels" aria-label="欠费约合月数分布">
          <div className="operations-levels-head"><span>欠费约合几个月资费 · {unleveled.length} 条{mark === 'active' ? '（不含忽略）' : ''}</span></div>
          <SegmentBar label="欠费约合月数分布" segments={segments} onSelect={toggleLevel} selected={level === 'all' ? undefined : level} />
          <SegmentLegend segments={segments} onSelect={toggleLevel} selected={level === 'all' ? undefined : level} />
        </section>
      )}
      <div className="operations-filters">
        <label className="operations-search"><Search size={16} aria-hidden="true" /><input aria-label="搜索欠费专线" placeholder="集团、集团产品编码、账户或客户经理" value={keyword} onChange={(event) => setKeyword(event.target.value)} /></label>
        <label>标注<select value={mark} onChange={(event) => setMark(event.target.value)}><option value="active">不含忽略</option><option value="all">全部</option>{Object.entries(markLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>状态<select value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">全部</option><option value="正常在用">正常在用</option><option value="停机执行中">停机执行中</option></select></label>
        <span>{loading ? '加载中' : view === 'groups' ? `${groups.length} 个集团 · ${rows.length} 条` : `${rows.length} 条`}</span>
        <button type="button" onClick={() => setShowSettings((value) => !value)}><Mail size={16} />客户经理邮箱</button>
        <button type="button" title="每位客户经理一封邮件，列出其名下全部欠费的在用专线" disabled={loading || !all.length} onClick={() => { setNotice(''); setShowDigest(true); }}><MailPlus size={16} />汇总发送</button>
      </div>
      {showSettings && <WarningMailSettings onClose={() => setShowSettings(false)} />}
      {notice && <p role="status">{notice}</p>}
      <InlineError message={state.error} onRetry={reload} />
      <InlineError message={error} />
      <div className="operations-table-wrap">
        {view === 'groups' ? (
          <table className="warning-table">
            <thead><tr><th>集团</th><th>客户经理</th><th className="num">欠费专线</th><th>最长约合</th><th className="num">欠费合计（元）</th><th>标注</th><th className="operations-actions-cell">操作</th></tr></thead>
            <tbody>
              {groups.map((group) => (
                <tr key={group.key} className={group.marks.ignore === group.rows.length ? 'operations-ignored' : ''}>
                  <td className="operations-group-cell"><button type="button" className="operations-link" title="查看该集团欠费的专线" onClick={() => { setKeyword(group.group_code || group.rows[0].group_product_code || ''); setView('lines'); }}>{group.group_name || '未填写集团名称'}</button><small>{groupLink(group)}</small></td>
                  <td>{group.managers.join('、') || '—'}</td>
                  <td className="num operations-stack-cell">{group.rows.length}{group.stopping > 0 && <small className="ext-missing">停机执行中 {group.stopping}</small>}</td>
                  <td>{months(group.worst)}</td>
                  <td className="num">{money(group.total)}</td>
                  <td className="operations-stack-cell">{Object.entries(markLabels).filter(([key]) => group.marks[key] > 0).map(([key, label]) => (group.marks[key] === group.rows.length ? label : `${label} ${group.marks[key]}`)).join('、')}{group.rows.length === 1 && <MarkNote row={group.rows[0]} />}</td>
                  <td className="operations-actions-cell"><div className="operations-row-actions">{actions(group.rows.map((row) => row.id), group.marks)}</div></td>
                </tr>
              ))}
              {!groups.length && <tr><td colSpan="7" className="empty">{empty}</td></tr>}
            </tbody>
          </table>
        ) : (
          <table className="warning-table">
            <thead><tr><th>集团</th><th>集团产品编码 / 账户</th><th>产品 / 状态</th><th>客户经理</th><th>约合</th><th className="num">总欠费（元）</th><th className="num">月资费（元）</th><th>标注</th><th className="operations-actions-cell">操作</th></tr></thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className={row.mark === 'ignore' ? 'operations-ignored' : ''}>
                  <td className="operations-group-cell"><button type="button" className="operations-link" onClick={() => onOpenLine(row.id)}>{row.group_name || '查看专线'}</button><small>{groupLink(row)}</small></td>
                  <td className="operations-stack-cell"><CopyCode value={row.group_product_code} label="集团产品编码" /><small>{row.group_product_account_id || '—'}</small></td>
                  <td className="operations-stack-cell">{row.product_name || '—'}<small className={row.status === '停机执行中' ? 'ext-missing' : undefined}>{row.status}</small></td>
                  <td>{row.manager_name || '—'}</td>
                  <td>{months(row)}</td>
                  <td className="num">{money(row.total_arrears)}</td>
                  <td className="num">{row.monthly_fee > 0 ? displayMoney(row.monthly_fee) : '—'}</td>
                  <td className="operations-stack-cell">{markLabels[row.mark]}<MarkNote row={row} /></td>
                  <td className="operations-actions-cell"><div className="operations-row-actions">
                    <button type="button" title="给客户经理发送这条专线的催缴邮件" disabled={saving} onClick={() => { setNotice(''); setMailRow(row); }}><Mail size={14} />邮件</button>
                    {actions([row.id], { unmarked: 0, remind: 0, ignore: 0, [row.mark]: 1 })}
                  </div></td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan="9" className="empty">{empty}</td></tr>}
            </tbody>
          </table>
        )}
      </div>
      {showDigest && <WarningDigestDialog kind="arrears" asOf={data.asOf} kpiMode={kpiMode} onClose={() => setShowDigest(false)} onConfigure={() => { setShowDigest(false); setShowSettings(true); }} onSent={(ids) => { setNotice(`催缴邮件已提交发送，${ids.length} 条专线已标为“已催缴”`); reload(); }} />}
      {mailRow && <WarningMailDialog kind="arrears" row={mailRow} asOf={data.asOf} kpiMode={kpiMode} onClose={() => setMailRow(null)} onConfigure={() => { setMailRow(null); setShowSettings(true); }} onQueued={(_id, result) => { setNotice(`催缴邮件已提交至 ${result.recipient} 的发送队列`); reload(); }} />}
    </>
  );
}
