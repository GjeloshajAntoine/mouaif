# Tool Tree

## Overview

The tool tree is a compact, hierarchical list that shows every tool the model can use, with inline authorization controls (and, in project settings, checkboxes for visibility). It replaces the old stacked permissions UI and chip toggles with a single thin tree that is the same in the chat view, the composer's tool popup, and project settings.

## Usage

### Chat view

The tree sits below the system prompt. One list, [Tool groups](tool-groups.md) (`frontend/src/toolGroups.js`), decides which tool belongs to which group, so the chat tree, the composer popup, project settings, the preset tree, and the agent editor always agree. It shows one group per tool family:

- **shell / subagent** — one row per native tool family, each with its own Off / Ask / Allow segment (an `ask_user` leaf inside the Chats row is Off / Ask only)
- **subagent** — delegate a task to a nested AI call
- **File tools** — read_file, list_files, search_files, write_file, edit_file
- **One group per MCP server** — configured servers always render, even when stopped; stopped servers fall back to the cached tool list from their last run. Its switch edits the server for this chat (there is no separate server-level on/off); each leaf switch edits one tool.
- **Chats and mouaif families** — the native chat and app tools render as **Chats** (`list_chats` … `list_chat_attachments`, the five artifact tools, plus `show_chat_app`, `ask_user`, `task`, `report_progress` and `webpreview`) and **mouaif** (`get_settings` … `list_projects`, plus `restart_app`, `list_features`, `group_cli` and the schedule tools), each listing its own tools as child rows. They are families exactly like **File tools**: the row's `Off / Ask / Allow` segment edits one gate (`tools.chats` / `tools.mouaif`), and both in the chat view and in project settings each child tool carries its own `Off / Ask / Allow` override segment. `restart_app` and `list_features` are children of the mouaif row — they act on the app itself, like `get_settings`, so the family gate governs them too. `show_chat_app`, `ask_user`, `task`, `report_progress` and `webpreview` are children of the chats row — they act on a chat, like `list_chats` — so its gate governs them, while `ask_user` keeps its binary Off / Ask leaf segment and `report_progress` is answered without an approval card at all. `groupToolNames` / `childToolName` in [ToolTree.jsx](../../frontend/src/components/ToolTree.jsx) own the row-to-function resolution, and `groupAuthKey` / `toolPermission` / `isBinaryTool` in [toolGroups.js](../../frontend/src/toolGroups.js) own the gate and segment rules for every surface.

#### Only the switch in chats

In the chat view and the composer tool popup, a row that has an `Off / Ask / Allow` switch shows only the switch, with no checkbox. The checkbox said the same thing: a tool set to Off already read unchecked, and checking it restored Ask. The switch now does what the checkbox did:

- A tool left out of the chat's selection reads **Off**, even when its gate says Ask, so the switch never shows a hidden tool as available.
- Picking **Ask** or **Allow** on a row that is not fully on first selects it for the chat, through the same path the checkbox used (`toggleToolGroup`: it adds the tools to the selection and restores an Off family or server gate to Ask, keeping Off siblings Off), then saves the picked mode. On a family or server row, every tool of the row is selected.
- Picking **Off** only writes the mode.

The categories of a [simplified tool view](simplified-tool-view.md) have no checkbox either, since every tool under them has its own switch. Rows without a switch keep their checkbox: Agent files and Skills in the popup. Project settings and the preset tree retain their checkboxes. The [agent editor](agent-tool-permissions.md) uses the same compact, single-line rows as project settings, including on phones. It adds Inherit to the segment instead of showing a checkbox. `ToolTree` takes `hideControlledCheckboxes` for this, and [toolSwitch.js](../../frontend/src/components/chat/toolSwitch.js) holds the switch rules both chat surfaces share.

Each group row has:

