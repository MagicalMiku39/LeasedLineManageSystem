import { Router } from 'express';
import { normalStatus, stoppingStatus } from './ledger-rules.js';

/**
 * 在用欠费催缴: lines that owe while still in service (正常在用, 停机执行中). Lines already stopped
 * are the warning page's. How much a line owes is measured in months of its own fee.
 */
const statuses = [normalStatus, stoppingStatus];
export const arrearsLevels = { m6: '6 个月及以上', m3: '3–6 个月', m1: '1–3 个月', m0: '不足 1 个月', none: '没有月资费' };
export const arrearsMarks = ['remind', 'ignore'];
const maxMarked = 2000;

export function arrearsLevel(months) {
  if (months === null) return 'none';
  return months >= 6 ? 'm6' : months >= 3 ? 'm3' : months >= 1 ? 'm1' : 'm0';
}

export const monthlyFeeSql = (line = 'l') => `CASE WHEN COALESCE(${line}.actual_monthly_fee, 0) > 0 THEN ${line}.actual_monthly_fee ELSE COALESCE(${line}.package_fee, 0) END`;
const cents = (value) => Math.round(Number(value || 0) * 100);

export function createArrearsRouter({ db, leasedLineSource, currentUser }) {
  const router = Router();
  // A mark belongs to the amount owed when it was made: once more is owed, the line is to be
  // chased again.
  db.exec(`CREATE TABLE IF NOT EXISTS line_arrears_mark (
    line_id INTEGER PRIMARY KEY REFERENCES leased_line(id) ON DELETE CASCADE,
    mark TEXT NOT NULL CHECK(mark IN ('remind', 'ignore')),
    arrears REAL NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL
  )`);
  const status = "COALESCE(l.product_status_name, l.ledger_status, '')";
  const owing = `${status} IN (${statuses.map((name) => `'${name}'`).join(', ')}) AND l.total_arrears > 0`;

  /** The day the figures are from: that of the last ledger import, in Beijing time. */
  function asOf() {
    const at = db.prepare("SELECT MAX(imported_at) AS at FROM import_batch WHERE status = 'finished'").get().at;
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at ? new Date(at) : new Date());
  }

  function rows(query = {}) {
    return db.prepare(
      `SELECT l.id, l.group_code, l.group_name, l.group_product_code, l.group_product_account_id, l.product_name,
              l.manager_name, l.manager_job_no, ${status} AS status, l.total_arrears, ${monthlyFeeSql()} AS monthly_fee,
              m.mark AS last_mark, m.arrears AS marked_arrears, m.updated_at AS marked_at, m.updated_by AS marked_by
       FROM ${leasedLineSource(query)} l LEFT JOIN line_arrears_mark m ON m.line_id = l.id
       WHERE ${owing}`
    ).all().map((row) => {
      const months = row.monthly_fee > 0 ? cents(row.total_arrears) / cents(row.monthly_fee) : null;
      const raised = row.last_mark && cents(row.total_arrears) > cents(row.marked_arrears);
      return {
        ...row,
        months: months === null ? null : Math.round(months * 10) / 10,
        level: arrearsLevel(months),
        mark: row.last_mark && !raised ? row.last_mark : 'unmarked',
        raised: raised ? (cents(row.total_arrears) - cents(row.marked_arrears)) / 100 : null
      };
    }).sort((a, b) => (b.months ?? -1) - (a.months ?? -1) || b.total_arrears - a.total_arrears || a.id - b.id);
  }

  function summary(query = {}) {
    const all = rows(query);
    const total = (list) => list.reduce((sum, row) => sum + cents(row.total_arrears), 0) / 100;
    const byLevel = Object.fromEntries(Object.keys(arrearsLevels).map((level) => [level, all.filter((row) => row.level === level).length]));
    return {
      lines: all.length, groups: new Set(all.map((row) => row.group_code).filter(Boolean)).size, total: total(all), byLevel,
      unmarked: all.filter((row) => row.mark === 'unmarked').length,
      stopping: all.filter((row) => row.status === stoppingStatus).length
    };
  }

  /** Marks lines at what they owe now; `unmarked` takes the mark away. The caller holds the transaction. */
  function writeMarks(ids, mark, by) {
    const clear = db.prepare('DELETE FROM line_arrears_mark WHERE line_id = ?');
    const write = db.prepare(`INSERT INTO line_arrears_mark (line_id, mark, arrears, updated_by, updated_at)
      SELECT id, ?, total_arrears, ?, ? FROM leased_line WHERE id = ? AND total_arrears > 0
      ON CONFLICT(line_id) DO UPDATE SET mark = excluded.mark, arrears = excluded.arrears, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    const at = new Date().toISOString();
    for (const id of ids) mark === 'unmarked' ? clear.run(id) : write.run(mark, by, at, id);
  }

  /**
   * After a ledger import: a line that has paid up, or is no longer in service, loses its mark, so
   * a later debt starts anew; one that paid in part keeps it at what is left.
   */
  router.afterImport = () => {
    db.exec(`DELETE FROM line_arrears_mark WHERE line_id NOT IN (SELECT l.id FROM leased_line l WHERE ${owing});
      UPDATE line_arrears_mark SET arrears = (SELECT total_arrears FROM leased_line WHERE id = line_id)
      WHERE arrears > (SELECT total_arrears FROM leased_line WHERE id = line_id);`);
  };
  Object.assign(router, { rows, summary, writeMarks, asOf });

  router.get('/', (req, res) => res.json({ asOf: asOf(), levels: arrearsLevels, rows: rows(req.query) }));

  // One line or a whole group's at once: all of them or none.
  router.patch('/', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids)] : [];
    const mark = req.body?.mark;
    if (!ids.length || ids.length > maxMarked || !ids.every((id) => Number.isSafeInteger(id) && id > 0) || !['unmarked', ...arrearsMarks].includes(mark)) return res.status(400).json({ error: '标注参数不正确' });
    const known = new Set(rows({ kpiMode: '0' }).map((row) => row.id));
    if (!ids.every((id) => known.has(id))) return res.status(409).json({ error: '有专线已不再欠费或状态已变，请刷新后再试' });
    db.exec('BEGIN');
    try {
      writeMarks(ids, mark, currentUser(req)?.username || '');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const changed = new Set(ids);
    res.json({ rows: rows({ kpiMode: '0' }).filter((row) => changed.has(row.id)) });
  });
  return router;
}
