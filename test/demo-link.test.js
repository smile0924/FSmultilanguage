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

test('reads a copied path without the domain, leaving the server to the chosen environment', () => {
  const parsed = parseDemoLink('/fsnew/20260101P/games/treeofwild/index.jsp?game=S-TW02&sid=x&pm=6&token=y&m=SGDEMO&c=EUR&language=en_US&type=web');
  assert.equal(parsed.base, null);
  assert.deepEqual(parsed.game, { code: 'S-TW02', folder: 'treeofwild', version: '20260101P', name: 'treeofwild' });
  assert.equal(parsed.language, 'en_US');
  assert.equal(parseDemoLink('touch/fsnew/20260101P/games/treeofwild/index.jsp?game=S-TW02').base, null);
});

test('adds https:// to a link copied without it', () => {
  assert.equal(parseDemoLink('dev-go.object1.net/touch/fsnew/20260101P/games/treeofwild/index.jsp?game=S-TW02').base,
    'https://dev-go.object1.net/touch/fsnew/');
});

test('refuses links that do not open a game', () => {
  for (const link of ['https://go.fastspinplay.com/touch/fsnew/list.jsp', 'not a link', '', 'ftp://x/a/games/b/index.jsp']) {
    assert.equal(parseDemoLink(link), null, link);
  }
});

test('reads the language from the usual page-link spellings', async () => {
  const { detectLanguageFromUrl } = await import('../public/compare.js');
  const cases = {
    'https://qa-static.object1.net/touch/fsnew/20260101P/games/treeofwild/assets/paytable_th_TH.8faab0d0.html': 'th_TH',
    'https://x/assets/help_vi_VN.html?v=2': 'vi_VN',
    'https://x/help.html?language=ja_JP&type=web': 'ja_JP',
    'https://x/th-TH/paytable.html': 'th_TH',
    'https://x/paytable_PT_pt.html': 'pt_PT',
    'https://x/assets/paytable.ba9e9fcd.html': null,
    'https://x/games/treeofwild/index.jsp?game=S-TW02': null,
  };
  for (const [url, code] of Object.entries(cases)) assert.equal(detectLanguageFromUrl(url), code, url);
});
