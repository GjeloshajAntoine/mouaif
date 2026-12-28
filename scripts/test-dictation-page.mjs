// Render the real dictation page against a fake API.
//
// A Vite build cannot catch a render expression that reads a name that no
// longer exists, and the page's first paint has to be right *before* anything
// is recorded (the model picker, the transcription read-out, the disabled
// action chips). So the module is evaluated in a VM with its imports stripped
// and re-supplied as context globals, then rendered twice: once cold (the
// catalog is still loading) and once after it resolves.
//
// Two deliberate choices:
//   * `frontend/src/dictation.js` is loaded as a *real* module (through a
//     data: URL), not stubbed. Its preselect rule — remembered model, else the
//     single candidate — is exactly the kind of logic that looks fine in a
//     hand-written stub and is wrong in the browser.
//   * One `fetchJson` serves the whole file. The page and the helper both call
//     it, so a single dispatcher keeps the two from disagreeing about what the
//     server returns, which is what a per-module stub would hide.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('../frontend/src/', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, root), 'utf8');
// Imports are stripped (and re-supplied) only for the component script that
// runs in the VM. The helper module keeps its imports and is loaded for real,
// so this regex is never applied to it.
const stripImports = (text) => text
  .replace(/^import[\s\S]*?from\s*'[^']*';$/gm, '')
  .replace(/^import\s*'[^']*';$/gm, '');
const asScript = (file) => stripImports(read(file)).replace(/^export /gm, '');

// ---- The fake server ----------------------------------------------------

const KINDS = [
  { id: 'openai-compatible', label: 'OpenAI-compatible (multipart /audio/transcriptions)' },
  { id: 'gemini', label: 'Gemini (inline audio)' }
];

// Two responses, because the page reads the catalog twice: the project models
// first (`live=0`, a fast settings read), then the merged list with the
// providers' live catalogs appended.
const PROJECT_MODELS = [
  { id: 'whisper-1', provider: 'openai-compatible', label: 'Whisper 1', kind: 'openai-compatible', source: 'project', connected: true },
  { id: 'gemini-2.5-flash', provider: 'gemini', label: 'Gemini 2.5 Flash', kind: 'gemini', source: 'project', connected: true }
];
const CATALOG = {
  models: PROJECT_MODELS,
  kinds: KINDS,
  total: 3,
  providers: ['openai-compatible', 'gemini'],
  liveFailures: []
};

// The response the *fast* pass gets, and the one the *live* pass gets.
// `current.project` defaults to CATALOG so a case that does not care about the
// split sees the same list twice.
function catalogFor(live) {
  if (!live) {
    return {
      // The fast pass serves the project's own records; a case that needs the
      // two passes to differ overrides `projectModels`.
      models: current.projectModels || PROJECT_MODELS,
      kinds: KINDS,
      total: current.projectTotal === undefined ? CATALOG.total : current.projectTotal,
      // The provider list comes from the app store, so both passes agree on
      // it — the fast pass is what tells the page whether the live pass is
      // worth making.
      providers: (current.liveCatalog || CATALOG).providers || [],
      liveFailures: []
    };
  }
  return current.liveCatalog || CATALOG;
}

// `current` is the case the dispatcher answers for. Reassigned per case before
// any render, so one `fetchJson` can serve the page's settings read and the
// helper's catalog read without either closing over stale data.
let current = { app: {}, catalog: CATALOG };
const calls = [];

async function fetchJson(url, init) {
  calls.push({ url, init });
  assert.equal(init && init.method, undefined, 'a page load must not write settings');
  const endpoint = new URL(url, 'http://fixture').pathname;
  if (endpoint === '/api/settings') {
    assert.equal(current.appFail, undefined, 'no failure flag for the settings read');
    return { status: 200, body: { app: current.app || {}, defaults: {}, home: '/tmp/mouaif' } };
  }
  if (endpoint === '/api/projects/registered') {
    return { status: 200, body: { projects: current.projects || [] } };
  }
  if (endpoint === '/api/ai/transcribe/models') {
  const live = new URL(url, 'http://fixture').searchParams.get('live') !== '0';
  // The two passes are deliberately far apart in cost: the project read is a
  // settings lookup, while the live read is one upstream round trip per
  // connected provider. A fixture that resolves both at the same instant never
  // exercises the render that happens *between* them, which is where a
  // fast-pass fallback used to claim the selection.
  if (live) await new Promise((resolve) => setTimeout(resolve, 15));
  return { status: 200, body: catalogFor(live) };
  }
  throw new AssertionError('unexpected dependency: ' + endpoint);
}


// The helper module the page imports. It is loaded as a real ES module (so
// `resolveDefaultModel` and friends are the shipped implementations) with its
// two dependencies supplied first: the app's `fetchJson` as a global, and
// `frontend/src/usage.js` (import-free, so it inlines) for `formatCost`.
globalThis.__mouaifDictationFetch = fetchJson;
const usageSource = read('usage.js').replace(/^export /gm, '');
const dictation = await import('data:text/javascript;base64,' + Buffer.from(
  'const fetchJson = globalThis.__mouaifDictationFetch;\n'
  + usageSource + '\n'
  + read('dictation.js').replace(/^import .*;$/gm, '')
).toString('base64'));
const composerTools = await import('data:text/javascript;base64,' + Buffer.from(
  read('components/chat/composerTools.js')
).toString('base64'));

// ---- The render harness -------------------------------------------------

