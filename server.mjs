// Serves the site on http://127.0.0.1:8765 and relays robrunwiki.net's public server list,
// which browsers can't read directly (it sends no CORS headers).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8765;
const URL_BASE = `http://127.0.0.1:${PORT}/`;
const SOURCE = 'https://robrunwiki.net/api/servers';
const TTL = 10 * 60_000; // robrunwiki rebuilds the list every 30 minutes; never ask more often than this
const RETRY_AFTER_FAILURE = 60_000;
const FILES = {
  '/index.html': 'text/html; charset=utf-8',
  '/app.js': 'text/javascript; charset=utf-8',
  '/styles.css': 'text/css; charset=utf-8',
};

let cache = null; // { body: string, fetchedAt: number }
let lastFailure = 0;
let inflight = null;

function fetchList() {
  inflight ??= (async () => {
    try {
      const res = await fetch(SOURCE, {
        headers: { 'user-agent': 'robrun-wipes personal tracker' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`robrunwiki answered HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.rows)) throw new Error('robrunwiki sent an unexpected format');
      const fetchedAt = Date.now();
      cache = { body: JSON.stringify({ at: data.at, rows: data.rows }), fetchedAt };
    } catch (err) {
      lastFailure = Date.now();
      throw err;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

async function serveList(res) {
  const now = Date.now();
  let error = null;
  if ((!cache || now - cache.fetchedAt >= TTL) && now - lastFailure >= RETRY_AFTER_FAILURE) {
    try { await fetchList(); } catch (err) { error = err.message; }
  }
  if (!cache) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: error ?? 'server list not available yet' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(cache.body);
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, URL_BASE).pathname;
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  if (path === '/servers.json') { await serveList(res); return; }
  const file = path === '/' ? '/index.html' : path;
  const type = FILES[file];
  if (!type) { res.writeHead(404).end('Not found'); return; }
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
  res.end(await readFile(join(ROOT, file)));
});

const open = () => {
  if (process.argv.includes('--open')) exec(process.platform === 'win32' ? `start "" "${URL_BASE}"` : `xdg-open ${URL_BASE}`);
};

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Already running at ${URL_BASE}`);
    open();
    setTimeout(() => process.exit(0), 500);
  } else {
    throw err;
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`ROB RUN servers & wipes: ${URL_BASE}`);
  console.log('Keep this window open while you use the site. Close it to stop.');
  open();
});
