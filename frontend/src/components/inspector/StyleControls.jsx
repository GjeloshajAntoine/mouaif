// Inspector StylesPanel — the touch-first style surface.
//
// This is the UI half of the surface described in styleControls.js: one card per
// control, each card a finger-sized widget instead of a property/value text row.
// The images it follows answer "how do you change a style on a phone?" with
// segmented chips, a slider with − / + steppers, a box model you can tap an edge
// of, and swatches — because none of those need a keyboard, and every one of them
// shows the value it will write before it writes it.
//
// The rules this component holds itself to:
//
//   - **44 px minimum, always.** Every segment, stepper, chip, edge and swatch is
//     at least `--tap` tall/wide (see inspector-touch.css). A control that looks
//     tappable and is not is the bug this whole surface exists to avoid.
//   - **One write per gesture.** A slider updates a local draft on `input` and
//     writes once on `change` (release); a chip or stepper writes on tap. The
//     panel's apply path records one receipt entry and one undo per write, so a
//     drag is one undoable change rather than sixty.
//   - **The keyboard is always one tap away.** Every numeric row's value is a
//     button that opens the existing edit sheet — the sheet is where exact typing,
//     the value-type switch, the unit row and the page's own value suggestions
//     live, and no touch control replaces it.
//   - **Grouped, not infinite.** Six wrapped tab chips switch between Layout,
//     Spacing, Size, Text, Colour and Effects, so a phone shows a handful of rows
//     at a time instead of the wall of a desktop Styles pane.
import { h } from 'preact';
import { useState, useEffect } from 'preact/hooks';
import {
GROUPS, SIDE_LABEL, controlsFor, defaultGroup, readValue, isDeclared,
parseNumber, specForValue, stepChoices, percentFor, valueAtPercent, nudgeValue, unitChoices,
segmentOptions, boxEdges, toUnit, unitFor, classifyControl, imagePresets
} from './styleControls.js';

// useDraft — the local value a control previews while a finger is down. Cleared
// whenever the page's own value changes (which is what a commit produces), so a
// draft can never outlive the write it was previewing.
function useDraft(value) {
const [draft, setDraft] = useState(null);
useEffect(() => { setDraft(null); }, [value]);
return [draft == null ? value : draft, setDraft];
}

// RowHead — the label line every control shares: what the control edits, the CSS
// property it writes (so the surface teaches the property name rather than hiding
// it), and the value as a button into the exact editor.
function RowHead(props) {
return h('div', { class: 'inspector__touch-head' },
h('span', { class: 'inspector__touch-label' },
h('span', { class: 'inspector__touch-name' }, props.label),
h('code', { class: 'inspector__touch-prop' }, props.prop),
props.isSet ? h('span', { class: 'inspector__touch-set', title: 'Declared on this element' }, 'set') : null
),
h('button', {
class: 'inspector__touch-value' + (props.isSet ? ' is-set' : ''),
type: 'button',
disabled: props.disabled,
title: props.value
? 'Type an exact value for ' + props.prop + ' (now ' + props.value + ')'
: 'Type a value for ' + props.prop,
'aria-label': 'Edit ' + props.prop + (props.value ? ', now ' + props.value : '') + ' in the value editor',
onClick: () => props.onEdit(props.prop, props.value)
}, props.value || '—')
);
}

// StepButton — one − or + stepper that flanks the slider. Stepping is the
// fastest way to size something one-handed, and it is also the only way to move
// a value the slider cannot reach: the drag covers the span, the steps walk it.
// A value the row cannot move (`auto`, `calc(...)`) disables the button and the
// row says why.
//
// The two steppers are rendered *individually* — a down button, then the slider,
// then an up button — so the range's 3-column grid (`44px 1fr 44px`) lays them
// out as `− slider +`. Returning both buttons as one fragment put them in the
// grid's first two columns and squeezed the slider into the last 44 px cell,
// which is the bug this split fixes.
function StepButton(props) {
const target = props.dir < 0 ? props.down : props.up;
const verb = props.dir < 0 ? 'Decrease ' : 'Increase ';
return h('button', {
class: 'inspector__touch-step',
type: 'button',
disabled: props.disabled || !target,
title: target ? verb + props.prop + ' to ' + target.css : 'Not a number — use the value editor',
'aria-label': verb + props.prop,
onClick: () => props.onStep(target)
}, props.dir < 0 ? '−' : '+');
}

