# MCP — Model Context Protocol servers

## Overview

`mouaif` includes an **MCP client** that connects to any [Model Context Protocol](https://modelcontextprotocol.io/) server. MCP servers provide third-party integrations (such as databases, custom APIs, browser automation, or search) over stdio or HTTP transports. Once a server is configured, its tools are automatically made available to the AI assistant in your chat sessions.

Enable [MCP Apps](mcp-apps.md) per project to render interactive tool views using the official AppBridge SDK. Initial sandbox hosting supports direct HTTP; normal text/image results remain available when an app cannot render.

## Usage

### Scope: global or per-project

Every MCP server can be configured in one of two scopes:

- **Global (App-wide)** — configured in **Settings → MCP**. Available across all registered projects and chats.
- **Project-scoped** — saved in your project's `.mcp.json` file so it can be committed and shared with team members.

A project sees both scopes. When two servers have the same **slug** (the part of a tool name between `mcp__` and `__`, for example `shared_fs`), the project server wins. The tool list and calls use that server even if the global one was already running. Other projects can still use the global server.

Where you open MCP settings determines where new servers are saved. Adding, importing, and installing servers all use that same destination:

- **Settings → App defaults → MCP servers** (`#/settings/mcp`) — manages app-wide servers, the app-wide default MCP permission (`Off / Ask / Allow`), batch lifecycle (**Start all** / **Stop all**), search/status filtering, **Import JSON** / **Copy JSON**, and inline discovered-tool drawers.
- **Settings → This project → MCP servers** (`#/settings/mcp?projectDir=…`) — the project's single MCP control center. It combines:
   - **Quick actions** to **Browse store**, **+ Add server**, **Import JSON** (paste Claude Desktop / Cursor `mcpServers`, VS Code `servers`, `.mcp.json`, or a single server object), and **Copy JSON** (secret-redacted snippet).
   - **Default MCP permission** (`Off / Ask / Allow`) for the project.
   - Tap a server's name or status header to open its settings. The header shows the runtime state beside the name, while permission and runtime actions stay separate below and wrap on narrow screens.
   - **Server cards** (app entries first, then project entries, sorted alphabetically within each scope) use compact density with state-tinted borders (green when running, red when errored, dimmed when off), a command/URL chip, and a tinted controls bar showing scope, transport, OAuth / configured-key badges, per-server `Off / Ask / Allow` permission with **Reset**, inline expandable **tools drawer** with per-tool `Inherit / Off / Ask / Allow` overrides, **Start / Restart / Stop / ↻ / Logs** controls, and **Start all / Stop all** plus live search and status filter chips.
   - **On-the-fly MCP app** fold to build or import a single-file interactive HTML/JS view for the project.

Each server card carries its lifecycle controls (**Start** / **Restart**, **Stop**, **↻** refresh on a ready server, and **Logs** when stderr output is buffered). There is no separate **Enabled** switch — the per-server authorization mode is the enable signal: `off` disables a server (never startable, tools hidden), anything else leaves it enabled (startable on demand). Feedback for lifecycle actions stays **inline on the card**, with a **Details** button opening the full error and stderr modal.

### Importing or exporting MCP JSON

Tap **Import JSON** on the MCP page (or **Fill from JSON** when adding a single server) to paste standard configurations directly:

- `{ "mcpServers": { "name": { "command": "npx", "args": [...] } } }` (Claude Desktop, Cursor, Windsurf)
- `{ "servers": { ... } }` or `{ "servers": [ ... ] }` (VS Code, mouaif `.mcp.json`)
- A single server object or a `"name": { ... }` snippet

The sheet previews the servers, counts environment and header keys, and can start imported servers immediately to discover their tools. Imports are saved to the app or project according to where you opened the MCP page. If only some servers save, retry in the same sheet to submit just the failed entries. The sheet skips entries it already confirmed as saved.

- **Fill from JSON** replaces the previous fill. Switching from stdio to a remote server clears the previous command and environment; switching back clears remote headers and OAuth settings. A new fill with manual headers replaces the previous OAuth selection.
- **Copy JSON** on the list or in the editor copies a `mcpServers` template. Replace or remove the `<KEY_NAME>` placeholders for environment and header values before importing. Explicit HTTP and SSE transports survive a copy and import, even for an HTTP URL ending in `/sse`. Inside a server map, `inputs` and `authorization` are valid server names.
- **OAuth client credentials** require manual setup. Bulk import skips these entries, and the editor ignores client secrets in JSON. Use **+ Add server → Fill from JSON** for the individual HTTP or SSE entry, check the client ID, and enter the client secret in the editor before saving.

**Import format and storage format differ.** You can paste a `servers` map keyed by name, but mouaif stores servers in an array. If the destination `.mcp.json` already has a `servers` map, mouaif refuses to overwrite it. Back up the file before converting it, or import into **App defaults** to leave the project file untouched.

### Adding a server

1. Open **Settings → App defaults → MCP servers** to add a shared server, or **This project → MCP servers** to add a project-only server.
2. Tap **+ Add server**. Fill in:
   - **Name** — a short label (e.g. `filesystem`).
   - **Transport** — `Stdio` for a local child process, `HTTP` for an MCP Streamable HTTP endpoint, or `SSE (legacy)` for a server that only speaks the older HTTP+SSE transport.
   - **Command** — stdio only; the executable to spawn (e.g. `node`).
   - **Arguments** — stdio only; tap **Add argument** for each argv entry (e.g. `path/to/server.js`, `--port`, and `8080` in three fields). Spaces, empty strings, quotes, and backslashes are preserved exactly. Do not wrap paths in shell quotes. **Remove** deletes that argument; a blank field deliberately sends an empty argument.
   - **Environment** — stdio only; one `KEY=value` per line. Denylisted keys (`LD_PRELOAD`, `NODE_OPTIONS`, ...) are stripped from the parent env first, then your overrides are applied on top.
   - **HTTP URL** / **SSE URL** — remote only; the Streamable HTTP endpoint (for example `https://example.com/mcp`) or the SSE stream (for example `https://example.com/sse`).
   - **Authentication** — remote only; manual headers or [OAuth](./mcp-oauth.md): browser sign-in with PKCE (automatic registration, a public client ID, or a confidential client ID + secret) or client credentials with no browser. Tokens and secrets stay in the app store on your computer, never in the browser. Save, then sign in or connect from the same editor.
   - **HTTP headers** — HTTP only; one `Name: value` or `Name=value` per line. Values are write-only in the API and UI so bearer tokens are not echoed back. With OAuth enabled, a manual `Authorization` header is ignored.
   - **Working directory** — stdio only; optional, relative to the project. Resolved against the project root; anything outside the project is rejected with `EOUTSIDE_PROJECT`. For an app-wide server started without a project context, a relative cwd resolves against the `mouaif` process cwd.
   - **Configured keys** — under Environment and HTTP headers, the editor lists the stored key names (values are never shown). Save replaces the whole set: leave the field blank to keep every key, type values to replace all of them (the line turns amber and says so), or tap **Clear all** to remove them. **Clear all** is a pending change with **Undo** until you save. Text with no valid `KEY=value` / `Name: value` line is rejected, so a typo cannot wipe the stored keys.
3. Tap **Save**. The editor stays open and confirms the save (a new server opens its own editor), showing a live **Runtime & tools** card at the top so you can sign in with OAuth, tap **Start / Test** right in the editor, inspect stderr logs, set the server's project permission, and filter or override its discovered tools without leaving the page. Saving changed settings stops the old session, even during startup. You can tap **Start / Test** immediately to connect with the new settings.

Configured servers are **enabled by default and start on demand** — there is no separate **Enabled** flag; the per-server authorization mode is the gate (`off` = disabled, anything else = enabled). Servers that advertise only resources or prompts can connect without implementing `tools/list`; their tool list is empty. Opening a chat no longer auto-starts a server. A server starts the first time the model calls one of its tools, or when you tap Start/reload. If several calls need the same server in one project, they wait for a single startup and tool discovery. Each call then runs with its own arguments. Cancelling a waiting call releases it immediately without interrupting the other calls. Stopping the server keeps its last known tools in the catalog.

A project-scoped entry is committed to `<projectDir>/.mcp.json` under `servers`. A project whose settings are stored in the app DB ([Project settings storage](./project-settings-storage.md)) keeps its entries and authorization rules in the app DB instead, unless it already has a `.mcp.json`, which stays the one read and written. Legacy `<projectDir>/.mouaif.json` `mcp.servers` entries are still read as a fallback until the editor saves MCP config. An app-scoped entry never touches a project file. The child process itself is in-memory only — it restarts on `mouaif` restart — and the discovered tool list is cached in the app SQLite store (`~/.mouaif/store.sqlite`, keyed by project directory + server id) so a stopped server still shows what it advertised the last time it ran, and the model keeps its tool surface in a new chat. Keeping the cache out of `.mcp.json` leaves the project file small and hand-editable; older builds that wrote an inline `toolCache` onto the entry are migrated into the store on first read and stripped from the file on the next write. Servers are stopped on `SIGINT`, `SIGTERM`, and `process.exit`.

### In a chat

When the model decides to call an MCP tool, the server intercepts the `tool_call` event, dispatches it to the matching server, and forwards the result back as a `tool_result` SSE event. The chat UI renders the call and the result as inline cards in the transcript:

- **Tool call card** — the composed tool name (`mcp__<serverSlug>__<toolName>`), a one-line argument summary, and a `running…` pill.
- **Tool result card** — the same name, the result body, and an `ok` / `error` pill. Long outputs are collapsed to the first ~7 lines; tap the card to expand.

The model sees the result as a structured `tool` message and can recover, retry, or summarize — same shape as any other tool the model invokes.

#### Per-chat tool picker

On a brand-new chat, the transcript carries a **Tools available to the model** card. Native tools (`shell`, `subagent`, the file tools) render as toggle chips; MCP tools render as a **nested checkbox list** — one parent row per configured MCP server, with an indented child row per discovered tool:

```
[ ] filesystem           (server)   ready · 4 tools   ▾
    [ ] mcp__filesystem__read_file
    [x] mcp__filesystem__list_files
    [ ] mcp__filesystem__search_files
    [ ] mcp__filesystem__write_file
[ ] playwright           (server)   stopped · 0 tools
    (no tools — start the server in Settings → MCP)
```

- The **parent checkbox** flips the whole server's tools in the per-chat `tools` filter at once (on/off), same as any native tool group — the server itself is always on, so this never gates the server, just which of its tools the model sees in this chat. The checkbox is checked when every discovered tool on that server is visible, unchecked when none are visible, and mixed when only some child tools are selected.
- Each server row has its own **collapse toggle** on the left. Folding it hides just that server's tool list — other servers stay open. The choice is per-MCP, not global, so the user can keep long lists collapsed without losing the rest of the surface. State is per-chat and resets when switching chats. **Every server starts collapsed** on a fresh chat — the picker doesn't expand the whole tool list by default. Only the chevron expands/collapses; only the checkbox changes the filter.
- Each **child checkbox** flips that single tool in the per-chat `tools` filter. The composed name (`mcp__<serverSlug>__<toolName>`) is the key the model sees in the tools array, so an unchecked row drops the tool from the next model turn and the parent checkbox updates in sync.
- Empty tool lists (server not yet started and no cache) render no children; the row shows a **↻ reload** control that starts the server on demand, and the children populate once it is running. The model's first call to that server also starts it transparently. The control shows its in-flight state (`is-busy`, `aria-busy`, disabled) across the tools card's own in-place rebuilds: the busy flag is mirrored on the hook as `state._mcpStartBusyServerId` and re-seeded into the freshly built group, because a flag stored only on the previous group object was discarded by the rebuild — the row repainted as idle, no spinner appeared, and the control stayed tappable mid-start.

The per-chat `tools` filter is the same field the native-tool chips use, so the picker is one consistent surface: the model sees exactly the tools the user has opted into, MCP or native, and the next turn honors the choice without a server round-trip.

### Authorization

Server **startup is not gated** — adding a server is the user's explicit "I trust this binary" decision. Every **tool call** is routed through the MCP authorization gate (default `ask`), which is layered — most specific first:

1. **Per tool** — an entry under the project's `authorization.tools.<composedName>` (e.g. `mcp__filesystem__write_file`) gates that one tool.
2. **Per server** — an entry under the project's `authorization.servers.<serverSlug>` gates every tool on that server.
3. **Project default** — the project's top-level `authorization` mode (in `.mcp.json`) gates every MCP call with no more specific override.
4. **App default** — the app store's `mcp.authorization` mode is the fallback for every project that has not set its own project default. This is what **Settings → App defaults → MCP servers** edits.

The app store has no server registry, so the app layer carries only the single shared gate (mode + allowlist); per-server and per-tool rules are project-scoped. The first layer with a `mode` wins; `ask` counts as a decision, so a per-server `ask` can tighten a project `allow`, and a project default can tighten the app default. Every layer accepts the same modes:

| Mode | Behavior |
|---|---|
| `off` | The covered specs are hidden from the model (no prompt tokens) — one tool, one server, or every `mcp__*` spec. Calls that still arrive return `ETOOL_DISABLED`. |
| `ask` | Every call must be approved by the user in the UI before the runner executes. |
| `allowlist` | Calls whose summary matches an allowlist regex run without prompting. The rest fall through to `ask`. Allowlist patterns are edited from the raw project file / app store — there is no dedicated textarea in the UI. |
| `allow` | Every covered call is auto-approved until the user flips the mode back. |

The Settings UI mirrors the layering everywhere MCP permissions appear:

- **Settings → This project → MCP servers** (`#/settings/mcp?projectDir=…`) — manages every layer in one place: the project's **Default MCP permission** (`Off / Ask / Allow`), each server card's **Off / Ask / Allow** override (with **Reset** when overridden), and each server's expandable **tools drawer**. The drawer and server editor use the same compact **Inherit / Off / Ask / Allow** buttons. Choose **Inherit** to remove a tool override.
- **Settings → App defaults → MCP servers** (`#/settings/mcp`) — edits the **App-wide MCP permission** (`Off / Ask / Allow`), which acts as the fallback for every project without its own rule (`GET/PUT /api/tools/authorization?scope=app`).
- **Server editor** (`#/settings/mcp/<id>`) — exposes the server's live **Runtime & tools** controls, its project permission (`Off / Ask / Allow` + **Reset** when opened with a project), and its searchable **Discovered tools** list (for both app-scoped and project-scoped servers; per-tool `Inherit / Off / Ask / Allow` overrides appear whenever a project is in scope).
- **Settings → This project → Tools** & **Chat tools card** — mirror the same per-server `Off / Ask / Allow` segments alongside native tools; in a chat, picks apply to that chat only (`scope: 'chat'`).

The rows write through `PUT /api/tools/authorization` with `{ projectDir, mcp: { mode?, servers?, tools? } }`; the app row writes `{ scope: 'app', mcp: { mode?, allowlist? } }`. A `null` value in a `servers` / `tools` map clears that override so the next layer up applies. `GET /api/tools/authorization?scope=app` reads the app-level gate on its own.

The authorization module ([docs/features/tool-authorization.md](./tool-authorization.md)) is the same gate every tool uses. The allowlist matches against the summary `"<composedName> <firstStringArg>"` (e.g. `mcp__filesystem__read_file src/index.js`), so a pattern can pin either the tool (`^mcp__fs__read_file$`) or the resource it touches (`^mcp__fs__read_file src/.*`). Choosing **Always allow** on an MCP prompt pins only that one tool to `mode: "allow"` under `authorization.tools` — it never flips the shared gate. Project rules are persisted in `.mcp.json` under `authorization` (written by `setAuthorization`), so they can be committed and reviewed alongside the server entries; the app default is persisted in the app SQLite store under `mcp.authorization` (written by `setAppMcpAuthorization`).

### Lifecycle

| Action | Trigger | Effect |
|---|---|---|
| **Start** | Tap Start/↻ on a row, or the first model tool-call against a stopped-but-enabled server | Spawn the child, run the MCP `initialize` handshake, run `tools/list`, cache the result in the app store. Status moves to `ready`. |
| **Stop** | Tap Stop, edit the server, or `mouaif` shuts down | Close the child. The cached tool list is kept so the surface stays visible. Status moves to `stopped`. |
| **Delete** | Tap Delete on a row | Close the child and clear the cached tool list with the entry. |
| **Refresh tools** | Tap Refresh on a ready server | Re-run `tools/list` without restarting the child; the cache is overwritten. Useful when the server's tool set changes at runtime. |
| **Restart** | Tap Start on a ready server | Stop, then re-start; a fresh `tools/list` runs and overwrites the cache. |
| **Errored** | Child crashes, JSON-RPC fails, or `initialize` times out | The session marks itself errored (`EMCP_TRANSPORT` for a closed connection). The Settings UI shows the typed error inline. The next tool call against an enabled server re-spawns it on demand. |

A server that crashes while a tool call is in flight fails that call immediately with an `EMCP_RPC` "Connection closed" error — it does not wait for the 60 s request timeout. mouaif chains the SDK's own `transport.onclose` handler (which rejects pending requests) rather than replacing it. The model sees the error as the tool result; its next call to the same server restarts it transparently.

### Why a server failed: the child's own stderr

When a stdio server dies before the MCP handshake, the JSON-RPC error on its own names no cause: it is `EMCP_START` with `MCP error -32000: Connection closed`. The explanation is in the child's **stderr**, and mouaif buffers it (capped at 16 KB) so it reaches you instead of being discarded with the process. A `docker run` against a missing or private image is the common case — the documented Docker install path in [MCP store](./mcp-registry-browser.md) — and it reports:

```json
{
   "error": "Failed to start MCP server: MCP error -32000: Connection closed",
   "code": "EMCP_START",
   "stderr": { "text": "docker: Error response from daemon: pull access denied for …\n", "truncated": false }
}
```

- A failed **Start** (or a failed `tools/list`) carries `stderr` on the error response. The Settings row appends the first line of it to the typed error and its **Details** button opens the [error modal](./mcp-error-modal.md), which shows the full output under a **Server output** heading — labelled **Server output (truncated)** when the 16 KB cap clipped it.
- A **running** server exposes its most recent stderr on its list row as `stderr`, because a healthy server may still log a warning worth reading. Servers that wrote nothing report no `stderr` field at all, so no empty section appears.
- The buffer is per session and in-memory, like the child itself: it starts empty on every start and is gone on Stop.

## Behavior

- **Listings are sorted alphabetically by name.** `listServers` returns the merged view sorted case-insensitively by display name within the existing app-before-project scope grouping (scope wins, then name), so the Settings list is deterministic and easy to scan no matter what order servers were added in. The order is presentation-only — it does not change which entry shadows another or where a store write lands.
- **Server entries are scoped — app or project.** Project entries live in `<projectDir>/.mcp.json` under `servers`, so they can be committed to the repo and reviewed by collaborators. App entries live in the app SQLite store under `mcp.servers` and are visible to every project. A project entry shadows an app entry with the same slug; the app entry stays editable from the app-wide list. Legacy `.mouaif.json` `mcp.servers` is read as a fallback. Where the project document lives is decided by `storeFor('mcp', …)` (`src/content/stores/project-mcp.js`), shared by `src/mcp.js` and `src/tools/authorization.js`; `.mcp.json` is written atomically (staged, fsynced, renamed), and a corrupt file answers `422` instead of being treated as empty. Runtime sessions are keyed by context (project dir, or the shared `app` context for project-less starts), so a chat dispatches to its own child and a server started from the app-wide list is reachable from every chat.
- **Writes go through the content write path.** Adding, editing or removing a server, and changing MCP rules, is a write of a declared type (see [Content registry](./content-registry.md)): it publishes `content_changed`, and a write that changed or removed a server stops that server's running sessions (every project's, for an app server) so the next call starts it with the new entry. A shared project's caller cannot add, edit or remove servers in either scope (`403 ESHARE_ROUTE`); it can still set the project's MCP rules from the chat's Tools card.
- **Tool names are namespaced.** The model sees `mcp__<serverSlug>__<toolName>` (the standard MCP convention). Built-in tools (`shell`, future) use their own prefixes. The AI client routes `mcp__…` names through `mcp.callTool` and leaves the rest alone.
- **Tool names are provider-safe.** OpenAI-shaped APIs reject any function name outside `^[a-zA-Z0-9_-]{1,64}$`, and one bad name fails the whole request. A composed name that already fits is used as-is. Otherwise invalid characters become `_`, the name is truncated to fit 64 characters, and a 6-character hash of the raw name is appended so `a.b` and `a_b` stay distinct:

   ```text
   raw:      some.dotted/tool_with_a_rather_long_name_that_keeps_going_and_going
   composed: mcp__probe__some_dotted_tool_with_a_rather_long_name_that_434b86
   ```

   `mcp.callTool` accepts either the raw MCP name or the composed tool part and always sends the server the raw name it advertised. `GET /api/mcp/servers` returns each tool's `composedName`, which the Settings per-tool authorization list and agent tool allowlists use as their key.
