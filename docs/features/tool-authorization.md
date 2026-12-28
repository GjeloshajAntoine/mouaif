# Tool authorization — gating what tools the model may run

## Overview

Choose **Off** to block a tool, **Ask** to review calls before they run, or **Allow** to run calls without a prompt. These checks apply to assistant tool calls and to `@shell` commands you type in the composer. An allowlist lets you approve matching calls automatically under **Ask**.

For a one-chat exception, use the chat’s **Tools** card or the composer’s tool popup. To change the default for the whole project, use project settings.

| Surface | Scope | Stored in |
|---|---|---|
| Chat **Tools** card, composer **tool popup** | this chat only | the chat record (app SQLite store), `chat.toolAuth` |
| Settings → Project tool tree | the project | `<projectDir>/.mouaif.json` / `.mcp.json` |

A chat-scoped choice never writes the project file, and it never changes another chat. Project settings is the only place a project-wide default is changed.

## Usage

### Modes

| Mode | Behavior |
|---|---|
| `off` | The tool is hidden from the model (its declaration is dropped from the request, so it costs no prompt tokens). Any call that still arrives — a stale chat filter, a hand-crafted REST call — returns `ETOOL_DISABLED`. |
| `ask` | Every call must be approved by the user in the UI. The chat shows a prompt with the command, working dir, and the proposed timeout; the user taps **Allow** or **Deny**. |
| `allowlist` | Calls whose `cmd` matches an allowlist regex run without prompting. Calls that do not match fall through to `ask`. This is the advanced form of `ask`; patterns are stored in the project file. The app-level MCP page keeps an **Auto-approve list** textarea; project-level patterns are edited from the raw `.mouaif.json` / `.mcp.json`. |
| `allow` | Every call is auto-approved. |

In a chat, each tool row shows only its `Off / Ask / Allow` switch, which reflects both the chat selection and the effective permission: a tool left out of the chat's selection reads **Off**. Picking **Ask** or **Allow** on it adds it to the chat selection, restores an Off gate to **Ask**, then saves the picked mode, for this chat only; it never changes project-wide permissions (see [Tool tree](tool-tree.md#only-the-switch-in-chats)). The rules below describe that selection step, which the chat checkbox used to run and project settings still run from theirs. File operations restore their shared file permission; MCP tools restore their server/tool permissions. The Chats and mouaif rows are families like File tools: checking an Off function restores its family gate (`chats` / `mouaif`) to Ask for this chat, and the row segment edits that one gate; it never changes the other family. A `task` checkbox restores `chats`, and an `ask_user` checkbox does too — the tool is a chats leaf, so the family is the gate that turns it back on. Unchecking removes the tool/action from the chat selection while preserving its approval mode. Save failures restore the displayed selection and report an error.

The mode is picked with one segmented control, rendered by a single shared component (`ToolAuthSeg` in `frontend/src/components/settings/toolAuth.js`) on every surface: the tool row in the chat **Tools** card, the composer **Tools** popup, project settings, MCP settings and the [agent editor](agent-tool-permissions.md). Agent rows add **Inherit**; mixed groups show a **Mixed** label rather than a selected mode. `subagent` is not special-cased — it is the same row, same control, and same save path as `shell`, `task`, and the file-family gate, so a change to the control lands everywhere at once. `ask_user` narrows the component to the binary `Off / Ask` choices, on its leaf row inside the Chats family (the family row itself keeps all three, since it also covers `task` and the eleven chat functions).

### Where a mode is stored, and what wins

A tool's effective mode resolves most-specific-first:

1. **this chat's override** — the choice made in the chat's Tools card / tool popup;
2. the project value — `tools.<name>.mode` in `.mouaif.json`, or the MCP block in `.mcp.json`;
3. the app-level value — e.g. `mcp.authorization` in the app SQLite store;
4. the built-in default, `ask`.

The project record keeps the shape it always had — written by settings, never by a chat:

