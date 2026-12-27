# Chat UI — mobile shell and conversation view

## Overview

Choose a model in the header, then type your request in the composer at the bottom of the chat. Press `Enter` to send or `Shift+Enter` to start a new line. As the reply arrives, follow tool calls in the transcript and check token usage in the header.

## Interface structure

- **Header bar** — includes the chat switcher to jump between conversations in the same project, the active model picker button, a quick model refresh action, and options to rename, export trace, or delete the chat. The header is a compact two-line bar: the back button, chat title, and usage chips sit on the top line, while the model picker (a text-sized dropdown showing the model id only) and thinking-level select share a single second line. The picker truncates its label rather than wrapping the controls into a third line. The usage chips are **Context**, **Total**, and — when the provider reports one — **Balance**, the account's remaining credit (see [Usage metrics](./usage-metrics.md#account-balance)). Project settings and Tools stack on the right, leaving the centre for the title and usage. The compact model and thinking controls stay together below. [Long-press the header](editable-chat-header.md) to move controls between rows or into the tray.
- **Transcript area** — displays conversational messages with markdown support, expandable system prompt details, inline tool run cards with live execution status, and usage metrics for the latest reply. Every row spans the full width of the transcript's inner box, so short rows (a one-line `Read …` card) line up with long ones instead of shrinking and floating; the message bubble inside still hugs its text from that shared left edge, and user bubbles stay right-aligned.
- **Floating composer** — includes actions to attach files or images, an auto-expanding input box, keyboard shortcuts (`Enter` to send, `Shift+Enter` for newlines), and a responsive send button.

## Features

### Real-time streaming & tools
- **Live streaming** — responses stream in real-time with smooth progressive rendering.
- **Inline tool execution** — tool runs (terminal commands, file changes, agent delegations) show up directly in the transcript with interactive previews and status indicators.
- **Collapsible system prompts** — view the active system prompt, prompt profile, and tool rules at the top of the chat without crowding the conversation.
- **Token & cost visibility** — only the latest reply shows its model and available usage details. The header keeps the latest usage visible while you read older messages.
- **Leaving a chat stops its live reader** — switching chats (or unmounting the view) aborts this client's `fetch` for the streaming turn and the read loop stops. The server keeps running the turn, so returning to the chat shows the completed result; what stops is the local reader, which would otherwise keep appending to the transcript of the chat you left and render its deltas into the chat you moved to. A deliberate abort is silent — no error card, no auto-retry, no reconnect poll — and the composer is released immediately. Returning to a running chat follows the active turn, blocks concurrent sends from Enter or the composer while watching, and syncs the completed transcript immediately when the turn ends. Each follower owns its registry entry: a late response, read, or cleanup from a closed socket cannot delete or paint into a replacement subscription opened for the same chat. Readers release their locks, and failed requests release the entry so the next poll can reconnect.

### Conversation management
- **Model selection** — tap the model button in the header to search, switch, or bookmark models across your connected providers. Chat PATCHes are sent in invocation order. Each acknowledgement updates only its written fields, and an older acknowledgement cannot undo a newer queued choice; unrelated settings and draft saves cannot reset the selected model.
- **Prompt profiles** — pick between `Very small`, `Average`, and `Extensive` prompt profiles when starting a new chat.
- **Custom prompt presets** — attach custom system prompts from the chat options menu.
- **Draft preservation** — unsent text and image attachments are preserved per chat so you never lose your place. The composer stays editable while a send is being prepared. If its text or images change during persistence, the send stops without posting the outdated message, keeps and saves the edited draft, and asks you to send again. Retrying a failed turn leaves any newer composer draft untouched. When you leave a chat, the latest draft is saved after any earlier autosaves finish. This includes deleting all the text, so a delayed autosave won’t bring back a deleted draft.
- **Attachments** — each draft holds up to eight files. The picker reports how many images fit. Wait for the attachment chips before leaving the chat: unfinished reads are discarded. If a tool adds an image while you edit, the composer keeps that image too. If the combined draft is full, review the saved attachments and remove one before trying again.
- **Trace export** — export the full event trace of a chat session directly from the chat menu.

## Keyboard & Mobile considerations

- **Touch-friendly** — the compact phone header keeps the title and usage chips readable while the model picker and thinking selector share one row. The back button, settings, and tool controls retain tap targets, and the composer keeps its compact file, dictation, and send controls. See [Responsive layout](responsive-layout.md) for the measurements and the `.tap-target` helper. Scrolling stays smooth on mobile.
- **Virtual keyboard support** — the composer adjusts automatically as the on-screen keyboard opens and closes.
- **Auto-scroll & unpin** — the transcript follows new streaming messages automatically when at the bottom; scrolling up shows the [scroll navigation](./chat-scroll-nav.md) arrows (previous / next message, bottom). While pinned, it also follows existing rows that expand after rendering, such as tool cards, decoded images, and asynchronously laid-out markdown. Only user input can unpin it: an upward wheel or scroll key, a touch drag (including its momentum), or a pointer press on the transcript. Scrolls the browser makes itself — off-screen rows collapsing to their placeholder height, scroll anchoring, or a streaming reply growing between two frames — keep following, so a long reply no longer runs on below the fold. An empty chat opens at its start prompt, while the setup cards remain scrollable above it on very short screens.
- **PWA resume refresh** — returning to an installed PWA reconciles the visible chat immediately, including messages, run state, and pending authorization or question cards received while the app was backgrounded.

## Related

- [Model picker](./model-picker.md) — browsing and switching AI models.
- [Tool authorization](./tool-authorization.md) — approving or gating tool execution.
- [Usage metrics](./usage-metrics.md) — token and cost tracking details, and the account Balance chip.
- [Custom prompts](./custom-prompts.md) — managing system prompt presets.
