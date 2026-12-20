import express from 'express';
import multer from 'multer';
import { createHash } from 'node:crypto';
import { createRevenueStore } from './revenue-store.js';
import { RevenueError, fail } from './revenue-money.js';

// Mount AFTER requireAuth. The factory never imports the application's singleton DB.
export function createRevenueRouter({ db, uploadDir, leasedLineSource, beforeCommit = async () => null }) {
  const store = createRevenueStore({ db, uploadDir, leasedLineSource });
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 32 * 1024 * 1024, files: 1, fields: 0 } });
  router.use(express.json({ limit: '64kb' }));

  function actor(req) {
    if (req.user?.username) return req.user.username;
    // Existing requireAuth validates a cookie but does not attach the user to req.
    const cookie = String(req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith('ledger_session='));
    if (!cookie) fail('无法确认操作人，请重新登录');
    let token;
    try { token = decodeURIComponent(cookie.slice('ledger_session='.length)); }
    catch { fail('登录会话格式无效'); }
    const user = db.prepare(`SELECT u.username FROM auth_session s JOIN auth_user u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(createHash('sha256').update(token).digest('hex'), new Date().toISOString());
    if (!user) fail('登录会话已失效，请重新登录');
    return user.username;
  }

  /**
   * ARPU for the other pages, by group code and by manager name, for one month (the latest with
   * a report when none is given). A month with no report gives empty maps and `month: null`.
   */
  const arpuCache = new Map();
  router.arpu = (query = {}, month) => {
    const empty = { month: null, groups: new Map(), managers: new Map() };
    try {
      const key = JSON.stringify([store.cacheKey(query), month ?? null]);
      if (arpuCache.has(key)) return arpuCache.get(key);
      if (arpuCache.size > 20) arpuCache.clear();
      const result = computeArpu(query, month, empty);
      arpuCache.set(key, result);
      return result;
    } catch {
      return empty;
    }
  };
  function computeArpu(query, month, empty) {
    {
      const period = month || store.meta().months[0];
      if (!period || !store.meta().months.includes(period)) return empty;
      const data = store.summary({ kpiMode: query.kpiMode, month: period });
      const managers = new Map();
      for (const row of data.managers) {
        const entry = managers.get(row.name) || { lineRevenue: 0, monthEndLineCount: 0 };
        entry.lineRevenue += row.lineRevenue ?? 0;
        entry.monthEndLineCount += row.monthEndLineCount;
        managers.set(row.name, entry);
      }
      for (const entry of managers.values()) entry.arpu = entry.monthEndLineCount > 0 ? Math.round((entry.lineRevenue / entry.monthEndLineCount) * 100) / 100 : null;
      return { month: period, groups: new Map(data.groups.map((row) => [row.groupCode, { arpu: row.arpu, monthEndLineCount: row.monthEndLineCount }])), managers };
    }
  }

  router.get('/meta', (req, res) => res.json(store.meta()));
  router.post('/imports/preview', upload.single('file'), (req, res) => {
    if (!req.file) fail('请选择 Excel 文件');
    res.json(store.preview(req.file.buffer, req.file.originalname, actor(req)));
  });
  // A wrong report can be taken back: the revenue data is backed up just before each import goes in.
  router.post('/imports/:id/commit', async (req, res, next) => {
    try {
      const username = actor(req);
      const batch = db.prepare("SELECT file_name, status, created_by FROM revenue_batch WHERE id = ?").get(String(req.params.id));
      if (batch?.status === 'preview' && batch.created_by === username && req.body?.replace === true) {
        const months = db.prepare('SELECT group_concat(month, \'、\') AS months FROM revenue_batch_month WHERE batch_id = ?').get(String(req.params.id)).months;
        try {
          await beforeCommit({ username, detail: `${batch.file_name}${months ? `（${months}）` : ''}` });
        } catch (error) {
          // Without the backup there would be no way back, so nothing is imported.
          return res.status(500).json({ error: `导入前备份失败，本次没有导入：${error.message}` });
        }
      }
      res.json(store.commit(req.params.id, req.body, username));
    } catch (error) {
      next(error);
    }
  });
  router.get('/summary', (req, res) => res.json(store.summary(req.query)));
  router.get('/alerts', (req, res) => res.json(store.alerts(req.query)));
  router.get('/year-arpu', (req, res) => res.json(store.yearArpu(req.query)));
  router.get('/groups/:code/services', (req, res) => res.json(store.detail(req.params.code, req.query).services));
  router.get('/groups/:code', (req, res) => res.json(store.detail(req.params.code, req.query)));
  router.post('/services', (req, res) => res.json(store.saveService(null, req.body, actor(req))));
  router.put('/services/:id', (req, res) => res.json(store.saveService(req.params.id, req.body, actor(req))));
  router.delete('/services/:id', (req, res) => res.json(store.deleteService(req.params.id, actor(req), req.body?.version)));
  router.get('/settings', (req, res) => res.json(store.settings()));
  router.put('/settings', (req, res) => res.json(store.settings(req.body, actor(req))));
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const known = error instanceof RevenueError;
    const inputError = error instanceof multer.MulterError || error.type === 'entity.parse.failed' || error.type === 'entity.too.large' || error instanceof URIError;
    res.status(known || inputError ? 400 : 500).json({ error: known ? error.message : inputError ? '请求格式无效或上传文件超过 32MB 限制' : '收入模块操作失败，请稍后重试' });
  });
  // For the monthly report: the months with a report, and one month's summary as the page shows it.
  router.months = () => store.meta().months;
  router.summary = (query = {}) => store.summary(query);
  router.alerts = (query = {}) => store.alerts(query);
  router.yearArpu = (query = {}) => store.yearArpu(query);
  return router;
}
