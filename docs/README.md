# mouaif documentation

New to mouaif? [Start your first chat](features/getting-started.md), [connect from a phone](features/getting-started.md#use-mouaif-from-your-phone) or [add a project](features/folder-picker.md). To debug a page, follow the [Inspector walkthrough](features/inspector.md).

## User guide

- [Compact controls and dialogs](features/compact-controls.md) — action placement, touch areas, keyboard focus and confirmations.

The guides linked from the site navigation.

- [Getting started](features/getting-started.md) — step-by-step install, first login, provider, project, and chat; phone access, update, uninstall, and troubleshooting.
- [CLI commands](features/cli-commands.md) — every `mouaif` command, `serve` option, and environment variable, with recipes.
- [Authentication](features/authentication.md) — require a login to open mouaif, with CLI examples.
- [App abilities](features/app-abilities.md) — projects, chats, coding tools, agents, MCP, and Inspector.
- [Draft Craft](features/draft-craft.md) — add selected code, annotated images, or Inspector entries to any chat draft.

## Reference

One page per feature: what it does and how to use it.

- [Recursive subagent delegation](features/recursive-subagent-delegation.md) — rooted local-parent controls, finite shared budgets, subtree cancellation and descendant billing.
- [Cooperative subagent groups](features/cooperative-subagent-groups.md) — parent-coordinated objectives, dependency readiness, artifacts, contracts and arbitration.
- [Subagent orchestration](features/subagent-tools.md) — background handles, parent steering/cancellation and turn-scoped sibling handoffs.

- [mouaif feature reference](features/mouaif-features.md) — every feature on one page, in one-line summaries, so you can hand the link to an AI agent.
- [Editable chat view header bar](features/editable-chat-header.md) — customize the chat header elements with a drag-and-drop panel across rows, an available-elements tray with one-tap add, and per-element variants.

### Install and access

- [npm package](features/npm-package.md) — the published package, what an install contains, and the release flow.
- [Measuring frontend JavaScript size](features/frontend-js-size.md) — compare raw entry, startup, and total bundle bytes.
- [Login notification](features/login-notification.md) — a browser alert on a new sign-in, sent to every subscribed device.
- [Push notifications](features/push-notifications.md) — follow a running chat and answer approvals from a notification.
- [Install as an app](features/pwa.md) — install the web app, the offline shell, and the update prompt.
- [Restart from chat](features/chat-app-restart.md) — ask the assistant to relaunch the app worker.
- [Restart API](features/restart-api.md) — restart the worker from a script with `POST /api/restart`.
- [Background job handles](features/background-job-handles.md) — scoped async command identity with retained terminal metadata.
- [Bounded wait foundation](features/bounded-wait-foundation.md) — internal finite observations; public wait tools remain unenabled.
- [Long-running runs](features/long-running-runs.md) — the budget, pause/stop bar and watchdog behind recurring tasks and long jobs.
- [Scheduled wake-ups and recurring tasks](features/scheduled-wakes.md) — `schedule_wake` runs a prompt in the same chat later or at a regular time, across restarts.
- [Webhook turns](features/webhook-turns.md) — `webhook_create` gives a chat a secret `/hook/<uuid>` link (GET or POST) that starts a turn with the received data.
- [Extensions](features/extensions.md) — one `.mouaif-extension.json` file with hooks, a sandboxed UI and an MCP server; imported off behind a permission screen, project ones behind a review.
- [Share a project](features/share-project.md) — share a project with another mouaif and use it from there, with that mouaif's providers; QR/number invitations over WebRTC signaling, manual pairing as a fallback, files-only or files-and-shell, leave from either side.
- [Hooks](features/hooks.md) — commands that run on each prompt, around each tool call, at the start, end or failure of a turn and before a notification: block, ask, rewrite arguments, add context, start a follow-up turn or silence a push; never approve.

### Providers and models

- [Subagent image generation](features/subagent-image-generation.md) — delegate native OpenRouter and Gemini artwork, with image previews and parent vision feedback.

- [AI providers](features/providers.md) — connect the providers mouaif calls, and where their credentials are kept.
- [Credential storage](features/credential-storage.md) — app SQLite credentials, legacy keychain migration, and backup protection.
- [Cloud model providers](features/cloud-providers.md) — Azure OpenAI, Mistral, Groq, and DeepSeek.
- [Local OpenAI-compatible servers](features/local-openai-servers.md) — connect llama.cpp's `llama-server` or LM Studio with no API key.
- [OpenRouter](features/openrouter.md) — one key for many upstream models, with browser sign-in.
- [Anthropic sign-in](features/oauth-anthropic.md) — sign in with an Anthropic account instead of an API key.
- [GitHub Copilot](features/github-copilot.md) — chat with your Copilot plan's models after a one-time-code GitHub sign-in.
- [Model preferences](features/model-preferences.md) — save model options per connection, project and chat.
- [OpenAI Codex](features/codex.md) — use your ChatGPT plan with official Sign in with ChatGPT, Responses streaming, and tool calls.
- [Model picker](features/model-picker.md) — search, filter by provider, and switch the chat's model.
- [Model bookmarks](features/model-bookmarks.md) — pinned and recently used models at the top of the picker.
- [Thinking level](features/thinking-level.md) — choose how much the model reasons, when the provider supports it.
- [Max output tokens](features/max-output-tokens.md) — cap how many tokens a model may write per turn.
- [Prompt caching](features/prompt-caching.md) — how cached prompt prefixes lower Anthropic costs.
- [Usage metrics](features/usage-metrics.md) — per-turn cost, live token speed, and the account **Balance** chip.

### Projects and settings

- [Chat working folders](features/chat-working-folder.md) — switch a chat's coding directory or create an empty folder under `.mouaif/`; Git setup stays in the assistant workflow.

- [Project card](features/project-card.md) — each project's chats, New chat, and options menu on the Chats tab.
- [Returning from a chat to the list](features/chat-list-return.md) — Back from a chat keeps the list's scroll and search, with a slide in and out.
- [Project card search](features/project-card-search.md) — the magnifier on a project card: search that project's chats, drafts, and messages.
- [New-project folder picker](features/folder-picker.md) — browse to a folder or create one to add a project, and choose where its settings live (`.mouaif.json`, `.mouaif/`, or app DB).
- [Projects in Settings](features/projects-in-settings.md) — the registered projects listed under Settings.
- [App and project settings](features/app-and-project-settings.md) — defaults, app settings, and project overrides.
- [Content registry](features/content-registry.md) — every setting and list declared once; defaults and allowlists generated from it.
- [Project settings storage](features/project-settings-storage.md) — keep settings in `.mouaif.json` or in the app store.
- [Settings](features/settings-ui.md) — the Settings tab and what each section controls.
- [Settings back navigation](features/settings-back-navigation.md) — where the Back arrow of every settings page goes, and why.
- [Custom prompts](features/custom-prompts.md) — reusable system prompts at app and project scope.
- [Prompt-size profiles](features/prompt-profiles.md) — `very-small`, `average`, `extensive`, and `chat` system prompts.
- [Agents](features/agents.md) — named personas the model can delegate work to.
- [Agent tool permissions](features/agent-tool-permissions.md) — control approvals per tool for saved and default subagents.
- [Agent file picker](features/agent-file-picker.md) — choose which instruction files (`AGENTS.md`, …) a project reads.
- [Skills](features/skills.md) — reusable instruction sets discovered from `.agents/skills/`.
- [Built-in skill: mouaif config](features/mouaif-config-skill.md) — the config skill that ships with the app, and how to override it.
- [Custom actions](features/custom-actions.md) — run project CLI commands or MCP tools from `@` mentions and the Tools popup.
- [File tagging](features/file-tagging.md) — tag project files so they are included in a chat.
- [Hide file content](features/hide-file-content.md) — mark lines or text the agent file tools must not reveal.

### Chat

- [Chat](features/chat-ui.md) — the conversation view, composer, and per-chat controls.
- [Themes](features/themes.md) — built-in and custom themes: colours, CSS and JavaScript effects, with safe mode and theme files.
- [Chat UI themes](features/chat-ui-themes.md) — implementation guidance for the Apple shell, Material actions, Editorial answers, Neo tool actions, and feedback states.
- [Chat view mockup](features/chat-view-mockup.md) — reproducible expanded-tool review, state-retention checks, and mobile usability findings.
- [Interactive chat UI review mockup](features/chat-review-mockup.md) — a safe Docker-friendly conversation with four current design directions.
- [Theme mockup](features/theme-mockup.md) — an interactive chat prototype with Aurora, Paper, and Mono visual directions.
- [Long-running agent mockup](features/long-running-agent-mockup.md) — interactive proposal for a running agent's card, its live controls, and the run designer.
- [Readable tool approvals and results](features/tool-card-usability.md) — clear targets, explicit grant scope, retry feedback, accessible headers, and bounded structured results.
- [Chat scroll navigation](features/chat-scroll-nav.md) — arrows to step to the previous / next message or jump to the bottom.
- [Chat switcher](features/chat-switcher.md) — jump between a project's chats from the chat header.
- [@-mentions](features/at-mention.md) — insert files, agents, actions, and tools from the composer.
- [Message copy](features/message-copy.md) — copy any message with one tap.
- [Full-screen images in the chat](features/chat-image-zoom.md) — tap any picture to open it full screen.
- [Touch taps](features/touch-taps.md) — every control answers a single tap on a phone; hover styling is scoped to mouse devices.
- [Retry and auto-retry](features/retry-and-auto-retry.md) — retry a failed turn, or let the app retry once automatically.
- [Chat error surfacing](features/chat-error-surfacing.md) — how a failed request shows up in the chat.
- [Trace to file](features/trace.md) — save a chat's events to a file in the project.
- [Dictation](features/dictation.md) — speech-to-text from a Settings page and from the composer microphone.
- [Live voice](features/live-voice.md) — a spoken conversation with a Gemini Live model, transcribed both ways.
- [Composer tool buttons](features/composer-tool-buttons.md) — show or hide the microphone, image button and composer status line.
- [Chat screen capture](features/screen-capture.md) — review full or changed-area PNGs from screens, screenshots or imported videos, with ignored and masked zones.
- [File button: glass orb](features/file-button-orb.md) — an optional animated look for the composer's file button.
- [File toolbar](features/file-toolbar.md) — the composer menu for Files, Preview, Screen capture, Git and CLI.
- [Files modal](features/files-modal-text-and-images.md) — edit any text file and preview images.
- [CLI modal](features/cli-modal.md) — a terminal inside the chat you type straight into (or through a textbox) that can answer interactive prompts.
- [Lazy sheet loading failures](features/lazy-sheet-loading.md) — a sheet whose code cannot be downloaded now says so, with the one action that recovers it.
- [Background terminal](features/background-terminal.md) — the CLI shell keeps running after you close the sheet; reopen to replay its output.

### Tools and approvals

- [Tool authorization](features/tool-authorization.md) — Off, Ask, and Allow for every tool, and the approval card.
- [Tool popup](features/tool-popup.md) — change tool visibility and approval mode from the chat header.
- [Tool tree](features/tool-tree.md) — the list of tools with their checkboxes and approval modes.
- [Tool groups](features/tool-groups.md) — which tool belongs to which group, defined once for every tool list; its table is the complete native surface (31 tools).
- [Simplified tool view](features/simplified-tool-view.md) — your own tool categories for the chat's Tools list, set per project.
- [Tool card expanded view](features/tool-card-expanded-view.md) — what an expanded tool card shows, for every tool type.
- [Live tool preview](features/live-tool-preview.md) — live tool output when you return to a running chat.
- [Live events](features/live-events.md) — one event stream per tab tells the page when a chat, run or approval changed, instead of polling.
- [Shell tool](features/shell-tool.md) — the model runs commands in the project and reads the output.
- [CLI auto-approve](features/shell-review.md) — a second model reads a command before you approve it, and can auto-approve the safe ones.
- [Tool wording](features/tool-overrides.md) — named wording sets for tool descriptions and field names; copy Built-in, edit, compare, import, and pick the set a project's chats use.
- [File tools](features/file-tools.md) — the model lists, searches, reads, and edits project files.
- [Grouped file tools](features/grouped-file-tools.md) — read several files or apply several block replacements in one call.
- [Grouped CLI tool](features/grouped-cli-tool.md) — ordered command batches alongside `shell`, with async PID/log and shell follow-up commands.
- [Opening images with `read_file`](features/read-file-images.md) — the model looks at a picture and the card shows it.
- [Project search](features/search-engine.md) — how `search_files` searches the project.
- [Ask the user tool](features/ask-user-tool.md) — the model pauses to ask a question with options.
- [Task tool](features/task-tool.md) — the model tracks work as tasks with progress.
- [Progress tool](features/progress-tool.md) — a live progress bar for long operations.
- [Legacy progress tool](features/legacy-progress-tool.md) — compatibility for older `report_progress` calls.
- [Web preview tool](features/webpreview.md) — a phone-sized screenshot of a page above the composer.
- [Preview design loop](features/preview-design-loop.md) — prompt from the preview viewer, auto-refresh after each reply, before/after compare.
- [Native chat and app tools](features/mouaif-tool.md) — the Chats and mouaif families: chat, model, attachment, settings, and project functions, plus the four tools the model uses inside a chat.
- [Chat model tools](features/chat-model-tools.md) — search models, select one for a chat, and start a background response.
- [Web preview page](features/webpreview-project-page.md) — capture and view a URL from project settings.
- [Local preview proxy](features/local-preview-proxy.md) — frame a dev server running on the machine with mouaif, from your phone.
- [Subagent transcript](features/subagent-transcript.md) — the delegated conversation inside a subagent card, and what that run cost.
- [Subagent transcript storage](features/subagent-transcript-storage.md) — a delegation's turns live in `subagent_chat_store`, fetched when the card is opened.
- [Agent network](features/agent-network.md) — one live graph of the chat's delegations, with each message animated along the edge it travels.
- [Model choice on subagent approval](features/auth-model-picker.md) — pick the model when approving a subagent run.
- [Tool output profile](features/tool-output.md) — how much of each tool result is sent back to the model.
- [Tool feedback compaction](features/tool-feedback-compaction.md) — large results stay complete in the chat but are trimmed for the model.
- [Agent feature prompt](features/agent-feature-prompt.md) — how the model learns which features are enabled.

### MCP

- [MCP servers](features/mcp.md) — connect Model Context Protocol servers as extra tools.
- [MCP Apps](features/mcp-apps.md) — opt-in interactive tool views, official AppBridge, isolated sandbox, server-scoped approvals and text fallback.
- [Chat artifacts](features/chat-artifacts.md) — files kept with a chat: manage them in a sheet, tag them with `@`, let the agent create and use them, and link them from an MCP App as its data.
- [On-the-fly MCP Apps](features/on-the-fly-mcp-apps.md) — create an app development chat from a request, or import a single HTML/browser-JS file without a server project.
- [MCP OAuth sign-in](features/mcp-oauth.md) — browser sign-in or client credentials for remote MCP servers, with remote revocation.
- [MCP store](features/mcp-registry-browser.md) — search, filter, and install servers from the public MCP Registry in a few taps.
- [MCP server error modal](features/mcp-error-modal.md) — read a server's full startup error in Settings.
- [Chrome Debug MCP](features/chrome-debug-mcp.md) — let the model drive the debug browser.

### Inspector

- [Inspector](features/inspector.md) — preview Chrome tabs, test CSS, run JavaScript and inspect requests.
- [Inspector Chrome profiles](features/inspector-profiles.md) — choose which Chrome profile the Inspector attaches to.
- [Inspector target bar](features/inspector-target-origin.md) — which element, which rule, and where an edit lands.
- [Inspector full screen](features/inspector-fullscreen.md) — expand one panel over the whole screen.
- [Inspector JavaScript console](features/inspector-js-console.md) — run JavaScript in the inspected page.
- [Add Inspector entries to a chat](features/inspector-add-to-chat.md) — send a log, exception, or request to a chat draft.
- [Inspector Styles](features/inspector-styles.md) — tap an element and edit its CSS.
- [Inspector touch controls](features/inspector-touch-controls.md) — chips, sliders, a box model, and swatches for CSS.
- [Inspector touch value editing](features/inspector-touch-values.md) — suggested values, choose/convert units, and numeric parts for compound CSS.
- [Inspector value types](features/inspector-value-types.md) — switch a value between length, number, percentage, and keyword.
- [Inspector value suggestions](features/inspector-value-suggestions.md) — values and design tokens the page already uses.
- [Inspector value rail](features/inspector-value-rail.md) — one numeric control for every kind of value.
- [Inspector intent](features/inspector-intent.md) — describe a change in words and review the proposed edits.
- [Inspector non-destructive editing](features/inspector-non-destructive-editing.md) — what an edit changes and how to undo it.

## How it works

Published pages about how the app is built. They are reachable by URL but not listed on the site.

- [Assistant server and CLI](features/rest-and-sse-server.md) — the local server, its REST and SSE surface.
- [AI client](features/ai-client.md) — the server-side proxy that talks to providers and streams replies.
- [Chat storage](features/chat-storage.md) — chats and messages in the app SQLite store.
- [Chat load performance](features/chat-load-performance.md) — how long chats open quickly.
- [Chat backward pagination](features/chat-backward-pagination.md) — newest page first, older history in the background.
- [Chat streaming performance](features/chat-streaming-performance.md) — incremental rendering while a reply streams.
- [Memory footprint and payload size](features/memory-footprint.md) — lazy server dependencies, bounded caches, compressed assets.
- [Performance and memory profile](features/performance-memory-profile.md) — record the app's timings and heap, including long chats.
- [Chat transcript rendering](features/chat-transcript-rendering.md) — unchanged rows are reused instead of rebuilt.
- [Chat row identity](features/chat-client-row-ids.md) — messages shown before they are saved carry an id, so the saved copy replaces them exactly.
- [Run settle latch](features/run-settle-latch.md) — no status flicker when returning to a finished run.
- [iOS touch scroll](features/ios-touch-scroll.md) — the transcript scrolls with a finger on iOS Safari.
- [Flush-route scrolling](features/flush-route-scroll.md) — every settings sub-page scrolls to the bottom on a phone.
- [Virtual list](features/virtual-list.md) — the windowed list behind long lists.
- [Markdown renderer](features/markdown-renderer.md) — the safe renderer for chat messages.
- [Lazy-loaded settings](features/frontend-lazy-settings.md) — settings pages load on demand for a faster first paint.
- [Responsive layout](features/responsive-layout.md) — how the phone layout grows on tablet and desktop.
- [Foldable phones](features/foldable-layout.md) — cover screen, inner screen, and the chat split around the hinge when half-folded.
- [Routing](features/routing.md) — every hash the app answers and its parameters.
- [Modal sheets](features/modal-sheets.md) — shared Escape, Tab, and focus behavior for full-screen sheets.
- [Back closes the open sheet](features/sheet-back-gesture.md) — the phone's Back gesture closes a sheet or picker instead of leaving the page.
- [Design tokens and shared UI styles](features/design-tokens.md) — the CSS token set (surfaces, text, radius, elevation, motion), the shared overflow menu, and the spinner every screen reuses.
- [Content Security Policy](features/content-security-policy.md) — the policy the app shell ships with.
- [Docker smoke test](features/docker-smoke-test.md) — build and verify mouaif in containers.
- [Cross-process race test](features/docker-race-test.md) — run two servers over one store and expose the races that need two processes.
- [UI review in Docker](features/ui-review-docker.md) — run the production image with its own headless Chrome for a UI review.
- [Test coverage guard](features/test-coverage-guard.md) — the meta-test that keeps every test file wired into `npm test`.
- [Documentation site](features/docs-site.md) — how this site is built and published, and the landing screenshots.

## Maintainer notes

Kept in the repository for contributors and never published.

- [Architectural decisions](decisions.md) — the numbered decision log.
- [Test isolation](agent/features/test-isolation.md) — the guard that stops a test from opening the real app store.
- `agent/features/<slug>.md` — implementation notes for each feature page: source files, data shapes, endpoints, and tests.
- [Chat element mockup](agent/features/chat-element-mockup.md) — the dev-only harness that mounts every chat element from the real renderers.

## Build the documentation

```bash
npm run docs:build            # public site -> docs-dist/
npm run docs:build:internal   # + maintainer pages (decisions, agent notes)
npm run docs:publish          # sync the public site into docs/ for GitHub Pages
npm run docs:shots            # re-capture the landing page screenshots
npm run docs:shots:draft-craft # re-capture the Draft Craft guide screenshots
npm run docs:shots:subagent-images # re-capture the explicit image-sharing example
npm run docs:shots:inspector  # re-capture the Inspector feature-page screenshots
```

See [Documentation site](features/docs-site.md) for what is published and how GitHub Pages deploys it.