// SliderRow — one numeric property: a 44 px value button, a − / + pair, a range
// input and the row's footer (unit chips and the Fine / Coarse switch).
//
// The range is a native `input[type=range]`, deliberately: it is the one control
// a phone already knows how to drag, it is keyboard- and screen-reader-complete
// for free, and it does not need custom pointer arithmetic that would have to be
// re-tested for every gesture. Its 44 px hit area comes from the CSS.
//
// `ctx` is the element's own values (what `isDeclared` reads) and `unitCtx` is the
// base font sizes the unit chips convert with — two different questions that
// happen to travel in two objects the panel already has.
function SliderRow(props) {
const { prop, label, value, ctx, unitCtx, spec, onApply, onEdit, disabled, note, keywords } = props;
const [fine, setFine] = useState(false);
const [draft, setDraft] = useDraft(value);
const span = spec || specForValue(prop, value);
const steps = stepChoices(span);
const step = fine ? steps.fine : steps.coarse;
const parsed = parseNumber(value);
const unit = unitFor(prop, value, span);
const ratio = parsed ? percentFor(value, span, unitCtx) : 0;
const shown = draft == null ? value : draft;
const down = nudgeValue(value, -1, span, step, unitCtx, prop);
const up = nudgeValue(value, 1, span, step, unitCtx, prop);
const units = unitChoices(prop, value, unitCtx);
const writable = !!parsed && !!down && !!up;
// The slider's own resolution: the row's step expressed as a percentage of the
// span, so a Fine drag moves the thumb by a fraction of a percent instead of
// lumping to whole percent.
const rangeStep = Math.max(0.1, (step / (span.max - span.min)) * 100);
function css(pct) {
const next = valueAtPercent(pct, span, step);
return unit === '%' ? String(next) + '%' : toUnit(next, prop, unit, unitCtx);
}
function commitPct(pct) {
const next = css(pct);
if (String(next) === String(value)) return;
onApply(prop, next);
}
return h('div', { class: 'inspector__touch-row' },
h(RowHead, {
label, prop, value, isSet: isDeclared(prop, ctx), disabled, onEdit
}),
note ? h('p', { class: 'inspector__touch-note' }, note) : null,
    h('div', { class: 'inspector__touch-range' },
h(StepButton, {
dir: -1, prop, down, up, disabled: disabled || !writable,
onStep: (n) => { if (n) onApply(prop, n.css); }
}),
h('input', {
class: 'inspector__touch-slider',
type: 'range',
min: 0,
max: 100,
step: rangeStep,
value: String(Math.round(ratio * 1000) / 10),
disabled: disabled || !writable,
'aria-label': label + ' (' + prop + ')',
'aria-valuetext': shown,
onInput: (e) => setDraft(css(Number(e.currentTarget.value) / 100)),
onChange: (e) => { setDraft(null); commitPct(Number(e.currentTarget.value) / 100); }
}),
h(StepButton, {
dir: 1, prop, down, up, disabled: disabled || !writable,
onStep: (n) => { if (n) onApply(prop, n.css); }
}),
h('span', { class: 'inspector__touch-readout', 'aria-hidden': 'true' }, shown || '—')
),
writable
? h('div', { class: 'inspector__touch-foot' },
units.length > 1
? h('div', { class: 'inspector__touch-chips', role: 'group', 'aria-label': 'Unit for ' + prop },
units.map((u) => h('button', {
class: 'inspector__touch-chip' + (u.current ? ' is-on' : ''),
type: 'button',
key: u.unit,
disabled: !u.ok || u.current || disabled,
'aria-pressed': String(!!u.current),
title: u.title,
onClick: () => onApply(prop, u.value)
}, u.unit))
)
: null,
h('div', { class: 'inspector__touch-chips', role: 'group', 'aria-label': 'Step size for ' + prop },
h('button', {
class: 'inspector__touch-chip' + (fine ? '' : ' is-on'),
type: 'button',
'aria-pressed': String(!fine),
title: 'Step by ' + steps.coarse + ' — the design scale',
onClick: () => setFine(false)
}, 'Coarse'),
h('button', {
class: 'inspector__touch-chip' + (fine ? ' is-on' : ''),
type: 'button',
'aria-pressed': String(fine),
title: 'Step by ' + steps.fine + ' — a fraction of the coarse step',
onClick: () => setFine(true)
}, 'Fine')
)
)
: h('p', { class: 'inspector__touch-note' }, (parsed ? 'No measured scale' : 'Not a number') + ' (' + (value || 'unset') + ') — use the value editor and its unit picker.'),
keywords && keywords.length
? h('div', { class: 'inspector__touch-chips', role: 'group', 'aria-label': 'Common values for ' + prop },
keywords.map((k) => h('button', {
class: 'inspector__touch-chip' + (String(value).toLowerCase() === k.value ? ' is-on' : ''),
type: 'button',
key: k.value,
'aria-pressed': String(String(value).toLowerCase() === k.value),
disabled: disabled,
title: 'Set ' + prop + ' to ' + k.value,
onClick: () => onApply(prop, k.value)
}, k.label))
)
: null
);
}

