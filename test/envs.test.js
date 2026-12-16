// The 環境 menu: shared settings (FS common) when the server passes them, else the built-in list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_LIST_ENVS, listEnvs } from '../public/envs.js';

const SHARED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'FS common', 'config', 'environments.json');

test('no shared settings → built-in list', () => {
  for (const v of [undefined, null, [], 'x']) assert.deepEqual(listEnvs(v), BUILTIN_LIST_ENVS);
});

test('shared environments keep the page ids and names, take the URLs', () => {
  const envs = listEnvs([
    { name: 'RNG', label: 'RNG（QA）', url: 'https://qa-go.example/touch/fsnew/list.jsp' },
    { name: 'FSL', label: 'FS LIVE', url: 'https://go.example/touch/fsnew/list.jsp' },
    { name: 'NEW', label: '新環境', url: 'https://new.example/touch/fsnew/list.jsp' },
  ]);
  assert.deepEqual(envs, [
    { id: 'rng', name: 'RNG', url: 'https://qa-go.example/touch/fsnew/list.jsp' },
    { id: 'live', name: 'FS LIVE', url: 'https://go.example/touch/fsnew/list.jsp' },
    { id: 'new', name: '新環境', url: 'https://new.example/touch/fsnew/list.jsp' },
  ]);
});

test('built-in list matches the shared settings', { skip: !existsSync(SHARED_FILE) && '這台電腦沒有 FS common' }, () => {
  const raw = JSON.parse(readFileSync(SHARED_FILE, 'utf8').replace(/^﻿/, ''));
  const shared = raw.environments.map((e) => ({ name: e.name, label: e.label, url: e.list }));
  assert.deepEqual(listEnvs(shared), BUILTIN_LIST_ENVS);
});
