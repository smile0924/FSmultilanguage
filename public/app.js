import {
  LANGUAGES, STATUS, languageName, parseSheet, combineSheets, compareLanguage, pageToSegments, detectLanguageFromUrl, sheetKey,
} from './compare.js';
import {
  fetchText, loadGameList, parseDemoLink, resolveGamePages, pageKindName, collectGameStrings, SOURCE_KINDS,
} from './game-source.js';

const $ = (id) => document.getElementById(id);
const EMPTY_SHEET = { headerRow: 0, columns: [], languages: [], rows: [] };

// What the game tab can collect: everything, everything but OCR, one page type, or only image lettering.
// CONTENT_LISTED reads everything too but reports only the Excel's lines, for an Excel listing a few changes.
const CONTENT_ALL = '*all';
const CONTENT_LISTED = '*listed';
const CONTENT_NO_OCR = '*text';
const CONTENT_IMAGES = '*images';
// Row results images cannot improve on, so OCR is skipped when every Excel line ends up this way.
const SETTLED = new Set(['match', 'covered']);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Game lists of each environment (the test-account links). map.js sits next to each list.jsp.
// Their game files come from sibling hosts (qa-static.object1.net, contents.fastspinplay.com…),
// so server.js allows each of these domains.
const LIST_ENVS = [
  { id: 'rng', name: 'RNG', url: 'https://qa-go.object1.net/touch/fsnew/list.jsp' },
  { id: 'dev', name: 'DEV', url: 'https://dev-go.object1.net/touch/fsnew/list.jsp' },
  { id: 'stg', name: 'STG', url: 'https://lobby-egame-staging.fsuat.com/touch/fsnew/list.jsp' },
  { id: 'fun', name: 'FUN', url: 'https://go.fastspindemo.com/touch/fsnew/list.jsp' },
  { id: 'live', name: 'FS LIVE', url: 'https://go.fastspinplay.com/touch/fsnew/list.jsp' },
];
const ENV_CUSTOM = 'custom';
// Fixed by request (not adjustable): a near line under 95% similar to an Excel answer counts as not found
// (遊戲找不到 + Excel 未列出) rather than 文字不符. A match always needs the same text either way.
const THRESHOLD = 0.95;

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`fsml.${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(`fsml.${key}`, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
};

const state = {
  workbooks: [], // { id, name, sheets: [{ name, parsed }] }
  primaryId: 0, // the main Excel file: game lines look here first, then in the others
  primaryName: '',
  groupKey: '', // which game's sheets are in use (sheets are grouped by name across files)
  picked: new Set(), // `${workbook id}|${sheet name}` of the sheets in use
  sheetName: '',
  sheet: null,
  tab: 'game',
  gameList: null,
  gamePages: new Map(),
  gameCode: '', // the game picked in the search box
  currentGame: null,
  demoGame: null, // the game a DEMO link opens: { game, env, linkLang, link, …resolved pages }
  runs: [],
  selected: 0,
  filter: 'all',
  view: 'game', // 'game': every game string answered by the Excel; 'excel': every Excel row and where the game has it
  gameFilter: 'all',
  listed: false, // the last run reports only the Excel's lines (CONTENT_LISTED)
  runEnv: '', // environment of the last run's game, for the report's file name
  runGame: '', // name of the last run's game, for the report's file name
};

// ---------------------------------------------------------------------------
// Step 1: reference workbooks

let nextWorkbookId = 1;

/** A sheet's cells as rows read from A1, so row and column indexes match Excel's own (D20 is row 20, column D). */
function sheetRows(ws) {
  const opts = { header: 1, defval: '', raw: false };
  if (ws?.['!ref']) {
    const range = XLSX.utils.decode_range(ws['!ref']);
    range.s = { r: 0, c: 0 };
    opts.range = XLSX.utils.encode_range(range);
  }
  return XLSX.utils.sheet_to_json(ws, opts);
}
const pickId = (wb, sheetName) => `${wb.id}|${sheetName}`;
const gameLabel = (sheetName) => sheetName.replace(/^\s*fs\s*[-–:]\s*/i, '').trim() || sheetName;

async function addWorkbooks(files) {
  const added = [];
  for (const file of files) {
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheets = wb.SheetNames.map((name) => ({
        name,
        parsed: parseSheet(sheetRows(wb.Sheets[name])),
      }));
      // Two files may share a name (say from two folders); both are kept and told apart by a number.
      let name = file.name;
      for (let n = 2; state.workbooks.some((w) => w.name === name); n++) name = file.name.replace(/(\.[^.]+)?$/, ` (${n})$1`);
      const entry = { id: nextWorkbookId++, name, sheets };
      state.workbooks.push(entry);
      added.push(entry);
    } catch (err) {
      alert(`無法讀取「${file.name}」：${err.message}`);
    }
  }
  if (!state.groupKey) state.groupKey = sheetGroups()[0]?.key || '';
  for (const wb of added) for (const id of autoPicks(wb, state.groupKey)) state.picked.add(id);
  if (!state.workbooks.some((w) => w.id === state.primaryId)) state.primaryId = state.workbooks[0]?.id || 0;
  renderReference();
}

/**
 * The sheets of a file to use for a game: those named after the game, or, when the file has no such
 * sheet but only one usable sheet (a per-game file), that one. Every uploaded file takes part this way.
 */
function autoPicks(wb, key) {
  const usable = wb.sheets.filter((s) => s.parsed.rows.length);
  const named = usable.filter((s) => (sheetKey(s.name) || s.name) === key);
  return (named.length ? named : usable.length === 1 ? usable : []).map((s) => pickId(wb, s.name));
}

/** What one file contributes right now, shown next to its name. */
function workbookUse(wb) {
  const usable = wb.sheets.filter((s) => s.parsed.rows.length);
  const used = wb.sheets.filter((s) => state.picked.has(pickId(wb, s.name)));
  if (!usable.length) return { tone: 'bad', text: '找不到語言標題列，未使用' };
  if (!used.length) return { tone: 'warn', text: `未使用：沒有「${state.sheetName}」分頁，請在下方勾選` };
  return { tone: 'ok', text: `使用 ${used.map((s) => `「${s.name}」`).join('')} · ${used.reduce((n, s) => n + s.parsed.rows.length, 0)} 筆` };
}

function removeWorkbook(id) {
  const wb = state.workbooks.find((w) => w.id === id);
  if (!wb) return;
  for (const s of wb.sheets) state.picked.delete(pickId(wb, s.name));
  state.workbooks = state.workbooks.filter((w) => w.id !== id);
  if (state.primaryId === id) state.primaryId = state.workbooks[0]?.id || 0;
  renderReference();
}

/** Sheets with a language header row, grouped by game across all files ("FS - Tree of Wild" = "Tree of Wild"). */
function sheetGroups() {
  const groups = new Map();
  for (const wb of state.workbooks) {
    for (const s of wb.sheets) {
      if (!s.parsed.rows.length) continue;
      const key = sheetKey(s.name) || s.name;
      if (!groups.has(key)) groups.set(key, { key, label: gameLabel(s.name), sheets: [] });
      groups.get(key).sheets.push({ wb, s });
    }
  }
  return [...groups.values()];
}

function selectGroup(key) {
  state.groupKey = key;
  state.picked = new Set(state.workbooks.flatMap((wb) => autoPicks(wb, key)));
  renderReference();
}

function renderSheetPicks(groups) {
  const current = groups.find((g) => g.key === state.groupKey);
  const item = ({ wb, s }) => `
    <label class="pick">
      <input type="checkbox" data-pick="${esc(pickId(wb, s.name))}"${state.picked.has(pickId(wb, s.name)) ? ' checked' : ''}>
      <span class="pick-name"><span class="pick-file">${esc(wb.name)}</span> › ${esc(s.name)}</span>
      <span class="pick-n">${s.parsed.rows.length} 筆</span>
    </label>`;
  // Sheets in use come first (named after the game or not); the rest can be added from the fold.
  const others = groups.filter((g) => g !== current).flatMap((g) => g.sheets);
  const inUse = [...(current?.sheets || []), ...others.filter(({ wb, s }) => state.picked.has(pickId(wb, s.name)))];
  const rest = others.filter(({ wb, s }) => !state.picked.has(pickId(wb, s.name)));
  $('sheetPicks').innerHTML = `
    ${inUse.map(item).join('')}
    ${rest.length ? `<details class="pick-more"><summary>加入其他分頁（${rest.length}）</summary>${rest.map(item).join('')}</details>` : ''}`;
}

function renderReference() {
  const has = state.workbooks.length > 0;
  $('refDrop').hidden = has;
  $('refInfo').hidden = !has;
  const groups = sheetGroups();
  if (!groups.some((g) => g.key === state.groupKey)) {
    state.groupKey = groups[0]?.key || '';
    state.picked = new Set(state.workbooks.flatMap((wb) => autoPicks(wb, state.groupKey)));
  }
  state.sheetName = groups.find((g) => g.key === state.groupKey)?.label || '';
  state.primaryName = state.workbooks.find((w) => w.id === state.primaryId)?.name || '';
  const several = state.workbooks.length > 1;
  $('refFiles').innerHTML = state.workbooks.map((w) => {
    const use = workbookUse(w);
    const primary = w.id === state.primaryId;
    return `
    <li class="file-line${several && primary ? ' primary' : ''}">
      ${several ? `<label class="primary-pick" title="遊戲字句先用這個檔案比對，找不到才用其他檔案">
        <input type="radio" name="primaryWb" value="${w.id}"${primary ? ' checked' : ''}>主要</label>` : ''}
      <span class="file-icon" aria-hidden="true">XLSX</span>
      <span class="file-text">
        <span class="file-name" title="${esc(w.name)}">${esc(w.name)}</span>
        <span class="file-use ${use.tone}">${esc(use.text)}${several && !primary ? ' · 主要檔案找不到時使用' : ''}</span>
      </span>
      <span class="meta">${w.sheets.length} 個分頁</span>
      <button type="button" class="link" data-remove-wb="${w.id}">移除</button>
    </li>`;
  }).join('');
  $('sheetSelect').innerHTML = groups.length
    ? groups.map((g) => {
      const n = g.key === state.groupKey ? state.picked.size : g.sheets.length;
      return `<option value="${esc(g.key)}"${g.key === state.groupKey ? ' selected' : ''}>${esc(g.label)}${n > 1 ? `（${n} 個分頁）` : ''}</option>`;
    }).join('')
    : '<option value="">沒有可用的分頁</option>';
  $('sheetSelect').disabled = !groups.length;
  renderSheetPicks(groups);

  const parts = [];
  for (const wb of state.workbooks) {
    for (const s of wb.sheets) if (state.picked.has(pickId(wb, s.name))) parts.push({ sheet: s.parsed, file: wb.name, sheetName: s.name });
  }
  state.sheet = parts.length ? combineSheets(parts) : null;
  const { sheet } = state;
  if (!groups.length) {
    $('sheetMeta').textContent = '這些檔案的分頁都找不到語言標題列（例如 EN、Thai、Japan）。';
    $('langChips').innerHTML = '';
  } else if (!sheet) {
    $('sheetMeta').textContent = '請至少勾選一個分頁。';
    $('langChips').innerHTML = '';
  } else {
    $('sheetMeta').textContent = parts.length > 1
      ? `${sheet.rows.length} 列，來自 ${parts.length} 個分頁（同一句同翻譯只比對一次）· ${sheet.languages.length} 種語言`
      : `${sheet.rows.length} 筆字串 · 標題在第 ${sheet.headerRow} 列 · ${sheet.languages.length} 種語言`;
    $('langChips').innerHTML = sheet.languages.map((code) => {
      const rev = sheet.columns.find((c) => c.code === code && c.revised);
      return `<span class="chip">${esc(languageName(code))}<code>${code}</code>${rev ? `<span class="rev" title="以「${esc(rev.header)}」欄優先">含修訂</span>` : ''}</span>`;
    }).join('');
  }
  autoPickGame();
  refreshLanguageSelects();
  updateRunButton();
  recompute(); // results already on screen follow the new reference
}

/**
 * Short names that tell files apart: the part after what all their names share, so
 * "FS - Version 137-EUR.xlsx" and "FS - Version 137-ASIA.xlsx" become "EUR" and "ASIA".
 */
function fileTags(files) {
  const bases = [...files].map((f) => [f, f.replace(/\.[^.]+$/, '')]);
  let prefix = bases[0]?.[1] || '';
  for (const [, b] of bases) while (prefix && !b.startsWith(prefix)) prefix = prefix.slice(0, -1);
  if (bases.length < 2) prefix = '';
  return new Map(bases.map(([f, b]) => {
    const rest = b.slice(prefix.length).replace(/^[\s_\-–.]+/, '') || b;
    return [f, rest.length > 20 ? `${rest.slice(0, 18)}…` : rest];
  }));
}

/** Where a result row comes from, shown only when more than one sheet is in use. */
function rowTag(r) {
  const sources = state.sheet?.sources || [];
  if (!r.origin || sources.length < 2) return '';
  const files = new Set(sources.map((s) => s.file));
  const file = fileTags(files).get(r.origin.file);
  // The sheet is named when its file brings more than one sheet, so "row 2" is never ambiguous.
  const sheetsOfFile = sources.filter((s) => s.file === r.origin.file).length;
  if (files.size > 1) return sheetsOfFile > 1 ? `${file} › ${gameLabel(r.origin.sheetName)}` : file;
  return gameLabel(r.origin.sheetName);
}

const rowLabel = (r) => (rowTag(r) ? `${rowTag(r)} · ${r.cell ?? r.rowNumber}` : String(r.cell ?? r.rowNumber));

// ---------------------------------------------------------------------------
// Step 2: what to compare against

function langOptions(codes, selected) {
  return codes.map((c) => `<option value="${c}"${c === selected ? ' selected' : ''}>${esc(languageName(c))}（${c}）</option>`).join('');
}

function refreshLanguageSelects() {
  renderUrlList();
  if (state.currentGame) fillGameLanguages('game');
  if (state.demoGame) fillGameLanguages('demo');
}

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.tabs [role="tab"]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  document.querySelectorAll('.tabpanel').forEach((p) => { p.hidden = p.dataset.panel !== tab; });
  updateRunButton();
}

// 遊戲清單 and DEMO連結 both compare a whole game: they share the code below, each with its own menus.
const GAME_TABS = {
  game: { kind: 'pageKind', lang: 'gameLang', status: 'gameStatus' },
  demo: { kind: 'demoKind', lang: 'demoLang', status: 'demoStatus' },
};
const gameOf = (tab) => (tab === 'demo' ? state.demoGame : tab === 'game' ? state.currentGame : null);

function tabStatus(tab, msg, tone = '') {
  const el = $(GAME_TABS[tab].status);
  el.className = `status ${tone}`;
  el.innerHTML = msg;
}
const gameStatus = (msg, tone) => tabStatus('game', msg, tone);
const demoStatus = (msg, tone) => tabStatus('demo', msg, tone);

/** Empties a tab's 內容 and 語言 menus while its game is (re)loading. */
function clearGameMenus(tab) {
  const { kind, lang } = GAME_TABS[tab];
  $(kind).disabled = true;
  $(kind).innerHTML = $(lang).innerHTML = '';
}

/** Fills a tab's 內容 menu for a game whose pages were found, then its 語言 menu. */
function showGameContent(tab, current) {
  const kinds = Object.keys(current.pages).sort((a, b) => (a === 'paytable' ? -1 : b === 'paytable' ? 1 : a.localeCompare(b)));
  const hasImages = Object.keys(current.images).length > 0;
  if (!kinds.length && !hasImages) throw new Error('遊戲程式裡找不到任何語言資源（paytable_xx_XX.html 或圖片）');
  if (tab === 'demo') state.demoGame = current;
  else state.currentGame = current;
  const el = $(GAME_TABS[tab].kind);
  const prev = store.get('content', CONTENT_ALL);
  el.innerHTML = [
    hasImages ? `<option value="${CONTENT_ALL}">全部字句（頁面＋文字資料＋圖片 OCR）</option>` : '',
    `<option value="${CONTENT_LISTED}">只比對 Excel 上的字句（只改了少數字句時用）</option>`,
    `<option value="${CONTENT_NO_OCR}">頁面＋文字資料（不含圖片）</option>`,
    ...kinds.map((k) => `<option value="${esc(k)}">只有${esc(pageKindName(k))}</option>`),
    hasImages ? `<option value="${CONTENT_IMAGES}">只有遊戲內圖片文字（OCR）</option>` : '',
  ].join('');
  if ([...el.options].some((o) => o.value === prev)) el.value = prev;
  el.disabled = false;
  fillGameLanguages(tab);
}

const currentEnv = () => LIST_ENVS.find((e) => e.id === $('listEnv').value) || null;
const envName = () => currentEnv()?.name || '自訂網址';
let listLoads = 0;

/** Shows the URL box only for 自訂網址. */
function showListUrlField() {
  $('listUrlField').hidden = $('listEnv').value !== ENV_CUSTOM;
}

async function loadList() {
  const env = currentEnv();
  const url = env ? env.url : $('listUrl').value.trim();
  store.set('listEnv', $('listEnv').value);
  if (!env) store.set('listUrl', url);
  // Forget the previous environment's games first, so a failed load cannot leave them selectable.
  const token = ++listLoads;
  const current = () => token === listLoads;
  state.gameList = null;
  state.gamePages.clear();
  state.gameCode = '';
  state.currentGame = null;
  $('gameSearch').disabled = true;
  closePicker();
  $('gameSearch').placeholder = '請先載入遊戲清單';
  clearGameMenus('game');
  updateRunButton();
  if (!url) {
    $('loadList').disabled = false;
    gameStatus('貼上遊戲清單網址（…/touch/fsnew/list.jsp）後按 Enter 或「重新載入」');
    return;
  }
  $('loadList').disabled = true;
  gameStatus(`<span class="spinner"></span> 載入 ${esc(envName())} 遊戲清單…`);
  const slow = setTimeout(() => current() && gameStatus(`<span class="spinner"></span> 載入 ${esc(envName())} 遊戲清單…（伺服器回應較慢，沒回應時會自動重試）`), 5000);
  try {
    let list;
    try {
      list = await loadGameList(url);
    } finally {
      clearTimeout(slow);
    }
    if (!current()) return; // another environment was picked meanwhile
    state.gameList = list;
    $('gameSearch').disabled = false;
    closePicker();
    gameStatus(`${esc(envName())}：共 ${list.games.length} 款遊戲`, 'ok');
    if (!autoPickGame()) {
      const last = store.get('game', '');
      if (last && list.games.some((g) => g.code === last)) await pickGame(last);
    }
  } catch (err) {
    if (current()) gameStatus(esc(`${envName()} 載入失敗：${err.message}`), 'error');
  } finally {
    if (current()) $('loadList').disabled = false;
  }
}

/** Picks the game whose name matches the selected sheet, e.g. "FS - Tree of Wild" → Tree of Wild. */
function autoPickGame() {
  if (!state.gameList || !state.sheetName) return false;
  const key = sheetKey(state.sheetName);
  const game = state.gameList.games.find((g) => sheetKey(g.name) === key || g.folder === key);
  if (!game || state.gameCode === game.code) return Boolean(game);
  pickGame(game.code);
  return true;
}

// --- Game picker: typing the first letters of a name (or its code) lists the games that start that way ---

const searchKey = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const words = (s) => String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const gameText = (g) => `${g.name}（${g.code}）· ${g.version || '—'}`;
const GAME_PLACEHOLDER = '輸入遊戲名稱或代碼的前幾個字';
const picker = { matches: [], active: -1 };

/**
 * Games for what was typed, best first: the name starts with it, then each typed word starts a word of the
 * name ("tree w" → Tree of Wild), then the code ("tw02" → S-TW02), the initials ("tow"), and anywhere in the name.
 */
function findGames(query) {
  const games = state.gameList?.games || [];
  const q = searchKey(query);
  if (!q) return games;
  const typed = words(query);
  const scored = [];
  for (const g of games) {
    const name = searchKey(g.name);
    const nameWords = words(g.name);
    const codes = [searchKey(g.code), searchKey(g.code.split('-').pop()), searchKey(g.folder)];
    let score = -1;
    if (name.startsWith(q)) score = 0;
    else if (typed.every((t) => nameWords.some((w) => w.startsWith(t)))) score = 1;
    else if (codes.some((c) => c.startsWith(q))) score = 2;
    else if (nameWords.map((w) => w[0]).join('').startsWith(q)) score = 3;
    else if (name.includes(q) || codes.some((c) => c.includes(q))) score = 4;
    if (score >= 0) scored.push({ g, score });
  }
  // A stable sort keeps the list order (newest version first) among equally good matches.
  return scored.sort((a, b) => a.score - b.score).map((s) => s.g);
}

/** The game name with the typed text marked where it appears. */
function markTyped(name, query) {
  const q = query.trim();
  const at = q ? name.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return esc(name);
  return `${esc(name.slice(0, at))}<b>${esc(name.slice(at, at + q.length))}</b>${esc(name.slice(at + q.length))}`;
}

function openPicker(query) {
  picker.matches = findGames(query);
  const current = picker.matches.findIndex((g) => g.code === state.gameCode);
  picker.active = query ? (picker.matches.length ? 0 : -1) : current;
  const list = $('gameOptions');
  list.innerHTML = picker.matches.length
    ? picker.matches.map((g, i) => `
      <li role="option" id="gameOpt${i}" data-code="${esc(g.code)}" aria-selected="${i === picker.active}">
        <span class="combo-name">${markTyped(g.name, query)}</span>
        <span class="combo-meta">${esc(g.code)} · ${esc(g.version || '—')}</span>
      </li>`).join('')
    : '<li class="combo-empty">找不到符合的遊戲</li>';
  list.hidden = false;
  $('gameSearch').setAttribute('aria-expanded', 'true');
  moveActive(0);
}

function closePicker() {
  const input = $('gameSearch');
  $('gameOptions').hidden = true;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  input.placeholder = GAME_PLACEHOLDER;
  const game = state.gameList?.games.find((g) => g.code === state.gameCode);
  input.value = game ? gameText(game) : '';
}

function moveActive(step) {
  const n = picker.matches.length;
  if (!n) return;
  picker.active = picker.active < 0 ? (step < 0 ? n - 1 : 0) : (picker.active + step + n) % n;
  const items = $('gameOptions').querySelectorAll('[role="option"]');
  items.forEach((li, i) => li.setAttribute('aria-selected', String(i === picker.active)));
  const li = items[picker.active];
  if (!li) return;
  li.scrollIntoView({ block: 'nearest' });
  $('gameSearch').setAttribute('aria-activedescendant', li.id);
}

async function pickGame(code) {
  const changed = code !== state.gameCode;
  state.gameCode = code;
  closePicker();
  // Still in the box after a choice: typing again replaces the name instead of adding to it.
  if (document.activeElement === $('gameSearch')) $('gameSearch').select();
  if (changed) await selectGame(code);
}

async function selectGame(code) {
  const game = state.gameList?.games.find((g) => g.code === code);
  state.currentGame = null;
  clearGameMenus('game');
  updateRunButton();
  if (!game) return gameStatus('');
  store.set('game', code);
  gameStatus('<span class="spinner"></span> 尋找各語言頁面…');
  const list = state.gameList;
  const stale = () => state.gameList !== list || state.gameCode !== code; // another environment or game was picked meanwhile
  try {
    let resolved = state.gamePages.get(code);
    if (!resolved) {
      resolved = await resolveGamePages(list.base, game, (m) => stale() || gameStatus(`<span class="spinner"></span> ${esc(m)}`));
      if (state.gameList !== list) return; // these pages belong to the previous environment's list
      state.gamePages.set(code, resolved);
    }
    if (stale()) return;
    showGameContent('game', { game, env: envName(), ...resolved });
  } catch (err) {
    if (!stale()) gameStatus(esc(err.message), 'error');
  }
  updateRunButton();
}

/** What to collect for the content option selected in a game tab. */
function contentPlan(tab) {
  const { pages, images, texts } = gameOf(tab);
  const content = $(GAME_TABS[tab].kind).value;
  const kinds = Object.keys(pages);
  const hasAny = (c) => kinds.some((k) => pages[k][c]) || texts[c] || images[c]?.length;
  if (content === CONTENT_ALL) return { pageKinds: kinds, includeTexts: true, includeImages: true, has: hasAny };
  if (content === CONTENT_LISTED) {
    return { pageKinds: kinds, includeTexts: true, includeImages: Object.keys(images).length > 0, listedOnly: true, has: hasAny };
  }
  if (content === CONTENT_NO_OCR) return { pageKinds: kinds, includeTexts: true, includeImages: false, has: (c) => kinds.some((k) => pages[k][c]) || texts[c] };
  if (content === CONTENT_IMAGES) return { pageKinds: [], includeTexts: false, includeImages: true, has: (c) => images[c]?.length };
  return { pageKinds: [content], includeTexts: false, includeImages: false, has: (c) => pages[content]?.[c] };
}

// Languages the user unticked; every other listed language starts ticked. Shared by both game tabs.
const langOff = () => new Set(store.get('langOff', []));

/** The ticked languages of a game tab. */
const pickedLanguages = (tab) => [...$(GAME_TABS[tab].lang).querySelectorAll('input:checked')].map((i) => i.value);

function saveLanguagePicks(tab) {
  const off = langOff();
  for (const input of $(GAME_TABS[tab].lang).querySelectorAll('input:not(:disabled)')) {
    if (input.checked) off.delete(input.value);
    else off.add(input.value);
  }
  store.set('langOff', [...off]);
}

function fillGameLanguages(tab) {
  const plan = contentPlan(tab);
  const langEl = $(GAME_TABS[tab].lang);
  store.set('content', $(GAME_TABS[tab].kind).value);
  const excel = state.sheet?.languages || [];
  const all = LANGUAGES.map((l) => l.code);
  const gameLangs = all.filter((c) => plan.has(c));
  // The Excel's languages to tick from (one the game lacks is shown but cannot be ticked); with no Excel,
  // the game's. Checking only the Excel's lines needs an Excel.
  const listed = excel.length ? all.filter((c) => excel.includes(c)) : plan.listedOnly ? [] : gameLangs;
  const off = langOff();
  langEl.innerHTML = listed.map((c) => {
    const ok = gameLangs.includes(c);
    return `<label class="lang-pick${ok ? '' : ' off'}"${ok ? '' : ' title="遊戲沒有這個語言"'}>
      <input type="checkbox" value="${c}"${ok && !off.has(c) ? ' checked' : ''}${ok ? '' : ' disabled'}>${esc(languageName(c))}<code>${c}</code></label>`;
  }).join('');
  const lacking = excel.filter((c) => !plan.has(c));
  let msg;
  if (plan.listedOnly && !state.sheet?.rows.length) msg = '請先在左邊上傳 Excel：這個選項只比對 Excel 上列出的字句';
  else {
    msg = `遊戲有 ${LANGUAGES.filter((l) => plan.has(l.code)).length} 種語言`;
    if (lacking.length) msg += `；Excel 有但遊戲沒有：${lacking.map((c) => esc(languageName(c))).join('、')}`;
    if (plan.listedOnly) msg += '<br><span class="hint-text">只列出 Excel 上的字句；頁面文字都找到時不跑圖片 OCR，比較快</span>';
    else if (plan.includeImages) msg += '<br><span class="hint-text">圖片文字用 OCR 辨識：第一次會下載辨識模型，每種語言約 20–60 秒</span>';
  }
  tabStatus(tab, msg, listed.some((c) => gameLangs.includes(c)) ? 'ok' : 'error');
  updateRunButton();
}

// ---------------------------------------------------------------------------
// DEMO連結: the game, version and environment come from a launch link; every language can be checked.

let demoLoads = 0;
let loadedDemoLink = '';

async function loadDemo(force = false) {
  const link = $('demoUrl').value.trim();
  if (!force && link === loadedDemoLink) return; // already showing (or loading) this link
  loadedDemoLink = link;
  const token = ++demoLoads;
  const current = () => token === demoLoads;
  state.demoGame = null;
  clearGameMenus('demo');
  $('demoInfo').textContent = '';
  $('demoEnvField').hidden = true;
  updateRunButton();
  if (!link) return demoStatus('');
  const parsed = parseDemoLink(link);
  if (!parsed) {
    return demoStatus('看不出是哪款遊戲：請貼開遊戲的網址，像 https://…/touch/fsnew/20260101P/games/treeofwild/index.jsp?game=S-TW02&…', 'error');
  }
  let { base } = parsed;
  let env;
  if (base) {
    const origin = new URL(base).origin;
    env = LIST_ENVS.find((e) => new URL(e.url).origin === origin)?.name || new URL(base).hostname;
  } else {
    // A copied path such as /fsnew/20260101P/games/…: the chosen environment supplies the server.
    $('demoEnvField').hidden = false;
    const picked = LIST_ENVS.find((e) => e.id === $('demoEnv').value) || LIST_ENVS[0];
    base = new URL('.', picked.url).href;
    env = picked.name;
  }
  const game = { ...parsed.game };
  $('demoLoad').disabled = true;
  demoStatus('<span class="spinner"></span> 讀取遊戲資料…');
  try {
    // map.js has the game's display name (and its code, if the link left it out).
    try {
      const list = await loadGameList(new URL('list.jsp', base).href);
      const known = list.games.find((g) => (game.code ? g.code === game.code : g.folder === game.folder));
      if (known) Object.assign(game, { code: known.code, name: known.name });
    } catch { /* the folder name will do */ }
    if (!current()) return;
    if (!game.code) throw new Error('連結裡沒有 game= 遊戲代碼');
    const linkLang = parsed.language ? `連結語言：${languageName(parsed.language)}（${parsed.language}），可在下面改選其他語言` : '';
    $('demoInfo').textContent = [`${env} · ${game.name}（${game.code}）· ${game.version}`, linkLang].filter(Boolean).join('　');
    const resolved = await resolveGamePages(base, game, (m) => current() && demoStatus(`<span class="spinner"></span> ${esc(m)}`));
    if (!current()) return;
    showGameContent('demo', { game, env, linkLang: parsed.language, link, ...resolved });
  } catch (err) {
    if (current()) demoStatus(esc(`讀取失敗：${err.message}`), 'error');
  } finally {
    if (current()) $('demoLoad').disabled = false;
  }
  updateRunButton();
}

// ---------------------------------------------------------------------------
// 頁面連結: each pasted page link is listed with the language read from it; one that names none gets picked by hand.

const urlLangs = new Map(); // link → language picked by hand

function pastedUrls() {
  return [...new Set($('urlInput').value.split(/\s+/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s)))];
}
const urlLanguage = (url) => urlLangs.get(url) || detectLanguageFromUrl(url);

function fileNameOf(url) {
  const name = url.split(/[?#]/)[0].split('/').filter(Boolean).pop() || url;
  try { return decodeURIComponent(name); } catch { return name; }
}

function renderUrlList() {
  const urls = pastedUrls();
  const all = LANGUAGES.map((l) => l.code);
  $('urlList').innerHTML = urls.map((url, i) => {
    const code = urlLanguage(url);
    const demo = parseDemoLink(url);
    const how = demo ? 'DEMO 連結' : urlLangs.has(url) ? '手動選' : code ? '依網址' : '看不出語言';
    return `<li class="${demo || !code ? 'need' : ''}">
      <span class="name" title="${esc(url)}">${esc(fileNameOf(url))}</span>
      <select data-url="${i}" aria-label="${esc(fileNameOf(url))} 的語言"${demo ? ' disabled' : ''}>${code ? '' : '<option value="" selected>請選語言</option>'}${langOptions(all, code)}</select>
      <span class="how">${how}</span>
    </li>`;
  }).join('');
  const demos = urls.filter((u) => parseDemoLink(u)).length;
  const unknown = urls.filter((u) => !parseDemoLink(u) && !urlLanguage(u)).length;
  const el = $('urlStatus');
  const msgs = [
    demos ? `${demos} 個是開遊戲的 DEMO 連結，請改貼到「DEMO連結」分頁` : '',
    unknown ? `${unknown} 個連結看不出語言，請在右邊選` : '',
  ].filter(Boolean);
  el.className = `status ${msgs.length ? 'error' : urls.length ? 'ok' : ''}`;
  el.textContent = msgs.length ? msgs.join('；') : urls.length ? `共 ${urls.length} 個頁面` : '';
}

const pageLines = (content, source, href) => pageToSegments(content).map((text) => ({ text, kind: 'page', source, href }));

function buildJobs() {
  if (GAME_TABS[state.tab]) {
    const tab = state.tab;
    const resolved = gameOf(tab);
    if (!resolved) return [];
    const plan = contentPlan(tab);
    const codes = pickedLanguages(tab);
    const label = $(GAME_TABS[tab].kind).selectedOptions[0]?.textContent || '';
    return codes.map((code) => ({
      code,
      href: resolved.pages.paytable?.[code] || Object.values(resolved.pages).map((p) => p[code]).find(Boolean),
      label,
      heavy: plan.includeImages,
      listed: Boolean(plan.listedOnly),
      load: async (onProgress) => {
        if (!plan.listedOnly || !plan.includeImages) return collectGameStrings(resolved, code, { ...plan, onProgress });
        // A few Excel lines to check: OCR (the slow part) runs only when the page text leaves some unanswered.
        const lines = await collectGameStrings(resolved, code, { ...plan, includeImages: false, onProgress });
        const open = compareLanguage(sheetOrEmpty(), code, lines, options()).results.filter((r) => !SETTLED.has(r.status)).length;
        if (!open) return lines;
        onProgress(`頁面文字有 ${open} 句未對上，讀取圖片文字…`);
        return [...lines, ...await collectGameStrings(resolved, code, { pageKinds: [], includeTexts: false, includeImages: true, onProgress })];
      },
    }));
  }
  if (state.tab === 'url') {
    return pastedUrls().filter((url) => urlLanguage(url) && !parseDemoLink(url)).map((url) => ({
      code: urlLanguage(url), href: url, label: url,
      load: async () => pageLines(await fetchText(url), fileNameOf(url), url),
    }));
  }
  return [];
}

function updateRunButton() {
  const jobs = buildJobs().length;
  $('runBtn').disabled = !jobs;
  $('runBtn').textContent = state.sheet?.rows.length ? '開始比對' : '抓取字句';
}

// ---------------------------------------------------------------------------
// Step 3: run and show results

function options() {
  // The main Excel file answers first; the others follow in the order they are listed.
  const primary = state.workbooks.find((w) => w.id === state.primaryId);
  const priority = [primary, ...state.workbooks.filter((w) => w !== primary)].filter(Boolean).map((w) => w.name);
  return {
    threshold: THRESHOLD,
    placeholders: $('optPlaceholders').checked,
    ignoreCase: $('optCase').checked,
    priority,
  };
}

const sheetOrEmpty = () => state.sheet || EMPTY_SHEET;

async function run() {
  const jobs = buildJobs();
  if (!jobs.length) return;
  $('runBtn').disabled = true;
  $('exportBtn').disabled = true;
  $('results').hidden = false;
  state.runs = jobs.map((j) => ({ ...j, state: 'loading', progress: '', lines: null, result: null, error: null }));
  state.selected = 0;
  state.filter = 'all';
  state.listed = jobs.some((j) => j.listed);
  state.runEnv = gameOf(state.tab)?.env || '';
  state.runGame = gameOf(state.tab)?.game.name || '';
  state.view = 'game';
  state.gameFilter = 'all';
  renderSummary();
  $('detail').innerHTML = '';
  const opts = options();
  const queue = [...state.runs];
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        r.lines = await r.load((msg) => { r.progress = msg; renderSummary(); });
        r.result = compareLanguage(sheetOrEmpty(), r.code, r.lines, opts);
        r.state = 'done';
      } catch (err) {
        r.error = err.message;
        r.state = 'error';
      }
      renderSummary();
      if (state.runs.indexOf(r) === state.selected) renderDetail();
    }
  };
  // OCR is heavy (one recognition engine per language), so fewer languages run at once.
  const parallel = jobs.some((j) => j.heavy) ? 2 : 4;
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker));
  const firstProblem = state.runs.findIndex((r) => r.result && (r.result.counts.diff || r.result.counts.outdated || r.result.counts.check || r.result.counts.minor));
  selectRun(firstProblem >= 0 ? firstProblem : 0);
  $('exportBtn').disabled = !state.runs.some((r) => r.result);
  updateRunButton();
}

/** Re-runs the comparison on already collected lines, after an option or an OCR correction changes. */
function recompute(onlyRun) {
  if (!state.runs.length) return;
  const opts = options();
  for (const r of onlyRun ? [onlyRun] : state.runs) {
    if (r.lines) r.result = compareLanguage(sheetOrEmpty(), r.code, r.lines, opts);
  }
  renderSummary();
  renderDetail();
}

/** Lines worth listing: anything with a letter (payout numbers such as "5" are left out). */
const listedLines = (run) => run.lines.map((l, i) => ({ ...l, index: i })).filter((l) => /\p{L}/u.test(l.text));

// Each game line is judged as a whole sentence against the Excel row (or two joined rows) that answers it.
const LINE_STATUS = {
  match: STATUS.match,
  outdated: STATUS.outdated,
  diff: STATUS.diff,
  check: STATUS.check,
  minor: STATUS.minor,
  unlisted: { label: 'Excel 未列出', tone: 'muted' },
};

/** Every game line in game order, with its whole-sentence result and the Excel rows that answer it. */
function gameLines(run) {
  const byId = new Map(run.result.results.map((r) => [r.id, r]));
  return listedLines(run).map((line, n) => {
    const lr = run.result.lineResults?.[line.index] || null;
    const rows = lr ? lr.rowIds.map((id) => byId.get(id)).filter(Boolean) : [];
    return { n: n + 1, line, rows, lr, status: lr ? lr.status : 'unlisted' };
  });
}

function lineCounts(run) {
  const c = { lines: 0, match: 0, bad: 0, check: 0, minor: 0, unlisted: 0 };
  for (const g of gameLines(run)) {
    c.lines++;
    if (g.status === 'diff' || g.status === 'outdated') c.bad++;
    else c[g.status]++;
  }
  c.notFound = run.result.counts.missing;
  return c;
}

/** Counts of a run of only the Excel's lines: one per Excel line, not per game line. */
function rowCounts(run) {
  const c = run.result.counts;
  return { lines: run.result.results.length - c.covered, match: c.match, bad: c.diff + c.outdated, check: c.check, minor: c.minor, notFound: c.missing };
}

const runCounts = (run) => (run.listed ? rowCounts(run) : lineCounts(run));

function verdict(run) {
  // e.g. FS LIVE still runs an older build of the game without this language's pages.
  if (!run.lines?.length) return '<span class="badge warn" title="這個環境的遊戲可能還沒上這個語言">遊戲裡沒有這個語言的字句</span>';
  if (!run.result.results.length) return '<span class="badge muted">Excel 無此語言</span>';
  const c = runCounts(run);
  if (c.bad) return `<span class="badge bad">有 ${c.bad} 處錯誤</span>`;
  if (c.check) return `<span class="badge warn">${c.check} 處需看圖確認</span>`;
  if (c.minor) return `<span class="badge warn">${c.minor} 處輕微差異</span>`;
  // With the 95% threshold a mistranslated line also lands here, so it is flagged rather than greyed out.
  if (c.notFound) return run.listed ? `<span class="badge warn">${c.notFound} 句遊戲裡找不到</span>` : `<span class="badge warn" title="可能還沒上版，也可能是翻錯（和 Excel 相似度低於 95%）">Excel 有 ${c.notFound} 句遊戲裡找不到</span>`;
  return '<span class="badge ok">全部正確</span>';
}

function numCell(n, tone, title = '') {
  return `<td class="num ${n ? tone : 'zero'}"${title ? ` title="${esc(title)}"` : ''}>${n}</td>`;
}

function renderSummary() {
  const { listed } = state;
  const span = listed ? 7 : 8;
  const rows = state.runs.map((r, i) => {
    const lang = `<td class="lang-cell"><strong>${esc(languageName(r.code))}</strong><code>${esc(r.code)}</code></td>`;
    const src = r.href
      ? `<td class="src"><a href="${esc(r.href)}" target="_blank" rel="noopener" title="${esc(r.href)}">${esc(r.label === r.href ? r.href.split('/').pop() : r.label)}</a></td>`
      : `<td class="src" title="${esc(r.label)}">${esc(r.label)}</td>`;
    if (r.state === 'loading') return `<tr data-run="${i}">${lang}<td colspan="${span}"><span class="spinner"></span> ${esc(r.progress || '讀取中…')}</td>${src}</tr>`;
    if (r.state === 'error') return `<tr data-run="${i}">${lang}<td colspan="${span}" class="err">讀取失敗：${esc(r.error)}</td>${src}</tr>`;
    const c = runCounts(r);
    const ocr = r.lines.filter((l) => l.ocr).length;
    const total = listed
      ? `<td class="num">${c.lines}</td>`
      : `<td class="num" title="${ocr ? `其中 ${ocr} 句來自圖片 OCR` : ''}">${c.lines}${ocr ? `<span class="ocr-n">（圖 ${ocr}）</span>` : ''}</td>`;
    return `<tr data-run="${i}" class="${i === state.selected ? 'selected' : ''}">${lang}<td>${verdict(r)}</td>${total}
      ${numCell(c.match, 'ok')}${numCell(c.bad, 'bad')}${numCell(c.check, 'warn')}${numCell(c.minor, 'warn')}
      ${listed ? '' : numCell(c.unlisted, '', '遊戲裡有、Excel 沒有對應的句子')}${numCell(c.notFound, 'warn', 'Excel 有、遊戲裡找不到的句子')}${src}</tr>`;
  }).join('');
  $('summary').innerHTML = `<table>
    <thead><tr><th>語言</th><th>結果</th><th class="num">${listed ? 'Excel 字句' : '遊戲字句'}</th><th class="num">相符</th><th class="num">錯誤</th><th class="num">看圖確認</th><th class="num">空白/標點</th>${listed ? '' : '<th class="num">Excel 未列出</th>'}<th class="num">${listed ? '遊戲找不到' : 'Excel 找不到'}</th><th>來源</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function selectRun(i) {
  state.selected = i;
  state.filter = 'all';
  state.gameFilter = 'all';
  renderSummary();
  renderDetail();
}

