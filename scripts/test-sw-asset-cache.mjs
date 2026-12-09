// Regression test: the service worker must never serve the HTML app shell from
// its asset cache.
//
// Bug it guards (the reason several UI fixes looked like "no changes"): the SW's
// cache-first asset branch handled every same-origin GET that was not a
// navigation, so a plain fetch('/') cached index.html — the document that names
// the hashed bundle. The cache is named after a hash of sw-src.js and the icon
// names, so rebuilding only the JS kept the same cache version and the stale
// shell kept booting the old /assets/index-<hash>.js. The app ran the previous
// build until the cache was cleared by hand.
//
// The rule: "/" is always fetched from the network and never stored; hashed
// assets under /assets/ stay cache-first, because their URL changes with their
// content.
//
// Run: node scripts/test-sw-asset-cache.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'frontend', 'build', 'sw-src.js'), 'utf8');

let pass = 0;
let fail = 0;
function check(name, condition, actual) {
  if (condition) { pass++; console.log('  ok  - ' + name); }
  else { fail++; console.log('  FAIL- ' + name + ' :: ' + JSON.stringify(actual)); }
}

const start = src.indexOf('async function cacheFirstAsset(request) {');
const end = src.indexOf('\n}\n', start) + 3;
check('cacheFirstAsset is present in sw-src.js', start >= 0 && end > start, { start, end });
if (start < 0) {
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(1);
}

// Rebuild the real function in a small fake scope: a caches stub with a single
// cache, and a fetch stub that records what it was asked for. The body is taken
// from sw-src.js so this test cannot drift from the shipped logic.
const makeCacheFirstAsset = new Function('CACHE_NAME', `
  const store = [];
  globalThis.__store = store;
  globalThis.__fetched = [];
  const caches = {
    open: async () => ({
      match: async (req) => store.find((h) => h.url === req.url),
      put: async (req) => { store.push({ url: req.url }); }
    })
  };
  const fetch = async (req) => {
    globalThis.__fetched.push(req.url);
    return { ok: true, url: req.url, clone() { return this; } };
  };
  ${src.slice(start, end)}
  return cacheFirstAsset;
`);

const cacheFirstAsset = makeCacheFirstAsset('mouaif-vtest');

async function call(url, cached) {
  // Reset in place: the function closes over its own store/fetched arrays.
  globalThis.__store.length = 0;
  globalThis.__fetched.length = 0;
  if (cached) globalThis.__store.push({ url });
  await cacheFirstAsset({ url });
  return { stored: globalThis.__store.map((h) => h.url), fetched: globalThis.__fetched.slice() };
}

const shellCold = await call('http://x/', false);
check('a cold fetch of "/" is never stored in the cache',
  !shellCold.stored.includes('http://x/'), shellCold);

const shellWarm = await call('http://x/', true);
check('a cached "/" is bypassed and refetched from the network',
  shellWarm.fetched.includes('http://x/'), shellWarm);

const assetCold = await call('http://x/assets/index-abc.js', false);
check('a hashed asset is stored on its first fetch',
  assetCold.stored.includes('http://x/assets/index-abc.js'), assetCold);

const assetWarm = await call('http://x/assets/index-abc.js', true);
check('a hashed asset is served from the cache with no network call',
  assetWarm.fetched.length === 0, assetWarm);

const icon = await call('http://x/icons/icon-192.png', false);
check('a stable shell icon is still cached (it is not the shell document)',
  icon.stored.includes('http://x/icons/icon-192.png'), icon);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
