import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Link2, Search, Trash2, X } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import DateInput from './components/DateInput.jsx';
import { InlineError } from './components/Feedback.jsx';
import { beijingTime, displayMoney } from './utils.js';

const day = (value) => (value ? String(value).slice(0, 10) : '—');
export const contractNumber = (row) => row.contract_no || row.serial_no || '无编号';

const extensionWords = { auto: '默认顺延', manual: '已续约', import: '已顺延' };

/** 生效中 or 已失效, and whether that is by an extension. */
export function ContractValidity({ row, validities }) {
  return (
    <>
      <span className={`status-pill contract-${row.validity || 'undated'}`}>{validities[row.validity] || '未知'}</span>
      {row.extended && row.validity !== 'invalid' && <small>{extensionWords[row.extended]}</small>}
    </>
  );
}

/** How far from its end, or why there is nothing to wait for. */
export function ContractState({ row, states }) {
  const days = row.days_left;
  const left = days === null ? '' : days < 0 ? `已过 ${-days} 天` : days === 0 ? '今天到期' : `还有 ${days} 天`;
  if (row.due) return <span className={`status-pill contract-${row.state}`}>{left}</span>;
  if (row.state === 'active') return <span>{left}</span>;
  if (row.state === 'noline') return <span>{left || '—'}<small>非十类专线</small></span>;
  if (row.state === 'replaced') return <span>已签新合同<small>{row.replaced_by}</small></span>;
  if (row.state === 'expired') return <span className="ext-missing">{left}<small>{row.line_count ? '' : '待匹配专线'}</small></span>;
  if (row.state === 'ended') return <span>不续约<small className={row.open_count > 0 && days < 0 ? 'ext-missing' : undefined}>{left}{row.open_count > 0 && days < 0 ? `，${row.open_count} 条专线未销户` : ''}</small></span>;
  return <span>{states[row.state]}</span>;
}

function LineFacts({ line }) {
  const ends = [line.a_end_address && `A 端 ${line.a_end_address}`, line.z_end_address && `Z 端 ${line.z_end_address}`].filter(Boolean);
  return (
    <span>
      <strong>{line.group_product_code}</strong>
      {line.missing ? <small className="ext-missing">台账里已没有这条专线</small> : (
        <>
          <small>{[line.product_name, line.bandwidth, line.status, `${day(line.start_time)} 开通`, line.manager_name].filter(Boolean).join(' · ')}</small>
          {line.group_user_name && <small>{line.group_user_name}</small>}
          {ends.length > 0 && <small>{ends.join('；')}</small>}
        </>
      )}
    </span>
  );
}