const visible = (s) => esc(s).replace(/ /g, '<span class="ws" title="空白">␣</span>');

function renderExpected(r, ops = r.expectedOps) {
  return ops.map(([t, s]) => {
    if (t === '=') return esc(s);
    if (t === '-') return `<mark class="del" title="遊戲裡缺少">${visible(s)}</mark>`;
    return '';
  }).join('');
}

function sourceTag(line) {
  if (!line) return '';
  return `<span class="line-src">${esc(SOURCE_KINDS[line.kind] || '')}${line.source ? ` · ${esc(line.source)}` : ''}</span>`;
}

function lineImage(line, cls = 'ocr-img') {
  return line?.image ? `<img class="${cls}" src="${line.image}" alt="${esc(line.text)}" loading="lazy">` : '';
}

/** The game text of a match with its differences marked; `trim` shortens long surrounding text. */
function renderMatchedText(p, trim) {
  const ops = p.ops.map(([t, s], k) => {
    if (t === '=') return esc(s);
    if (t === '+') return `<mark class="ins" title="遊戲裡的文字與 Excel 不同">${visible(s)}</mark>`;
    // Text missing from the game with nothing in its place: show where it should be.
    return p.ops[k + 1]?.[0] === '+' ? '' : `<span class="gap" title="此處缺少：${esc(s)}">‸</span>`;
  }).join('');
  const b = trim && p.before.length > 60 ? `…${p.before.slice(-60)}` : p.before;
  const a = trim && p.after.length > 60 ? `${p.after.slice(0, 60)}…` : p.after;
  return `${b ? `<span class="ctx">${esc(b)}</span>` : ''}${ops}${a ? `<span class="ctx">${esc(a)}</span>` : ''}`;
}

