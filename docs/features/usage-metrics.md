# Usage metrics — cost and live token speed in the chat

## Overview

Long-prompt pricing applies separately to each request, not to the combined token count across tool rounds.

Every chat turn reports a `usage` block (`{ promptTokens, completionTokens }`) when the upstream finishes streaming. The chat UI turns that block into a per-message **cost** (in USD) and a **live tokens/s** counter that ticks under each user turn as the assistant's tokens stream in. Pricing comes from a per-model `pricing` map so the user can override defaults for any model they configure; sensible defaults are bundled for the providers the AI client ships with.

## Usage

### Context window

When the provider reports the model's context window, the `context` token shows how much of it the turn consumed, and the chat header's **Context** pill shows the latest prompt size:

```text
context 14.8K/200K (7%)
```

The window is read from the provider's own catalog under whichever name it uses — OpenAI-shaped hosts report `context_window`, **OpenRouter** reports `context_length` (with `top_provider.context_length` as a fallback), and **Mistral** reports `max_context_length`. A provider that reports no window (Ollama's `/api/tags`, a project model with no `contextWindow`) yields no window rather than a guess, so the line simply reads `context 14.8K`.

Only `context_window` used to be read, which silently dropped the window for OpenRouter and Mistral entirely — the fraction and the percentage never appeared on those connections.

### What the user sees

For every assistant message in the chat, the UI renders a small status line directly below the reply:

```text
gpt-4o-mini  •  context 243  •  output 118  •  cost $0.00012  •  37 tok/s
```

- `gpt-4o-mini` — the model the user picked for the turn.
- `context` / `output` — the prompt and completion token counts (the same numbers the upstream reported).
- `cache 1.2K read · 800 written` — *Anthropic only, shown only when present:* the prompt-cache tokens served from cache and written into cache for the turn.
- `cost $0.00012` — the cost for this turn, formatted with 2–5 fractional digits and the user's locale decimal separator.
- `37 tok/s` — completion tokens per second for that reply, averaged over its own streaming window. On a tool turn, every reply segment (the text before each tool call, and the final answer) shows its own speed.

The `tok/s` line updates **live** as the assistant's deltas arrive: it appears once the reply has streamed for a quarter of a second, follows the throughput as tokens flow, and freezes on the final value when `done` is received. The speed is saved with each message, so a reopened chat shows the same value. If the stream ends in `error` (e.g. `EUPSTREAM`, `EABORTED`, `EENETWORK`), the counter freezes at the last value and the cost line shows `--`.

### Per-model pricing

Pricing is an opt-in addition to the existing model record, so existing projects keep working without any change:

```jsonc
// <projectDir>/.mouaif.json
{
  "models": [
    {
      "id": "gpt-4o-mini",
      "provider": "openai-compatible",
      "label": "GPT-4o mini",
      "contextWindow": 128000,
      "pricing": {               // NEW (all fields optional)
        "inputPer1K":  0.00015,   // USD per 1 000 prompt tokens
        "outputPer1K": 0.00060,   // USD per 1 000 completion tokens
        "cacheReadFactor": 0.10,  // optional: prompt-cache read multiplier (default 0.10; built-in prices carry their model's own)
        "cacheWriteFactor": 1.25  // optional: prompt-cache write multiplier (default 1.25)
      }
    }
  ]
}
```

A chat with no `pricing` block falls back to the **app-level default** (`settings.app.modelPricing[<modelId>]`), which in turn falls back to a small built-in table for well-known model ids. The built-in table is best-effort and intentionally not exhaustive — the moment a model id is unknown, the cost line renders `--` and the token/s line keeps working.

The app-level table is editable through the existing Settings UI so a user can lock in a price without editing JSON:

```jsonc
// ~/.mouaif/store.sqlite  (settings.app.modelPricing)
{
  "gpt-4o-mini":        { "inputPer1K": 0.00015, "outputPer1K": 0.00060 },
  "claude-3-5-sonnet":  { "inputPer1K": 0.00300, "outputPer1K": 0.01500 }
}
```

