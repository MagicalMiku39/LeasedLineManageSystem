import React, { useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { ClipboardCheck, Search, X } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import CopyCode from './components/CopyCode.jsx';
import { InlineError } from './components/Feedback.jsx';
import { PageSide } from './components/PageHead.jsx';
import { saveWorkbook } from './saveFile.js';
import { beijingTime, displayMoney, money } from './utils.js';

const open = (row) => row.result !== 'normal';
const day = (value) => (value ? String(value).slice(0, 10) : '—');

function CheckDialog({ row, results, onClose, onSaved }) {
  const [result, setResult] = useState(row.result);
  const [note, setNote] = useState(row.note || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await requestJson(`/zero-billing/${row.id}`, jsonBody('PATCH', { result, note })));
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return (
    <div className="modal-mask" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) onClose(); }}>
      <form className="modal kpi-progress-dialog" role="dialog" aria-modal="true" aria-label="零出账核查" onSubmit={save}>
        <header className="kpi-progress-head">
          <h3>核查 · {row.group_product_code}</h3>
          <button type="button" className="kpi-progress-close" aria-label="关闭" title="关闭" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <div className="kpi-progress-body">
          <p className="contract-facts">{[row.group_name, row.product_name, `${day(row.start_time)} 开通`, row.monthly_fee > 0 ? `月资费 ${displayMoney(row.monthly_fee)} 元` : '没有月资费'].filter(Boolean).join(' · ')}</p>
          <div className="contract-renewal zero-check-fields">
            <label>核查结果
              <select autoFocus value={result} disabled={busy} onChange={(event) => setResult(event.target.value)}>
                {Object.entries(results).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            {result !== 'unchecked' && (
              <label>说明（可不填）
                <input maxLength={200} value={note} disabled={busy} placeholder="如：与总部合并出账" onChange={(event) => setNote(event.target.value)} />
              </label>
            )}
            <button type="submit" className="primary" disabled={busy || (result === row.result && note.trim() === (row.note || ''))}>{busy ? '保存中…' : '保存'}</button>
          </div>
          <InlineError message={error} />
        </div>
      </form>
    </div>
  );
}

/**
 * 零出账核查: lines in service that billed nothing for half a year, to be checked one by one. By
 * default those with a fee that have been open for all of it.
 */
