'use strict';

// Inspector value kinds — classification, conversions and contextual helpers.
// Keep the full conversion model covered independently of which controls the
// UI offers. The edit sheet and inline editor share ValueHelpers; measured
// conversions belong to the Applied styles controls, not the sheet selector.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const strip = (src) => src.replace(/^import .*;$/gm, '').replace(/^export /gm, '');

const source = strip(read('frontend/src/components/inspector/valueKinds.js'));
const stylesSource = read('frontend/src/components/inspector/StylesPanel.jsx');

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed++; console.log('  ok   - ' + name); }
  else { failed++; console.log('  FAIL - ' + name + (detail ? '  -- ' + detail : '')); }
}

const ctx = vm.createContext({});
vm.runInContext(source + '\n;globalThis.VK = { UNITS, KIND_LABEL, keywordsFor, classify, kindsFor, convert, alternatives, unitOptions, propertyFamily, formatNumber, percentBase, seedValue };\n', ctx);
const VK = ctx.VK;

// A normal context: 16 px root, 18 px parent font (so em/rem conversions have a
// real base rather than a guess).
const CTX = { rootFontSize: 16, parentFontSize: 18, fontSize: 18 };

// ---- classification ----------------------------------------------------

check('the module loads', !!VK && typeof VK.classify === 'function');

const CASES = [
  ['padding', '14px', 'length', 14, 'px'],
  ['padding', '0.875rem', 'length', 0.875, 'rem'],
  ['padding', '50%', 'percent', 50, '%'],
  ['opacity', '0.5', 'number', 0.5, ''],
  ['opacity', '50%', 'percent', 50, '%'],
  ['z-index', '3', 'number', 3, ''],
  ['padding', '0', 'length', 0, 'px'],
  ['line-height', '0', 'number', 0, ''],
  ['width', '100vw', 'length', 100, 'vw'],
  ['transition-duration', '180ms', 'time', 180, 'ms'],
  ['transition-duration', '0.18s', 'time', 0.18, 's'],
  ['rotate', '12deg', 'angle', 12, 'deg'],
  ['transform', '0.5turn', 'angle', 0.5, 'turn'],
  ['color', '#1c2333', 'color', null, null],
  ['color', 'rgb(28, 35, 51)', 'color', null, null],
  ['background-color', 'transparent', 'color', null, null],
  ['color', 'currentcolor', 'color', null, null],
  ['display', 'flex', 'keyword', null, null],
  ['padding', 'inherit', 'keyword', null, null],
  ['--space-card', '14px', 'length', 14, 'px'],   // a token is typed by what it holds
  ['width', 'var(--w)', 'custom', null, null],
  ['width', 'calc(100% - 2px)', 'expression', null, null],
  ['background-image', 'url(hero.png)', 'unknown', null, null]
];
for (const [prop, value, kind, number, unit] of CASES) {
  const got = VK.classify(prop, value);
  check('classify ' + prop + ': ' + value + ' is ' + kind,
    got.kind === kind, got.kind);
  if (number !== null) {
    check('  … with its number', got.number === number, String(got.number));
  }
  if (unit !== null) {
    check('  … with its unit', got.unit === unit, String(got.unit));
  }
}

// The family classification, including the suffix heuristics CSS itself uses.
check('border-top-width is a length', VK.propertyFamily('border-top-width') === 'length');
check('background-color is a colour', VK.propertyFamily('background-color') === 'color');
check('transition-delay is a time', VK.propertyFamily('transition-delay') === 'time');
check('z-index is a number', VK.propertyFamily('z-index') === 'number');
check('a custom property is custom', VK.propertyFamily('--brand') === 'custom');
check('display has no numeric family', VK.propertyFamily('display') === 'keyword-only');
check('an unknown property is unknown', VK.propertyFamily('will-change') === 'unknown');

