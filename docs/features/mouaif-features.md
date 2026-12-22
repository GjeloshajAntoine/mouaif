# mouaif feature reference

## Overview

Every feature mouaif ships, in one page, with a link to the full page for each one. It is written to be pasted into an AI assistant: give your agent this URL and it can look up what the app can do instead of guessing.

## How to use this page

- Point an agent at the published URL — `https://gjeloshajantoine.github.io/mouaif/features/mouaif-features.html` — and ask it about a feature by name.
- Working from a checkout? Hand the agent the file itself: `docs/features/mouaif-features.md`.
- Each entry is one line: a link to its page, then what it does. Follow the link when the summary is not enough.
- The overview pages below are the fastest start: they cover setup, the CLI, access control, and the app as a whole.

## User guide

- [Getting started](getting-started.md) — install, first login, provider, project, and chat; phone access, update, uninstall, and troubleshooting.
- [CLI commands](cli-commands.md) — every `mouaif` command, `serve` option, and environment variable, with recipes.
- [Authentication](authentication.md) — require a login before the app opens.
- [App abilities](app-abilities.md) — projects, chats, coding tools, agents, MCP, and Inspector in one tour.
- [Draft Craft](draft-craft.md) — add selected code, annotated images, or Inspector entries to any chat draft.

## Install and access

- [npm package](npm-package.md) — the published package, what an install contains, and the release flow.
- [Measuring frontend JavaScript size](frontend-js-size.md) — compare raw entry, startup, and total bundle bytes.
- [Login notification](login-notification.md) — a browser alert on a new sign-in, sent to every subscribed device.
- [Push notifications](push-notifications.md) — follow a running chat and answer approvals from a notification.
- [Install as an app](pwa.md) — install the web app, the offline shell, and the update prompt.
- [Restart from chat](chat-app-restart.md) — ask the assistant to relaunch the app worker.
- [Restart API](restart-api.md) — restart the worker from a script with `POST /api/restart`.
- [Background job handles](background-job-handles.md) — historical implementation reference; current background commands use shell PIDs and logs.
- [Bounded wait foundation](bounded-wait-foundation.md) — internal finite waits; no public wait tool is enabled.
- [Long-running runs](long-running-runs.md) — the budget, pause/stop bar and watchdog behind recurring tasks and long jobs.
- [Scheduled wake-ups and recurring tasks](scheduled-wakes.md) — `schedule_wake`, `schedule_list` and `schedule_cancel` run a saved prompt in a chat later or at a regular time.
- [Webhook turns](webhook-turns.md) — `webhook_create` gives a chat a secret `/hook/<uuid>` link (GET or POST) that starts a turn with the received data.

## Providers and models

- [AI providers](providers.md) — connect the providers mouaif calls, and where their credentials are kept.
- [Credential storage](credential-storage.md) — where API keys, sign-in tokens, and MCP secrets are kept, and how the database is protected.
- [Cloud model providers](cloud-providers.md) — Azure OpenAI, Mistral, Groq, and DeepSeek.
- [Local OpenAI-compatible servers](local-openai-servers.md) — connect llama.cpp's `llama-server` or LM Studio with no API key.
- [OpenRouter](openrouter.md) — one key for many upstream models, with browser sign-in.
- [Anthropic sign-in](oauth-anthropic.md) — disabled; replace an old Claude sign-in with an API key or the Claude Code CLI.
- [Native CLI providers](cli-providers.md) — chat and tools using Claude Code, Codex CLI, Gemini CLI or GitHub Copilot CLI.
- [GitHub Copilot](github-copilot.md) — direct sign-in is disabled; use the Copilot CLI instead.
- [OpenAI Codex](codex.md) — use your ChatGPT plan with official Sign in with ChatGPT, Responses streaming, and tool calls.
- [Model picker](model-picker.md) — search, filter by provider, and switch the chat's model.
- [Model bookmarks](model-bookmarks.md) — pinned and recently used models at the top of the picker.
- [Model preferences](model-preferences.md) — save model options per connection, project and chat.
- [Thinking level](thinking-level.md) — choose how much the model reasons, when the provider supports it.
- [Max output tokens](max-output-tokens.md) — cap how many tokens a model may write per turn.
- [Prompt caching](prompt-caching.md) — how cached prompt prefixes lower Anthropic costs.
- [Usage metrics](usage-metrics.md) — per-turn cost, live token speed, and the account **Balance** chip.

### Subagents

- [Subagent image generation](subagent-image-generation.md) — let an agent on an image model produce artwork the parent chat can see.
- [Recursive subagent delegation](recursive-subagent-delegation.md) — a subagent can delegate further, under a finite root depth budget.
- [Cooperative subagent groups](cooperative-subagent-groups.md) — a shared objective, member dependencies, contracts, and conflict arbitration.

