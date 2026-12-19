'use strict';

// Inspector pick-mode feedback and auto-disarm.
//
// Regression test for a shipped defect in tap-to-select: pick mode stayed
// armed after a successful pick, so the next tap silently selected another
// element instead of poking the page, which reads as a broken preview.
//
// The disarm decision is a pure function (inspector/pickMode.js) so it can be
// asserted directly, and the tap-surface feedback is asserted by *rendering*
// the real PreviewPanel in a miniature hooks runtime (the technique
// scripts/test-inspector-overview-poll.js uses) — a source-regex check would
// not prove the surface is actually marked. The message banner that used to sit
// over the screenshot (gesture text + Cancel) was removed, so these checks also
// pin that it stays gone: it covered the content being aimed at.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
// The Inspector CSS is split into per-panel parts behind an @import entry
// (frontend/src/inspector.css); readInspectorCss() inlines them so these
// checks still see the whole cascade.
const { readInspectorCss } = require('./inspector-css.js');
const readSrc = (p) => (p === 'frontend/src/inspector.css'
  ? readInspectorCss()
  : fs.readFileSync(path.join(root, p), 'utf8'));
const strip = (src) => src.replace(/^import .*;$/gm, '').replace(/^export /gm, '');

const previewSource = strip(readSrc('frontend/src/components/inspector/PreviewPanel.jsx'));
const pickModeSource = strip(readSrc('frontend/src/components/inspector/pickMode.js'));
const inspectorSource = readSrc('frontend/src/components/Inspector.jsx');
const stylesSource = readSrc('frontend/src/components/inspector/StylesPanel.jsx');
const css = readSrc('frontend/src/inspector.css');
// Comment-blind CSS. Several rules in these files carry long explanatory
// comments that quote the very declaration a check is looking for (the
// Refresh-centring note below quotes `justify-content: center`), which would
// let a source-regex check pass on its own prose after the declaration was
// removed. Strip comments before matching.
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed++; console.log('  ok   - ' + name); }
  else { failed++; console.log('  FAIL - ' + name + (detail ? '  -- ' + detail : '')); }
}

// ---- A. settlePick: only a real selection disarms ----------------------

function loadPickMode() {
  const context = vm.createContext({});
  vm.runInContext(pickModeSource, context);
  return context;
}
const pickMode = loadPickMode();

check('settlePick is exported', typeof pickMode.settlePick === 'function');
check('the banner helper is gone', pickMode.pickBannerText === undefined);

async function settleCases() {
  let armed = true;
  const disarm = () => { armed = false; };
  const miss = () => { armed = true; };

  // A synchronous true (a pick handler that already resolved) disarms.
  armed = true;
  pickMode.settlePick(true, disarm, miss);
  check('sync success disarms pick mode', armed === false);

  // A synchronous false (nothing selectable) keeps it armed so the user can
  // try again without re-arming.
  armed = true;
  pickMode.settlePick(false, disarm, miss);
  check('sync miss stays armed', armed === true);

  // undefined: no handler wired — nothing to disarm, no crash.
  armed = true;
  pickMode.settlePick(undefined, disarm, miss);
  check('undefined outcome stays armed', armed === true);

  // A promise resolving true (the real path: pickFromPoint is async).
  armed = true;
  await pickMode.settlePick(Promise.resolve(true), disarm, miss);
  check('resolved success disarms pick mode', armed === false);

  // A promise resolving false: the element at that point was not selectable.
  armed = true;
  await pickMode.settlePick(Promise.resolve(false), disarm, miss);
  check('resolved miss stays armed', armed === true);

  // A rejecting promise (CDP error): stays armed, and must not throw an
  // unhandled rejection out of the click handler.
  armed = true;
  await pickMode.settlePick(Promise.reject(new Error('CDP exploded')), disarm, miss);
  check('a failed pick stays armed', armed === true);

  // onMiss is optional.
  await pickMode.settlePick(Promise.resolve(false), disarm, undefined);
  check('onMiss is optional', true);

  check('settlePick returns the promise it waits on',
    typeof pickMode.settlePick(Promise.resolve(true), () => {}, () => {}) === 'object');
}

// ---- B. The tap surface carries the state ------------------------------

