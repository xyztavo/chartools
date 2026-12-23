#!/usr/bin/env node
// Chartools — zero-dependency static dev server + local /api/chart
// Usage: node dev-server.mjs [port]     (default: 5180)
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChartPayload, CHART_API_MAX_BYTES } from './shared/chart-api.mjs';
import { runYouTubeResolve, handleYouTubeAudioProxy, handleYouTubeThumbnail } from './shared/youtube.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PORT = Number(process.argv[2] || process.env.PORT || 5180);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.osu': 'text/plain; charset=utf-8',
  '.osz': 'application/octet-stream',
  '.qp': 'application/octet-stream'
};

function safePath(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath.split('?')[0]); }
  catch { return null; }
  const normalized = normalize(decoded).replace(/^([/\\])+/, '');
  const target = resolve(join(ROOT, normalized));
  if (target !== ROOT && !target.startsWith(ROOT + sep)) return null;
  return target;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

async function handleChartApi(req, res, method) {
  if (method !== 'POST') {
    return sendJson(res, 405, { error: 'Use POST /api/chart.' }, { Allow: 'POST' });
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > CHART_API_MAX_BYTES) {
        return sendJson(res, 413, { error: 'Payload muito grande (máx. 512 KB).' });
      }
      chunks.push(chunk);
    }
  } catch {
    return sendJson(res, 400, { error: 'Não foi possível ler o corpo da requisição.' });
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'JSON inválido.' });
  }
  const out = runChartPayload(payload);
  return sendJson(res, out.status, out.body);
}

async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) { const err = new Error('too_large'); err.code = 'TOO_LARGE'; throw err; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleYouTubeLocal(req, res, method) {
  if (method !== 'POST') return sendJson(res, 405, { error: 'Use POST /api/youtube.' }, { Allow: 'POST' });
  let payload;
  try {
    const text = await readBody(req, 8 * 1024);
    payload = JSON.parse(text);
  } catch (err) {
    return sendJson(res, err && err.code === 'TOO_LARGE' ? 413 : 400, { error: err && err.code === 'TOO_LARGE' ? 'Corpo muito grande.' : 'JSON inválido.' });
  }
  const out = await runYouTubeResolve(payload);
  return sendJson(res, out.status, out.body);
}

async function proxyYouTubeAudioLocal(req, res, url) {
  try {
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const request = new Request(`http://localhost${url.pathname}${url.search}`, { method: req.method, headers });
    const response = await handleYouTubeAudioProxy(request);
    const buf = Buffer.from(await response.arrayBuffer());
    const outHeaders = {};
    for (const [key, value] of response.headers) outHeaders[key] = value;
    res.writeHead(response.status, outHeaders);
    res.end(buf);
  } catch (err) {
    console.error('[dev-server] youtube proxy:', err);
    sendJson(res, 502, { error: 'Falha ao buscar o áudio no YouTube.' });
  }
}

const server = http.createServer(async (req, res) => {
  const method = req.method || 'GET';

  let url = null;
  let urlPath = '/';
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    urlPath = url.pathname;
  } catch { /* keep root */ }

  if (urlPath === '/api/chart') {
    await handleChartApi(req, res, method);
    return;
  }
  if (urlPath === '/api/youtube') {
    await handleYouTubeLocal(req, res, method);
    return;
  }
  if (urlPath === '/api/youtube/audio') {
    await proxyYouTubeAudioLocal(req, res, url);
    return;
  }
  if (urlPath === '/api/youtube/thumbnail') {
    try {
      const request = new Request(`http://localhost${url.pathname}${url.search}`, { method });
      const response = await handleYouTubeThumbnail(request);
      const buf = Buffer.from(await response.arrayBuffer());
      const outHeaders = {};
      for (const [key, value] of response.headers) outHeaders[key] = value;
      res.writeHead(response.status, outHeaders);
      res.end(method === 'HEAD' ? undefined : buf);
    } catch (err) {
      console.error('[dev-server] youtube thumbnail:', err);
      sendJson(res, 502, { error: 'Falha ao buscar a thumbnail do YouTube.' });
    }
    return;
  }
  if (urlPath.startsWith('/api/')) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Method not allowed');
  }

  let filePath = safePath(urlPath);
  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    const index = join(filePath, 'index.html');
    if (existsSync(index)) filePath = index;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('404 — Not found');
  }

  const stat = statSync(filePath);
  const type = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff'
  });
  if (method === 'HEAD') return res.end();

  const stream = createReadStream(filePath);
  stream.on('error', err => {
    console.error('[dev-server] read error:', err.message);
    if (!res.headersSent) res.writeHead(500);
    res.end('Internal error');
  });
  stream.pipe(res);
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[dev-server] Port ${PORT} is already in use. Try: node dev-server.mjs ${PORT + 1}`);
  } else {
    console.error('[dev-server]', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Chartools — osu!mania → FNF & Quaver');
  console.log(`  Local: http://localhost:${PORT}/`);
  console.log('');
});
