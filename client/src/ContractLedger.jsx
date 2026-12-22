import React, { useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { FileSpreadsheet, Link2, Search, Upload, X } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import ContractDialog, { ContractState, ContractValidity, contractNumber } from './ContractDialogs.jsx';
import { InlineError } from './components/Feedback.jsx';
import { saveWorkbook } from './saveFile.js';
import { beijingTime, displayMoney } from './utils.js';

const pageSize = 100;
const day = (value) => value || '—';

function PreviewList({ title, list }) {
  if (!list.count) return null;
  return (
    <details className="ext-source">
      <summary>{title} {list.count}</summary>
      <ul className="ext-history">
        {list.shown.map((text, index) => <li key={index}>{text}</li>)}
        {list.count > list.shown.length && <li>其余 {list.count - list.shown.length} 项未列出</li>}
      </ul>
    </details>
  );
}

// Reading the file changes nothing until it is confirmed.
function ImportPanel({ onClose, onDone }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function choose(event) {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) return;
    setBusy(true);
    setError('');
    setPreview(null);
    const form = new FormData();
    form.append('file', file);
    try {
      setPreview(await requestJson('/contracts/preview', { method: 'POST', body: form }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
      input.value = '';
    }
  }

  async function commit() {
    setBusy(true);
    setError('');
    try {
      onDone(await requestJson('/contracts/commit', jsonBody('POST', { token: preview.token })));
    } catch (failure) {
      setError(failure.message);
      setPreview(null);
      setBusy(false);
    }
  }

  const nothing = preview && !preview.added && !preview.updated;
  return (
    <section className="rev-import-panel" aria-label="导入合同台账">
      <div className="contract-section-head contract-import-head">
        <h3>导入合同台账</h3>
        <button type="button" title="关闭导入" aria-label="关闭导入" disabled={busy} onClick={onClose}><X size={16} /></button>
      </div>
      <div className="rev-import-file">
        <FileSpreadsheet size={28} />
        <div>
          <strong>{preview?.fileName || '合同台账'}</strong>
          <small>Excel · 按合同台账模板的列名读取 · 同一合同序号再次导入时更新，空白格不清除已有内容</small>
        </div>
        <label className="rev-upload">{busy ? '处理中…' : '选择文件'}<input type="file" accept=".xlsx,.xls" onChange={choose} disabled={busy} /></label>
      </div>
      <InlineError message={error} />
      {preview && (
        <>
          <dl className="strategic-preview">
            <dt>可导入</dt><dd>{preview.rowCount} 份：新增 {preview.added}，更新 {preview.updated}，无变化 {preview.unchanged}</dd>
            {preview.missing.length > 0 && <><dt>文件里没有的列</dt><dd>{preview.missing.join('、')}</dd></>}
          </dl>
          <PreviewList title="不会导入" list={preview.rejected} />
          <PreviewList title="需要留意" list={preview.issues} />
          <PreviewList title="将更新的合同" list={{ count: preview.changes.count, shown: preview.changes.shown.map((item) => `${item.contract} ${item.groupName}：${item.changes.map((change) => `${change.label} ${change.from ?? '空'} → ${change.to}`).join('；')}`) }} />
          <PreviewList title="没有十类专线产品，不需要匹配" list={preview.ignoredOnly} />
          <PreviewList title="合同编号重复（按合同序号分别保留）" list={preview.repeatedNumbers} />
          <PreviewList title="台账里没有的集团（可搜索其他集团的专线来匹配）" list={preview.unknownGroups} />
          <div className="rev-actions contract-import-actions">
            <button type="button" className="primary" disabled={busy || nothing} onClick={commit}><Upload size={16} />{busy ? '正在导入…' : nothing ? '没有变化' : '确认导入'}</button>
          </div>
        </>
      )}
    </section>
  );
}

// What the list can be narrowed to, beyond a single state.
const viewTests = {
  '': () => true,
  due: (row) => row.due,
  unmatched: (row) => row.unmatched,
  valid: (row) => row.validity === 'valid',
  invalid: (row) => row.validity === 'invalid',
  extended: (row) => row.extended === 'auto'
};

/**
 * 合同台账: contracts from the imported ledger, matched by hand to the lines they cover, and how
 * close each is to its end. Nearest end first, then those still to match.
 */
export default function ContractLedger({ ref, refreshToken, tabs, focus, onOpenLine, onLinesChanged }) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState(null);
  const [view, setView] = useState(focus?.view || '');
  const [keyword, setKeyword] = useState('');
  const [manager, setManager] = useState('');
  const [shown, setShown] = useState(pageSize);
  const [open, setOpen] = useState(null);
  const [error, setError] = useState('');
  const reload = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: '' }));
    requestJson('/contracts', { signal: controller.signal })
      .then((data) => setState({ loading: false, data, error: '' }))
      .catch((failure) => { if (!isAbort(failure)) setState((current) => ({ ...current, loading: false, error: failure.message })); });
    return () => controller.abort();
  }, [revision, refreshToken]);

  useEffect(() => { if (focus?.view !== undefined) setView(focus.view); }, [focus]);
  useEffect(() => setShown(pageSize), [view, keyword, manager]);

  const data = state.data;
  const all = data?.rows || [];
  const states = data?.states || {};
  const validities = data?.validities || {};
  const managers = useMemo(() => [...new Set(all.flatMap((row) => row.managers))].sort((a, b) => a.localeCompare(b, 'zh-CN')), [all]);
  const rows = useMemo(() => {
    const words = keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const test = viewTests[view] || ((row) => row.state === view);
    return all.filter((row) => test(row) && (!manager || row.managers.includes(manager))
      && words.every((word) => `${row.contract_no || ''} ${row.serial_no || ''} ${row.group_name || ''} ${row.group_code || ''} ${row.product_name || ''} ${row.contract_name || ''} ${row.creator || ''} ${row.managers.join(' ')} ${row.line_codes.join(' ')}`.toLowerCase().includes(word)));
  }, [all, view, keyword, manager]);
  const countOf = (key) => all.filter((row) => row.state === key).length;

  // The next contract still to match, after the open one in the list as shown.
  const nextUnmatched = open ? [...rows.slice(rows.findIndex((row) => row.id === open.id) + 1), ...rows].find((row) => row.unmatched && row.id !== open.id) : null;

  useImperativeHandle(ref, () => ({
    refresh: reload,
    openImport: () => setImporting(true),
    exportData: async () => {
      if (!data) return;
      setError('');
      try {
        const module = await import('xlsx');
        const XLSX = module.default || module;
        // The ledger's own columns first, under their own names, so the file can be imported again.
        const extra = ['客户经理', '当前到期日', '是否顺延', '剩余天数', '到期情况', '匹配专线条数', '匹配的集团产品编码', '续约登记', '续约到期日', '续约说明'];
        const sheet = XLSX.utils.json_to_sheet(rows.map((row) => ({
          ...Object.fromEntries(data.columns.map((column) => [column.label, row[column.field] ?? ''])),
          // The ledger's own word where it has one; otherwise what the dates say.
          状态: row.status_text || data.validities[row.validity] || '',
          客户经理: row.managers.join('、'), 当前到期日: row.effective_end || '', 是否顺延: { auto: '默认顺延', manual: '已续约', import: '已顺延' }[row.extended] || '', 剩余天数: row.days_left ?? '', 到期情况: states[row.state],
          匹配专线条数: row.line_count, 匹配的集团产品编码: row.line_codes.join('、'),
          续约登记: { renewed: '已续约', ended: '不续约' }[row.renewal] || '', 续约到期日: row.renewal_until || '', 续约说明: row.renewal_note || ''
        })), { header: [...data.columns.map((column) => column.label), ...extra] });
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, sheet, '合同台账');
        await saveWorkbook(XLSX, book, `合同台账-${data.today}.xlsx`);
      } catch (failure) {
        setError(`导出失败：${failure.message}`);
      }
    }
  }), [data, rows]);

  function changed() {
    reload();
    onLinesChanged?.();
  }

  const tiles = data ? [
    ['due30', '30 天内到期', data.summary.due30], ['due60', '31–60 天到期', data.summary.due60],
    ['due90', '61–90 天到期', data.summary.due90], ['unmatched', '待匹配专线', data.summary.unmatched]
  ] : [];

  return (
    <main className="page ext-page contract-page">
      {tabs}
      <section className="operations-heading">
        <div>
          <h2>合同台账</h2>
          {data?.latestImport && <p className="operations-rule">最近导入 {data.latestImport.file_name} · {beijingTime(data.latestImport.imported_at)}</p>}
        </div>
        <button type="button" className="primary" onClick={() => setImporting(true)}><Upload size={16} /> 导入合同</button>
      </section>
      <InlineError message={state.error} onRetry={reload} />
      <InlineError message={error} />
      {message && <p role="status" className={message.warn ? 'ext-warn' : 'contract-done'}>{message.text}</p>}
      {importing && (
        <ImportPanel
          onClose={() => setImporting(false)}
          onDone={(result) => {
            setImporting(false);
            setMessage({ warn: Boolean(result.backupError), text: `导入完成：新增 ${result.added} 份，更新 ${result.updated} 份。${result.backupError ? `导入前的自动备份没有成功（${result.backupError}），请到“设置”查看。` : ''}` });
            if (result.added) setView('unmatched');
            changed();
          }}
        />
      )}
      {data && all.length > 0 && (
        <section className="operations-summary contract-tiles" aria-label="合同概览">
          {tiles.map(([key, label, count]) => (
            <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(view === key ? '' : key)}>
              <span>{label}</span><strong className={count && key !== 'due90' ? 'operations-remind' : undefined}>{count}</strong>
            </button>
          ))}
        </section>
      )}
      <div className="operations-filters">
        <label className="operations-search"><Search size={17} /><input aria-label="搜索合同" placeholder="合同编号、序号、集团、产品、客户经理或集团产品编码" value={keyword} onChange={(event) => setKeyword(event.target.value)} /></label>
        <label>状态
          <select value={view} onChange={(event) => setView(event.target.value)}>
            <option value="">全部（{all.length}）</option>
            <option value="due">90 天内到期（{data?.summary.due ?? 0}）</option>
            <option value="unmatched">待匹配专线（{data?.summary.unmatched ?? 0}）</option>
            <option value="valid">生效中（{all.filter(viewTests.valid).length}）</option>
            <option value="invalid">已失效（{all.filter(viewTests.invalid).length}）</option>
            <option value="extended">默认顺延（{all.filter(viewTests.extended).length}）</option>
            {Object.entries(states).map(([key, label]) => <option key={key} value={key}>{label}（{countOf(key)}）</option>)}
          </select>
        </label>
        <label>客户经理<select value={manager} onChange={(event) => setManager(event.target.value)}><option value="">全部</option>{managers.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
        <span>{state.loading ? '加载中' : `${rows.length} 份`}</span>
      </div>
      <div className="operations-table-wrap">
        <table className="warning-table ext-table contract-table">
          <thead><tr><th>合同</th><th>集团</th><th>产品</th><th className="num">金额（元）</th><th>当前合同期</th><th>状态</th><th>到期情况</th><th className="num">专线</th><th>客户经理</th><th className="operations-actions-cell">操作</th></tr></thead>
          <tbody>
            {rows.slice(0, shown).map((row) => (
              <tr key={row.id}>
                <td className="operations-stack-cell"><button type="button" className="operations-link" onClick={() => setOpen({ id: row.id, matching: false })}>{contractNumber(row)}</button><small>{row.contract_no && row.serial_no ? row.serial_no : row.contract_type || ''}</small></td>
                <td className="operations-group-cell"><strong className="ext-name">{row.group_name || '—'}</strong><small>{row.group_code || '—'}</small></td>
                <td className="operations-stack-cell ext-wrap">{row.product_name || '—'}<small>{row.remark || ''}</small></td>
                <td className="num">{displayMoney(row.total_amount)}</td>
                <td className="operations-stack-cell">{day(row.effective_start)}<small>至 {day(row.effective_end)}{row.end_estimated && row.effective_end === row.end_date ? '（推算）' : ''}</small></td>
                <td className="operations-stack-cell"><ContractValidity row={row} validities={validities} /></td>
                <td className="operations-stack-cell contract-state-cell"><ContractState row={row} states={states} /></td>
                <td className="num operations-stack-cell">{row.line_count || (row.state === 'noline' ? '无需匹配' : <span className="ext-missing">待匹配</span>)}{row.cancelled_count > 0 && <small>已销户 {row.cancelled_count}</small>}</td>
                <td>{row.managers.join('、') || '—'}</td>
                <td className="operations-actions-cell">
                  <div className="operations-row-actions">
                    <button type="button" onClick={() => setOpen({ id: row.id, matching: true })}><Link2 size={14} />{row.line_count ? '调整匹配' : '匹配专线'}</button>
                    <button type="button" onClick={() => setOpen({ id: row.id, matching: false })}>续约登记</button>
                  </div>
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan="10" className="empty">{state.loading ? '正在加载…' : state.error ? '加载失败，请重试' : all.length ? '没有符合条件的合同' : '还没有合同，点“导入合同”导入合同台账'}</td></tr>}
          </tbody>
        </table>
      </div>
      {rows.length > shown && <div className="contract-more"><button type="button" onClick={() => setShown((value) => value + pageSize)}>再显示 {Math.min(pageSize, rows.length - shown)} 份（共 {rows.length} 份）</button></div>}
      {open && data && (
        <ContractDialog
          key={open.id}
          id={open.id}
          startMatching={open.matching}
          columns={data.columns}
          states={states}
          validities={validities}
          hasNext={Boolean(nextUnmatched)}
          onClose={() => setOpen(null)}
          onChanged={changed}
          onNext={() => setOpen(nextUnmatched ? { id: nextUnmatched.id, matching: true } : null)}
          onOpenLine={(id) => { setOpen(null); onOpenLine(id); }}
        />
      )}
    </main>
  );
}
