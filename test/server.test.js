// The proxy must ride out the QA servers' hangs, dropped connections and brief 503s.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const seen = new Map();
let upstream, app, base, upstreamBase;

/** Each path misbehaves on its first request and answers normally after that (except always-hang). */
function fakeUpstream(req, res) {
  const n = (seen.get(req.url) || 0) + 1;
  seen.set(req.url, n);
  if (req.url === '/always-hang') return; // never answers
  if (n === 1 && req.url === '/hang-once') return;
  if (n === 1 && req.url === '/reset-once') return req.socket.destroy();
  if (n === 1 && req.url === '/busy-once') { res.writeHead(503); return res.end('busy'); }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(`ok ${req.url}`);
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const viaProxy = (p) => fetch(`${base}/api/proxy?url=${encodeURIComponent(upstreamBase + p)}`);

// Inside describe, after() runs as soon as these tests end; at the top level Node 18 would wait
// for an empty event loop, which the running server.js never allows.
describe('proxy', () => {
  before(async () => {
    upstream = http.createServer(fakeUpstream);
    upstreamBase = `http://127.0.0.1:${await listen(upstream)}`;
    const probe = http.createServer();
    const port = await listen(probe);
    await new Promise((r) => probe.close(r));
    app = spawn(process.execPath, [SERVER], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ALLOW_HOSTS: '127.0.0.1', UPSTREAM_TIMEOUT_MS: '300' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      app.stdout.on('data', (d) => { if (String(d).includes(`:${port}`)) resolve(); });
      app.on('exit', (code) => reject(new Error(`server.js exited with ${code}`)));
    });
    base = `http://127.0.0.1:${port}`;
  });

  after(() => {
    app?.kill();
    upstream?.closeAllConnections();
    upstream?.close();
  });

  for (const p of ['/hang-once', '/reset-once', '/busy-once']) {
    test(`proxy retries ${p.slice(1)}`, async () => {
      const res = await viaProxy(p);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), `ok ${p}`);
      assert.equal(seen.get(p), 2);
    });
  }

  test('proxy gives up after three attempts and says so', async () => {
    const res = await viaProxy('/always-hang');
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /已試 3 次/);
    assert.equal(seen.get('/always-hang'), 3);
  });

  test('proxy still refuses hosts outside ALLOW_HOSTS', async () => {
    const res = await fetch(`${base}/api/proxy?url=${encodeURIComponent('https://example.com/')}`);
    assert.equal(res.status, 403);
  });
});

// start.bat passes --exit-when-closed: the server (and its black window) ends once every page is closed.
describe('exit when the last page closes', () => {
  async function start(args) {
    const probe = http.createServer();
    const port = await listen(probe);
    await new Promise((r) => probe.close(r));
    const child = spawn(process.execPath, [SERVER, ...args], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CLOSE_GRACE_MS: '300' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.exited = new Promise((r) => child.on('exit', (code) => r(code)));
    await new Promise((resolve) => child.stdout.on('data', (d) => { if (String(d).includes(`:${port}`)) resolve(); }));
    return { child, port };
  }
  // Opens /api/live like a page does; resolves with a function that closes it like closing the tab.
  const openPage = (port) => new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/live`, (res) => resolve(() => { res.destroy(); req.destroy(); }));
  });
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('still running'), ms))]);

  test('ends with code 0 a moment after the last page closes, not while one is open', async () => {
    const { child, port } = await start(['--exit-when-closed']);
    const closeA = await openPage(port);
    const closeB = await openPage(port);
    closeA();
    assert.equal(await within(child.exited, 800), 'still running'); // another page is still open
    closeB();
    assert.equal(await within(child.exited, 3000), 0);
  });

  test('a reload within the grace period keeps it running', async () => {
    const { child, port } = await start(['--exit-when-closed']);
    (await openPage(port))();
    const closeAgain = await openPage(port); // the reloaded page reconnects
    assert.equal(await within(child.exited, 800), 'still running');
    closeAgain();
    assert.equal(await within(child.exited, 3000), 0);
  });

  test('keeps running without the flag (npm start, start-share.bat)', async () => {
    const { child, port } = await start([]);
    (await openPage(port))();
    assert.equal(await within(child.exited, 800), 'still running');
    child.kill();
  });
});