## Projects and settings

- [Chat working folders](chat-working-folder.md) — give one chat its own existing directory, or send it back to the project folder.
- [Project card](project-card.md) — each project's chats, New chat, and options menu on the Chats tab.
- [Returning from a chat to the list](chat-list-return.md) — the Chats tab keeps its scroll and state, and the chat slides in over it.
- [Project card search](project-card-search.md) — the magnifier on a project card: search that project's chats, drafts, and messages.
- [New-project folder picker](folder-picker.md) — browse to a folder or create one to add a project, and choose where its settings live.
- [Projects in Settings](projects-in-settings.md) — the registered projects listed under Settings.
- [App and project settings](app-and-project-settings.md) — defaults, app settings, and project overrides.
- [Content registry](content-registry.md) — every setting and list declared once; defaults and allowlists generated from it.
- [Project settings storage](project-settings-storage.md) — keep settings in `.mouaif.json` or in the app store.
- [Settings](settings-ui.md) — the Settings tab and what each section controls.
- [Themes](themes.md) — built-in and custom themes: colours, CSS, and JavaScript effects, with safe mode and theme files.
- [Extensions](extensions.md) — one file that adds hooks, a sandboxed UI and an MCP server, behind a permission screen.
- [Hooks](hooks.md) — commands that run on each prompt and around each tool call: block, ask, rewrite arguments or add context for the model.
- [Share a project](share-project.md) — share a project with another mouaif and use it from there with that mouaif's providers; files only or files and shell.
- [Settings back navigation](settings-back-navigation.md) — where the Back arrow of every settings page goes, and why.
- [Custom prompts](custom-prompts.md) — reusable system prompts at app and project scope.
- [Prompt-size profiles](prompt-profiles.md) — `very-small`, `average`, `extensive`, and `chat` system prompts.
- [Agents](agents.md) — named personas the model can delegate work to.
- [Agent file picker](agent-file-picker.md) — choose which instruction files (`AGENTS.md`, …) a project reads.
- [Skills](skills.md) — reusable instruction sets discovered from `.agents/skills/`.
- [Built-in skill: mouaif config](mouaif-config-skill.md) — the config skill that ships with the app, and how to override it.
- [Custom actions](custom-actions.md) — run project CLI commands or MCP tools from `@` mentions and the Tools popup.
- [File tagging](file-tagging.md) — tag project files so they are included in a chat.
- [Hide file content](hide-file-content.md) — mark lines or text the agent file tools must not reveal.

## Chat

- [Chat](chat-ui.md) — the conversation view, composer, and per-chat controls.
- [Chat scroll navigation](chat-scroll-nav.md) — arrows to step to the previous / next message or jump to the bottom.
- [Chat switcher](chat-switcher.md) — jump between a project's chats from the chat header.
- [Editable chat view header bar](editable-chat-header.md) — long-press the header to drag its elements between rows or into a tray, add a tray element with ＋, and switch its variants.
- [@-mentions](at-mention.md) — insert files, agents, actions, and tools from the composer.
- [Message copy](message-copy.md) — copy any message with one tap.
- [Full-screen images in the chat](chat-image-zoom.md) — tap any picture to open it full screen.
- [Touch taps](touch-taps.md) — every control answers a single tap on a phone; hover styling is scoped to mouse devices.
- [Compact controls and dialogs](compact-controls.md) — action placement, touch areas, keyboard focus and confirmations.
- [Retry and auto-retry](retry-and-auto-retry.md) — retry a failed turn, or let the app retry once automatically.
- [Chat error surfacing](chat-error-surfacing.md) — how a failed request shows up in the chat.
- [Screen capture](screen-capture.md) — capture a screen, take timed snapshots, review the PNGs, and attach the ones you pick.
- [Chat view mockup](chat-view-mockup.md) — a reproducible page that renders every tool card for review.
- [Chat UI themes](chat-ui-themes.md) — the Apple shell, Material actions, Editorial answers, Neo tool actions, and feedback states.
- [Interactive chat UI review mockup](chat-review-mockup.md) — a safe conversation with four design directions, for review in Docker.
- [Theme mockup](theme-mockup.md) — an interactive chat prototype with Aurora, Paper, and Mono visual directions.
- [Long-running agent mockup](long-running-agent-mockup.md) — an interactive proposal for a running agent's card, its live controls, and the run designer.
- [Trace to file](trace.md) — save a chat's events to a file in the project.
- [Dictation](dictation.md) — speech-to-text from a Settings page and from the composer microphone.
- [Live voice](live-voice.md) — a spoken conversation with a Gemini Live model, transcribed both ways.
- [Composer tool buttons](composer-tool-buttons.md) — show or hide the microphone, image button and composer status line.
- [File button: glass orb](file-button-orb.md) — an optional animated look for the composer's file button.
- [File toolbar](file-toolbar.md) — the composer menu for Files, Git, and the CLI.
- [Files modal](files-modal-text-and-images.md) — edit any text file and preview images.
- [CLI modal](cli-modal.md) — a terminal inside the chat that can answer interactive prompts.
- [Lazy sheet loading failures](lazy-sheet-loading.md) — a sheet whose code cannot be downloaded now says so, with the one action that recovers it.
- [Background terminal](background-terminal.md) — the CLI shell keeps running after you close the sheet; reopen to replay its output.

