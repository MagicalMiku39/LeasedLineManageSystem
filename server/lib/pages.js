import express from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// A fill link's address. The page tells a fill link from the system the same way (client/src/App.jsx).
export const fillPagePath = /^\/fill\/[A-Za-z0-9_-]+\/?$/;

// Stands alone: no script, no files from dist, so it shows even where the client has not been built.
export const notFoundPage = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>404 页面不存在</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f5f7fa; color: #1f2937; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { text-align: center; padding: 24px; }
  h1 { margin: 0; font-size: 64px; color: #9ca3af; letter-spacing: 4px; }
  p { margin: 12px 0 24px; font-size: 16px; }
  a { display: inline-block; padding: 8px 20px; border-radius: 6px; background: #2563eb; color: #fff; text-decoration: none; }
  a:hover { background: #1d4ed8; }
</style>
</head>
<body>
<main>
  <h1>404</h1>
  <p>页面不存在，请检查网址是否正确。</p>
  <a href="/">返回首页</a>
</main>
</body>
</html>
`;

// The addresses that are pages, and a 404 for every other one. The system itself is "/" only:
// its sections are switched inside the page, not by address. Mounted after every API route.
export function createPageRoutes({ distDir, compress } = {}) {
  const router = express.Router();
  if (existsSync(distDir)) {
    if (compress) router.use(compress);
    router.use(express.static(distDir));
    router.get(fillPagePath, (_req, res) => {
      res.sendFile(join(distDir, 'index.html'));
    });
  }
  router.use('/api', (_req, res) => {
    res.status(404).json({ error: '接口不存在' });
  });
  router.use((_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).type('html').send(notFoundPage);
  });
  return router;
}
