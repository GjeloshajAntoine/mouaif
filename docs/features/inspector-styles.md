# Inspector Styles panel

## Overview

**Styles** shares one selected element between **Tree**, **CSS** and **Adjust**. The selector and tool switch stay pinned. The live crop scrolls away so the editor has room on a phone. Edits affect the open page, not project files.

## Usage

In **CSS → Rules**, tap **＋ Add property** under `element.style`. Type a property name and tap a suggestion, or press `:` to move to its value. Type a value or choose a suggestion. Tap **Tools** for visual controls and `!important`. **Apply** or Enter saves; **Cancel** or Escape discards the draft.

Tap an inline or matched author declaration to edit in place. Matched edits override only the selected element. Choose **More…** before editing for the full sheet, including copy and inline removal. Disabled and overridden declarations use a strike-through.

![Tree with three distinguishable child selectors](./images/inspector/workspace-tree-360.png)

![Editing padding with the change receipt and explicit actions](./images/inspector/workspace-css-360.png)

Open the **Inspector** tab, connect to a page, and turn on the **Styles** panel (its chip in the panel bar). Then:

1. **Pick from preview** — arm the picker, then tap an element in the preview. A successful pick disarms it. Alternatively, **Browse element tree** starts at `body`, even with Preview hidden.
   > A tap only counts as a pick if it survives the preview's tap-vs-pan guard (see [Inspector](./inspector.md)), so a tap that turns into a scroll selects nothing and correctly leaves pick mode armed. Pick mode is disarmed by a *successful* pick only — if a tap seems to do nothing, the status pill above the panels reports a tap that could not reach the page.
   > You can also type a CSS selector (e.g. `#hero .card`) in the small field and tap **Select**. This works even when the preview is hidden.
