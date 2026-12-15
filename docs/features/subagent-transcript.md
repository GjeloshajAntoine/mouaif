# Subagent transcript in the expanded tool card

## Overview

A `subagent` tool card keeps the delegated conversation in its expanded body. The nested transcript is rendered with the same rows, bubbles, role labels and colours as the main chat transcript, so a delegated run reads as a conversation instead of a separate widget.

## What the expanded card shows

| Nested turn | Rendered as |
| --- | --- |
| `system` | The **System prompt · N lines** card the main transcript uses for the active system prompt, initially expanded inside a delegation. Its role label names the agent the run dispatched (`Search`), or `agent` for a generic delegation. Expanding it wraps the prompt inside the card at the transcript's own width — see [Wrapping](#wrapping). |
| `user` | A user chat bubble, right-aligned, with the `user` role label. |
| `assistant` | An assistant chat bubble with markdown, labelled with the model that ran the delegated call. |
| `tool` | A compact nested tool row (verb label, one-line arguments, per-tool result summary, status dot, per-tool preview) — not a chat bubble, so the assistant→tool→assistant loop stays readable. |

**The prompt is available as soon as the authorized run starts**, before its first model request finishes. The expanded card shows the resolved system instructions (unfolded by default) and delegated task/context above the live activity. Returning tabs receive the same initial prompt through replay, and a transcript rebuild keeps it; there is no need to wait for the final answer.

While the run is in flight, answers and provider-exposed reasoning stream into assistant bubbles, with a new bubble after each tool round. The final transcript keeps those replies and Thinking sections in their original order, instead of merging all answers after the tools. Thinking sections fold like the main chat; reasoning-only turns remain visible.

## Live prompt delivery

Model-driven runs emit an initial `subagent_event` with `kind: "start"`,
`parentCallId` and `data: { chat, agent?, model }` after resolving the agent and
model overrides, before contacting the nested provider. The existing live
buffer replays it to returning tabs and prunes it when the parent tool result
is persisted. It does not create top-level system/user messages or extra
charges. The settled conversation replaces the initial section without
adding a second prompt.

Direct `@agent` calls use `POST /api/tools/subagent` with
`Accept: application/x-ndjson`. Each live line is
`{ type: "event", name, data }`; the final line is
`{ type: "result", result: <existing JSON response> }`. Callers without this
Accept header retain the existing JSON response. Pre-run validation failures
remain JSON. The UI accepts either response shape, so older servers still
work. Authorization is unchanged; disabled/denied calls do not dispatch the
prompt or contact the provider.

Run `npm run test:subagent-prompt` for the prompt regressions.
Regression checks: `scripts/test-default-subagent-stream.js`,
`scripts/test-subagent-start-http.js`, `scripts/test-agent-command-card.js`
and `scripts/test-subagent-transcript-parity.js`.

## Wrapping

The system prompt row is a shared component — `buildSystemPromptRow` renders both the top-level prompt card and the nested one inside an expanded subagent card — and its body is a `<pre class="chat-msg__system-body">` that wraps with `white-space: pre-wrap`.

The prompt is **plain text, not a fenced code block**: its own line breaks and blank lines survive, but a long line wraps instead of running off the card. On a phone this is the difference between reading the instructions the model was given and guessing at a clipped fragment of them — an unwrapped prompt renders as one ~2000 px line inside a horizontally scrolling box, and the sideways scroll is invisible.

The markdown renderer's code-block rule (`chat-markdown.css`, `… .chat-msg__body pre`) deliberately **excludes** `.chat-msg__system-body`. That rule sets `white-space: pre` and, at one point of extra specificity over the prompt's own rule in `chat-transcript.css`, used to win the cascade: the prompt lost its wrapping in both the top-level and the nested card. Fenced code blocks in assistant replies are unaffected — they keep `white-space: pre` and scroll horizontally, which is what a code block should do.

## Nested tool rows