## Account balance

Next to **Context** and **Total**, the chat header shows a third chip — **Balance** — with the credit your provider account has left:

```text
Context 14.8K   Total $0.08306   Balance $12.41
```

Two shapes are possible: a money balance (`Balance $12.41`) and, where the provider has no dollar balance, the ChatGPT plan's used share of its rate-limit windows (`Codex Pro 7d 85%`). The chip is never a link.

- If your connection is **OpenRouter**, the balance is the remaining credit of the key you stored, read live from OpenRouter.
- If your connection is **OpenAI compatible** against OpenAI itself, the balance comes from the OpenAI dashboard billing routes: prepaid credit when the account has any, otherwise the account's spending limit minus what it has used.
- If your connection is **DeepSeek**, the balance comes from its own `GET /user/balance` route.
- If your connection is **Mistral**, the balance comes from the Admin API: `GET /v1/admin/spend-limit`, reported as the monthly limit minus usage. That route requires an **Admin-scoped** key created in the Mistral Backoffice — a standard workspace key is rejected, so no chip is shown. The key is sent under both header names (`x-api-key` and `Authorization: Bearer`) because Mistral's own documentation disagrees: the prose guide specifies `x-api-key` while the OpenAPI scheme declares a bearer token. A request carries whichever one the deployment reads.
- For **ChatGPT (Codex)**, the compact chip shows the plan and the used percentage of each available main rate-limit window. The official Sign in with ChatGPT token is rejected by the usage route, so the numbers come from the host's **preserved legacy Codex sign-in** (the retired device-flow session), which is renewed transparently when it expires and never used for inference. Without that legacy session the chip is hidden rather than showing a guessed percentage or a link. See [OpenAI Codex](./codex.md).
- **Groq publishes no balance API**, so it shows no chip. Mistral and Groq used to be asked the OpenAI dashboard routes, which neither host serves (both answer 404 for those paths *and* for a bogus path), so those requests could never succeed and the chip never appeared.
- **Native CLI connections show no balance chip.** Claude Code, Codex CLI, Gemini CLI and Copilot CLI own their sign-in and billing, and mouaif has no verified remaining-credit API for those connections. Token counts, Claude Code's per-run API-price estimate, premium-request counts and spending ceilings are not a remaining balance, so none is presented as one. Check the CLI's own usage or account page instead.
- Every other provider, a local OpenAI-compatible server with no key, and a key without billing access simply show no chip. Nothing is guessed, so a chip that is there is a real number.

The chip is informational: it refreshes when a chat opens and when you switch model or provider, so a long-open chat may show a slightly stale figure.

## Behavior