export default function ZeroBilling({ ref, kpiMode, refreshToken, onOpenLine, onOpenGroup }) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [keyword, setKeyword] = useState('');
  const [result, setResult] = useState('open');
  const [suspectOnly, setSuspectOnly] = useState(true);
  const [checking, setChecking] = useState(null);
  const [error, setError] = useState('');
  const reload = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: '' }));
    requestJson(`/zero-billing?${new URLSearchParams({ kpiMode: kpiMode ? '1' : '0' })}`, { signal: controller.signal })
      .then((data) => setState({ loading: false, data, error: '' }))
      .catch((failure) => { if (!isAbort(failure)) setState({ loading: false, data: null, error: failure.message }); });
    return () => controller.abort();
  }, [kpiMode, refreshToken, revision]);

  const { data, loading } = state;
  const results = data?.results || {};
  const scoped = useMemo(() => (data?.rows || []).filter((row) => !suspectOnly || row.suspect), [data, suspectOnly]);
  const rows = useMemo(() => {
    const word = keyword.trim().toLowerCase();
    return scoped.filter((row) => (result === 'all' || (result === 'open' ? open(row) : row.result === result))
      && [row.group_code, row.group_name, row.group_product_code, row.group_user_name, row.product_name, row.manager_name].some((value) => String(value || '').toLowerCase().includes(word)));
  }, [scoped, keyword, result]);
  const count = (key) => scoped.filter((row) => row.result === key).length;
  const month = data?.revenueMonth;

  useImperativeHandle(ref, () => ({
    refresh: reload,
    exportData: async () => {
      if (loading || !rows.length) return;
      setError('');
      try {
        const module = await import('xlsx');
        const XLSX = module.default || module;
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows.map((row) => ({
          集团编码: row.group_code || '', 集团名称: row.group_name || '', 集团产品编码: row.group_product_code || '', 专线名称: row.group_user_name || '', 产品名称: row.product_name || '',
          客户经理: row.manager_name || '', 开通日期: row.start_time ? day(row.start_time) : '', 月资费: row.monthly_fee || '', ...(month ? { [`集团${month}专线收入`]: row.group_line_revenue ?? '' } : {}),
          核查结果: results[row.result], 说明: row.note || '', 核查时间: row.checked_at ? beijingTime(row.checked_at) : '', 核查人: row.checked_by || ''
        }))), '零出账核查');
        await saveWorkbook(XLSX, book, `零出账核查-${data.asOf}.xlsx`);
      } catch (failure) { setError(`导出失败：${failure.message}`); }
    }
  }), [rows, loading, data]);

  return (
    <>
      {data && <PageSide><span className="subtle">数据截至 {data.asOf} 导入的台账 · 正常在用、最近半年出账为 0</span></PageSide>}
      <section className="operations-summary" aria-label="核查概览">
        <div><span>未核查</span><strong className="operations-remind">{data ? count('unchecked') : '—'}</strong></div>
        <div><span>漏出账待处理</span><strong>{data ? count('missing') : '—'}</strong></div>
        <div><span>已处理待出账</span><strong>{data ? count('fixed') : '—'}</strong></div>
        <div><span>以上三项月资费（元）</span><strong>{data ? money(scoped.filter(open).reduce((sum, row) => sum + Math.round(row.monthly_fee * 100), 0) / 100) : '—'}</strong></div>
      </section>
      <div className="operations-filters">
        <label className="operations-search"><Search size={16} aria-hidden="true" /><input aria-label="搜索零出账专线" placeholder="集团、集团产品编码、专线名称、产品或客户经理" value={keyword} onChange={(event) => setKeyword(event.target.value)} /></label>
        <label>核查结果<select value={result} onChange={(event) => setResult(event.target.value)}><option value="open">不含无需出账</option><option value="all">全部</option>{Object.entries(results).map(([key, label]) => <option key={key} value={key}>{label}（{count(key)}）</option>)}</select></label>
        <label className="ext-check"><input type="checkbox" checked={suspectOnly} onChange={(event) => setSuspectOnly(event.target.checked)} /> 只看有资费且开通满半年</label>
        <span>{loading ? '加载中' : `${rows.length} 条`}</span>
      </div>
      <InlineError message={state.error} onRetry={reload} />
      <InlineError message={error} />
      <div className="operations-table-wrap">
        <table className="warning-table ext-table">
          <thead><tr><th>集团</th><th>集团产品编码 / 名称</th><th>产品</th><th>客户经理</th><th>开通日期</th><th className="num">月资费（元）</th>{month && <th className="num">集团 {month} 专线收入（元）</th>}<th>核查结果</th><th className="operations-actions-cell">操作</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className={row.result === 'normal' ? 'operations-ignored' : ''}>
                <td className="operations-group-cell"><button type="button" className="operations-link" onClick={() => onOpenLine(row.id)}>{row.group_name || '查看专线'}</button><small>{row.group_code && onOpenGroup ? <button type="button" className="group-link" title="查看集团档案" onClick={() => onOpenGroup(row.group_code)}>{row.group_code} · 集团档案</button> : row.group_code || '—'}</small></td>
                <td className="operations-stack-cell ext-wrap"><CopyCode value={row.group_product_code} label="集团产品编码" /><small>{row.group_user_name || ''}</small></td>
                <td>{row.product_name || '—'}</td>
                <td>{row.manager_name || '—'}</td>
                <td>{day(row.start_time)}</td>
                <td className="num">{row.monthly_fee > 0 ? displayMoney(row.monthly_fee) : '—'}</td>
                {month && <td className="num">{row.group_line_revenue === null ? '—' : displayMoney(row.group_line_revenue)}</td>}
                <td className="operations-stack-cell ext-wrap"><span className={row.result === 'unchecked' || row.result === 'missing' ? 'ext-missing' : undefined}>{results[row.result]}</span>{row.note && <small>{row.note}</small>}{row.checked_at && <small>{beijingTime(row.checked_at).slice(0, 10)}{row.checked_by ? ` · ${row.checked_by}` : ''}</small>}</td>
                <td className="operations-actions-cell"><div className="operations-row-actions"><button type="button" onClick={() => setChecking(row)}><ClipboardCheck size={14} />核查</button></div></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={month ? 9 : 8} className="empty">{loading ? '正在加载…' : state.error ? '加载失败，请重试' : scoped.length ? '没有符合条件的专线' : '没有需要核查的零出账专线'}</td></tr>}
          </tbody>
        </table>
      </div>
      {checking && (
        <CheckDialog
          row={checking}
          results={results}
          onClose={() => setChecking(null)}
          onSaved={(saved) => {
            setChecking(null);
            setState((current) => ({ ...current, data: { ...current.data, rows: current.data.rows.map((row) => (row.id === saved.id ? { ...row, ...saved } : row)) } }));
          }}
        />
      )}
    </>
  );
}
