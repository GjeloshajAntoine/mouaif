# Native chat and app tools

## Overview

38 ordinary native functions in two families let the assistant manage this project's chats and working folders, model discovery and background turns, image attachments, chat artifacts, interactive chat apps, app and project settings, the registered project list, and the app itself (restart, feature report, grouped/interactive CLI, wake-ups, webhooks and hooks): **21 in the Chats family** and **17 in mouaif**. Each tool has its own function name, argument schema, checkbox, and Off / Ask / Allow permission—just like the other native tools. There is no `mouaif` function or `action` argument. Two more are advertised without a row of their own: `activate_skill`, gated by the Skills switches in **Settings → Project**, and the `mcp__<server>__<tool>` specs, gated through `.mcp.json`. See [Tool groups](./tool-groups.md) for the complete native surface.

## Usage

Ask in a normal sentence—the model chooses the appropriate tool:

```text
Create a chat called "Changelog v2" and put "draft the release notes" in its draft.
List my last few chats and tell me which model each one uses.
Attach docs/features/images/editor.png to this chat's draft.
Search my chats for "webpreview" and summarize what changed.
What is my default prompt size, and switch this project to agentFiles off.
```

### Tools

| Tool | What it does |
| --- | --- |
| `list_chats` | List this project's chats, newest first, with bounded draft previews (`limit`, default 20, max 100). |
| `get_chat` | Read one chat (`chatId`). `includeMessages: true` adds a page of `messageLimit` messages (default 10, max 50) with bounded content, `seq`, `truncated`/`totalChars` when clipped, and `nextBeforeSeq` (pass as `beforeSeq` to read older messages). Pass `seq` (with optional `offset`/`limit`) to read one message's full content without preview truncation. |
| `create_chat` | Create a chat. `title` names it, `draft` seeds its composer draft (max 400 characters; `topic` is still accepted as its old name), `providerId` + `modelId` pick its model. Returns the chat plus a `#/chat/<id>` link. |
| `update_chat` | Change `title`, `draft`, `promptId`, `promptSize`, `providerId`, or `modelId` on an existing chat. Model changes apply to the next turn. |
| `change_working_folder` | Change a chat's shell/file working folder to an existing directory. `directory` is required: a project-relative or absolute path to a directory that already exists, or `""` (or `"."`) to return to the original project folder. `chatId` defaults to the calling chat. The tool never creates a folder and never runs Git, so prepare a checkout with an authorized shell command first. See [Chat working folders](./chat-working-folder.md). |
| `search_models` | Search saved project models and configured providers’ live chat catalogs; returns bounded `providerId` / `modelId` choices with pagination and per-provider failures. |
| `start_chat` | Send `content` to an existing `chatId` using its selected model and start a background response. Returns at once with a `#/chat/<id>` link for the user, before the response exists; read the response later with `get_chat` (`includeMessages: true`). |
| `delete_chat` | Delete a chat and its transcript. Without `confirm: true` it deletes nothing and returns `ECONFIRM` naming the chat, so the model can check it before calling again. Refuses the chat the turn is running in. |
| `search_chats` | Search titles, drafts, and message text (`query`). Results retain `matchField` and a bounded matching `snippet`. |
| `attach_chat_image` | Put an image from the project into a chat: `path` is relative to the calling chat's working folder (the project by default), `target` is `draft` (default — the composer holds it until the user presses send) or `message` (appends a real user message carrying the image, with optional `content`). |
| `list_chat_attachments` | Show draft, user-message, and subagent-generated image names/types and `imageRef` values, not pixels. Scans the newest 200 messages by default; follow `nextBeforeSeq` with `beforeSeq` to retrieve older images. |
| `list_artifacts` | List the current chat's [artifacts](./chat-artifacts.md), with each one's link. |
| `read_artifact` | Read a text artifact a page at a time. `offset` and `limit` move through it. |
| `save_artifact` | Create or replace an artifact from `content`, or copy a file with `path`. An app linking it reloads. |
| `delete_artifact` | Delete an artifact. |
| `export_artifact` | Copy an artifact (`name`) or a current-chat image (`imageRef` from `list_chat_attachments`) to a new `path` in the working folder. Always asks first and never replaces a file. |
| `show_chat_app` | Show an interactive single-file HTML or browser-JS app in the current chat, one mode per call: `source` + `filename` creates one, `path` + `source` updates one in place, `path` alone reopens one, `path` + `relink` swaps linked artifacts, `message` sends text to the mounted app, `request` only prepares an unsent development draft. Requires explicit approval, auto-expands or reloads in its tool card, does not register a project MCP server; the app can message the agent via `window.mouaifApp.sendMessage`. See [On-the-fly MCP Apps](./on-the-fly-mcp-apps.md). |
| `get_settings` | Read settings. `scope` (required) is `app` or `project`; `keys` narrows the result. |
| `update_settings` | Merge `patch` into the chosen `scope` (required, `app` or `project`); `unset` removes keys (project scope). The result's `changes` lists each value, and each item added, changed or removed, with its old and new value (see [Content registry](./content-registry.md)). Expanding the chat card shows that list as settings rows: the setting's name, App or Project, an on/off value drawn as a switch and anything else as old → new, and an Open link to its settings page. The raw result is folded underneath. |
| `list_projects` | List the registered projects (id, name, path, cost). |
| `restart_app` | Gracefully relaunch the app worker from this chat, with an optional `reason`. The supervisor keeps running, so the port and terminal stay the same. See [Restart from chat](./chat-app-restart.md). |
| `list_features` | Report what the running chat can use: every native tool's effective permission (mode, selection, allowlist, timeouts, the shell interpreter), MCP servers, agent files, project agents, file tagging, trace and the prompt-size profile. Read-only metadata; it takes no arguments. It replaced `get_app_info`, which returned the same report plus the list of tool names; a startup migration moves stored `get_app_info` selections and permissions to `list_features`. |
| `ask_user` | Pause and ask the user a structured question with 2+ options. The user picks one and may always add a free-form note. Binary: Off / Ask only, because the answer cannot be predicted. See [Ask user tool](./ask-user-tool.md). |
| `task` | Keep a checklist of the chat's tasks (create, update progress, complete, list), to break multi-step work into named pieces. Tasks live in memory until mouaif restarts. Each task gets an auto-generated id; for one operation's live bar use `report_progress`. See [Task tool](./task-tool.md). |
| `report_progress` | Report real-time progress on a long-running operation, drawn as the chat's progress bar. Read-only UI metadata — answered without an approval card. See [Progress tool](./progress-tool.md). |
| `webpreview` | Show the user a preview of a URL, taken in the debug Chrome the Inspector uses. The screenshot goes to the user only; the model never sees it. `viewport` is a preset (`phone`, `phone+`, `tablet`, `laptop`) or `WIDTHxHEIGHT`; `mode: "live"` shows the interactive page instead of a screenshot. See [Web preview](./webpreview.md). |
| `group_cli` | Run an ordered group of shell commands, optionally in the background. Entries always run in order. |
| `cli_read` | Read output from the user's own terminal (the CLI sheet). The first call in a chat asks for access ([agent access](background-terminal.md#agent-access)). |
| `cli_send` | Type a command or keys in the user's own terminal and return what it printed, waiting for the prompt by default. Needs read-and-type access. |
| `schedule_wake` | Run a prompt in this chat later (`in` or `at`) or at a regular time (`every`, or `time` with `days` and `timezone`), until cancelled. See [Scheduled wake-ups and recurring tasks](scheduled-wakes.md). |
| `schedule_list` | List this chat's pending wake-ups. |
| `schedule_cancel` | Cancel one of this chat's wake-ups by `id`. |
| `webhook_create` | Give this chat a secret link that starts a turn when it is called ([webhook turns](./webhook-turns.md)). |
| `webhook_status` | Show this chat's webhook and its latest calls. |
| `webhook_delete` | Delete this chat's webhook. |
| `hook_create` | Add a [hook](./hooks.md) to this chat, or to every chat if you allow it. Always shows the approval card, even when Allow. |
| `hook_list` | List the hooks that apply to this chat, with their last decision. |
| `hook_delete` | Delete one of this chat's own hooks. App hooks are deleted in **Settings → Extensions → Hooks** only. |

