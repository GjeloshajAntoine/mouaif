# Tool Tree — implementation notes

> Agent-facing reference for [`docs/features/tool-tree.md`](../../features/tool-tree.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

### Component

`ToolTree.jsx` (`frontend/src/components/ToolTree.jsx`) renders the tree. Props:

```jsx
{
  groups: Array<{
    id, name, description?, checked, disabled?, disabledReason?, title?,
    control?: any,                 // right-aligned Preact node (e.g. auth segment)
    extra?: any,                   // below-row node (e.g. allowlist disclosure)
    tools: Array<{ id, name, description?, title?, checked,
                   disabled?, disabledReason?, used? }>
  }>,
  onToggleGroup: (groupId, checked) => void,
  onToggleTool: (groupId, toolId, checked) => void,
  collapsedByDefault?: boolean,
  alwaysExpanded?: boolean
}
```

Project settings renders the tree with `collapsedByDefault: true`, so nested groups start closed and expand on tap. `alwaysExpanded` remains available for callers that want the children permanently visible with no collapse control.

### Group builders — one row shape everywhere

`ToolTree` is only the renderer; the `groups` array is produced by three builders in the same module. All three emit the **same row content** for a native tool — `name`, a `shortDesc`-clamped `description`, and the full text as `title` — so a tool reads identically wherever it is listed:

All three builders iterate the same `TOOL_GROUPS` array, so a tool that moves between groups moves on every surface at once (`groupAuthKey(id)` resolves a row's gate).

| Builder | Caller | Checked state comes from | Authorization control |
|---|---|---|---|
| `buildToolGroups(catalog, mcpServers, filter, usedTools)` | chat tools card (`chat/cards.js`), composer popup (`chat/ToolPopup.jsx`), prompt preset (`SettingsPrompts.jsx`) | the per-chat `tools` filter (`null` = all on) | yes — `ToolAuthSeg`, injected by the caller as `control` |
| `buildSettingsToolGroups(catalog)` | `SettingsProject.jsx` | the project's `tools.<name>.mode` | yes — `ToolAuthSeg` (via `toolModeSegs`) |
| `buildAgentToolGroups({ choices, restricted, selected, mcpServers, catalog })` | `SettingsAgents.jsx` | the agent's `tools` allowlist | no — see below |

`buildAgentToolGroups` takes the tool catalog (from `GET /api/tools/list`) purely to fill in the native rows' descriptions and tooltips; without it every single-tool row rendered as a bare checkbox + name, which is what made `subagent` look unlike its chat-view counterpart. It intentionally attaches **no** authorization segment: an agent allowlist decides which tools the nested call may use, while `Off / Ask / Allow` is a project-level setting shown in Settings → Project and the chat view.

### Disabled rows explain themselves

A greyed-out control with no reason is a dead end, so every `disabled` row carries a `disabledReason` string that the tree renders under the row (`.tool-tree__reason` for groups, `.tool-tree__leaf-reason` for leaves) and in the row's `title` tooltip. MCP server groups are **no longer disabled** — servers are always on and their group/leaf checkboxes flip the per-chat or per-server tool filter. The `disabled` pattern still covers project-locked groups (agent files, skills) in the chat popup.

### Short descriptions

`shortDesc(text, max = 40)` clamps catalog descriptions to one line:

- Cut at the first sentence boundary (`. `) when it fits
- Hard-cap at `max` chars with an ellipsis
- The full text survives in the row's `title` tooltip

### Auto-check on use

When a `tool_call` SSE event arrives, `markToolUsed(state, refs, name)` in `stream.js`:

1. Adds the tool to `state.usedTools` (the dot badge)
2. If the per-chat filter is an explicit array and the tool is missing, calls `state._toggleTool(name, true)` to check it
3. Re-renders the tools card in place

`state.usedTools` is reset when the chat switches.

### Toggle races

`toggleTool` delegates to `toggleToolGroup`, so single rows and group rows share one code path. Four rules keep a tapped checkbox from reverting:

- **An overlapping tap never skips the Off → Ask restore.** After the PATCH, the restore runs for every wanted name the *live* filter still selects, even when a newer tap or catalog refresh replaced `state.tools` meanwhile. It used to bail out in that case, so checking two Off tools quickly saved both in the filter but left the first gate Off and its checkbox snapped back. A name unchecked again before the PATCH landed is skipped and stays Off.

- **Derive from the live filter.** The next filter is always computed from the current `state.tools`, and the write keeps the current catalog object, so a catalog refresh landing between taps is not overwritten.
- **The background catalog load keeps the live filter.** `/api/tools/list` can take seconds (MCP cold start). When it resolves, `useChatState` keeps `tools.current.filter` instead of restoring the filter captured at chat load — previously a checkbox flipped during that window snapped back in the tree while the PATCH had saved the new value.
- **Known names include cached MCP rows.** The "all on" snapshot and the collapse-to-`null` check use `knownToolNames(state)`: the live catalog plus each MCP server's cached `tools` list when it has no live entries (the same fallback `buildToolGroups` renders). Snapshotting only the live catalog while a server was starting silently unchecked all its rows, and toggling one of those rows was a no-op. The collapse check compares membership, not size, so stale names in a stored list do not pin the chat. Re-enabling from the implicit all-on state stays `null`.

A toggle for an unknown name does not PATCH but still re-renders the card, so a DOM checkbox the browser already flipped snaps back to the real state. PATCH ordering itself is handled by `updateChatBound` (per-chat queue + per-field tickets).

### Group expansion survives toggles

The chat tools card rebuilds the tree in place on every checkbox toggle (`updateToolsCard` → `replaceChild`). To keep the currently expanded sections open instead of snapping shut, the card persists the collapse set on `state._toolTreeCollapsed` and passes it back as `initialCollapsed` on the rebuilt tree (via the `onCollapseChange` callback). `ToolTree` seeds its `collapsed` state from `initialCollapsed` when provided.

### Indeterminate (half-check) state

A group whose child tools are partially selected renders its checkbox in the browser's `indeterminate` state (with `aria-checked="mixed"`), so a partial selection is visually distinct from both "all on" and "all off". Because `indeterminate` is a DOM-only property — it has no HTML attribute — it is passed as a vnode prop (`indeterminate: halfChecked`) on the group `<input>`. Preact applies it as a DOM property on every render (it is on the `HTMLInputElement` prototype), and only rewrites `checked` when that value actually changes, so a toggled child never clobbers the half-check and, once every child is on, the prop sends `false` and the half-check clears instead of sticking. The custom checkbox CSS paints this state as a contrasting horizontal bar. It is purely presentational: clicking the group checkbox still runs the normal `onToggleGroup` handler (check → all on, uncheck → all off).

The composer popup's tree is rebuilt from `state.tools`, a mutable bag value, so a tool toggle rewrites it without itself re-rendering the `ToolPopup`. The chat tools card re-renders imperatively via `updateToolsCard`, but the popup needs a Preact re-render too — `useChatState` bumps `toolDataStamp` on every tool toggle so the popup recomputes its groups and keeps the half-check, expanded groups, and child states in sync. `state._updateToolsCard` bumps it too, so a tool marked used mid-turn (`markToolUsed`) shows its dot in an open popup, not only in the card.

### Settings auth groups

Authorization keys in the project file:

| Tree group | Auth key | Modes |
|---|---|---|
| shell | `tools.shell` | off / ask / allowlist / allow |
| subagent | `tools.subagents` (+ `tools.subagent` leaf override for launch) | off / ask / allowlist / allow |
| webpreview | `tools.chats` (+ `tools.webpreview` leaf override) | off / ask / allow |
| report_progress | `tools.chats` (+ `tools.report_progress` leaf override) | off / ask / allow (no prompt card) |
| ask_user | `tools.chats` (+ `tools.ask_user` leaf override) | off / ask (binary) |
| File tools | `tools.file` | off / ask / allowlist / allow |
| Chats | `tools.chats` (+ per-function overrides) | off / ask / allowlist / allow |
| mouaif | `tools.mouaif` (+ per-function overrides) | off / ask / allowlist / allow |
| (each MCP server) | `mcp.authorization.servers.<slug>` (segment + group checkbox) | off / ask / allowlist / allow |

The settings tree renders one group per configured MCP server (group checkbox = that server's override's `Off ↔ Ask`, segment = the full per-server authorization override showing the effective mode). Servers always render, even when stopped: `/api/tools/list` only reports running servers, so the settings page loads the merged server list from `/api/mcp/servers` and falls back to the cached tool list on the server record.

`buildSettingsToolGroups` in `SettingsProject.jsx` maps each group to its auth state and attaches the segment as `control`. The group checkbox maps to `off ↔ ask`; `allow` is only reachable via the segment so a stray tap never escalates privilege.

### Chats and mouaif: multi-tool families

Chats and mouaif are multi-tool families, built exactly like File tools: the children are ordinary native functions, and one gate covers them. `TOOL_GROUPS` in `frontend/src/toolGroups.js` holds every group and the function names under each; `src/tools/appToolNames.js` owns the operation names and schema fields. See [Tool groups](../../features/tool-groups.md) for the model and the generated server mirror.

Every row is a real function, so nothing needs an alias:

- child ids **are** function names, so `groupToolNames(group)` returns them directly and `childToolName(group, toolId)` is the identity. The per-chat filter stores function names, so both chat surfaces (`cards.js`, `ToolPopup.jsx`) go through those shared helpers rather than mapping ids themselves; `scripts/test-mouaif-tool-toggle.mjs` asserts both import and call them and fails if either re-inlines the rule;
- the row segment edits the family gate (`tools.chats` / `tools.mouaif`) in one write, the same as `tools.file`; project settings also renders a per-function segment for a leaf override;
- the group checkbox stays the filter shortcut it is everywhere else, and it never touches the other family;
- `src/tools/authorization.js` resolves every leaf through `FAMILY_OF` (see [Tool groups](tool-groups.md)), so the gate and its leaves follow the same precedence as the file family.

Do not re-inline the row-to-function rule at a call site: the first fix did exactly that, landed in the popup and missed the card, and the card's checkboxes wrote a tool the server does not have. `scripts/test-mouaif-tool-categories.mjs` covers the rendered shape, `scripts/test-mouaif-tool-toggle.mjs` the resolvers and the family segment, and `scripts/test-mouaif-tool.js` the server table.

### One authorization control for every tool

`ToolAuthSeg` in `frontend/src/components/settings/toolAuth.js` is the single component that renders a tool's `Off / Ask / Allow` choice. Every surface uses it, so `subagent` is not special-cased anywhere — it goes through the same loop, the same props, and the same markup as `shell`, `task`, `ask_user`, and the file-family gate:

| Surface | Call site | Radio group |
|---|---|---|
| Chat tools card | `frontend/src/components/chat/cards.js` (`groupAuthKey`) | `chat-auth-<tool>` |
| Composer tool popup | `frontend/src/components/chat/ToolPopup.jsx` (`AuthSegment` wrapper) | `popup-auth-<tool>` |
| Project settings tree | `toolModeSegs` in the same module, re-exported by `frontend/src/components/settingsProjectUi.js` | `sp-<label>` |
| Generic settings card | `frontend/src/components/settings/ToolSettingCard.jsx` | `sp-<id>` |

Component contract: `tool` (authorization key), `name` (label / `aria-label`), `mode`, `allowlist`, `modes` (`TOOL_MODE_CHOICES` or `ASK_USER_MODE_CHOICES` for binary tools), `namePrefix` (so two cards on one page never share a radio group), and `onPick(mode, allowlist)`. `allowlist` mode displays as **Ask** and the patterns survive every mode change except `allow`, which clears them — the behavior each surface previously re-implemented by hand.

Every gated row writes exactly one key — its `groupAuthKey` — so there is no row shape that loops over its children.

MCP segments are shared with the chat view through `McpAuthSeg` in the same module (which also computes the layered effective mode via `mcpEffective`); per-server writes go through `PUT /api/tools/authorization` with `{ mcp: { servers: { <slug>: ... } } }` and a `null` clears the override.

Server overrides are keyed by the server's canonical *slug*, but a hand-edited `.mcp.json` may key one by its display *`id`* instead — the two differ whenever the id contains characters `slugify` collapses (e.g. `id: "chrome-debug"` → `slug: "chrome_debug"`). A mismatch used to make the settings checkbox for that server silently show the shared default (wrongly reporting `default (ask)` / on) because the override was never found. `getAuthorization` in `src/tools/authorization.js` re-keys `mcp.servers` and the authorize-time lookup onto slugs (`mcpServersBySlug`), and `setAuthorization` also cleans the stale id-twin on write, so an id-keyed override reads and clears correctly regardless of which key the file uses.

### Filter semantics

The per-chat `tools` filter (chat record):

- `null` — all tools enabled (default)
- `[]` — no tools enabled
- `["shell", "read_file"]` — explicit selection

Checking every tool collapses the filter back to `null`; unchecking from `null` snapshots the full catalog minus the toggled tool.

### Styling

`frontend/src/tool-tree.css` — thin rows (`min-height: 26px` groups, `24px` leaves), `0.72rem` font, name and description on the same line separated by a space, ellipsis truncation. The `.tool-tree__control .seg__pill` override shrinks the auth segment to fit inside a row. Disabled rows get `.is-disabled` (reduced opacity, struck-through name) plus the inline `.tool-tree__reason` / `.tool-tree__leaf-reason` explanation text.
