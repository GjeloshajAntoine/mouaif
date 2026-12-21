'use strict';

// The chat header's addable elements and their variants.
//
// The header's long-press panel lets the user add an element with one tap
// (＋ on a tray chip) instead of dragging it, and switch an element's shape
// with the chip's variant button. Both are pure layout operations, so they are
// tested here without a browser:
//
//   * headerLayout.js stays loadable on its own (no DOM, no imports), which is
//     what lets the mockup and the chat view share it;
//   * the new element (trace) is tray-only by default — an old saved layout
//     gains it too, without reordering anything the user already placed;
//   * adding one through moveHeaderElement puts it in its preferred row, and a
//     required element still cannot be removed;
//   * a variant survives a save/load round trip, rejects an unknown value, and
//     a reset returns every element to its default shape.
//
// Run: node scripts/test-header-elements.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'frontend', 'src', 'components', 'chat', 'headerLayout.js');
const code = fs.readFileSync(SRC, 'utf8');

// No imports and no `localStorage` use at module scope: the module must be
// evaluable in a bare context, exactly as the mockup scripts load it.
assert.ok(/export /.test(code), 'headerLayout.js should still be an ES module');

const mod = code
  .replace(/^export const /gm, 'const ')
  .replace(/^export function /gm, 'function ');
const sandbox = { module: { exports: {} }, console };
sandbox.exports = sandbox.module.exports;
vm.createContext(sandbox);
vm.runInContext(mod + '\nmodule.exports = {\n  HEADER_ELEMENTS, HEADER_ELEMENT_MAP, DEFAULT_HEADER_LAYOUT,\n  cloneLayout, normalizeHeaderLayout, moveHeaderElement, headerDropTarget,\n  availableHeaderStacks, elementVariant, elementVariantLabel, nextElementVariant, isDefaultHeaderLayout\n};\n', sandbox);
const H = sandbox.module.exports;

// ---- the new element is declared and tray-only by default ----------------
for (const id of ['trace']) {
  const meta = H.HEADER_ELEMENT_MAP[id];
  assert.ok(meta, id + ' should be a declared header element');
  assert.strictEqual(meta.required, false, id + ' must stay optional');
  assert.strictEqual(meta.defaultHidden, true, id + ' should start in the tray');
  assert.ok(Array.isArray(meta.variants) && meta.variants.length >= 2, id + ' should offer variants');
  assert.ok(H.DEFAULT_HEADER_LAYOUT.hidden.includes(id), id + ' should be in the default tray');
  assert.ok(!H.DEFAULT_HEADER_LAYOUT.top.includes(id), id + ' should not be in the default header');
  assert.ok(!H.DEFAULT_HEADER_LAYOUT.model.includes(id), id + ' should not be in the default model row');
}

// ---- an old saved layout (no new ids, no variants) is upgraded in place ----
const legacy = { top: ['title', 'tools'], model: ['model'], hidden: ['usage', 'settings', 'thinking'] };
const upgraded = H.normalizeHeaderLayout(legacy);
assert.deepStrictEqual(Array.from(upgraded.top), ['title', 'tools'], 'existing order is preserved');
assert.deepStrictEqual(Array.from(upgraded.model), ['model'], 'existing model row is preserved');
for (const id of ['trace']) {
  assert.ok(upgraded.hidden.includes(id), id + ' is appended to the tray, not the header');
}
assert.strictEqual(upgraded.variants.trace, 'label', 'the trace switch defaults to a label');

// ---- every element appears exactly once after normalisation --------------
const all = [].concat(upgraded.top, upgraded.model, upgraded.hidden);
assert.strictEqual(all.length, H.HEADER_ELEMENTS.length, 'each element appears once');
assert.strictEqual(new Set(all).size, H.HEADER_ELEMENTS.length, 'no duplicates');

// ---- the tray's ＋ adds into the element's preferred row -----------------
function add(layout, id) {
  const meta = H.HEADER_ELEMENT_MAP[id];
  return H.moveHeaderElement(layout, id, meta.defaultRow === 'model' ? 'model' : 'top');
}

let layout = H.normalizeHeaderLayout(H.DEFAULT_HEADER_LAYOUT);
layout = add(layout, 'trace');
assert.ok(layout.model.includes('trace'), 'the trace switch lands in the second row');
assert.ok(!layout.hidden.includes('trace'), 'and leaves the tray');
assert.strictEqual(layout.model[layout.model.length - 1], 'trace', 'appended, not inserted');
layout = add(layout, 'title');
assert.ok(layout.top.includes('title') && !layout.hidden.includes('title'), 'adding a placed element is a no-op move');

// A required element still cannot be hidden by any path.
const forced = H.moveHeaderElement(layout, 'title', 'hidden');
assert.ok(forced.top.includes('title'), 'a required element cannot be hidden');
assert.ok(!forced.hidden.includes('title'), 'and does not appear in the tray');

