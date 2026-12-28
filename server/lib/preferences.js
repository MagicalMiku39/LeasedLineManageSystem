import { Router } from 'express';
import { billableStatuses } from './ledger-rules.js';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

// Each setting: what may be stored under its key. The pages keep the built-in values and use them
// until something is saved; null goes back to them.
const checks = {
  operationsSections(value) {
    if (!Array.isArray(value) || value.length === 0 || value.length > 50) throw new Error('子菜单设置不正确');
    const sections = value.map((item) => ({ key: text(item?.key), visible: item?.visible !== false }));
    if (sections.some((item) => !/^[a-z][a-zA-Z0-9-]{0,39}$/.test(item.key)) || new Set(sections.map((item) => item.key)).size !== sections.length) throw new Error('子菜单设置不正确');
    if (!sections.some((item) => item.visible)) throw new Error('至少保留一个显示的子菜单');
    return sections;
  },
  defaultManagers(value) {
    if (!Array.isArray(value)) throw new Error('客户经理名单不正确');
    const names = [...new Set(value.map(text).filter(Boolean))];
    if (names.length === 0) throw new Error('至少选择一位客户经理');
    if (names.length > 500 || names.some((name) => name.length > 40 || name.includes('|'))) throw new Error('客户经理名单不正确');
    return names;
  }
};

/** Settings shared by everyone who signs in: the 运营中心 sub-menu and the default managers. */
export function createPreferencesRouter({ db, currentUser }) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_preference (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT NOT NULL
  )`);

  function read() {
    const result = { updated: {} };
    for (const key of Object.keys(checks)) result[key] = null;
    for (const row of db.prepare('SELECT key, value, updated_by, updated_at FROM app_preference').all()) {
      if (!checks[row.key]) continue;
      try {
        result[row.key] = checks[row.key](JSON.parse(row.value));
        result.updated[row.key] = { at: row.updated_at, by: row.updated_by };
      } catch {
        // A value this version cannot read counts as not set.
      }
    }
    return result;
  }

  const router = Router();
  router.read = read;
  router.get('/', (req, res) => res.json(read()));

  // Everyone the ledger or the full group list names, with the lines they have in service.
  router.get('/managers', (req, res) => {
    const status = "COALESCE(product_status_name, ledger_status, '')";
    const managers = db.prepare(
      `SELECT name, SUM(active) AS activeLines FROM (
         SELECT TRIM(manager_name) AS name, CASE WHEN ${status} IN (${billableStatuses.map(() => '?').join(', ')}) THEN 1 ELSE 0 END AS active FROM leased_line
         UNION ALL SELECT TRIM(manager_name), 0 FROM group_directory
       ) WHERE COALESCE(name, '') <> '' GROUP BY name ORDER BY activeLines DESC, name`
    ).all(...billableStatuses);
    res.json({ managers });
  });

  router.put('/:key', (req, res) => {
    const check = Object.hasOwn(checks, req.params.key) ? checks[req.params.key] : null;
    if (!check) return res.status(404).json({ error: '没有这项设置' });
    const value = req.body?.value;
    if (value === null) {
      db.prepare('DELETE FROM app_preference WHERE key = ?').run(req.params.key);
      return res.json(read());
    }
    let clean;
    try {
      clean = check(value);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    db.prepare(
      `INSERT INTO app_preference (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
    ).run(req.params.key, JSON.stringify(clean), currentUser(req)?.username || '', new Date().toISOString());
    res.json(read());
  });
  return router;
}
