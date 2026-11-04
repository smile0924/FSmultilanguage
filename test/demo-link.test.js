// DEMO連結: a game launch link tells the environment, game and version to check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDemoLink } from '../public/game-source.js';

test('reads a DEMO link, even with a garbled language parameter', () => {
  const link = 'https://dev-go.object1.net/touch/fsnew/20260101P/games/treeofwild/index.jsp?game=S-TW02&sid=abc&pm=6&m=SGDEMO&c=EUR&langulanguage=en_USage=en_US&type=web';
  assert.deepEqual(parseDemoLink(link), {
    base: 'https://dev-go.object1.net/touch/fsnew/',
    game: { code: 'S-TW02', folder: 'treeofwild', version: '20260101P', name: 'treeofwild' },
    language: 'en_US',
  });
});

test('works without index.jsp, a language or a game code', () => {
  const parsed = parseDemoLink('  https://go.fastspinplay.com/touch/fsnew/20260101P/games/treeofwild/  ');
  assert.equal(parsed.base, 'https://go.fastspinplay.com/touch/fsnew/');
  assert.equal(parsed.game.folder, 'treeofwild');
  assert.equal(parsed.game.code, '');
  assert.equal(parsed.language, '');
});

test('refuses links that do not open a game', () => {
  for (const link of ['https://go.fastspinplay.com/touch/fsnew/list.jsp', 'not a link', '', 'ftp://x/a/games/b/index.jsp']) {
    assert.equal(parseDemoLink(link), null, link);
  }
});
