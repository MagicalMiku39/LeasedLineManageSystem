import { readFileSync, statSync } from 'node:fs';
import { extname, join, relative, isAbsolute } from 'node:path';
import zlib from 'node:zlib';

const acceptsGzip = (req) => /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
// Below this a JSON answer goes as it is: compressing it would save nothing worth the work.
const minJsonBytes = 2048;

/**
 * JSON answers compressed with gzip when the browser accepts it. The revenue summary for all
 * managers runs to megabytes of JSON; gzipped it is a tenth of that. Compression runs off the main
 * thread (zlib's own pool), so a large answer does not hold up other requests while it is packed.
 */
export function compressJson() {
  return (req, res, next) => {
    if (!acceptsGzip(req)) return next();
    const plain = res.json.bind(res);
    res.json = (body) => {
      const text = JSON.stringify(body);
      if (text === undefined || Buffer.byteLength(text) < minJsonBytes || res.headersSent) return plain(body);
      zlib.gzip(text, { level: 6 }, (error, packed) => {
        if (res.headersSent) return;
        if (error) return plain(body);
        res.setHeader('Content-Encoding', 'gzip');
        res.vary('Accept-Encoding');
        res.type('application/json; charset=utf-8');
        res.send(packed);
      });
      return res;
    };
    next();
  };
}

const assetTypes = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/**
 * The built scripts and styles, gzipped once and kept in memory. Their names carry a content hash,
 * so each version is packed only the first time it is asked for. Anything else falls through to
 * the ordinary static files.
 */
export function compressAssets(root, { maxAgeSeconds = 3600 } = {}) {
  const packed = new Map();
  return (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !acceptsGzip(req)) return next();
    const type = assetTypes[extname(req.path)];
    if (!type) return next();
    let path;
    try { path = decodeURIComponent(req.path); } catch { return next(); }
    const file = join(root, path);
    const inside = relative(root, file);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return next();
    let info;
    try { info = statSync(file); } catch { return next(); }
    if (!info.isFile()) return next();
    const key = `${file}|${info.mtimeMs}|${info.size}`;
    if (!packed.has(key)) {
      for (const old of packed.keys()) if (old.startsWith(`${file}|`)) packed.delete(old);
      packed.set(key, zlib.gzipSync(readFileSync(file), { level: 9 }));
    }
    const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}-gz"`;
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}`);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    const body = packed.get(key);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', body.length);
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  };
}