// SegmentsRow — an enumerated property as chips. This is the control the images
// lean on hardest: `display`, `align-items`, `justify-content` and `text-align`
// are four to six named possibilities each, and a chip that names the possibility
// beats a text field that requires recalling the keyword. An element whose value
// the list does not name (`display: table`) gets that value as one extra chip, so
// the row still answers "what is it now?".
function SegmentsRow(props) {
const { control, value, ctx, onApply, onEdit, disabled } = props;
const rows = segmentOptions(control, value);
// How many chips share a line. Four-option rows (Font weight, Text align, Align
// items, Position) read best as two columns of two: at 360 px a 3 + 1 split
// leaves one chip stretched across a whole line. Everything else is three
// columns, which is what a five- or six-option row fills without a gap. The
// cells themselves wrap and grow (see `.inspector__touch-segbtn`), so a wider
// screen simply gets wider chips rather than a different arrangement.
const cols = rows.length === 4 ? 2 : 3;
return h('div', { class: 'inspector__touch-row' },
h(RowHead, {
label: control.label, prop: control.prop, value, isSet: isDeclared(control.prop, ctx), disabled, onEdit
}),
h('div', {
class: 'inspector__touch-seg',
role: 'group',
'aria-label': control.label + ' (' + control.prop + ')',
style: { '--seg-cols': String(cols) }
},
rows.map((o) => h('button', {
class: 'inspector__touch-segbtn' + (o.isOn ? ' is-on' : '') + (o.unknown ? ' is-unknown' : ''),
type: 'button',
key: o.value,
'aria-pressed': String(!!o.isOn),
disabled: disabled || !!o.isOn || !!o.unknown,
title: o.title,
onClick: () => onApply(control.prop, o.value)
},
h('span', { class: 'inspector__touch-segglyph', 'aria-hidden': 'true' }, o.glyph),
h('span', { class: 'inspector__touch-seglabel' }, o.label)
))
),
control.hint ? h('p', { class: 'inspector__touch-note' }, control.hint) : null
);
}

// ColourRow — a colour property as a swatch plus the page's own colours. The
// swatch and the value both open the edit sheet, where the colour view has the
// rails and the palette with contrast ratios; the chips here are the one-tap
// path, drawn from the values the page already uses (`valuesFor`), which is what
// makes "use the same green as the rest of the page" a tap instead of a hex hunt.
function ColourRow(props) {
const { control, value, ctx, onApply, onEdit, disabled, swatches } = props;
const rows = (swatches || []).filter((v) => v && String(v).toLowerCase() !== String(value || '').toLowerCase());
return h('div', { class: 'inspector__touch-row' },
h(RowHead, {
label: control.label, prop: control.prop, value, isSet: isDeclared(control.prop, ctx), disabled, onEdit
}),
h('div', { class: 'inspector__touch-colour' },
h('button', {
class: 'inspector__touch-stroke',
type: 'button',
// backgroundColor, not the `background` shorthand: the swatch's own CSS
// paints a checkerboard with `background-image` so `transparent` and a
// near-black colour are distinguishable, and the shorthand would reset
// that image to `none` — leaving a transparent value looking like an
// empty swatch. Layering the colour over the checkerboard keeps both.
style: { backgroundColor: value || 'transparent' },
disabled,
title: value ? 'Edit ' + control.prop + ' (' + value + ')' : 'Pick a colour for ' + control.prop,
'aria-label': 'Edit ' + control.prop + (value ? ', now ' + value : ''),
onClick: () => onEdit(control.prop, value)
}),
rows.length
? h('div', { class: 'inspector__touch-chips', role: 'group', 'aria-label': 'Colours this page uses for ' + control.prop },
rows.map((v) => h('button', {
class: 'inspector__touch-swatch',
type: 'button',
key: v,
// See the stroke swatch above: backgroundColor layers over the CSS
// checkerboard, the `background` shorthand would erase it.
style: { backgroundColor: v },
disabled,
title: 'Set ' + control.prop + ' to ' + v,
'aria-label': 'Set ' + control.prop + ' to ' + v,
onClick: () => onApply(control.prop, v)
}))
)
: null
),
control.hint ? h('p', { class: 'inspector__touch-note' }, control.hint) : null
);
}

