# Readable tool approvals and results

## Overview

Chat tool cards explain the proposed operation, its target, and its result in a compact single-column layout that takes as little vertical space as possible on phones. The same production cards appear in the chat-view mockup, with synthetic data and no real permission changes.

## Usage

### Review an approval

- The single-line header names the action (for example **Run command** or **Edit files (2)**) alongside the tool identifier.
- The compact monospace body shows only the relevant target and change (command, file path and replacement lines, target chat when the tool acts on a specific chat, or `key: value` arguments) without repeating the calling chat on unrelated tools. Secret-shaped fields remain redacted.
- Subagent approvals retain their per-run model picker and shared-image list.
- **Once**, **Session**, **Always**, and **Deny** sit on a single compact row (`--tap-sm` height, keyboard shortcuts `1`–`4` and `Escape`), with the full permission scope exposed on hover/title and assistive labels.

The broader choices retain the existing server semantics: **Session** grants the called tool in this chat's in-memory session; **Always** writes a project-wide native-family permission or a per-MCP-tool permission. Merely opening the card or this mockup changes no permissions.

### Decision feedback

The status line stays hidden until a decision is submitted. A submitted decision shows **Sending…** and blocks duplicate taps. Failed requests keep the card and offer **Retry decision**. A successful request shows **Approved** or **Denied** until the matching tool call/result replaces the approval.

### Read a result

Tool headers use a borderless button. Long summaries stay on one line; expand the card to read the full result.

- Ordinary tool headers stay compact single-line rows that show a human verb, a concise argument summary (instead of raw JSON or `{}`), and a result summary badge (`2 lines`, `1 chat`, `project`, `running`, etc.).
- The windowed transcript renders the same card as the streaming view: the shared `toolRender.js` body builder (files, diffs, shell output, subagent transcripts) on first expand, the same chevron and status pill (`running`, `ok`, `error`, `Partial success`), and a saved-agent chip on subagent calls, so a settled row looks identical before and after it is recycled.
- Long requests start folded behind **Command · show full request** or **Arguments · show full request**, leaving output reachable without reading the whole command first. Short arguments render on a single `key: value` line. Opening a folded request uses the same card-body scroller, not another nested scroll box.
- File listings and searches include the call's glob pattern and file filter (`include`) in the result header.
- Structured fallback results format top-level fields as compact `key: value` lines while preserving nested objects and arrays. Larger payloads (>600 characters or capped) offer **View full details (bounded)**.
- Batches containing both successes and failures use a warning-colored **Partial success** status and retain failure counts.
- Explicit open/closed choices continue to survive result arrival and unchanged transcript reconciliation.

`ask_user` remains a question, and enabled `report_progress` / `list_features` still do not request approval.

## Implementation notes

`ToolCardBody` builds an ordinary tool preview on first expansion, before paint. It uses the result already paired with the call, without fetching or rerunning the tool. Reopening an unchanged, still-mounted card keeps its nested disclosures. If the result changes while closed, the next expansion uses the new content.

Preact renders streaming Shell output separately from the completed preview. Timed-out and cancelled commands keep any captured output alongside the error, including in grouped commands. A background launch shows its log path rather than claiming an exit code.

## Review and verification

Open the [chat view mockup](./chat-view-mockup.md) and choose **Approvals**. The compact sticky bar switches between results and approvals, filters by family or search term, and tests decisions, retry, and reset at 360/390/430px.

```bash
npm run test:chat-mockup
node scripts/test-shell-card-command.js
node scripts/test-tool-approval-details.js
npm run test:ask-user
node scripts/test-auth-shortcut-scope.js
```

The production approval events and pending-approval responses carry an additive `details` field. Existing tool APIs, permission modes, grant meanings, port, and tool execution behavior are unchanged.
