// Inspector StylesPanel — tap to select an element, then edit its CSS.
//
// A mobile-first, touch-friendly alternative to the desktop DevTools
// "Styles" pane. Instead of a deep DOM tree + a long style origin list,
// the user taps (or types a selector for) an element, and the panel
// presents:
//
//   1. The element label (tag#id.class) plus a box-model size summary.
//   2. A "declared" section — the element's own inline styles,
//      rendered as a plain list of property → value rows the user can
//      tap to edit. Editing writes straight to the element's inline
//      style (Runtime.callFunctionOn / CSSOM setProperty), which is
//      what the desktop Styles pane does for the "element.style"
//      origin — no stylesheet parsing, no selector resolution.
//   3. A "computed" section — the resolved values (CSS
//      getComputedStyleForNode), read-only, so the user can confirm an
//      edit took effect even when a class or external rule overrides it.
//
// Editing is deliberately inline-style-only. Changing a stylesheet rule
// (the "matched rules" origins) needs a style sheet source to parse and
// a matching CSS.setStyleTexts call, which is a substantially larger
// surface. Inline style edits are guaranteed to win the cascade on the
// element and are fully reversible (delete the row), so they are the
// safest pick for a first pass at "edit CSS from the inspector".
//
// Touch-first decisions:
//   - Every row is a 44 px min-height tap target (--tap), so the whole
//     property row selects and opens its editor.
//   - Editing happens in a bottom sheet (StyleEditSheet) with big
//     property/value inputs and prominent Apply / Remove / Cancel
//     buttons — no tiny inline text boxes or hover-only affordances.
//   - Long computed values ellipsize and expand on tap there, rather
//     than inlining a monospace wall.
import { h } from 'preact';
import { useRef, useState, useEffect, useLayoutEffect, useMemo } from 'preact/hooks';
import { Icon } from '../Icon.jsx';
import { markChanged, unmarkChanged, orderChangedFirst } from './stylesOrder.js';
import { applyPinHeight, applyRailHeight, watchPin } from './pinnedStack.js';
import { SECTIONS as RAIL_SECTIONS, activeSection, isAtEnd } from './sectionSpy.js';
import { styledSources, sourceFor } from './styledProps.js';
import { buildValueIndex, valuesFor } from './valueIndex.js';
import { StyleControls, revealInPanel } from './StyleControls.jsx';
import { CanvasProperty } from './CanvasProperty.jsx';
import { foldSides } from './styleControls.js';
import { TreeNavigator } from './TreeNavigator.jsx';
import { RulesView } from './RulesView.jsx';
import { StyleEditSheet } from './StyleEditSheet.jsx';
import { createLiveShot } from './liveShot.js';
import { writtenNames } from './shorthand.js';
// findDeclaration is also the read-before-write fallback in applyEdit/removeEdit:
// a shorthand row (`border`) has no longhand of its own name, so the value it
// replaces — what an undo restores — is the declaration cssText serialises.
import { groupDeclared, changedKey, findDeclaration } from './declaredGroups.js';
import { summarizeReceipt, receiptRows } from './scope.js';
import { cleanSize, splitLabel } from './targetBar.js';
import { shortenValue } from './valueDisplay.js';

// Receipt — the changes this session made, newest first, each with the value the
// property had **before the session touched it**. That is what makes one tap of
// ↺ return to the original state rather than to the previous tap, and what lets
// the strip say "1 changed · 3 kept · 0 rules · 0 elements" instead of only
// highlighting a row.
function Receipt(props) {
const receipt = props.receipt || [];
const sum = summarizeReceipt(receipt);
if (!sum.hasChanges) return null;
const rows = receiptRows(receipt);
return h('div', { class: 'inspector__receipt', role: 'group', 'aria-label': 'Changes made in this session' },
h('div', { class: 'inspector__receipt-head' },
h('strong', { class: 'inspector__receipt-title' }, String(sum.count) + (sum.count === 1 ? ' change' : ' changes')),
h('span', { class: 'inspector__receipt-meta' },
[sum.added ? sum.added + ' added' : null, sum.removed ? sum.removed + ' removed' : null].filter(Boolean).join(' · ')
),
h('button', {
class: 'btn inspector__receipt-undoall',
type: 'button',
title: 'Reverse every change in this list',
'aria-label': 'Undo all ' + sum.count + ' changes',
disabled: props.busy,
onClick: props.onUndoAll
}, '↺ Undo all')
),
rows.map((r) => h('div', { class: 'inspector__receipt-row', key: r.key },
// The changed value is the control: tapping it reopens the editor on the
// current value, so the strip is not only a list of what happened but a way
// back to the property. A removal has nothing left to edit, so that row
// keeps its value as plain text and offers only the undo button.
props.onEditRow && !r.isRemoval
? h('button', {
class: 'inspector__receipt-main',
type: 'button',
title: 'Edit ' + r.prop,
'aria-label': 'Edit ' + r.prop + ', now ' + r.to,
onClick: () => props.onEditRow(r)
},
h('span', { class: 'inspector__receipt-prop' }, r.prop),
r.wasSet
? h('span', { class: 'inspector__receipt-was', title: 'was ' + r.from }, r.from)
: h('span', { class: 'inspector__receipt-was inspector__receipt-was--unset', title: 'was not set on this element' }, '—'),
h('span', { class: 'inspector__receipt-arrow', 'aria-hidden': 'true' }, '→'),
h('span', { class: 'inspector__receipt-now' }, r.to)
)
: h('span', { class: 'inspector__receipt-main' },
h('span', { class: 'inspector__receipt-prop' }, r.prop),
r.wasSet
? h('span', { class: 'inspector__receipt-was', title: 'was ' + r.from }, r.from)
: h('span', { class: 'inspector__receipt-was inspector__receipt-was--unset', title: 'was not set on this element' }, '—'),
h('span', { class: 'inspector__receipt-arrow', 'aria-hidden': 'true' }, '→'),
h('span', { class: 'inspector__receipt-now is-removed' }, '(removed)')
),
h('button', {
class: 'inspector__receipt-revert',
type: 'button',
title: 'Reverse this change: ' + r.text,
'aria-label': 'Undo ' + r.text,
disabled: props.busy,
onClick: () => props.onUndo(r)
}, '↺')
))
);
}

// Builds a DevTools-style `tag#id.class` summary from the DOM node's
// nodeName / attributes. Falls back to the node name alone.
function elementLabel(node) {
if (!node) return '(no element)';
const tag = (node.nodeName || '').toLowerCase();
const attrs = Array.isArray(node.attributes) ? node.attributes : [];
let id = '';
let classes = [];
for (const a of attrs) {
if (a && a.name === 'id') id = a.value || '';
else if (a && a.name === 'class') classes = String(a.value || '').split(/\s+/).filter(Boolean);
}
let label = tag;
if (id) label += '#' + id;
if (classes.length) {
label += classes.slice(0, 3).map((c) => '.' + c).join('');
if (classes.length > 3) label += '…';
}
return label;
}

// identityParts — `div#hero.card.tall…` as coloured spans (tag, #id, .classes in
// the DevTools colours), so the three parts read apart at a glance instead of as
// one monospace string. Pure decoration over splitLabel(): the concatenated text
// is the label unchanged, and the label is still what the chip copies.
function identityParts(label) {
const text = String(label || '');
const tail = text.endsWith('…') ? '…' : '';
const parts = splitLabel(tail ? text.slice(0, -1) : text);
// A label splitLabel cannot reproduce exactly (an unusual id / class) is shown
// as plain text rather than risk rendering something other than the selector.
const rebuilt = parts.tag + (parts.id ? '#' + parts.id : '') + parts.classes.map((c) => '.' + c).join('');
if (rebuilt + tail !== text) return text;
return [
h('span', { class: 'inspector__id-tag', key: 't' }, parts.tag),
parts.id ? h('span', { class: 'inspector__id-id', key: 'i' }, '#' + parts.id) : null,
parts.classes.length ? h('span', { class: 'inspector__id-cls', key: 'c' }, parts.classes.map((c) => '.' + c).join('')) : null,
tail ? h('span', { class: 'inspector__id-cls', key: 'm' }, tail) : null
];
}

// boxSummary — one-line size readout from the box model. `box` carries
// width/height as CSS strings (e.g. "373.5px"). We round to whole px for
// display so the panel reads like a metric card, not a debugger dump.
function boxSummary(box) {
if (!box) return '';
const round = (v) => {
const n = parseFloat(v);
return Number.isFinite(n) ? Math.round(n) + 'px' : v;
};
return (box.width ? round(box.width) : '—') + ' × ' + (box.height ? round(box.height) : '—');
}

// COMMON_CSS — the suggested properties at the top of the "Add property" sheet:
// the six a person reaches for first, each with a one-line description and the
// short label its chip carries. Kept intentionally small — the sheet's card list
// and its search field are the way to everything else, and any property can still
// be typed in the editor's own property field.
//
// Each entry is [property, description, chip label]. The label is deliberately
// shorter than the property: the chip row wraps rather than scrolling sideways,
// so `background-color` at 129 px was enough to push the row onto a third line
// for one word. The full property name is what gets applied, and it is in the
// chip's title and accessible name.
const COMMON_CSS = [
['color', 'text color', 'color'],
['background-color', 'background', 'bg'],
['font-size', 'font size', 'size'],
['margin', 'margin', 'margin'],
['padding', 'padding', 'padding'],
['border', 'border', 'border']
];

