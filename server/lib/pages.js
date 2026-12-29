import express from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// A fill link's address. The page tells a fill link from the system the same way (client/src/App.jsx).
export const fillPagePath = /^\/fill\/[A-Za-z0-9_-]+\/?$/;

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

/**
 * The 404 page, drawn as what this system is about: a leased line whose Z end is not there. A end
 * is the system, its line live in the accent colour up to a cut; past the cut a dashed line leads
 * to an empty Z end labelled with the address that was asked for. No button and no link: the page
 * only says what happened. Stands alone (no script, nothing from dist), so it shows even where the
 * client has not been built; colours and type are the system's own tokens (client/src/app.css).
 */
export function notFoundPage(path = '') {
  let address = String(path || '/');
  try { address = decodeURIComponent(address); } catch { /* shown as typed */ }
  const shown = address.length > 80 ? `${address.slice(0, 79)}…` : address;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>404 页面不存在 · 专线台账管理系统</title>
<style>
  :root {
    --page: #f5f5f7; --ink: #111114; --muted: #6e6e73; --line: #e3e3e8; --neutral: #aeaeb2;
    --accent: #0071e3; --red: #d92d20;
    --font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Microsoft YaHei", Arial, sans-serif;
    --mono: "SF Mono", Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html { min-width: 320px; background: var(--page); }
  body { margin: 0; min-height: 100dvh; display: grid; grid-template-rows: auto 1fr auto; background: var(--page); color: var(--ink); font-family: var(--font); -webkit-font-smoothing: antialiased; }
  header, footer { padding: 24px 28px; font-size: 13px; color: var(--muted); }
  header strong { color: var(--ink); font-weight: 600; }
  footer { font-variant-numeric: tabular-nums; }
  main { align-self: center; justify-self: center; width: min(560px, 100% - 32px); padding: 24px 0 48px; }
  .code { font-size: clamp(88px, 24vw, 152px); font-weight: 600; line-height: .9; letter-spacing: -.05em; font-variant-numeric: tabular-nums; color: var(--ink); }
  .code span { color: var(--neutral); }
  .link { margin: 40px 0 0; }
  .link svg { display: block; width: 100%; height: auto; overflow: visible; }
  .live { stroke: var(--accent); stroke-width: 2; stroke-linecap: round; }
  .pulse { fill: var(--accent); }
  .cut { stroke: var(--red); stroke-width: 2; stroke-linecap: round; }
  .dead { stroke: var(--neutral); stroke-width: 1.5; stroke-dasharray: 4 6; stroke-linecap: round; }
  .a-end { fill: var(--ink); }
  .z-end { fill: var(--page); stroke: var(--neutral); stroke-width: 1.5; }
  .ends { display: flex; justify-content: space-between; gap: 16px; margin-top: 12px; font-size: 12px; line-height: 18px; color: var(--muted); }
  .ends div { min-width: 0; }
  .ends div:last-child { text-align: right; }
  .ends b { display: block; color: var(--ink); font-size: 13px; font-weight: 600; }
  .ends code { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); max-width: 22ch; }
  h1 { margin: 48px 0 0; font-size: 22px; font-weight: 600; line-height: 30px; letter-spacing: -.01em; }
  p { margin: 8px 0 0; font-size: 15px; line-height: 24px; color: var(--muted); }
  .pulse { animation: travel 3.2s cubic-bezier(.45, 0, .7, 1) infinite; }
  @keyframes travel {
    0% { transform: translateX(0); opacity: 0; }
    8% { opacity: 1; }
    82% { transform: translateX(196px); opacity: 1; }
    92%, 100% { transform: translateX(200px); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) { .pulse { animation: none; opacity: 0; } }
  @media (max-width: 480px) {
    header, footer { padding: 16px; }
    .link { margin-top: 32px; }
    h1 { margin-top: 36px; font-size: 20px; }
  }
</style>
</head>
<body>
<header><strong>专线台账管理系统</strong></header>
<main>
  <div class="code" aria-hidden="true">4<span>0</span>4</div>
  <figure class="link" aria-hidden="true">
    <svg viewBox="0 0 480 24" role="presentation">
      <line class="live" x1="12" y1="12" x2="226" y2="12"/>
      <circle class="pulse" cx="16" cy="12" r="3"/>
      <line class="cut" x1="232" y1="20" x2="240" y2="4"/>
      <line class="cut" x1="242" y1="20" x2="250" y2="4"/>
      <line class="dead" x1="256" y1="12" x2="460" y2="12"/>
      <circle class="a-end" cx="12" cy="12" r="6"/>
      <circle class="z-end" cx="468" cy="12" r="5.25"/>
    </svg>
    <figcaption class="ends">
      <div><b>A 端</b>专线台账管理系统</div>
      <div><b>Z 端</b><code>${escapeHtml(shown)}</code></div>
    </figcaption>
  </figure>
  <h1>页面不存在</h1>
  <p>这条链路的 Z 端没有接通：系统里找不到这个地址对应的页面，请检查网址是否输入正确。</p>
</main>
<footer>HTTP 404</footer>
</body>
</html>
`;
}

// The addresses that are pages, and a 404 for every other one. The system itself is "/" only:
// its sections are named after the # in the address, which a browser keeps to itself. Mounted after every API route.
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
  router.use((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).type('html').send(notFoundPage(req.path));
  });
  return router;
}