// Miniature hooks runtime: state slots survive a re-render, effects are
// collected (not run, so no capture loop is started), refs are plain boxes.
function createHarness() {
  const nodes = [];
  const states = [];
  let cursor = 0;
  const context = vm.createContext({
    Fragment: 'fragment',
    // The full-screen branch calls createPortal(child, document.body).
    document: { body: {} },
    createPortal: (child) => ({ type: 'portal', props: {}, children: [child] }),
    useRef: (initial) => ({ current: initial === undefined ? null : initial }),
    useState: (initial) => {
      const slot = cursor++;
      if (states[slot] === undefined) states[slot] = typeof initial === 'function' ? initial() : initial;
      return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value; }];
    },
    useEffect: () => {},
    // The shared sheet hook (Escape, Tab cycle, focus restore) returns a ref;
    // it is exercised in scripts/test-modal-hook.js, not in this DOM harness.
    useModal: () => ({ current: null }),
    h: (type, attrs, ...children) => {
      const node = { type, props: attrs || {}, children };
      nodes.push(node);
      return node;
    },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Blob: class { constructor() {} },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    requestAnimationFrame: () => 0
  });
  vm.runInContext(pickModeSource, context);
  vm.runInContext(previewSource, context);
  return {
    context,
    states,
    render(props) { cursor = 0; return context.PreviewPanel(props); }
  };
}

// Walk a vnode tree (h() returns a node with children) and collect it.
function walk(node, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, out)); return out; }
  out.push(node);
  (node.children || []).forEach((child) => walk(child, out));
  return out;
}
const classOf = (node) => String((node.props && node.props.class) || '');
const findByClass = (tree, cls) => walk(tree).filter((n) => classOf(n).split(/\s+/).includes(cls));

const baseProps = {
  capture: () => Promise.resolve({}),
  clickAt: () => {},
  subscribe: () => () => {},
  ackFrame: () => {},
  sizePresets: [{ id: 'auto', label: 'Auto' }],
  sizeId: 'auto',
  onSizeChange: () => {}
};

{
  const harness = createHarness();
  const tree = harness.render(Object.assign({}, baseProps));
  check('no pick message when pick mode is off', findByClass(tree, 'inspector__pickban').length === 0,
    'found ' + findByClass(tree, 'inspector__pickban').length);
  check('the preview column is not marked as picking',
    findByClass(tree, 'inspector__preview').every((n) => !classOf(n).includes('is-picking')));
}

{
  const harness = createHarness();
  const tree = harness.render(Object.assign({}, baseProps, { pickMode: true }));
  check('no message over the screenshot while pick mode is on',
    findByClass(tree, 'inspector__pickban').length === 0,
    'found ' + findByClass(tree, 'inspector__pickban').length);
  check('no Cancel button is drawn over the screenshot',
    findByClass(tree, 'inspector__pickban-cancel').length === 0);
  check('the preview column is marked as picking',
    findByClass(tree, 'inspector__preview').some((n) => classOf(n).includes('is-picking')));
}

{
  // Full-screen overlay: same state, same contract. `fullscreen` is the 4th
  // useState slot in the component (typeOpen, typeValue, typePending,
  // fullscreen).
  // The panel stays mounted behind the overlay (that is what keeps the
  // capture loop alive), so both surfaces mark themselves as picking — but
  // neither draws a message.
  const harness = createHarness();
  harness.states[3] = true;
  const tree = harness.render(Object.assign({}, baseProps, { pickMode: true }));
  check('the overlay draws no pick message either',
    findByClass(tree, 'inspector__pickban').length === 0,
    'found ' + findByClass(tree, 'inspector__pickban').length);
  check('full-screen frame is marked as picking',
    findByClass(tree, 'inspector__preview-fs-frame').some((n) => classOf(n).includes('is-picking')));
}

// ---- C. The wiring -----------------------------------------------------

check('Inspector passes pickMode to the preview',
  /pickMode: stylesActive/.test(inspectorSource));
check('Inspector no longer passes a pick hint',
  !/pickHint/.test(inspectorSource));
check('Inspector no longer passes a pick cancel handler',
  !/onPickCancel/.test(inspectorSource));
check('the preview panel renders no pick banner',
  !/inspector__pickban/.test(previewSource));
