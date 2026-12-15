# Chat transcript rendering

## Overview

The chat transcript reuses the DOM rows that are already on screen instead of destroying and rebuilding them on every render pass. A row whose identity has not changed keeps its element; a header card whose inputs have not changed keeps its node. A pass over unchanged data therefore performs no DOM mutation at all, which is what stops the transcript from flashing.

The virtual chat view keeps setup, prompt, tools, agent files, skills and the empty state outside the windowed message list. Scroll offsets are relative to the list, so an expanded header does not count as message history.

## Usage

No user-visible controls — the behavior is automatic. Open a chat, send a message, or leave an idle chat on screen: rows appear and update in place, and the conversation area no longer blinks between paints.

## Behavior

On open, the virtual list mounts the newest window and measures its rows before the first paint. While following the latest message, it realigns the bottom as older pages and header cards arrive. The tool catalog loads separately so it does not delay the messages or briefly report that no tools are available. Short chats reserve space for the collapsed controls; larger project-specific lists can still expand.

`ChatView` mounts `TranscriptView`, not the fixed-height list or the legacy DOM reconciler. The virtual spacer owns history, the live answer and running delegates as one keyed sibling list. Measurements and prepends preserve the first visible key and its intra-row offset; navigation uses the full offset table, including unmounted messages. Re-entering the window does not animate history. Retry uses the preceding user turn and its attachments, never the warning text.

During a swipe or momentum scroll, the virtual list absorbs height changes above the reading line by shifting row offsets and the spacer together. Once scrolling stops, it transfers the accumulated correction to `scrollTop` before paint. This avoids interrupting a fling with a scroll write for every newly measured message. Scrolling within the same mounted range does not re-render the list.

A background subagent stays at the end of the transcript after its launch receipt. When the final result arrives, its card returns to the original call position and can scroll out of the mounted window.

- **Rows are reused, not rebuilt** — a row keeps its element while its identity is unchanged, so nothing replays the entry animation. The cheap tail-append path applies the same rule: a row already mounted under its key (a live bubble the follower stamped with the persisted row's `seq`) is skipped rather than drawn a second time.
- **Announcements stay focused** — the transcript scroll container is a `role="log"` with `aria-live="off"`, not one large announcing region. Only the assistant row currently receiving streaming tokens is `aria-live="polite"`; it loses that attribute when finalized, so screen readers do not repeat the entire conversation on every update.
- **Phone reading clearance** — the transcript reserves a narrow inset beside its floating scroll controls so they do not cover message text or timestamps. The empty-chat hint also has inline margins instead of touching the screen edges.
- **Returning to a running chat fills in place** — when a run advances while you are in another app, the rows that arrived while you were away (a tool call and its result, which have no optimistic twin, plus the new answer) are placed by key beside the rows already on screen. The transcript is not re-parsed or rebuilt, so coming back to the chat no longer re-renders and re-animates the whole conversation on the first frame.
- **Rows stay in conversation order** — a row the reconciler has to build, such as a tool call and its result that arrive after the answer that follows them is already on screen, is placed at its position in the conversation rather than left at the bottom. Tool cards are matched by tool id, so a card the live stream drew is kept and moved into place, and parallel calls keep their call order.
- **Running subagents stay pinned at the bottom until they finish** — while a `subagent` call is still running, its card remains pinned at the bottom of the transcript (below new parent or sibling messages, tool calls, progress cards, and live streaming text, and above mounted MCP App views and active approval/question overlays) so you can watch its live activity without scrolling back up. Once its final result arrives, the card moves back to its original chronological slot in the conversation. Nested subagents inside a parent subagent card follow the same rule.
- **Progress stays with its tool call** — a top-level progress bar shares the call's card and conversation slot instead of appearing as a detached notification. Live updates, saved results, reconnects, and result-first history backfill reuse that same card; reopening the chat restores the bar from the saved tool result. Task progress upgrades its existing call card in place.
- **One source of truth while the list is windowed** — when the virtualized transcript is mounted, `state.messages` owns the conversation and the legacy imperative appenders (bubbles, tool cards, error cards, live finalize) only refresh that list instead of drawing a second DOM row outside the virtual spacer. Tool call and result events therefore land in the message list as well, so a live call cannot be duplicated by the list or lost when the window scrolls away, and repeated events for one `toolCallId` merge into the row already built.
- **Errors keep Retry** — locally rendered failures use the same warning marker as saved failures, so reconciliation or rebuilding cannot turn an error into a plain system bubble and lose its Retry action. Unchanged reconciliation leaves the error, Retry button, and progress card mounted without moving them.
- **Tool-card lookups are indexed** — resolving a card by tool id and recovering a result row's call arguments are constant-time, rather than a DOM walk and a transcript scan per row. This is what keeps a redraw of a tool-heavy chat proportional to the number of rows instead of to its square.
- **Off-screen rows are skipped** — a long transcript's rows that are nowhere near the viewport are not laid out or painted. Each skipped row is measured once and caches that height as its intrinsic size (invalidating on container width resize), so the scrollbar reflects the whole conversation without forcing synchronous layouts on every scroll step and the text you are reading stays where it is while you scroll up through a long chat. This applies only in browsers with CSS scroll anchoring (Chrome, Firefox). WebKit (Safari, iOS) lays out every row, because there a placeholder resizing above the viewport moved the rows being read. See [Chat backward pagination](./chat-backward-pagination.md#scroll-stability).
- **The Thinking block keeps your choice** — a reply's reasoning block is open while it streams and folds shut when the reply finishes. Once you tap its summary, your choice wins over both defaults: a block you re-opened to keep reading stays open when the reply is finalized, and one you closed stays closed through the rest of the stream. The choice is kept on the message body, which is the same element across the streaming and final renders (`scripts/test-reasoning-user-toggle.js`).

## Related

- [Chat UI](./chat-ui.md) — the Preact + Vite shell that hosts the transcript.
- [Chat streaming performance](./chat-streaming-performance.md) — the per-token streaming hot path.
- [Chat load performance](./chat-load-performance.md) — latest-first rendering and the incremental tail sync.
- [Chat backward pagination](./chat-backward-pagination.md) — windowed loading of long transcripts.