function renderPage(r, run) {
  const p = r.page;
  if (!p) return '<span class="ctx">—</span>';
  const line = run.lines[p.line];
  if (p.weak) {
    const text = p.before + p.ops.filter(([t]) => t !== '-').map(([, s]) => s).join('') + p.after;
    return `<span class="weak-label">最接近的文字（相似度低，可能不是同一句）</span>${lineImage(line, 'ocr-img weak')}<span class="weak">${esc(text)}</span>${sourceTag(line)}`;
  }
  // With no game-order view to correct OCR in, a misread can be fixed here.
  const edit = run.listed && line?.ocr
    ? `<input class="ocr-edit" data-line="${p.line}" value="${esc(line.text)}" aria-label="OCR 辨識文字，可修正" title="OCR 辨識結果，認錯可直接修改">`
    : '';
  return `${lineImage(line)}${p.ocr ? '<span class="ocr-tag">OCR</span>' : ''}${renderMatchedText(p, true)}${edit}${sourceTag(line)}`;
}

function renderNotes(notes) {
  return notes.length ? `<ul class="notes">${notes.map((n) => `<li class="${n.startsWith('Excel 內疑似') || n.startsWith('另一份') ? 'warn' : ''}">${esc(n)}</li>`).join('')}</ul>` : '';
}