// ImageRow — a background image as preset chips plus the value button. There is
// no slider here and there never will be: a gradient is not a number. The chips
// are the phone-sized answer to a property whose value cannot be typed on a
// phone keyboard (see GRADIENT_PRESETS), and the value button opens the editor,
// where the image view lists the page's own gradients and images to copy.
function ImageRow(props) {
const { control, value, ctx, onApply, onEdit, disabled } = props;
const rows = imagePresets(value);
return h('div', { class: 'inspector__touch-row' },
h(RowHead, {
label: control.label, prop: control.prop, value, isSet: isDeclared(control.prop, ctx), disabled, onEdit
}),
h('div', { class: 'inspector__touch-chips', role: 'group', 'aria-label': 'Background image presets' },
rows.map((o) => h('button', {
class: 'inspector__touch-chip' + (o.isOn ? ' is-on' : ''),
type: 'button',
key: o.value,
'aria-pressed': String(!!o.isOn),
disabled: disabled || o.isOn,
title: o.title,
onClick: () => onApply(control.prop, o.value)
}, o.label))
),
control.hint ? h('p', { class: 'inspector__touch-note' }, control.hint) : null
);
}

// BoxRing — one ring of the box model: four edge buttons on a 3x3 grid whose
// middle cell holds whatever is inside this ring (`children`, or the ring's name).
function BoxRing(props) {
const { box, edges, selected, onSelect, style, children } = props;
return h('div', { class: 'inspector__touch-box inspector__touch-box--' + box, style },
edges.filter((e) => e.box === box).map((e) => h('button', {
class: 'inspector__touch-edge'
+ (selected.box === e.box && selected.side === e.side ? ' is-on' : '')
+ (e.isSet ? ' is-set' : ''),
type: 'button',
key: e.prop,
style: { gridArea: e.side },
'aria-pressed': String(selected.box === e.box && selected.side === e.side),
title: e.value
? e.prop + ' is ' + e.value + ' — tap to edit it in the row below'
: e.prop + ' is not set — tap to edit it in the row below',
'aria-label': e.prop + (e.value ? ', ' + e.value : ', not set'),
onClick: () => onSelect(e)
}, e.value || '—')),
h('div', { class: 'inspector__touch-boxmid', style: { gridArea: 'mid' } },
children || h('span', { class: 'inspector__touch-boxname', 'aria-hidden': 'true' }, box))
);
}

