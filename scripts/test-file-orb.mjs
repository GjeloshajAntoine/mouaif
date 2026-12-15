// The composer file button's "glass orb" style, end to end.
//
// Three things have to agree for the option to work at all, and each one is a
// place the feature can silently half-break:
//
//   1. the preference — `fileOrbFromApp()` must read the app store defensively
//      (absent key, hand-edited string, failed fetch all mean "flat");
//   2. the plumbing — `fileOrbButton` is an app-level key, so it must be in
//      Settings.DEFAULTS (otherwise it can never be reset) AND in
//      server-shared.js's CLIENT_SETTINGS_KEYS allowlist (otherwise the server
//      stores it and then strips it out of every /api/settings response, which
//      looks exactly like the toggle not saving);
//   3. the render — FileToolbar must emit the orb markup only when asked, and
//      the *same* aria-label either way (the style is a skin, not a behaviour).
//
// Plus one CSS invariant, because a specificity trap already bit this feature:
// the flat rule `.file-toolbar__folder > svg path { fill: var(--fg) }` ties on
// classes and beats on elements `.file-toolbar__folder-face path { fill:
// url(#…) }`, so every orb layer silently repainted flat white and the 3D read
// as a sticker. Every gradient-fill rule must therefore carry the
// `.file-toolbar--orb` prefix so it out-ranks the flat rule.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// This file is ESM (for top-level await), but src/*.js is CommonJS.
const require = createRequire(import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0;
// `check` is async (the render harness awaits the stats fetch), and the calls
// are collected rather than awaited inline so a failure names the check that
// broke instead of only the file.
const checks = [];
function check(name, fn) {
  checks.push(async () => {
    await fn();
    pass += 1;
    console.log('  ok   - ' + name);
  });
}

// ---- 1. the preference reader -------------------------------------------

const { countFont } = await import(
  'data:text/javascript;base64,' + Buffer.from(read('frontend/src/components/chat/gitCount.js')).toString('base64')
);
const { fileOrbFromApp, FILE_ORB_DEFAULT, FILE_ORB_KEY } = await import(
  'data:text/javascript;base64,' + Buffer.from(read('frontend/src/components/chat/fileOrb.js')).toString('base64')
);

check('the orb is opt-in, so the default is the flat button', () => {
  assert.equal(FILE_ORB_DEFAULT, false);
  assert.equal(FILE_ORB_KEY, 'fileOrbButton');
});

check('fileOrbFromApp reads the boolean and defends everything else', () => {
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: true } }), true);
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: false } }), false);
  // Absent key, missing app bag, failed fetch, null: all the flat default.
  assert.equal(fileOrbFromApp({ app: {} }), false);
  assert.equal(fileOrbFromApp({}), false);
  assert.equal(fileOrbFromApp(null), false);
  assert.equal(fileOrbFromApp(undefined), false);
  // The app store holds a TEXT blob, so a hand-edited (or project-merged)
  // value can legitimately arrive as a string.
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: 'true' } }), true);
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: 'false' } }), false);
  // Anything else must not produce a third state.
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: 1 } }), false);
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: 'yes' } }), false);
  assert.equal(fileOrbFromApp({ app: { fileOrbButton: null } }), false);
});

// ---- 2. the server-side plumbing ----------------------------------------


