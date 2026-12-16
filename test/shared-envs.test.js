// server.js passes the shared settings' environments to the page as /shared-envs.js.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const apps = [];
const tmp = mkdtempSync(path.join(os.tmpdir(), 'fsml-shared-'));

async function start(configDir) {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const app = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', FS_COMMON_CONFIG: configDir, FS_COMMON: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apps.push(app);
  let out = '';
  await new Promise((resolve, reject) => {
    app.stdout.on('data', (d) => { out += d; if (out.includes('環境清單：')) resolve(); });
    app.on('exit', (code) => reject(new Error(`server.js exited with ${code}`)));
  });
  return { base: `http://127.0.0.1:${port}`, out: () => out };
}

async function sharedEnvs(base) {
  const res = await fetch(`${base}/shared-envs.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /javascript/);
  const text = await res.text();
  const m = text.match(/^window\.FS_SHARED_ENVS = (.*);\n$/s);
  assert.ok(m, text);
  return JSON.parse(m[1]);
}

describe('/shared-envs.js', () => {
  after(() => {
    for (const a of apps) a.kill();
    rmSync(tmp, { recursive: true, force: true });
  });

  test('lists the shared environments, leaving out hosts the proxy would refuse', async () => {
    const dir = path.join(tmp, 'ok');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'environments.json'), '﻿' + JSON.stringify({
      environments: [
        { name: 'RNG', label: 'RNG（QA）', list: 'https://qa-go.object1.net/touch/fsnew/list.jsp' },
        { name: 'BAD', label: '不允許', list: 'https://example.com/touch/fsnew/list.jsp' },
        { name: 'BROKEN', list: 'not a url' },
        { name: 'NOLIST' },
      ],
    }));
    const { base, out } = await start(dir);
    assert.deepEqual(await sharedEnvs(base), [
      { name: 'RNG', label: 'RNG（QA）', url: 'https://qa-go.object1.net/touch/fsnew/list.jsp' },
    ]);
    assert.match(out(), /環境清單：共用設定 FS common（RNG）/);
  });

  test('no shared settings → empty list, page keeps its built-in menu', async () => {
    const { base, out } = await start(path.join(tmp, 'missing'));
    assert.deepEqual(await sharedEnvs(base), []);
    assert.match(out(), /環境清單：內建/);
  });

  test('broken shared settings → empty list', async () => {
    const dir = path.join(tmp, 'broken');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'environments.json'), '{');
    const { base } = await start(dir);
    assert.deepEqual(await sharedEnvs(base), []);
  });
});
