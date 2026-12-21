# Editable chat view header bar

## Overview

The chat view header bar can be customized directly in place (WYSIWYG) by long-pressing the header bar. Edit mode highlights the live header rows and opens a compact tray panel directly beneath the header so elements can be dragged between the top row, the second row, and the tray. The tray renders each element itself, so what you drag is exactly what you get.

## Usage

1. Open any chat view.
2. **Long-press** the header for about 400 ms, outside Back, inputs, and menus. Hold a control and drag it without lifting your finger, or release to enter edit mode without moving anything.
3. The live header bar switches into WYSIWYG edit mode and a tray panel appears directly below it:
   - **Drag any element** in either row to reorder it or move it to the other row. A line marks the insertion point. Drop on either half of a neighbouring control to swap their order, or drag an item between the title and usage to split the pair.
   - Every element has its own bordered surface and gap by default. On phones the default layout places **Back, title, Settings, and Tools** on the first line, **usage** on a separate line below, and **model / thinking** on the following row. The icons stay in normal flow rather than floating across rows.
   - To opt into grouped presentation, put the items together in the top row (title before usage, or the two icons in either order) and tap **Stack title & usage** or **Stack icons**. **Unstack** returns them to independent controls without changing their order. Existing saved grouping choices are preserved.
   - Release outside the rows and tray to cancel the move. A tap without dragging leaves the layout unchanged.
   - **Drag an optional element into the tray** below the header to hide it from the header bar.
   - **Drag an element from the tray** back into either row to place it. The tray shows the live element, so it appears in the header in the same shape you dragged.
   - Tray elements are drag-only: tapping one does nothing, so an element whose live shape is a chat-bound button cannot fire a chat action from the tray.
   - While a drag is in progress, text selection and the long-press context menu are suppressed so the gesture stays a drag.
4. Tap **Reset** to restore the default layout, or **Done** (or press `Escape` / browser back) to exit edit mode.

The back button and the chat title remain required so navigation is never lost.

### Elements that start in the tray

One element exists but is not in the header until it is added:

| Element | What it does | Variants |
| --- | --- | --- |
| **Trace switch** | Turns this chat's NDJSON trace file on or off, and shows the current state. | `On / off text`, `Dot only` |

## Related

- [Chat UI](./chat-ui.md) — the header bar, transcript, and composer.
- [Chat working folder](./chat-working-folder.md) — how a chat's shell and file tools change directory.
