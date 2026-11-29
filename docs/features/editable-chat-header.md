# Editable chat view header bar

## Overview

The chat view header bar can be customized directly in place (WYSIWYG) by long-pressing the header bar. Edit mode highlights the live header rows and opens a compact tray panel directly beneath the header so elements can be dragged between the top row, the second row, and the tray — or added with one tap. Elements that have more than one shape carry a variant button, so the same element can be compact on a phone and labelled on a wider frame.

## Usage

1. Open any chat view.
2. **Long-press** (hold for ~400 ms) anywhere on the chat header bar (outside the back button or text inputs) to enter edit mode.
3. The live header bar switches into WYSIWYG edit mode and a tray panel appears directly below it:
   - **Drag any element** directly in the top row or second row to reorder it or move it to the other row.
   - **Drag an optional element into the tray** below the header to hide it from the header bar.
   - **Drag an element from the tray** back into either row to place it.
   - **Tap ＋ on a tray chip** to add that element without dragging. It goes into the row it prefers (the top row, or the second row for model-area elements).
   - **Tap the variant button** on a tray chip (for example `On / off text` or `Dot only`) to switch the shape the element will take when it is added.
4. Tap **Reset** to restore the default layout, or **Done** (or press `Escape` / browser back) to exit edit mode.

The back button and the chat title remain required so navigation is never lost.

### Elements that start in the tray

One element exists but is not in the header until it is added:

| Element | What it does | Variants |
| --- | --- | --- |
| **Trace switch** | Turns this chat's NDJSON trace file on or off, and shows the current state. | `On / off text`, `Dot only` |

## Notes

- An element is added or removed at any time; nothing here edits the chat itself, except the trace switch, which turns the chat's trace file on or off.
- A saved layout is upgraded, not replaced: an element introduced after it was saved appears in the tray, and everything already placed stays where it is.
- The header wraps when it holds several added elements, so no control is pushed off the edge on a phone.

## Related

- [Chat UI](./chat-ui.md) — the header bar, transcript, and composer.
- [Chat working folder](./chat-working-folder.md) — how a chat's shell and file tools change directory.
