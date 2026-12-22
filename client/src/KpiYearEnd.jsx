import React, { useState } from 'react';
import { CalendarClock, Lock, LockOpen } from 'lucide-react';
import { jsonBody, requestJson } from './api.js';
import { InlineError } from './components/Feedback.jsx';
import { beijingDate, beijingTime, netClass, signedNumber } from './utils.js';

/** The years the page can show; next year is there so its target and forecasts can be set ahead. */
export function KpiYearSwitch({ years, thisYear, value, onChange }) {
  return (
    <div className="scope-actions kpi-years" role="group" aria-label="年度">
      {years.map((year) => (
        <button key={year} type="button" aria-pressed={year === value} onClick={() => onChange(year)}>
          {year} 年{year > thisYear ? '（提前设置）' : ''}
        </button>
      ))}
    </div>
  );
}

/**
 * A finished year's result: live from the ledger until it is settled, then kept as it was. A
 * settled year also shows what the ledger comes to now, so later changes do not go unseen.
 */
export function KpiYearSettle({ data, disabled, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const { year, settled, actual, lastImportAt } = data;
  // December's last lines only arrive with a list exported after the year is over.
  const stale = !lastImportAt || beijingDate(new Date(lastImportAt)) < `${year + 1}-01-01`;

  async function send(method) {
    setBusy(true);
    setError('');
    try {
      await requestJson(`/kpi/years/${year}/settle`, jsonBody(method, {}));
      setConfirming(false);
      onChanged();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  const rows = settled && [['新增', 'added'], ['销户', 'cancelled'], ['净增', 'net']];
  return (
    <section className="kpi-panel" aria-label="年终定格">
      <h3>年终定格</h3>
      <InlineError message={error} />
      {settled ? (
        <>
          <p className="kpi-settle-text">{beijingTime(settled.at)} 由 {settled.by || '—'} 定格，依据 {beijingTime(settled.lastImportAt)} 导入的台账。</p>
          <div className="table-scroll kpi-settle-table">
            <table className="data-table kpi-table">
              <thead><tr><th>全年</th><th className="num">定格结果</th><th className="num">按当前台账</th><th className="num">相差</th></tr></thead>
              <tbody>
                {rows.map(([label, key]) => {
                  const change = settled.live[key] - actual[key];
                  return (
                    <tr key={key}>
                      <td>{label}</td><td className="num">{actual[key]}</td><td className="num">{settled.live[key]}</td>
                      <td className={`num ${netClass(change)}`}>{signedNumber(change)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="kpi-settle-actions">
            <button type="button" className={confirming ? 'kpi-danger' : ''} disabled={busy || disabled} onClick={() => (confirming ? send('DELETE') : setConfirming(true))}>
              <LockOpen size={15} /> {confirming ? '确认取消定格' : '取消定格'}
            </button>
            {confirming && <button type="button" disabled={busy} onClick={() => setConfirming(false)}>保留</button>}
          </div>
        </>
      ) : (
        <>
          <p className="kpi-settle-text">{year} 年的结果目前随台账变化。定格后，目标、新增、销户、每月走势和客户经理净增保持不变。</p>
          {stale && <p className="kpi-settle-stale" role="status">{lastImportAt ? `最近一次导入是 ${beijingDate(new Date(lastImportAt))}` : '还没有导入过台账'}，{year} 年 12 月的数据可能不全。</p>}
          <div className="kpi-settle-actions">
            <button type="button" className="primary" disabled={busy || disabled} onClick={() => send('POST')}><Lock size={15} /> {busy ? '定格中…' : `定格 ${year} 年结果`}</button>
          </div>
        </>
      )}
    </section>
  );
}

/** Moves the listed forecasts a finished year left open to one month, all together. */
export function KpiCarryOver({ rows, months, disabled, onChanged }) {
  const [month, setMonth] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!rows.length) return null;
  const target = month || `${months[0].year}-${months[0].month}`;
  const [year, number] = target.split('-').map(Number);

  async function move() {
    setBusy(true);
    setError('');
    try {
      await requestJson('/kpi/forecasts/carry-over', jsonBody('POST', { ids: rows.map((row) => row.id), year, month: number }));
      onChanged();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setConfirming(false);
      setBusy(false);
    }
  }

  return (
    <div className="kpi-carry" role="group" aria-label="批量顺延">
      <label>
        列表中 {rows.length} 项未落地的预计顺延到
        <select value={target} disabled={busy} onChange={(event) => { setMonth(event.target.value); setConfirming(false); }}>
          {months.map((item) => <option key={`${item.year}-${item.month}`} value={`${item.year}-${item.month}`}>{item.year}年{item.month}月</option>)}
        </select>
      </label>
      <button type="button" className={confirming ? 'primary' : ''} disabled={busy || disabled} onClick={() => (confirming ? move() : setConfirming(true))}>
        <CalendarClock size={15} /> {busy ? '顺延中…' : confirming ? `确认顺延 ${rows.length} 项` : '批量顺延'}
      </button>
      {confirming && !busy && <button type="button" onClick={() => setConfirming(false)}>取消</button>}
      <InlineError message={error} />
    </div>
  );
}