// ---- hit testing uses the visual line and the original slot indices ----
const rect = (left, top, right, bottom) => ({ left, top, right, bottom });
const zones = [
  { zone: 'top', rect: rect(8, 0, 352, 104), slots: [
    rect(64, 4, 200, 48), rect(208, 4, 348, 48),
    rect(12, 56, 56, 100), rect(64, 56, 108, 100),
  ] },
  { zone: 'model', rect: rect(8, 112, 352, 164), slots: [
    rect(40, 116, 204, 160), rect(212, 116, 322, 160),
  ] },
  { zone: 'hidden', rect: rect(8, 220, 352, 272), slots: [] },
];
const target = (x, y, id = 'trace') => H.headerDropTarget(zones, x, y, id);
assert.strictEqual(target(24, 113).zone, 'model', 'second row owns its upper edge');
assert.strictEqual(target(150, 108), null, 'gap between rows cancels');
assert.strictEqual(target(180, 300), null, 'outside release cancels');
assert.strictEqual(target(160, 240, 'title'), null, 'no tray preview for a required control');
assert.strictEqual(target(160, 240, 'tools').index, 0, 'empty tray accepts optional controls');
assert.strictEqual(target(18, 60).index, 2, 'start of the wrapped line');
assert.strictEqual(target(300, 75).index, 4, 'end of the wrapped line');
const drop = target(98, 76, 'settings');
assert.strictEqual(drop.marker.left, '110px', 'marker follows the last icon');
assert.deepStrictEqual(Array.from(H.moveHeaderElement(H.DEFAULT_HEADER_LAYOUT, 'settings', drop.zone, drop.index).top),
  ['title', 'usage', 'tools', 'settings'], 'moving forward skips the source once');
const back = target(15, 80, 'tools');
assert.deepStrictEqual(Array.from(H.moveHeaderElement(H.DEFAULT_HEADER_LAYOUT, 'tools', back.zone, back.index).top),
  ['title', 'usage', 'tools', 'settings'], 'moving backward inserts before the target');

// A compact title/usage column stays intact when the editor opens.
const compact = [{ zone: 'top', rect: rect(8, 0, 352, 104), slots: [
  { ...rect(60, 4, 246, 48), id: 'title', stacked: true },
  { ...rect(60, 56, 246, 100), id: 'usage', stacked: true },
  { ...rect(254, 4, 298, 48), id: 'settings' },
  { ...rect(306, 4, 350, 48), id: 'tools' },
] }];
assert.strictEqual(H.headerDropTarget(compact, 276, 26, 'tools').index, 2, 'centre drop moves tools before settings');
assert.strictEqual(H.headerDropTarget(compact, 328, 26, 'settings').index, 4, 'centre drop moves settings after tools');
assert.strictEqual(H.headerDropTarget(compact, 320, 60, 'trace').index, 3, 'below an icon still favours the nearby icon');
const between = H.headerDropTarget(compact, 70, 44, 'trace');
assert.strictEqual(between.index, 1, 'drop between stacked controls');
assert.strictEqual(between.marker.width, '186px', 'horizontal insertion marker spans the column');
assert.strictEqual(H.headerDropTarget(compact, 276, 26, 'settings').marker, null, 'no insertion marker on a no-op self drop');
assert.strictEqual(H.headerDropTarget(compact, 345, 26, 'trace').marker.left, '349px', 'right-edge marker stays clamped inside the row');

// The lower icon belongs to the top row even where it extends beside the picker.
const rail = [
  { zone: 'top', rect: rect(8, 0, 352, 64), slots: [
    { ...rect(56, 0, 304, 44), id: 'title', stacked: true },
    { ...rect(56, 44, 304, 64), id: 'usage', stacked: true },
    { ...rect(308, 0, 352, 44), id: 'settings', stacked: true },
    { ...rect(308, 44, 352, 88), id: 'tools', stacked: true },
  ] },
  { zone: 'model', rect: rect(8, 66, 352, 110), slots: [
    { ...rect(56, 66, 180, 110), id: 'model' },
    { ...rect(186, 66, 304, 110), id: 'thinking' },
  ] },
];
const lowerIcon = H.headerDropTarget(rail, 330, 78, 'settings');
assert.strictEqual(lowerIcon.zone, 'top');
assert.strictEqual(lowerIcon.index, 4);
assert.strictEqual(H.headerDropTarget(rail, 330, 37, 'tools').index, 2);
assert.strictEqual(H.headerDropTarget(rail, 197, 88, 'model').index, 2);
assert.strictEqual(H.headerDropTarget(rail, 171, 88, 'thinking').index, 0);