function rowTitle(r) {
  if (!r.origin) return '';
  const also = r.alsoIn.length ? `\n也在：${r.alsoIn.map((o) => `${o.file} › ${o.sheetName} ${o.cell ?? `第 ${o.rowNumber} 列`}`).join('、')}` : '';
  return `${r.origin.file} › ${r.origin.sheetName} ${r.cell}（${r.header} 欄，第 ${r.rowNumber} 列）${also}`;
}

// --- Game view: every game string in order, answered by the Excel ---------------------------------

const GAME_FILTERS = [
  ['all', '全部'],
  ['problems', '需處理'],
  ['match', '相符'],
  ['unlisted', 'Excel 未列出'],
];

function gameLineMatches(g, f) {
  if (f === 'all') return true;
  if (f === 'problems') return ['diff', 'outdated', 'check', 'minor'].includes(g.status);
  return g.status === f;
}

function renderGameText(g) {
  const { line, lr } = g;
  const marked = lr && g.status !== 'match' ? `<div class="text">${renderMatchedText(lr.page, false)}</div>` : '';
  const head = `<span class="kind kind-${line.kind}">${esc(SOURCE_KINDS[line.kind] || '')}</span><span class="line-where" title="${esc([line.source, ...(line.also || [])].join('、'))}">${esc(line.source || '')}</span>`;
  if (line.ocr) {
    const low = line.confidence < 60 && !line.edited;
    return `${head}${lineImage(line)}
      <input class="ocr-edit" data-line="${line.index}" value="${esc(line.text)}" aria-label="OCR 辨識文字，可修正" title="OCR 辨識結果，認錯可直接修改">
      <span class="ocr-meta${low ? ' low' : ''}">OCR 信心 ${line.confidence}%${low ? '（偏低，請看圖確認）' : ''}${line.edited ? ' · 已手動修正' : ''}${line.alts?.length ? ` · 另一種辨識：${esc(line.alts.join(' / '))}` : ''}</span>
      ${marked}`;
  }
  return `${head}${marked || `<div class="text">${esc(line.text)}</div>`}`;
}