A tool row inside the subagent card is rendered with the **same classes the main transcript's tool card head uses** — `.tool-card__name` for the verb label, `.tool-card__args` for the one-line arguments, `.tool-card__result-summary` for the collapsed summary and `.tool-card__pill` for the status dot. A delegated call therefore reads at the main card's type scale, casing, argument budget (220 characters) and dot size, instead of on a private style scale.

- **One row per call.** The live stream emits a `tool_call` and later its `tool_result`; the persisted nested chat stores them as two separate messages (an assistant turn carrying `tool_calls`, then a `role: "tool"` turn). Both paths render **one** row: the status dot flips from `running` to `ok` / `error` and the summary and preview fill in when the result lands.
- **Replay keeps failures visible.** When a saved turn has no separate success flag, the row checks the result for `ok: false`, an error, or a nonzero shell exit code. A command that exits with code 7 and no error message still gets an error dot and opens its output.
- **Rows sit next to the bubbles.** Tool rows are appended at the same level as the chat bubbles, which is where the live container puts them, so a call keeps its position when the run settles. If a subagent launches its own background child subagents while continuing to speak or run other tools, the running child subagent rows stay pinned at the bottom of the live container while running and return to their chronological slot when settled.
- **A running subagent card stays at the bottom of the main chat until done.** While a `subagent` call is in flight, its card stays pinned at the bottom of the chat transcript as the parent or sibling agents perform other work, then returns to its original chronological slot when its final result arrives.
- **A direct `@agent` dispatch settles into its own card.** The `@<agent> <task>` composer command opens the top-level `subagent` card before the server has answered, so it is keyed with a placeholder id; once `POST /api/tools/subagent` returns the id it actually minted, the card is re-keyed to it before the result is appended. Both sides then agree on `data-tool-id` and the one card flips from `running` to `ok` / `error` in place, instead of leaving a stranded **Subagent is working…** card beside a duplicate result card. A request that fails outright has no id to adopt, so the placeholder card is retired.
- **No empty assistant bubble.** An assistant turn that only asked for tools carries no text of its own; it renders as its tool rows, matching the main transcript, which skips empty assistant turns.
- **Rows fold.** Each nested row has its own chevron, a real `<button>` with `aria-expanded`. The result preview is hidden until the row is opened, so a run that read five files lists five compact rows (label, arguments, summary, status dot) instead of pasting five files into the nested transcript. Tap the chevron, or anywhere on the row line, to open or fold it; taps inside the revealed output don't fold it, so you can select text.
- **Relations live in one place.** Cards no longer draw their own orchestration diagram. Who delegated to whom, and what the agents sent each other, is shown once for the whole chat in the [agent network](agent-network.md) at the top of the transcript.
- **Same policy as a top-level card.** A clean result is folded, a failed one opens so the error is visible, and a nested shell command that is still streaming opens on its first output chunk so you can watch it run, then folds when it succeeds. Once you have tapped a row, your choice wins over all of these defaults, including when the settled render replaces the live rows and when the transcript is rebuilt: the choice is carried over by the nested call id within that delegation (`scripts/test-subagent-transcript-parity.js`). If the transcript is stored separately, the card keeps those choices until the rows load, including after a retry (`scripts/test-subagent-chat-lazy-ui.js`).

## Progress inside a delegated run

When the subagent calls `report_progress`, or moves a `task` forward, its progress is shown **on that call's nested row** inside the subagent card:

