# Tool card expanded view

## Overview

Every tool call the model makes renders as a compact card in the transcript: one line with the verb (`Ran`, `Read`, `Edited`, …), the call arguments, a result summary, and a status dot. Tapping the row expands the card: the header unclips to show the whole request, and what came back appears below it. The request is shown once, in the header, and is not repeated above the result.

## Usage

Tap a tool card's header row to expand or collapse it, or focus it and press Enter/Space. Headers have a 44px minimum touch target and announce their expanded state. See [Readable tool approvals and results](./tool-card-usability.md).

| Tool | Expanded card shows |
| --- | --- |
| `shell` | The exit meta line, then stdout and stderr |
| `read_file` | The resolved path, then the file body |
| `write_file` | The written content, capped at 2000 lines / 200 000 chars |
| `edit_file` | A line-by-line diff with add/remove gutters |
| `list_files`, `search_files` | Results under one path label per directory, nested by depth — the search's scope, its query, then wrapped match rows |
| `subagent` | The nested conversation as chat rows |
| Any other tool (app tools, MCP, custom action) | The result as labelled rows and lists, or its text; see [Default view](#default-view) |
| `webpreview` | The captured URL and mode, then the status line |

### Default view

A tool without a view of its own shows structured data in a readable form instead of JSON:

- Each field is a label with its value. `dueInSeconds` reads **Due in seconds**, on/off values read **Yes** or **No**, and dates use your local format.
- A state such as `running` or `failed` has a colored dot.
- A list shows one entry per item, with its name, state, text and remaining short fields. The first 30 items are shown.
- Multi-line text keeps its line breaks in a code block.
- **Raw result** appears when the view reworded, shortened or left out something. Open it for the original fields as JSON. Secret-looking fields stay hidden in both.
- An MCP tool that answers with JSON text gets the same view. Plain text and images are shown as they are, in the order the tool sent them.
- A result with nothing in it says **No output.**

Behavior notes:

- **The request is shown once.** Opening a card wraps its header so the full command, path or arguments are readable with their line breaks; closing it returns the header to one line. A subagent header always stays on one line, because its conversation contains the task.
- **The collapsed head reads the same from either row.** A card is built either from its call row (the live stream) or from its result row alone (the tail-first chunked render, a pagination page, a reconcile). Both now show the call's one-line arguments; before, the result-first card lost them for every type but shell/subagent, so the same call read `Read | ok` or `Read | src/a.js lines 1-50 | ok` depending on which row the render reached first.
- **A listed path or a matched line wraps, never clips.** These rows used `text-overflow: ellipsis`; the expanded card is the only place a result is readable, so a clipped row meant the content was nowhere.
- **Successful cards default to collapsed.** If the user explicitly opened a running card, its successful result keeps it open. A deliberate collapse also survives the result. Automatic live expansion alone does not override the default.
- **Failed cards auto-expand**, so the error is visible without a tap. A rejected `report_progress` call uses a regular tool card with the request and validation error, not a progress bar. You can fold and reopen it.
- **One scroller per card.** The card body is the only part of an expanded card that scrolls vertically. The arguments block, the live or final output, and a hook note's before/after values all grow inside it and scroll with it, so on a touch screen a swipe never gets caught by a smaller box nested inside the card. A request over 1000 characters or 12 lines keeps the one-line header and starts folded under **show full request**, so output is not buried; opening it reveals the full request inside that same body's height cap (`scripts/test-tool-card-single-scroller.js`).
- **A long request and its output share one box.** When a shell request is long enough to fold, the opened command and its output sit in the same terminal box, with no divider between them.
- **Long output scrolls inside the card**, capped at 40% of the viewport height.
- **Result bodies build on first expand.** The structured preview is created the first time a card opens and is cached on the element, so a tool-heavy transcript does not pay for DOM it never shows.

## Related

- [Chat UI](./chat-ui.md)
- [Chat transcript rendering](./chat-transcript-rendering.md) — rows are reused rather than rebuilt, so an expanded card survives a reconcile pass.
- [Chat streaming performance](./chat-streaming-performance.md)
- [Live tool preview](./live-tool-preview.md) — output streamed while a tool is still running.
- [Shell tool](./shell-tool.md)
- [Native file tools](./file-tools.md)