function renderAnswers(g) {
  if (!g.rows.length) return `<span class="ctx">${state.sheet?.rows.length ? 'Excel 沒有這句' : '—'}</span>`;
  // The answer's differences are marked for this line when one row answers it on its own.
  const ops = g.rows.length === 1 ? g.lr.expectedOps : null;
  const fallback = state.primaryName && state.workbooks.length > 1;
  return g.rows.map((r) => `
    <div class="answer">
      <div class="answer-head">
        <span class="row-chip" title="${esc(rowTitle(r))}">${esc(rowLabel(r))}</span>
        ${fallback && r.origin && r.origin.file !== state.primaryName ? '<span class="backup-tag" title="主要 Excel 沒有這句，改用其他檔案的答案">備用</span>' : ''}
        ${r.source === 'revised' ? `<span class="src-tag">${esc(r.header)}</span>` : ''}
      </div>
      <div class="text">${ops ? renderExpected(r, ops) : esc(r.expected)}</div>
      ${r.english && r.english !== r.expected ? `<div class="en">${esc(r.english)}</div>` : ''}
      ${renderNotes(r.notes.filter((n) => n.startsWith('Excel 內疑似') || n.startsWith('另一份')))}
    </div>`).join('');
}

function renderGameView(run) {
  const all = gameLines(run);
  const list = all.filter((g) => gameLineMatches(g, state.gameFilter));
  const filters = GAME_FILTERS.map(([k, label]) => {
    const n = all.filter((g) => gameLineMatches(g, k)).length;
    return `<button type="button" data-game-filter="${k}" aria-pressed="${state.gameFilter === k}">${esc(label)}<span class="n">${n}</span></button>`;
  }).join('');
  const body = list.map((g) => {
    const st = LINE_STATUS[g.status];
    const notes = g.lr?.notes || [];
    return `<tr class="tone-${st.tone}">
      <td class="c-row" data-label="序號">${g.n}</td>
      <td class="c-status" data-label="結果"><span class="badge ${st.tone}">${esc(st.label)}</span>${renderNotes(notes)}</td>
      <td data-label="遊戲字句">${renderGameText(g)}</td>
      <td data-label="Excel 正確答案">${renderAnswers(g)}</td>
    </tr>`;
  }).join('');
  const missing = run.result.counts.missing;
  return `
    <div class="filters" role="group" aria-label="篩選">${filters}</div>
    <div class="rows game">
      ${list.length ? `<table>
        <thead><tr><th class="c-row">#</th><th class="c-status">結果</th><th>遊戲字句</th><th>Excel 正確答案</th></tr></thead>
        <tbody>${body}</tbody></table>` : '<p class="empty">沒有符合篩選的字句</p>'}
    </div>
    ${missing ? `<p class="callout">Excel 還有 <strong>${missing}</strong> 句在遊戲裡找不到。<button type="button" class="link" data-view="excel" data-filter="missing">查看這些句子</button></p>` : ''}`;
}