### Where the model's data comes from

`get_chat`, `change_working_folder`, `attach_chat_image`, and `list_chat_attachments` default `chatId` to the current chat. `update_chat`, `start_chat`, and `delete_chat` require an explicit `chatId`; the other tools do not target one chat.

See [Chat model tools](./chat-model-tools.md) for model search options and the search → create/update → start workflow. A background start uses the target chat's normal permissions, cancellation, live replay, and transcript persistence; a busy chat rejects the start without appending a message.

`list_chat_attachments` scans a bounded message page, not the entire transcript. Set `limit` to 1–200 messages per page. When `nextBeforeSeq` is a number, pass it as `beforeSeq` on the next call; keep paging even if a page contains no images. `nextBeforeSeq: null` means no older messages remain. Draft images are included on every page, and image bytes are never returned. Each entry has an `imageRef` for `export_artifact` or `subagent.images`. Message entries also carry `messageSeq`; draft references identify the image contents so reordering does not select a different image. References resolve only within the current chat, and removed/replaced images fail rather than falling back to another attachment.

To use a screenshot in code, ask the agent to save it as a file. For example, if `list_chat_attachments` lists the screenshot as `message:12:0`, the agent can request:

```js
export_artifact({ imageRef: 'message:12:0', path: 'assets/screenshot.png' })
```

