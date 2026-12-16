import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { compressAssets } from '../server/lib/compress.js';
import { createPageRoutes, notFoundPage } from '../server/lib/pages.js';

async function serve(distDir) {
  const app = express();
  app.get('/api/known', (_req, res) => res.json({ ok: true }));
  app.use(createPageRoutes({ distDir, compress: compressAssets(distDir) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const visit = async (path, options) => {
    const response = await fetch(`${base}${path}`, options);
    return [response.status, await response.text(), response.headers.get('content-type') || ''];
  };
  return { visit, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('the home page and fill links are pages; any other address is a 404', async () => {
  const distDir = mkdtempSync(join(tmpdir(), 'ledger-dist-'));
  mkdirSync(join(distDir, 'assets'));
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(distDir, 'assets', 'index-abc.js'), 'console.log(1);');
  const { visit, close } = await serve(distDir);
  try {
    for (const path of ['/', '/index.html', '/fill/abcDEF_1-x', '/fill/abcDEF_1-x/']) {
      const [status, body] = await visit(path);
      assert.deepEqual([status, body], [200, '<!doctype html><title>app</title>'], path);
    }
    assert.deepEqual((await visit('/assets/index-abc.js')).slice(0, 2), [200, 'console.log(1);']);

    for (const path of ['/adsfas', '/adsfas/', '/a/b/c', '/fill', '/fill/', '/fill/abc/def', '/fill/a.b', '/assets/missing.js', '/index.htm']) {
      const [status, body, type] = await visit(path);
      assert.equal(status, 404, path);
      assert.match(type, /text\/html/, path);
      assert.equal(body, notFoundPage(path), path);
    }
    assert.equal((await visit('/adsfas', { method: 'POST' }))[0], 404);

    assert.deepEqual((await visit('/api/known')).slice(0, 2), [200, '{"ok":true}']);
    const [status, body, type] = await visit('/api/nothing-here');
    assert.deepEqual([status, JSON.parse(body), /json/.test(type)], [404, { error: '接口不存在' }, true]);
  } finally {
    await close();
    rmSync(distDir, { recursive: true, force: true });
  }
});

test('without a built client every page address is a 404 too', async () => {
  const { visit, close } = await serve(join(tmpdir(), 'ledger-no-such-dist'));
  try {
    assert.equal((await visit('/'))[0], 404);
    assert.equal((await visit('/fill/abc'))[0], 404);
  } finally {
    await close();
  }
});
