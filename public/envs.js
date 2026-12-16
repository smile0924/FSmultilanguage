// Game lists of each environment (the test-account links). map.js sits next to each list.jsp.
// Their game files come from sibling hosts (qa-static.object1.net, contents.fastspinplay.com…),
// so server.js allows each of these domains.
// server.js passes the shared settings of the FS tools (FS common\config\environments.json) as
// window.FS_SHARED_ENVS; without them (a portable copy, or no FS common folder) the built-in list is used.
export const BUILTIN_LIST_ENVS = [
  { id: 'rng', name: 'RNG', url: 'https://qa-go.object1.net/touch/fsnew/list.jsp' },
  { id: 'dev', name: 'DEV', url: 'https://dev-go.object1.net/touch/fsnew/list.jsp' },
  { id: 'stg', name: 'STG', url: 'https://lobby-egame-staging.fsuat.com/touch/fsnew/list.jsp' },
  { id: 'fun', name: 'FUN', url: 'https://go.fastspindemo.com/touch/fsnew/list.jsp' },
  { id: 'live', name: 'FS LIVE', url: 'https://go.fastspinplay.com/touch/fsnew/list.jsp' },
];

// Shared settings' environment names → this page's ids, so choices saved in the browser still match.
const SHARED_IDS = { RNG: 'rng', DEV: 'dev', STG: 'stg', FUN: 'fun', FSL: 'live' };

/** The 環境 menu: the shared settings' environments ({name, label, url}) if any, else the built-in list. */
export function listEnvs(shared) {
  if (!Array.isArray(shared) || !shared.length) return BUILTIN_LIST_ENVS;
  return shared.map((e) => {
    const id = SHARED_IDS[e.name] || String(e.name).toLowerCase();
    const known = BUILTIN_LIST_ENVS.find((b) => b.id === id);
    return { id, name: known ? known.name : String(e.label || e.name), url: String(e.url) };
  });
}
