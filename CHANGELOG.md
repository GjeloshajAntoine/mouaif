# Changelog

All notable changes to `mouaif` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Releases are cut from `package.json` with `npm version <patch|minor|major>`,
which is the version shown by `mouaif info` and printed by `mouaif --help`.

## [0.21.0] — 2026-12-26

### Added

- **Terminal view decodes line editing and full-screen programs** — the terminal sheet keeps line edits, wrapping, scroll regions, tabs, the line-drawing charset and wide characters, and a full-screen program draws on its own screen so the ordinary one returns when it ends. See [CLI modal](docs/features/cli-modal.md).
- **Agent terminal commands stay out of shell history** — a command `cli_send` types at a shell prompt starts with a space, which bash, zsh and fish leave out of the history file; a program's input is never touched. See [background terminal](docs/features/background-terminal.md).
- **Model and usage only on the latest reply** — earlier replies keep their text and stay in the chat total, and the header's Context, Total and Balance chips hide while scrolled up. See [usage metrics](docs/features/usage-metrics.md).

### Fixed

- **Compact mobile rows, controls and touch targets** — chat, files, settings, Inspector, empty states, app header actions and populated views align with compact spacing and reachable touch controls. See [responsive layout](docs/features/responsive-layout.md).

## [0.20.0] — 2026-12-24

### Changed

- **Share by address** — the collapsed address form now sits under the invitation code in the **Share project** sheet, instead of only appearing after an invitation fails, so a mouaif outside the network can be paired directly. See [share a project](docs/features/share-project.md).

## [0.19.0] — 2026-12-23

### Added

- **Native CLI providers** — Claude Code, Codex CLI, Gemini CLI and GitHub Copilot CLI serve text chat with the account already signed in on the server: images, the chat's system prompt, per-CLI model options (reasoning effort, reasoning summary, native web search) and every tool call routed through mouaif's approvals, hooks and tool cards. See [CLI providers](docs/features/cli-providers.md).
- **Byte-identical prompt replay** — chat history is replayed byte-identically so provider prompt caches stay warm across turns, and rewritten history keeps replay metadata for unchanged rows. See [prompt caching](docs/features/prompt-caching.md).
- **Catalog-backed Codex options** — Codex model options come from the model catalog, and the chat shows a context meter. See [Codex](docs/features/codex.md).
- **Readable tool cards** — a tool without a view of its own shows labelled fields, lists and states instead of JSON, with a **Raw result** toggle; the request is shown once, in the card header. See [tool cards](docs/features/tool-card-expanded-view.md).
- **Scheduled wakes in words** — `schedule_wake` accepts local clock times and named timezones and reports the due time in UTC and in the timezone used; a wake parked on an approval reports `waiting`, and wakes on a shared project run as that share. See [scheduled wakes](docs/features/scheduled-wakes.md) and [share a project](docs/features/share-project.md).
- **Local project invitations** — shared-project invitations are discovered on the local network without a signaling service. See [share a project](docs/features/share-project.md).
- **One-bar file editor** — the file editor has a single bar and a real full screen. See [files and text](docs/features/files-modal-text-and-images.md).
- **Shared Icon component and unified switches** — one Icon component across the app, an icon choice in Settings and unified switches. See [design tokens](docs/features/design-tokens.md) and [settings](docs/features/settings-ui.md).
- **Inspector navigation** — panel toggles and element picking are streamlined, the address and navigation controls stay in the title bar, and the Inspector session survives drops, reloads and page changes. See [Inspector](docs/features/inspector.md).

### Changed

- **Model picker** — each model is listed once, CLI defaults are shown by provider and model, and models are identified by provider and model. See [model picker](docs/features/model-picker.md).
- **Chat header** — controls are separated and the header geometry stays stable while editing. See [editable chat header](docs/features/editable-chat-header.md).

### Fixed

- **Cache pricing** — prompt-cache reads and long-prompt tiers are priced per model. See [usage metrics](docs/features/usage-metrics.md).
- **Shared-project models** — model options resolve on the provider machine, and borrowed ChatGPT responses parse on shared projects. See [share a project](docs/features/share-project.md).
- **Chat search** — unindexed message ranges are seeked instead of scanned. See [project card search](docs/features/project-card-search.md).
- **Recursive file listings** — filename boundaries are respected. See [file tools](docs/features/file-tools.md).
- **Max output tokens** — the cap control is hidden where no cap is sent. See [max output tokens](docs/features/max-output-tokens.md).
- **Subagent usage** — cumulative subagent input is reported alongside cache reads. See [usage metrics](docs/features/usage-metrics.md).

## [0.18.0] — 2026-12-19

### Added

- **Compact Inspector chrome** — the Inspector drops the vertical padding around the nav row, panel switcher, card headers and status pill, tightens the card gap, caps the preview at 40 dvh and the Styles card at 52 dvh (72 dvh when Styles is the only panel) so the panels get the screen; touch targets stay at `--tap`. See [Inspector](docs/features/inspector.md) and [Inspector fullscreen](docs/features/inspector-fullscreen.md).
- **Styles focused on the selected element** — the Styles card is laid out around the selected element, with the element navigation shown by default and kept folded when it would crowd the card. See [Inspector](docs/features/inspector.md).
- **Background CLI log viewer** — background CLI output is recovered in a dedicated log viewer, and the CLI textbox disables mobile autocorrection. See [background terminal](docs/features/background-terminal.md).

### Fixed

- **Shared-project ChatGPT parsing** — borrowed ChatGPT response parsing is allowed on shared projects. See [share a project](docs/features/share-project.md).

## [0.17.0] — 2026-12-18

### Added

- **Sign in with ChatGPT** — Codex uses the official Sign in with ChatGPT flow (loopback PKCE, dynamic agent registration), with app-DB credentials, refresh/revocation, passphrase-protected export/import for remote VMs, and a paste-the-callback sign-in for remote deployments. Saved OAuth credentials are encrypted at rest. See [Codex](docs/features/codex.md) and [credential storage](docs/features/credential-storage.md).
- **Workspace-aware Codex quotas** — chats show workspace-specific quotas, reset times, warnings, and the ChatGPT plan balance; weekly-only plans are distinguished and five-hour usage is recovered when reported. See [Codex](docs/features/codex.md).
- **Typed per-model options** — model options are saved per provider connection across the App, Project and Chat scopes, and the agent editor offers the project's models. See [model preferences](docs/features/model-preferences.md).
- **Per-model configuration for subagents** — named and default subagents can have approval modes configured, and every subagent budget is declared as a `subagentLimits` setting. See [subagent tools](docs/features/subagent-tools.md) and [cooperative subagent groups](docs/features/cooperative-subagent-groups.md).
- **Project artifacts on demand** — project artifacts are shared under the `project/` prefix. See [chat artifacts](docs/features/chat-artifacts.md).
- **Resizable Canvas Inspector** — a mobile-first Inspector navigation redesign with inline CSS declaration editing, element history, and unified Canvas toolbars, logs and editing surfaces. See [Inspector](docs/features/inspector.md).
- **Streamlined Add project folder picker** — the folder picker was rebuilt for mobile, and project sharing no longer requires app authentication. See [folder picker](docs/features/folder-picker.md) and [share a project](docs/features/share-project.md).
- **Registry-backed abilities** — tools, slash commands, extension agents, skills and prompts are described in one registry, with extension UI slots and the `context.build` / `turn.retry` hook stages. See [extensions](docs/features/extensions.md) and [hooks](docs/features/hooks.md).
- **Provider key status** — the settings page shows whether a registered provider's key is present.

### Fixed

- **Chat transcript rendering** — the virtualized transcript is the only message source under load: direct tool results, rich app cards, progress cards and subagent follower settlement all route through the mounted `TranscriptView`, and keyed rows and reading position survive a re-window. See [chat transcript rendering](docs/features/chat-transcript-rendering.md).
- **Chat paging and recovery** — failed history windows retry without losing the paging cursor, virtual run and tool rows are revealed before paging older history, nested disclosures are restored on load, and the newest window is measured before paint. See [chat backward pagination](docs/features/chat-backward-pagination.md).
- **Subagent failures** — nested subagent failures are surfaced, retries are queued while a chat is busy, call ids are reused and settled rows are bounded.
- **Compact mobile controls** — 44 px tap targets for Send and transcript navigation, two-row chat header icon stack, aligned compact header and editor controls, and shared compact confirmations keep keyboard focus in the top sheet.
- **Midnight theme** — compact Midnight controls, Inspector panels and list typography were unified.
- **Sharing** — share withdrawals are confirmed and manual pairing and join flows recovered.
- **Provider catalogs** — Gemini catalog keys stay in headers across all model slices, and unsupported subscription sign-ins and saved provider credentials are blocked.
- **Security** — opaque and cross-site browser origins are rejected, and loopback proxies are treated as remote for ChatGPT credentials.