// Choosing the lines by hand. A search looks through the whole ledger; what was ticked stays ticked.
function MatchLines({ contract, matched, hasNext, onBack, onSaved }) {
  const [chosen, setChosen] = useState(() => new Set(matched.map((line) => line.group_product_code)));
  const [keyword, setKeyword] = useState('');
  const [state, setState] = useState({ loading: true, lines: [], limited: false, error: '' });
  // What the list shows: lines of the ten products, one product of the contract, or the others.
  const [view, setView] = useState('ten');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const term = keyword.trim();
    const timer = setTimeout(() => {
      setState((current) => ({ ...current, loading: true, error: '' }));
      requestJson(`/contracts/${contract.id}/candidates?${new URLSearchParams({ q: term })}`, { signal: controller.signal })
        .then((data) => { setState({ loading: false, ...data, error: '' }); setView('ten'); })
        .catch((failure) => { if (!isAbort(failure)) setState({ loading: false, lines: [], limited: false, error: failure.message }); });
    }, term ? 300 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [contract.id, keyword]);

  const initial = useMemo(() => new Set(matched.map((line) => line.group_product_code)), [matched]);
  const changed = chosen.size !== initial.size || [...chosen].some((code) => !initial.has(code));
  // Matched lines that the list does not hold (another group's, or gone from the ledger) stay in view.
  const listed = new Set(state.lines.map((line) => line.group_product_code));
  const extra = keyword.trim() || view !== 'ten' ? [] : matched.filter((line) => !listed.has(line.group_product_code));
  const others = state.lines.filter((line) => !line.ten);
  const ten = state.lines.filter((line) => line.ten);
  // A line of another product that is ticked shows among the rest, so it is not overlooked.
  const visible = view === 'ten' ? state.lines.filter((line) => line.ten || chosen.has(line.group_product_code)) : view === 'others' ? others : state.lines.filter((line) => line.product === view.slice(2));
  const products = (state.products || []).map((name) => {
    const lines = state.lines.filter((line) => line.product === name);
    return { name, count: lines.length, chosen: lines.filter((line) => chosen.has(line.group_product_code)).length };
  });
  const toggle = (code) => setChosen((current) => {
    const next = new Set(current);
    if (!next.delete(code)) next.add(code);
    return next;
  });

  async function save(next) {
    setBusy(true);
    setError('');
    try {
      await requestJson(`/contracts/${contract.id}/lines`, jsonBody('PUT', { codes: [...chosen] }));
      onSaved(next);
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="kpi-progress-body contract-match">
        <p className="contract-facts">
          {contract.group_name || '未填集团名称'} · {contract.product_name || '未填产品'} · {day(contract.start_date)} 至 {day(contract.effective_end)}
          {contract.total_amount !== null && ` · ${displayMoney(contract.total_amount)} 元`}
        </p>
        <label className="operations-search contract-search">
          <Search size={17} />
          <input aria-label="搜索全部专线" placeholder="默认列出该集团的专线；输入编码、集团、名称或地址搜索全部专线" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
        </label>
        {(state.lines.length > 0 || state.ignored?.length > 0) && (
          <div className="scope-actions contract-products" role="group" aria-label="按合同产品筛选">
            <button type="button" aria-pressed={view === 'ten'} onClick={() => setView('ten')}>十类专线（{ten.length}）</button>
            {products.map((item) => (
              <button key={item.name} type="button" aria-pressed={view === `p:${item.name}`} disabled={!item.count} onClick={() => setView(`p:${item.name}`)}>
                {item.name}（{item.chosen ? `已选 ${item.chosen} / ` : ''}{item.count}）
              </button>
            ))}
            {others.length > 0 && <button type="button" aria-pressed={view === 'others'} onClick={() => setView('others')}>其他产品（{others.length}）</button>}
            {state.ignored?.length > 0 && <span>{state.ignored.join('、')} 不需要匹配</span>}
          </div>
        )}
        <InlineError message={state.error || error} />
        <ul className="contract-lines">
          {[...extra, ...visible].map((line) => (
            <li key={line.group_product_code} className={chosen.has(line.group_product_code) ? 'contract-chosen' : undefined}>
              <label>
                <input type="checkbox" checked={chosen.has(line.group_product_code)} disabled={busy} onChange={() => toggle(line.group_product_code)} />
                <LineFacts line={line} />
                <span className="contract-tags">
                  {line.cancelled && <span className="status-pill contract-cancelled">已销户</span>}
                  {(line.reasons || []).map((reason) => <span key={reason} className="status-pill">{reason}</span>)}
                  {line.contracts?.length > 0 && <small>已匹配 {line.contracts.join('、')}</small>}
                  {keyword.trim() && <small>{line.group_name}</small>}
                </span>
              </label>
            </li>
          ))}
        </ul>
        {!state.loading && !state.error && !extra.length && !visible.length && <p className="empty">{state.lines.length ? '这一类没有专线，可以切换到“其他产品”查看' : keyword.trim() ? '没有符合搜索的专线' : '台账里没有找到这个集团的专线，可以在上方搜索其他集团'}</p>}
        {state.loading && !state.lines.length && <p className="empty">正在读取专线…</p>}
        {state.limited && <p className="operations-rule">只显示前 {state.lines.length} 条，请输入更完整的内容。</p>}
      </div>
      <footer className="contract-footer">
        <button type="button" disabled={busy} onClick={onBack}><ArrowLeft size={15} /> 返回</button>
        <span>已选 {chosen.size} 条</span>
        {hasNext && <button type="button" disabled={busy || !changed} onClick={() => save(true)}>保存并匹配下一份</button>}
        <button type="button" className="primary" disabled={busy || !changed} onClick={() => save(false)}>{busy ? '保存中…' : '保存匹配'}</button>
      </footer>
    </>
  );
}

function RenewalForm({ contract, onSaved }) {
  const [status, setStatus] = useState(contract.renewal || '');
  const [until, setUntil] = useState(contract.renewal_until || '');
  const [note, setNote] = useState(contract.renewal_note || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty = status !== (contract.renewal || '') || (status === 'renewed' && until !== (contract.renewal_until || '')) || (status && note.trim() !== (contract.renewal_note || ''));

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await requestJson(`/contracts/${contract.id}/renewal`, jsonBody('PUT', { status: status || null, until: status === 'renewed' ? until : '', note }));
      onSaved();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="contract-renewal" onSubmit={save}>
      <label>
        是否续约
        <select value={status} disabled={busy} onChange={(event) => { setStatus(event.target.value); if (event.target.value === 'renewed' && !until) setUntil(contract.default_until || ''); }}>
          <option value="">未登记（到期后专线未销户，按原合同期顺延）</option>
          <option value="renewed">已续约</option>
          <option value="ended">不续约</option>
        </select>
      </label>
      {status === 'renewed' && (
        <label>
          续约到期日（默认按原合同期顺延）
          <DateInput value={until} disabled={busy} onChange={(event) => setUntil(event.target.value)} />
        </label>
      )}
      {status && (
        <label>
          说明（可不填）
          <input maxLength={200} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} />
        </label>
      )}
      <button type="submit" className="primary" disabled={busy || !dirty}>{busy ? '保存中…' : '保存登记'}</button>
      <InlineError message={error} />
    </form>
  );
}