```jsonc
// <projectDir>/.mouaif.json   (SETTINGS → PROJECT only)
{
"tools": {
"shell": {
"mode":      "allowlist",     // 'off' | 'ask' | 'allowlist' | 'allow'
"allowlist": [
"^npm (test|run build|lint)$",
"^git (status|diff|log|show)$"
],
"defaultTimeoutMs": 30000,
"maxTimeoutMs":     600000
}
}
}
```

The per-chat overrides live on the chat record instead, under `chat.toolAuth`:

```jsonc
// chat record (app SQLite store) — never a project file
{
"native": {
"shell": { "mode": "allow", "allowlist": [] },   // this chat only
"file":  { "mode": "off" }                        // all five file ops
},
"mcp": {
"shared":  { "mode": "ask" },                     // every MCP call in this chat
"servers": { "filesystem": { "mode": "allow" } }, // one server, by slug
"tools":   { "mcp__git__commit": { "mode": "off" } }
}
}
```

Tapping a segment in a chat writes that chat's override; the surface first **clears** the chat's own entry for that tool, so the stored value always equals the tap. Clearing the last override drops the map entirely, so "this chat has no overrides" has exactly one representation.

### MCP tools — layered, per-server and per-tool

MCP calls resolve through the layered gate, most specific first, with this chat's own overrides sitting on top of the project / app layers:

1. this chat's `mcp.tools.<composedName>` — one tool on one server, this chat;
2. this chat's `mcp.servers.<serverSlug>` — every tool on that server, this chat;
3. this chat's `mcp.shared` — every MCP call, this chat;
4. `authorization.tools.<composedName>` — one tool on one server (`mcp__filesystem__write_file`). *(project `.mcp.json`)*
5. `authorization.servers.<serverSlug>` — every tool on that server. *(project `.mcp.json`)*
6. `authorization` (mode + allowlist) — the project's default for every MCP call. *(project `.mcp.json`)*
7. `mcp.authorization` (mode + allowlist) — the app-level default, the fallback for every project that has no project default. *(app SQLite store)*

The first entry with a `mode` wins; `ask` counts as a decision (so a per-server `ask` can tighten a project `allow`, and a chat override can tighten every layer below it). A `null` value in a PUT patch deletes an entry, restoring inheritance. `off` at any level hides exactly the specs it covers — one tool, one server, or every `mcp__*` spec — at zero prompt-token cost. The app layer carries only the single shared gate (mode + allowlist); per-server / per-tool maps are project-scoped, because the app store has no server registry.

```jsonc
// <projectDir>/.mcp.json   (SETTINGS → PROJECT only)
{
  "authorization": {
    "mode": "ask",
    "servers": {
      "filesystem": { "mode": "allow" },
      "playwright": { "mode": "allowlist", "allowlist": ["^mcp__playwright__navigate"] }
    },
    "tools": {
      "mcp__filesystem__write_file": { "mode": "off" }
    }
  }
}
```

MCP allowlists match against the summary `"<composedName> <firstStringArg>"` (e.g. `mcp__filesystem__read_file src/index.js`), so a pattern can pin either the tool itself (`^mcp__fs__read_file$`) or the resource it touches (`^mcp__fs__read_file src/.*`). Choosing **Always allow** on an MCP prompt pins only that one tool to `mode: "allow"` — it never flips the shared gate.

#### Where the `off` gate is applied

The "at zero prompt-token cost" property is not automatic: `off` hides tools when the advertised tool list is built, in two places that must stay in step — `src/ai-stream.js` (the streaming request) and `src/server-handlers-chats.js` (the tools-list endpoint behind the chat UI). Both run the same three passes:

1. the native-family loop, which drops every member of a family whose resolved family mode is `off` (`file` drops all five operations, `shell` drops `shell`, …);
2. a **per-leaf file loop**, which resolves each `read_file` / `list_files` / `search_files` / `write_file` / `edit_file` spec through `authorization.effectiveConfig(projectDir, name)` so a single operation's `off` override (e.g. `tools.read_file.mode = "off"` while `tools.file.mode = "allow"`) hides exactly that operation;
3. the MCP loop, which resolves each `mcp__*` spec through the same `effectiveConfig`.