function createView(options) {
const opt = options || {};
const states = [];
const refs = [];
const saved = [];
let cursor = 0;
  let first = true;
  let effects = [];
  let nodes = [];
  const context = vm.createContext({
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Blob,
    console,
    activeProject: { value: { dir: opt.projectDir || '', name: '' } },
    // A component is a vnode tag, never called by this `h`, so the picker's
    // props are read back off the recorded node by pickerNodes().
    Icon: 'icon',
    ModelPickerField: 'model-picker',
    fetchJson,
    // Recorded rather than applied: the assertion that matters is *what* the
    // page writes to the app store when a model is picked.
    saveApp: async (patch) => { saved.push(patch); },
    appProviders: () => current.app.providers || [],
    connectionType: (connection) => (connection && (connection.type || connection.id)) || '',
    // The provider labels the page attributes a failed catalog with. Two rows
    // are enough for a fixture whose providers are openai-compatible and gemini;
    // the real table lives in frontend/src/api.js.
    providerDef: (id) => ({
    'openai-compatible': { label: 'OpenAI compatible' },
    gemini: { label: 'Google Gemini' }
    }[id] || null),
    // The chat picker's bookmark helpers. The page only passes their results
    // through to <ModelPickerField>, which this harness replaces with a tag, so
    // an empty stand-in is enough: the pin/recent behaviour itself is pinned by
    // the chat picker's own tests.
    loadPinned: () => new Set(),
    loadRecent: () => [],
    loadRecentFromServer: async () => false,
    togglePin: () => false,
    // The picker module also exports the one-time fold of per-project pins
    // onto the shared lists. Nothing in this page calls it, but the harness
    // module has to satisfy the import or the whole page fails to parse.
    migrateProjectScopedBookmarks: () => {},
    useState: (initial) => {
      const i = cursor++;
      if (first) states[i] = typeof initial === 'function' ? initial() : initial;
      return [states[i], (value) => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
    },
    useEffect: (effect) => { effects.push(effect); },
// Persist across renders like Preact's refs: `userPickRef` is the flag the
// catalog passes consult, so a fresh object per render would hide the very
// bug the "fast pass rewrites a remembered model" case exists to pin.
useRef: (initial) => {
const i = cursor++;
if (!refs[i]) refs[i] = { current: initial === undefined ? null : initial };
return refs[i];
},
    useCallback: (fn) => fn,
    h: (tag, attrs, ...children) => {
      const node = { tag, attrs: attrs || {}, children: children.flat() };
      nodes.push(node);
      return node;
    }
  });
  // The page's own helper imports, as the real implementations.
  for (const [name, value] of Object.entries(dictation)) context[name] = value;
  for (const [name, value] of Object.entries(composerTools)) context[name] = value;
  vm.runInContext(asScript('components/DictationPage.jsx'), context);

  function render() {
    cursor = 0;
    nodes = [];
    effects = [];
    context.DictationView({});
    first = false;
    return nodes;
  }
  // One paint cycle: run the effects the render registered, then let the
// catalog promise settle before the next render reads the state.
//
// The re-render between the two catalog passes is part of the contract: the
// fast pass sets state, Preact re-renders, and only then does the live pass
// resolve. Body-level statements that re-sync a ref from state on every
// render therefore *do* run in between — which is exactly how a fast-pass
// fallback used to claim the selection before the complete list arrived.
async function settle() {
effects.forEach((effect) => effect());
render();
await new Promise((resolve) => setTimeout(resolve, 10));
render();
await new Promise((resolve) => setTimeout(resolve, 15));
render();
}
  // settle() without re-running the effects: for waiting on a call the *user*
  // triggered (a pick, a save) rather than on a paint pass.
  async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { render, settle, flush, saved, states };
}

const find = (nodes, predicate) => nodes.find(predicate) || null;
const all = (nodes, predicate) => nodes.filter(predicate);
const buttons = (nodes) => all(nodes, (n) => n.tag === 'button');
const buttonClass = (node) => String(node.attrs.class || '');
// The model picker is a component, so it is found by the props it was given.
const pickerNodes = (nodes) => all(nodes, (n) => n.tag === 'model-picker');
const picker = (nodes) => {
  const list = pickerNodes(nodes);
  assert.equal(list.length, 1, 'exactly one model picker');
  return list[0].attrs;
};
// Selections come out of the VM realm, so they never compare deepStrictEqual
// with an object literal from this realm (different Object prototypes). This
// flattens one to a plain pair for comparison.
const selectionOf = (node) => {
  const v = node.attrs.value;
  return v ? { providerId: v.providerId, modelId: v.modelId } : null;
};
// The dialect read-out: one line under the picker, only once a model is
// selected, with the full family label kept as the tooltip.
const kindReadouts = (nodes) => all(nodes, (n) => buttonClass(n).includes('dictation__kind-readout'));
const chipLabels = (nodes) => buttons(nodes)
  .filter((n) => buttonClass(n).startsWith('btn'))
  .map((n) => n.children.join(''));
const statusText = (nodes) => (find(nodes, (n) => buttonClass(n).includes('dictation__status')) || { children: [''] }).children.join('');
// The catalog read-out under the picker: its sentence, and the spinner that
// sits in front of it while a pass is still in flight (read as elements, since
// the spinner is a real node rather than a CSS background).
const catalogLine = (nodes) => find(nodes, (n) => buttonClass(n).includes('dictation__catalog-line'));
const catalogText = (node) => node.children.filter((c) => typeof c === 'string').join('');
const catalogSpinner = (node) => node.children.find((c) => c && typeof c === 'object' && buttonClass(c) === 'dictation__spinner');

function useCase(caseOptions) {
  current = {
    app: caseOptions.app || {},
    // `catalog` overrides the *live* response; `projectTotal` overrides the
    // raw project model count the fast pass reports.
    liveCatalog: caseOptions.catalog || CATALOG,
    projectModels: caseOptions.projectModels,
    projectTotal: caseOptions.projectTotal,
    projects: caseOptions.projects || []
  };
  calls.length = 0;
  return createView(caseOptions);
}

// ---- Where the page lives: Settings, not the tab bar -------------------
// Dictation used to be a bottom tab of its own. It is a Settings sub-page now
// (Settings → App defaults → Dictation), so the regressions worth pinning are
// the places that made it a tab: the tab array, the route map, the Settings
// row, and the composer's "go pick one" link. These are source invariants, not
// render ones, so they run before (and independently of) the rendering cases
// below. The hash plumbing itself is test-routes.js's job.
{
  const app = read('components/App.jsx');
  const tabs = /const tabs = \[([\s\S]*?)\];/.exec(app);
  assert.ok(tabs, 'the tab array is still declared in App.jsx');
  assert.ok(!/to: 'dictation'/.test(tabs[1]), 'dictation is no longer a bottom tab');
  assert.match(app, /settingsDictation: routeEntry\(DictationView, \{ fullPage: true, lazy: true \}\)/, 'the route renders the lazy dictation page');
  assert.match(app, /if \(!\(entry && entry.lazy\)\) return node;\s*return h\(Suspense,/, 'lazy routes are wrapped in <Suspense>');
  assert.ok(/settings\/dictation/.test(read('components/SettingsHome.jsx')), 'Settings → App defaults links to the page');
  // The composer's mic points at the page through its hint (the mic has no
  // separate link), which is what a first-run tap reads.
  assert.ok(/Open Settings → App defaults → Dictation/.test(read('components/chat/MicButton.jsx')),
    'the composer mic names the page it needs');
}

// ---- First paint, before the catalog resolves ---------------------------

{
  const view = useCase({ projectDir: '/fixture/project' });
  const nodes = view.render();
  assert.equal(find(nodes, (n) => n.tag === 'h2').children.join(''), 'Dictation', 'the page is titled');
  assert.equal(find(nodes, (n) => n.tag === 'p' && String(n.children[0]).startsWith('Choose a speech-to-text')).attrs.class,
    'hint hint--compact', 'the intro uses the standard settings note');
  assert.equal(find(nodes, (n) => buttonClass(n) === 'view-back').attrs.href, '#/settings', 'the back link returns to Settings');
  const record = find(nodes, (n) => n.tag === 'button' && buttonClass(n).startsWith('dictation__record'));
  assert.equal(record.attrs['aria-label'], 'Record', 'the primary control is labelled');
  assert.equal(record.attrs.type, 'button', 'the record control is a real button');
  assert.equal(record.children.length, 2, 'the button holds a dot and a label');
  assert.equal(find(nodes, (n) => buttonClass(n) === 'dictation__record-label').children[0], 'Record');
  assert.equal(find(nodes, (n) => buttonClass(n) === 'dictation__meter').attrs.role, 'meter', 'the level meter is exposed');
  // A take is required before the transcribe action exists: a permanently
  // disabled button would read as "broken", not as "not yet".
  assert.equal(find(nodes, (n) => buttonClass(n) === 'dictation__transcribe'), null);
  assert.deepEqual(chipLabels(nodes), ['Copy', 'Insert in chat', 'Open in chat', 'Clear']);
  for (const node of buttons(nodes).filter((n) => buttonClass(n).startsWith('btn'))) {
    assert.equal(node.attrs.disabled, true, 'nothing is offered before there is anything to act on');
  }
  assert.equal(picker(nodes).placeholder, 'Loading models…', 'the picker says it is loading');
  // …and the read-out under it says the same thing, in words *and* with a
  // spinner. This is the first paint of a fresh install — before either pass
  // has answered — and the note used to read "No models" here, which is the
  // one conclusion a request that is still in flight must not invite.
  const coldNote = catalogLine(nodes);
  assert.ok(coldNote, 'the catalog read-out renders while it loads');
  assert.ok(catalogSpinner(coldNote), 'the loading line leads with a spinner');
  assert.equal(coldNote.attrs['aria-busy'], 'true', 'and is announced as busy, not only animated');
  assert.equal(catalogText(coldNote), 'Loading models…', 'the sentence names the wait');
  // Nothing else spins on a cold page: the record button is idle, and its dot
  // is still the dot (the spinner replaces it only for the hand-off state).
  assert.equal(find(nodes, (n) => buttonClass(n) === 'dictation__record-dot') !== null, true,
    'an idle record button keeps its dot');
  assert.equal(record.attrs['aria-busy'], undefined, 'and is not reported as busy');
  // Nothing has run yet, so nothing claims a cost: the run line only exists
  // once there is a run to report.
  assert.equal(find(nodes, (n) => buttonClass(n).includes('dictation__last-run')), null);
}

// ---- After the catalog resolves ----------------------------------------

{
  const view = useCase({ projectDir: '/fixture/project' });
  view.render();
  await view.settle();
  const nodes = view.render();
  assert.equal(picker(nodes).placeholder, 'Pick a model', 'the loading placeholder is gone');
  // Every row is offered: there is no family filter to hide half the catalog
  // behind, and each row carries the shape its own connection speaks.
  assert.deepEqual(picker(nodes).models.map((m) => m.id), ['whisper-1', 'gemini-2.5-flash'],
    'the whole catalog is offered, in the order the server sent it');
  // Two candidates, but only one of them has a name that says it transcribes,
  // so there is no decision to make: the page answers its own question rather
  // than sending the user into the picker on every visit.
  assert.deepEqual(selectionOf(pickerNodes(nodes)[0]), { providerId: 'openai-compatible', modelId: 'whisper-1' },
    'the only row whose name says "transcribe" is adopted');
  // The sections the picker shows above the provider list, and the bookmarks
  // they share with the chat picker.
  assert.deepEqual(picker(nodes).recommended.map((r) => ({ id: r.id, provider: r.provider })),
    [{ id: 'whisper-1', provider: 'openai-compatible' }],
    'the recommended rows are the ones worth reaching first');
  assert.ok(picker(nodes).pinned instanceof Set, 'the chat picker pins are passed through');
  assert.deepEqual([...picker(nodes).recent], [], 'and so are the recent models');
  assert.equal(typeof picker(nodes).onTogglePin, 'function', 'a row can be pinned from here');
  // The read-out reports the transport of the model that was adopted.
  assert.deepEqual(kindReadouts(nodes).map((n) => n.children.join('')), ['OpenAI-shaped']);
  // With both passes in, the read-out stops loading: no spinner, no
  // `aria-busy`, and the sentence is now about what answered.
  const settledNote = catalogLine(nodes);
  assert.equal(catalogSpinner(settledNote), undefined, 'the spinner is gone once the catalog has answered');
  assert.equal(settledNote.attrs['aria-busy'], undefined, 'and the region is no longer busy');
  assert.ok(catalogText(settledNote).includes('project model'),
    'the note reports what answered: ' + catalogText(settledNote));
  // The read order matters: settings once, then the fast project pass, then
  // the live pass. The page must not block its first paint on the live list,
  // and it must not re-read settings for it.
  // (The latest-chat read that names the hand-off target is independent.)
  assert.deepEqual(calls.map((c) => new URL(c.url, 'http://fixture').pathname + new URL(c.url, 'http://fixture').search)
    .filter((u) => !u.startsWith('/api/chats')),
    ['/api/settings',
      '/api/ai/transcribe/models?projectDir=%2Ffixture%2Fproject&live=0',
      '/api/ai/transcribe/models?projectDir=%2Ffixture%2Fproject'],
    'settings once, then the fast catalog pass, then the live pass');
}

// ---- One candidate preselects itself -----------------------------------

{
  const view = useCase({
    projectDir: '/fixture/project',
    catalog: { models: [CATALOG.models[0]], kinds: KINDS, total: 1, providers: ['openai-compatible'], liveFailures: [] }
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  assert.deepEqual(selectionOf(pickerNodes(nodes)[0]), { providerId: 'openai-compatible', modelId: 'whisper-1' },
    'a single candidate needs no decision');
  // A selected model is the only case that renders the read-out, and it shows
  // the two-word form with the full label as the tooltip — the transport is a
  // fact about the connection, not a second control the user could mis-set.
  const readouts = kindReadouts(nodes);
  assert.equal(readouts.length, 1, 'the read-out exists once a model is selected');
  assert.equal(readouts[0].children.join(''), 'OpenAI-shaped', 'the two-word form fits a phone');
  assert.equal(readouts[0].attrs.title, CATALOG.kinds[0].label, 'the full label survives as the tooltip');
}

// ---- A remembered model is selected again ------------------------------
{
  const view = useCase({
    projectDir: '/fixture/project',
    app: { dictation: { modelId: 'gemini-2.5-flash', providerId: 'gemini', kind: 'gemini' } },
    projectModels: []
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  assert.deepEqual(selectionOf(pickerNodes(nodes)[0]), { providerId: 'gemini', modelId: 'gemini-2.5-flash' });
  assert.ok(picker(nodes).models.some((m) => m.id === 'gemini-2.5-flash'), 'the remembered model has a row');
  const readouts = kindReadouts(nodes);
  assert.equal(readouts[0].children.join(''), 'Gemini');
  assert.equal(readouts[0].attrs.title, 'Gemini (inline audio)');
}

// ---- A remembered model survives the fast catalog pass -----------------
//
// The fast pass (`live=0`) serves the project's own records only, so a model
// picked from a provider's live catalog is absent from it. When the fallback
// that pass resolved counted as "the user already chose", the `onlyIfEmpty`
// live pass refused to apply the remembered model that only it contains — so
// the page came up on the project's default on every visit and the choice
// looked like it had never saved.
{
const view = useCase({
projectDir: '/fixture/project',
app: { dictation: { modelId: 'gemini-2.5-pro', providerId: 'gemini' } },
// The fast pass knows only the project's own whisper row.
projectModels: [{ id: 'whisper-1', provider: 'openai-compatible', kind: 'openai-compatible', source: 'project', connected: true }],
// The live pass adds the remembered row, and only there does it exist.
catalog: {
models: [
{ id: 'whisper-1', provider: 'openai-compatible', kind: 'openai-compatible', source: 'project', connected: true },
{ id: 'gemini-2.5-pro', provider: 'gemini', label: 'Gemini 2.5 Pro', kind: 'gemini', source: 'live', connected: true }
],
kinds: KINDS, total: 1, providers: ['gemini', 'openai-compatible'], liveFailures: []
}
});
view.render();
await view.settle();
assert.deepEqual(selectionOf(pickerNodes(view.render())[0]), { providerId: 'gemini', modelId: 'gemini-2.5-pro' },
'the remembered live model is not replaced by the fast pass fallback');
// The fallback still applies once the complete list has been read and the
// remembered model is really gone.
const gone = useCase({
projectDir: '/fixture/project',
app: { dictation: { modelId: 'gemini-deleted', providerId: 'gemini' } },
projectModels: [{ id: 'whisper-1', provider: 'openai-compatible', kind: 'openai-compatible', source: 'project', connected: true }],
catalog: {
models: [{ id: 'whisper-1', provider: 'openai-compatible', kind: 'openai-compatible', source: 'project', connected: true }],
kinds: KINDS, total: 1, providers: ['openai-compatible'], liveFailures: []
}
});
gone.render();
await gone.settle();
assert.deepEqual(selectionOf(pickerNodes(gone.render())[0]), { providerId: 'openai-compatible', modelId: 'whisper-1' },
'a deleted memory still falls through to the lone candidate');
}

// ---- Two quick dictation changes both survive --------------------------
//
// The `dictation` app record holds several fields and every write sends the
// whole record, so two changes made close together used to race: both read
// the same "before", and the slower response landed last with the older
// field. Whichever change was made first appeared to be forgotten — most
// visibly the model, which read as "it always defaults to the same".
{
const view = useCase({ projectDir: '/fixture/project' });
view.render();
await view.settle();
// A model pick and a Live toggle, without waiting for the first write.
picker(view.render()).onChange({ providerId: 'gemini', modelId: 'gemini-2.5-flash' });
const liveBox = find(view.render(), (n) => n.attrs && n.attrs.id === 'dictation-live');
assert.ok(liveBox, 'the live switch is on the page, not behind a disclosure');
liveBox.attrs.onChange({ target: { checked: false } });
await view.flush();
const written = view.saved.at(-1);
assert.deepEqual({ ...written.dictation }, { modelId: 'gemini-2.5-flash', providerId: 'gemini', live: false },
'both the model and the live flag are in the final write');
// Every write the page made carries the model: an earlier write that drops it
// is a write that can win the race and revert the pick.
for (const patch of view.saved) {
if (!patch.dictation) continue;
assert.equal(patch.dictation.modelId, 'gemini-2.5-flash',
'no write drops the model the user picked');
}
}

// ---- A model that no longer exists is never preselected ----------------

{
  const view = useCase({
    projectDir: '/fixture/project',
    app: { dictation: { modelId: 'whisper-deleted', providerId: 'openai-compatible' } },
    projectModels: [],
    catalog: { models: [CATALOG.models[1]], kinds: KINDS, total: 0, providers: ['gemini'], liveFailures: [] }
  });
  view.render();
  await view.settle();
  assert.deepEqual(selectionOf(pickerNodes(view.render())[0]), { providerId: 'gemini', modelId: 'gemini-2.5-flash' },
    'the surviving candidate is used instead of the deleted model');
}

// ---- Falling back to a registered project ------------------------------

{
  // The Dictate tab is reachable directly (cold start, installed PWA) where
  // nothing has written the active-project signal yet. Rather than showing an
  // empty picker, the page adopts the first registered project and names it.
  const view = useCase({ projectDir: '', projects: [{ id: 'p1', path: '/fixture/alpha', name: 'alpha' }] });
  view.render();
  await view.settle();
  // Two paint cycles: the first effect batch adopts the project, the second
  // reads its catalog (the catalog effect is keyed on projectDir).
  view.render();
  await view.settle();
  const nodes = view.render();
  assert.deepEqual(all(nodes, (n) => buttonClass(n) === 'group__title-note').map((n) => n.children.join('')),
    ['alpha'], 'the adopted project is named');
  assert.equal(picker(nodes).placeholder, 'Pick a model', "the adopted project's catalog is on offer");
  assert.equal(picker(nodes).models.length, 2, 'both of the adopted project rows are offered');
  assert.ok(calls.some((c) => new URL(c.url, 'http://fixture').pathname === '/api/projects/registered'));
  assert.ok(calls.some((c) => String(c.url).includes('projectDir=%2Ffixture%2Falpha')),
    'the catalog is read for the adopted project');
}

// ---- Without a project -------------------------------------------------

{
  const view = useCase({ projectDir: '' });
  view.render();
  await view.settle();
  const nodes = view.render();
  assert.deepEqual(all(nodes, (n) => buttonClass(n) === 'group__title-note').map((n) => n.children.join('')),
    ['no project'], 'the scope is stated, not implied');
  const insert = find(nodes, (n) => n.tag === 'button' && n.children.join('') === 'Insert in chat');
  assert.equal(insert.attrs.disabled, true, 'the chat hand-off is disabled rather than writing nowhere');
}

// ---- An empty catalog explains itself ----------------------------------

{
  // No project models and a connected provider that returned nothing usable.
  const view = useCase({
    projectDir: '/fixture/project',
    projectModels: [],
    catalog: { models: [], kinds: KINDS, total: 0, providers: ['openai-compatible'], liveFailures: [] }
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  const hints = all(nodes, (n) => n.tag === 'p' && buttonClass(n).includes('hint')).map((n) => n.children.join(''));
  assert.ok(hints.some((text) => text.includes('Your providers returned no usable models')),
    'an empty catalog with a provider points at the connection: ' + JSON.stringify(hints));
  assert.equal(picker(nodes).placeholder, 'No models in this project');
  assert.equal(statusText(nodes), '', 'nothing is reported as an error before the user acts');
  // The refresh action only exists when there is something to refresh.
  assert.ok(find(nodes, (n) => buttonClass(n).includes('dictation__refresh')));
}

// ---- No provider at all ------------------------------------------------

{
  const view = useCase({
    projectDir: '/fixture/project',
    projectModels: [],
    catalog: { models: [], kinds: KINDS, total: 0, providers: [], liveFailures: [] }
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  const hints = all(nodes, (n) => n.tag === 'p' && buttonClass(n).includes('hint')).map((n) => n.children.join(''));
  assert.ok(hints.some((text) => text.includes('Connect a provider')),
    'with nothing connected the copy offers a next step: ' + JSON.stringify(hints));
  assert.equal(find(nodes, (n) => buttonClass(n).includes('dictation__provider-link')).attrs.href,
    '#/settings/providers', 'the empty state links directly to provider setup');
  assert.equal(find(nodes, (n) => buttonClass(n).includes('dictation__refresh')), null,
    'there is nothing to refresh without a provider');
  // With no providers the live pass is skipped entirely: one catalog read.
  assert.equal(calls.filter((c) => String(c.url).includes('/api/ai/transcribe/models')).length, 1,
    'no provider means no live round trip');
}

// ---- A live row is labelled as coming from the provider ----------------

{
  const view = useCase({
    projectDir: '/fixture/project',
    catalog: {
      models: [
        { id: 'whisper-1', provider: 'openai-compatible', kind: 'openai-compatible', source: 'project', connected: true },
        { id: 'whisper-large-v3', provider: 'groq', label: 'Whisper large v3', kind: 'openai-compatible', source: 'live', connected: true }
      ],
      kinds: KINDS, total: 1, providers: ['openai-compatible', 'groq'], liveFailures: []
    }
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  assert.deepEqual(picker(nodes).models.map((m) => m.id), ['whisper-1', 'whisper-large-v3'],
    'project and live rows in the same family are both offered');
  const note = find(nodes, (n) => buttonClass(n).includes('dictation__catalog-note'));
  const text = note.children.length ? JSON.stringify(note.children) : '';
  assert.ok(text.includes('1 project model') && text.includes('plus models from your provider'),
    'the note distinguishes the two sources: ' + text);
}

// ---- A provider that failed is named, not fatal ------------------------

for (const { providers, provider, label } of [
  { providers: [], provider: 'gemini', label: 'Google Gemini' },
  { providers: [{ id: 'my-gemini', type: 'gemini' }], provider: 'my-gemini', label: 'Google Gemini' },
  { providers: [{ id: 'my-gemini', type: 'gemini', name: 'Work Gemini' }], provider: 'my-gemini', label: 'Work Gemini' }
]) {
  const view = useCase({
    projectDir: '/fixture/project',
    app: { providers },
    catalog: {
      models: PROJECT_MODELS,
      kinds: KINDS, total: 2, providers: ['openai-compatible', provider],
      liveFailures: [{ provider, code: 'EUNREACHABLE', error: 'fetch failed' }]
    }
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  const errors = all(nodes, (n) => buttonClass(n).includes('dictation__error')).map((n) => n.children.join(''));
  assert.ok(errors.some((t) => t.includes(label) && t.includes('fetch failed')),
    'the failing provider is named the way Settings names it, with its own message: ' + JSON.stringify(errors));
  // …and nothing else: the failure line is the whole report. A follow-up
  // "open Settings → Providers" sentence was tried and dropped — the picker and
  // the Refresh button sit directly under the line, so the instruction restated
  // what the screen already offered. The provider id never reaches the screen.
  assert.ok(!find(nodes, (n) => buttonClass(n).includes('dictation__failure-action')),
    'no follow-up instruction line under a catalog failure');
  assert.ok(!errors.some((t) => t.includes(provider + ':')), 'the raw provider id is not shown');
  // The good rows are still offered: one bad provider must not empty the list.
  assert.ok(picker(nodes).models.length > 0);
}

// ---- The case that made the page unusable: no project models at all ----
//
// A fresh install: nothing in .mouaif.json, one connected provider. The first
// (fast) pass has no rows and must not settle the page on an empty list — the
// live pass supplies the rows.
{
  const view = useCase({
    projectDir: '/fixture/project',
    projectModels: [],
    catalog: {
      models: [
        { id: 'gemini-2.5-flash', provider: 'gemini', label: 'Gemini 2.5 Flash', kind: 'gemini', source: 'live', connected: true },
        { id: 'gemini-2.5-pro', provider: 'gemini', label: 'Gemini 2.5 Pro', kind: 'gemini', source: 'live', connected: true }
      ],
      kinds: KINDS, total: 0, providers: ['gemini'], liveFailures: []
    }
  });
  view.render();
  await view.settle();
  const nodes = view.render();
  // Two candidates and no remembered model, so the model itself is still the
  // user's call — but the list is no longer empty.
  assert.deepEqual(picker(nodes).models.map((m) => m.id), ['gemini-2.5-flash', 'gemini-2.5-pro']);
  assert.equal(selectionOf(pickerNodes(nodes)[0]), null);
  assert.deepEqual(kindReadouts(nodes), [], 'nothing is reported before a model is picked');
}

// ---- Picking a model is remembered app-wide ----------------------------
//
// The composer microphone reads the same app-level `dictation` key, so a pick
// that is not written back is a pick the next visit — and the mic button —
// never see: the page would come up on "Pick a model" and the mic would say
// "No dictation model yet" no matter how many times the model was chosen.
{
  const view = useCase({ projectDir: '/fixture/project' });
  view.render();
  await view.settle();
  picker(view.render()).onChange({ providerId: 'gemini', modelId: 'gemini-2.5-flash' });
  await view.flush();
  const written = view.saved.at(-1);
  // Spread into this realm: an object literal built inside the VM has a
  // different Object prototype, so deepStrictEqual would reject it.
  assert.deepEqual({ ...written.dictation }, { modelId: 'gemini-2.5-flash', providerId: 'gemini' },
    'the picked model is written to the app store under `dictation`');
  // …and the selection is live in the same session, without waiting for a
  // catalog pass to come back.
  assert.deepEqual(selectionOf(pickerNodes(view.render())[0]), { providerId: 'gemini', modelId: 'gemini-2.5-flash' });
  // Clearing the pick is written back too, so the mic button can say it has no
  // model instead of dictating with a deleted one.
  picker(view.render()).onChange(null);
  await view.flush();
  assert.deepEqual({ ...view.saved.at(-1).dictation }, { modelId: '', providerId: '' });
}

// ---- The model section says each thing once ----------------------------
//
// The section used to carry three labels for one control (`MODEL`, `this
// project`, `Dictation model`) and to print `Pick a model` a second time under
// the trigger, which reads as a control that failed to load rather than as a
// prompt.
{
  const view = useCase({ projectDir: '/fixture/project' });
  view.render();
  await view.settle();
  const nodes = view.render();

  const titles = all(nodes, (n) => buttonClass(n) === 'group__title');
  // ---- 2. Options -------------------------------------------------------
  // The page's top half is the settings surface (model first, then all
  // app-wide options in one list); the Test recorder and Transcript sit below
  // as a separate try-it-out section.
  // ---- 3. Test ----------------------------------------------------------
  // ---- 4. Transcript ----------------------------------------------------
  assert.deepEqual(titles.map((t) => t.children[0]), ['Dictation model', 'Options', 'Test', 'Transcript'],
    'the page separates app settings from the recording test');
  assert.equal(titles[0].children[0], 'Dictation model', 'the group title is the label');
  assert.equal(
    all(nodes, (n) => n.tag === 'span' && buttonClass(n) === 'label' && String(n.children.join('')).includes('Dictation model')).length,
    0,
    'the field under it does not repeat the label'
  );
  // The active project is the implied source, so the note is empty rather than
  // a "this project" that tells the user nothing (adoption and project-less
  // cases assert their own note below).
  assert.ok(!titles[0].children.some((child) => child && child.attrs && buttonClass(child) === 'group__title-note'),
    'no note for the active project');

  // All app-wide dictation preferences sit in the single Options list (no
  // folded disclosure): Composer microphone, Live transcription, Language, and
  // Vocabulary hint, each its own touch target.
  const hintRows = all(nodes, (n) => buttonClass(n).includes('dictation__option-row'));
  assert.equal(hintRows.length, 4, 'composer mic + live + the two saved hints are each one row');
  assert.equal(find(nodes, (n) => buttonClass(n).includes('dictation__options-toggle')), null,
    'there is no disclosure toggle any more');
  assert.ok(find(nodes, (n) => buttonClass(n).includes('dictation__options')),
    'the rows live in the options list');
  // Composer microphone mirrors `dictationButton` from Settings → App defaults.
  const buttonSwitch = find(nodes, (n) => n.attrs && n.attrs.id === 'dictation-button');
  assert.ok(buttonSwitch, 'the composer microphone switch is in Options');
  assert.equal(buttonSwitch.attrs.type, 'checkbox');
  assert.equal(buttonSwitch.attrs.checked, true, 'composer microphone is on by default');
  // Both hint fields are already visible, no tap needed, and live inside Options.
  const languageInput = find(nodes, (n) => n.attrs && n.attrs.id === 'dictation-language');
  assert.ok(languageInput, 'the language field is visible, not folded away');
  assert.equal(languageInput.attrs.placeholder, 'Auto-detect', 'blank language clearly means automatic detection');
  assert.equal(languageInput.attrs.maxLength, 20);
  assert.equal(languageInput.attrs.autoCapitalize, 'none', 'language codes are not capitalized by the keyboard');
  assert.equal(languageInput.attrs.spellCheck, false);
  const vocabularyInput = find(nodes, (n) => n.attrs && n.attrs.id === 'dictation-prompt');
  assert.equal(vocabularyInput.attrs.placeholder, 'mouaif, MediaRecorder, SSE…');
  assert.equal(vocabularyInput.tag, 'textarea', 'vocabulary has room for multiple terms');
  assert.equal(vocabularyInput.attrs.maxLength, 400);
  for (const input of [languageInput, vocabularyInput]) {
    assert.ok(find(nodes, (n) => n.attrs.id === input.attrs['aria-describedby']),
      'each hint has a linked accessible description');
  }
  assert.equal(find(nodes, (n) => buttonClass(n).includes('dictation__options--test')), null,
    'language and vocabulary hints are saved options, not grouped under Test');
  assert.ok(find(nodes, (n) => buttonClass(n).includes('dictation__model-card')),
    'model metadata and catalog controls share one card');
  assert.equal(find(nodes, (n) => buttonClass(n).includes('dictation__provider-link')), null,
    'healthy non-empty catalogs do not need a setup action');
  // The live switch is on by default — the chat composer's mic reads it before
  // it opens the microphone.
  const liveSwitch = find(nodes, (n) => n.attrs && n.attrs.id === 'dictation-live');
  assert.ok(liveSwitch, 'the live switch is on the page');
  assert.equal(liveSwitch.attrs.type, 'checkbox');
  assert.equal(liveSwitch.attrs.checked, true, 'live dictation is on until it is turned off');
  liveSwitch.attrs.onChange({ target: { checked: false } });
  await view.flush();
  const off = view.render();
  assert.equal(find(off, (n) => n.attrs && n.attrs.id === 'dictation-live').attrs.checked, false);
  // Toggling Composer microphone saves `dictationButton` directly.
  find(off, (n) => n.attrs && n.attrs.id === 'dictation-button').attrs.onChange({ target: { checked: false } });
  await view.flush();
  assert.equal(view.saved.at(-1).dictationButton, false, 'composer mic toggle writes dictationButton');
  assert.equal(find(view.render(), (n) => n.attrs && n.attrs.id === 'dictation-button').attrs.checked, false);
  // Language and vocabulary hints save into the app-wide `dictation` record.
  languageInput.attrs.onInput({ target: { value: 'fr' } });
  await view.flush();
  assert.equal(find(view.render(), (n) => n.attrs && n.attrs.id === 'dictation-language').attrs.value, 'fr',
    'a typed hint stays in the field');
  assert.equal(view.saved.at(-1).dictation.language, 'fr', 'language is saved in the dictation record');
  vocabularyInput.attrs.onInput({ target: { value: 'mouaif, SSE' } });
  await view.flush();
  assert.equal(view.saved.at(-1).dictation.prompt, 'mouaif, SSE', 'vocabulary hint is saved in the dictation record');
}

// ---- The preselect rule on its own -------------------------------------
{
  const { resolveDefaultModel, defaultDictationModel } = dictation;
  assert.equal(resolveDefaultModel([], { modelId: 'x' }), null);
  assert.equal(resolveDefaultModel([], {}), null);
  assert.deepEqual(
    resolveDefaultModel([{ id: 'a', provider: 'p', kind: 'openai-compatible' }], {}),
    { modelId: 'a', providerId: 'p' }
  );
  assert.equal(
    resolveDefaultModel([{ id: 'a', kind: 'gemini' }, { id: 'b', kind: 'gemini' }], {}),
    null,
    'two candidates is a decision the user makes'
  );
  // A remembered model that moved provider is still found by id alone.
  assert.deepEqual(
    resolveDefaultModel([{ id: 'a', provider: 'p2', kind: 'gemini' }], { modelId: 'a', providerId: 'p1' }),
    { modelId: 'a', providerId: 'p2' }
  );
  // …and the dictation-only step on top of it: one named transcriber is a
  // suggestion, two of them (or a catalog where the names say nothing) is a
  // question for the user.
  assert.deepEqual(
    defaultDictationModel([
      { id: 'whisper-1', provider: 'openai-compatible' },
      { id: 'gpt-5', provider: 'openai-compatible' }
    ], {}),
    { modelId: 'whisper-1', providerId: 'openai-compatible' }
  );
  assert.equal(
    defaultDictationModel([{ id: 'whisper-1', provider: 'a' }, { id: 'whisper-large-v3', provider: 'b' }], {}),
    null,
    'two rows that both look like transcribers is the user\'s call'
  );
  assert.equal(
    defaultDictationModel([{ id: 'gemini-2.5-flash', provider: 'gemini' }, { id: 'gemini-2.5-pro', provider: 'gemini' }], {}),
    null,
    'an audio-capable Gemini row is a candidate, not an answer'
  );
  assert.deepEqual(
    defaultDictationModel([{ id: 'gemini-2.5-flash', provider: 'gemini' }], { modelId: 'gone', providerId: 'x' }),
    { modelId: 'gemini-2.5-flash', providerId: 'gemini' },
    'a deleted memory falls through to the one candidate'
  );
}

// ---- Composer mic startup cannot outlive its mount ---------------------
//
// Drive the real MicButton (and the real recorder helpers) in the same kind of
// VM harness as the page. These cases need no browser: the model catalog and
// getUserMedia are deferred explicitly, then unmount cleanup runs before they
// answer. A late model answer must not open the mic; a late stream must have
// its tracks stopped without constructing or starting a recorder.
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMic() {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const MIC_MODEL = { id: 'whisper-1', provider: 'openai-compatible', kind: 'openai-compatible' };
const MIC_CATALOG = { models: [MIC_MODEL], kinds: KINDS, total: 1, providers: ['openai-compatible'], liveFailures: [] };

function fakeMicMedia() {
  const media = { gumCalls: 0, recorders: [], starts: 0, stops: 0, trackStops: 0, timeslices: [] };
  class Recorder {
    constructor(stream, options = {}) {
      this.stream = stream;
      this.mimeType = options.mimeType || 'audio/webm';
      this.state = 'inactive';
      media.recorders.push(this);
    }
    static isTypeSupported() { return true; }
    start(timeslice) {
      this.state = 'recording';
      media.starts += 1;
      media.timeslices.push(timeslice);
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      media.stops += 1;
      // No audio is needed for these lifecycle cases. Reporting onstop still
      // exercises the component's real one-request and live-rotator tear-down.
      if (this.onstop) this.onstop();
    }
  }
  const stream = { getTracks: () => [{ stop() { media.trackStops += 1; } }] };
  media.stream = stream;
  media.win = {
    MediaRecorder: Recorder,
    navigator: { mediaDevices: { getUserMedia: async () => { media.gumCalls += 1; return stream; } } }
  };
  return media;
}

function createMicHarness(media, options = {}) {
  const states = [];
  const refs = [];
  const cleanups = [];
  const statusWrites = [];
  let cursor = 0;
  let first = true;
  let pendingEffects = [];
  const context = vm.createContext({
    window: media.win,
    fetchJson: async (url) => {
      assert.equal(new URL(url, 'http://fixture').pathname, '/api/settings');
      return { status: 200, body: { app: { dictation: {
        modelId: MIC_MODEL.id, providerId: MIC_MODEL.provider, live: options.live !== false
      } } } };
    },
    formatCost: (value) => String(value),
    ...dictation,
    // Only the async catalog boundary is replaced; model selection, recorder
    // rotation, and all other dictation helpers remain the shipped functions.
    loadDictationModels: () => options.catalog ? options.catalog() : Promise.resolve(MIC_CATALOG),
    setTimeout, clearTimeout, setInterval, clearInterval, Blob, console,
    useState: (initial) => {
      const i = cursor++;
      if (first) states[i] = typeof initial === 'function' ? initial() : initial;
      return [states[i], (value) => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
    },
    useRef: (initial) => {
      const i = cursor++;
      if (!refs[i]) refs[i] = { current: initial === undefined ? null : initial };
      return refs[i];
    },
    useEffect: (effect) => { pendingEffects.push(effect); },
    h: (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children: children.flat() })
  });
  vm.runInContext(asScript('components/chat/MicButton.jsx'), context);

  function render() {
    cursor = 0;
    pendingEffects = [];
    const node = context.MicButton({
      projectDir: '/fixture/project',
      onStatus: (text, state) => statusWrites.push({ text, state })
    });
    first = false;
    return node;
  }
  function mount() {
    const node = render();
    for (const effect of pendingEffects) {
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
    pendingEffects = [];
    return node;
  }
  function unmount() {
    for (const cleanup of cleanups.splice(0)) cleanup();
  }
  return { render, mount, unmount, statusWrites };
}

// Unmount while resolveModel() is waiting for its catalog. Resolving it later
// must not reach getUserMedia or write a stale status into the departed chat.
{
  const catalogGate = deferred();
  const media = fakeMicMedia();
  const mic = createMicHarness(media, { catalog: () => catalogGate.promise });
  mic.mount().attrs.onClick();
  await flushMic();
  assert.equal(media.gumCalls, 0, 'the microphone waits for model resolution');
  assert.equal(mic.render().attrs.disabled, true, 'resolving still prevents a double tap');
  mic.unmount();
  catalogGate.resolve(MIC_CATALOG);
  await flushMic();
  assert.equal(media.gumCalls, 0, 'a late model answer cannot open the microphone after unmount');
  assert.equal(media.recorders.length, 0, 'no recorder is constructed after unmount');
  assert.equal(media.starts, 0, 'no recorder starts after unmount');
  assert.equal(media.trackStops, 0, 'no stream existed to release in this case');
  assert.equal(mic.statusWrites.length, 0, 'a stale start does not report into the departed chat');
}

// Unmount after the model resolves but while getUserMedia() is pending. The
// stream arrives after cleanup, so this start must stop its tracks itself.
{
  const micGate = deferred();
  const media = fakeMicMedia();
  media.win.navigator.mediaDevices.getUserMedia = () => { media.gumCalls += 1; return micGate.promise; };
  const mic = createMicHarness(media);
  mic.mount().attrs.onClick();
  await flushMic();
  assert.equal(media.gumCalls, 1, 'the real start path reached getUserMedia');
  mic.unmount();
  assert.equal(media.trackStops, 0, 'the stream has not arrived yet');
  micGate.resolve(media.stream);
  await flushMic();
  assert.equal(media.trackStops, 1, 'the late stream tracks are stopped immediately');
  assert.equal(media.recorders.length, 0, 'the late stream is never given to a recorder');
  assert.equal(media.starts, 0, 'the late stream never starts recording');
  assert.equal(mic.statusWrites.length, 0, 'the abandoned start stays silent');
}

// Counter-checks: a current generation still records and a second tap stops
// both the one-request arm and the live segment-rotator arm normally.
for (const live of [false, true]) {
  const media = fakeMicMedia();
  const mic = createMicHarness(media, { live });
  let button = mic.mount();
  button.attrs.onClick();
  await flushMic();
  button = mic.render();
  assert.equal(button.attrs['aria-pressed'], 'true', 'a mounted start records (live=' + live + ')');
  assert.equal(media.starts, 1, 'exactly one recorder starts (live=' + live + ')');
  button.attrs.onClick();
  await flushMic();
  assert.equal(mic.render().attrs['aria-pressed'], 'false', 'the second tap stops (live=' + live + ')');
  assert.equal(media.stops, 1, 'the active recorder is stopped once (live=' + live + ')');
  assert.equal(media.trackStops, 1, 'stopping releases the microphone (live=' + live + ')');
  assert.ok(media.timeslices.every((arg) => !arg), 'live recording still uses complete segments');
  mic.unmount();
}

console.log('PASS dictation page + composer mic lifecycle: cold paint, catalog, preselect, deferred-start unmount, record/stop');