// A longhand inherits its shorthand's family. This is not a nicety: the rows the
// Styles panel lists ARE longhands (the CSSOM stores `padding: 10px` as the four
// sides), so before this a row's value page offered the Keyword form and nothing
// else — no unit chips and no numeric controls on the sheet the user opened by
// tapping the property they had just changed.
check('padding-top is a length', VK.propertyFamily('padding-top') === 'length');
check('padding-left is a length', VK.propertyFamily('padding-left') === 'length');
check('margin-right is a length', VK.propertyFamily('margin-right') === 'length');
check('inset-block-start is a length', VK.propertyFamily('inset-block-start') === 'length');
check('margin-inline-start is a length', VK.propertyFamily('margin-inline-start') === 'length');
check('border-top-left-radius is a length', VK.propertyFamily('border-top-left-radius') === 'length');
check('border-bottom-right-radius is a length', VK.propertyFamily('border-bottom-right-radius') === 'length');
check('border-top-width stays a length', VK.propertyFamily('border-top-width') === 'length');
check('row-gap and column-gap stay lengths',
  VK.propertyFamily('row-gap') === 'length' && VK.propertyFamily('column-gap') === 'length');
check('a longhand of a colour shorthand is a colour',
  VK.propertyFamily('border-top-color') === 'color');
check('a longhand of a time property is a time',
  VK.propertyFamily('transition-delay') === 'time' && VK.propertyFamily('animation-duration') === 'time');
check('the side scan does not invent a family, nor steal one from a keyword set',
  VK.propertyFamily('will-change') === 'unknown' && VK.propertyFamily('text-align') === 'keyword-only');
check('a side-named property alone is not stripped',
  VK.propertyFamily('top') === 'length' && VK.propertyFamily('left') === 'length');
check('the family is what gives the switch its segments',
  VK.kindsFor('padding-top').includes('length') && VK.kindsFor('margin-top').includes('number'));
check('and what gives the unit cycle',
  VK.unitOptions('padding-top', '24px', CTX).map((u) => u.unit).join(',') === 'px,rem,em');
check('a side-suffixed longhand converts px ⇄ rem like its shorthand',
  (VK.unitOptions('padding-top', '24px', CTX).find((u) => u.unit === 'rem') || {}).value === '1.5rem');

// ---- the kinds offered per property ------------------------------------

check('a padding offers length, percent, number, keyword',
  VK.kindsFor('padding').join(',') === 'length,percent,number,keyword', VK.kindsFor('padding').join(','));
check('an opacity offers number, percent, keyword',
  VK.kindsFor('opacity').join(',') === 'number,percent,keyword', VK.kindsFor('opacity').join(','));
check('a z-index has no percent form (a percentage is not a stacking order)',
  !VK.kindsFor('z-index').includes('percent'));
check('a colour offers colour and keyword', VK.kindsFor('color').join(',') === 'color,keyword');
check('a duration offers time and keyword', VK.kindsFor('transition-duration').join(',') === 'time,keyword');
check('a display offers only keyword', VK.kindsFor('display').join(',') === 'keyword');
check('the current kind is always among the offered kinds',
  VK.kindsFor('padding').includes(VK.classify('padding', '14px').kind));
// A custom property is typed by the value it holds: `--space-card: 14px` gets
// the length switch, which is what makes the control useful for design tokens.
check('a token holding a length gets the length switch',
  VK.kindsFor('--space-card', '14px').join(',') === 'length,keyword',
  VK.kindsFor('--space-card', '14px').join(','));
check('a token is classified by its literal, with the flag alongside',
  VK.classify('--space-card', '14px').kind === 'length'
  && VK.classify('--space-card', '14px').customProperty === true);
check('a token with no value offers only the raw form',
  VK.kindsFor('--space-card', '').join(',') === 'custom');
check('var() as a value is the custom kind', VK.classify('width', 'var(--w)').kind === 'custom');
check('a token switch offers its own kind and the keyword form',
  VK.alternatives('--space-card', '14px', CTX).map((a) => a.kind).join(',') === 'length,keyword');

// ---- conversions: the lossless ones ------------------------------------