- **Live counter, single turn.** The token/s counter only ticks for the turn that is currently streaming. When a new turn starts, it resets and follows the new assistant deltas.
- **Counter formula.** `tok/s = completionTokens / streamingMs`, measured **per round**. The window starts on the first upstream delta of a round — text, reasoning, a tool-call argument, or an Anthropic content block opening — and stops when the round's usage is reported at its end. The round reader in `src/ai-stream.js` measures it and reports it on the round's usage snapshot, because it sees deltas the chat handler does not: OpenRouter text is buffered until the round ends, and tool arguments or redacted thinking emit no chat event. (The handler keeps its own first-delta window only as a fallback for a round without a snapshot.) Tool runs between rounds are never counted as streaming time, and each round's window is paired only with that round's own `completionTokens` — never the turn total.
- **Hidden reasoning is left out.** Some models count reasoning tokens in `completionTokens` without streaming any reasoning text (OpenAI reasoning models, Gemini without thought summaries). Those tokens were generated before the window opened, so when a round reports reasoning tokens (`completion_tokens_details.reasoning_tokens`, `output_tokens_details.reasoning_tokens`, Gemini `thoughtsTokenCount`) but streamed no reasoning delta, they are saved as `usage.hiddenReasoningTokens` and the rate is `(completionTokens − hiddenReasoningTokens) / streamingMs`. The `output` item still shows the full count.
- **Minimum window.** A window shorter than 250 ms (`MIN_RATE_WINDOW_MS` in `frontend/src/usage.js`) gives no rate: a reply that arrives in one or two chunks would otherwise divide its tokens by a few milliseconds. The `tok/s` item is then left off the line; `streamingMs` is still saved. Thinking deltas feed the counter for the same reason the window spans them: upstream `completionTokens` include thinking tokens, so dividing them by the answer-only window would over-report tok/s by the think/answer ratio on reasoning-heavy turns.
- **Heuristic while streaming, authoritative on `done`.** While the turn is in flight the counter estimates ~4 characters per token from the streamed deltas (message + reasoning). When the upstream reports its real `completionTokens` on `done`, that count replaces the estimate over the same window — the line snaps to the exact average (including thinking tokens) immediately.
- **Currency is USD only.** The model pricing block is denominated in USD. The format layer respects the user's locale decimal separator; the currency symbol stays `$`. A future `currency` field on the model record could add multi-currency support without breaking the existing shape.
- **Persisted with the message.** Each assistant row (tool-round segments and the final message) stores its round's `streamingMs` next to its `usage`, so the saved speed is `(usage.completionTokens − usage.hiddenReasoningTokens) / streamingMs`. The `assistant_turn_end` and `done` SSE frames carry the same `streamingMs`; `done` also carries `roundCompletionTokens` and `roundHiddenReasoningTokens` (the final round's output) because its `usage` is the turn total. A final row whose round reported no usage of its own saves no `streamingMs`, since its `usage` is then the turn total. A stopped or failed reply saves its window when the round's usage had already arrived.
- **Usage block.** The full `usage` object returned by the AI client is stored on the assistant message record and is also written to the [trace file](./trace.md) as a `done` event. Re-opening a chat shows the same numbers that were visible at the time the message was produced.
- **Tool-round segments partition the turn's cost — never double-counted.** On a multi-round tool turn, each intermediate assistant segment (persisted at `assistant_turn_end`) carries its own round's usage and cost. The final assistant message carries only the **remaining** cost: the sum of every round's real per-round cost minus what the segments already recorded. This matters twice over:
  - Segment completion tokens are not billed a second time inside the final message (they used to be — the final message previously priced the whole-turn aggregate).
  - Tool rounds where the model produced no assistant text (a pure tool-call round) still contribute their cost — it is folded into the final message's remainder instead of vanishing from the chat total.
  The final message's `usage` block shows its own round's token footprint; the turn aggregate (last-round prompt + all completions) still rides the SSE `done` event so the live "Context" pill in the chat header shows the full conversation footprint.