// BoxModel — the spacing editor: an outer ring for the margin and an inner one
// for the padding, four tappable edges each, with the element's own label in the
// middle. Tapping an edge selects it and the slider underneath becomes that
// edge's, so the box answers "where is the space?" and the slider answers "how
// much?" — the split the spacing step in the images makes.
function BoxModel(props) {
const { edges, selected, onSelect, label, ctx, unitCtx, onApply, onEdit, disabled } = props;
const sel = edges.find((e) => e.box === selected.box && e.side === selected.side) || edges[0];
return h('div', { class: 'inspector__touch-row' },
h('div', { class: 'inspector__touch-head' },
h('span', { class: 'inspector__touch-label' },
h('span', { class: 'inspector__touch-name' }, 'Box model'),
h('code', { class: 'inspector__touch-prop' }, 'margin · padding')
)
),
h('div', { class: 'inspector__touch-boxes' },
h(BoxRing, { box: 'margin', edges, selected, onSelect },
h(BoxRing, { box: 'padding', edges, selected, onSelect },
h('span', { class: 'inspector__touch-boxtag' }, label || 'content')))
),
h('p', { class: 'inspector__touch-note' },
'Editing ' + sel.prop + (sel.isSet
? ' — declared on this element'
: ' — currently from a rule, so an edit copies it onto the element')
),
h(SliderRow, {
prop: sel.prop,
label: SIDE_LABEL[sel.side] + ' ' + sel.box,
value: sel.value,
ctx,
unitCtx,
onApply,
onEdit,
disabled
})
);
}
// revealInPanel — bring a node inside the panel's own scroller into view, the
// way a tap on a panel chip brings that card into view in the Inspector's page
// scroller (see togglePanel in Inspector.jsx).
//
// The group chips are the only index of the touch surface, and switching group
// *replaces* every card below the chip row. The panel's scroller keeps its
// offset across that swap, so a user who had scrolled down to read a group's
// last card landed past the end of the new, shorter group: measured on a
// 360 x 667 phone against a real target, tapping Spacing after reading the end
// of the Text group left the whole group — and the chip row with it — 2192 px
// above the viewport, with an empty panel on screen. The same happens after
// every element-tree hop, where the panel re-reads the element and the tree and
// grows (so the offset is always stale). One helper serves both.
//
// `scroller` may be null: the surface also renders under the Edit sheet, which
// has its own scroller and no `.inspector__styles` to look up.
export function revealInPanel(scroller, node) {
if (!scroller || !node) return;
// `bounds` is what the *user* sees: a zero height (a panel that is off screen)
// has nothing to bring anything into, and must not move the scroller.
const bounds = scroller.getBoundingClientRect();
if (!bounds.height) return;
// The panel's pinned chrome — the identity row, the section rail that pins
// directly under it, and the group chip row below that — never scrolls, so it is
// opaque chrome welded to the top of the scroller: anything aligned to
// `bounds.top` lands *under* it and is invisible. The visible region therefore
// starts at the bottom of whichever strip is lowest, measured fresh every time:
// the identity row's height follows its content (it grows an error line after a
// failed tree hop), the rail wraps to a second row on a narrow viewport, and the
// chip row only pins once the user has scrolled past it — so a fixed offset is
// wrong for half of the calls.
const chromeBottom = ['.inspector__styles-pin', '.inspector__styles-jump', '.inspector__touch-tabs']
.map((sel) => {
const node = scroller.querySelector(sel);
if (!node) return 0;
const box = node.getBoundingClientRect();
// A strip that has scrolled away is above the scroller and must not be
// mistaken for chrome at its top; only a strip actually pinned there counts.
if (box.height && box.top <= bounds.top + 1) return box.bottom;
return 0;
})
.reduce((a, b) => Math.max(a, b), bounds.top);
const top = Math.max(bounds.top, chromeBottom);
if (top >= bounds.bottom) return; // the pin fills the scroller; nothing is visible
const inset = 6; // flush against the pin reads as clipped, not as a header
const pad = 8;   // the panel's own 8 px horizontal padding, for symmetry
const box = node.getBoundingClientRect();
if (box.top >= top + pad && box.bottom <= bounds.bottom - pad) return;
scroller.scrollTop += box.top - top - inset;
}