`effectiveConfig` is a module export of `src/tools/authorization.js`, and every call site sits inside a `catch {}` whose documented fallback is "authorization state unreadable; keep every tool advertised". If that export is ever dropped, the calls throw `TypeError`, the fallback swallows it, and an `off` override silently stops hiding anything — the project keeps paying prompt tokens for tools it disabled, with no error anywhere. `scripts/test-mcp-authorization-gate.js` locks down the export, the layered resolution (per-tool over per-server), and the no-override case that must *not* resolve to `off`.

### Approval flow

When the gate is `ask` and the model initiates a call, the chat pauses the stream and renders an **Authorization required** card. The card shows:

- a plain-language action title and the target chat when available;
- the proposed request, actual working folder, and timeout;
- bounded before snapshots for single-file edits/writes and chat/settings updates when available (a file snapshot resolves the path exactly as the file tool will, so a trimmed name or a path through the folder's symlink alias shows the file that is really replaced, with its hidden lines still hidden);
- the server/tool identity for MCP calls and the exact broader permission scope.

The card is always fully open and cannot be folded, because its body holds the decision the run is waiting on. Its head shows a static shield icon rather than the collapse chevron other tool cards use, and it has no pointer or press state, the same treatment as the ask_user card. A chevron that pointed "closed" and ignored taps read as broken.

**Allow once** and **Deny** stay visible. **Allow session** and **Always allow** are under **More permission options**, with an explicit scope acknowledgement before submission. **Always allow** retains its existing native-family/per-MCP-tool project-wide meaning, including other chats and after restart; the card lists the affected tools. **Allow session** remains in memory for the called tool and is cleared when the chat is reopened. No existing permissions change unless a decision is submitted.

A request made by a subagent names it on the card and offers **Once**, **Subagent** and **Deny**. **Subagent** allows the tool for that run and its descendants, until the chat is reopened. It does not cover the main agent or sibling subagents, and it writes no chat or project setting. A chat-wide **Allow session** does not answer a subagent's Ask. Inherited permissions follow live chat changes, but [agent-specific Ask or Allow](./agent-tool-permissions.md) overrides ordinary chat approvals. Off still blocks the tool. See [Readable tool approvals and results](./tool-card-usability.md) for confirmation, retry, and feedback behavior.

On a keyboard, `1`–`4` select the four decisions and `Escape` denies. The broader choices still require the scope acknowledgement; a shortcut cannot bypass it. Those shortcuts are scoped to non-text targets: the card hosts the per-run model picker, whose **Search models** field mounts inside it, and a keystroke aimed at that field must never resolve the prompt (previously typing `4` in the search box denied the call). Regression test: [scripts/test-auth-shortcut-scope.js](../../scripts/test-auth-shortcut-scope.js).

For `subagent` calls the card also shows a **model picker**: the user may select which model executes the delegated run, for that one call only. See [Per-run model choice on subagent approval](./auth-model-picker.md).

The composer `@shell` command uses the same gate. An `@shell` invocation in `ask` mode shows the same card; the only difference is the source line ("user-typed command" instead of "model-initiated call").

## Behavior

- **Default: `ask`.** New tools land with `ask` so the first call always requires a tap. A user who wants a friction-free experience flips to `allowlist` with a tight regex set.
- **Chat surfaces are chat-scoped, and one tap is one write.** The Off/Ask/Allow segments in the chat **Tools** card and the composer **tool popup** write the chat record (`chat.toolAuth`), never `.mouaif.json` / `.mcp.json`. A tap writes the chosen mode in a single request; the endpoint replaces that tool's entry, so the stored value and the tap always agree. (The chat surfaces used to fire a "clear" write before the real one — two un-awaited PUTs whose responses both replaced the whole auth view, so on a slow link the clear landed last and reverted the segment. That pair is gone, and the hook additionally ignores any response older than the newest save, `state._authSaveSeq`.) The card prints a scope line as soon as this chat carries any override.
- **Project settings is the only project-wide writer.** Its tool tree PUTs the project scope — the one path that touches `.mouaif.json` / `.mcp.json`. Nothing a user does in one chat changes another chat's modes or the project default.
- **A chat override outranks the project and the app.** `effectiveConfig(projectDir, tool, chatId)` resolves the chat layer first, so `off` in a chat hides that tool from the model in that chat only: the advertisement gate (`src/ai-stream.js` and its mirror in `src/server-handlers-chats.js`) passes the chat id through, making the prompt-token saving per chat rather than per project. What is left after the override, project, and app layers is the built-in default, `ask`.
- **Allowlist is regex-matched against the full command.** The match is anchored on the full string (`^...$`); partial matches do not pass. Each untrusted expression runs in an isolated worker that is terminated after 1 ms, so catastrophic backtracking cannot block the HTTP process.
- **Decisions are session-scoped, not persisted.** An `allow-once` decision resumes exactly one blocked call. Direct REST retries are bound to the approved arguments: reusing the call ID with a different command, URL, options, or MCP arguments asks again instead of executing, without consuming the original approval. An `allow-session` decision is kept in server memory and cleared by `POST /api/chats/:id/touch` when the chat is reopened.
- **Revoking a session never orphans a parked prompt.** A pending request owns the promise the tool loop is awaiting, so both revokes settle it before discarding state: `POST /api/chats/:id/touch` (`clearGrants`) and `POST /api/tools/authorization/cancel` (`cancelSession`) reject every parked wait with a typed `EDENIED` and return how many they rejected. Otherwise the loop would stay parked — the upstream-abort signal does not fire while it waits on a decision rather than a fetch — holding the chat's running marker so every later send bounced off `409 EALREADY_RUNNING`.
- **Deny reasons are kept private.** A deny records only the call id in the in-memory session. The upstream receives `{ ok: false, code: 'EDENIED', reason: 'user denied' }`, without the command, project, or chat id.
- **`off` hides the tool from the model.** Tools in `off` mode are filtered out of the advertised tool list before each upstream request (saving prompt tokens on every round), and the execution gate still rejects late or forged calls with `ETOOL_DISABLED` as defense-in-depth. File tools resolve through their `file` family name, so one `off` hides all five operations. MCP tools resolve through the layered `.mcp.json` authorization block (per-tool → per-server → shared fallback), so an `off` at any level hides exactly the specs it covers — one tool, one server, or every `mcp__<slug>__<tool>` spec at once.
- **File operations share one gate.** The model-facing `read_file`, `list_files`, `search_files`, `write_file`, and `edit_file` names resolve through `tools.file`; enabling File tools therefore enables authorization for all five operations instead of returning `ETOOL_DISABLED` for their individual names. A family `off` closes every leaf. Below that, the entry the user set most specifically wins at the same scope: an explicit per-operation `ask`, `allowlist` or `allow` outranks the family value, so a leaf cannot show **Ask** while the call runs unprompted. A per-leaf `off` hides **only that operation** from the model — the family loop never fires while the family is enabled, so the advertisement gate resolves each file spec through `effectiveConfig` a second time. Regression test: [scripts/test-file-tool-off-advertisement.js](../../scripts/test-file-tool-off-advertisement.js).
- **Timeouts are bounded by the project.** A call's effective timeout is `clamp(requestedTimeoutMs || defaultTimeoutMs, 1 ms, maxTimeoutMs)`. Anything above the cap is clamped silently; the UI surfaces the clamped value in the prompt. Changing a native tool's permission preserves its current default timeout and ceiling (including inherited bounds); only explicit timeout fields change those limits.
- **Project controls confirm successful saves.** The checkbox/segment adopts the server's effective authorization only after a successful response. HTTP or network failures leave the last saved controls intact and show an error beneath the affected native group or MCP server; family and MCP inherited permissions stay aligned with the backend.
- **Chat permission writes are serialized.** Both chat save paths (`_saveToolAuth` and `_saveMcpAuth`) replace the same chat record, so they share one queue: each request starts after the previous one settled, and only the newest queued write applies its echoed view, so a tap cannot be lost to a concurrent PUT or a late response. A failed save reloads the persisted authorization instead of showing the tapped mode, reports the error, and returns `false` so the row's selection step stops rather than writing over the failure.
- **Mode changes apply to the run in progress.** Flipping a tool from `allow` to `ask` mid-session revokes the blanket grant and the next call is asked again. Flipping to `off` drops the tool from the next request's tool list and rejects any in-flight call with `ETOOL_DISABLED`; the model's prior `tool_result` history is left untouched. Subagents follow the same change, including ones started before it.
- **Prompts already up follow a change.** When a permission changes (the chat's Tools card or composer popup, project settings, the app MCP default) or a card grants **Allow session**, **Always allow** or **Subagent**, every prompt still waiting is judged again: one the gate would now allow is allowed, and one whose tool is now `off` is refused with `ETOOL_DISABLED`. Its card goes away in every tab. So when several subagents ask for the same tool at once, one **Subagent** grant answers that subagent's other prompts, and switching the tool to **Allow** answers them all. `ask_user` and calls that always ask (permission-key settings writes, `hook_create`, app creation, artifact export) still wait for their own answer; only `off` refuses the latter. The audit log records these as `allow-auto` / `disabled`.
- **Audit log.** Every decision is appended to the per-chat [trace file](./trace.md) as a `system event` line (`{ type: 'auth_decision', tool, callId, decision }`) when tracing is on. The audit line is not forwarded to the upstream.
- **A parked prompt survives reload, tab switch, back navigation, and refocus.** A run waiting on an authorization / `ask_user` prompt never emits new transcript rows (the `tool_call` row is withheld until the user approves), so the client's catch-up sync (`reconcileRunningChat`) treats the pending queue itself as the "genuinely waiting" signal. Parking or settling a prompt also sends an `auth_pending` notice ([live events](live-events.md)): every open tab mounts the card at once, even when no run is open there (a background subagent asking after its turn ended), and removes it when it is answered elsewhere. Reopening a server-running chat loads `GET /api/tools/authorization/pending` before subscribing to live replay and clears any stale local settle latch. The sync also checks pending requests before honoring that latch, covering a retained/background page whose URL never remounted. Responses are scoped to the chat that requested them, so a late response from the page just left cannot mount an approval on the page returned to. Cards remain deduped by `callId`; as long as a prompt is pending, the status reads **waiting for you…** and the run is not locally marked done.

### REST surface
| Request | Scope |
|---|---|
| `GET /api/tools/authorization?projectDir=<abs>` | project view — what settings renders and edits. Carries no `chat` block. |
| `GET /api/tools/authorization?projectDir=<abs>&chatId=<id>` | chat view — every mode resolved chat-over-project, plus `chat` with this chat's raw override maps. 404 when the chat does not exist. |
| `GET /api/tools/authorization?scope=app` | the app-level shared MCP gate. |
| `PUT /api/tools/authorization` body `{ scope: 'chat', projectDir, chatId, chat }` | writes this chat's overrides. Needs both `projectDir` and `chatId` (400 otherwise); 404 for an unknown chat. Never touches the project file. |
| `PUT /api/tools/authorization` body `{ scope: 'app', mcp }` | writes the app-level shared MCP gate. |
| `PUT /api/tools/authorization` body `{ projectDir, tools, mcp }` | writes the project gate. Legacy shape, and the one settings sends. |
| `POST /api/tools/authorization/decision` | resolves a parked approval prompt (unchanged). |

A `chat` patch is `{ native: { shell: { mode, allowlist } | null, … }, mcp: { shared | null, servers: { <slug|id>: { mode } | null }, tools: { <name>: { mode } | null } } }`. A `null` entry clears that override; clearing the last one drops `chat.toolAuth` entirely.

Regression test: [scripts/test-chat-tool-authorization.js](../../scripts/test-chat-tool-authorization.js) — it locks down the storage split (the project file stays byte-identical), chat-over-project resolution, per-chat `off` advertisement, override clearing, and the REST scoping (404/400 cases included).
## Related

- [docs/features/shell-tool.md](./shell-tool.md) — the first tool wired through this gate.
- [docs/features/ai-client.md](./ai-client.md) — `tool_call` and `tool_result` events.
- [docs/features/chat-ui.md](./chat-ui.md) — the chat composer renders the prompt and the `@shell` command.