## [0.16.0] — 2026-12-12

### Added

- **Invite a project by QR code** — sharing no longer needs the recipient's address: the sharing mouaif asks for an invitation and shows it as a QR code plus a nine-digit number, the other mouaif scans or types it, reviews the project and accepts. Invitations expire after 15 minutes, can be cancelled and are consumed on first use, and the two servers connect over a WebRTC data channel negotiated through an optional self-hosted signaling service (`MOUAIF_SHARE_SIGNAL`), with the manual WebSocket dial kept as the fallback. New endpoints `POST /api/share/invite`, `/api/share/cancel` and `/api/share/join`, gated behind the same app access. See [share a project](docs/features/share-project.md).

### Fixed

- **The virtualized transcript is the only message source under load** — direct tool results, rich app cards, progress cards and subagent follower settlement all route through the mounted `TranscriptView` instead of appending rows beside it, keyed chat rows and the reading position survive a re-window, and nested subagent cards persist through launch receipts and out-of-order settlement. A late live frame updates its own existing card in place instead of drawing a second one. See [chat transcript rendering](docs/features/chat-transcript-rendering.md).

## [0.15.0] — 2026-12-12

### Fixed

- **Shared with me is always reachable** — the Add project page only showed the **Shared with me** entry while an invitation was waiting, so a fresh install had no way into the shared list. The entry is now always present, keeps its accent styling only while invitations wait and shows a chevron otherwise, and the shared-project cards get name, path and meta rows with full-width actions. See [share a project](docs/features/share-project.md).

## [0.14.0] — 2026-12-12

### Added

- **One registry for everything the agent can reach** — tools, slash commands, extension agents, skills and prompts are described in `src/content/registry.js` and routed through it, so a new ability is added in one place. Extension UI slots and host actions let an extension draw into the chat, and two new hook stages — `context.build` and `turn.retry` — can add context before a model call and observe a retried turn. See [extensions](docs/features/extensions.md) and [hooks](docs/features/hooks.md).
- **A delegated conversation is stored outside the message row** — a `subagent` result keeps a pointer and a count (`chatStored`, `chatCount`) and its turns live in the `subagent_chat_store` table, so one delegation no longer makes a multi-megabyte `message_store` row that every chat open, older-agents page, `get_chat` and trace write had to pay for. Existing inline rows keep rendering and migrate in the background. See [subagent transcript storage](docs/features/subagent-transcript-storage.md).
- **`get_chat` paginates and reads one message whole** — the native tool takes `beforeSeq`/`messageLimit` for a page of history and `seq` with `offset`/`limit` for a full body, and reports `nextBeforeSeq`, `truncated` and `totalChars`, so a long chat can be read in pieces instead of being cut off.
- **The Clear theme** joins the built-in themes.
- **`@Terminal` and a CLI category in the `@` list** point the agent at your open terminal sheet.
- **The composer microphone sits beside Send** instead of stacking above the pill, and retracts while you type.

### Changed

- **Shell review is now CLI auto-approve** — the same reviewer model, prompt and SAFE/CAUTION/DANGER verdicts, presented as auto-approval: the project settings page, its link row, the chat sheet and the settings registry use the new name, and the page keeps only the model picker, the mode select, the auto-approve toggle and the prompt. See [CLI auto-approve](docs/features/shell-review.md).
- **The chat header and scroll navigation are their own module**, separate from the transcript.

### Fixed

- **The virtualized transcript is the only message source** — while the windowed list is mounted, the legacy imperative appenders refresh it instead of drawing a second row outside the virtual spacer, so a live tool call cannot be duplicated or lost when the window scrolls away.
- **The installed iPhone app fits the screen** — the empty header row collapses, the status-bar strip is painted behind the content instead of over the chat head, the soft keyboard no longer leaves a gap, and the service worker stops caching the app shell. See [PWA](docs/features/pwa.md).

### Performance

- **Search is answered from a trigram index** instead of scanning the transcript.
- **Older agent rows are projected** and the chat-list index was upgraded, cutting the cost of opening a chat with long histories.
- **Per-keystroke work in the composer and the tool popup** is reduced.

## [0.13.0] — 2026-11-30

### Added