// StyleControls — the surface itself: the group chips, the rows of the group in
// force, and the primary "Add property" button that opens the card sheet.
//
// `key` is passed by the panel as the element's objectId, so a new selection
// remounts the surface and the group resets to what the new element needs
// (`defaultGroup`: Layout for a flex container, Spacing otherwise).
//
// Two props exist for the *panel's* scrolling rather than for this surface's
// own layout, and both are optional so the surface still renders standalone:
//
//   - `tabsRef` — the group chip row. Switching group replaces every card below
//     the row, so the panel scrolls the row to the top of its own scroller; the
//     row is the thing that must stay put for the tap to read as "I changed
//     group" instead of "the panel emptied". The surface owns the node, the
//     panel owns the scroll (see revealInPanel in StylesPanel.jsx).
//   - `onGroupChange` — fired only on a *tap*, never on mount or from an effect.
//     A new element remounts this surface and picks its own default group, and
//     that must not fight the panel's scroll-to-the-new-element.
export function StyleControls(props) {
const { ctx, unitCtx, onApply, onEdit, onAddProperty, disabled, swatchesFor, label } = props;
const [group, setGroup] = useState(() => defaultGroup(ctx));
const [selected, setSelected] = useState({ box: 'padding', side: 'top' });
// revealRef — hand the panel a closure that scrolls the group chip row into
// view. It reads the *caller's* `tabsRef`, not a ref of its own: the row is
// rendered with `ref: props.tabsRef`, so the caller's ref is the one Preact
// actually fills. (A ref kept here and never put on an element stays null, and
// the reveal then silently does nothing — which is exactly how this shipped the
// first time.) Reassigned every render so it always measures the group on
// screen.
if (props.revealRef) {
props.revealRef.current = () => revealInPanel(
document.querySelector('.inspector__styles'),
props.tabsRef && props.tabsRef.current
);
}
const edges = boxEdges(ctx);
const controls = controlsFor(group, ctx);
// A group's chip carries a dot when the element declares a property in it: on a
// phone the tabs are the only index of the surface, so "where is the thing I set
// last time?" has to be answerable without opening all six.
function groupHasSet(id) {
return controlsFor(id, ctx).some((c) => (c.kind === 'box'
? edges.some((e) => e.isSet)
: isDeclared(c.prop, ctx)));
}
return h('div', { class: 'inspector__touch' },
h('div', {
class: 'inspector__touch-tabs',
ref: props.tabsRef,
role: 'group',
'aria-label': 'Style groups'
},
GROUPS.map((g) => h('button', {
class: 'inspector__touch-tab' + (group === g.id ? ' is-on' : '') + (groupHasSet(g.id) ? ' is-set' : ''),
type: 'button',
key: g.id,
'aria-pressed': String(group === g.id),
title: g.label + ' styles' + (groupHasSet(g.id) ? ' — something here is set on this element' : ''),
onClick: () => {
// A tap on the group that is already on is not a change, so it must not
// scroll: re-tapping the current chip while reading the bottom of its own
// list would yank the panel back to the top for nothing.
if (g.id === group) return;
setGroup(g.id);
if (props.onGroupChange) props.onGroupChange(g.id);
}
}, g.label))
),
controls.length
? controls.map((c) => {
const value = readValue(c.prop, ctx);
if (c.kind === 'box') {
return h(BoxModel, {
key: c.id,
edges,
selected,
onSelect: (e) => setSelected({ box: e.box, side: e.side }),
label,
ctx,
unitCtx,
onApply,
onEdit,
disabled
});
}
if (c.kind === 'segments') {
return h(SegmentsRow, { key: c.id, control: c, value, ctx, onApply, onEdit, disabled });
}
if (c.kind === 'colour') {
return h(ColourRow, {
key: c.id,
control: c,
value,
ctx,
swatches: swatchesFor ? swatchesFor(c.prop) : [],
onApply,
onEdit,
disabled
});
}
if (c.kind === 'image') {
return h(ImageRow, { key: c.id, control: c, value, ctx, onApply, onEdit, disabled });
}
// A slider whose value the style family cannot classify (a `var(--x)` or a
// keyword) still renders — the row then says so and offers the value editor,
// which is more honest than hiding the property the user is looking for.
return h(SliderRow, {
key: c.id,
prop: c.prop,
label: c.label,
spec: specForValue(c.prop, value),
keywords: c.keywords,
note: c.hint,
kind: classifyControl(c.prop, value).kind,
value,
ctx,
unitCtx,
onApply,
onEdit,
disabled
});
})
: h('p', { class: 'inspector__touch-none' }, 'No controls in this group for this element.'),
h('button', {
class: 'inspector__touch-add' + (props.addOpen ? ' is-open' : ''),
type: 'button',
disabled,
// The property browser is a block in this same panel, not a sheet, so this
// button is a *disclosure*: it opens the list, and tapping it again closes the
// list. `aria-expanded` is what tells a screen reader which state it is in —
// without it the button reads as an action that has already happened.
'aria-expanded': String(!!props.addOpen),
'aria-controls': 'inspector-addprop',
title: props.addOpen
? 'Hide the property list'
: 'Browse CSS properties and add one to this element',
onClick: onAddProperty
},
h('span', { class: 'inspector__touch-addglyph', 'aria-hidden': 'true' }, '＋'),
h('span', null, 'Add property')
),
h('p', { class: 'inspector__touch-footnote' },
'Every control writes the element\'s own inline style — one property per tap, and the receipt below can undo it.'
)
);
}