// --- Excel view: every Excel row, and where (or whether) the game has it ---------------------------

const FILTERS = [
  ['all', '全部'],
  ['problems', '需處理'],
  ...Object.entries(STATUS).map(([k, v]) => [k, k === 'missing' ? '遊戲找不到' : v.label]),
];

function matchesFilter(r, f) {
  if (f === 'all') return true;
  if (f === 'problems') return ['diff', 'outdated', 'check', 'minor'].includes(r.status);
  return r.status === f;
}

function renderExcelView(run) {
  const { result } = run;
  const list = result.results.filter((r) => matchesFilter(r, state.filter));
  const filters = FILTERS.map(([k, label]) => {
    const n = result.results.filter((r) => matchesFilter(r, k)).length;
    return `<button type="button" data-filter="${k}" aria-pressed="${state.filter === k}">${esc(label)}<span class="n">${n}</span></button>`;
  }).join('');
  const body = list.map((r) => {
    const st = STATUS[r.status];
    return `<tr class="tone-${st.tone}">
      <td class="c-row" data-label="Excel 儲存格"${r.origin ? ` title="${esc(rowTitle(r))}"` : ''}>${esc(r.cell ?? r.rowNumber)}${rowTag(r) ? `<span class="row-src">${esc(rowTag(r))}</span>` : ''}</td>
      <td class="c-status" data-label="狀態"><span class="badge ${st.tone}">${esc(r.status === 'missing' ? '遊戲找不到' : st.label)}</span>${renderNotes(r.notes)}</td>
      <td class="en" data-label="英文原文">${esc(r.english)}</td>
      <td class="text" data-label="Excel 預期">
        <div class="answer-head">
          <span class="row-chip" title="${esc(rowTitle(r))}">${esc(rowLabel(r))}</span>
          ${r.source === 'revised' ? `<span class="src-tag">${esc(r.header)}</span>` : ''}
        </div>
        ${renderExpected(r)}</td>
      <td class="text" data-label="遊戲實際">${renderPage(r, run)}</td>
      <td class="c-sim" data-label="相似度">${r.page ? `${Math.round(r.similarity * 100)}%` : '—'}</td>
    </tr>`;
  }).join('');
  return `
    <div class="filters" role="group" aria-label="篩選">${filters}</div>
    <div class="rows">
      ${list.length ? `<table>
        <thead><tr><th class="c-row" title="Excel 預期答案所在的儲存格">儲存格</th><th class="c-status">狀態</th><th>英文原文</th><th>Excel 預期</th><th>遊戲實際</th><th class="c-sim">相似度</th></tr></thead>
        <tbody>${body}</tbody></table>` : `<p class="empty">${result.results.length ? '沒有符合篩選的項目' : 'Excel 這個分頁沒有此語言的內容'}</p>`}
    </div>`;
}