## Tools and approvals

- [Tool authorization](tool-authorization.md) — Off, Ask, and Allow for every tool, and the approval card.
- [Tool popup](tool-popup.md) — change tool visibility and approval mode from the chat header.
- [Tool tree](tool-tree.md) — the list of tools with their checkboxes and approval modes.
- [Tool card expanded view](tool-card-expanded-view.md) — what an expanded tool card shows, for every tool type.
- [Readable tool approvals and results](tool-card-usability.md) — clear targets, grant scope, retry feedback, and bounded results.
- [Live tool preview](live-tool-preview.md) — live tool output when you return to a running chat.
- [Live events](live-events.md) — one event stream per tab tells the page when a chat, run or approval changed, instead of polling.
- [Shell tool](shell-tool.md) — the model runs commands in the project and reads the output.
- [CLI auto-approve](shell-review.md) — a second model reads a command before you approve it, and can auto-approve the safe ones.
- [Tool wording](tool-overrides.md) — named wording sets for tool descriptions and field names; copy Built-in, edit, compare, import, and pick the set a project's chats use.
- [File tools](file-tools.md) — the model lists, searches, reads, and edits project files.
- [Grouped file tools](grouped-file-tools.md) — read several files or apply several block replacements in one call.
- [Grouped CLI tool](grouped-cli-tool.md) — historical reference; use `shell` command chains and `async: true` today.
- [Opening images with `read_file`](read-file-images.md) — the model looks at a picture and the card shows it.
- [Project search](search-engine.md) — how `search_files` searches the project.
- [Ask the user tool](ask-user-tool.md) — the model pauses to ask a question with options.
- [Task tool](task-tool.md) — the model tracks work as tasks with progress.
- [Progress tool](progress-tool.md) — a live progress bar for long operations.
- [Legacy progress tool](legacy-progress-tool.md) — compatibility for older `report_progress` calls.
- [Web preview tool](webpreview.md) — a phone-sized screenshot of a page above the composer.
- [Preview design loop](preview-design-loop.md) — prompt from the preview viewer, auto-refresh after each reply, before/after compare.
- [Web preview page](webpreview-project-page.md) — capture and view a URL from project settings.
- [Local preview proxy](local-preview-proxy.md) — frame a dev server on the machine running mouaif, from any device.
- [Subagent orchestration](subagent-tools.md) — background handles, parent steering/cancellation and turn-scoped sibling handoffs.
- [Agent tool permissions](agent-tool-permissions.md) — choose which tools a saved or default agent may use and which calls require approval.
- [Subagent transcript storage](subagent-transcript-storage.md) — how delegated turns are stored and loaded when you open a card.
- [Subagent transcript](subagent-transcript.md) — the delegated conversation inside a subagent card, and what that run cost.
- [Agent network](agent-network.md) — one live graph of the chat's delegations, with each message animated along the edge it travels.
- [Model choice on subagent approval](auth-model-picker.md) — pick the model when approving a subagent run.
- [Tool output profile](tool-output.md) — how much of each tool result is sent back to the model.
- [Tool feedback compaction](tool-feedback-compaction.md) — large results stay complete in the chat but are trimmed for the model.
- [Agent feature prompt](agent-feature-prompt.md) — how the model learns which features are enabled.
- [Tool groups](tool-groups.md) — which tool belongs to which group, defined once for every tool list.
- [Simplified tool view](simplified-tool-view.md) — your own tool categories for the chat's Tools list, set per project.
- [Native chat and app tools](mouaif-tool.md) — the Chats and mouaif families: chats, models, images, settings, and projects.
- [Chat model tools](chat-model-tools.md) — search models, pick one for a chat, and start a background response.

## MCP

- [MCP servers](mcp.md) — connect Model Context Protocol servers as extra tools.
- [MCP OAuth sign-in](mcp-oauth.md) — browser sign-in or client credentials for remote MCP servers, with remote revocation.
- [MCP store](mcp-registry-browser.md) — search, filter, and install servers from the public MCP Registry in a few taps.
- [MCP server error modal](mcp-error-modal.md) — read a server's full startup error in Settings.
- [Chrome Debug MCP](chrome-debug-mcp.md) — let the model drive the debug browser.
- [MCP Apps](mcp-apps.md) — interactive tool views in a chat, in an isolated sandbox with server-scoped approval.
- [Chat artifacts](chat-artifacts.md) — files kept with a chat: manage them in a sheet, tag them with `@`, let the agent create and use them, and link them from an MCP App as its data.
- [On-the-fly MCP Apps](on-the-fly-mcp-apps.md) — render a single HTML/browser-JS app in the current chat, with no server project.