check('the running server would round-trip the key', () => {
  // Exercise the real modules against a throwaway store, rather than pattern
  // matching: set the key through settings.js, then confirm settingsForClient
  // (the function every /api/settings response goes through) still has it.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-orb-'));
  const priorHome = process.env.MOUAIF_HOME;
  process.env.MOUAIF_HOME = home;
  try {
    // Fresh module registry so settings.js captures the temp home.
    const settings = require(path.join(ROOT, 'src/settings.js'));
    const { settingsForClient, RESETTABLE_APP_KEYS, CLIENT_SETTINGS_KEYS } = require(path.join(ROOT, 'src/server-shared.js'));
    assert.ok(RESETTABLE_APP_KEYS.has(FILE_ORB_KEY));
    assert.ok(CLIENT_SETTINGS_KEYS.includes(FILE_ORB_KEY));
    settings.setApp({ [FILE_ORB_KEY]: true });
    assert.equal(settings.getApp()[FILE_ORB_KEY], true, 'settings.js persists the key');
    assert.equal(settingsForClient(settings.getApp())[FILE_ORB_KEY], true, 'the client sees the key');
    assert.equal(settingsForClient(settings.DEFAULTS)[FILE_ORB_KEY], false, 'the default is published too');
  } finally {
    if (priorHome === undefined) delete process.env.MOUAIF_HOME;
    else process.env.MOUAIF_HOME = priorHome;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ---- 3. the render ------------------------------------------------------

// Run the real component with a minimal hook harness, in both modes. The h()
// stub records every element flat, so node lookups are plain filters.
// The git-stats effect is fired after the first render (and its promise
// awaited) because the counts only exist once the fetch resolves — without
// that, the counts would never be in the tree to assert on.
async function renderToolbar(orb, added = 12, deleted = 3) {
  const nodes = [];
  let cursor = 0;
  let first = true;
  const states = [];
  const effects = [];
  const context = vm.createContext({
    String, Object, JSON, Set,
    fetchJson: async () => ({ status: 200, body: { ok: true, stdout: `${added}\t${deleted}\tsrc/a.js\n` } }),
    useLazySheet: () => ({}),
    useRef: (v) => { const i = cursor++; if (first) states[i] = { current: v }; return states[i]; },
    useState: (v) => { const i = cursor++; if (first) states[i] = typeof v === 'function' ? v() : v; return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next; }]; },
    useEffect: (fn) => { effects.push(fn); },
    useCallback: (fn) => fn,
    // The click-outside hook is a DOM concern; the render path only needs it
    // to not throw.
    useClickOutside: () => {},
    h: (tag, attrs, ...children) => { const node = { tag, attrs: attrs || {}, children: children.flat() }; nodes.push(node); return node; }
  });
  const strip = (src) => src.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
  vm.runInContext(strip(read('frontend/src/components/chat/gitCount.js')), context);

  vm.runInContext(strip(read('frontend/src/components/chat/FileToolbar.jsx')), context);
  const render = () => {
    cursor = 0;
    nodes.length = 0;
    context.FileToolbar({ projectDir: '/fixture/project', orb });
    first = false;
    return nodes;
  };
  render();
  const pending = effects.splice(0).map((fn) => fn());
  first = false;
  // Let the stats fetch settle, then render the resolved state.
  await Promise.all(pending).catch(() => {});
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return render();
}

const cls = (nodes, name) => nodes.filter((n) => typeof n.attrs.class === 'string' && n.attrs.class.split(' ').includes(name));
const trigger = (nodes) => nodes.find((n) => n.attrs.class === 'file-toolbar__trigger');
const root = (nodes) => nodes.find((n) => typeof n.attrs.class === 'string'
  && /^file-toolbar( file-toolbar--orb)?$/.test(n.attrs.class));

check('orb=false renders the flat button and nothing else', async () => {
  const nodes = await renderToolbar(false);
  assert.equal(root(nodes).attrs.class, 'file-toolbar', 'no modifier class');
  assert.equal(trigger(nodes).attrs['aria-expanded'], 'false');
  assert.equal(cls(nodes, 'file-toolbar__plate').length, 0, 'no slab');
  assert.equal(cls(nodes, 'file-toolbar__folder--3d').length, 0, 'no extruded folder');
  assert.equal(cls(nodes, 'file-toolbar__folder').length, 1, 'exactly one flat folder');
  assert.equal(cls(nodes, 'file-toolbar__sheen').length, 0, 'no sphere sheen layer');
  assert.equal(cls(nodes, 'file-toolbar__count-echo').length, 0, 'no emboss copies');
});

check('orb=true renders the full 3D stack', async () => {
  const nodes = await renderToolbar(true);
  assert.equal(root(nodes).attrs.class, 'file-toolbar file-toolbar--orb', 'modifier class drives the paint');
  assert.equal(cls(nodes, 'file-toolbar__sheen').length, 1, 'the sliding highlight disc');
  assert.equal(cls(nodes, 'file-toolbar__plate').length, 1, 'the slab the folder floats in front of');
  assert.equal(cls(nodes, 'file-toolbar__cast').length, 1, 'the slab contact shadow');
  assert.equal(cls(nodes, 'file-toolbar__folder--3d').length, 1, 'the extruded folder');
  assert.equal(cls(nodes, 'file-toolbar__folder-ground').length, 1, 'the folder contact shadow');
  for (const layer of ['file-toolbar__folder-side', 'file-toolbar__folder-body', 'file-toolbar__folder-shade', 'file-toolbar__folder-face', 'file-toolbar__folder-sheen', 'file-toolbar__folder-shine']) {
    assert.equal(cls(nodes, layer).length, 1, layer + ' present exactly once');
  }
  // Every gradient the layers reference must actually be defined, or the fill
  // resolves to nothing and the layer disappears.
  const defs = nodes.filter((n) => n.tag === 'linearGradient' || n.tag === 'radialGradient').map((n) => n.attrs.id);
  for (const id of ['fileToolbarFolderSide', 'fileToolbarFolderBody', 'fileToolbarFolderFace', 'fileToolbarFolderShade', 'fileToolbarFolderSheen']) {
    assert.ok(defs.includes(id), 'defines ' + id);
  }
});

check('both styles announce the same label — the orb is a skin, not a behaviour', async () => {
  const flat = trigger(await renderToolbar(false));
  const orbNodes = await renderToolbar(true);
  const orb = trigger(orbNodes);
  assert.equal(orb.attrs['aria-label'], flat.attrs['aria-label']);
  assert.equal(orb.attrs.title, flat.attrs.title);
  assert.equal(orb.attrs.type, 'button');
  assert.equal(orb.attrs['aria-haspopup'], flat.attrs['aria-haspopup']);
  assert.equal(cls(orbNodes, 'file-toolbar__stack')[0].attrs['aria-hidden'], 'true');
  assert.equal(cls(orbNodes, 'file-toolbar__count-echo').length, 0, 'no blurry shadow copies');
});

// ---- 3b. the count sizer -------------------------------------------------

check('both buttons show the right signed rows at a shared size', async () => {
  // The harness returns the same numstat for staged and unstaged changes.
  for (const orb of [false, true]) {
    for (const [added, deleted, texts, font] of [
      [0, 0, ['+0', '−0'], '10px'],
      [12, 3, ['+24', '−6'], '10px'],
      [12, 0, ['+24'], '13px'],
      [0, 3, ['−6'], '13px'],
      [625, 3, ['+1.3k', '−6'], '8px']
    ]) {
      const nodes = await renderToolbar(orb, added, deleted);
      const stats = cls(nodes, 'file-toolbar__git-stats')[0];
      const rows = stats.children.filter(Boolean);
      assert.deepEqual(rows.map(({ children: [sign, value] }) => sign.children[0] + value), texts);
      assert.equal(stats.attrs.style.fontSize, font);
      assert.equal(trigger(nodes).attrs['aria-label'], `File tools. ${added * 2} lines added, ${deleted * 2} lines deleted`);
    }
  }
});

check('every step clears the folder on BOTH axes', () => {
  const plate = {
    w: Number(component.match(/const FOLDER_W = (\d+);/)[1]),
    h: Number(component.match(/const FOLDER_H = (\d+);/)[1])
  };
  const cssPlate = css.match(/\.file-toolbar--orb \.file-toolbar__plate \{([^}]*)\}/);
  assert.ok(cssPlate, 'found the plate rule');
  const CSS_PLATE_W = Number(cssPlate[1].match(/width:\s*(\d+(?:\.\d+)?)px/)[1]);
  const CSS_PLATE_H = Number(cssPlate[1].match(/height:\s*(\d+(?:\.\d+)?)px/)[1]);
  assert.equal(CSS_PLATE_W, plate.w);
  assert.equal(CSS_PLATE_H, plate.h);
  // Subtract the folder tab and rim vertically, rim and row padding horizontally.
  for (const single of [true, false]) {
    for (const length of [2, 3, 4, 5]) {
      const size = parseFloat(countFont(length, single));
      assert.ok(size >= 8);
      assert.ok(length * 0.6 * size <= plate.w - 4);
      assert.ok((single ? 1 : 2) * size <= plate.h - 4);
    }
  }
});