- **The agent can work in your own terminal** — two native mouaif tools, `cli_read` and `cli_send`, let the model read the CLI sheet's shell and type into it, for the things only your live session has: a venv or env vars you set, a program waiting for input such as an npm one-time code or a `y/n` question. Access is granted per chat, explicitly, either by approving the "Use your terminal" card (read only / read and type, earlier output off by default) or with the sheet's ✦ button, and it ends when revoked, when the shell stops, or after 30 minutes unused. Typing waits while you type, sends detect the prompt return, and every agent line is marked. See [background terminal](docs/features/background-terminal.md#agent-access).
- **Background CLI commands in the CLI sheet** — the sheet's header title is now a dropdown that switches between the interactive shell and any background command started by `shell` or `group_cli` with `async: true`, tailing its log file live with its state (`running`, `done`, `stopped`, `exit <code>`), its pid and a **Stop** action. The File menu's **Cli** row shows a badge with the running count. Three routes are added: `GET /api/tools/cli/jobs`, `GET /api/tools/cli/job-output` and `POST /api/tools/cli/job-stop`.
- **A wording set can re-word a single parameter** — next to the existing tool description and field renames, a set can now give any top-level parameter its own description; the model is sent the custom wording, the Edit workspace gets a description box per field, and Compare, normalization, pruning, copy and reset all carry it. See [tool wording](docs/features/tool-overrides.md).

### Changed

- **Child tools indent under their group row** in the tool tree, one 0.5 rem step past the parent column, keeping the branch line that shows the hierarchy.

### Fixed

- **The model picker stays inside the viewport** — the trigger is re-measured when the visual viewport changes, the popup's left offset and width are clamped with an 8 px margin, and long model ids and labels truncate instead of pushing the popup off-screen.

## [0.12.0] — 2026-11-29

### Added

- **Talk to a Gemini Live model** — Settings → App defaults → Live voice (`#/settings/live-voice`) opens a realtime session you can speak to, interrupt and transcribe, and the chat model picker now tags Live-capable models **LIVE**: picking one mounts a Live bar in the composer (mic, mute, voice, typed turns, meter), seeds the session with the chat's history and saves completed turns back as chat messages. The provider key stays server-side: the browser talks to mouaif's `/api/ai/realtime` and the server relays to the Live API. See [live voice](docs/features/live-voice.md).
- **An editable chat header** — long-pressing the chat header opens an in-place WYSIWYG editor with a tray below it: elements can be dragged within a row, moved between the top and model rows, or parked in the tray, and a tray chip's ＋ adds an element that was not in the header at all (the first is the Trace switch). Elements that declare more than one shape get a variant button, so the same control can be a dot on a phone and labelled on a wider frame. The layout and the variants survive a reload, and a layout saved before an element existed upgrades instead of resetting. See [editable chat header](docs/features/editable-chat-header.md).
- **Group members can message each other** — `subagent_send` was parent-only, so two members of a cooperative group could share notes but not talk about them. A member may now send to a teammate of its own group, with the same receipts. See [cooperative subagent groups](docs/features/cooperative-subagent-groups.md).
- **Agent file names match a pattern** — the agent file checklist gained a name box beside it, so files beyond the built-in `AGENTS.md` / `CLAUDE.md` / Copilot names can be picked up by pattern. See [agent file picker](docs/features/agent-file-picker.md).
- **Type straight into the CLI terminal** — the CLI sheet now works like a terminal window by default: every keystroke goes to the shell as you type it, the shell's own line editor echoes and completes, and the cursor is drawn on screen. A header button switches to the old textbox (the choice is remembered). The sheet follows the on-screen keyboard, so the prompt stays visible. See [CLI modal](docs/features/cli-modal.md).
- **The model can choose a subagent's model** — the `subagent` tool takes optional `providerId` and `modelId` (found with `search_models`), so a subagent made on the fly can run on any connected model, not only on one pinned in Settings. The approval card shows the choice and can still change it. See [agents](docs/features/agents.md#subagents-made-on-the-fly).
- **`search_models` knows your favorite and latest models** — every result says whether you pinned it (★) and when you last used it, and `only: "pinned"` or `only: "recent"` lists just those, so "use my favorite model" works without guessing. Pins are now kept on the server as well as in the browser, so they also follow you to another browser. See [chat model tools](docs/features/chat-model-tools.md#search-options).

### Changed

- **The Styles editor answers one question per row** — the Inspector's inline value editor had grown a typed field, a value rail, per-kind rails, a unit row, presets, suggestions and a type switch at once in a 352 px panel; it is now one control per value kind. See [Inspector Styles](docs/features/inspector-styles.md).
- **Tool wording is one workspace card** — the page is rebuilt around a horizontal set deck (Built-in, each set with a changed-tool badge, ＋ New set, Import) and one card with inline rename, Active/Make default, an Edit/Compare toggle, 1-tap Duplicate and a More menu, with per-row *vs Built-in* diffs and inline diffs in Compare. See [tool overrides](docs/features/tool-overrides.md).
- **Subagent cards start collapsed** like every other tool card and open on a head tap; a failed run opens itself and the open/closed choice survives the settle.
- **The Files editor has a path row and a breadcrumb strip**, and its actions wrap onto their own line on a phone.
- **The Chats list stays mounted under a chat** and slides between the two, so Back no longer replays every card, refetches the list or loses the scroll position. See [chat list return](docs/features/chat-list-return.md).
- **The built-in tool descriptions are shorter** — action-first wording for `report_progress`, `task`, `schedule_wake`, `hook_create`, `create_mcp_app`, `subagent`, `subagent_read` and `search_models`, with names, enums and behaviour unchanged.

### Fixed

- **Menus, popovers and edges sit on their own surface**, the menu surface and edge tokens are calmer, and tool cards have a readable surface with a steadier summary width.
- **The simplified-view category rows dropped their checkbox**, and a chat tool row's Off/Ask/Allow switch is its only control.
- **Settings:** a provider that is not set up says so instead of showing its form, "No project selected" is shown on Custom actions and File tags, and `?` help popovers close on an outside tap or Escape.
- **The CLI sheet accepts a paste** after copying from the terminal screen, the file editor keeps Close at the end of the header and in path edit, and the composer attachment chips are tidier.
- **A sheet whose code chunk cannot be loaded reports it** instead of failing silently.
- **The Inspector preview appears on its own** — the Preview panel could sit on `capturing…` with an empty frame for up to three seconds after picking a target, because its first capture ran before the CDP socket had opened and the 3 s safety poll was the next retry. It now retries a connecting socket quickly, so the page shows up without pressing Refresh. See [inspector](docs/features/inspector.md).
- **App images set from script now load** — an MCP App that sets `img.src = 'artifact:logo.png'` (or keeps the name in its JSON data) showed a broken image, because only `src`/`href`/`poster` attributes and CSS `url()` were inlined. A whole quoted `artifact:` string is now a link too. See [chat artifacts](docs/features/chat-artifacts.md).
- **The Inspector preview fills every segment row**, and its Styles panel no longer leaves a dead cell.
- **A tool-wording overlay/gesture compare panel added in this cycle was reverted** before release.

## [0.11.0] — 2026-11-23

### Added

- **A redesigned UI built on one token set** — hierarchy, surfaces, sheet borders, card elevation, frosted popovers, compact navigation and the chat styling all follow `--` design tokens, so the Inspector and every settings page inherit the app theme instead of a hard-coded palette. See [design tokens](docs/features/design-tokens.md).
- **The app follows the window width on desktop** — the shell, list views and the chat column no longer stop at 1152 / 896 / 704 px; wide windows fill the room, and docks such as the Agents card stretch with the layout. A phone is unchanged. See [responsive layout](docs/features/responsive-layout.md).
- **Notice-driven views instead of polling** — the hooks bar, extension docks, app context bar, the chat's hooks / webhook / run docks, the @ list, the share sheets, MCP sign-in and MCP App status, and the update check now refetch when a `project_changed` / `app_changed` notice arrives, when a turn ends, or when the page comes back. A page following a running chat also receives the turn's live subagent cost, so the chat Total keeps moving without a reload. See [live events](docs/features/live-events.md).
- **Off-screen transcript rows leave the DOM** — rows more than two viewports away have their contents moved into a detached fragment at their measured height, so a long chat keeps its scroll position with far less memory. See [chat transcript rendering](docs/features/chat-transcript-rendering.md).
- **A compact single-bar file editor** with filter, find and a modal confirm, matching the web preview's header size.
- **The web preview dock stays visible beside an open tool** from 1100 px: while Files, Git, CLI, MCP, artifacts, the file editor, screen capture or extensions are open, the dock becomes a fixed card on the right and the modal shifts left. See [web preview](docs/features/webpreview.md).
- **Transparent inline MCP Apps** — `create_mcp_app` takes `inline: true|false`, and a server app UI resource can declare `_meta.ui.prefersBorder: false`, so the app blends into the conversation at its place in the chat rather than taking the bottom slot. See [MCP Apps](docs/features/mcp-apps.md).

### Changed

- **Stored records are no longer pruned on their own** — OAuth pending flows, hook runs, runs, finished wakes, webhook calls and background jobs stay until the user (or deleting a chat or webhook) removes them; listings cap how much they show. See [chat storage](docs/features/chat-storage.md).

### Fixed

- **The chat transcript scrollbar is visible again**, and the artifacts sheet sizes, centres and wears the app-consistent header.
- **Settings write and project updates no longer lose concurrent changes**: setters take the write lock, overlapping file editor saves stay atomic, and unreadable project settings retry their migrations.
- **Approval prompts and running subagents follow permission changes during a run**, and the subagent approval card offers every provider's models.
- **The agent network** keeps delegation order when older rows are paged in, nests late-announced agents, ends orphaned runs, shows cooperative groups as a level of the tree, and fills the room it is given on a phone and full screen.
- **The subagent card** keeps its model/context line in place, keeps an on-the-fly subagent's name in the parent's result, and names and instructs on-the-fly subagents without a saved agent.
- **Settings pages** line up on one 10 px gutter, keep the same page titles and back arrows, and style the Agents and Custom actions lists again; the repeated prompt-style note is gone.
- **The extension dock's Open/Close button stays on the title row**, hook notes no longer nest a scroll, and the mobile preview keeps its tap targets.
- **A route view rebuilds when its projectId changes**, and custom actions route through one setter.
- **The chat sends the thinking level and max output tokens from one stored copy.**

## [0.10.0] — 2026-11-21

### Removed

- **A turn's subagent run budget** — a chat's delegated runs are limited only by nesting depth, not by a turn-wide count. See [recursive delegation](docs/features/recursive-subagent-delegation.md).

### Added

- **One MCP workspace** — Settings → MCP servers now manages app and project servers, permissions and tools on one page: quick actions (Browse store, + Add server, Import JSON, Copy JSON), the default Off / Ask / Allow permission, Start all / Stop all, live search and status filters. Each server card shows its scope, transport and OAuth badge, offers an inline Off / Ask / Allow override with Reset, expands to per-tool permissions, runs its lifecycle controls and reports errors in place. Imports accept Claude Desktop, Cursor and VS Code JSON and `.mcp.json` files, secrets redacted. See [MCP](docs/features/mcp.md).
- **A design loop in the web preview** — the preview viewer gains a prompt bar that sends a chat message without leaving it, reloads (Live) or re-captures (Screenshot) when the agent's turn ends, and a Compare view that slides the newest capture against an earlier one. The dock shows a working dot and flashes when the new version lands. See [preview design loop](docs/features/preview-design-loop.md).
- **Background subagents that outlive their turn** — a `background: true` run is now scoped to the chat, so its callId keeps working with `subagent_status`, `subagent_messages`, `subagent_send` and `subagent_stop` from any later turn, and its result is stored when the starting turn's stream is already gone.
- **Retry a failed subagent** — a delegation that failed now says why, in its card and in a dock under the chat, with Retry (and Retry all); a transient upstream failure before any output is retried once automatically. See [subagent tools](docs/features/subagent-tools.md).
- **Model and context under a subagent card's head line**, so an expanded card says which model ran it and how large its context was.
- **A three-column drag navigator in the Inspector element tree** — Parent / Siblings / Children columns under the breadcrumb: tap a row, or drag the block to step through siblings vertically and children or parents sideways, with the target filled in and a distance readout.
- **An inline live value editor in the Inspector Styles panel** — the editor opens under the declared row that was tapped, with a large centred value, the property's own control (rail, swatches, keyword segments), live writes from those controls and a "was … · Reset" line, following the redesign of the declared rows.
- **Descriptions for two more project settings** — Tool view and Web preview links now appear in the settings search and page links.

### Fixed

- **Dictation options in one saved section**, and a live take whose 3-second segment failed now settles instead of spinning forever; transcriptions follow the connection (Copilot token exchange, Ollama's `/v1`, Azure `api-version`, keyless local servers) and live-catalog transcription models are priced.
- **Late subagent events** can no longer land on a later turn's card, and a nested `group_cli` batch renders with its per-entry terminal preview.
- **The agent network** keeps delegation order when older rows are paged in, shows data for a chat whose delegations are older than the opened page, and fills the room it is given on both a phone and full screen.
- **Shorter startup download** — the MCP SDK and Zod are split into their own cached chunks, so the entry bundle every UI edit re-downloads drops from 833 kB to 621 kB with the same startup total.

## [0.9.0] — 2026-11-17

### Removed

- The cap on subagent model requests running at the same time (`subagentLimits.maxConcurrent`, default 4) is gone: subagents no longer queue for a slot, and a stored `maxConcurrent` is ignored.

### Added

- **More extension points**: extensions can add a button and a `/command` to the composer (`composer.action`), actions under chat messages (`message.action`), and entries in the file editor (`files.action`), the Git sheet (`git.action`), the Inspector (`inspector.panel`) and the app header (`app.panel`). New watch-only hook events: `chat.create`, `chat.delete` and `model.change`, which views can also receive as an event. See [Extensions](docs/features/extensions.md) and [Hooks](docs/features/hooks.md).
- **Per-agent subagent limits** — each agent, the default subagent included, sets its own limits in its editor: nesting levels below it (`maxNesting`) and total runs (`maxRuns`) for its subtree, which never loosen the turn-wide limits. Empty means the launch's own limits apply.
- **Subagent limits are a setting** — how deep subagents may nest and how many one turn may start (`subagentLimits`) can be set per project or app-wide in the settings files, `PUT /api/settings/*` and `update_settings`. A value that is not a whole number of at least 1 is refused when it is written; there is no maximum. The `subagent` tool now tells the model the configured depth, and with depth 1 no longer says that subagents can delegate. See [Recursive subagent delegation](docs/features/recursive-subagent-delegation.md).
- **Yellow Paper theme** — a built-in light theme with warm yellow cards on an ivory background, near-black ink and amber highlights. Pick it in **Settings → Themes**. See [Themes](docs/features/themes.md).
- **`subagent.end` hooks** — a hook can run when a delegated run finishes, at any depth, whether the model waited for it or ran it in the background, and add context for the parent. See [Hooks](docs/features/hooks.md).
- **Clearer provider setup** — **+ Add provider** now asks how you want to connect (sign in, paste a key, or your own server) and shows only what that needs. Each provider is tested when you add it, and the list shows whether it's connected, or why not. Text typed for one provider can no longer carry over to another, and an address with placeholder text or a required key left empty is refused
- **Several connections of one provider** — add the same provider more than once in **Settings → Providers**, each with its own name, API key or signed-in account, base URL, model list and balance. Existing connections keep working as they are.
- **Chat artifacts** — files kept with a chat. Manage them from **File tools → Artifacts**, edit them in the Files editor, tag one in a message with `@artifact:<name>`, and let the agent create and use them with `list_artifacts`, `read_artifact`, `save_artifact`, `delete_artifact` and `export_artifact`. `read_file`, `group_read`, `list_files`, `search_files` and `attach_chat_image` also take `artifact:<name>`. Where they are stored follows the project's settings storage: the app database for a project that keeps its settings there, otherwise `.mouaif/artifacts/` in the project. An MCP App can link one as its data with `artifact:<name>` in its HTML: saving new data reloads the app, and `create_mcp_app` with `relink` points it at another file, without sending its HTML again.
- **Only the latest MCP app stays at the bottom** — when a chat opens several MCP Apps, from a server or `create_mcp_app`, just the newest (or the one last updated) stays pinned below the conversation; earlier app cards return to their place in the chat and keep running there. See [MCP Apps](docs/features/mcp-apps.md) and [on-the-fly MCP apps](docs/features/on-the-fly-mcp-apps.md).
- **Edit a recurring task's prompt** — the bar above the composer has a **Prompt** button that expands the task's full prompt and lets you edit it. The change applies from the next run; runs already in the chat are untouched. See [scheduled wake-ups and recurring tasks](docs/features/scheduled-wakes.md).
- **Recurring tasks** — `schedule_wake` now takes a prompt and a regular time: an interval (`every`, no drift) or a clock time (`time`, `days`, `timezone`, following daylight saving). Each run starts a fresh context at its own prompt in the same chat (earlier runs stay visible but are not sent to the model), never overlaps the previous turn and skips missed slots. A repeat is open-ended until cancelled (or `maxRuns` / `until`), one per chat, and opens a hidden run so the bar above the composer can pause or stop it and a spend cap applies. Every run stays in the chat, is marked `Scheduled · run N`, and a Runs list above the composer jumps to any of them. See [scheduled wake-ups and recurring tasks](docs/features/scheduled-wakes.md).
- **Long-running runs** — `run_start`, `run_status` and `run_end` give a chat that works for hours a goal and limits (turns, spend, time). A bar above the composer lets you pause, resume or stop the run. mouaif enforces the budget with a final wrap-up turn, reminds a run that has gone quiet and marks it stalled after three ignored reminders, notifying you. See [long-running runs](docs/features/long-running-runs.md).
- **Scheduled wake-ups** — `schedule_wake`, `schedule_list` and `schedule_cancel` let a chat come back to its own work later. The assistant saves a message for a time, a repeat or a background job finishing, and mouaif starts a turn in the chat when it is due, including after a restart. See [scheduled wake-ups](docs/features/scheduled-wakes.md).
- **Background job records survive restarts** — a finished background job keeps its outcome after mouaif restarts, and one that was running is marked lost.
- **Tool wording** — Settings → Project → Tool wording keeps named wording sets for tool descriptions and field names. Create a set as a frozen copy of Built-in, a copy of another set, or empty. Edit it, compare any two side by side with a word diff, and import or export it as JSON. Then make one set the default for the project's chats. Changes stay a draft until Save. The model sees the re-worded tool; calls are mapped back to the original field names before anything runs. See [tool wording](docs/features/tool-overrides.md).
- **Shell review** — an optional second model reads a shell command before you approve it and reports its effects with a SAFE / CAUTION / DANGER verdict. Its own provider-qualified model and prompt live in Settings → Project → Shell review, with three modes (off / on demand / always); the chat's tool popup gains a **Review a command** button that reviews a draft on demand. The reviewer is display-only: it cannot run, approve or change anything, its verdict rides the existing approval card (and survives a reload), and a failed review never blocks a command. See [shell review](docs/features/shell-review.md).
- **Recursive subagent delegation** — opt-in finite root depth/concurrency/total-run budgets, local-parent child/group control, upward conflict escalation, inherited restricted permissions/attachments/model and subtree cancellation with descendant billing counted once. See [recursive delegation](docs/features/recursive-subagent-delegation.md).

- **Cooperative subagent groups** — parent-created member DAGs with shared objectives, ownership/workspace provenance, discoverable artifacts, proposed versus approved contracts and explicit conflict arbitration. Status is immediate, messages are read-only, explicit sends have delivery receipts, observations and shutdown are bounded. See [the feature page](docs/features/cooperative-subagent-groups.md).

- **Subagent orchestration** — opt-in background handles let the parent observe, steer and cancel isolated nested work while it runs. Parent-only controls and bounded sibling publish/read handoffs share the existing Subagent gate; handles and handoffs expire with the parent turn. Pending approvals cancel per child, final transcripts/costs settle once, and synchronous calls remain the default. See [the feature page](docs/features/subagent-tools.md).
- **Bounded wait foundation** — internal abortable duration/scoped-job observations with one unreferenced ticker, a four-minute per-wait cap and deterministic cleanup. Recursive run/group and fresh-context scheduling adapters remain unenabled pending safe lifecycle contracts. See [docs/features/bounded-wait-foundation.md](docs/features/bounded-wait-foundation.md).

- **Background job handles** — asynchronous `group_cli` entries include scoped stable job IDs with bounded, process-local terminal metadata retained for one hour. No wait/cancel tool or schedule is enabled by this foundation. See [docs/features/background-job-handles.md](docs/features/background-job-handles.md).

- **Discoverable subagent model defaults** — optional chat/project defaults for unpinned runs, provider-qualified agent summaries, and approval cards showing the effective model. Tested precedence is approval pick → selected agent/default-agent pin → chat default → resolved project default → chat model; stale lower-priority pins no longer block an explicit pick. Existing catalog search and pins are reused; no provider/model policy is applied. See [Agents](docs/features/agents.md).

- **On-the-fly MCP Apps** — create an app development draft in a separate chat or import one HTML/browser-JS file from project MCP settings. A trusted zero-network stdio adapter serves it through the existing opt-in MCP Apps sandbox. See [On-the-fly MCP Apps](docs/features/on-the-fly-mcp-apps.md).

- **Automatic MCP App text messages** — sandboxed apps can send user text into their server-bound chat and start the normal AI runner without confirmation. Prompts are app-attributed, text-only, size/rate limited, rejected for busy chats, and return no conversation or AI output to the app. See [MCP Apps](docs/features/mcp-apps.md).

- **MCP Apps** — opt-in interactive tool views following the official MCP Apps overview and linked official protocol, using AppBridge 2.0.3, a distinct-origin sandbox listener, deny-by-default HTTP CSP, bound server/tool approvals, cancellation and mobile inline/fullscreen views with text/image fallback. Direct HTTP initially; HTTPS and unsupported app capabilities fall back. Verified with the official App SDK in Chrome and isolated Docker tests. See [MCP Apps](docs/features/mcp-apps.md).

- **Local preview proxy** — the web preview's Live mode framed a page in *your* browser, so `http://localhost:5173/` meant the phone you were holding, where no dev server runs. A local URL is now loaded through mouaif's own `/api/preview/<scheme>/<host>[:port]/<path>` proxy, which fetches the page on the machine running mouaif and re-serves it from the app origin — so a Vite / Next / SvelteKit / static dev server is reachable from any device on your network. The target is a **path prefix**, not a query string, so relative imports and redirects resolve on their own; root-absolute URLs (`/@vite/client`, `/src/main.jsx`, `/style.css`, a root-absolute `Location`) are pointed back at the proxy in the text bodies it serves — HTML, CSS and JavaScript only, never JSON — so a whole module graph loads and a Vite page boots inside the frame. The viewer's footer reads `via proxy`. Loopback and the container-to-host aliases (`host.docker.internal`, …) only — every other host is `403`; `GET`/`HEAD` only; cookies cross in neither direction; the frame is never cached and no upstream `X-Frame-Options` / CSP is forwarded. See [docs/features/local-preview-proxy.md](docs/features/local-preview-proxy.md).

- **Grouped CLI tool** — a new native `group_cli` tool runs an ordered list of shell commands in one call and reports every entry's own stdout, stderr, exit code and duration, instead of stopping at the first failure. An entry marked `"async": true` (or a whole call marked `async`) is **started in the background**: the call returns immediately with a pid and a log path under the project's `.mouaif/logs/`, the command keeps running, and later entries can run while it is up. Each entry reuses the single shell runner, so the working folder, interpreter resolution, environment denylist and output cap cannot drift from a `shell` call, and the live preview streams per entry. It is a leaf of the `mouaif` tool family and ships with [its own doc](docs/features/grouped-cli-tool.md).

- **Built-in `mouaif-config` skill** — the app now ships one skill of its own, so a project with no `.agents/skills` still has something to activate. It teaches the assistant to read and change a project's configuration through `get_settings` / `update_settings`: which settings key lives at app or project scope, the provider ids a project model may reference and which of them are key-based versus plan sign-ins, agents, the tool-authorization gates with their `off` / `ask` / `allow` modes, and that MCP servers are configured in the app. It appears, toggles and can be disabled like any other skill, and a project's own `.agents/skills/mouaif-config/SKILL.md` replaces it.

### Changed

- **`get_app_info` folded into `list_features`** — the two returned the same report, so the model now sees one tool. A startup migration moves stored `get_app_info` selections and permissions to `list_features`. `create_chat` takes `draft` (its old name `topic` still works internally), `get_settings` and `update_settings` require `scope` instead of defaulting to different stores, and `group_cli` no longer advertises its ignored `parallel` argument. See [native chat and app tools](docs/features/mouaif-tool.md).
- **Notifications from recurring runs** — a scheduled run has no browser session, so its "response complete" notification, tool approvals, questions and errors were never sent. They now reach every subscribed device, and the completion notification shows the message the run wrote. See [scheduled wake-ups and recurring tasks](docs/features/scheduled-wakes.md).
- **Codex usage chip shows both rate-limit windows** — the chat head's provider chip now reads `Codex Plus 5h 62% · 7d 28%`: the plan, the primary 5-hour session window and, when the account reports one, the weekly window. It was `Plan plus 62%`, the session window alone.
- **Working-folder changes no longer manage Git** — the tool only ever selected directories; Git isolation is coding-prompt guidance carried out through separately authorized shell calls. Existing folders and externally prepared worktrees are reused unchanged; the legacy `branch` result stays `null`.
- **Explicit directory approvals** — **Change working folder** cards explain where files read or edited and commands run for the named chat will work, including recovered pending approvals. Implementation details stay out of the approval.
- **`change_working_folder` selects folders, it never creates them** — the tool is now `directory` (required: an existing folder, or `""` to return to the project folder) plus an optional `chatId` defaulting to the calling chat. The default `.mouaif/workspaces/<chatId>` folder, the **Allow automatic workspaces** opt-in and its two settings switches, the `EOFF` result and the boolean/null `directory` values are gone: preparing a workspace — including a Git worktree — is an authorized shell command the user can see and approve. A one-time migration removes the retired `autoWorkspace` key from the app store and from every project, so a store that ran the old switch does not keep a value nothing reads.
- **`change_working_folder` option surface** — previously the `directory` argument advertised `string | boolean | null` while the description named only `false`, and the three destination paths each rejected a bad value with their own wording. It is now a plain required string with one shared refusal message.
- **Working-folder tool takes a `chatId`** — the chat still defaults to server context, so the common call is unchanged; naming another chat is now allowed the same way `get_chat` does, and the approval card names the target.
- **Subagents get their own working-folder state** — a delegated run starts in the parent chat's folder and can switch it without affecting the parent conversation or its same-turn siblings. Siblings still share a checkout until they explicitly select different directories. `directory` resolves against the folder the run started in, so the same argument always names the same folder, and a run never creates one (`created` stays `false`). Run folders are live process state for that run, never chat metadata, and are dropped when the run settles.
- **Subagents get their own working-folder state** — a delegated run starts in the parent chat's folder and can switch it without affecting the parent conversation or its same-turn siblings. Siblings still share a checkout until they explicitly select different directories. `directory` resolves against the folder the run started in, so the same argument always names the same folder, and a run never creates one (`created` stays `false`). Run folders are live process state for that run, never chat metadata, and are dropped when the run settles.

### Removed

- **The Paper Clean theme** — the extra light theme, its paper-tooth texture tile and the script that generated it are gone, leaving Paper as the plain warm-paper light theme. A device still set to Paper Clean falls back to the default, like any theme id that matches nothing. See [Themes](docs/features/themes.md).

### Fixed

- **A mistyped subagent limit no longer breaks a project** — an invalid `subagentLimits` value in a hand-edited `.mouaif.json` (`"maxDepth": "3"`, `0`, `2.5`) made every message in that project fail, including shell review and chat titles. That limit now uses its default and the server log gets one warning. See [Recursive subagent delegation](docs/features/recursive-subagent-delegation.md).
- **A subagent's own subagents keep its model** — a subagent that delegated without naming an agent was refused (`EDENIED`) when the default subagent or the chat or project subagent model differed from the model it was running on. It now runs its subagent on its own model. A named agent that selects another model still needs your choice on the approval card.
- **Claude replies are no longer cut at 1024 tokens** — an Anthropic chat without a max-output setting now asks for the model's room (up to 64000 tokens) instead of 1024, and a thinking budget leaves at least 4096 tokens for the answer. Current Claude models (Opus 4.6 and later, Sonnet 5, Claude 5) use adaptive thinking with an effort level, which they require, and a tool round with thinking on sends its thinking back as the API expects. See [thinking level](docs/features/thinking-level.md).
- **Cut-off, filtered and refused replies are marked** — a reply that stops at the output limit, or is stopped by a content filter or a refusal, gets a note after it in the chat. A tool call cut off mid-way is no longer run. See [max output tokens](docs/features/max-output-tokens.md).
- **A thinking level no longer leaks between runs** — a subagent's or the shell reviewer's thinking level stayed on the chat's model for the rest of the turn.
- **Errors are no longer sent to the model** — a failed turn's error note was replayed to the model on every later turn, and each Retry saved the prompt again. Retry now re-runs the saved prompt.
- **A tool you switched off stays off** — the model calling it no longer switches it back on in the chat's tool list.
- **Clearer status after a failed turn** — a model error keeps its error status instead of showing "reconnected", and a stream that closes early is followed up instead of reported as done.
- **Smaller stream fixes** — gateway keep-alives count as activity for the 3-minute silence limit; parallel tool calls from a gateway that omits their index stay separate; subagent system prompts are sent as plain text; generated pictures appear while the turn is running; the live output-token count no longer over-counts; switching models adjusts the thinking level to one the new model offers; an `@tool` call with JSON arguments must use an object, and over-long `key=value` arguments go to the model instead of being cut.
- **Project hook review covers more of what runs** — trust now follows scripts that appear after the review, scripts named in inline scripts or after a `cd`, the whole of large files and every file of a long list. Project hooks and project extensions may ask for review again once. Project hooks now always run in the project folder; to act on the chat's working folder, use the new `MOUAIF_WORKING_DIR`.
- **Hooks set to block on failure always do** — one that can't start, whose arguments pattern doesn't finish, or that is past the limit of 4 matching hooks now blocks the call instead of being passed over. Those cases also show in **Recent runs**.
- **Tool descriptions match the tools** — `schedule_wake` no longer says a one-off wake loses the chat's context; file, `shell` and `group_cli` paths are described relative to the chat's working folder; `task` no longer promises subtasks; `list_features` describes what it returns; `start_chat`, `delete_chat`, `webpreview`, `create_mcp_app`, `search_files`, `list_files` and the subagent tools were reworded to say plainly what they do, and fields that had no description now have one.
- **MCP App mount lifecycle and isolation** — exact host/generation binding, single-use sandbox tickets, source/tool revocation checks, abandoned-lease cleanup and Close/tab-hide approval removal. Cookie transmission risks are documented; normal-site-isolation Chrome and combined real-host automatic-message/SSE/approval/Stop regressions added. See [MCP Apps](docs/features/mcp-apps.md).
- **Codex models are listed again** — the chat model picker was empty for a
  signed-in ChatGPT plan because the Codex catalog request advertised a pinned
  `client_version` of `0.99.0`, and that endpoint answers with the model set of
  the named CLI release: anything below roughly `0.150` comes back as the
  hidden `codex-auto-review` row alone, which the adapter then filtered out.
  Chatting with a model id already in the project kept working, because chat
  never reads that catalog — which is what made it look like an account or
  sign-in problem. The request now advertises the newer of mouaif's own version
  and a floor it keeps current, and a catalog that is empty after filtering is
  reported as an upstream failure (`Codex returned no available models for
  client_version …`) instead of a silently empty list. The floor matters on its
  own: a merely old-enough version still hides models the account can use. See
  [docs/features/codex.md](docs/features/codex.md).

- **A failed MCP server start now shows the child's own error** — a stdio
  server that died before the MCP handshake reported only
  `EMCP_START: MCP error -32000: Connection closed`, which names no cause. A
  `docker run` against a missing or private image — the documented Docker
  install path in the [MCP store](docs/features/mcp-registry-browser.md) —
  prints `pull access denied` to **stderr** and exits, and that output was
  captured into a buffer nothing ever read: `startServer` untracked the session
  before throwing, so the text was discarded with the process. The stderr tail
  now rides the error response, the Settings row appends its first line to the
  typed error, and the error modal shows the full output under a **Server
  output** heading. Servers that wrote nothing get no such section. The buffer
  is also capped in characters rather than chunks — the old check compared an
  array length against a byte cap — and a clipped capture says
  `truncated: true`. See [docs/features/mcp.md](docs/features/mcp.md).
- **The subagent card is bounded again** — a delegated run's conversation
  panel had no height cap, so a run with many tool rounds drew a card taller
  than the screen: the rest of the chat — and the card's own head — was pushed
  out of reach behind one message. The panel is capped at `60dvh` and is now
  the card's single scroller; the nested prompt's own `50dvh` cap is removed
  inside it, because a second scroll box nested in the first swallowed the
  swipe. The cap had been attempted before and appeared to do nothing: the
  panel's rules sit on the `.tool-card`-qualified selector (0,3,0) while the
  obvious place to write a cap — `.tool-card--subagent .tool-card__body`
  (0,2,0) — loses the cascade to the generic expanded-body rule. A regression
  test now pins the cap to the selector that wins. See
  [docs/features/subagent-transcript.md](docs/features/subagent-transcript.md).
- **Provider model catalogs follow the connection** — Azure, Ollama, Mistral,
  and Gemini read their live model list from the URL you configured. Azure's
  adapter joined Azure's *empty* default base URL, producing the relative
  `/openai/models?api-version=…`, which `fetch()` rejects outright: the live
  catalog could never answer, and no test noticed because the tests stubbed
  `fetch` and never passed a base URL. It now derives the resource origin from
  the deployment URL and fails early with a typed `EBADINPUT` naming the URL to
  fill in when none is set. Ollama hard-coded the loopback default while
  `buildOllamaRequest` honored `model.baseUrl`, so a remote Ollama connection
  was offered localhost's models. Mistral's catalog hard-coded
  `api.mistral.ai`, so a connection pointed at a gateway, proxy, or regional
  host listed the public vendor catalog while chat went elsewhere. Gemini's
  chat and image builders, and both of its catalogue slices, now read the
  connection's base URL — the builder had hard-coded the public API root even
  though the Anthropic, Ollama, and dictation paths honored `model.baseUrl`,
  so a configured Gemini proxy listed one host's models and chatted against
  another's. See
  [docs/features/providers.md](docs/features/providers.md).
- **OAuth namespaces the keyring cannot see** — `AI_TO_AUTH_PROVIDER` mapped
  `ollama`, `azure`, `mistral`, `groq`, and `deepseek` to keyring namespaces
  that `SUPPORTED_PROVIDERS` did not list. `serviceName()` rejected them with
  `EPROVIDER` and `readIndex()` dropped them from the account index, so an
  `oauth`-flagged connection on one of the API-key-only providers failed with
  "unknown provider" instead of a clean `ENOAUTH`, and `indexAdd()` could not
  write. The namespaces are now listed. The web bundle's `authNsForProvider()`
  also mapped `openai-compatible` but not `gemini`, so the provider form read
  `accounts.gemini` while the server indexed that account under `google` and a
  signed-in Gemini account stayed invisible. Both relationships are pinned by
  a new parity test,
  [scripts/test-provider-namespaces.js](scripts/test-provider-namespaces.js).
- **The Context pill lost its window on OpenRouter and Mistral** — the model
  parser read only `context_window`, but OpenRouter reports `context_length`
  (on all 465 of its chat models, with `context_window` on none) and Mistral
  reports `max_context_length`. Those connections therefore showed a bare
  `context 14.8K` with no `/200K (7%)` fraction, in both the per-turn line and
  the chat header. The window is now read under any of the names providers use,
  and a provider that reports none still yields no window rather than a guess.
  See [docs/features/usage-metrics.md](docs/features/usage-metrics.md).
- **The Balance pill could never appear for Mistral or Groq** — balance was
  looked up through the OpenAI *dashboard* routes
  (`/dashboard/billing/credit_grants`, `/subscription`, `/usage`), which live on
  api.openai.com. Mistral and Groq answer 404 for those paths — and for a bogus
  path too, i.e. a catch-all, so the route does not exist — which meant every
  chat-open fired requests that could only fail, and the docs described a chip
  that never rendered. Groq now reports "unsupported" without a request;
  DeepSeek reads its own documented `GET /user/balance`; and Mistral reads the
  Admin API's `GET /v1/admin/spend-limit` (monthly limit minus usage).
  Mistral's own docs disagree on that route's auth — the prose guide specifies
  `x-api-key`, the OpenAPI scheme declares a bearer token — so the key is sent
  under both names rather than betting on one. It needs an Admin-scoped key, so
  a standard workspace key still shows no chip — correctly, since the figure is
  not readable with it.
- **Canonical folder approvals and run validation** — working-folder cards and allowlists use the real destination behind symbolic links. A destination changed during approval fails with `ESTALE_PATH` instead of switching elsewhere. Selected subagent folders and resets enforce the chat's home guard while inherited temporary projects keep their existing local sandbox.
- **Delegated folder identity** — subagents retain the real parent chat for permissions, approval decisions, pending recovery, cancellation, tasks and chat tools. Only local folder operations use the separate run id; attachment reads follow the run's folder. Missing selected folders fail instead of silently launching a delegate in the original project.
- **Native tools now work on Azure, Mistral, Groq, and DeepSeek** — the
  streaming loop's advertisement gate named only `openai-compatible`,
  `openrouter`, and `github-copilot`, so a chat on any of the four cloud
  providers attached no `tools` field at all: the model never saw `shell`,
  `read_file`, `ask_user`, the chat/app tools, or an MCP tool, and nothing in
  the UI said why. The four are OpenAI's `/chat/completions` verbatim and
  always shared its builder and parser. The membership now lives in one place,
  `src/providerShapes.js` → `supportsOpenAIToolLoop()`, read by both the gate
  and the history-reconstruction mirror so the two cannot drift again. Ollama
  stays deliberately excluded: its native `/api/chat` returns function results
  as `{ role: 'tool', tool_name, content }`, not the loop's
  `tool_call_id` shape. See
  [docs/features/cloud-providers.md](docs/features/cloud-providers.md).

### Performance

- **Chat search answers instantly on large projects** — the search query was
  folding every matching message before ranking, so a common term read a
  project's whole transcript: on a project with 286 000 stored messages and
  about 850 MB of text, `the` took about three seconds. The recency index now
  drives the query and the page limit stops the walk, and a chat whose title or
  draft matched is no longer scanned at all: the same search answers in 4–15 ms.
  A term that is genuinely rare still reads the transcript, which is the price
  of substring matching without an index. See
  [docs/features/project-card-search.md](docs/features/project-card-search.md).

## [0.8.7] — 2026-10-04

### Added

- **Per-chat working folders** — `change_working_folder` switches a chat's
  shell and file directory, or creates `.mouaif/workspaces/<chatId>` as a Git
  worktree on a new branch. Automatic workspace creation is opt-in: it is a
  switch in Settings → Project → General with an app-level default in Settings
  → App defaults, both off by default, and the folder is created lazily so a
  failed change leaves nothing behind.
- **OpenAI Codex provider** — ChatGPT-plan device sign-in, keychain-backed
  refresh, live Codex models, and Responses streaming with native tool calls.
- **Reviewed subagent images** — generated artwork can be edited in a follow-up
  run, its pixels are stored once, and `subagent.images` selects current-chat
  `imageRef` values explicitly; nothing transfers automatically.
- **Chat-navigation tools** — `search_models` and `start_chat` join the Chats
  family, and the `mouaif` family gains a restart and a feature-report tool.

### Changed

- **Per-family tool gates** — `Chats` and `mouaif` each get a single Off / Ask /
  Allow gate with optional per-function overrides, the same shape File tools
  already had. Progress updates, Ask user, Task, app restart, Web preview, and
  the remaining app functions moved under those two families, so the tool tree
  stopped growing one top-level row per function.
- **Landing page** — leads with what the app does that others do not, gives
  every app page its own section, shows the code editor, and no longer repeats
  its own capability sections.

### Fixed

- **Chat scroll navigation is an overlay again, and no longer eats Space** —
  the arrow controls float over the transcript's corner instead of occupying a
  reserved row between the messages and the composer, so the transcript keeps
  the full height above the composer. They are also held out of the tab order:
  a focused arrow button swallowed <kbd>Space</kbd>, so scrolling the
  transcript with the most natural key jumped to the previous message instead.
  Every control keeps a 44 px hit area around its 26 px painted glyph.
- **Subagent image payloads** — nested image data is omitted from tool
  feedback, concurrent chat attachments are preserved, and chat drafts refresh
  after delegated attachment tools.
- **App tools** — `update_settings` and `delete_chat` are hardened against bad
  input, and the `@`-picker restart form runs directly instead of spending a
  model turn.
- **CLI terminal** — the key row is smaller and gains Ctrl / Fn modifier keys.
- **Authorization** — permission changes confirm only successful saves and
  report MCP save failures.

## [0.8.5] — 2026-10-01

### Added

- **Reviewed chat screen capture** — capture the full screen or changed areas,
  ignore or mask zones, import video frames, and attach only selected PNGs from
  the always-enabled Screen capture item in the chat File tools menu.
- **Grouped file tools** — read or edit up to 50 files in one call, with an
  individual result for each entry.

### Changed

- **Ordinary native app tools** — chat and app actions are separate functions
  with individual selection and Off / Ask / Allow permissions. Legacy `mouaif`
  selections and permissions migrate automatically.
- **Rewritten built-in prompts** — the `very-small`, `average`, and `extensive`
  system prompts now lead with a short role statement and group their rules
  under four headings (`Answering`, `Acting`, `Editing`, `Reporting`). Every
  rule is affirmative, states the condition that triggers it, and names the
  tool argument or command form it depends on, so the model can act without
  guessing. The three profiles still compose by appending, so the shared core
  stays byte-identical and the profiles cannot drift into contradicting each
  other. Prompt ids, the `average` default, the resolution order, and tool
  reduction are unchanged.

### Fixed

- **Subagent transcript parity** — nested runs retain their prompt, chat
  details, progress, and cost, with mobile-friendly expanded cards.
- **Project tool settings** — permission changes confirm only successful saves,
  report MCP save failures, preserve timeout bounds, and restore the tool output
  size control. Removing keys in the raw project editor persists correctly.
- **Authorization notifications** — permission requests remain visible and
  direct tool calls send authorization pushes.
- **Test-store isolation** — test children and symlink aliases cannot
  accidentally open the real app store; dictation HTTP coverage now separates
  project-only catalogs from live model discovery. Composer browser coverage
  launches its own isolated Chrome, and CLI key guards match the shared hardware
  and on-screen key handler.
- **Release assets** — package and lockfile versions agree, and generated
  documentation pages match their Markdown sources.
- **A `mouaif` action row now toggles the tool** — the tool's two categories
  (`Chats`, `mouaif`) list their actions as child rows, but a child row is keyed
  by its action (`mouaif:list`) while the per-chat tool filter stores tool
  **names**. A tap on an action row therefore named a tool that does not exist,
  the unknown name was dropped, and nothing was written: the checkbox snapped
  back on the next rebuild and the chat was never saved — only the category
  checkbox worked. Every row now resolves to the tool it belongs to, so checking
  or unchecking any action writes `mouaif`. The resolution lives in one shared
  pair (`groupToolNames` / `childToolName` in `ToolTree.jsx`) that the chat Tools
  card and the composer tools popup both call; they previously each carried their
  own copy, and only the popup got it.
- **Tab walks the matches in the prompt, not the terminal** — a Tab puts its
  result where you are typing: the first tap completes, each further tap on the
  same line swaps in the next match and wraps (`frontend/` → `frontend/build/` →
  `frontend/dist/` → …). The candidate list is frozen for the run, so it can
  never append to itself, and typing, a chip or ↑/↓ ends the run.
- **A named folder now shows what is inside it** — at `frontend/` (or with a
  partial segment inside it, `frontend/s`) Tab had nothing left to append, so
  the sheet could only report "no further completion": true, and useless on a
  phone with no way to run `ls`. The suggestion row now lists the folder's
  contents, and a chip rewrites the whole line so the command survives the tap
  (`ls frontend/` → `ls frontend/index.html`). The notice points at the row
  instead of reading like a dead end.
- **CLI Tab completes a folder you name** — typing `frontend/` (or `frontend`)
  and pressing Tab was a dead end: a directory was only ever listed when a
  completion *landed* on it, and a word already ending in `/` was refused
  outright. Tab now lists the folder the line names on every tap (`frontend` →
  `frontend/`, then `frontend/vite.c` → `frontend/vite.config.js`), from a
  per-sheet cache of listings so returning to a folder is instant. Two related
  fixes came out of the same change: a name-phase completion no longer drops the
  command (`ls src/` used to become `src/`), and a directory fetched earlier can
  be the source again instead of being skipped by a dedupe set.
- **CLI Tab explains itself instead of doing nothing** — a Tab that cannot
  advance the line now says why for a moment under the key rows (`No match here
  — only this folder and the ones already opened are searched.`, `No further
  completion — 3 matches.`, `Nothing to complete — type part of a command or a
  path.`). Typing clears it. A silent no-op is indistinguishable from a broken
  key on a phone, which is exactly why the symptom was so hard to pin down.
- **CLI Tab completes inside a folder** — Tab's only name source was a one-shot
  listing of the project's top level, so a path into a folder (`ls src/comp`,
  `git add src/…`) had no candidates at all and Tab changed nothing. The tap
  that lands on a directory now lists it, so the next Tab completes its
  children (`src/comp` → `src/components/`, then
  `src/components/Ch` → `src/components/Chat.jsx`), one level per tap, each
  directory listed at most once per sheet.
- **CLI key row works inside programs** — Tab and the arrows used to do
  nothing while `less`, `top`, `vim` or an interactive picker ran; every key
  now sends its sequence to a running program (application-mode arrows
  included) and edits the prompt only at the shell. Esc at the prompt clears
  the line instead of swallowing the next letter. A second row adds ←, →,
  PgUp, PgDn, and ^Z / ^L join the first; the close button is 44 px.
- **CLI Tab completes again after a killed full-screen program** — `less`,
  `top` or `htop` killed with `^C` never writes the sequence that leaves the
  alternate screen, so the modal stayed in program mode for the rest of the
  session and every key kept writing raw bytes at a shell that was back at its
  prompt: Tab stopped completing anything. The shell's own prompt marker now
  leaves the alternate screen, so Tab, ↑/↓ and the prompt keys work again
  without reopening the sheet.
- **Denied-operation prompt guidance** — all three non-empty built-in profiles
  now instruct the assistant to stop a denied operation, including attempts
  through another tool, and ask for clarification or continue only with
  permitted work.

## [0.8.0] — 2026-09-27

### Added

- **Built-in prompts in the prompt editor** — Very small, Average, Extensive,
  and Chat open in the same editor as a custom prompt; the title and text are
  read-only, while each profile can be given an icon and pinned to a project
  card to start a chat with that prompt size.
- **Project card search** — a magnifier on a project card searches that
  project's chats, drafts, and messages.

### Fixed

- **Settings Back arrow** — the app-scoped sub-pages (MCP servers, custom
  prompts, custom actions) and the chat-scoped project settings now build their
  Back links through one URL-safe helper, so Back returns where you came from
  instead of falling back to the Chats tab.
- **@-mention category filter** — tapping a category chip and then typing keeps
  the filter applied instead of expanding back to every category.
- **Subagent progress** — a `report_progress` / `task` call made by a subagent
  shows its title and percentage inside the nested row, tagged with its parent
  call, instead of drawing a separate card at the bottom of the transcript.
- **Status notification usage** — each round is counted once in the token and
  cost row, so a 262-token turn no longer reports 671 tok.
- **Custom-prompt editor on mobile** — no empty Chat profile in the picker,
  `<title> (new)` for an unsaved prefilled prompt, Create/Save disabled until
  the prompt has content, a full-width scope segment, and the Save / Create /
  Delete bar pinned to the bottom of the screen.
- **Chat preset tree** — always shown, with the Agent files and Skills rows
  named instead of rendering as a bare `off`.

## [0.5.7] — 2026-09-26

### Added

- **Chat scroll navigation** — 26 px previous / next / bottom arrows anchored to
  the transcript, each with a 44 px tap area.
- **Web preview Live mode** — an unrestricted `Live` iframe the viewer can show,
  and that the agent can open by calling the preview tool with `mode: live`.
- **Per-chat prompt snapshot** — pin a chat's custom prompt so the chat keeps
  using that text even if the prompt is later edited.
- **Attach any text file** — an `@`-mention attaches every text file, not only
  allowlisted code files.

### Changed

- **Prompt profiles** — `chat` is a plain prompt-style value that no longer
  unchecks every tool, and a chat preset starts from the all-on tool baseline.
- **Tools popup** — the auto-retry switch and its label sit side by side, and
  the redundant auto-retry row is gone from the footer.
- **Chat UI** — the `ask_user` question card is compacted for phones, the file
  orb is a clear glass bubble with translucent, textured counts, and the
  transcript fills the screen above 600 px so the composer stays at the bottom.
- **Inspector** — the Styles panel's element identity chip is smaller.

### Fixed

- **MCP robustness** — tool calls are cancelled on Stop and honour server
  timeouts, in-flight calls fail fast when a server crashes, and composed tool
  names are sanitized to provider limits.
- **Chat ordering** — message rows keep their `seq` order around client-only
  rows and tool turns.
- **Retired prompt** — the auto-seeded Chat prompt is dropped from app settings.
- **Tool list** — `/api/tools/list` answers without a `projectDir`.

## [0.5.0] — 2026-09-26

### Added

- **MCP OAuth** — the client-credentials grant, confidential clients with a
  keychain-stored secret, RFC 7009 revocation, and the legacy SSE transport.
- **GitHub Copilot provider** — GitHub device-code sign-in, a per-chat Copilot
  token exchange, and a live model list.
- **Background terminal** — a CLI shell session that survives closing the sheet.
- **MCP store** — the registry browser is a user-friendly store.
- **`chat` prompt profile** — an empty system prompt with no tools checked.
- **Hide the status line** — an option to drop the status line under the chat
  composer.
- **Web preview flexibility** — any URL scheme and any viewport size.

### Changed

- **Performance** — the web-preview viewer and image annotator load lazily,
  static assets are served brotli/gzip-compressed, and the server lazily loads
  `ws`, `web-push`, and `keyring` with bounded in-memory tables.
- **Chat** — tok/s is measured per round and stored on each assistant row,
  in-flight subagent cost stays in the live total, the transcript stays pinned
  while a reply streams, and every message has a Copy action.
- **CLI modal** — runs on a pseudo-terminal (ConPTY on Windows), with Tab
  completion, suggestion rows, and key rows.
- **Git modal** — one reducer, 44 px controls, real stash refs, and a guard
  against option injection in `/api/git`.
- **Settings** — the hide-file-content editor is redesigned for touch, and the
  Settings sub-pages scroll to the bottom on flush routes.

### Fixed

- Streaming replies and early shell output reach chat followers, the persisted
  segment's real `seq` is broadcast, and the tail append no longer draws a live
  reply twice.
- MCP start failures explain themselves and the start control is recognizable.
- The Inspector opens a new window when Chrome has no browser window left, and
  the Styles tab is easier to read.
- Several chat card fixes: tool rows folded inside a subagent card, one scroller
  per tool card, the Thinking block stays open when the reply finalizes, and
  the expanded system prompt wraps inside its card.

## [0.3.5] — 2026-09-24

### Added

- **Local OpenAI-compatible servers** — connect llama.cpp's `llama-server` or
  LM Studio with no API key.
- **`@`-mention ranking** — suggestions are ranked, highlighted, and
  fuzzy-matched.
- **CLI terminal modal** — suggestion rows, key rows, and Tab behavior on
  phones and with a hardware keyboard.
- **Chat streaming performance** — incremental live previews, coalesced progress
  updates, and no layout or paint for off-screen transcript rows.

### Fixed

- Refreshed OAuth tokens are persisted under the resolved account.
- The `url.parse` deprecation warning no longer fires on every request.
- CLI sessions hold escape sequences and UTF-8 characters split across output
  chunks, resolve symlinked project paths, stop backgrounded jobs on close, and
  always run on a pty.
- The tail append no longer draws a live reply twice.

## [0.3.2] — 2026-09-22

### Added

- **`search_files` on ripgrep** — with a bounded JavaScript walk as fallback.

### Changed

- npm publishing metadata: license, author, and the public registry.
- `better-sqlite3` upgraded to `^12.11.1` for Windows prebuilts.
- The Inspector panel switcher scrolls with the inspect view.

### Fixed

- Both search backends agree, and a redaction leak in search results is closed.
- The Inspector preview and Styles strip no longer blink.
- No light flash before the bundle stylesheet loads.
- A stale PWA update intent no longer reloads the page later, and an
  unrequested controller change no longer reloads open tabs.
- The Docker image builds (`prepare-web.js` is copied before `npm ci`).
- The status percentage stays on the push bar's line.
- Composer send is guarded during live follow and syncs immediately at run end.

## [0.3.0] — 2026-09-16

### Added

- **Initial public release on npm** — `mouaif` published with a pre-built web UI,
  so `npx mouaif serve --auth` needs no build step.
- Mobile-first tabbed UI (Chats, Dictate, Inspector, Settings) served by
  `mouaif serve` on port `5732`.
- Projects, chats, providers, MCP servers, and the coding tools (shell, files,
  subagents) with per-project **Off / Ask / Allow** gating.
- Access authentication with a setup link and QR code.

[0.18.0]: https://www.npmjs.com/package/mouaif/v/0.18.0
[0.17.0]: https://www.npmjs.com/package/mouaif/v/0.17.0
[0.16.0]: https://www.npmjs.com/package/mouaif/v/0.16.0
[0.9.0]: https://www.npmjs.com/package/mouaif/v/0.9.0
[0.8.5]: https://www.npmjs.com/package/mouaif/v/0.8.5
[0.8.0]: https://www.npmjs.com/package/mouaif
[0.5.7]: https://www.npmjs.com/package/mouaif/v/0.5.7
[0.5.0]: https://www.npmjs.com/package/mouaif/v/0.5.0
[0.3.5]: https://www.npmjs.com/package/mouaif/v/0.3.5
[0.3.2]: https://www.npmjs.com/package/mouaif/v/0.3.2
[0.3.0]: https://www.npmjs.com/package/mouaif/v/0.3.0