check('Inspector settles the pick outcome through settlePick',
  /settlePick\(stylesPickRef\.current\(x, y\)/.test(inspectorSource));
check('a dispatcher taps the page when pick mode is off',
  /if \(handlers\) handlers\.clickAt\(x, y\)\.catch/.test(inspectorSource));
check('pickFromPoint reports success so the parent can disarm',
  /if \(m\) \{ applyModel\(m\); return true; \}/.test(stylesSource));
check('pickFromPoint reports a miss',
  /setError\('Nothing selectable at that point\.'\);\s*return false;/.test(stylesSource));
check('pickFromPoint reports a failed pick',
  /setError\(\(e && e\.message\) \|\| 'Inspect failed'\);\s*return false;/.test(stylesSource));
check('the Styles panel still owns the arm action',
  /function togglePickMode\(\)/.test(stylesSource) && /onPickModeChange/.test(stylesSource));

// Run the Inspector's actual panel toggle and tap callbacks without a CDP socket.
{
  const noop = () => {};
  const ctx = vm.createContext({
    visiblePanels: new Set(['preview', 'styles', 'console']), focusPanelId: '',
    savePanelState: noop, rerender: noop, revealPanelCard: noop,
    setVisiblePanels: next => { ctx.visiblePanels = next; },
    stylesActive: true, setStylesActive: on => { ctx.stylesActive = on; },
    stylesPickRef: { current: null }, settlePick: pickMode.settlePick,
    setStatus: noop, handlers: { clickAt: async () => { clicks++; } }
  });
  let clicks = 0;
  vm.runInContext(inspectorSource.slice(inspectorSource.indexOf('function togglePanel(id)'),
    inspectorSource.indexOf('function showAllPanels()')), ctx);
  const toggle = ctx.togglePanel;
  const tap = vm.runInContext(inspectorSource.match(/clickAt: (\(x, y\) => \{[\s\S]*?\n  \}),/)[1], ctx);
  tap(10, 20);
  check('an armed tap never clicks the page while the picker ref is unavailable', clicks === 0);
  ctx.stylesActive = true;
  toggle('console');
  check('hiding an unrelated panel preserves pick mode', ctx.stylesActive);
  toggle('styles');
  check('hiding Styles cancels picking', !ctx.stylesActive);
  toggle('styles');
  check('restoring Styles does not re-arm picking', !ctx.stylesActive);
  ctx.stylesActive = true;
  toggle('preview');
  toggle('preview');
  check('hiding and restoring Preview cancels picking', !ctx.stylesActive);
  tap(10, 20);
  check('normal taps resume after cancellation', clicks === 1);
}

// ---- D. The tap target and the cursor ---------------------------------

// The message banner is gone: no rule may style it back in, and the state has
// to be carried by the tap surface alone.
check('the banner styles are gone', !/\.inspector__pickban\b[^-]/.test(cssNoComments));
check('pick mode changes the cursor to crosshair',
  /is-picking[\s\S]{0,240}cursor:\s*crosshair/.test(css));
check('pick mode outlines the tap surface',
  /\.inspector__preview\.is-picking \.inspector__preview-frame[\s\S]{0,160}border-color:\s*var\(--accent\)/.test(css));
check('pick mode outlines the full-screen tap surface',
  /\.inspector__preview-fs-frame\.is-picking[\s\S]{0,160}border-color:\s*var\(--accent\)/.test(css));
// ---- E. The wrapped close button sits inside its own band ----------------
// Regression guard for a shipped defect. At ≤ 430 px the preview header
// wraps and the close ✕ is absolutely positioned. It used to be offset
// `top: calc(var(--safe-top) + 8px)`, but the overlay already applies
// `padding: var(--safe-top) 0 var(--safe-bottom)`, so the head is the ✕'s
// containing block and already starts below the status bar — the inset was
// applied twice. On a notched phone (safe-top 47px) the ✕ landed at
// y 102..146 while the size <select> occupied y 104..148, so its transparent
// 44 px square covered the right end of the dropdown: a tap there resolved to
// the close button and dismissed the overlay instead of opening the size
// picker. Re-measured in Chrome at 360 px, the same taps now hit the <select>.
// The two headers that share this pattern (`.wp__close` in chat-composer.css
// and `.inspector__preview-fs-close` here) must both measure from the head.
const narrow = css.slice(css.indexOf('@media (max-width: 430px)'));
check('the preview overlay pads out the status bar itself',
/inspector__preview-fs \{[\s\S]{0,400}?padding:\s*var\(--safe-top/.test(css));
check('the wrapped close button is offset from the head, not the viewport',
/\.inspector__preview-fs-close \{[\s\S]{0,400}?top:\s*8px/.test(narrow));
check('the wrapped close button never re-adds the safe-area inset',
!/\.inspector__preview-fs-close \{[\s\S]{0,200}?top:\s*calc\(var\(--safe-top/.test(narrow));
check('the mobile header still reserves the close-button band',
/\.inspector__preview-fs-text \{[\s\S]{0,200}?flex:\s*0 0 calc\(100% - 52px\)/.test(narrow));

// ---- F. The two mirrored Refresh buttons centre their glyph -------------
// The full-screen preview's Refresh collapses to a bare 14px glyph on a phone
// (its label is hidden in the <= 430px block). The Inspector copy happens to
// inherit `justify-content: center` from `.btn`, but the viewer's twin
// (`.wp__action` in chat-composer.css) is not a `.btn` and had no centring, so
// its glyph sat at `padding-left: 4px` — 5px from the left edge of the 44px
// square, 25px from the right. Each header now declares its own centring so
// neither depends on a cross-file accident; this asserts the Inspector one.
check('the preview Refresh glyph is centred in its button',
/\.inspector__preview-fs-refresh \{[^}]*justify-content:\s*center/.test(cssNoComments));

// ---- Summary -----------------------------------------------------------

settleCases().then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  assert.equal(failed, 0, failed + ' pick-mode assertion(s) failed');
});