Check the image and destination before approving. The export copies the original bytes without converting the format or creating an intermediate artifact. Use a matching file extension.

Successful changes to the mounted chat refresh its title, model picker, prompt, and composer draft/images without reopening it. This includes tools called inside subagents: nested live results refresh immediately, and settled direct-dispatch or recovered results replay successful mutations even if the agent later failed. Nested call IDs deduplicate the live and settled copies. The same refresh applies when following a turn from another tab or recovering a dropped stream. A late refresh cannot overwrite a different chat or text/images the user edited while the request was pending.

A project model can infer its provider when creating a chat. A live-catalog model needs `providerId`; selections use the same resolver as sending a chat turn. Validation happens before creation, so a rejected model never leaves a blank chat. On update, `modelId: ""` clears the model/provider choice, `promptId: ""` detaches the prompt, and an unknown prompt is rejected.

Concurrent `attach_chat_image` calls merge into the latest saved draft after loading the image, so parallel subagents do not overwrite one another. The eight-image limit is checked at that merge; if only one slot remains, only one call succeeds. A chat deleted during image loading returns `ENOTFOUND` instead of reporting a phantom attachment.

`attach_chat_image` accepts only images (`png`, `jpeg`, `webp`, `gif`), because that is the only attachment the chat store understands. It reads the file with the file editor's boundary (the user home, or anywhere with `MOUAIF_ALLOW_ANY_ROOT=1`), so a path outside it fails with `EOUTSIDE_HOME` exactly like `read_file`.

### Where it appears

The tools appear in two families in Settings → Project → Tools, the chat Tools card, and the composer tools popup:

| Family (gate) | Native functions |
| --- | --- |
| **Chats** (`tools.chats`) | `list_chats`, `get_chat`, `create_chat`, `update_chat`, `change_working_folder`, `search_models`, `start_chat`, `delete_chat`, `search_chats`, `attach_chat_image`, `list_chat_attachments`, `list_artifacts`, `read_artifact`, `save_artifact`, `delete_artifact`, `export_artifact`, `show_chat_app`, `ask_user`, `task`, `report_progress`, `webpreview` |
| **mouaif** (`tools.mouaif`) | `get_settings`, `update_settings`, `list_projects`, `restart_app`, `list_features`, `group_cli`, `cli_read`, `cli_send`, `schedule_wake`, `schedule_list`, `schedule_cancel`, `webhook_create`, `webhook_status`, `webhook_delete`, `hook_create`, `hook_list`, `hook_delete` |

