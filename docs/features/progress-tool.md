# `report_progress` tool

## Overview

The `report_progress` tool lets the model report real-time progress on a long-running operation. The server validates the call, emits a `progress_update` SSE event, and the frontend renders a live progress bar card in the transcript. The tool is advertised to all models that support tool calling when its project authorization mode is not `off`.

## Usage

The model calls `report_progress` with this schema:

```json
{
  "title": "Building project",
  "current": 5,
  "total": 100,
  "status": "running",
  "message": "Compiling source files..."
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | string | yes | Short description of the operation (max 120 chars) |
| `current` | number | yes | Current progress value (0-based), clamped to `0..total` |
| `total` | number | yes | Maximum progress value (must be positive) |
| `status` | string | no | `"running"`, `"completed"`, or `"failed"` (default: `"running"`) |
| `message` | string | no | Optional status message shown below the progress bar (max 500 chars) |

## Authorization

`report_progress` appears in Settings → Project with the same `off` / `ask` / `allow` modes as other native tools. `off` hides it from model requests, while `ask` and `allow` keep it visible. Execution bypasses the interactive authorization prompt because progress updates do not read or modify project resources; the mode is used as the visibility gate. Legacy or external calls can still be dispatched directly for compatibility.

## Frontend rendering

A progress report is a tool call like any other, so its card is a **transcript row**: it is drawn from the call/result pair in the chat's message list and therefore sits at its own place in the conversation, between the turns that surround it. It is never appended separately at the end of the transcript.

The card is a `.tool-card--progress` with:

- A header showing the `title` and a status pill (running / completed / failed)
- A progress bar (width animates from `current / total`), exposed as `role="progressbar"` with `aria-valuenow`
- A percentage label (e.g. "42%")
- An optional status message

The bar and message are always visible — a progress card has no collapsed state and no chevron.

While the call is still in flight, each `progress_update` frame updates that same card in place, keyed by the call id: the bar moves and the message changes without adding another card or a duplicate row on reconnect. Once the call's result arrives, the result's own level is the authoritative one (a completed report reads 100% and turns green).

The title takes the whole head row on one line (a long title ends with an ellipsis), and a top-level progress card keeps a right-hand strip clear so the floating scroll-nav rail never covers the percentage label when the card is the latest row.

When the call is made **inside a subagent run**, the frame also carries `parentCallId` (the subagent call's id). The progress bar is then drawn on the nested tool row inside that subagent card, both live and after the run settles, and no separate progress card is added. See [Subagent transcript](subagent-transcript.md#progress-inside-a-delegated-run). The status pill also shows a short progress summary (e.g. "Building project 42%").

## Notifications

Each `progress_update` also drives a per-chat updatable browser push notification (tag `chat-<id>-status`), so a background chat keeps the user in the loop without leaving a second progress notification beside the final completion/error notification. The notification title carries the chat title plus the cumulative token/cost label for this turn (e.g. "my-project · 12.4K tok · $0.03") — progress and usage together; the body shows the live percentage and message. When a `status: "completed"` update arrives, the card turns green and the final completion notification replaces that status slot so the end of a long task is visible if the chat is not open.
