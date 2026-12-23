# Files modal — edit any text file, preview images

## Overview

- **Text files** (`.js`, `.ts`, `.json`, `.md`, `.py`, `.yml`, `.sh`, …) open in the existing CodeMirror editor with syntax highlighting, save/revert, and Ctrl/Cmd+S.
- **Unknown extensions** with text content (e.g. `LICENSE`, `.gitattributes`, dotfiles) are detected by an 8 KiB NUL-byte sniff and open in the editor too.
- **Images** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.ico`) open in a preview pane that renders the bytes through a single `<img>`; an SVG is a script-disabled image document there, exactly like a raster bitmap.
- **SVG** is both text and image; the preview is the default, and the preview header has an **Edit** button to switch the same file into the CodeMirror editor.
- **Other binaries** stay disabled in the file list, same as before.
- **Full screen** — the modal opens in split view (file list and editor/preview together). The full-screen button in the open file's bar hides the list and fills the window; tapping it again brings the split view back.

## Usage
Tap the **Files** item in the file toolbar dropdown (next to the composer). The modal opens over the file list on the left/top and an empty state on the right/bottom, with a two-row header: the first row holds Up, the **Files** title, the inline path-edit toggle (pencil), a folder filter toggle (magnifier), Refresh, and Close; the second row is a scrollable breadcrumb strip with room to breathe.

Inside the editor/preview pane, one row holds the file name and its actions (Manage, Find, Draft Craft, Revert, Save). On phones every action but Save shows only its icon, so the row fits at 360 px, and a long file name is cut with an ellipsis.

The browser is **not capped at the project root**: you can navigate up (via the **Up** button, any breadcrumb segment, or by tapping the pencil icon to type an absolute path and press **Go** or Enter; the undo arrow beside Go returns to the breadcrumbs, while Close stays in the row) to browse and edit files anywhere under the user's home directory. With `MOUAIF_ALLOW_ANY_ROOT=1` set on the server, the whole filesystem is reachable. The Up button and breadcrumb stop at the natural boundary (home, or `/` when allow-any-root is on) rather than at the project root, so the list never asks the server for a directory the home guard would reject.

Each folder name in the breadcrumb is independently tappable to jump directly to that ancestor, and the magnifier button opens an inline filter strip to narrow entries in the current folder.

| Tap on a list row | Result |
|-------------------|--------|
| Folder (`›`) | Recurse into that folder |
| Text file (`.js`, `.json`, …) | Editor opens with the file content |
| Text file with no extension (`LICENSE`) | Editor opens (sniffed as text) |
| Image (`.png`, `.jpg`, …) | Preview opens in the right pane |
| SVG (`.svg`) | Preview opens by default; **Edit** in the header swaps to the editor |
| Other binary | Row is greyed out and not tappable |

### Right-hand pane modes

- **Editor** — header shows the relative path (muted directory prefix + bold filename, with a `•` when dirty), **Find in file** (`Ctrl/Cmd+F`), **Draft Craft**, **Revert** + **Save** buttons, the CodeMirror host, and a compact status footer (`size`/`edited` + file extension or `unsaved`). Syntax highlighting uses the One Dark palette (readable on the dark editor surface), not the light `defaultHighlightStyle`. Every button is 28 px in a 41 px bar, so the editor keeps maximum room for code on narrow phones. Save is plain until there is something to save, then it is filled with the accent color. Leaving or closing with unsaved changes opens an in-modal confirmation sheet instead of a browser alert.
- **Preview** — header shows the relative path, **Edit** (only for SVG) + **✕** to close the preview (in full screen it closes the modal), the centered image, and a status row with the file size and MIME type. Every previewable image, SVG included, is painted by one `<img>` whose `src` is the `data:` URL the server returned. An SVG loaded that way is a separate document with scripting disabled: `<script>`, `on*` handlers, `<foreignObject>` HTML content and external fetches do not run. See **Why the SVG preview is an image, not markup** below.
- **Empty state** — "Pick a file from the list to start editing, or tap an image to preview it."

The two panes never appear together. Opening a text file clears the preview, opening an image clears the editor and destroys the CodeMirror view to free memory. If the open file has unsaved changes, opening an image asks to discard them first, as opening another file does. When you tap several files quickly, only the last one you tapped opens, even if an earlier read finishes after it.

Each editor save stages its own temporary file beside the destination before replacing it. If two tabs save the same file, both saves can finish without corrupting the file; the last completed replacement wins.

### Split view and full screen
The modal opens in **split view** by default. On tablet/desktop the file list sits on the left (34% width, up to 340 px) and the editor/preview on the right. On phones the list is stacked above the editor. While no file is open, the list and the empty state share the body. Once a file or image is open, the list shrinks to fit its rows, up to 36% of the body, and scrolls past that. The editor gets the rest of the space.

When a file or image is open, its bar has a **full-screen button** after a hairline divider. Full screen hides the file list and the modal's top bar, and on wider screens the modal grows to fill the window. The file's bar is then the only one, with a single Close button at its right end.

The button keeps its place in the file's bar in both states, and shows which one is on:

- **Off:** arrows pointing outward, no highlight, named "Full screen".
- **On:** arrows pointing inward, highlighted in the accent color, named "Exit full screen".

It is not shown while no file is open. Switching never reloads or closes the file, so the text, unsaved changes and save state are kept. To leave a full-screen image without closing the modal, exit full screen first.

