# Inspector Styles panel

## Overview

**Canvas** places the live element preview, resizable DOM navigator and compact style editor together. Below the navigator are three tabs: **Applied styles** has quick controls for the element's main properties, **Style** lists the CSS rules that match it, ready to edit, and **Computed** shows resolved values. Edits affect the open page, not project files.

## Usage

### Try rounder corners on a button

1. [Connect to a page](./inspector.md#getting-started). In **Styles**, tap **Pick from preview**, then tap a button. This example uses **Save trail** (`button#save`).
2. Expand Styles to full screen. Check the selector and the small preview to make sure you picked the button, not its container.
3. Tap **+** beside `border-radius` to increase the value from `13px` to `14px`. Valid edits apply automatically. If the property isn’t listed, choose **+ Override** and search for it.
4. Check **Computed** for the value Chrome uses. To revert, expand **Changes** and tap the undo arrow before leaving the selection. **Back** closes the editor without undoing your work.

![Full-screen Styles with a primary button selected in the element tree and its compact property controls below](./images/inspector/canvas-360.png)

[See the edit and undo controls](./inspector-non-destructive-editing.md) or [check the value in Console](./inspector-js-console.md).

### Select and navigate

1. **Pick from preview** — arm the picker, then tap an element in the preview. A successful pick disarms it. Alternatively, **Browse element tree** starts at `body`, even with Preview hidden.
   Scrolling keeps the picker active. You can also enter a selector such as `#save` and tap **Select**.
2. **Check the element** — the header shows its selector and size. Tap it to copy the selector. The live preview below it is always shown; tap it to refresh it.
3. **Navigate** — swipe vertically on the pad for siblings, sideways for parent or child. Tap breadcrumbs to climb up to eight levels. **Find** opens selector search. **Back** appears beside the selector once there is a previous element to return to (up to 20 in this panel); it does not navigate the web page. Clear resets that history.
4. **Resize** — drag the handle at the right edge of the navigator or focus it and use Up/Down, Home or End. In its breadcrumb row, **List** switches to a scrolling outline with numbered siblings and children, six children per page, and **Pad** restores gesture navigation.
5. **Change it with touch controls** — in the **Applied styles** tab, **More style controls** edits the element with chips, sliders and swatches instead of typed values: six group tabs (**Layout**, **Spacing**, **Size**, **Text**, **Colour**, **Effects**), segmented chips for enumerated properties, sliders with **− / +** steppers and a **Fine / Coarse** step switch, a tappable box model, and colour rows offering colours the page already uses. It shows only the controls that apply to the element and writes the element's own inline style. See [Inspector touch controls](./inspector-touch-controls.md).
6. **Edit a property** — in **Applied styles**, use the compact field or tap **⋯** for details. You can also tap a declaration in **Style**. Untick an inline declaration to remove it temporarily. Tick it again to restore its value and priority while this element remains selected.
7. **Check priority** — if a rule still wins, check **Computed**. Choose **Tools → !important** to raise the inline declaration's priority.
8. **Undo before navigating** — use the change receipt to revert one or all edits. Selecting a different element clears the receipt, not the changes on the page.
9. **Nudge numbers** — use the compact steppers or opacity slider. Expand **More style controls** for layout, spacing and the other groups.
10. **Add a property** — in **Applied styles**, tap **+ Override** below the compact fields. In **Style**, use **+ Add property** to type a declaration, or **Browse properties** to search the catalogue.
11. **Refresh** — **⋯ → Refresh styles** in the card header re-reads the element's styles after an external change. **Computed** shows resolved values, so an edit can be confirmed even when something else overrides it. Refresh is disabled while a read is in flight; the menu appears once an element is selected.
12. **Read and edit what the page styled** — **Computed** opens on **Styled**: only the properties the page actually sets on the element — its inline style, your edits, and every declaration a stylesheet rule supplies (an ancestor's rule only for inherited properties such as `color` or `font-family`). Browser defaults are left out. Each row names where its value comes from (`element.style`, `.card`, `inherited from body`, `changed here`), and **every row is tappable**: it opens the inline editor on the value the page has now, and the edit lands on `element.style` as an override. **Show** switches between **Styled / Inline / Changed / All**. **All** is the full ~400-row read-out, including defaults, which are labelled *browser default*. Search matches property names *and* resolved values. The line under the search states the filter in force in words (`Showing 24 of 406 · styled by the page`). Rows page in steps of 60; scrolling to the end pages the next step in on its own, and **Show N more** jumps ahead from anywhere. A page never ends in the middle of a property family, so `background-image` is never hidden while its siblings show.
13. **See where a value comes from** — **Style** lists every rule that matches the element and its ancestors, most specific first, each with its selector, its `@media` condition, and its declaration count. Tap a rule's header to fold it, and tap a declaration to open the inline editor pre-filled with that property and value. Inherited rules and **Browser defaults** are grouped at the end, collapsed until you tap them.
14. **Clear** — **⋯ → Clear selection** in the card header clears the selection, chip, preview, tree strips, and page highlight. Switching the panel off and on re-adopts the retained element; only an explicit Clear drops it.

## Why a change may look different

- The **element preview** is a region capture. A live capture does not scroll the page; manual captures centre the element first. Its height is fixed at 14% of the screen height (88–192 px at the default text size), so switching elements does not move the rows below.
- **Each rule lists what its author wrote.** Chrome also reports every shorthand as longhands; those sit behind **Show N longhands** at the end of the rule, which says how many are overridden. The filter searches them too. In an overridden declaration only the name is struck through, so its value stays readable.
- An override changes `element.style` on the selected element. A stylesheet rule marked `!important` can still win. Use **Computed** to check the result, and **Changes** to restore the previous inline value.
- A property **must be non-empty** to apply or remove, and an empty value is refused, because `setProperty(prop, '')` removes the declaration rather than doing nothing.
- `useLiveDeclaration` validates on input and cancels superseded timers. Invalid or empty input is not written. StylesPanel serializes edits and checks the element identity before writing. After a write the snapshot includes computed values and current dimensions.
- Applying a shorthand may add **longhands** instead of the shorthand you typed (`margin: 40px` can appear as its four sides). Each longhand is listed and editable, and a shorthand edit highlights every declaration it wrote.
- **Changed properties come first** in both lists, with an accent bar and a `CHANGED` chip. The highlight is cleared when a different element is selected, kept across **Refresh**, and dropped when a property is removed.
- **The receipt is the way back.** Each session-receipt row reopens that property's editor on the value the page now has, and its ↺ button reverses the change. A removed property offers only the undo.
- **Every Computed row is tappable** and shows its source on a second line. The list is flat — one hairline between rows, no per-row card — because it is a read-out of up to ~400 values, and each row reads `property: value` with the value in a shared right-hand column. The default **Styled** view keeps the list to the handful of values the page set, so a 44 px target per row is affordable; **All** is still paged. The source is worked out from the cascade the panel already reads for **Matched rules** (see `styledProps.js`): shorthands a rule declares are credited to their longhands, `initial` resets from a shorthand are not counted as styling, and user-agent rules and `@media` blocks that do not apply are excluded.
- **The cascade scan sees every stylesheet rule.** On targets where the CSS domain gives no node id, **Matched rules** falls back to an in-page walk of `document.styleSheets`. The walk detects group rules (`@media`, `@supports`, `@layer`) by their missing selector. With CSS nesting, every style rule carries a `cssRules` list, and the old check skipped all of them.
- When **Preview** is hidden, use the tree or CSS selector instead of **Pick from preview**.
- The empty state explains itself: what the panel is for, and — once pick mode is on — what to do next.

## Related

- [Inspector touch controls](./inspector-touch-controls.md) — the chips, sliders, box model and property browser this panel leads with.
- [Inspector value types](./inspector-value-types.md) — switching a value between length, number, percentage, and keyword.
- [Inspector](./inspector.md) — the host tab and its other panels.
- [Inspector target-origin model](./inspector-target-origin.md) — which element, which rule, and where an edit lands.
