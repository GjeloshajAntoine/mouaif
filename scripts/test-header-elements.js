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
vm.runInContext(mod + '\nmodule.exports = {\n  HEADER_ELEMENTS, HEADER_ELEMENT_MAP, DEFAULT_HEADER_LAYOUT,\n  cloneLayout, normalizeHeaderLayout, moveHeaderElement,\n  elementVariant, elementVariantLabel, nextElementVariant, isDefaultHeaderLayout\n};\n', sandbox);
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