- **Discovery is cached on the session *and* persisted in the app store.** A successful `tools/list` lands on the server record's in-memory session and is also written to the app SQLite store (`mcp_tool_cache` table, keyed by project directory + server id). The AI client uses the live session when the server is running; it falls back to the persisted cache when the server is stopped (e.g. after a mouaif restart, or before the model first calls it). The cache is runtime state, not config, which is why it does not live in the project file; legacy inline `toolCache` entries are migrated into the store on first read.
- **Servers start on demand, never on chat open.** `GET /api/tools/list` is a pure status report — `ensureServersRunning` never spawns a server. Opening a chat therefore never cold-starts a configured MCP server. A server starts the first time the model calls one of its tools (`callTool` does the transparent start within the same awaited call) or when the user taps the reload/Start control. A stopped-but-enabled server still exposes its persisted tool surface (so the model can call it and trigger the start); a disabled (`off`) server is surfaced as such and is never started.
- **Tool calls ride the same SSE stream as the rest of the chat.** `tool_call` and `tool_result` are first-class events of the [AI client](./ai-client.md). The chat UI renders them inline; the [trace file](./trace.md) writes them as `tool_call` / `tool_result` lines.
- **Errors are typed.** Transport failures become `EMCP_TRANSPORT`; JSON-RPC errors become `EMCP_RPC`; a call that outlives its request timeout becomes `EMCP_TIMEOUT` (HTTP 504 on `POST /api/mcp/call`); a call cancelled by Stop becomes `EABORTED`; missing slugs become `EMCP_NOSESSION`; missing tools become `EMCP_NOTFOUND`. The chat UI can branch on `code` without parsing the message.
- **Stop cancels MCP calls.** The chat's abort signal is passed to every MCP `tools/call`. Tapping Stop rejects the in-flight call at once with `EABORTED`, the SDK sends the server `notifications/cancelled` for that request, and the tool loop ends without another model round. The server session stays `ready`. `POST /api/mcp/call` does the same when the HTTP client disconnects.
- **Per-call request timeout.** The default is 60 s. Set `defaultTimeoutMs` and/or `maxTimeoutMs` in the `.mcp.json` `authorization` block — per tool, per server, project-wide, or app-wide, with the same most-specific-first layering as `mode` — to change it. The result is `min(defaultTimeoutMs ?? 60000, maxTimeoutMs ?? 600000)`:

   ```json
   {
      "authorization": {
         "mode": "ask",
         "servers": { "chrome_debug": { "mode": "allow", "defaultTimeoutMs": 120000 } }
      }
   }
   ```

   The timeout is read from the same entry that decides the call's `mode`: the most specific layer that sets a `mode` wins as a whole, so a timeout on an entry with no `mode` is ignored, and fields are not merged across layers. Only values set in the MCP block apply; the generic 30 s tool default used by `shell` does not.