// Unit cycling is a separate control from the kind switch: the kind switch
// changes what the value *is*, the unit control rewrites the same value in
// another unit of the same kind.
{
  const units = VK.unitOptions('padding', '16px', CTX);
  check('a length offers its units', units.map((u) => u.unit).join(',') === 'px,rem,em', units.map((u) => u.unit).join(','));
  const px = units.find((u) => u.unit === 'px');
  check('the current unit is flagged', px.current === true);
  const rem = units.find((u) => u.unit === 'rem');
  check('16px rewrites as 1rem with a 16px root', rem.ok && rem.value === '1rem', JSON.stringify(rem));
  check('the unit rewrite is lossless', rem.lossless === true);
  check('it names the base it used', /of 16px/.test(rem.note || ''), rem.note);
  const em = units.find((u) => u.unit === 'em');
  check('and as em with the parent font size', em.ok && em.value === '0.8889em', JSON.stringify(em));
  const noCtx = VK.unitOptions('padding', '16px', {}).find((u) => u.unit === 'rem');
  check('a unit that needs a base it does not have is refused with a reason',
    noCtx.ok === false && /base font size/.test(noCtx.reason), JSON.stringify(noCtx));
  const fromRem = VK.unitOptions('padding', '1rem', CTX).find((u) => u.unit === 'px');
  check('rem resolves back to px', fromRem.ok && fromRem.value === '16px', JSON.stringify(fromRem));
  check('a keyword has no unit cycle', VK.unitOptions('padding', 'inherit', CTX).length === 0);
  check('a colour has no unit cycle', VK.unitOptions('color', '#fff', CTX).length === 0);
  const times = VK.unitOptions('transition-duration', '180ms', CTX);
  check('a time offers ms and s', times.map((u) => u.unit).join(',') === 'ms,s');
  check('ms rewrites as s', times.find((u) => u.unit === 's').value === '0.18s');
  const angles = VK.unitOptions('rotate', '180deg', CTX);
  check('an angle offers deg, turn and rad',
    angles.map((u) => u.unit).join(',') === 'deg,turn,rad', angles.map((u) => u.unit).join(','));
  check('degrees rewrite as turns', angles.find((u) => u.unit === 'turn').value === '0.5turn');
}
{
  const r = VK.convert('opacity', '1', 'percent', CTX);
  check('opacity 1 -> 100% is offered', r.ok && r.value === '100%', JSON.stringify(r));
  check('opacity number -> percent is lossless', r.lossless === true);
  check('it says the value is the same', /same value/.test(r.note || ''), r.note);
  const back = VK.convert('opacity', '100%', 'number', CTX);
  check('and back again', back.ok && back.value === '1', JSON.stringify(back));
}
{
  const r = VK.convert('font-size', '50%', 'length', CTX);
  check('font-size 50% -> px uses the parent font size', r.ok && r.value === '9px', JSON.stringify(r));
  check('a percent -> length conversion is lossless', r.lossless === true);
  check('it names the base', /of 18px/.test(r.note || ''), r.note);
  const back = VK.convert('font-size', '9px', 'percent', CTX);
  check('font-size px -> percent round-trips', back.ok && back.value === '50%', JSON.stringify(back));
}
{
  // A same-kind request is a no-op: the kind did not change, so there is
  // nothing to convert (unit rewriting is unitOptions' job).
  const same = VK.convert('transition-duration', '180ms', 'time', CTX);
  check('a same-kind conversion is a no-op', same.ok === true && same.same === true && same.value === '180ms', JSON.stringify(same));
}

// ---- conversions that cannot be done honestly --------------------------

{
  // A percentage of padding is relative to the containing block's width, which
  // the inspector does not read: guessing 16px here would be inventing a number.
  const r = VK.convert('padding', '14px', 'percent', CTX);
  check('padding px -> % is refused rather than guessed', r.ok === false, JSON.stringify(r));
  check('and the refusal explains what is missing',
    /base size/.test(r.reason || ''), r.reason);
}
check('a z-index has no percent conversion to offer',
  VK.convert('z-index', '3', 'percent', CTX).ok === false);
check('a same-kind length conversion needs no context (it is a no-op)',
  VK.convert('padding', '1rem', 'length', {}).same === true);

// ---- conversions that discard, and say so ------------------------------