function fieldText(column, value) {
  if (column.kind === 'number' && column.field === 'total_amount') return displayMoney(value);
  return String(value);
}

/** One contract: what the ledger says, the lines it covers, whether it was renewed, and its history. */
export default function ContractDialog({ id, startMatching, columns, states, validities, hasNext, onClose, onChanged, onNext, onOpenLine }) {
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [revision, setRevision] = useState(0);
  const [matching, setMatching] = useState(startMatching);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    requestJson(`/contracts/${id}`, { signal: controller.signal })
      .then((data) => setState({ loading: false, data, error: '' }))
      .catch((failure) => { if (!isAbort(failure)) setState({ loading: false, data: null, error: failure.message }); });
    return () => controller.abort();
  }, [id, revision]);

  const contract = state.data?.contract;
  function changed() {
    setRevision((value) => value + 1);
    onChanged();
  }

  async function remove() {
    setBusy(true);
    setError('');
    try {
      await requestJson(`/contracts/${id}`, { method: 'DELETE' });
      onChanged();
      onClose();
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return (
    <div className="modal-mask" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) onClose(); }}>
      <section className="modal kpi-progress-dialog ext-dialog contract-dialog" role="dialog" aria-modal="true" aria-label={matching ? '匹配专线' : '合同详情'}>
        <header className="kpi-progress-head">
          <h3>{matching ? '匹配专线' : '合同'}{contract ? ` · ${contractNumber(contract)}` : ''}</h3>
          <button type="button" className="kpi-progress-close" aria-label="关闭" title="关闭" autoFocus onClick={onClose}><X size={16} /></button>
        </header>
        {state.error && <div className="kpi-progress-body"><InlineError message={state.error} onRetry={() => setRevision((value) => value + 1)} /></div>}
        {state.loading && <div className="kpi-progress-body"><p className="empty">正在读取…</p></div>}
        {contract && matching && (
          <MatchLines
            contract={contract}
            matched={state.data.lines}
            hasNext={hasNext}
            onBack={() => (startMatching ? onClose() : setMatching(false))}
            onSaved={(next) => {
              if (next) { onChanged(); onNext(); return; }
              setMatching(false);
              changed();
            }}
          />
        )}
        {contract && !matching && (
          <div className="kpi-progress-body">
            <InlineError message={error} />
            <dl className="kpi-progress-facts contract-details">
              <dt>集团</dt><dd>{contract.group_name || '—'}{contract.group_code ? `（${contract.group_code}）` : ''}</dd>
              <dt>状态</dt><dd className="contract-state-cell"><ContractValidity row={contract} validities={validities} /></dd>
              <dt>合同期</dt><dd>{day(contract.start_date)} 至 {day(contract.end_date)}</dd>
              {contract.effective_end !== contract.end_date && <><dt>顺延期</dt><dd>{day(contract.effective_start)} 至 {day(contract.effective_end)}</dd></>}
              <dt>到期情况</dt><dd className="contract-state-cell"><ContractState row={contract} states={states} /></dd>
            </dl>
            <div className="contract-section-head">
              <h4>匹配的专线 {state.data.lines.length}</h4>
              <button type="button" onClick={() => setMatching(true)}><Link2 size={15} /> {state.data.lines.length ? '调整匹配' : '匹配专线'}</button>
            </div>
            {state.data.lines.length > 0 ? (
              <ul className="contract-lines contract-matched">
                {state.data.lines.map((line) => (
                  <li key={line.group_product_code}>
                    <div>
                      <LineFacts line={line} />
                      <span className="contract-tags">
                        {line.cancelled && <span className="status-pill contract-cancelled">已销户</span>}
                        {line.renewal_status && <small>填报：{line.renewal_status}</small>}
                        {!line.missing && <button type="button" className="text-button" onClick={() => onOpenLine(line.id)}>专线详情</button>}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="operations-rule">还没有匹配专线。</p>}
            <h4>续约登记</h4>
            <RenewalForm key={`${contract.id}:${contract.updated_at}`} contract={contract} onSaved={changed} />
            {contract.renewal && <p className="operations-rule">{contract.renewal_by || '—'} 于 {beijingTime(contract.renewal_at)} 登记</p>}
            {!contract.renewal && contract.renewal_value && <p className="operations-rule">导入的台账显示为{contract.renewal_value === 'renewed' ? '已续约' : '不续约'}，登记后以登记为准。</p>}
            <h4>合同信息</h4>
            <dl className="kpi-progress-facts contract-details">
              {columns.filter((column) => contract[column.field] !== null && contract[column.field] !== '').map((column) => (
                <React.Fragment key={column.field}>
                  <dt>{column.field === 'status_text' ? '状态（导入）' : column.label}</dt>
                  <dd>{fieldText(column, contract[column.field])}{column.field === 'end_date' && contract.end_estimated ? '（按有效期推算）' : ''}</dd>
                </React.Fragment>
              ))}
            </dl>
            <h4>记录</h4>
            <ul className="ext-history">
              {state.data.logs.map((item) => <li key={item.id}>{beijingTime(item.created_at)} · {item.created_by || '—'} · {item.detail}</li>)}
            </ul>
            <div className="kpi-settle-actions">
              <button type="button" className={confirming ? 'kpi-danger' : ''} disabled={busy} onClick={() => (confirming ? remove() : setConfirming(true))}><Trash2 size={14} /> {confirming ? '确认删除这份合同' : '删除合同'}</button>
              {confirming && <button type="button" disabled={busy} onClick={() => setConfirming(false)}>保留</button>}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