// STEP_RE — a value the −/+ steppers can nudge: a number with an optional
// unit. Deliberately narrow (`px`, `%`, `rem`, …) so the steppers only show
// up for lengths and unitless numbers — never for colors, keywords, or
// multi-part shorthands where "+1" would be meaningless.
//
// StylesPanel — the whole "Styles" tab body.
export function StylesPanel(props) {
const [model, setModel] = useState(null);
// addOpen — whether the "Add property" browser is open. It is the browse step
// between the touch surface's primary button and the edit sheet: it chooses a
// *property*, then hands it to the same editor a declared row opens.
const [sheet, setSheet] = useState(null);
const addOpen = sheet?.mode === 'add';
// tabsRef — the touch surface's group chip row, published by StyleControls (it
// owns the node; this panel owns the scrolling).
const tabsRef = useRef(null);
// revealRef — the surface's own reveal, called back *after* the new group has
// rendered. The chip row is the one node that has to stay put across a group
// change: switching group replaces every card below it, so a user who had
// scrolled down to read a group's last card would otherwise land past the end of
// the new one and see an empty panel. Doing it from an effect (rather than in
// the tap handler) means the offset is measured against the cards the tap
// actually produced.
const revealRef = useRef(null);
// touchGroup — which group the touch surface is showing, owned here as well as
// in the surface so *this* panel can scroll the chip row back into view once the
// new group has rendered (see revealRef). It is only ever set by a tap on a chip
// and the surface remounts per element, so it never has to survive a selection.
const [touchGroup, setTouchGroup] = useState('');
// sectionRefs — one ref per named section, for the section rail. The rail is a
// row of chips pinned under the identity row: on a phone the panel is four
// sections deep and scrolling to Computed from the top is a drag.
const sectionRefs = useRef({});
// activeId — which section the user is reading, so the rail can report a
// position instead of only offering destinations (see sectionSpy.js).
const [activeId, setActiveId] = useState(RAIL_SECTIONS[0].id);
// spyFrame — the pending rAF handle for the rail's scroll-spy update. A ref, not
// state: it exists to coalesce reads, not to render.
const spyFrame = useRef(0);
// railRef — the rail's own node, measured so the strips below it can pin under it.
const railRef = useRef(null);
// rulesTab — which of the panel's three views is open: `applied` (Applied
// styles: the quick controls), `rules` (Style: the editable CSS rules) or `computed`. RulesView
// renders the last two and owns their filter and paging, but the section rail has to be able to *drive* it: only one tab is
// mounted at a time, so a rail chip for the unmounted tab has no section node to
// scroll to. The panel therefore owns the tab and the spy ignores the section
// that is not currently rendered (see syncActiveSection).
const [rulesTab, setRulesTab] = useState('applied');
const [pad, setPad] = useState(true);
const [finding, setFinding] = useState(false);
const [treeBusy, setTreeBusy] = useState(false);
const history = useRef([]);
const writes = useRef(Promise.resolve());
const [writing, setWriting] = useState(false);
const [loading, setLoading] = useState(false);
const [error, setError] = useState('');
const [highlightedProp, setHighlightedProp] = useState('');
const highlightTimer = useRef(null);
// copyStatus — a transient "copied" confirmation.
const [copyStatus, setCopyStatus] = useState('');
const copyTimer = useRef(null);
function handleCopyValue(value) {
setCopyStatus('Copied ' + shortenValue(value, 40));
if (copyTimer.current) clearTimeout(copyTimer.current);
copyTimer.current = setTimeout(() => setCopyStatus(''), 1500);
}
useEffect(() => () => {
if (copyTimer.current) clearTimeout(copyTimer.current);
if (highlightTimer.current) clearTimeout(highlightTimer.current);
}, []);
function openEditor(next) {
if (!next) { setSheet(null); return; }
setSheet({
mode: next.mode || 'edit',
prop: next.prop || '',
value: next.value || '',
priority: next.priority || '',
originSelector: next.originSelector || '',
originValue: next.originValue || '',
isInline: next.isInline != null ? !!next.isInline : (next.mode !== 'override' && next.mode !== 'add')
});
}
function closeEditor() {
setSheet(null);
}
function flashHighlight(prop) {
setHighlightedProp(prop || '');
if (highlightTimer.current) clearTimeout(highlightTimer.current);
highlightTimer.current = setTimeout(() => setHighlightedProp(''), 1600);
}
const [selValue, setSelValue] = useState('');
// shot — the pinned element preview: a clipped screenshot of the selected
// element (data URL) plus its device-pixel size. Shown at the top of the
// panel and inside the edit sheet so an edit's result is readable without
// scrolling the page back up to the Preview panel.
const [shot, setShot] = useState(null);
const [shotBusy, setShotBusy] = useState(false);
// changed — property names edited in this session, most recent first. They
// are hoisted to the top of the Declared and Computed lists and highlighted,
// so "what did I change and what is it now?" is answerable at a glance
// instead of hunting through ~400 computed rows.
const [changed, setChanged] = useState([]);
// receipt — the session's edits. The LIST is owned by the Inspector (so it
// survives this panel being switched off, and so the target bar can undo while
// the user is reading Console output); this panel renders it, records into it,
// and asks the parent to reverse an entry.
const receipt = props.receipt || [];
// receiptNonce — bumped by the parent after an undo it performed itself, so this
// panel re-reads the element: its copy of the declarations is stale by then.
useEffect(() => {
if (!props.receiptNonce) return;
if (props.covered) return;
// The parent reversed an entry, so everything a write touched is stale: the
// inline declarations, and the matched rules that carry the element's own
// `element.style` entry (what the origin sentence is built from).
revalidate();
captureShot();
}, [props.receiptNonce]);
// adoptRestored — take back the selection the Inspector retained.
//
// This panel unmounts when its chip is switched off, which loses its model
// (element, tree, rules, receipt) while the parent still holds the objectId. On
// mount, if this panel has nothing selected and the parent names an element, the
// element is re-read through the same path as a Refresh — so switching to
// Console and back, or undoing from the bar while this panel was hidden, lands
// on the element that is still on screen above, rather than on an empty panel.
//
// The mark in `adoptedRef` is what keeps that from undoing **Clear**: clearing
// leaves this panel in exactly the state the effect looks for (no model, a
// retained id), so without the mark the element came straight back one
// round-trip later and the ✕ read as a button that does nothing. `clearPick`
// marks the id it dropped; a later mount starts with no mark, so a panel that
// has just been switched back on still adopts.
const adoptedRef = useRef('');
useEffect(() => {
const objectId = props.restoreObjectId || '';
if (!objectId || props.covered || adoptedRef.current === objectId) return;
if (modelRef.current) return;              // a live selection of our own wins
if (!props.refreshNodeModel) return;
adoptRetained(objectId);
});
// adoptRetained — load the element the Inspector retained, in place: it is not a
// new selection, so nothing scrolls. If it is gone, the Inspector drops it too.
async function adoptRetained(objectId) {
adoptedRef.current = objectId;
keepScrollFor.current = objectId;
const load = loadModel(() => props.refreshNodeModel(objectId));
const serial = modelSerial.current;
if (await load || serial !== modelSerial.current) return;
history.current = [];
forgetElement(GONE);
}
// covered — full screen mounts a second copy of this panel over this one. While
// it is up this copy stays quiet (no published selection, no handles, no
// captures): both used to report their own element, so an undo or a pick could
// land on the one that was hidden. When it closes, this copy catches up with the
// element and the edits the user left it with, and only then reports again.
const [quiet, setQuiet] = useState(!!props.covered);
useEffect(() => {
if (props.covered) { setQuiet(true); return; }
if (!quiet) return;
const objectId = props.restoreObjectId || '';
if (!objectId || !props.refreshNodeModel) {
if (modelRef.current) dropSelection();
setQuiet(false);
return;
}
adoptRetained(objectId).then(() => setQuiet(false));
}, [props.covered]);

// tree — the selected element's ancestors and direct children (see
// readElementTree). Rendered as the breadcrumb at the top of the pinned
// block and as the child chips under it, so the user can walk up or down
// the DOM without going back to the live preview to tap again.
const [tree, setTree] = useState(null);
const modelRef = useRef(null);
// treeSerial — same guard as shotSerial: only the newest tree read may
// write to state, so a slow read for a previously selected element can
// never overwrite the current element's breadcrumb.
const treeSerial = useRef(0);
// crumbsKey — the selection identity; several effects below re-run on it.
const crumbsKey = (model && model.objectId) || '';
// offDecls — declarations switched off with the row checkbox, keyed by property:
// { value, priority }. Switching off removes the declaration from the element
// (so the page shows the result) while the row stays in the list, struck
// through, so one tap brings it back with its value and priority. Per element:
// another selection starts with none.
const [offDecls, setOffDecls] = useState({});
useEffect(() => { setOffDecls({}); }, [crumbsKey]);
// panelRef — this panel's own scroller.
const panelRef = useRef(null);
// pinRef — the pinned identity row, measured to know its height.
const pinRef = useRef(null);
// revealElement — a new selection scrolls this panel back to its top, which is
// where the element's identity, its pinned preview and the Style controls row
// are. Walking the element tree makes this plainest: the tree and the preview
// both live in the sticky block, so without it a hop from a node read at the
// bottom of the panel (a 2 600 px scroller on the fixture below) landed on the
// new element with its own preview and chip row 2 193 px above the viewport.
// Only a *new* element reveals: re-reading the same one (a write, a Refresh, the
// live preview loop) must leave the user where they were reading.
//
// A hop made in this panel's own Element tree does not reveal either. The tree
// moved out of the sticky block into the scroll flow, so the row the user taps is
// already on screen, ~460 px down on a 360 px phone: jumping to the top pulled
// the tree out from under the finger on every sibling step, and walking
// `div#c0 … div#c7` meant scrolling back down after each tap. `keepScrollFor`
// holds the objectId such a hop landed on (set before the model is adopted, so
// a failed hop never sets it and the next pick still reveals). It is kept, not
// consumed: the published snapshot carries it as `inPanelHop` so the Inspector
// skips its own page-level reveal of this card too (see onSelectionChange in
// Inspector.jsx) — every pick resolves a fresh objectId, so a stale mark can
// never match a later selection.
const revealedRef = useRef('');
const keepScrollFor = useRef('');
useEffect(() => {
const objectId = (model && model.objectId) || '';
if (!objectId) { revealedRef.current = ''; return; }
if (revealedRef.current === objectId) return;
revealedRef.current = objectId;
if (keepScrollFor.current === objectId) return;
const panel = panelRef.current;
if (panel) panel.scrollTop = 0;
}, [crumbsKey]);
// rules — the cascade, read-only: every rule that matches the selected
// element, plus the rules it inherits from its ancestors. Answering "which
// class put this value here" is what makes the editable list above
// actionable instead of mysterious — a value coming from a class looks
// permanently uneditable until the rule supplying it is on screen and can
// be brought into `element.style` in one tap.
const [rules, setRules] = useState(null);
const [rulesBusy, setRulesBusy] = useState(false);
// rulesSerial — same newest-read-wins guard as treeSerial/shotSerial.
const rulesSerial = useRef(0);
// pinnedStackHeight — how much opaque chrome the destination of a jump will have
// at the top of the scroller *after* the scroll, which is what a section heading
// has to clear. Deliberately not "the strips pinned right now": at scrollTop 0 the
// rail is still in the flow, but jumping to any section scrolls it into its pinned
// position. Both strips are measured rather than assumed, because the pin grows an
// error line and the rail wraps with enlarged text.
//
// The group chip row is not counted: it is sticky inside the Controls section, so
// it can only pin within its own section and slides away with it. Counting it made
// every jump past Controls overshoot by its height. The spy's reading line uses
// the same two terms, so a tap lands on the chip that ends up lit.
function pinnedStackHeight() {
let height = 0;
for (const node of [pinRef.current, railRef.current]) {
if (!node) continue;
height += node.getBoundingClientRect().height;
}
return height;
}
// scrollToSection — land a section's heading just under the pinned chrome.
//
// Rules and Computed are tabs inside one card, so only one of them is mounted. A
// chip for the other one switches the tab first; the scroll then runs on the next
// frame, after that tab's section node exists.
function scrollToSection(id) {
const wantedTab = id === 'computed' ? 'computed' : 'rules';
const sameTab = wantedTab === rulesTab;
if (!sameTab) setRulesTab(wantedTab);
const run = () => {
const node = sectionRefs.current[id];
const panel = panelRef.current;
if (!node || !panel) return;
const offset = pinnedStackHeight();
const top = node.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - offset - 4;
setActiveId(id);
panel.scrollTo({
top: Math.max(0, top),
behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
});
};
if (sameTab) run();
else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
else setTimeout(run, 0);
}
// syncActiveSection — recompute which section owns the top of the visible region.
//
// Offsets are read live rather than cached: the read happens inside the rAF the
// scroll handler scheduled, so it costs no forced reflow during the gesture, while
// a cache would go stale on every post-render growth (the preview arriving, the
// rules finishing their load, the computed list paging). Sections that are not
// rendered (the other Rules/Computed tab) are skipped, so the spy never reports a
// chip whose section is hidden.
function syncActiveSection() {
const panel = panelRef.current;
if (!panel) return;
const panelTop = panel.getBoundingClientRect().top;
const boxes = [];
for (const section of RAIL_SECTIONS) {
const node = sectionRefs.current[section.id];
if (!node) continue;
const box = node.getBoundingClientRect();
boxes.push({ id: section.id, top: box.top - panelTop + panel.scrollTop });
}
if (!boxes.length) return;
const chrome = (pinRef.current ? pinRef.current.getBoundingClientRect().height : 0)
+ (railRef.current ? railRef.current.getBoundingClientRect().height : 0);
const next = activeSection(boxes, panel.scrollTop + chrome, {
atEnd: isAtEnd(panel.scrollTop, panel.clientHeight, panel.scrollHeight)
});
setActiveId((current) => (current === next ? current : next));
}
// onPanelScroll — the rail follows the scroller through one rAF-coalesced read per
// frame. A scroll event fires many times per gesture; coalescing keeps the rail
// from re-rendering several times inside one frame.
function onPanelScroll() {
if (!spyFrame.current) {
spyFrame.current = typeof requestAnimationFrame === 'function'
? requestAnimationFrame(() => { spyFrame.current = 0; syncActiveSection(); })
: 0;
if (!spyFrame.current) syncActiveSection();
}
}
// pinHeight — keep the section rail pinned directly under the identity row rather
// than on top of it. Both are sticky to this panel's scroller and the rail's offset
// is the *measured* height of the pin above it. `useLayoutEffect`, not `useEffect`:
// the property has to be on the element before paint, or the rail is positioned
// with its fallback for one frame and lands inside the pin.
useLayoutEffect(() => {
const panel = panelRef.current;
if (!panel) return undefined;
const apply = () => {
applyPinHeight(panel, pinRef.current);
applyRailHeight(panel, railRef.current);
};
const stopPin = watchPin(pinRef.current, apply);
const stopRail = watchPin(railRef.current, apply);
return () => { stopPin(); stopRail(); };
}, [crumbsKey, error]);// Seed the rail once the panel has content, and again whenever the selection or
// the visible tab changes: the spy reads live offsets, so it needs no cache, only
// one measurement after a render that could have moved the sections.
useLayoutEffect(() => {
syncActiveSection();
}, [crumbsKey, rulesTab]);
// Drop a pending rAF when the panel goes away, so a scroll handler that fired just
// before an unmount cannot setState on a gone component.
useEffect(() => () => {
if (spyFrame.current && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(spyFrame.current);
spyFrame.current = 0;
}, []);
// The chip row is scrolled into view *after* the new group has rendered: this
// effect runs post-render, so the cards below the row already belong to the group
// the user tapped and the measurement is against the new height. An empty
// `touchGroup` means "no group has been tapped yet", including on the panel's
// first mount.
useEffect(() => {
if (!touchGroup) return;
const reveal = revealRef.current;
if (reveal) reveal();
}, [touchGroup]);
// shotSerial — only the newest capture may write to state. Picks, applies,
// and manual refreshes can overlap, and a slow capture for a previously
// selected element must not replace the current element's preview.
const shotSerial = useRef(0);
// lastShotData — the raw base64 of the capture that is on screen. The live
// re-capture below compares against it and drops a byte-identical image before
// it reaches the DOM: an unchanged element costs no decode, no layout and no
// scroll write, exactly like the Preview panel's own unchanged-frame drop. It
// is also what makes "the preview is live" free on an idle page.
const lastShotData = useRef('');
// manualShotBusy — whether a *user-asked* capture (a pick, an edit, a tap on
// the image, the card header's Refresh) is in flight. The live loop stands down
// while one is: the manual capture is the one the user is waiting for, and it
// may have been asked for *because* the page changed outside the panel.
const manualShotBusy = useRef(false);
// shotLiveBusy — an automatic capture in flight. Cheap guard, but it is what
// keeps a slow page from stacking ticks (the loop also schedules the next one
// only after the previous finished).
const shotLiveBusy = useRef(false);
// captureShot — grab a clipped screenshot of the currently selected
// element. Never throws: a failed capture leaves the previous preview in
// place rather than blanking the panel.
async function captureShot(model) {
// `model` (optional) is the element this capture is *for*. applyModel passes
// the freshly adopted model, because the capture has to be dispatched before
// the preview is touched — see the comment there — and at that moment
// modelRef.current may not be the new element yet.
const m = model || modelRef.current;
const objectId = m && m.objectId;
if (!objectId || !props.captureElementShot) return;
const serial = ++shotSerial.current;
manualShotBusy.current = true;
setShotBusy(true);
try {
const r = await props.captureElementShot(objectId);
// Drop the answer if the selection moved on while it was in flight — an
// answer for an element that is no longer selected would put the wrong
// element's picture above the properties.
if (serial !== shotSerial.current) return;
if (r && r.data) {
// The cached bytes are only replaced together with the image they
// describe. `captureShotLive` compares against this, so it has to be the
// picture actually on screen — updating it on dispatch instead would let a
// failed capture poison the cache and suppress the next identical frame.
lastShotData.current = r.data;
applyShot({ src: 'data:image/png;base64,' + r.data, width: r.width, height: r.height });
}
} catch { /* keep the previous preview */ } finally {
manualShotBusy.current = false;
if (serial === shotSerial.current) setShotBusy(false);
}
}
// applyShot — publish a capture into the strip.
//
// The state object is always *merged*, never replaced, so the `<img>` node is
// never remounted: a browser keeps an image's last painted bitmap up while a
// newly assigned `src` decodes, whereas a fresh node has nothing to paint and
// shows an empty box for that window. Merging is therefore what makes the strip
// go from one capture straight to the next with no blank frame — including from
// one element to another, where the previous element's picture is briefly held
// instead of an empty strip (see applyModel).
function applyShot(next) {
setShot((prev) => ({ ...prev, ...next }));
}
// captureShotLive — the loop's capture. Same clipped screenshot, three
// deliberate differences from `captureShot` above:
//
//   1. `scroll: false` — it never centres the element, because it runs while
//      the user reads and edits (an element off screen still captures: the clip
//      is in document space).
//   2. it never touches `shotBusy`, so an automatic tick cannot make the
//      caption flash "Updating…" or disable the tap-to-refresh button under the
//      user's finger; the size readout on the caption is what moves.
//   3. it does not take a `shotSerial`, so a tick can never cancel a capture the
//      user asked for; instead it drops its own result when a manual capture
//      started (or the selection moved) while it was in flight.
//
// A capture that returns nothing (an element with no box, a detached node, a
// target that refuses viewport-only clips) leaves the previous image alone.
async function captureShotLive() {
const objectId = modelRef.current && modelRef.current.objectId;
if (!objectId || !props.captureElementShot) return;
if (manualShotBusy.current) return;
if (shotLiveBusy.current) return;
shotLiveBusy.current = true;
try {
const r = await props.captureElementShot(objectId, { scroll: false });
if (!r || !r.data) return;
if (manualShotBusy.current) return;
if (r.data === lastShotData.current) return;
const cur = modelRef.current;
if (!cur || cur.objectId !== objectId) return;
lastShotData.current = r.data;
applyShot({ src: 'data:image/png;base64,' + r.data, width: r.width, height: r.height });
} catch { /* keep the previous preview */ } finally {
shotLiveBusy.current = false;
}
}
// The live preview loop. While an element is selected, the pinned capture is
// kept in step with the page instead of only reflecting what this panel did
// last: an edit typed into the page, a field filled from the Preview panel's
// type bar, an animation, or the page's own script all show up here without a
// tap. The pacing (one capture at a time, paused in the background, standing
// down for a manual capture) lives in liveShot.js so it is testable on its own.
useEffect(() => {
const objectId = model && model.objectId;
if (!objectId || props.covered || !props.captureElementShot) return;
const loop = createLiveShot({
capture: captureShotLive,
isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
});
loop.start();
return () => loop.stop();
}, [model && model.objectId, props.captureElementShot, props.covered]);
// loadTree — read the selected element's ancestors and children for the
// breadcrumb / child chips. Best-effort and non-blocking: the property
// lists must not wait on it, and a target that can't answer leaves the tree
// strip hidden rather than showing a broken row.
async function loadTree(m, offset = 0) {
  const serial = ++treeSerial.current;
  setTreeBusy(true);
  try {
    const next = await props.readElementTree?.(m.objectId, offset);
    if (serial === treeSerial.current) setTree(next || null);
  } catch {
    if (serial === treeSerial.current) setTree(null);
  } finally {
    if (serial === treeSerial.current) setTreeBusy(false);
  }
}
// selectAncestor / selectChild — walk one step in the DOM tree. The parent
// helper returns a complete node model, so the result is adopted exactly
// like a fresh pick: same code path as tapping the live preview, which
// keeps the breadcrumb, the pinned preview, the changed-set reset, and the
// highlight all in sync for free.
//
// `keepScroll` is set by the panel's own Element tree only (see keepScrollFor):
// the hop keeps the panel where it is instead of revealing the new element.
function selectAncestor(levels, keepScroll) {
const objectId = modelRef.current && modelRef.current.objectId;
if (!objectId || !props.selectAncestorNode) return Promise.resolve(false);
return loadModel(() => props.selectAncestorNode(objectId, levels).then((m) => {
if (!m) throw new Error('Nothing above this element.');
if (keepScroll) keepScrollFor.current = m.objectId;
return m;
}));
}
// selectRelative — the tree navigator's hop: up `levels` parents, then into
// child `index` (null = stay on the ancestor). See selectRelativeNode.
function selectRelative(levels, index, keepScroll) {
const objectId = modelRef.current && modelRef.current.objectId;
if (!objectId) return Promise.resolve(false);
if (!props.selectRelativeNode) {
if (index == null && levels > 0) return selectAncestor(levels, keepScroll);
if (levels === 0 && index != null) return selectChild(index, keepScroll);
return Promise.resolve(false);
}
return loadModel(() => props.selectRelativeNode(objectId, levels, index).then((m) => {
if (!m) throw new Error('That element is no longer on the page.');
if (keepScroll) keepScrollFor.current = m.objectId;
return m;
}));
}
function selectChild(index, keepScroll) {
const objectId = modelRef.current && modelRef.current.objectId;
if (!objectId || !props.selectChildNode) return Promise.resolve(false);
return loadModel(() => props.selectChildNode(objectId, index).then((m) => {
if (!m) throw new Error('That child is no longer on the page.');
if (keepScroll) keepScrollFor.current = m.objectId;
return m;
}));
}
// applyModel — adopt a freshly built node model: store it, clear the
// previous element's preview immediately (so a stale image never sits above
// a new element's properties), then capture the new one.
function applyModel(m, back = false) {
// A different element means the previous edits' highlight is meaningless
// (the properties belong to the old node). A refresh of the same element
// keeps it.
const prevId = modelRef.current && modelRef.current.objectId;
const sameElement = !!(m && m.objectId === prevId);
if (!sameElement) {
if (back) history.current.pop();
else if (prevId) history.current = [...history.current.slice(-19), prevId];
setFinding(false);
setRules(null);
setChanged([]);
// Re-adopting the retained element (this panel was switched back on, or entered
// full screen) is not a new selection: its edits can still be undone.
if (m.objectId !== props.restoreObjectId && props.onSelectionReset) props.onSelectionReset();
setSheet(null);
}
setModelBoth(m);
setShotBusy(false);
// The preview is cleared only after the replacement is *ready*, never before.
//
// It used to be cleared up front, so the strip went empty on every adoption
// and only filled again one round-trip later: a clipped capture plus its
// decode. On a phone that is a visible hole under the pinned identity row —
// measured at ~250 ms on a local fixture and far longer on a real page, on
// every tap in the element tree or the breadcrumb.
//
// Dispatching the capture *first* is what closes it: `applyShot` writes the
// new bytes into the same <img> node, and a browser keeps an image's last
// painted bitmap up while a newly assigned `src` decodes — so the strip goes
// from one element straight to the next with no empty frame in between. The
// byte cache is then updated only once the new capture has actually landed,
// which preserves the invariant the old up-front reset was protecting (a stale
// cache would otherwise discard the new element's first capture when the two
// happen to be byte-identical).
captureShot(m);
loadTree(m);
loadRules(m);
}
// loadRules — read the matched cascade for the selected element. Same
// non-blocking, newest-read-wins treatment as the tree and the pinned
// preview: the property lists must never wait on the cascade read, and a
// slow answer for a previously selected element must not replace the
// current element's rules.
async function loadRules(m) {
const objectId = m && m.objectId;
if (!objectId || !props.readMatchedRules) { rulesSerial.current++; setRules(null); return; }
const serial = ++rulesSerial.current;
setRulesBusy(true);
try {
const r = await props.readMatchedRules(objectId);
if (serial === rulesSerial.current) setRules(r);
} catch {
if (serial === rulesSerial.current) setRules(null);
} finally {
if (serial === rulesSerial.current) setRulesBusy(false);
}
}

// Dim down the inline-style list while stale after an edit. The page
// recomputes, so we hold the previous model and keep a "refresh" affordance.
// modelSerial — newest-read-wins for selections, like the tree/rules/shot
// serials: a slow hop that lands after a newer hop, a Clear or arming pick mode
// must not bring back the element the user moved away from.
const modelSerial = useRef(0);
function goBack() {
  const id = history.current.at(-1);
  if (!id || loading || !props.refreshNodeModel) return;
  loadModel(async () => {
    const previous = await props.refreshNodeModel(id);
    if (!previous?.node) {
      if (history.current.at(-1) === id) history.current.pop();
      throw new Error('Previous element is no longer available.');
    }
    keepScrollFor.current = id;
    return previous;
  }, true);
}
// GONE — a node model without a node: the element left the page (a framework such
// as React replaced it, or the page reloaded) or the page did not answer.
const GONE = 'This element is no longer on the page. Select it again.';
function requireNode(m) {
if (m && !m.node) throw new Error(GONE);
return m;
}
async function loadModel(fn, back = false) {
const serial = ++modelSerial.current;
setLoading(true);
setError('');
try {
const m = requireNode(await fn());
if (serial !== modelSerial.current) return false;
if (m) { applyModel(m, back); return true; }
return false;
} catch (e) {
if (serial === modelSerial.current) setError((e && e.message) || 'Could not inspect element');
return false;
} finally {
if (serial === modelSerial.current) setLoading(false);
}
}

// pickFromPoint — called by the InspectorView when the user taps the
// preview in "pick" mode (see InspectorView's StylesPanel wiring).
async function pickFromPoint(x, y) {
if (!props.pickNodeAt) return false;
const serial = ++modelSerial.current;
// Taking the serial cancels any read in flight, so that read no longer clears
// `loading` itself. Without owning it here the panel stayed disabled for good.
setLoading(true);
setError('');
try {
const m = requireNode(await props.pickNodeAt(x, y));
if (serial !== modelSerial.current) return false;
if (m) { applyModel(m); return true; }
setError('Nothing selectable at that point.');
return false;
} catch (e) {
if (serial === modelSerial.current) setError((e && e.message) || 'Inspect failed');
return false;
} finally {
if (serial === modelSerial.current) setLoading(false);
}
}

// pickBySelector — select an element by CSS selector text, typed in the
// small field above the property list. A no-preview fallback.
async function pickBySelector(selector = selValue) {
if (!props.selectBySelector || !(selector || '').trim() || loading) return;
setLoading(true);
setError('');
const serial = ++modelSerial.current;
try {
const m = requireNode(await props.selectBySelector(selector));
if (serial !== modelSerial.current) return;
if (m) {
  if (props.pickMode) props.onPickModeChange?.(false);
  applyModel(m);
} else setError('No element matches “' + selector.trim() + '”.');
} catch (e) {
if (serial === modelSerial.current) setError((e && e.message) || 'Selector failed');
} finally {
if (serial === modelSerial.current) setLoading(false);
}
}

// Expose the pick-from-point handler up to the InspectorView so the
// preview tap can be routed here when "pick mode" is on. Runs on every
// render so the ref always closes over the latest props/state; the
// cleanup nulls the ref on unmount so a hidden Styles panel can't leave
// a stale handler wired to the preview.
useEffect(() => {
const ref = props.pickHandlerRef;
if (!ref || props.covered) return;
ref.current = pickFromPoint;
return () => { if (ref.current === pickFromPoint) ref.current = null; };
});
// Publish the selection so the TargetBar above the panels can show the
// element, its rule chips and where an edit lands. The bar is a separate
// component (and can be seen while this panel is hidden), so the data has to
// leave here — but the *selection* stays owned by this panel, which is what
// keeps tap-to-select, the tree, and the pinned preview working exactly as
// before. `onSelectionChange` is optional: without it this panel behaves as it
// always did.
useEffect(() => {
if (!props.onSelectionChange || props.covered || quiet) return;
props.onSelectionChange({
label: model ? elementLabel(model.node) : '',
size: boxSummary(model && model.box),
objectId: (model && model.objectId) || '',
// inPanelHop — this element was reached from the panel's own Element tree, so
// the card is already where the user is looking: nothing should scroll to it.
inPanelHop: !!(model && model.objectId && keepScrollFor.current === model.objectId),
declared: (model && model.inlineProps) || [],
rules: rules || null,
tree: tree || null,
changed: changed || [],
receipt: receipt || [],
editing: sheet ? sheet.prop : '',
// busy — a read of this element is in flight (a selection, a refresh, a
// re-read after an undo). The panel's own header buttons live in the card
// header now, so this is how that header knows to disable Refresh while the
// read it would duplicate is already running.
busy: !!loading || writing
});
}, [model, rules, tree, changed, receipt, sheet, loading, writing, props.covered, quiet]);
// Clear the published snapshot on unmount. The Inspector keeps its own copy so
// the target bar and the receipt survive this panel being switched off — which
// is the point of the store — but it must stop reading a live snapshot that no
// longer has a panel behind it, or the bar would describe an element the panel
// is no longer tracking.
//
// Unmount only, in its own effect. As the cleanup of the publishing effect above
// it ran before *every* re-publish (a read starting, rules or the tree arriving,
// an editor opening), and each `null` reset the Inspector's "already revealed"
// mark — so the next snapshot of the same element counted as a new selection and
// scrolled the page back to this card's top on almost any tap inside it.
const onSelectionChangeRef = useRef(props.onSelectionChange);
onSelectionChangeRef.current = props.onSelectionChange;
useEffect(() => () => { if (onSelectionChangeRef.current) onSelectionChangeRef.current(null); }, []);
// Expose the panel's own actions to the TargetBar above it, so the bar's
// header buttons and breadcrumb are shortcuts into this panel rather than a
// second implementation. The selection stays owned here (with the highlight,
// pinned preview and changed-set reset that go with it); the bar only asks.
useEffect(() => {
const ref = props.panelHandlesRef;
if (!ref || props.covered) return;
const handles = {
  // Move the selection up the tree. `levels` is the hop count readElementTree
  // returns (the same number this panel's own breadcrumb passes), with a label
  // match as a fallback so a crumb from a stale tree still works.
  selectAncestor: (crumb) => {
    if (!crumb) return Promise.resolve(false);
    const list = (tree && tree.ancestors) || [];
    const found = list.find((a) => a && a.label === crumb.label);
    const levels = crumb.levels != null ? crumb.levels : (found && found.levels);
    if (levels == null) return Promise.resolve(false);
    return selectAncestor(levels);
  },
  clear: () => clearPick(),
  refresh: () => refreshStyles(),
  // Pick mode — the parent owns the flag (it routes the preview tap), and
  // this panel owns the side effects (a stale selection is dropped when the
  // mode is armed, the highlight is dropped when it is disarmed). The header
  // button asks through this handle so there is one implementation of the
  // flip rather than a second one that only remembered to set the flag.
  togglePick: () => togglePickMode(),
  // The page navigated or reloaded, so nothing read from it is valid any more.
  documentReplaced: () => {
    const had = !!modelRef.current;
    history.current = [];
    adoptedRef.current = props.restoreObjectId || adoptedRef.current;
    dropSelection();
    if (had) setError('The page reloaded. Select an element again.');
  }
};
ref.current = handles;
return () => { if (ref.current === handles) ref.current = null; };
});
// togglePickMode — switch "pick mode" on or off. When on, tapping the
// live preview selects an element (routed via the parent's stylesActive,
// which also drives the banner PreviewPanel renders over the screenshot).
// The parent owns the flag because it owns the tap routing; we just request
// the flip here, and the parent disarms it after a successful pick.
function togglePickMode() {
if (!props.onPickModeChange) return;
const next = !props.pickMode;
props.onPickModeChange(next);
// Keep the previous selection until the pick succeeds so Back can restore it.
if (!next && props.hideNodeHighlight) {
props.hideNodeHighlight().catch(() => {});
}
}

// setModelBoth — write the model and the ref together.
//
// `modelRef` is what the paths that run *after* a write read: applyEdit takes the
// value an undo has to restore from it, and markWritten asks it which names the
// edit actually wrote. Both used to read a list that had not changed since the
// element was picked, so a shorthand applied to an element with no inline styles
// marked nothing (the longhands were not in the stale list) and a re-edit of a
// property could record an empty "was". Updating both keeps "the model" and "the
// model the ref points at" the same thing, which is the invariant the rest of the
// panel already assumes.
function setModelBoth(next) {
modelRef.current = next;
setModel(next);
}
// Rebuild the inline-props list to reflect an edit we just applied. The
// parent holds the authoritative objectId; here we simply merge the new
// value into the existing list (or add it), and bump a `rev` so the key
// changes and Preact re-renders the row.
function upsertLocal(prop, value, priority) {
const prev = modelRef.current;
if (!prev) return;
let found = false;
const list = (prev.inlineProps || []).map((x) => {
if (x.prop === prop) { found = true; return { prop, value, priority: priority || '' }; }
return x;
});
if (!found) list.push({ prop, value, priority: priority || '' });
setModelBoth({ ...prev, inlineProps: list, rev: (prev.rev || 0) + 1 });
}
// changedNamesFor — the property names an edit of `prop` wrote, as the
// *element* reports them: the typed property plus every declaration of the
// element's own style that the write created (see writtenNames in shorthand.js).
//
// The page is the authority here on purpose. `padding: 30px` is stored by the
// CSSOM as `padding-top/right/bottom/left`, and a shorthand is never a row in
// either list — the computed list cannot even enumerate one — so an edit
// tracked by the typed name alone highlighted and hoisted nothing. Reading the
// names back means only declarations that really exist are marked, and an edit
// that expanded differently than expected still highlights what it wrote.
function changedNamesFor(prop) {
const rows = (modelRef.current && modelRef.current.inlineProps) || [];
return writtenNames(prop, rows.map((x) => x && x.prop));
}
// markWritten — record an edit in the changed set. Called after the post-edit
// read so the expansion above is the one the page produced.
function markWritten(prop) {
const names = changedNamesFor(prop);
setChanged((prev) => {
// Reversed so the property the user actually edited ends up first (markChanged
// unshifts), with the longhands it wrote following it.
let next = prev;
for (const name of names.slice().reverse()) next = markChanged(next, name);
return next;
});
}

// applyInlineSnapshot — fold readElementStyles' answer back into the model.
// The page is authoritative for the element's own inline style: rows come
// back CSSOM-normalised (so `margin: 40px` shows as the longhands the engine
// actually stored, and `#ffe600` as `rgb(255, 230, 0)`), and a property that
// no longer exists on the element simply disappears. The resolved values for
// those same properties are merged into the Computed list, which is what
// keeps a hoisted "changed" computed row from displaying the previous value.
function applyInlineSnapshot(snapshot) {
if (!snapshot || !snapshot.inline) return;
const inline = snapshot.inline || {};
const priorities = snapshot.priorities || {};
const resolved = snapshot.computed || {};
// The base font sizes come back on the same answer (see events.js
// readElementStyles). They are what makes the value-type switch's rem/em and
// font-size percentage conversions real numbers instead of an assumed 16px, so
// they are kept on the model and handed to the edit sheet as its unit context.
const bases = snapshot.bases || null;
const prev = modelRef.current;
if (!prev) return;
const inlineProps = Object.keys(inline).map((prop) => ({
prop,
value: String(inline[prop] || ''),
// The priority the element stores, read back with the value. Without it a
// property the user made `!important` came back looking normal the moment
// anything re-read the page, and the next edit silently dropped the priority.
priority: priorities[prop] === 'important' ? 'important' : ''
}));
const computed = (prev.computed || []).map((row) => (
Object.prototype.hasOwnProperty.call(resolved, row.prop)
? { ...row, value: String(resolved[row.prop] || '') }
: row
));
setModelBoth({
...prev,
inlineProps,
box: snapshot.box || prev.box,
// The serialised style from the same read, so the Declared list groups the
// fresh longhands against a matching cssText (see declaredGroups.js).
inlineCss: typeof snapshot.cssText === 'string' ? snapshot.cssText : (prev.inlineCss || ''),
computed,
bases: bases || prev.bases || null,
rev: (prev.rev || 0) + 1
});
}
// syncFromPage — pull the element's styles after an edit. Best-effort: a
// failed read leaves the model alone rather than blanking the lists.
async function syncFromPage() {
const objId = modelRef.current && modelRef.current.objectId;
if (!objId || !props.readElementStyles) return;
try {
const snapshot = await props.readElementStyles(objId);
if (modelRef.current?.objectId === objId) applyInlineSnapshot(snapshot);
} catch { /* leave the model as-is */ }
}
// revalidate — re-read everything a write (or an undo) can invalidate. The
// inline list is not the only thing that goes stale: the matched-rules read
// carries the element's own `element.style` entry, which is what the target
// bar's origin sentence is computed from. Re-reading only the inline styles
// left that sentence claiming a value the element no longer has, which is the
// one thing the bar exists to get right.
async function revalidate() {
await syncFromPage();
const objId = modelRef.current && modelRef.current.objectId;
if (objId) await loadRules({ objectId: objId });
}

// Serialize writes and their snapshot reads. A timer from an older selection
// must never resolve its target by reading the *new* modelRef.
function enqueueEdit(action) {
  const target = model?.objectId;
  const next = writes.current.then(() => {
    if (!target || modelRef.current?.objectId !== target) return;
    setError('');
    return action();
  });
  writes.current = next.catch(e => {
    if (modelRef.current?.objectId === target) setError(e.message || 'Style change failed');
  });
  const tail = writes.current;
  setWriting(true);
  tail.then(() => { if (tail === writes.current) setWriting(false); });
  return next;
}
function applyEdit(prop, value, priority) {
  return enqueueEdit(() => writeEdit(prop, value, priority));
}
async function writeEdit(prop, value, priority) {
if (!props.setInlineStyleProperty) throw new Error('not connected');
const objId = modelRef.current && modelRef.current.objectId;
if (!objId) throw new Error('element not resolved');
// Read the value this property has *now*, before the write: that is what an
// undo of this change has to restore. recordChange keeps the earliest value for
// a property, so a chain of edits on one property still undoes to the original.
const prevRow = ((modelRef.current && modelRef.current.inlineProps) || [])
.filter((x) => x.prop === prop)[0]
|| findDeclaration(modelRef.current && modelRef.current.inlineCss, prop);
const prevValue = (prevRow && prevRow.value) || '';
const prevPriority = (prevRow && prevRow.priority) || '';
// The engine's answer, not the argument: the write reads the priority back off
// the element (see setInlineStyleProperty), so what the receipt records and what
// the row shows is what is really stored.
const out = await props.setInlineStyleProperty(objId, prop, value, priority);
if (modelRef.current?.objectId !== objId) return;
const applied = (out && out.priority) || '';
// Record the change ABOVE the panels (see the Inspector's recordReceipt): the
// entry has to outlive this panel's mount so the target bar can still undo it
// after the panel is switched off. The priority travels with it so an undo
// restores the declaration's priority as well as its value.
if (props.onRecordChange) {
props.onRecordChange({ prop, from: prevValue, to: value, fromPriority: prevPriority, toPriority: applied });
}
upsertLocal(prop, value, applied);
// Re-read the page so both lists show the value that was just applied (the
// Computed list is otherwise a snapshot that goes stale after an edit, and a
// hoisted "changed" row showing the old value is worse than no highlight), and
// so the target bar's origin sentence describes the declaration that now
// exists — a shorthand is expanded by the CSSOM, so its rules entry has to be
// re-read for the bar to find it.
await revalidate();
// Record the edit so its rows are hoisted + highlighted — after the read, not
// before it, because what has to be marked is what the page *wrote*. The CSSOM
// expands `padding: 30px` into four longhands and those are the rows both lists
// carry, so marking the typed name alone highlighted nothing at all (see
// writtenNames). Only names the element really has are marked.
if (modelRef.current?.objectId !== objId) return;
markWritten(prop);
// Re-capture the pinned preview so the edit is visible in the panel.
captureShot();
}
// applyControl — the touch surface's write path. A thin wrapper around applyEdit,
// for one reason: a control reports a failure in the panel's own error line
// instead of as an unhandled rejection. The write itself is unchanged, so a
// slider release and a typed Apply produce the same receipt entry, the same
// changed-first highlight and the same undo.
async function applyControl(prop, value) {
try {
await applyEdit(prop, value);
} catch (e) {
setError((e && e.message) || ('Could not set ' + prop));
}
}
function removeEdit(prop) {
  return enqueueEdit(() => writeRemoval(prop));
}
async function writeRemoval(prop) {
if (!props.removeInlineStyleProperty) throw new Error('not connected');
const objId = modelRef.current && modelRef.current.objectId;
if (!objId) throw new Error('element not resolved');
// A removal is a change too, and the value it dropped is what undo restores —
// along with the priority it was stored with, so undoing a removal of an
// `!important` declaration brings the priority back with the value.
const prevRow = ((modelRef.current && modelRef.current.inlineProps) || [])
.filter((x) => x.prop === prop)[0]
|| findDeclaration(modelRef.current && modelRef.current.inlineCss, prop);
const prevValue = (prevRow && prevRow.value) || '';
const prevPriority = (prevRow && prevRow.priority) || '';
// What this removal takes off the element: read before the write, since the
// longhands a shorthand wrote are gone from the style the moment it is removed.
const written = changedNamesFor(prop);
await props.removeInlineStyleProperty(objId, prop);
if (modelRef.current?.objectId !== objId) return;
if (props.onRecordChange) props.onRecordChange({ prop, from: prevValue, to: '', fromPriority: prevPriority, toPriority: '' });
// Drop the row entirely so the property returns to its inherited state.
if (modelRef.current) {
setModelBoth({ ...modelRef.current, inlineProps: modelRef.current.inlineProps.filter((x) => x.prop !== prop), rev: (modelRef.current.rev || 0) + 1 });
}
// Nothing left to highlight for a property that no longer exists here — nor
// for the longhands it took with it.
setChanged((prev) => written.reduce((acc, name) => unmarkChanged(acc, name), prev));
// The property now resolves from a class / stylesheet, so its computed value
// changed too — and its `element.style` rule entry is gone, which the bar's
// origin sentence reads.
await revalidate();
captureShot();
}
// toggleDecl — the Declared row's checkbox. Off removes the declaration (a
// normal, undoable removal) and remembers it in offDecls; on writes it back with
// the value and priority it had. Failures land in the panel's error line.
async function toggleDecl(row, on) {
try {
if (on) {
const saved = offDecls[row.prop];
if (!saved) return;
await applyEdit(row.prop, saved.value, saved.priority);
setOffDecls((prev) => { const next = { ...prev }; delete next[row.prop]; return next; });
} else {
if (sheet && sheet.prop === row.prop) closeEditor();
setOffDecls((prev) => ({ ...prev, [row.prop]: { value: row.value, priority: row.priority || '' } }));
await removeEdit(row.prop);
}
} catch (e) {
setError((e && e.message) || ('Could not switch ' + row.prop + (on ? ' on' : ' off')));
}
}
// The undo handlers left this panel with the receipt: the LIST is owned by the
// Inspector now (see its receipt state), which reverses entries against the
// objectId it retains, so an undo works while this panel is switched off. This
// panel only reports the result to its own highlight set, and re-reads the
// element when the parent says a change was reversed (receiptNonce).
function noteUndone(prop) {
// The receipt names the property the user edited; the highlight covers the
// longhands that edit wrote, so the whole group is dropped together.
const written = changedNamesFor(prop);
setChanged((prev) => written.reduce((acc, name) => unmarkChanged(acc, name), prev));
}
function refreshStyles() {
const objectId = modelRef.current && modelRef.current.objectId;
if (!objectId) return;
loadModel(() => props.refreshNodeModel(objectId));
}

// dropSelection — forget the selected element and everything read for it. Shared
// by Clear and by arming pick mode, which used to keep its own shorter copy and
// left the edit sheet, the changed set and in-flight reads behind.
function dropSelection() {
modelRef.current = null;
modelSerial.current++;
shotSerial.current++;
treeSerial.current++;
rulesSerial.current++;
lastShotData.current = '';
setModel(null);
setLoading(false);
setShot(null);
setShotBusy(false);
setTree(null);
setRules(null);
setRulesBusy(false);
setSheet(null);
setChanged([]);
setError('');
}
// forgetElement — the retained element is gone: drop it here and in the Inspector.
function forgetElement(message) {
dropSelection();
if (props.onSelectionReset) props.onSelectionReset();
if (props.onCleared) props.onCleared();
setError(message);
}
function clearPick() {
history.current = [];
setFinding(false);
// Mark the retained id as handled *before* dropping the model: with the model
// gone this panel is in the state the adopt effect looks for, and without the
// mark it re-reads the element the Inspector retained and the ✕ silently undoes
// itself (see adoptRestored above).
adoptedRef.current = props.restoreObjectId || adoptedRef.current;
modelRef.current = null;
dropSelection();
// The receipt describes edits made to the element that was selected, and the
// Inspector owns it: with no selection there is nothing to undo, so it is
// cleared there rather than here.
if (props.onSelectionReset) props.onSelectionReset();
// `onCleared` is the *clear* signal, not the new-selection one `onSelectionReset`
// also fires for: the Inspector retains the last non-empty snapshot (so the
// element's identity survives switching this panel off), and an explicit ✕ is
// the one event that has to drop it. Without this the panel header kept showing
// the element the user had just cleared.
if (props.onCleared) props.onCleared();
setChanged([]);
if (props.hideNodeHighlight) props.hideNodeHighlight().catch(() => {});
}
// Derived hooks must run in both the empty and selected states: opening a
// selector, clearing it, and restoring it must not change hook order.
const inlineRows = (model && model.inlineProps) || [];
const computedRows = (model && model.computed) || [];
const valueIndex = useMemo(
  () => buildValueIndex({ rules: (rules && rules.rules) || [], computed: computedRows }),
  [rules, computedRows]
);
const styledSourceMap = useMemo(
  () => styledSources({ inline: inlineRows, rules: (rules && rules.rules) || [], changed }),
  [inlineRows, rules, changed]
);
const styledNames = useMemo(() => {
  const names = new Set();
  for (const row of computedRows) if (sourceFor(styledSourceMap, row.prop)) names.add(row.prop);
  return names;
}, [computedRows, styledSourceMap]);
const selectorField = h('form', { class: 'inspector__styles-select', onSubmit: e => { e.preventDefault(); pickBySelector(); } },
  h('input', {
    class: 'input inspector__styles-sel', type: 'text', value: selValue,
    placeholder: '#hero, .card, button', 'aria-label': 'CSS selector',
    autocapitalize: 'off', autocorrect: 'off', spellcheck: false, enterkeyhint: 'go',
    onInput: e => setSelValue(e.currentTarget.value)
  }),
  h('button', { class: 'btn inspector__styles-sel-go', type: 'submit', disabled: loading || !props.selectBySelector || !selValue.trim() }, loading ? '…' : 'Select'));
if (!model) {
const previewHidden = props.previewVisible === false;
return h('div', { class: 'inspector__styles', role: 'group', 'aria-label': 'Element styles' },
h('div', { class: 'inspector__styles-empty' },
h('h3', { class: 'inspector__styles-empty-title' }, 'Select an element'),
props.pickMode
? h('p', { class: 'inspector__styles-or' },
previewHidden ? 'The Preview panel is hidden — use a selector below.' : 'Now tap the element in the live preview.')
: null,
h('div', { class: 'inspector__styles-choices' },
previewHidden && props.onShowPreview && !props.pickMode
? h('button', { class: 'inspector__styles-tap', type: 'button', onClick: props.onShowPreview }, 'Show Preview')
: h('button', {
class: 'inspector__styles-tap' + (props.pickMode ? ' is-on' : ''),
type: 'button',
'aria-pressed': String(!!props.pickMode),
disabled: (previewHidden || !props.selectBySelector) && !props.pickMode,
title: previewHidden && !props.pickMode
? 'Turn the Preview panel on to pick elements from the page'
: (props.pickMode ? 'Pick mode on — tap the preview to select' : 'Pick mode off — tap the preview to select'),
onClick: togglePickMode
}, h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
h('path', { d: 'M5 3l14 7-6.5 1.5L10 19 5 3Z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' })
),
h('span', null, props.pickMode ? 'Stop picking' : 'Pick from preview')
),
h('button', { class: 'btn inspector__browse', type: 'button', disabled: loading || !props.selectBySelector, onClick: () => pickBySelector('body') }, 'Browse element tree')
),
h('p', { class: 'inspector__styles-or' }, 'Or enter a CSS selector'),
selectorField,
error ? h('p', { class: 'inspector__style-error', role: 'alert' }, error) : null
)
);
}

const label = elementLabel(model.node);
// boxSize — the identity chip's second line. `cleanSize` drops the `— × —`
// a node with no measurable box produces (a display:none pickup, a detached
// node), because printing that next to the tag is noise pretending to be data.
const boxSize = cleanSize(boxSummary(model.box));
// unitCtx — the real base font sizes the touch surface's unit chips convert with
// (rem from the root, em and % from the parent), read once with the element's
// styles. Without them a `rem` chip would have to guess 16px, and the surface
// falls back to writing px instead (see toUnit).
const unitCtx = model.bases
? { rootFontSize: model.bases.root, parentFontSize: model.bases.parent, fontSize: model.bases.self }
: {};
// The page value index and styled source maps were derived above the empty
// state return, so selecting/clearing an element keeps hook order stable.
// Hoist the properties changed in this session to the top of both lists
// (most recent first) so the edit you just made is the first thing you see,
// rather than something to hunt for in the ~400-row computed wall.
// Declared rows as the author wrote them: the longhands folded back into the
// shorthands the browser serialises (`border: 1px solid …` instead of seventeen
// `border-*` rows), then changed-first by whichever member was edited last.
const groupedRows = groupDeclared(inlineRows, model.inlineCss);
const declaredRows = orderChangedFirst(groupedRows, changed, (row) => changedKey(row, changed));
const orderedComputed = orderChangedFirst(computedRows, changed);
const computedMap = new Map(computedRows.map((r) => [r.prop, r.value]));
const inlineMap = new Map(groupedRows.map((r) => [r.prop, r.value]));
const offRows = Object.keys(offDecls)
.filter((p) => !groupedRows.some((r) => r.prop === p))
.map((p) => ({ prop: p, value: offDecls[p].value, priority: offDecls[p].priority, off: true }));
const listedRows = declaredRows.concat(offRows);
const compactProps = ['border-radius', 'padding', 'background-color', 'color', 'font-size', 'opacity'];
const compactRows = compactProps.map(prop => {
  const corners = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
  const sides = prop === 'padding' ? ['top', 'right', 'bottom', 'left'].map(s => 'padding-' + s)
    : prop === 'border-radius' ? corners.map(s => 'border-' + s + '-radius') : [];
  const parts = sides.map(name => computedMap.get(name));
  const inline = groupedRows.find(row => row.prop === prop);
  const value = inline?.value || computedMap.get(prop) ||
    (parts.length && parts.every(v => v && !v.includes(' ')) ? foldSides(parts) : '');
  const origin = sourceFor(styledSourceMap, sides[0] || prop);
  return { prop, value, priority: inline?.priority || '', source: inline ? 'Inline' : origin?.label || 'Computed' };
}).filter(row => row.value);
// sectionCount — the number a rail chip carries, so the index says how much is in
// each section and not just where the sections are. One definition per section,
// matching the heading's own count where it has one: Controls has none (it is a
// fixed set of widgets, not a list), Declared counts declarations as written (a
// `border` row is one), Rules counts *author* rules only (a user-agent-only list is
// not worth a detour), Computed counts the rows the active filter shows.
function sectionCount(id) {
if (id === 'declared') return inlineRows.length ? groupedRows.length : 0;
if (id === 'rules') return rules && rules.counts ? (rules.counts.author || 0) : 0;
if (id === 'computed') return computedRows.length ? orderedComputed.length : 0;
return 0;
}
return h('div', {
class: 'inspector__styles',
ref: panelRef,
role: 'group',
'aria-label': 'Element styles',
onScroll: onPanelScroll
},
// Sticky block: the selected element's identity stays at the top of the
// panel's scroller while the rows below scroll. Without this the answer to
// "what am I editing?" scrolled away as soon as the user reached the
// "Declared styles" rows.
//
// The **actions** (clear, refresh, pick) are not here: they moved up into the
// card header (Inspector.jsx PanelCard), next to the panel's eye, exactly
// where the other panels keep their own controls. That leaves this row to the
// element's identity — `tag#id.class` plus its box size — which is what the
// row was crowding: three labelled buttons (Clear / Refresh / Pick) on a
// 360 px screen left the identity about 100 px and it ellipsized first, in the
// row the user reads to answer "what am I editing?". One row wide it is
// untruncated, and it is still a button: tapping it copies the selector
// (props.onCopyElement reports the outcome in the status pill above the
// panels), so the label is also how it leaves the inspector.
//
// The **preview is not in here.** It used to be, and the pinned block then
// measured 178 px on a 360 px phone (identity 53 + preview 125) inside a
// 353 px scroller — so the group chip row, pinned to the same scroller, had
// nowhere to pin except `top: 0`, straight on top of it. Measured at
// `scrollTop 1493` on the repo's own fixture: the chip row sat at
// `245 → 354`, the preview occupied that exact band, and the first 109 px of
// the property list were behind it, with the pin's own 178 px still reserved
// underneath. A third of the panel's visible height showed two layers of
// chrome and no rows. The preview is the first row of the scroll flow now
// (below), and the chip row pins directly under this block, which is 53 px.
h('div', { class: 'inspector__styles-pin', ref: pinRef },
h('div', { class: 'canvas-identity' },
// Only while there is somewhere to go back to: a dead arrow took the
// selector's room on every first selection.
history.current.length > 0 && h('button', { type: 'button', class: 'canvas-back', onClick: goBack,
  disabled: loading || writing, 'aria-label': 'Back to previous element' }, h(Icon, { name: 'back', size: 18 })),
h('button', {
class: 'inspector__styles-elem',
type: 'button',
title: 'Copy the selector ' + label + (boxSize ? ' · ' + boxSize : ''),
'aria-label': 'Copy selector ' + label,
onClick: () => { if (props.onCopyElement) props.onCopyElement(label); }
},
h('span', { class: 'inspector__styles-elem-name' }, identityParts(label)),
boxSize ? h('span', { class: 'inspector__styles-elem-size' }, boxSize) : null
),
h('button', { type: 'button', 'aria-expanded': finding, onClick: () => setFinding(!finding) }, 'Find')
),
finding && selectorField,
// The error line belongs *inside* the sticky block, with the element it is
// about. The tree steps (selectAncestor / selectChild) and a failed selector
// both report through here, and they are exactly the actions that can land the
// user scrolled deep into the panel — where an error rendered below the pinned
// block was off screen, so a failed "go to parent" looked like a tap that did
// nothing. No error, no row: the block keeps its height when there is nothing
// wrong.
error
? h('p', { class: 'inspector__style-error', role: 'alert' }, error)
: null,
// The copy confirmation shares the error line's slot: one transient line under
// the identity, so a "Copied 12px" never needs its own row that shifts the
// property list.
copyStatus
? h('p', { class: 'inspector__style-copied', role: 'status' }, '✓ ' + copyStatus)
: null
),
// The preview is always on: it has no toggle, so the element being edited is
// in view as soon as it is selected.
h('div', { class: 'inspector__styles-shotwrap' },
h('button', {
class: 'inspector__styles-shot',
type: 'button',
title: 'Tap to refresh the element preview',
'aria-label': 'Refresh the element preview for ' + label,
disabled: shotBusy,
onClick: () => captureShot()
},
shot && h('img', {
class: 'inspector__styles-shot-img',
src: shot.src,
alt: 'Preview of ' + label,
draggable: 'false'
})
),
h('p', { class: 'inspector__styles-shot-note', role: 'status' },
h('span', null, shotBusy ? 'Updating…' : shot ? 'Tap preview to refresh' : 'Preview unavailable · tap to retry'),
h('span', { class: 'inspector__styles-shot-dims' }, 'Inline edits only')
)
),
// Element tree — the selected element's ancestors as a breadcrumb and its
// direct children as chips, so the DOM can be walked without going back to
// the live preview to tap again. One tap on `main` or `body` beats
// re-picking a possibly overlapping element on a 360 px screenshot.
//
// The receipt strip sits first in the scroll flow, above the tree and the
// property lists: it answers "what did I change, and can I get back?" — which is
// the question immediately after an edit, and the one the "changed" chip alone
// cannot answer. It renders nothing when there is nothing to undo.
receipt.length > 0 && h('details', { class: 'canvas-changes' },
h('summary', null, `Changes (${receipt.length}) · Undo`),
h(Receipt, {
receipt,
busy: writing,
onUndo: (row) => { noteUndone(row.prop); if (props.onUndo) props.onUndo(row); },
onUndoAll: () => { setChanged([]); if (props.onUndoAll) props.onUndoAll(); },
// Tapping a changed value reopens its editor on the value that is on the
// page now, so the strip at the top of the panel is also the shortest way
// back to the property that was just changed.
onEditRow: row => openEditor({ prop: row.prop, value: row.to, priority: groupedRows.find(r => r.prop === row.prop)?.priority })
})),
h('div', { class: 'inspector__tree', 'aria-busy': String(treeBusy || loading) },
  tree ? h('div', { inert: treeBusy || loading ? '' : undefined }, h(TreeNavigator, {
    tree, pad, onTogglePad: () => setPad(!pad),
    onPage: offset => loadTree(model, offset),
    onEdit: () => {
    setRulesTab('rules');
    railRef.current?.querySelector('[data-view="rules"]')?.focus({ preventScroll: true });
    const bottom = panelRef.current.querySelector('.inspector__tree').getBoundingClientRect().bottom;
    panelRef.current.scrollTop += bottom - pinRef.current.getBoundingClientRect().bottom;
    },
    onSelect: (levels, index) => {
      if (!treeBusy && !loading) selectRelative(levels, index, true);
    }
  })) : treeBusy ? h('p', { role: 'status' }, 'Reading elements…')
    : h('button', { type: 'button', class: 'btn', onClick: () => loadTree(model) }, 'Retry element tree')
),
h('div', { class: 'inspector__styles-jump', ref: railRef, role: 'group', 'aria-label': 'Element tools' },
  [['applied', 'Applied styles'], ['rules', 'Style'], ['computed', 'Computed']].map(([id, title]) => h('button', {
    class: 'inspector__styles-jump-chip' + (rulesTab === id ? ' is-on' : ''),
    type: 'button', key: id, 'data-view': id, 'aria-pressed': String(rulesTab === id),
    onClick: () => {
      const panel = panelRef.current;
      if (rulesTab === id) panel.scrollTop = 0;
      else {
        setRulesTab(id);
        const treeBox = panel.querySelector('.inspector__tree').getBoundingClientRect();
        panel.scrollTop -= Math.max(0, pinRef.current.getBoundingClientRect().bottom - treeBox.bottom);
      }
    }
  }, title))
),
rulesTab === 'applied' && h('div', { class: 'canvas-styles', ref: el => { sectionRefs.current.controls = el; } },
  compactRows.map(row => h(CanvasProperty, { ...row, key: model.objectId + ':' + row.prop,
    onApply: applyEdit, onEdit: info => openEditor({ ...info, mode: inlineMap.has(info.prop) ? 'edit' : 'override' }) })),
h('button', { type: 'button', class: 'inspector__styles-override', onClick: () => openEditor({ mode: 'add' }) }, '+ Override'),
h('details', { class: 'canvas-more' }, h('summary', null, 'More style controls'),
h(StyleControls, {
// Keyed by element: a new selection remounts the surface, which is what resets its
// group tab to what the new element needs and its box-model edge to padding top.
key: 'touch-' + ((model && model.objectId) || 'none'),
ctx: { declared: inlineRows, computed: computedRows },
unitCtx,
label,
// The colours this page already uses for a property, one tap away — the panel's
// value index answers it, so the swatches cost no page read.
swatchesFor: (prop) => valuesFor(valueIndex, prop, 6).map((r) => r.value),
onApply: applyControl,
// The value button and the colour swatch open the same editor a declared row
// opens: exact typing, the value-type switch, the unit row and the page's own
// suggestions live there, and no touch control replaces them.
onEdit: (prop, value) => openEditor({ prop, value }),
// A disclosure, not an action: the property browser is a block in this panel, so
// the same tap that opens it closes it.
onAddProperty: () => openEditor({ mode: 'add' }),
addOpen,
disabled: loading,
// The panel scrolls the chip row back into view when the group changes; the
// surface publishes the row and its own post-render reveal.
tabsRef,
revealRef,
onGroupChange: setTouchGroup
})
)),
rulesTab !== 'applied' && h('div', { class: 'inspector__styles-section', ref: (el) => { sectionRefs.current.declared = el; } },
h(RulesView, {
key: model.objectId,
selectionKey: model.objectId,
editor: {
  computedMap, inlineMap,
  pageValues: (p) => valuesFor(valueIndex, p, 8).map((r) => r.value),
  onApply: async (p, v, priority) => {
    await applyEdit(p, v, priority);
    flashHighlight(p);
  }
},
inlineDecls: listedRows,
rulesData: rules,
rulesBusy,
changed,
highlightedProp,
computedRows: orderedComputed,
styledSourceMap,
styledNameSet: styledNames,
tab: rulesTab,
onTabChange: setRulesTab,
rulesRef: (el) => { if (el) sectionRefs.current['rules'] = el; },
computedRef: (el) => { if (el) sectionRefs.current['computed'] = el; },
onToggleInlineDecl: toggleDecl,
onEditInlineDecl: (row) => openEditor({
mode: 'edit',
prop: row.prop,
value: row.value,
priority: row.priority || (findDeclaration(model.inlineCss, row.prop) || {}).priority || '',
isInline: true
}),
onOverrideDecl: (info) => openEditor({
mode: 'override',
prop: info.prop,
value: info.value,
originSelector: info.originSelector,
originValue: info.originValue,
isInline: inlineMap.has(info.prop)
}),
onAddProperty: () => openEditor({ mode: 'add' })
})
),
h(StyleEditSheet, {
mode: sheet ? sheet.mode : null,
prop: sheet ? sheet.prop : '',
value: sheet ? sheet.value : '',
priority: sheet ? sheet.priority : '',
originSelector: sheet ? sheet.originSelector : '',
originValue: sheet ? sheet.originValue : '',
isInline: sheet ? !!sheet.isInline : false,
suggestions: COMMON_CSS,
computedMap,
inlineMap,
pageValuesFor: (p) => valuesFor(valueIndex, p, 8).map((r) => r.value),
onApply: async (p, v, pr) => {
await applyEdit(p, v, pr);
flashHighlight(p);
},
onRemove: removeEdit,
onCopy: handleCopyValue,
onClose: closeEditor
})
);
}