- The row head reads `report_progress · <title> · <percent>` (`completed` / `failed · N%` once the call finishes).
- A progress bar, the percentage and the optional message sit on their own line under the row head. They stay visible when the row is folded, because the level is what the row is about. The fold only hides the raw result payload.
- **Live:** the server forwards the nested `progress_update` frame with `parentCallId` (the subagent call's id). The chat UI finds the nested row by the frame's `callId` (or, if there is none, uses the newest row in that card) and updates its bar in place. No separate progress card is added to the bottom of the transcript.
- **Settled:** the rebuilt card reads the level from the nested tool result, so the bar is still there after the run ends and after a reload.

A top-level `report_progress` call (not inside a subagent) still gets its own progress card, as described in [`report_progress` tool](progress-tool.md). Push notifications for nested progress are the same as before.

```json
{ "callId": "call_nested", "parentCallId": "call_parent", "title": "Build", "current": 4, "total": 8, "status": "running", "message": "" }
```

Regression test: `scripts/test-subagent-nested-progress.js`.

## When a delegated run fails

A failed delegation says why, in place, and offers to run it again.

- **Live.** The nested `error` event is forwarded as a `subagent_event` with `kind: "error"` and appended to the live card body as a `.tool-card__subagent-error` line (`role="alert"`, `textContent` only — provider error bodies may contain markup). It carries no Retry button, because the run may still retry on its own.
- **Settled.** `renderSubagentChat` draws the same line after whatever the run got through, from `result.error.code` / `.message`. Aborts (`EABORTED`) are the user's own Stop and draw nothing.
- **Retry.** The settled line gets a **Retry** button when the call carried a task. It does not resume the run — its turn has ended — it sends a follow-up that names the same task, `context` and `agent`, so the model can re-delegate it as it was. The click dispatches `mouaif:subagent-retry` on the transcript; `useChatState` listens once and sends it as an ordinary turn.
- **A bar at the bottom of the chat.** `SubagentRetryDock` reads the transcript DOM (not `state.messages`) for top-level subagent cards after the last top-level user message whose settled body carries a Retry. It shows `⚠ Subagent failed: <reason>` with **Show** (scrolls to the card through the transcript's own jump, which also pages in older history) and **Retry** — or **Retry all**, which sends one follow-up listing every failed delegation of the turn. Sending any message clears the bar.
- **One automatic retry upstream.** A subagent has no retry button of its own in the tool loop, so a transient failure that happened **before any output streamed** (`ENETWORK`, or `EUPSTREAM` with 429/5xx; the error carries `beforeStream`) is retried once after 2 s by `streamChatInScope`. A retry cannot duplicate output because nothing was forwarded yet, and an aborted turn is never retried. This applies to nested runs only.
- **The parent model is told what it can do.** A failed nested result reaches the parent with an added `error.hint`: for `ETRUNCATED` it says to call `subagent` again with a smaller task, otherwise that the partial work is in `chat` and it may delegate again or continue without it.

## Naming the agent

A delegated run names the agent it dispatched, in two places:

- a `.tool-card__agent` chip in the card head, beside the generic `Subagent` label;
- the role label of the nested system row.

The name comes from the `subagent` call's `agent` argument, which the server echoes back on the result as `result.agent`. It has to ride the result payload: the nested transcript does not contain it (an agent's system message is its instructions, not its name), so without it a `@reviewer` dispatch and a model-driven generic delegation render identically. A run with no `agent` argument shows no chip and labels its system row `agent`.

## What the run costs

A subagent bills its own upstream calls, and the server streams that increment
with every nested round as a `usage_update` event tagged
`{ source: 'subagent', callId }`. The chat-wide **Total** pill has always grown
from those frames, but the card that owned the work showed nothing — a user
watching a long delegated run could see the chat total move without any way to
tell which run was spending.

The card head now carries the running cost of **that** run, as a
`.tool-card__cost` label between the task summary and the status dot:

```text
Subagent   research the pricing table   $0.0042   ●
```

- **Live.** Every `usage_update` for the parent call id re-reads the card's
  running figure and adds the frame's increment, so the number climbs as the
  run works through its rounds.
- **Settled.** When the run returns, the result's own resolved price
  (`result.totalCost`, falling back to `result.providerCost`) replaces the
  running figure, and `renderSubagentChat` re-draws it on the new head. Failed
  runs also keep their model, usage and the known cost of completed rounds.
- **Across renders.** The figure is held on the card element
  (`card._subagentCost`) and re-applied whenever the head is rebuilt, so it
  survives the live→settled re-render and a full transcript rebuild instead of
  vanishing exactly when the run ends. Returning tabs receive an absolute
  cost snapshot through buffered `subagent_event` frames; replaying it is
  idempotent and does not add to the chat bill.
- **Unknown stays unknown.** A run whose price could not be resolved draws no
  label at all, rather than a confident `$0.00` — the same rule the per-turn
  meta line follows. A price that really is zero (`$0.00`) is shown.

The chat-wide **Total** is unchanged: the card label is a second view of the
same numbers, never an extra charge. See
[Usage metrics](usage-metrics.md#subagents-are-included-and-billed-as-they-run).

Regression tests: `scripts/test-subagent-card-cost.js` and
`scripts/test-subagent-live-cost.js`. For a real-browser check, run
`node scripts/test-subagent-transcript-ui.mjs` and open the printed local URL
at 360–430 px wide; **Settle fixture** exercises the live-to-final transition.

## Usage

1. Enable the **Subagent** tool for the project in Settings → Project and approve a delegation (or use an `@agent` mention in the composer).
2. Tap the `Subagent` card head to read the delegated conversation under it. The card starts collapsed like every other tool card; `is-expanded` is authoritative, so a collapsed card really hides its transcript.
3. Read the delegated conversation top to bottom: the subagent's prompt (already expanded — see below), the delegated task, its tool calls, and its final answer.
4. To see which agent ran, read the chip in the head or the nested system row's role label.

## Mockup layout

The header matches the subagent mockup: chevron, `Subagent`, agent chip,
compact task preview, cost and status share one line. Long agent/task previews
ellipsize to keep the cost and status visible on phones. The full agent name
and task are readable in the nested system/user rows, without a hover tooltip.
The header is the same height as every other tool card head.

The expanded conversation panel is **bounded to 60% of the viewport height**
and scrolls its own content past that. Before, the panel grew without limit:
a delegated run with twenty tool rounds produced a card taller than the
screen, so the rest of the chat (and the head of the card itself) was pushed
out of reach and there was no way back except scrolling the whole transcript
past a single message. The cap is generous enough that a typical run still
fits whole, and past it the panel becomes a window onto the run. The nested
system prompt is a `<pre>` that carries its own `50dvh` scroller in the
top-level transcript (`.chat-msg--system .chat-msg__system-body` in
`frontend/src/chat-transcript.css`); inside a subagent card that cap is
removed, because a second scroll box nested in the panel's own swallowed the
swipe — a drag started on the prompt moved the prompt and never reached the
turns below it. Reaching the end of the run chains the swipe into the main
transcript rather than trapping it.

Nested message rows use the panel's full width, with user bubbles on the
right and assistant bubbles on the left; short replies no longer collapse
into narrow text columns. Tool previews keep their independent fold controls.

Regression checks: `scripts/test-subagent-head-wrap.js` and
`scripts/test-subagent-transcript-ui.mjs`.

## Expand and collapse

- **Cards start collapsed.** A running or settled `subagent` card shows only its head (agent, task, cost, status dot), the same height as any other tool card. A failed run opens itself so the error is visible.
- **The body is still built up front.** The live body is created while the run is in flight and the settled transcript is built on first paint (not lazily), so a tap opens it instantly with the activity already there.
- **The nested system prompt starts expanded.** A delegated run shows the exact instructions it ran on — the thing you read when auditing a delegation — and folds with a tap. The **top-level** prompt card keeps its collapsed default, where a long prompt would push the first turn off-screen.
- **Collapsing works.** `is-expanded` is the single source of truth for a subagent card's body visibility, exactly as for every other card. Tapping the header collapses the card and hides the transcript; tapping again re-expands it.
- **The user's choice wins.** The header tap records `card._userCollapsed`, and both the settle path and the rebuild path honor it, so a card the user opened stays open, and one they closed does not pop back open, when its result lands or when the transcript reconciles.
- **Nested tool rows still start folded.** A settled row hides its result preview behind its own chevron (a failed row opens itself), and the user's per-row choice survives the settle and a rebuild. See [Nested tool rows](#nested-tool-rows).

## Related

- [Agents](agents.md)
- [At-mention](at-mention.md)
- [Chat UI](chat-ui.md)
- [Live tool preview](live-tool-preview.md)
- [Tool popup](tool-popup.md)