function renderDetail() {
  const run = state.runs[state.selected];
  if (!run || !run.result) {
    $('detail').innerHTML = run?.error ? `<div class="rows"><p class="empty">${esc(run.error)}</p></div>` : '';
    return;
  }
  const hasRows = run.result.results.length > 0;
  // Checking only the Excel's lines shows just those lines. In game order, a game sentence the short
  // Excel lacks would be paired with a similar listed one and look like an error.
  const view = run.listed ? 'excel' : hasRows ? state.view : 'game';
  $('detail').innerHTML = `
    <div class="detail-head">
      <h3>${esc(languageName(run.code))}（${esc(run.code)}）${state.sheetName ? `· ${esc(state.sheetName)}` : ''}</h3>
      ${run.href ? `<a href="${esc(run.href)}" target="_blank" rel="noopener">${esc(run.href)}</a>` : `<span class="meta">${esc(run.label)}</span>`}
    </div>
    ${run.listed ? '' : `<div class="view-tabs" role="tablist">
      <button type="button" role="tab" data-view="game" aria-selected="${view === 'game'}">遊戲字句（逐句比對）<span class="n">${listedLines(run).length}</span></button>
      <button type="button" role="tab" data-view="excel" aria-selected="${view === 'excel'}" ${hasRows ? '' : 'disabled'}>依 Excel 列<span class="n">${run.result.results.length}</span></button>
    </div>`}
    ${view === 'game' ? renderGameView(run) : renderExcelView(run)}`;
}

// ---------------------------------------------------------------------------
// Export

function pageText(r) {
  if (!r.page || r.page.weak) return '';
  return r.page.ops.filter(([t]) => t !== '-').map(([, s]) => s).join('');
}

/** One row per string, one column per language, matched by where the string lives (page line, key, image). */
function stringMatrix(runs) {
  const keys = [];
  const table = new Map();
  for (const r of runs) {
    const seen = new Map();
    for (const l of listedLines(r)) {
      const base = `${SOURCE_KINDS[l.kind] || ''}｜${l.source || ''}`;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      const key = `${base}#${n}`;
      if (!table.has(key)) { table.set(key, { kind: SOURCE_KINDS[l.kind] || '', source: l.source || '', n, byLang: {} }); keys.push(key); }
      table.get(key).byLang[r.code] = l.text;
    }
  }
  const header = ['類型', '來源', '序號', ...runs.map((r) => `${languageName(r.code)} ${r.code}`)];
  return [header, ...keys.map((k) => { const t = table.get(k); return [t.kind, t.source, t.n, ...runs.map((r) => t.byLang[r.code] || '')]; })];
}

/** A run of only the Excel's lines, per language: each Excel line and the game text that answers it. */
function excelRowsSheet(r) {
  const rows = [['Excel 檔案', '分頁', 'Excel 儲存格', '英文原文', 'Excel 正確答案', '結果', '遊戲字句', '遊戲來源', '相似度', '備註']];
  for (const x of r.result.results) {
    const line = x.page && !x.page.weak ? r.lines[x.page.line] : null;
    const where = line ? [SOURCE_KINDS[line.kind], line.source].filter(Boolean).join(' · ') : '';
    rows.push([x.origin?.file || '', x.origin?.sheetName || '', x.cell ?? x.rowNumber, x.english, x.expected,
      x.status === 'missing' ? '遊戲找不到' : STATUS[x.status].label, line ? line.text : '', where,
      line ? `${Math.round(x.similarity * 100)}%` : '', x.notes.join('\n')]);
  }
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = [{ wch: 24 }, { wch: 18 }, { wch: 8 }, { wch: 40 }, { wch: 50 }, { wch: 12 }, { wch: 50 }, { wch: 28 }, { wch: 7 }, { wch: 40 }];
  return sheet;
}