{
  const r = VK.convert('padding', '14', 'length', CTX);
  check('a bare number can be written as px', r.ok && r.value === '14px', JSON.stringify(r));
  check('but it is flagged as lossy (the unit changes the meaning)', r.lossless === false);
  check('and the discarded value is named', r.discarded === '14', r.discarded);
  check('the note explains what changed', /different meaning/.test(r.note || ''), r.note);
}
{
  const zero = VK.convert('padding', '0', 'number', CTX);
  check('zero needs no unit, so 0px -> 0 is lossless', zero.ok && zero.lossless === true, JSON.stringify(zero));
  check('and it says so', /needs no unit/.test(zero.note || ''), zero.note);
}
{
  const r = VK.convert('padding', '14px', 'keyword', CTX);
  check('switching to a keyword is offered', r.ok === true, JSON.stringify(r));
  check('a keyword switch is lossy', r.lossless === false);
  check('the discarded value is named', r.discarded === '14px', r.discarded);
  check('and it says the old value stays undoable', /undoable/.test(r.note || ''), r.note);
}
{
  const same = VK.convert('padding', '14px', 'length', CTX);
  const noop = VK.convert('padding', '14px', 'length', {});
  check('a same-kind conversion with no context still succeeds as a rewrite', same.ok === true);
  check('a conversion to the same kind is flagged', noop.same === true || noop.ok === true);
}

// ---- alternatives: what the switch renders -----------------------------

{
  const alts = VK.alternatives('opacity', '0.5', CTX);
  check('one entry per applicable kind', alts.length === VK.kindsFor('opacity').length, String(alts.length));
  check('the current kind is flagged',
    alts.filter((a) => a.isCurrent).length === 1 && alts.find((a) => a.isCurrent).kind === 'number');
  check('every entry is labelled', alts.every((a) => a.label && a.label.length > 1));
  const percent = alts.find((a) => a.kind === 'percent');
  check('the percent alternative carries the converted value', percent.value === '50%', percent.value);
  check('a lossless alternative is flagged lossless', percent.lossless === true);
  const keyword = alts.find((a) => a.kind === 'keyword');
  check('a lossy alternative is not flagged lossless', keyword.lossless === false);
  check('a lossy alternative names what it discards', keyword.discarded === '0.5', keyword.discarded);
}
{
  const alts = VK.alternatives('padding', '14px', CTX);
  const percent = alts.find((a) => a.kind === 'percent');
  check('an impossible alternative is marked, not hidden', percent.ok === false);
  check('and carries the reason', /base size/.test(percent.reason || ''), percent.reason);
  check('an impossible alternative has no value to apply', percent.value === '');
  const number = alts.find((a) => a.kind === 'number');
  check('a same-kind alternative is not duplicated as a conversion',
    alts.find((a) => a.kind === 'length').isCurrent === true);
  check('the number alternative is offered with its cost', number.ok === true && number.lossless === false);
}
{
  // An unknown value must not produce a switch that lies about it.
  const alts = VK.alternatives('background-image', 'url(a.png)', CTX);
  check('an unknown value yields the keyword form only (no invented conversions)',
    alts.every((a) => a.kind === 'keyword'), JSON.stringify(alts));
}

// ---- keywords ----------------------------------------------------------

check('a keyword list starts with the property own values',
  VK.keywordsFor('display')[0] === 'block' && VK.keywordsFor('display').includes('flex'));
check('the CSS-wide keywords are always appended',
  ['inherit', 'initial', 'unset', 'revert'].every((k) => VK.keywordsFor('display').includes(k)));
check('a property with no list still gets the CSS-wide keywords',
  VK.keywordsFor('will-change').join(',') === 'inherit,initial,unset,revert',
  VK.keywordsFor('will-change').join(','));
check('own keywords are not duplicated by the appended ones',
  VK.keywordsFor('padding').filter((k) => k === 'inherit').length === 1);

// ---- number formatting -------------------------------------------------

check('whole numbers print without a decimal', VK.formatNumber(16) === '16');
check('single decimals are kept', VK.formatNumber(0.875) === '0.875');
check('floating point noise is rounded away', VK.formatNumber(57.29577951308232) === '57.2958',
  VK.formatNumber(57.29577951308232));
check('a non-number prints as empty', VK.formatNumber(NaN) === '');

// ---- the sheet wiring --------------------------------------------------

