import { Router } from 'express';
import { normalStatus } from './ledger-rules.js';
import { monthlyFeeSql } from './arrears.js';

/**
 * 零出账核查: lines in service that the daily list says billed nothing for half a year. With a fee
 * and half a year of service behind it, such a line may be going unbilled; each is checked by hand
 * and the finding kept.
 */
export const zeroResults = { unchecked: '未核查', missing: '漏出账待处理', fixed: '已处理待出账', normal: '无需出账' };
const openResults = ['unchecked', 'missing', 'fixed'];
const maxNote = 200;

// The same day six months earlier; a day that month lacks becomes its last.
export function halfYearBefore(day) {
  const [year, month, date] = day.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 - 6, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date, last));
  return target.toISOString().slice(0, 10);
}

export function createZeroBillingRouter({ db, leasedLineSource, currentUser, asOf, groupRevenue = () => null }) {
  const router = Router();
  db.exec(`CREATE TABLE IF NOT EXISTS line_zero_check (
    line_id INTEGER PRIMARY KEY REFERENCES leased_line(id) ON DELETE CASCADE,
    result TEXT NOT NULL CHECK(result IN ('missing', 'fixed', 'normal')),
    note TEXT, updated_by TEXT, updated_at TEXT NOT NULL
  )`);
  const status = "COALESCE(l.product_status_name, l.ledger_status, '')";

  function rows(query = {}) {
    const since = halfYearBefore(asOf());
    return db.prepare(
      `SELECT l.id, l.group_code, l.group_name, l.group_product_code, l.group_user_name, l.product_name, l.manager_name,
              l.start_time, ${monthlyFeeSql()} AS monthly_fee, COALESCE(l.total_arrears, 0) AS total_arrears,
              COALESCE(c.result, 'unchecked') AS result, c.note, c.updated_by AS checked_by, c.updated_at AS checked_at
       FROM ${leasedLineSource(query)} l LEFT JOIN line_zero_check c ON c.line_id = l.id
       WHERE ${status} = ? AND l.is_zero_billing_recent_6m = '是'`
    ).all(normalStatus).map((row) => ({
      ...row,
      // Worth a look: it has a fee, and has been open for the whole half year.
      suspect: row.monthly_fee > 0 && Boolean(row.start_time) && String(row.start_time).slice(0, 10) <= since
    })).sort((a, b) => b.monthly_fee - a.monthly_fee || a.id - b.id);
  }

  router.summary = (query = {}) => {
    const suspects = rows(query).filter((row) => row.suspect);
    const open = suspects.filter((row) => openResults.includes(row.result));
    return {
      lines: suspects.length, open: open.length, unchecked: suspects.filter((row) => row.result === 'unchecked').length,
      monthlyFee: Math.round(open.reduce((sum, row) => sum + row.monthly_fee, 0) * 100) / 100
    };
  };

  router.get('/', (req, res) => {
    const revenue = groupRevenue(req.query);
    res.json({
      asOf: asOf(), results: zeroResults, revenueMonth: revenue?.month ?? null,
      // Whether the group was billed for lines at all that month: a hint that this one bills under another.
      rows: rows(req.query).map((row) => ({ ...row, group_line_revenue: revenue ? revenue.byGroup.get(row.group_code) ?? null : null }))
    });
  });

  router.patch('/:id', (req, res) => {
    const id = Number(req.params.id);
    const result = req.body?.result;
    const note = String(req.body?.note ?? '').trim();
    if (!Object.hasOwn(zeroResults, String(result))) return res.status(400).json({ error: '请选择核查结果' });
    if (note.length > maxNote) return res.status(400).json({ error: `说明不能超过 ${maxNote} 字` });
    const find = () => rows({ kpiMode: '0' }).find((row) => row.id === id);
    if (!Number.isSafeInteger(id) || !find()) return res.status(404).json({ error: '这条专线已不在零出账清单里，请刷新' });
    if (result === 'unchecked') db.prepare('DELETE FROM line_zero_check WHERE line_id = ?').run(id);
    else {
      db.prepare(`INSERT INTO line_zero_check (line_id, result, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(line_id) DO UPDATE SET result = excluded.result, note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(id, result, note || null, currentUser(req)?.username || '', new Date().toISOString());
    }
    res.json(find());
  });
  return router;
}
