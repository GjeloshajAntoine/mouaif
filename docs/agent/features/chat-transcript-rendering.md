# Chat transcript rendering — implementation notes

> Agent-facing reference for [`docs/features/chat-transcript-rendering.md`](../../features/chat-transcript-rendering.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

A re-created element replays its CSS entry animation, and `.chat-msg` animates from `opacity: 0` (see `frontend/src/chat-transcript.css`). The transcript used to be rebuilt by removing every child and drawing it again from `state.messages`, so each pass restarted that animation even when nothing had changed — on an empty chat the system-prompt row was torn down and rebuilt on every reconcile tick. Reconciliation fixes the cause instead of suppressing the animation: an unchanged row is reused, so there is nothing left to animate.

Each message row carries a stable key, computed by `transcriptRowKey(m)` in `frontend/src/components/chat/transcript.js`:

| Row | Key |
| --- | --- |
| Row with a `clientId` | `cid:<clientId>` — the same key before and after the row is saved, so the node is reused (see [chat-client-row-ids.md](./chat-client-row-ids.md)) |
| Persisted row | `seq:<n>` — the message store is append-only, so a given seq never changes |
| Tool call / result | `tool:<toolCallId>:<phase>` — a call and its result are two messages but two distinct rows |
| Optimistic or live row | object identity from a `WeakMap`, which survives a merge because untouched rows keep their reference |

`reconcileTranscriptRows(state, refs, order)` walks the renderable messages in display order while holding a cursor at the position the next row must occupy. A reused row already sitting at the cursor is left untouched; a row that is missing is built, and its new node is read from `refs._lastInsertedRow` (every builder inserts through `transcriptInsert`, which records the node it placed; `renderMessageRow` clears it first, so a builder that inserts nothing cannot leave a stale node for `stampLastTranscriptRow` to restamp). The built node is then moved to the cursor. Only rows that no message placed this pass are removed.

The new node used to be found by diffing the child list for a message row **without** a `_rowKey`. `renderMessageRow` stamps the key itself, so that search never matched: the row stayed wherever the builder appended it — the bottom — and was never moved to its cursor. On resume, a tool call/result pair spliced in before an answer already on screen was therefore drawn **below** that answer, and the next pass moved the answer instead (two mutations on a pass that should be a no-op).

Tool rows are resolved through their card, not their row key. A call and its result are two messages but **one** card, and a card the live stream drew carries no row key at all, so keying by row either missed the card (building or culling the wrong node) or had the result row drag the card below later calls. The reconciler looks the card up with `findToolCard(refs, toolCallId)`, builds it only when it is missing, turns a waiting call card into its result in place when the result row arrives, and places the card at the first row (the call) that reaches it; a `placed` set keeps the result row from moving it again. Duplicate keys — the leftover of an overlapping pass — collapse to the first node.

Header cards are gated the same way. `headerSignatures(state, empty)` reduces the inputs of the four cards above the messages (system prompt, tools, agent files, skills) plus the setup control to a signature string each, and `syncHeaderCards` rebuilds a card only when its signature moved or its node is missing. The empty-state block is kept as a node rather than rebuilt while the chat stays empty.

### The header block has one fixed order

The header block is laid out as

```text
[setup] [system prompt] [tools] [agent files] [skills] [empty state]
```

always above the message rows and any standing overlay card. That order used to be an accident of mount timing, because each card mounter located its own slot by looking up a sibling anchor — "insert after the system-prompt row, else before the empty state, else `appendChild()`". Every one of those anchors can legitimately be absent (the system-prompt row is removed and re-inserted on every prompt refresh; the empty-state block leaves with the first message), and the `appendChild()` fallback dropped the card **below the conversation** — the prompt and tool toggles appearing in the middle of the transcript.

`frontend/src/components/chat/headerCards.js` owns the block's order:

| Export | Purpose |
| --- | --- |
| `headerCardIndex(el)` | Slot of a mounted header card, or `-1` for a message row, tool card, overlay card, or padding |
| `isHeaderCardNode(el)` | `headerCardIndex(el) !== -1` — used by the transcript to classify nodes |
| `placeHeaderCard(el, card, index)` | Put a card in its slot in one mutation: before the first child that is not a header card, or is a header card from a later slot |
| `orderHeaderCards(refs)` | Invariant pass that re-slots every mounted header card |

`placeHeaderCard` computes its reference node from slot indices rather than from an anchor lookup, so **no anchor is required**: with every other card absent it still inserts above the message rows. A card already sitting in its slot is not moved — moving a node replays its CSS entry animation, so a settled pass must perform no mutation. `orderHeaderCards` runs at the end of `syncHeaderCards`, which makes the final order independent of which mounters ran.

The system-prompt row is the one header card that is also a `.chat-msg` bubble. `isMessageRowNode` excludes it via `isHeaderCardNode`, because otherwise the reconciler treated it as an unkeyed message row: it parked its row cursor on it and inserted the real messages **above** the header block, and it culled the row on the next pass whenever the row was no longer the first child. `findTranscriptContentStart` uses the same classification, so the pagination prepend and the mounters cannot drift apart.

`scripts/test-transcript-header-order.js` pins all of it — slot placement with every anchor absent, the no-op settled pass, the repair of a mis-ordered block, and the reconciler keeping messages below the header block.

Other rules the pass preserves:

- Authorization and `ask_user` overlay cards are not message rows. They are mounted beside the transcript while a run is parked, they carry `data-auth-call-id`, and the reconciler never matches, moves, or removes them.
- A pass for a different chat must not reconcile against the rows of the chat the user just left, since equal seqs would key onto the wrong nodes. `chatTranscriptKey(state)` (project dir + chat id) detects the switch and resets the row block, the card signatures, and the per-chat group-expansion memory.
- A long transcript still renders progressively, because a first paint that blocks on a full markdown build is worse than an animation. The chunked pass runs only when no message rows are mounted yet; rows already on screen are reused and only the not-yet-reached rows are created.
- An empty chat creates no rows, so an idle pass leaves the scroll position alone instead of re-pinning it.

### Tail sync picks the right DOM path

The catch-up sync ([live events](live-events.md)) and the dropped-stream recovery both fold the server's newest rows into `state.messages` with `mergeServerRows` and then update the DOM. The cheap path, `syncTranscriptAppend(state, refs, prevLen)`, renders only `messages[prevLen…]` and appends it — correct only for a **pure append**, where every prior row is still at its old index by reference *and* the old array ended on a persisted row. But `mergeServerRows` also replaces a seq-less optimistic twin (the just-sent user bubble, the live assistant segment) in place and splices a late-arriving persisted row (a tool call/result pair, which never has an optimistic twin) in **before** the retained optimistic tail. Those moves shift the indices, so appending the tail repaints a row already on screen (a visible duplicate) or drops a mid-inserted row at the bottom (wrong order).

`applyTailSync` (in `stream.js`) asks `tailSyncDomAction(prev, merged)` (in `msgMerge.js`) which path to take:

| Action | When | DOM path |
| --- | --- | --- |
| `'noop'` | Same reference, or same length with an identical prefix | nothing |
| `'append'` | Prefix intact **and** the old array ended on a persisted row | `syncTranscriptAppend` — render `messages[prevLen…]` |
| `'reconcile'` | Anything else that grew or rewrote the array | `state._reconcileTranscript()` → `reconcileTranscript` |

A tail sync is always the same chat, and `mergeServerRows` only ever **adds** rows or replaces a seq-**less** optimistic twin in place — it never removes or edits a persisted row. So every persisted row already on screen is still in `merged` under the same key and `reconcileTranscriptRows` reuses it untouched; only the optimistic tail (which the DOM renders from the live stream, not from `state.messages`) changes identity. `reconcileTranscript` exists so that path does not have to pay for a full `renderTranscript`: it does **not** snapshot/restore the expanded state of every tool card, does **not** re-validate the four header-card signatures, and does **not** re-check the chat identity — none of which can have changed when only the message tail grew.

That distinction is the resume fix. Returning to a running chat from another app makes exactly the `'reconcile'` shape (a tool/answer row with no optimistic twin lands after the live reply). It used to route to the full `renderTranscript`, which — on the first frame back — re-walked every tool card twice (`snapshotExpandedState` + `restoreExpandedState`) and rebuilt header cards, for a transcript whose nodes the reconciliation was about to reuse anyway. Routing it to `reconcileTranscript` makes the return one keyed walk of the rows.

`reconcileTranscript` still falls back to `renderTranscript` in two cases, because the incremental pass cannot paint them correctly: **no message rows are mounted yet** (the reconciler would build the whole transcript in one blocking pass instead of the latest-first tail paint), or **a chunked backfill is mid-flight** (`refs._pendingTranscriptChunk` — it owns the scroll and is inserting above its anchor). It follows new content exactly like the append path: `afterTranscriptAppend` runs only when the pass actually built or removed a row, so a no-op tick leaves the reading position alone.

`scripts/test-msg-merge.js` covers the `tailSyncDomAction` decision (both `'append'` and `'reconcile'` shapes, plus the equal-length in-place replace), and `scripts/test-transcript-header-order.js` covers `reconcileTranscript` itself — a settled pass performs no DOM mutation, a new tail row is placed without touching the rows around it, and a transcript with no rows yet falls back to the full render. The same file pins row order: a spliced tool pair lands between its question and its answer (and a second pass is a no-op), parallel calls keep their call order, and a live-streamed tool card is adopted rather than culled.

Any test that slices `applyTailSync` out of `stream.js` and runs it in a `vm` must supply `tailSyncDomAction` alongside `mergeServerRows` and `nextServerMessageIndex`, because the slice references the helpers the module imports rather than re-declaring them. `scripts/test-chat-cost-summary.js` did not, so its tail-sync case threw before it could assert the rebased cost; it now injects the classifier and pins both branches — the reconcile pass for a replaced optimistic twin, the cheap append for a genuine one.

The file-order tests drive this module in a `vm` context with a minimal element stub, so the reconciler reads `className` as a string rather than through `classList`, and those harnesses must expose `WeakMap` alongside the other globals they provide. `headerCards.js` is deliberately import-free for the same reason: a harness can load it standalone, or inject its exports into the `transcript.js` context.

### Tool-card index and args index

A redraw resolved every tool card with `querySelector('[data-tool-id="…"]')` — which walks the transcript subtree — and recovered every result row's call arguments with a linear scan of `state.messages`. Both ran once per row, so a tool-heavy chat cost O((N+R)·N) per pass and got sharply worse as the chat grew.

`_cardIndexes` (a `WeakMap` keyed by the transcript element) holds two indexes, so they are created with the transcript and collected with it:

- `cards` — `tool id -> card element`. Written by `indexToolCard`, which every site that assigns `dataset.toolId` now calls (the call card, the freshly created result card, and `rekeyToolCard` for the direct `@agent` dispatch whose id only exists once the server answers). Read by `findToolCard`. A detached entry is deleted on read rather than returned, which matches what `querySelector` did — it only ever found live nodes — so the index cannot resurrect a card a rebuild removed. `rekeyToolCard` also deletes the card's previous entry, so a stale placeholder id cannot resolve to a card now keyed by something else.
- `args` — `toolCallId -> the call row's args`, built by `toolCallArgsIndex` once per `state.messages` array revision. The array identity is the cache key because every mutation path replaces the array (`concat`, `mergeServerRows`), so a new identity always means a rebuild. It is used by `toolCallArgsFor`, which the result path calls for every result row.

`findToolCard` keeps the original query as a fallback on an index miss, and `toolCallArgsFor` returns the indexed entry only — a miss means the arguments are absent, which is the same answer the old scan gave for a row with no matching call. A miss therefore costs at most the old lookup, never a wrong result.

On a chat switch, `renderTranscript` clears the card index along with the rows it indexed (the `refs._transcriptKey !== key` branch).

`scripts/test-chat-card-index.js` counts DOM queries against a stub transcript: repeat lookups must perform no query, a removed card must not be returned, re-keying must move the entry, the args index must rebuild on a new array identity and be reused otherwise, and 2000 lookups over a 400-call transcript must stay fast.
### Progress and local-error stability

Top-level progress cards use `data-tool-id` and `data-progress-id` with the same call id. `report_progress` calls and successful results share the progress builder, while a task update upgrades its existing call card in place. The reconciler therefore keeps one card in the call's conversation slot instead of culling a detached, unkeyed progress notification. Saved results restore the bar when reopening the chat, including result-first backfill; new cards insert through `transcriptInsert` so the backfill anchor is respected. `progressLevelOf` normalizes percentages for both top-level and nested bars.

`appendErrorCard` normalizes local failure content to the same `⚠` marker used by persisted failures. Without it, rebuilding the local row classified it as a normal system message and lost its Retry action. An unchanged reconcile keeps the mounted error, Retry button, and progress nodes without mutation.

The isolated browser regression checks live/replayed progress, task updates, result-first backfill, local-error Retry restoration, node identity, and conversation order at 360, 390, and 430 px:

```bash
node scripts/test-chat-element-stability.mjs
```

### Off-screen row skipping

`frontend/src/chat-transcript.css` applies `content-visibility: auto` with `contain-intrinsic-size: auto 120px` to the transcript's message rows and tool cards. After every older page has loaded the whole chat stays in the DOM, so a long transcript otherwise lays out and paints hundreds of off-screen rows; this lets the browser skip them, and the intrinsic size keeps the scrollbar geometry stable instead of collapsing skipped rows to zero. This is the first layer; windowing (below) is the second.

The rule is wrapped in `@supports (overflow-anchor: auto)`. A skipped row reports the placeholder until it first renders, then snaps to its real height; above the viewport that shift is cancelled only by CSS scroll anchoring, which WebKit lacks. On Safari/iOS the unguarded rule made nearly every step of a scroll up through fresh history jump by up to a row's height (measured in the pagination fixture with `overflow-anchor: none`: 318 of 332 steps jumped, max 199 px; 0 with the rule off).

Two selectors are excluded on purpose:

- `[data-live="1"]` — the streaming assistant row grows every frame and must stay laid out.
- `[data-auth-call-id]`, `[data-mcp-app-card]`, and `.tool-card--subagent.tool-card--call` — bottom-pinned overlay prompts, interactive MCP App cards, and running subagent cards stay laid out at the bottom of the transcript.

### Windowing

`frontend/src/components/chat/windowing.js` takes far-off-screen rows' subtrees out of the DOM. `content-visibility` skips paint, but every row still holds its full subtree; on a long chat that is most of the page's nodes. The shared `frontend/src/virtual-list.js` does not fit here (fixed item height, absolutely positioned recycled nodes), because transcript rows have variable height, are built and keyed by the reconciler, and are looked up as elements by the stream, the card index, scroll nav and jump-to-run.

So the row element always stays in place, with its key, classes and `data-*` attributes, and only its children move into a detached fragment. An `IntersectionObserver` rooted on the transcript (margin: two viewports above and below) hibernates a row when it leaves that band and wakes it when it re-enters. The row is pinned to its measured border-box height (`data-hibernated`, `box-sizing: border-box`), so hibernating never moves the scrollbar. A `MutationObserver` on the transcript's child list picks up rows the reconciler adds or removes, so no builder knows about windowing.

The pinned height is a measurement, not the observer entry's box. A row the browser is skipping for `content-visibility: auto` reports `contain-intrinsic-size` — the stylesheet's 120px base placeholder — instead of its own height, so believing `entry.boundingClientRect` was not geometry-neutral at all: a 40px one-line reply that went off-screen grew to 120px in the scroller, and a 900px answer shrank to 120px. The result, measured in Chrome on a 120-row chat whose rows total 92k px, was a `scrollHeight` of 23k px that moved by thousands of pixels as rows crossed the skip boundary, and content under the reader shifting by up to 3915 px. So every observed row is measured once per observer batch with the skipping turned off for a single layout pass (`measureRows`, one flush for the whole batch), and that height is also published as the row's own `contain-intrinsic-size` (`publishIntrinsicSize`). Skipped rows then report their real height: the same chat keeps a `scrollHeight` of ~92.4k px and moves under the reader by 0 px. A hibernated row is never re-measured — that would only pick up the `overflow: hidden` box its hibernated style gives it — so the value follows a real change such as expanding a tool card while the row is on screen.

Code that reaches inside a row wakes it first through `row._wake()` (a property, not an import, because the vm test harnesses strip imports): `findToolCard`, the expanded-state snapshot/restore, `alignRowToTop` (jump and nav), the prompt-hook context, and the segment-meta update after a stream ends.

Never hibernated: live rows, pending tool calls, subagent, MCP-app, progress, authorization, `ask_user` and extension-renderer cards, header cards, rows holding an iframe, media or canvas (they would reload or stop), rows holding focus, and the newest four rows.

Trade-off: browser find-in-page does not see hibernated text.