const sheet = read('frontend/src/components/inspector/StyleEditSheet.jsx');
check('the edit sheet routes helper changes through the current live declaration',
  /h\(StyleEditSheet,/.test(stylesSource)
  && /h\(ValueHelpers, \{\s*prop: draftProp,\s*value: draftValue,[^}]*onChange: change/.test(sheet)
  && /live\.change\(draftProp, next, draftImportant\)/.test(sheet));

// Exercise the real controls and callbacks without a browser.
ctx.h = (type, props, ...children) => ({ type, props: props || {}, children });
for (const file of ['snapping.js', 'contrast.js', 'ValueHelpers.jsx']) {
  vm.runInContext(strip(read('frontend/src/components/inspector/' + file)), ctx);
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return tree && tree.children ? [tree, ...nodes(tree.children)] : [];
}
{
  const changes = [];
  const render = (prop, value) => nodes(ctx.ValueHelpers({ prop, value, onChange: v => changes.push(v) }));
  const length = render('padding', '16px');
  const unit = length.find(n => n.type === 'select');
  check('the selector offers length units with the actual unit selected', unit.props.value === 'px'
    && nodes(unit).filter(n => n.type === 'option').map(n => n.props.value).join(',') === 'px,rem,em');
  check('rendering does not cause a write', changes.length === 0);
  unit.props.onChange({ currentTarget: { value: 'rem' } });
  check('the sheet changes the suffix without rescaling the number', changes.pop() === '16rem');
  length.find(n => n.props['aria-label'] === 'Increase value').props.onClick();
  check('the stepper retains the current unit', changes.pop() === '17px');
  const display = render('display', 'flex');
  check('keywords show the current choice instead of a numeric unit picker',
    display.some(n => n.children[0] === 'flex' && n.props['aria-pressed'] === 'true')
    && !display.some(n => n.type === 'select'));
  display.find(n => n.children[0] === 'grid').props.onClick();
  check('a keyword chip submits its keyword', changes.pop() === 'grid');
  const picker = render('color', 'rgb(28, 35, 51)').find(n => n.props.type === 'color');
  check('the native colour input starts on the parsed colour', picker.props.value === '#1c2333');
  picker.props.onInput({ currentTarget: { value: '#abcdef' } });
  check('the colour picker submits the chosen colour', changes.pop() === '#abcdef');
}

// The base sizes must travel with a *pick*, not only with a post-edit read:
// without them the Percent and rem forms are blocked on a freshly selected
// element, which is exactly when the user wants to switch types.
{
  const eventsSource = read('frontend/src/components/inspector/events.js');
  const picks = eventsSource.match(/bases:\s*\{\s*root:\s*root,?\s*parent:\s*parent/g) || [];
  check('both style readers report the base font sizes', picks.length >= 2, String(picks.length));
  check('the pick model carries them', /model\.bases = v\.bases/.test(eventsSource));
  check('the parent font size falls back to the element font size',
    /if \(parent ?== null\) parent = parseFloat\(cs\.fontSize\) \|\| null;/.test(eventsSource)
    || /parent == null\) parent = parseFloat\(cs\.fontSize\)/.test(eventsSource));
  const controls = read('frontend/src/components/inspector/StyleControls.jsx');
  check('the panel hands measured bases to Applied style controls',
    /const unitCtx = model\.bases\s*\? \{ rootFontSize: model\.bases\.root, parentFontSize: model\.bases\.parent/.test(stylesSource)
    && /h\(StyleControls, \{[\s\S]*?ctx: \{ declared: inlineRows, computed: computedRows \},\s*unitCtx,/.test(stylesSource));
  check('the unit chips use the measured context for conversions',
    /unitChoices\(prop, value, unitCtx\)/.test(controls) && /onApply\(prop, u\.value\)/.test(controls));
  check('unavailable unit conversions are disabled and explained',
    /disabled: !u\.ok \|\| u\.current \|\| disabled/.test(controls) && /title: u\.title/.test(controls));
  check('a post-edit read keeps the bases on the model',
    /bases: bases \|\| prev\.bases \|\| null/.test(stylesSource));
}

// ---- easing presets ----------------------------------------------------
//
// `transition-timing-function` is a keyword property whose whole choice set is
// worth segments: `cubic-bezier(0.4, 0, 0.2, 1)` is not something anyone types
// on a phone, and the mock calls these "easing presets".
check('timing-function offers the easing keywords',
['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out'].every((k) => VK.keywordsFor('transition-timing-function').includes(k)),
VK.keywordsFor('transition-timing-function').join(','));
check('the animation side gets the same set',
['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out'].every((k) => VK.keywordsFor('animation-timing-function').includes(k)));
check('stepped easing is offered too',
VK.keywordsFor('transition-timing-function').includes('step-start')
&& VK.keywordsFor('transition-timing-function').includes('step-end'));
check('the CSS-wide keywords come last',
VK.keywordsFor('transition-timing-function').slice(-4).join(',') === 'inherit,initial,unset,revert');
check('easing is not offered for a property that does not take it',
!VK.keywordsFor('display').includes('ease-in-out'));

// ---- the neutral seed for a property with no value yet ------------------
//
// The model can produce a neutral seed. The mounted property browser instead
// uses real inline or computed values, leaving unknown values blank.
check('a length seeds as a length', VK.seedValue('padding') === '0px', VK.seedValue('padding'));
check('a font size seeds as a length too', VK.seedValue('font-size') === '0px');
check('a number seeds as a number', VK.seedValue('opacity') === '0', VK.seedValue('opacity'));
check('a time seeds as a time', VK.seedValue('transition-duration') === '0ms', VK.seedValue('transition-duration'));
check('an angle seeds as an angle', VK.seedValue('rotate') === '0deg', VK.seedValue('rotate'));
check('a colour is not seeded with an invented black', VK.seedValue('background-color') === '');
check('a keyword property is not seeded', VK.seedValue('display') === '');
check('a custom property is not seeded', VK.seedValue('--space-card') === '');
check('a blank property seeds nothing', VK.seedValue('') === '');
check('a missing property seeds nothing', VK.seedValue(null) === '');
check('the seed is case-insensitive', VK.seedValue('PADDING') === '0px');
check('the seeded value classifies as the family it was seeded for',
VK.classify('padding', VK.seedValue('padding')).kind === 'length');
check('the seeded length offers the unit cycle', VK.unitOptions('padding', VK.seedValue('padding'), CTX).length === 3);
check('the seeded value offers the type switch', VK.alternatives('padding', VK.seedValue('padding'), CTX).length >= 2);
check('the sheet starts with the supplied value and resets on property changes',
  /\[draftValue, setDraftValue\] = useState\(value \|\| ''\)/.test(sheet)
  && /setDraftProp\(prop \|\| ''\);\s*setDraftValue\(value \|\| ''\)/.test(sheet)
  && /\[open, mode, prop, value, priority, isInline\]/.test(sheet));
check('picking a property replaces the draft with the browser seed',
  /h\(AddPropertyBrowser, \{[^}]*onPick: handlePickProp/.test(sheet)
  && /setDraftProp\(pickedProp\);\s*setDraftValue\(seedVal \|\| ''\)/.test(sheet));
{
  ctx.useState = initial => [initial, () => {}];
  ctx.useMemo = fn => fn();
  ctx.ValueSwatch = 'ValueSwatch';
  vm.runInContext(strip(read('frontend/src/components/inspector/AddPropertyBrowser.jsx')), ctx);
  const picks = [];
  const rows = nodes(ctx.AddPropertyBrowser({
    inlineMap: new Map([['padding', '1rem']]),
    computedMap: new Map([['padding', '16px'], ['width', '80px']]),
    onPick: (...args) => picks.push(args)
  }));
  for (const prop of ['padding', 'width', 'height']) {
    rows.find(n => n.type === 'li' && n.props.key === prop).children[0].props.onClick();
  }
  check('the browser prefers inline values, falls back to computed and never invents a seed',
    JSON.stringify(picks) === JSON.stringify([['padding', '1rem', true], ['width', '80px', false], ['height', '', false]]));
}

// ---- summary -----------------------------------------------------------

console.log('\n' + passed + ' passed, ' + failed + ' failed');
assert.equal(failed, 0, failed + ' value-kind assertion(s) failed');