The Chats family carries the app functions above *and* the tools the model uses inside one chat: **Show chat app** (`show_chat_app`), **Ask user** (`ask_user`, binary Off / Ask), **Task** (`task`), **Report progress** (`report_progress`) and **Web preview** (`webpreview`, see [Web preview](./webpreview.md)). They used to be rows of their own; a stored `tools.<leaf>` still works as that leaf's override.

`show_chat_app` (formerly `create_mcp_app`) is a Chats leaf, but creating/opening an interactive app in the chat card always requires an explicit approval even under **Allow**, like `update_settings` writes to permission keys. It renders directly in the current chat without registering a project MCP server. Request-only development drafts use the ordinary gate; MCP permissions are never widened.

The **mouaif** family covers app tools, scheduling and run budgets. Command execution belongs exclusively to `shell` and is gated by `tools.shell`; allowing the mouaif family does not authorize commands.

Every child checkbox selects its own function; a partial selection shows a mixed checkmark. The two families work exactly like **File tools**:

- the row's `Off / Ask / Allow` segment edits one gate — `tools.chats` or `tools.mouaif` — that covers every function in the family;
- in Settings → Project each function also has its own segment, which stores a per-function override (`tools.delete_chat`, …). A function `off` always wins; a family `allow` beats any other per-function value;
- a family `off` hides all of its functions from the model; it never touches the other family.

Per-function permissions saved before the families existed keep working: they are the per-function overrides.

For example, this chat selects just two ordinary functions:

```json
{
  "tools": ["list_chats", "get_settings"],
  "toolAuth": {
    "native": {
      "list_chats": { "mode": "ask" },
      "get_settings": { "mode": "allow" }
    }
  }
}
```

A startup migration converts older `mouaif` and `mouaif:<action>` selections, permissions, prompt presets, and agent allowlists to native function names. Stored Off/Ask/Allow choices are preserved; the running tool paths have no legacy-name exception. If a project settings file can't be read or saved, startup leaves it intact and continues migrating other projects and chats. Repair the file and restart to retry its migration.

### Authorization

Each function uses the normal native-tool authorization gate independently:

- **Settings → Project → Tools** — Off / Ask / Allow for each function, project-wide.
- **Chat → Tools card** and the composer tools popup — the same segments, scoped to that chat.
- `off` hides the tool spec entirely; the model never pays tokens for it.
- `ask` shows the usual authorization card before the call runs.
- Per-chat overrides beat project settings, which beat app settings.

### Errors

Failures come back as a typed envelope the model can act on:

```json
{ "ok": false, "code": "ENOTFOUND", "message": "chat not found: 3e6fabe3" }
```

| Code | Meaning |
| --- | --- |
| `EBADINPUT` | A missing or invalid argument (wrong type, unknown argument/action/model/prompt/profile, no chat, invalid attachment target, empty patch, `apiKey` in a patch, an app key outside the client allowlist, deleting the running chat). |
| `ENOTFOUND` | The chat does not exist. |
| `EALREADY_RUNNING` | `start_chat` targeted a chat whose response is already running. |
| `ECONFIRM` | `delete_chat` was called without `confirm: true`. The result also reports the title and message count that would be lost. |
| `ENOTIMAGE` / `EBINARY` | `attach_chat_image` was pointed at something that is not a readable image. |
| `ETOOLARGE` | The image is too large, or the draft already holds 8 images. |
| `EOUTSIDE_HOME` | The path escaped the file boundary. |
| `ETOOL_DISABLED` | The function's permission is `off`. |

### Settings safety

Both settings scopes redact provider/model credentials. Credential writes, including keys inside `providers` or `models`, must go through Settings → Providers instead. Round-tripping redacted settings preserves existing credentials, unless the entry's `baseUrl` changed: then the stored key is dropped, so a credential is never sent to a host it was not entered for. Project `unset` runs after `patch`, so a key present in both is removed.

App-scope writes accept only the keys `get_settings` can read back (the client settings allowlist); anything else is rejected rather than stored out of sight.

A write or `unset` that touches a permission key (`tools`, `agents`, `defaultAgent`, `mcp`, `authAccounts`, `authPending`) always shows the authorization card, even when `update_settings` is `allow` or granted for the session. The card summary lists the keys. This stops a model from raising its own tool permissions.

