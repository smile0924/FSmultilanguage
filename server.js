// Local server for the language checker: serves ./public and proxies the game servers,
// which do not send CORS headers, so the browser can read their pages.
import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT) || 5178;
const HOST = process.env.HOST || '127.0.0.1';
// The game servers of every environment in the 環境 menu (RNG/DEV, STG, FUN, FS LIVE) and their file hosts.
const ALLOWED_HOSTS = (process.env.ALLOW_HOSTS || 'object1.net,fsuat.com,fastspindemo.com,fastspinplay.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const MAX_BYTES = 30 * 1024 * 1024;
// The QA servers sometimes take 5-10 s to answer or hang outright, then answer at once on a new
// connection. So a request that has not started answering in HEADERS_MS is dropped and sent again.
const ATTEMPTS = 3;
const HEADERS_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 10000;
const BODY_MS = 60000;
const RETRY_STATUS = new Set([502, 503, 504]);
const OPEN_BROWSER = process.argv.includes('--open');
// start.bat passes --exit-when-closed: once every page of the site has been closed for CLOSE_GRACE_MS,
// the server ends and so does its black window. The grace period lets a page reload without ending it.
const EXIT_WHEN_CLOSED = process.argv.includes('--exit-when-closed');
const CLOSE_GRACE_MS = Number(process.env.CLOSE_GRACE_MS) || 5000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function isAllowed(url) {
  return (url.protocol === 'https:' || url.protocol === 'http:')
    && ALLOWED_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
}

// Shared settings of the FS tools: FS common\config\environments.json next to this folder (FS_COMMON_CONFIG or
// FS_COMMON can point elsewhere). Gives the 環境 menu each environment's game list; missing or unreadable → none,
// and the page keeps its built-in list (public/envs.js). Hosts outside ALLOWED_HOSTS are left out.
function sharedConfigDir() {
  if (process.env.FS_COMMON_CONFIG) return process.env.FS_COMMON_CONFIG;
  return path.join(process.env.FS_COMMON || path.join(APP_DIR, '..', 'FS common'), 'config');
}

const allowedUrl = (u) => { try { return isAllowed(new URL(u)); } catch { return false; } };

async function sharedListEnvs() {
  try {
    const text = await readFile(path.join(sharedConfigDir(), 'environments.json'), 'utf8');
    const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    return (Array.isArray(raw.environments) ? raw.environments : [])
      .filter((e) => e && e.name && allowedUrl(e.list))
      .map((e) => ({ name: String(e.name), label: String(e.label || e.name), url: String(e.list) }));
  } catch {
    return [];
  }
}

async function sharedEnvsScript(res) {
  res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
  res.end(`window.FS_SHARED_ENVS = ${JSON.stringify(await sharedListEnvs())};\n`);
}

const timeoutError = (message) => Object.assign(new Error(message), { code: 'TIMEOUT' });

/** One GET: the answer must start within HEADERS_MS and finish within BODY_MS after that. */
async function fetchOnce(url) {
  const ctrl = new AbortController();
  let timer = setTimeout(() => ctrl.abort(timeoutError(`${HEADERS_MS / 1000} 秒沒有回應`)), HEADERS_MS);
  try {
    const upstream = await fetch(url, {
      redirect: 'manual',
      headers: { 'user-agent': 'FS-multilanguage-checker/1.0' },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(timeoutError('下載逾時')), BODY_MS);
    return { upstream, body: Buffer.from(await upstream.arrayBuffer()) };
  } finally {
    clearTimeout(timer);
  }
}

/** fetchOnce, sent again when the connection fails, hangs or the server is briefly unavailable. */
async function fetchRetrying(url) {
  for (let attempt = 1; ; attempt++) {
    let reason;
    try {
      const got = await fetchOnce(url);
      if (!RETRY_STATUS.has(got.upstream.status) || attempt === ATTEMPTS) return got;
      reason = `HTTP ${got.upstream.status}`;
    } catch (err) {
      reason = err.cause?.code || err.message;
      if (attempt === ATTEMPTS) throw Object.assign(new Error(`${reason}（已試 ${ATTEMPTS} 次）`), { cause: err });
    }
    console.warn(`${url.hostname} 回應不順（${reason}），重試第 ${attempt} 次：${url.pathname}`);
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
}

async function proxy(res, target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return sendJson(res, 400, { error: '網址格式不正確' });
  }
  for (let hop = 0; hop < 5; hop++) {
    if (!isAllowed(url)) return sendJson(res, 403, { error: `不允許的網域：${url.hostname}（可用 ALLOW_HOSTS 設定）` });
    let upstream, body;
    try {
      ({ upstream, body } = await fetchRetrying(url));
    } catch (err) {
      return sendJson(res, 502, { error: `無法連線：${err.message}` });
    }
    const location = upstream.headers.get('location');
    if (upstream.status >= 300 && upstream.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    if (body.length > MAX_BYTES) return sendJson(res, 413, { error: '檔案太大' });
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
      'x-final-url': url.href,
      'cache-control': 'no-store',
    });
    return res.end(body);
  }
  return sendJson(res, 508, { error: '轉址次數過多' });
}

async function serveStatic(res, pathname) {
  const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

// Every open page holds one /api/live connection (an event stream); closing the tab or the browser drops it.
const livePages = new Set();
let exitTimer = null;

function livePage(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write('retry: 2000\n\n');
  livePages.add(res);
  clearTimeout(exitTimer);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000); // keeps the idle connection open
  req.on('close', () => {
    clearInterval(ping);
    livePages.delete(res);
    if (!EXIT_WHEN_CLOSED || livePages.size) return;
    clearTimeout(exitTimer);
    exitTimer = setTimeout(() => {
      if (livePages.size) return;
      console.log('\n網頁都已關閉，網站自動結束。');
      process.exit(0);
    }, CLOSE_GRACE_MS);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  try {
    if (pathname === '/api/live') return livePage(req, res);
    if (pathname === '/api/proxy') return await proxy(res, searchParams.get('url') || '');
    if (pathname === '/shared-envs.js') return await sharedEnvsScript(res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    return await serveStatic(res, pathname);
  } catch (err) {
    sendJson(res, 500, { error: String(err.message || err) });
  }
});

/** This machine's addresses on the local network, for colleagues to type in. */
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
}

/** Opens the page in the default browser (start.bat passes --open), only once the server answers. */
function openBrowser() {
  if (!OPEN_BROWSER) return;
  const url = `http://localhost:${PORT}`;
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch { /* no browser to open: the address is printed below */ }
}

server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  // Usually start.bat was double-clicked twice: the site is already running, so just show it.
  console.log(`埠 ${PORT} 已被使用，網站可能已經在另一個黑色視窗執行中：http://localhost:${PORT}`);
  openBrowser();
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  const shared = HOST === '0.0.0.0';
  openBrowser();
  console.log(`多語系比對工具已啟動：http://${shared ? 'localhost' : HOST}:${PORT}`);
  if (shared) {
    console.log('\n同事請用瀏覽器開下面其中一個網址（要和這台電腦在同一個網路）：');
    for (const ip of lanAddresses()) console.log(`  http://${ip}:${PORT}`);
    console.log('\n這個視窗關掉，網站就會停止。');
  }
  console.log(`\n代理允許的網域：${ALLOWED_HOSTS.join(', ')}`);
  sharedListEnvs().then((envs) => console.log(envs.length
    ? `環境清單：共用設定 FS common（${envs.map((e) => e.name).join('、')}）`
    : '環境清單：內建（找不到共用設定 FS common）'));
  if (EXIT_WHEN_CLOSED) console.log('\n關掉瀏覽器裡的網頁後，這個視窗會在幾秒內自動關閉。');
});