- a **checkbox** (settings, and chat rows without a switch) that toggles every child tool at once — it shows a **half-check (indeterminate)** state when some but not all of the group's child tools are on, so a partial selection is visible at a glance. Only *selectable* children count: a project-disabled child (a locked skill, a tool the project switched off) is left out of both counts, so a group whose every available child is on reads fully checked instead of a dash no tap could ever clear.
- the group name
- a short one-line description (truncated, with a tooltip for the full text)
- a **collapse chevron** (only when there is more than one child)
- a **count badge** (`3/5`) when partially checked
- an **authorization segment** (`Off / Ask / Allow`) — every group row and every child tool row carries one, MCP and the Subagent / Chats / mouaif / File tools families included: each MCP server row edits that server's override (`mcp.servers.<slug>`) while showing the *effective* mode, each MCP child row edits `mcp.tools.<composedName>`, a family row edits its family gate, and each native child row edits that leaf's override (`Off / Ask` for `ask_user`). The compact tree does not show a separate override-reset button.

Checkbox changes save immediately and stick even when you tap quickly, while MCP servers are still starting, or before the tool list has finished loading — a later catalog load never puts back an older selection.

Leaf rows are individual tools. Their checkboxes (or, in chats, their names, since the rows carry only a switch) and names indent one step (`0.5rem`) under the parent row’s column, with a vertical branch line showing the hierarchy. The indentation is shared by the popup, transcript card, and settings tree, including when text is enlarged. Only the checkbox and the switch are clickable — the row text is inert, so tapping a name never toggles anything accidentally. Tools that have been called in the current chat show a blue dot (`●`). Calling a tool never checks it: the server refuses a call to a tool you switched off, and that refusal no longer switches the tool back on for later turns.

A project can replace these groups in the chat with its own categories: see [Simplified tool view](simplified-tool-view.md).

### Project settings

Settings → Project shows the same tree, with each group row carrying its **authorization segment** on the same line: `Off / Ask / Allow` (or `Off / Ask` for a binary leaf like `ask_user`). Group checkboxes derive their checked/half-checked/unchecked state from their child leaves (`every(t => t.checked)`), so unchecking every leaf in a family or MCP server unchecks the parent box (`0/N`) rather than leaving it checked, and re-checking the group or a leaf clears `off` overrides consistently. Checking a single leaf inside a family or MCP server that is currently `off` restores the parent gate to `ask` while pinning its sibling leaves to `off`, so only the tapped leaf turns on. The group checkbox is a shortcut for `Off ↔ Ask`; the segment is the only way to pick `Allow`. Controlled checkboxes in `ToolTree` restore their prop-driven `checked` and `indeterminate` DOM state immediately on change before invoking the handler, so an async save (or a failed save) never leaves a stale browser-flipped checkmark behind. MCP renders exactly like the chat view: one expandable row per configured MCP server, falling back to `server.tools` when a server is stopped so its child checkboxes remain available (and using the server's own gate when no tools have been discovered yet). Each discovered MCP tool is a child checkbox, backed by `mcp.tools.<composedName>` React state: unchecking creates an `off` override and checking clears that override (and restores a server-level `off` to `ask` when needed) so the tool inherits its server/default mode. The leaf label omits the repeated `mcp__<server>__` prefix while retaining the composed name as its stable ID. The server checkbox remains the server override's `Off ↔ Ask` shortcut, and the segment edits the per-server override. The row description states whether the mode is an override or inherited (`override: ask` / `default (ask)`). Auto-approve patterns (the `allowlist` mode) are still honored when present in the project file, but the settings tree no longer renders a textarea for them — edit them from the raw `.mouaif.json` / `.mcp.json` in Technical details.

The settings tree replaces the old "Tool permissions" list — the UI is identical to the chat view so the mental model is the same: one tree, one place to look. Like the chat tree, groups with more than one nested tool start collapsed. The `ToolTree` holds its own collapse state, so a group the user expands stays open across SettingsProject re-renders (a checkbox or segment change only re-renders the tree in place). Because MCP server groups load asynchronously behind the native groups, `ToolTree` seeds any collapsible group that appears *after* its initial collapse set is built — so a late-arriving server group starts collapsed too — while an explicitly expanded group is preserved (the `flip` handler marks it `touched`, so the seed loop skips it).

File tools inherit from the `tools.file` family gate. A leaf checkbox can persist a more-specific `tools.<tool_name>` `off` override, which disables one operation without changing its siblings; stale per-file `ask` entries do not tighten a family-level `allow`. The parent checkbox updates the family and all visible leaves together, so it settles directly on checked or unchecked rather than briefly becoming indeterminate. The authorization segment edits the shared family default while preserving explicit `off` leaf overrides.