// ---- 4. the CSS invariants ---------------------------------------------
const css = read('frontend/src/chat-composer.css');
const component = read('frontend/src/components/chat/FileToolbar.jsx');

check('every orb gradient fill out-specifies the flat folder rule', () => {
  // The flat rule is `.file-toolbar__folder > svg path` = (0,1,2). Each orb
  // fill rule must be at least (0,2,1) to win, which means the orb class.
  // Rules are scanned as balanced `selector { declarations }` pairs, so a
  // nested at-rule or a preceding rule cannot bleed into the match.
  const offenders = [];
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1].trim().split('\n').pop().trim();
    if (!/fill:\s*url\(#/.test(rule[2])) continue;
    if (!/^\.file-toolbar--orb\b/.test(selector)) offenders.push(selector);
  }
  assert.deepEqual(offenders, [], 'gradient fills without the orb prefix: ' + offenders.join(' | '));
});

check('the orb paint is scoped to the orb class', () => {
// Nothing in the orb block may leak onto the flat button.
assert.match(css, /\.file-toolbar--orb \.file-toolbar__trigger::before \{/, 'sphere is variant-scoped');
assert.match(css, /\.file-toolbar--orb \.file-toolbar__stack \{/, 'orbit is variant-scoped');
assert.match(css, /\.file-toolbar--orb \.file-toolbar__plate \{/, 'slab is variant-scoped');
});
check('the pictogram fits inside the painted sphere, with glass left over', () => {
// The button is 44px with the flat trigger's 2px inset, so the painted
// sphere is 40px. The stack is chevron + folder + chevron; the folder is the
// widest thing and the six stacked SVG copies all share its box.
const CHEV = 2;   // the stack's 1px flex gap, twice
const chevronW = Number(component.match(/const CHEVRON_W = (\d+);/)[1]);
const chevronH = Number(component.match(/const CHEVRON_H = (\d+);/)[1]);
const folderW = Number(component.match(/const FOLDER_W = (\d+);/)[1]);
const folderH = Number(component.match(/const FOLDER_H = (\d+);/)[1]);
const SPHERE = 44 - 2 * 2;
const stackW = Math.max(chevronW, folderW);
const stackH = chevronH * 2 + folderH + CHEV;
assert.ok(stackW <= SPHERE * 0.70,
'stack width ' + stackW + 'px is ' + (100 * stackW / SPHERE).toFixed(0) + '% of the ' + SPHERE + 'px sphere; over 70% there is no glass left around the artwork');
assert.ok(stackH <= SPHERE * 0.85,
'stack height ' + stackH + 'px is ' + (100 * stackH / SPHERE).toFixed(0) + '% of the ' + SPHERE + 'px sphere; over 85% the chevrons reach the rim');
// And the plate the counts are laid out on has to be the folder's box, or the
// sizer's budgets (computed from FOLDER_W/H) describe the wrong rectangle.
// That equality is asserted in the sizer check above.
assert.ok(folderW >= 16, 'the folder must stay wide enough for a legible count');
});

check('only the highlights animate, so the pictogram stays crisp', () => {
  const motionStart = css.indexOf('@media (prefers-reduced-motion: no-preference)');
  assert.ok(motionStart > -1, 'a no-preference block exists');
  const motionBlock = css.slice(motionStart);
  for (const name of ['file-orb-sheen', 'file-orb-folder-sheen']) {
    const at = css.indexOf('@keyframes ' + name);
    assert.ok(at > motionStart, name + ' is inside the no-preference block');
  }
  assert.doesNotMatch(motionBlock, /@keyframes file-orb-(tilt|float)/, 'the glyph does not orbit between pixels');
  assert.doesNotMatch(motionBlock, /\.file-toolbar--orb \.file-toolbar__(stack|plate)\s*\{[^}]*animation:/, 'the stack and plate stay still');
});

check('the pictogram is front-on and pixel-aligned', () => {
  const stack = css.match(/\.file-toolbar--orb \.file-toolbar__stack \{([^}]*)\}/);
  const plate = css.match(/\.file-toolbar--orb \.file-toolbar__plate \{([^}]*)\}/);
  assert.ok(stack && plate, 'the stack and plate rules exist');
  assert.match(stack[1], /transform:\s*translateZ\(0\)/, 'the stack gets a compositing layer without rotation');
  assert.match(plate[1], /transform:\s*translateZ\(0\)/, 'the folder stays front-on');
  assert.doesNotMatch(stack[1] + plate[1], /perspective|rotate|scale/, 'no subpixel transform softens the glyph');
});

// ---- 5. the orb reads as glass, not as a shaded disc ---------------------
// Four things carry the reference's look, and each one is a place the render
// can silently regress to the flat-looking button it replaced. They are
// asserted as *relationships* between the declared tones rather than as
// literal hex values, so the palette can still be tuned.
const LIGHTNESS = (hex) => {
  const m = String(hex).match(/^#([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
};
const gradientStops = (from, to) => {
  const a = component.indexOf("'" + from + "'");
  const b = component.indexOf("'" + to + "'");
  if (a < 0 || b <= a) return [];
  return [...component.slice(a, b).matchAll(/'stop-color':\s*'(#[0-9a-f]{6})'/gi)].map((m) => m[1]);
};

check('the chevrons are drawn as a bevelled solid, not one currentColor path', async () => {
  // The bar crosses the ball's own sheen, where a bare `currentColor` bar
  // (--fg-soft, a grey) measured under 1.4:1 and disappeared. The orb must
  // therefore emit a white face *and* a dark side copy per chevron, while the
  // flat variant keeps exactly the single path it always had.
  const orbNodes = await renderToolbar(true);
  const flatNodes = await renderToolbar(false);
  assert.equal(cls(orbNodes, 'file-toolbar__chevron').length, 2, 'one SVG per chevron');
  assert.equal(cls(orbNodes, 'file-toolbar__chevron--up').length, 1, 'the up bar is addressable');
  assert.equal(cls(orbNodes, 'file-toolbar__chevron--down').length, 1, 'the down bar is addressable');
  assert.equal(cls(orbNodes, 'file-toolbar__chevron-face').length, 2, 'a lit face per bar');
  assert.equal(cls(orbNodes, 'file-toolbar__chevron-side').length, 2, 'a dark side per bar');
  assert.equal(cls(flatNodes, 'file-toolbar__chevron').length, 0, 'the flat button is untouched');
  assert.equal(cls(flatNodes, 'file-toolbar__chevron-face').length, 0, 'the flat button sheds no skin');
  // The face must not be left to inherit: it is the only thing that makes the
  // bar visible over the lit half of the sphere.
  assert.match(css, /\.file-toolbar--orb \.file-toolbar__chevron-face \{[^}]*fill:\s*#(?:ffffff|e8f2ff)/, 'the bar face is near-white');
  assert.match(css, /\.file-toolbar--orb \.file-toolbar__chevron-side \{[^}]*fill:\s*rgba\(/, 'the bar side is a dark tone');
});

check('the folder is the only painted centre object', () => {
  // The reference has one broad folder silhouette, not a folder floating on a
  // second rounded rectangle. Keep the plate for 3D positioning, but require
  // its face to stay transparent and shadowless.
  const tileRule = css.match(/\.file-toolbar--orb \.file-toolbar__plate-face \{([^}]*)\}/);
  assert.ok(tileRule, 'found the plate-face rule');
  assert.match(tileRule[1], /background:\s*transparent;/, 'the plate does not paint a second card');
  assert.match(tileRule[1], /box-shadow:\s*none;/, 'the plate has no rectangular edge');
  assert.match(component, /\['face', h\('path', \{ d: FOLDER_PATH \}\)\]/, 'the visible folder uses the shared silhouette');

  const faceStops = gradientStops('fileToolbarFolderFace', 'fileToolbarFolderShade').map(LIGHTNESS).filter((n) => n !== null);
  assert.ok(faceStops.length >= 4, 'the face is a five-stop ramp');
  assert.ok(Math.max(...faceStops) > 0.9, 'the face is near-white at the top');
});

check('the folder stays visible, with contrasting digits and sign stickers', () => {
  const chan = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return 0.2126 * chan((n >> 16) & 255) + 0.7152 * chan((n >> 8) & 255) + 0.0722 * chan(n & 255);
  };
  const contrast = (a, b) => {
    const la = lum(a); const lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  for (const name of ['additions', 'deletions']) {
    const rule = css.split(`.file-toolbar__git-${name} {`).pop().split('}')[0];
    const ink = rule.match(/color:\s*(#[0-9a-f]{6})/i)[1];
    assert.doesNotMatch(rule, /background/);
    const sticker = rule.match(/--sticker:\s*(#[0-9a-f]{6})/i)[1];
    assert.ok(contrast('#ffffff', sticker) >= 4.5, `${name} sign`);
    const folder = read('frontend/src/base.css').match(/--fg:\s*(#[0-9a-f]{6})/i)[1];
    assert.ok(contrast(ink, folder) >= 6, `${name} on flat folder`);
    for (const stop of gradientStops('fileToolbarFolderFace', 'fileToolbarFolderShade')) {
    assert.ok(contrast(ink, stop) >= 4.5, `${name} on glass ${stop}`);
    }
  }
});

// Run them in order; the first failure rejects and stops the file.
for (const run of checks) await run();
console.log('\ntest-file-orb: OK (' + pass + ' checks)');