2. **Check the element** — tap the identity to copy the selector. Tap the crop to refresh it.
3. **Switch tools** — the pinned Tree / CSS / Adjust row keeps the selection.
4. **Walk the tree** — use the breadcrumb to climb up to eight levels at a time. Full-width rows show nearby siblings; indented rows are direct children, six per page. The number is the position among siblings. Tap a row to select it, then **Edit CSS** on the selected row to edit it. Up/Down moves focus, Enter activates the row, Left selects the parent. **Drag pad** restores the gesture-driven three-column view.
5. **Change it with touch controls** — the **Style controls** section edits the element with chips, sliders and swatches instead of typed values: six group tabs (**Layout**, **Spacing**, **Size**, **Text**, **Colour**, **Effects**), segmented chips for enumerated properties, sliders with **− / +** steppers and a **Fine / Coarse** step switch, a tappable box model, and colour rows offering colours the page already uses. It shows only the controls that apply to the element and writes the element's own inline style. See [Inspector touch controls](./inspector-touch-controls.md).
6. **Edit a property** — tap a declaration in **CSS → Rules**. The editor replaces that row. Apply or cancel before leaving CSS; switching tools discards an unsubmitted draft. Unticking an inline declaration removes it temporarily. Tick it again to restore the value and priority while this element remains selected.
7. **Check priority** — if a rule still wins, check **Computed**. Choose **Tools → !important** to raise the inline declaration's priority.
8. **Undo before navigating** — use the change receipt to revert one or all edits. Selecting a different element clears the receipt, not the changes on the page.
9. **Nudge numbers** — in **Adjust**, use steppers or sliders for supported numeric properties.
10. **Add a property** — use **＋ Add property** to type a declaration, or **Browse properties** to search the catalogue.
11. **Refresh** — the refresh button in the card header re-reads the element's styles after an external change. **Computed** shows resolved values, so an edit can be confirmed even when something else overrides it. Refresh is disabled while a read is in flight or nothing is selected.
12. **Read and edit what the page styled** — **Computed** opens on **Styled**: only the properties the page actually sets on the element — its inline style, your edits, and every declaration a stylesheet rule supplies (an ancestor's rule only for inherited properties such as `color` or `font-family`). Browser defaults are left out. Each row names where its value comes from (`element.style`, `.card`, `inherited from body`, `changed here`), and **every row is tappable**: it opens the inline editor on the value the page has now, and the edit lands on `element.style` as an override. **Show** switches between **Styled / Inline / Changed / All**. **All** is the full ~400-row read-out, including defaults, which are labelled *browser default*. Search matches property names *and* resolved values. The line under the search states the filter in force in words (`Showing 24 of 406 · styled by the page`). Rows page in steps of 60; scrolling to the end pages the next step in on its own, and **Show N more** jumps ahead from anywhere. A page never ends in the middle of a property family, so `background-image` is never hidden while its siblings show.
13. **See where a value comes from** — **Matched rules** lists every rule that matches the element and its ancestors, most specific first, each with its selector, its `@media` condition, and its declaration count. Rules are collapsed to their header; tap one to open it, and tap a declaration to open the inline editor pre-filled with that property and value. The section is collapsed by default and browser-default rules are filtered out behind a **Show N browser default rules** line.
14. **Clear** — the ✕ in the card header clears the selection, chip, preview, tree strips, and page highlight. Switching the panel off and on re-adopts the retained element; only an explicit ✕ drops it.

## Implementation notes

`readElementTree` returns child pages with absolute indices, not page-local positions. A navigation step asks Chrome for a fresh model. Late style responses are checked against the selected object ID. The tree and rules use separate read counters.

- Edits land on the **element's inline style** only (`element.style`). That wins the cascade on the element and is fully reversible with **Remove**. Changing the stylesheet itself is out of scope; **Matched rules** shows what a rule supplies and lets you override it on the element.
- A property **must be non-empty** to apply or remove, and an empty value is refused, because `setProperty(prop, '')` removes the declaration rather than doing nothing.
- A declaration the browser rejects is **reported, never silently dropped**. The editor validates on every keystroke and disables **Apply**; the write is also read back and compared, because a shorthand (`padding: 30px`) is stored as its longhands and reading the typed name back returns nothing.
- Applying a shorthand may add **longhands** instead of the shorthand you typed (`margin: 40px` can appear as its four sides). Each longhand is listed and editable, and a shorthand edit highlights every declaration it wrote.
- **Changed properties come first** in both lists, with an accent bar and a `CHANGED` chip. The highlight is cleared when a different element is selected, kept across **Refresh**, and dropped when a property is removed.
- **The receipt is the way back.** Each session-receipt row reopens that property's editor on the value the page now has, and its ↺ button reverses the change. A removed property offers only the undo.
- **Every Computed row is tappable** and shows its source on a second line. The list is flat — one hairline between rows, no per-row card — because it is a read-out of up to ~400 values, and each row reads `property: value` with the value in a shared right-hand column. The default **Styled** view keeps the list to the handful of values the page set, so a 44 px target per row is affordable; **All** is still paged. The source is worked out from the cascade the panel already reads for **Matched rules** (see `styledProps.js`): shorthands a rule declares are credited to their longhands, `initial` resets from a shorthand are not counted as styling, and user-agent rules and `@media` blocks that do not apply are excluded.
- **The cascade scan sees every stylesheet rule.** On targets where the CSS domain gives no node id, **Matched rules** falls back to an in-page walk of `document.styleSheets`. The walk detects group rules (`@media`, `@supports`, `@layer`) by their missing selector. With CSS nesting, every style rule carries a `cssRules` list, and the old check skipped all of them.
- The **element preview** is a region capture. A live capture does not scroll the page; manual captures centre the element first.
- When **Preview** is hidden, use the tree or CSS selector instead of **Pick from preview**.
- The empty state explains itself: what the panel is for, and — once pick mode is on — what to do next.

## Related

- [Inspector touch controls](./inspector-touch-controls.md) — the chips, sliders, box model and property browser this panel leads with.
- [Inspector value types](./inspector-value-types.md) — switching a value between length, number, percentage, and keyword.
- [Inspector](./inspector.md) — the host tab and its other panels.
- [Inspector target-origin model](./inspector-target-origin.md) — which element, which rule, and where an edit lands.