// Independent controls are the default; old saves retain their grouping.
assert.deepStrictEqual({ ...H.DEFAULT_HEADER_LAYOUT.stacks }, { title: false, icons: false });
const old = H.normalizeHeaderLayout({ top: ['title', 'usage', 'tools', 'settings'] });
assert.ok(old.stacks.title && old.stacks.icons);
const split = H.normalizeHeaderLayout({ ...H.DEFAULT_HEADER_LAYOUT, stacks: { title: false, icons: true } });
assert.ok(!H.isDefaultHeaderLayout(split), 'Reset is available even when only stacking changed');
assert.ok(!H.normalizeHeaderLayout(JSON.parse(JSON.stringify(split))).stacks.title);
const away = H.moveHeaderElement(old, 'tools', 'model', 0);
const backInRow = H.moveHeaderElement(away, 'tools', 'top', 2);
assert.ok(backInRow.stacks.title && !backInRow.stacks.icons, 'returning an icon does not recreate its old stack');
const inserted = H.moveHeaderElement(old, 'trace', 'top', 1);
const removed = H.moveHeaderElement(inserted, 'trace', 'hidden');
assert.ok(!removed.stacks.title && removed.stacks.icons, 'removing a separator cannot recreate a stack');
assert.ok(old.stacks.title && old.stacks.icons, 'moving does not mutate the source');

// Stack controls only pair actual neighbours; explicit splits survive reloads.
assert.deepStrictEqual({ ...H.availableHeaderStacks(['title', 'trace', 'usage', 'settings', 'tools']) },
  { title: false, icons: true }, 'a separator prevents only the title stack');
assert.deepStrictEqual({ ...H.availableHeaderStacks(['title', 'usage', 'settings', 'trace', 'tools']) },
  { title: true, icons: false }, 'a separator prevents only the icon stack');
assert.ok(!H.normalizeHeaderLayout({ ...split, stacks: { title: false, icons: true } }).stacks.title,
  'an explicit split survives normalization');
const restacked = H.normalizeHeaderLayout({ ...split, stacks: { title: true, icons: true } });
assert.ok(restacked.stacks.icons, 'the stack action can restore adjacent icons');
assert.ok(!H.normalizeHeaderLayout({ ...restacked, top: ['title', 'usage', 'settings', 'trace', 'tools'] }).stacks.icons,
  'moving an element away clears an unavailable stack');

// ---- variants: cycle, validate, round trip, reset -----------------------
let v = H.normalizeHeaderLayout(H.DEFAULT_HEADER_LAYOUT);
assert.strictEqual(H.elementVariant(v, 'trace'), 'label', 'default variant');
assert.strictEqual(H.elementVariantLabel('trace', 'icon'), 'Dot only', 'variant label is human');

v = H.nextElementVariant(v, 'trace');
assert.strictEqual(H.elementVariant(v, 'trace'), 'icon', 'one tap walks to the next shape');
v = H.nextElementVariant(v, 'trace');
assert.strictEqual(H.elementVariant(v, 'trace'), 'label', 'and cycles back');

// An unknown or removed variant falls back instead of rendering nothing.
const bogus = H.normalizeHeaderLayout(Object.assign({}, H.DEFAULT_HEADER_LAYOUT, { variants: { trace: 'nope' } }));
assert.strictEqual(H.elementVariant(bogus, 'trace'), 'label', 'an unknown variant falls back to the default');

// The variant survives the stored-JSON round trip the app actually performs.
const saved = JSON.parse(JSON.stringify(v));
const reloaded = H.normalizeHeaderLayout(saved);
assert.strictEqual(H.elementVariant(reloaded, 'trace'), H.elementVariant(v, 'trace'), 'variant survives a save/load round trip');

// An element without variants ignores the cycle.
assert.strictEqual(H.nextElementVariant(reloaded, 'title'), reloaded, 'an element with no variants is unchanged');
assert.strictEqual(H.elementVariant(reloaded, 'title'), '', 'and reports no variant');

// Reset: the default layout is "default" even after a variant change, and a
// changed variant alone makes the layout non-default (so Reset is enabled).
assert.ok(H.isDefaultHeaderLayout(H.DEFAULT_HEADER_LAYOUT), 'the default layout reports itself as default');
const changedVariant = H.nextElementVariant(H.normalizeHeaderLayout(H.DEFAULT_HEADER_LAYOUT), 'trace');
assert.ok(!H.isDefaultHeaderLayout(changedVariant), 'a different variant is not the default layout');
assert.ok(H.isDefaultHeaderLayout(H.cloneLayout(H.DEFAULT_HEADER_LAYOUT)), 'a clone of the default is default');

// isDefaultHeaderLayout must not mutate its input.
const before = JSON.stringify(H.DEFAULT_HEADER_LAYOUT);
H.isDefaultHeaderLayout(changedVariant);
assert.strictEqual(JSON.stringify(H.DEFAULT_HEADER_LAYOUT), before, 'the default layout is not mutated');

// ---- the tray chip surfaces every element it can hold -------------------
for (const id of H.DEFAULT_HEADER_LAYOUT.hidden) {
  assert.ok(H.HEADER_ELEMENT_MAP[id], 'every hidden id has metadata (the chip renders from it)');
  assert.ok(typeof H.HEADER_ELEMENT_MAP[id].label === 'string' && H.HEADER_ELEMENT_MAP[id].label.length > 0, id + ' has a chip label');
}

console.log('header elements: ok');