function exportReport() {
  const wb = XLSX.utils.book_new();
  const done = state.runs.filter((r) => r.result);
  const { listed } = state;
  const summary = [listed
    ? ['語言', '代碼', 'Excel 字句', '相符', '錯誤', '需看圖確認', '空白/標點差異', '遊戲找不到', '來源']
    : ['語言', '代碼', '遊戲字句', '其中圖片 OCR', '相符', '錯誤', '需看圖確認', '空白/標點差異', 'Excel 未列出', 'Excel 有但遊戲找不到', '來源']];
  for (const r of state.runs) {
    if (!r.result) { summary.push([languageName(r.code), r.code, ...Array(summary[0].length - 3).fill(''), `讀取失敗：${r.error}`]); continue; }
    const c = runCounts(r);
    summary.push(listed
      ? [languageName(r.code), r.code, c.lines, c.match, c.bad, c.check, c.minor, c.notFound, r.href || r.label]
      : [languageName(r.code), r.code, c.lines, r.lines.filter((l) => l.ocr).length, c.match, c.bad, c.check, c.minor, c.unlisted, c.notFound, r.href || r.label]);
  }
  const ws = XLSX.utils.aoa_to_sheet(summary);
  ws['!cols'] = listed
    ? [{ wch: 10 }, { wch: 8 }, { wch: 10 }, { wch: 7 }, { wch: 7 }, { wch: 11 }, { wch: 13 }, { wch: 11 }, { wch: 80 }]
    : [{ wch: 10 }, { wch: 8 }, { wch: 9 }, { wch: 12 }, { wch: 7 }, { wch: 7 }, { wch: 11 }, { wch: 13 }, { wch: 12 }, { wch: 18 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, ws, '總覽');

  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const name = [state.sheetName || state.runGame || '遊戲字句', state.runEnv.replace(/\s+/g, '')]
    .filter(Boolean).join('_').replace(/[\\/:*?"<>|]/g, '_');
  if (listed) {
    for (const r of done) XLSX.utils.book_append_sheet(wb, excelRowsSheet(r), `${languageName(r.code)} ${r.code}`.slice(0, 31));
    XLSX.writeFile(wb, `比對結果_Excel字句_${name}_${stamp}.xlsx`);
    return;
  }

  const matrix = XLSX.utils.aoa_to_sheet(stringMatrix(done));
  matrix['!cols'] = [{ wch: 9 }, { wch: 34 }, { wch: 5 }, ...done.map(() => ({ wch: 40 }))];
  XLSX.utils.book_append_sheet(wb, matrix, '全部字句對照');

  // Per language: every game string in order with its Excel answer, then the Excel lines the game lacks.
  for (const r of done) {
    const rows = [['序號', '類型', '遊戲來源', '遊戲字句', '結果', 'Excel 正確答案', 'Excel 檔案', '分頁', 'Excel 儲存格', '英文原文', '備註']];
    for (const g of gameLines(r)) {
      const notes = [...(g.lr?.notes || []), ...g.rows.flatMap((x) => x.notes.filter((n) => n.startsWith('Excel 內疑似') || n.startsWith('另一份')))];
      if (g.rows.some((x) => state.primaryName && x.origin && x.origin.file !== state.primaryName)) notes.unshift('主要 Excel 沒有這句，答案來自其他檔案');
      if (g.line.ocr) notes.unshift(`圖片 OCR（信心 ${g.line.confidence}%${g.line.edited ? '，已手動修正' : ''}）`);
      const join = (f) => g.rows.map(f).join('\n');
      rows.push([g.n, SOURCE_KINDS[g.line.kind] || '', g.line.source || '', g.line.text, LINE_STATUS[g.status].label,
        join((x) => x.expected), join((x) => x.origin?.file || ''), join((x) => x.origin?.sheetName || ''), join((x) => x.cell ?? x.rowNumber), join((x) => x.english), notes.join('\n')]);
    }
    const missing = r.result.results.filter((x) => x.status === 'missing');
    if (missing.length) {
      rows.push([], ['Excel 有、但遊戲裡找不到']);
      for (const x of missing) {
        rows.push(['', '', '', '', '遊戲找不到', x.expected, x.origin?.file || '', x.origin?.sheetName || '', x.cell ?? x.rowNumber, x.english, x.notes.join('\n')]);
      }
    }
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet['!cols'] = [{ wch: 6 }, { wch: 9 }, { wch: 28 }, { wch: 50 }, { wch: 12 }, { wch: 50 }, { wch: 24 }, { wch: 18 }, { wch: 8 }, { wch: 40 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, sheet, `${languageName(r.code)} ${r.code}`.slice(0, 31));
  }
  XLSX.writeFile(wb, `${state.sheet?.rows.length ? '比對結果' : '遊戲字句'}_${name}_${stamp}.xlsx`);
}

// ---------------------------------------------------------------------------
// Wiring

function wireDrop(zone, onFiles) {
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragging'); }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, () => zone.classList.remove('dragging')));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer.files.length) onFiles([...e.dataTransfer.files]);
  });
}

function init() {
  const savedUrl = store.get('listUrl', '');
  // Before the environment menu only the URL was saved: reopen the environment it belongs to.
  const savedEnv = store.get('listEnv', null) ?? (LIST_ENVS.find((e) => e.url === savedUrl)?.id || (savedUrl ? ENV_CUSTOM : LIST_ENVS[0].id));
  $('listEnv').innerHTML = [
    ...LIST_ENVS.map((e) => `<option value="${e.id}">${esc(e.name)} — ${esc(new URL(e.url).hostname)}</option>`),
    `<option value="${ENV_CUSTOM}">自訂網址…</option>`,
  ].join('');
  $('listEnv').value = [...$('listEnv').options].some((o) => o.value === savedEnv) ? savedEnv : LIST_ENVS[0].id;
  $('listUrl').value = LIST_ENVS.some((e) => e.url === savedUrl) ? '' : savedUrl;
  showListUrlField();
  // Environment for a DEMO link copied without its domain: last choice, else the game list's.
  $('demoEnv').innerHTML = LIST_ENVS.map((e) => `<option value="${e.id}">${esc(e.name)} — ${esc(new URL(e.url).hostname)}</option>`).join('');
  const demoEnv = store.get('demoEnv', $('listEnv').value);
  $('demoEnv').value = LIST_ENVS.some((e) => e.id === demoEnv) ? demoEnv : LIST_ENVS[0].id;
  $('optPlaceholders').checked = store.get('placeholders', true);
  $('optCase').checked = store.get('ignoreCase', false);
  refreshLanguageSelects();

  for (const id of ['refFile', 'refMore']) {
    $(id).addEventListener('change', (e) => { if (e.target.files.length) addWorkbooks([...e.target.files]); e.target.value = ''; });
  }
  wireDrop($('refCard'), addWorkbooks);
  $('refFiles').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-remove-wb]');
    if (b) removeWorkbook(Number(b.dataset.removeWb));
  });
  $('refFiles').addEventListener('change', (e) => {
    if (e.target.name !== 'primaryWb') return;
    state.primaryId = Number(e.target.value);
    renderReference();
  });
  $('sheetSelect').addEventListener('change', (e) => selectGroup(e.target.value));
  $('sheetPicks').addEventListener('change', (e) => {
    const id = e.target.dataset.pick;
    if (!id) return;
    if (e.target.checked) state.picked.add(id);
    else state.picked.delete(id);
    renderReference();
  });

  document.querySelectorAll('.tabs [role="tab"]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $('loadList').addEventListener('click', loadList);
  $('listEnv').addEventListener('change', () => {
    showListUrlField();
    if ($('listEnv').value === ENV_CUSTOM) $('listUrl').focus();
    loadList();
  });
  $('listUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadList(); });
  const search = $('gameSearch');
  // Focusing empties the box for typing; the current game stays visible as the placeholder.
  search.addEventListener('focus', () => {
    const current = state.gameList?.games.find((g) => g.code === state.gameCode);
    search.placeholder = current ? gameText(current) : GAME_PLACEHOLDER;
    search.value = '';
    openPicker('');
  });
  search.addEventListener('input', () => openPicker(search.value));
  search.addEventListener('blur', closePicker);
  search.addEventListener('keydown', (e) => {
    const open = !$('gameOptions').hidden;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (open) moveActive(e.key === 'ArrowDown' ? 1 : -1);
      else openPicker('');
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const game = picker.matches[picker.active];
      if (open && game) pickGame(game.code);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      search.blur();
    }
  });
  // mousedown, not click: the input keeps focus, so the list is still there when the choice lands.
  $('gameOptions').addEventListener('mousedown', (e) => {
    e.preventDefault();
    const li = e.target.closest('[data-code]');
    if (li) pickGame(li.dataset.code);
  });
  for (const tab of Object.keys(GAME_TABS)) {
    $(GAME_TABS[tab].kind).addEventListener('change', () => fillGameLanguages(tab));
    $(GAME_TABS[tab].lang).addEventListener('change', () => { saveLanguagePicks(tab); updateRunButton(); });
  }
  // 全選 / 全不選 above each language list.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-langs]');
    if (!b) return;
    const tab = Object.keys(GAME_TABS).find((t) => GAME_TABS[t].lang === b.dataset.for);
    for (const input of $(b.dataset.for).querySelectorAll('input:not(:disabled)')) input.checked = b.dataset.langs === 'all';
    saveLanguagePicks(tab);
    updateRunButton();
  });
  // A pasted link loads at once; typing one loads when it is complete enough to read.
  let demoTimer;
  $('demoUrl').addEventListener('input', () => {
    clearTimeout(demoTimer);
    demoTimer = setTimeout(() => loadDemo(), 400);
  });
  $('demoUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(demoTimer); loadDemo(true); } });
  $('demoLoad').addEventListener('click', () => { clearTimeout(demoTimer); loadDemo(true); });
  $('demoEnv').addEventListener('change', () => { store.set('demoEnv', $('demoEnv').value); loadDemo(true); });
  $('urlInput').addEventListener('input', () => { renderUrlList(); updateRunButton(); });
  $('urlList').addEventListener('change', (e) => {
    const url = pastedUrls()[Number(e.target.dataset.url)];
    if (!url || !e.target.value) return;
    urlLangs.set(url, e.target.value);
    renderUrlList();
    updateRunButton();
  });

  $('optPlaceholders').addEventListener('change', (e) => { store.set('placeholders', e.target.checked); recompute(); });
  $('optCase').addEventListener('change', (e) => { store.set('ignoreCase', e.target.checked); recompute(); });
  $('runBtn').addEventListener('click', run);
  $('exportBtn').addEventListener('click', exportReport);

  $('summary').addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    const tr = e.target.closest('tr[data-run]');
    if (tr) selectRun(Number(tr.dataset.run));
  });
  $('detail').addEventListener('click', (e) => {
    if (e.target.matches('img.ocr-img')) { e.target.classList.toggle('zoomed'); return; }
    const b = e.target.closest('button[data-filter], button[data-game-filter], button[data-view]');
    if (!b) return;
    if (b.dataset.filter) state.filter = b.dataset.filter;
    if (b.dataset.gameFilter) state.gameFilter = b.dataset.gameFilter;
    if (b.dataset.view) state.view = b.dataset.view;
    renderDetail();
  });
  // Correcting an OCR misread re-checks that language against the Excel right away.
  $('detail').addEventListener('change', (e) => {
    const input = e.target.closest('input.ocr-edit');
    const run = state.runs[state.selected];
    if (!input || !run?.lines) return;
    const line = run.lines[Number(input.dataset.line)];
    const text = input.value.trim();
    if (!line || !text || text === line.text) return;
    line.text = text;
    line.alts = []; // the correction replaces every machine reading
    line.edited = true;
    recompute(run);
  });

  // An open page holds this connection; start.bat's server ends (closing its window) once every page is closed.
  try { new EventSource('/api/live'); } catch { /* opened as a file, or a browser without EventSource */ }
  loadList();
}

init();