- **Subagents are included — and billed as they run.** When the model delegates work to the native `subagent` tool, the nested model call's cost is resolved with the subagent's own model and added to the parent chat turn's final remainder cost. This keeps the header, chat list, and project total aligned with provider billing even when the subagent uses a different model. The streaming layer emits a `usage_update` SSE event **for every nested round as it finishes** — `{ cost: { known, total, currency }, source: 'subagent', callId }` carrying that round's increment — so the header "Total" pill grows while the delegated run is still working instead of jumping when it returns, **and the subagent's own card draws the same figure on its head** (`$0.0042` between the task summary and the status dot) so the user can see which run is spending. See [Subagent transcript](subagent-transcript.md#what-the-run-costs). A subagent that itself uses tools (several billed upstream rounds) therefore updates several times. The nested run's completion adds only what the round reports did not cover, and the parent `done` event folds the total into the final segment's remainder; the client clears its running delta at that point, so nothing is double-counted on reload. The running delta stays in the Total through every head-summary rebuild while the turn is in flight. Tail syncs, reconcile ticks and transcript backfills read it from the active stream (`state._liveUsageInfo`, resolved by `resolveLiveInfo` in `frontend/src/components/chat/costSummary.js`), so the pill no longer dips back to the pre-subagent value between `usage_update` frames. A delegated run that fails mid-way keeps the cost of the rounds that already finished (those tokens were really billed and are already on screen) without being counted as a priced unit; if the parent turn itself later fails or aborts before `done`, any unpersisted parent and delegated round costs are attached to the partial assistant row (or added via `messages.addChatCost` when no partial text was streamed) so the persisted chat and project totals still reflect the billed rounds. A page that follows the run instead of owning it (a second tab, or the page you came back to) gets the turn's running subagent cost as one `live_cost` frame on the live stream (`{ delegated }`, the whole figure so far, buffered as a single latest value so a late joiner replays only the newest), so its Total grows too. A `background: true` subagent that keeps running after its turn ended is billed straight to the saved chat total (`messages.addChatCost`); that write sends a `chat_cost` notice on the app event stream, and the open page refetches the cost snapshot, so the Total keeps moving instead of waiting for a reload. Direct `@agent` runs are not streamed: they persist as assistant messages with the same usage/cost metadata and update the header Total immediately.
- **Prompt-cache tokens are priced at the discounted tiers across providers.** When the `usage` block carries `cacheReadTokens` / `cacheCreationTokens` (from Anthropic's `message_start`, OpenAI/Codex/OpenRouter/DeepSeek's `prompt_tokens_details.cached_tokens`, or Gemini's `cachedContentTokenCount`), `computeCost` charges the cached reads at the model's `cacheReadFactor` (default 10%) of the input rate, the cache writes at `cacheWriteFactor` (default 125%), and the remaining uncached prompt tokens at the full input rate — all multiplied by the model's own `inputPer1K`. The factors live on the pricing record so a model (or app-level override) can differ from the standard tiers. The `input` bucket stays the uncached portion so a `usage` block with no cache fields prices identically to before the feature. Gemini `thoughtsTokenCount` is also folded into `completionTokens` so thinking output is priced at the completion rate. See [prompt-caching.md](./prompt-caching.md).
- **Pricing is informational.** A wrong `pricing` entry causes a wrong number on the cost line; it does not affect what the upstream charges. The Settings UI surfaces a "verify with your provider's pricing page" hint on the pricing fields.
- **A model we offer is a model we can price.** The built-in table is best-effort, and an id nobody recognises legitimately renders `--`. But the two catalogs this repo *writes* — Anthropic's and GitHub Copilot's, whose providers expose no public list-models endpoint, so `src/ai-endpoints.js` hand-maintains them — are a different case: if we offer the row, the price is ours to know. That gap had opened once (`claude-sonnet-5`, `claude-opus-4.5` and both dated Claude 3.5 snapshots were offered with no entry), which is indistinguishable in the UI from a self-hosted model we cannot know. [scripts/test-model-pricing-coverage.js](../../scripts/test-model-pricing-coverage.js) now fails when a curated catalog id has no built-in price, and cross-checks that the bare and vendor-prefixed (`anthropic/<id>`) spellings resolve to the same number.
- **A catalog fixture is not a price list.** The OpenRouter catalog snapshot in `scripts/fixtures/` is a good source for *which ids exist*, and a poor one for *what they cost*: it had Haiku 4.5 at `$0.8/$4`, which is Haiku **3.5**'s rate, and the built-in table had carried that conflation since it was written. Anthropic's own numbers were therefore read off the live vendor page and are pinned in the test as `VENDOR_VERIFIED` — a vendor-verified spot check that catches a *wrong number*, where the fixture-derived coverage check only catches a *missing row*. Haiku 4.5 is `$1/$5`; Haiku 3.5 is `$0.8/$4`; they are different models and now different rows.

## Related

- [docs/features/ai-client.md](./ai-client.md) — `usage` events on `done`.
- [docs/features/chat-ui.md](./chat-ui.md) — chat composer, message rendering, and SSE hook points.
- [docs/features/dictation.md](./dictation.md) — the transcription run's own `usage`/`cost`, priced from this table.
- [docs/features/app-and-project-settings.md](./app-and-project-settings.md) — `app.modelPricing` lives in the same SQLite store.