- **Remote MCP: Streamable HTTP or legacy SSE.** Set `transport: "http"` and `url` to a Streamable HTTP endpoint, or `transport: "sse"` for an HTTP+SSE server (MCP 2024-11-05), whose message endpoint must share the stream's origin. Optional headers are sent with every transport request, including SSE message POSTs, and are redacted in API responses.
- **Server args are not shell-parsed.** The editor holds `args` as a string array from load through save, with one input per entry. No splitting, trimming, expansion, or quoting is applied, so editing a server preserves every argv value, including empty strings and multi-word paths.
- **Env denylist is enforced.** `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`, `NODE_DEBUG`, and a few related vars are stripped from the inherited env before the per-server env map is applied. The denylist does not strip keys the user explicitly set in the per-server env — the user can opt in to those if they want.
- **Server cwd must be inside the project.** Anything outside the project root is rejected with `EOUTSIDE_PROJECT`. The same rule the [shell tool](./shell-tool.md) uses.
- **Project output paths work across MCP servers.** Mouaif answers MCP `roots/list` with the active project's canonical filesystem path. Before dispatching any MCP tool, standard project-relative output arguments (`filePath`, `outputPath`, `outputDirPath`, `requestFilePath`, and `responseFilePath`) are converted to canonical absolute paths and rejected if they escape the project. Projects opened through a symlink accept both that symlink spelling and the real on-disk spelling. App-wide server configuration is shared, but each project gets its own runtime session and root so an app-settings session cannot incorrectly mark a valid project artifact as out of scope. This is independent of the server or tool name and lets tools save artifacts directly for models without image input support.
- **Image results are forwarded to the model — both block shapes.** MCP tools can return an image two ways: a top-level `image` content block (`{ type:"image", data, mimeType }`) or an embedded `resource` block (`{ type:"resource", resource:{ blob, mimeType:"image/*" } }`). Screenshot, chart, and diagram servers commonly use the resource shape. Mouaif extracts both into an `image_url` part appended to the follow-up turn, so image-capable models actually see the bytes instead of them being dropped. The chat UI renders both inline too, as a 220 px thumbnail. Tap it to open the image full screen in the same viewer `read_file` images use (close button, Escape, or a tap outside the picture). Non-image resource blocks still show as a JSON stub. (`webpreview` is the one exception — its screenshot is shown to the user only, never fed to the model.)
- **No new SSE events for the AI client itself.** Tool dispatch reuses the existing `tool_call` / `tool_result` events; the AI client's parse path accumulates OpenAI-compatible `tool_call` deltas by index and flushes them when the upstream signals `finish_reason: tool_calls`.
- **Server child is tracked in-memory only.** A `process.exit` reaps the child; a crash surfaces as `errored` status with the typed code in the inline error.

## Related

- [docs/features/ai-client.md](./ai-client.md) — `tool_call` and `tool_result` SSE events, the parse path that accumulates OpenAI-compatible deltas.
- [docs/features/tool-authorization.md](./tool-authorization.md) — the gate every tool call passes through.
- [docs/features/trace.md](./trace.md) — `tool_call` and `tool_result` lines on the NDJSON trace.
- [docs/features/mcp-error-modal.md](./mcp-error-modal.md) — the Settings modal for typed MCP server lifecycle failures.
