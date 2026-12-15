# Chat load performance

## Overview

Opening a long, tool-heavy chat should feel instant even when the transcript runs to hundreds of messages and multiple megabytes. This page documents the server-side and client-side changes that keep chat load fast: SQL-side cost aggregation, a cheap transcript revision marker for polling, lazy rendering of collapsed tool-result cards, and windowed backward pagination so only the newest page of a long transcript loads on open.

## Usage

No user-visible controls — the behavior is automatic. Open any chat (especially a long agentic one) and it paints progressively; the catch-up sync that runs when another tab or device changes the chat ([live events](./live-events.md)) and the post-stream reconciliation no longer re-download the whole transcript unless something actually changed — and when it did, they transfer only the rows appended after the client's known prefix. A long chat additionally loads just its newest page up front; older history is fetched on demand as the user scrolls to the top (see [Chat backward pagination](./chat-backward-pagination.md)).

Saved draft text and images are restored together with the initial chat data, without waiting for the system prompt. Editing either field before that data arrives takes precedence over the saved snapshot, even if you clear the field again.

Returning to the Chats tab reads only the visible page of chat metadata and its persisted cost totals. Projects with long histories and active or very large transcripts therefore do not delay the visible project chat list.

## Chat list payload

A chat's composer draft can hold up to eight images as base64 data URLs (each bounded at 12 MB — `frontend/src/components/chat/annotation.js`), so `chat_store.draft_attachments` is an unbounded TEXT column. The list endpoint used to read and ship it for every row of the page, which made the Chats tab, the chat switcher and the Draft Craft picker slow as soon as one chat had a picture in its draft: the JSON was megabytes per picture and every row had to be parsed before a single card could render.

`GET /api/chats` now returns a summary per row (`src/chatdb.js#LIST_COLUMNS`):

| Field | Meaning |
| --- | --- |
| `draftSnippet` | First 400 characters of the text draft, for the one-line card preview. |
| `hasDraftImage` | `true` when a pending image draft exists; the images themselves are never sent. |

`draft` and `draftAttachments` are absent from list rows. Anything that needs the bodies — restoring the composer, appending a dictation transcript, Draft Craft hand-off — reads the single chat with `GET /api/chats/:id`, which is unchanged.

Measured on a page of ten chats, three of them holding a 2 MB draft image: the list response is **3.7 KB** where `SELECT *` pulled **6.0 MB** of draft bodies out of SQLite for the same page.

## Chat list paging and its index

The list is paged in SQLite (`... ORDER BY COALESCE(last_opened_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`), which only stays cheap while an index matches that order exactly. `idx_chat_store_recent` is declared with the trailing `id DESC` tie-breaker for that reason.

`CREATE INDEX IF NOT EXISTS` does **not** upgrade an index that already exists under that name, so a database created before the tie-breaker was added kept the older two-column definition and every page fell back to `USE TEMP B-TREE FOR LAST TERM OF ORDER BY` — a sort of the whole project's chat rows per request. `ensureTables()` therefore compares the stored definition (from `sqlite_master`) with the current one, in `INDEX_UPGRADES` ([src/chatdb.js](../../src/chatdb.js)), and drops/recreates a stale index once per process. On a 20 000-chat store a page at offset 15 000 costs **17 ms** with the old index and **1.7 ms** with the matching one.

## Latest-first transcript rendering

A long transcript paints its newest rows first and backfills older history above them, one animation frame at a time, so the first frame is bounded regardless of length. Two rules keep that pass and the live/reconcile tail sync from interfering:

- An append (rows arriving from a live turn or a reconcile sync) writes at the **bottom**, so it never competes with the backfill, which inserts **above** the tail at its anchor. The append parks the anchor for the duration of its own writes and hands it back afterwards — `transcriptInsert()` targets that anchor while it is set.
- Because of that, an append does **not** cancel the in-flight backfill. Cancelling it would drop every history row the pass had not reached yet: they would stay in `state.messages` but never reach the DOM, leaving a hole in the middle of the transcript until some later full rebuild. A full rebuild still supersedes the pass, since it re-owns the whole transcript.
- An append also **skips a row whose node is already on screen** under the same `transcriptRowKey`. This is the ordinary live-follower completion path: the streamed bubble was stamped with the row's `seq`, but the live reply is not in `state.messages`, so the merge is a pure append and this cheap path — not `reconcileTranscriptRows` — is chosen. Without the guard the persisted row is drawn as a second bubble beside the live one. Regression case: `scripts/test-transcript-append-keyed-row.js`.

Tail sync (`mergeServerRows` in [frontend/src/components/chat/msgMerge.js](../../frontend/src/components/chat/msgMerge.js)) keeps the array in **seq order**. A persisted row that has no seq-less optimistic twin to replace is inserted at its seq position rather than pushed onto the end: the known prefix stays first, any trailing seq-less optimistic rows sort last (the server has not persisted them yet), and the row lands between them. Pushing instead reorders the batch — on an early turn the tail fetch returns the whole transcript, and the tool call/result rows of that turn (which have no optimistic twin) would be appended **after** the assistant answer that followed them. Regression cases: `scripts/test-msg-merge.js` cases 8–10.

Two more rules keep that order under real turns:

- **Only persisted rows set the insertion point.** A client-only row, like a network-error card, stays seq-less in the *middle* of the transcript once later turns are persisted below it. The insertion scan skips seq-less rows. It places the new row before the first persisted row with a higher seq, otherwise right after the last persisted row. Before this, the scan stopped at the first seq-less row it met, so a new turn was spliced in above the error card and every turn after it: the answer showed above its question.
- **A row with no twin does not use up a twin's slot.** The trailing optimistic rows are matched to the batch by role, in order, and tracked by object reference. A tool call/result row has no optimistic twin, so it no longer consumes the slot of the assistant answer that follows it. Before this, the answer's persisted copy was appended below its optimistic copy (a duplicate, out of order) whenever the texts differed even slightly.

Regression cases: `scripts/test-msg-merge.js` cases 9b–9d.

## Older agent rows

Opening a chat whose delegations are older than the newest page fetches `GET /api/chats/:id/agent-rows` for the agent network dock. Its reply is a bounded **projection**, not a transcript page: at most 500 delegations (newest below the loaded page), and a large `result.chat` body — the child's whole conversation, up to 34.5 MB on a real row — is reduced in SQLite to the fields the dock reads. One chat's reply went from **45 MB and ~300 ms to 33 KB**, with every node, status and answer intact. See [Agent network](./agent-network.md#older-delegations).

## Related

- [Chat storage](./chat-storage.md) — SQLite-backed messages.
- [Chat UI](./chat-ui.md) — the transcript shell.
- [Chat streaming performance](./chat-streaming-performance.md) — the per-token streaming hot path.
- [Chat backward pagination](./chat-backward-pagination.md) — windowed loading of long transcripts.