## Inspector

- [Inspector](inspector.md) — preview Chrome tabs, test CSS, run JavaScript and inspect requests.
- [Inspector Chrome profiles](inspector-profiles.md) — choose which Chrome profile the Inspector attaches to.
- [Inspector target bar](inspector-target-origin.md) — which element, which rule, and where an edit lands.
- [Inspector full screen](inspector-fullscreen.md) — expand one panel over the whole screen.
- [Inspector JavaScript console](inspector-js-console.md) — run JavaScript in the inspected page.
- [Add Inspector entries to a chat](inspector-add-to-chat.md) — send a log, exception, or request to a chat draft.
- [Inspector Styles](inspector-styles.md) — tap an element and edit its CSS.
- [Inspector touch controls](inspector-touch-controls.md) — chips, sliders, a box model, and swatches for CSS.
- [Inspector touch value editing](inspector-touch-values.md) — suggested values, choose/convert units, and numeric parts for compound CSS.
- [Inspector value types](inspector-value-types.md) — switch a value between length, number, percentage, and keyword.
- [Inspector value suggestions](inspector-value-suggestions.md) — values and design tokens the page already uses.
- [Inspector value rail](inspector-value-rail.md) — one numeric control for every kind of value.
- [Inspector intent](inspector-intent.md) — describe a change in words and review the proposed edits.
- [Inspector non-destructive editing](inspector-non-destructive-editing.md) — what an edit changes and how to undo it.

## How it works

- [Assistant server and CLI](rest-and-sse-server.md) — the local server, its REST and SSE surface.
- [AI client](ai-client.md) — the server-side proxy that talks to providers and streams replies.
- [Chat storage](chat-storage.md) — chats and messages in the app SQLite store.
- [Chat load performance](chat-load-performance.md) — how long chats open quickly.
- [Performance and memory profile](performance-memory-profile.md) — record the app's timings and heap, including long chats.
- [Chat backward pagination](chat-backward-pagination.md) — newest page first, older history in the background.
- [Chat streaming performance](chat-streaming-performance.md) — incremental rendering while a reply streams.
- [Memory footprint and payload size](memory-footprint.md) — lazy server dependencies, bounded caches, compressed assets.
- [Chat transcript rendering](chat-transcript-rendering.md) — unchanged rows are reused instead of rebuilt.
- [Chat row identity](chat-client-row-ids.md) — messages shown before they are saved carry an id, so the saved copy replaces them exactly.
- [Run settle latch](run-settle-latch.md) — no status flicker when returning to a finished run.
- [iOS touch scroll](ios-touch-scroll.md) — the transcript scrolls with a finger on iOS Safari.
- [Flush-route scrolling](flush-route-scroll.md) — every settings sub-page scrolls to the bottom on a phone.
- [Virtual list](virtual-list.md) — the windowed list behind long lists.
- [Markdown renderer](markdown-renderer.md) — the safe renderer for chat messages.
- [Lazy-loaded settings](frontend-lazy-settings.md) — settings pages load on demand for a faster first paint.
- [Responsive layout](responsive-layout.md) — how the phone layout grows on tablet and desktop.
- [Foldable phones](foldable-layout.md) — cover screen, inner screen, and the chat split around the hinge when half-folded.
- [Routing](routing.md) — every hash the app answers and its parameters.
- [Modal sheets](modal-sheets.md) — shared Escape, Tab, and focus behavior for full-screen sheets.
- [Back closes the open sheet](sheet-back-gesture.md) — the phone's Back gesture closes a sheet or picker instead of leaving the page.
- [Design tokens and shared UI styles](design-tokens.md) — the CSS tokens, the shared overflow menu, and the spinner every screen reuses.
- [Content Security Policy](content-security-policy.md) — the policy the app shell ships with.
- [Docker smoke test](docker-smoke-test.md) — build and verify mouaif in containers.
- [Cross-process race test](docker-race-test.md) — two servers over one store, to expose the races one process cannot.
- [UI review in Docker](ui-review-docker.md) — run the production image with its own headless Chrome.
- [Test coverage guard](test-coverage-guard.md) — the meta-test that keeps every test file wired into `npm test`.
- [Documentation site](docs-site.md) — how this site is built and published, and the landing screenshots.

## Related

- [App abilities](app-abilities.md) — the same feature set as a guided tour, if you would rather read prose than a list.
- [Documentation site](docs-site.md) — how the pages linked above are built and published.
