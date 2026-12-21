---
applyTo: "**"
description: "Always-on rules for the mouaif project: autonomous commit-by-commit work, mobile-first UI, and per-feature static-page documentation."
---

# mouaif — Agent Instructions

These rules apply to every change made in this workspace. Follow them without being asked again.

## 1. Coding style — autonomous, one commit per feature

- Work **autonomously**: do not pause to ask for confirmation on small implementation details. Make a reasonable decision and move on. Only stop the user for genuinely ambiguous product questions (e.g. destructive actions, conflicting requirements).
- **One feature = one commit**. Scope each change to a single, well-named feature or fix.
- Use **Conventional Commits** for every commit message:
  - `feat: ...` — new user-facing feature
  - `fix: ...` — bug fix
  - `refactor: ...` — internal change with no behavior change
  - `docs: ...` — documentation only
  - `chore: ...` — tooling, deps, config
  - `perf: ...` — performance improvement
  - `test: ...` — adding or fixing tests
- Keep commits small, focused, and revertible. If a change spans two features, split it.
- Before finishing, run `node -c` (or the project's lint) on touched files and confirm no regressions in the existing `mouaif serve` flow.

## 2. UI — mobile first

- Every UI surface is **designed for mobile first**, then scales up to tablet/desktop.
- Layout assumptions:
  - Primary viewport: 360–430 px wide, single column.
  - Touch targets ≥ 44 × 44 px.
  - Use safe-area insets; do not assume a desktop chrome.
  - Avoid hover-only affordances; everything must work on tap.
- Use system font stacks and responsive units (`rem`, `%`, `dvh`) — no fixed pixel widths for containers.
- Tab bars, bottom sheets, and stacked cards are preferred over multi-pane desktop layouts. Desktop is treated as "the mobile UI with extra room," never the other way around.
- Test at narrow widths before declaring a UI feature done.

## 3. Documentation — per feature, static-page ready

- **Every new feature ships with a doc file** in [docs/features/](docs/features/).
- File naming: `docs/features/<kebab-case-feature-name>.md`.
- Each doc must be self-contained and **deployable as a static page** (GitHub Pages, VitePress, Docusaurus, plain HTML — agnostic to the chosen static site generator). That means:
  - Start with a single H1 title — the page H1.
  - Use H2 sections for major areas, H3 for subsections.
  - Include a short **Overview** (1–3 sentences), then **Usage**, then **Implementation notes** if relevant.
  - All code samples are fenced with a language tag.
  - Images, if any, are referenced by relative path (`./images/...`).
  - No framework-specific shortcodes or templating tags.
- When a feature changes, **update its doc in the same commit** as the code change. Docs and code drift is a bug.
- Add a one-line entry to [docs/README.md](docs/README.md) the first time a feature doc is created.

## 4. Project context — current feature set

These features exist or are planned. Keep this list in sync with the codebase as features land.

- **Virtual list with low memory and low CPU** — windowed rendering, recycled nodes, no forced reflow on scroll.
- **Providers global, models per project** — provider connections and credentials live in the app SQLite store; model IDs are user-defined in project settings and reference a provider. No pre-made model list. See [docs/decisions.md](../docs/decisions.md) §3.
- **OpenAI Codex** — ChatGPT plan via official Sign in with ChatGPT (loopback PKCE sign-in, dynamic agent registration), version-gated app-DB credentials with refresh/revocation, passphrase-protected export/import for remote VMs, public model catalog, and Responses streaming with native tool calls. See [docs/features/codex.md](../docs/features/codex.md).
- **AI providers** — the original six: OpenAI-compatible (any OpenAI-shaped endpoint, key optional so a local llama.cpp `llama-server` / LM Studio works keyless — see [docs/features/local-openai-servers.md](../docs/features/local-openai-servers.md)), Anthropic (key or OAuth), Google Gemini (key), Ollama (no key), **OpenRouter** (key or PKCE sign-in, OpenAI-shaped, OpenRouter model slugs as `id`), and GitHub Copilot (OAuth-only: GitHub device-code sign-in, per-chat Copilot token exchange, live model list — see [docs/features/github-copilot.md](../docs/features/github-copilot.md)). Adding a new provider is a localized change: a `buildRequest` + `parseEvent` in [src/ai.js](../src/ai.js), a row in [frontend/src/api.js](../frontend/src/api.js) `SETTINGS_PROVIDERS`, a choice in [frontend/src/providerChoices.js](../frontend/src/providerChoices.js), and (if the auth shape differs) an entry in [src/auth.js](../src/auth.js) `AI_TO_AUTH_PROVIDER`. The **Local command** provider is the process-transport example; see [docs/features/cli-provider.md](../docs/features/cli-provider.md). Providers that need their own sign-in flow (PKCE / OAuth / device code) add a `src/oauth-<name>.js` module that exports `register()` and call it from [src/index.js](../src/index.js) at startup. See [docs/features/ai-client.md](../docs/features/ai-client.md) and [docs/features/openrouter.md](../docs/features/openrouter.md).
- **Local command AI provider** — a trusted app-scoped executable receives chat JSON on stdin and returns NDJSON, with declarative models, native tool approvals, bounded output, cancellation, write-only command configuration, and no shared-project borrowing. See [docs/features/cli-provider.md](../docs/features/cli-provider.md).
- **MCP Apps** — always-available project interactive tool views using official AppBridge 2.0.3, distinct-origin sandbox proxy, header CSP, server-scoped tool authorization, automatic bounded user-text messages to the bound chat, and mobile/text fallback. Initial deployment is direct HTTP with a second listener; unsupported capabilities remain denied. See [docs/features/mcp-apps.md](../docs/features/mcp-apps.md).
- **On-the-fly MCP Apps** — native `show_chat_app` renders or updates a single-file HTML/browser-JS app view directly inside the current chat's tool card (from inline `source` + `filename`, an existing `path`, or `path` + `source` for in-place updates) without registering a project MCP server or MCP tool, with explicit approval, automatic card expansion/in-place reload, and agent messaging via `window.mouaifApp.sendMessage`. Request mode and project MCP settings can prepare a separate resumable development draft or save a single-file app under `.mouaif/mcp-apps/`. No installs, Node execution of app source, MCP server/tool registration, automatic opt-in or permission changes. See [docs/features/on-the-fly-mcp-apps.md](../docs/features/on-the-fly-mcp-apps.md).
- **MCP OAuth sign-in** — remote MCP servers (Streamable HTTP or legacy SSE transport) support authorization-code PKCE (dynamic registration, public, or confidential clients with a app-DB-stored secret) and the client-credentials grant, app-DB-backed tokens with refresh, and RFC 7009 remote revocation on Disconnect. See [docs/features/mcp-oauth.md](../docs/features/mcp-oauth.md).
- **Dictation** — speech-to-text with a per-app model choice: the `#/settings/dictation` page (Settings → App defaults → Dictation; `#/dictation` stays as an alias) for record, transcribe, edit, copy / insert / send, and a microphone button in the chat composer that transcribes **while the user speaks** (a 3 s *rotated complete segment* per request, the results joined into one growing draft; switchable on the page's Options row). Every request goes to `POST /api/ai/transcribe`, so the provider credential stays server-side. Three request families: OpenAI-shaped multipart `/audio/transcriptions`, OpenAI-shaped inline audio on `/chat/completions` (for an audio-input model with no transcription entry — on OpenRouter that is every Google Gemini row, which `/audio/transcriptions` rejects with `400 Model … does not exist`), and native Gemini `generateContent`. See [docs/features/dictation.md](../docs/features/dictation.md) and [docs/decisions.md](../docs/decisions.md) §27.
- **Chat screen capture** — an always-enabled Screen capture item in the chat File tools menu opens local full/changed-area PNG capture, timed snapshots, ignored/masked zones, and selected-image review; screenshot/video-import fallback (local preview, timeline frame selection and bounded interval extraction; only selected PNGs are attached). See [docs/features/screen-capture.md](../docs/features/screen-capture.md).
- **Subagent orchestration** — opt-in background handles, parent-only status/messages/stop and turn-scoped sibling publish/read under the existing Subagent family gate. Synchronous calls remain the default. See [docs/features/subagent-tools.md](../docs/features/subagent-tools.md).
- **Agent tool permissions** — saved and default agents can inherit, disable, require approval or allow available tools. See [docs/features/agent-tool-permissions.md](../docs/features/agent-tool-permissions.md).
- **Cooperative subagent groups** — parent-only coordination of shared objectives, member DAG readiness, ownership/workspace provenance, artifacts, proposed/approved contracts and conflict arbitration. Immediate status, read-only messages, explicit send delivery receipts, bounded shutdown and opt-in rooted recursive local-parent delegation with finite shared budgets; no automatic merge/rollback. See [docs/features/cooperative-subagent-groups.md](../docs/features/cooperative-subagent-groups.md).
- **Subagent image generation** — native OpenRouter Image API and chat-image responses, Gemini image chat and Imagen predict; generated inline images preview in nested cards and return to the parent as vision content. Optional `subagent.images` explicitly selects current-chat `imageRef` values from `list_chat_attachments`; no attachments transfer automatically. Generated artwork gets `generated:<seq>:<i>` refs for edit loops, its pixels are stored once, and the approval card lists shared images. See [docs/features/subagent-image-generation.md](../docs/features/subagent-image-generation.md).
- **Custom prompts** — user-authored system/role prompts, stored per project. See [docs/features/custom-prompts.md](../docs/features/custom-prompts.md).
- **Three prompt-size profiles**:
  - `very-small`: tool names with short descriptions, no full schemas.
  - `average`: compact prompt + full tool list.
  - `extensive`: full prompt + best-practice guidance and examples.
  - `chat`: empty system prompt (a plain conversation). Like the other profiles it is only a prompt-style choice; it does not change the chat's tool selection.
- **Trace-to-file option** — per-chat toggle (off by default) that writes that chat's events to `<projectDir>/.mouaif/traces/<chatId>.ndjson` in NDJSON, append-only, no rotation, so the user can commit the file with the project. Independent of chat storage; a one-shot "Export trace" action is also available. See [docs/decisions.md](../docs/decisions.md) §5.
- **Agentic coding (shell tool + multi-turn loop)** — the model can call a native `shell` tool that runs commands in the project dir; results are fed back to the model in a real multi-turn loop with no fixed tool-turn limit, so the model can read a file, run a build, read the error, and iterate until completion or user cancellation. Off by default per project; enabled via the **Shell tool** toggle in Settings → Project. Direct `@shell <cmd>` composer command (legacy `/shell <cmd>` still works) and `POST /api/tools/shell` too. See [docs/features/shell-tool.md](../docs/features/shell-tool.md).
- **CLI auto-approve** (formerly *Shell review*) — an optional second model (its own provider + model + prompt, project-scoped under `shellReview`) reads a proposed shell command and reports its effects with a SAFE / CAUTION / DANGER verdict, either on demand from the chat tool popup's **Review a command** button or automatically before every shell approval (`mode: always`), and can auto-approve SAFE commands when the shell tool is set to Ask. Display-only beyond that auto-approval: it never changes a command, its verdict rides the existing approval card and is delivered again from the pending queue after a reload, and a failed review never blocks a command. See [docs/features/shell-review.md](../docs/features/shell-review.md).
- **Chat working folders** — `change_working_folder` points a chat's shell/file directory at a directory that **already exists**, or returns it to the project folder with `""`. It takes `directory` (required) and an optional `chatId` defaulting to the calling chat. It creates nothing and never runs Git: preparing a workspace or checkout belongs to coding-prompt guidance and separately authorized shell calls. Chat storage and authorization stay project-scoped. Approval shows the action, target chat and destination. See [docs/features/chat-working-folder.md](../docs/features/chat-working-folder.md).
- **Native chat and app tools** — sixteen ordinary native functions that act on chats and on mouaif itself: the **Chats** family's `list_chats`, `get_chat`, `create_chat`, `update_chat`, `change_working_folder`, `search_models`, `start_chat`, `delete_chat`, `search_chats`, `attach_chat_image`, `list_chat_attachments`, and the **mouaif** family's `get_settings`, `update_settings`, `list_projects`, `get_app_info`. The two families are gates like File tools — **Chats** (`tools.chats`) and **mouaif** (`tools.mouaif`) — each a single gate with optional per-function overrides; the retired action-based `mouaif` tool is no longer advertised. Each family also carries leaves that are not in that sixteen: Chats holds `show_chat_app` (formerly `create_mcp_app`), `ask_user`, `task`, `report_progress` and `webpreview` (the tools the model uses *inside* one chat), and mouaif holds `restart_app`, `list_features` and `group_cli`. **The full native surface is 43 tools** — see [docs/features/tool-groups.md](../docs/features/tool-groups.md), whose table `scripts/test-tool-groups.mjs` holds against the model. See [docs/features/mouaif-tool.md](../docs/features/mouaif-tool.md).
- **Native file tools** — built-in `read_file`, `list_files`, `search_files`, `write_file`, and `edit_file`, plus grouped `group_read` / `group_edit` (up to 50 entries with per-entry outcomes). Same authorization gate and same UI cards as `shell`; controlled by **File tools** authorization in Settings → Project. See [docs/features/file-tools.md](../docs/features/file-tools.md), [docs/features/grouped-file-tools.md](../docs/features/grouped-file-tools.md), and [docs/decisions.md](../docs/decisions.md) §21.
- **Hide file content** — per-project read/search redaction with a dedicated numbered-file preview, tap-to-select lines, manual ranges, and retry-safe saving. Not a security boundary: shell, MCP, and other access are not filtered. See [docs/features/hide-file-content.md](../docs/features/hide-file-content.md).
- **Credential storage** — saved provider OAuth tokens and MCP OAuth tokens/client secrets use the app SQLite credential table; API keys remain in app settings. Legacy keychain entries copy on read without deletion; sign-out tombstones prevent re-import. The DB is not encrypted and uses owner-only POSIX permissions. See [docs/features/credential-storage.md](../docs/features/credential-storage.md).
- **App-level vs project-level settings** — settings can live globally (app SQLite store) or in a per-project `.mouaif.json`; project overrides app. See [docs/decisions.md](../docs/decisions.md) §1–§2.
- **Project-grouped chat list** — chats are grouped under a project card; the chat list scrolls inside the card, not the page.
- **Tabbed mobile UI with custom DevTools-style inspector**:
  - Tabs: **Chats**, **Inspector** (rebuilt from scratch on top of Chrome DevTools data — not a thin wrapper), **Settings** (Dictation is a Settings sub-page, `#/settings/dictation`).
  - The inspector must be a from-scratch mobile-friendly UI, not the default Chrome panel embedded in an iframe.
  - Data source: Chrome DevTools Protocol (CDP) over WebSocket. See [docs/decisions.md](../docs/decisions.md) §6.
  - Scaffold: **Preact + Vite**, served by `mouaif serve` at `/` (frontend in the `frontend/` dir at the repo root). See [docs/decisions.md](../docs/decisions.md) §7.
- **Project folder picker** — creating a project opens a folder list of existing dirs (anywhere on the filesystem) plus a "create new folder" action. See [docs/decisions.md](../docs/decisions.md) §4.
- **Project card actions** — "New chat" and a per-project options menu on each project card.
- **New-project folder picker** — creating a project opens a folder list (existing dirs) plus a "create new folder" action, with a sticky bottom bar choosing where settings live: `<dir>/.mouaif.json`, `<dir>/.mouaif/.mouaif.json` (complex projects), or the app DB. See [docs/features/folder-picker.md](../docs/features/folder-picker.md).

## 5. Stack reminder

- CLI: Node.js, `commander`, HTTP server with REST + SSE ([src/index.js](../src/index.js), [bin/mouaif.js](../bin/mouaif.js)).
- Default port: `5732`. New features must respect this and not change it silently.
- **Do not restart the server with the CLI.** The running `mouaif` server is managed by the host app, not the agent. Never run `mouaif serve`, restart, or stop commands on the server via the CLI.
- Keep the existing REST + SSE surface stable unless a feature explicitly requires a new endpoint; in that case, document it in the matching `docs/features/*.md` file.
