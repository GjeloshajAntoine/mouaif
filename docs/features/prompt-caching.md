# Prompt caching

## Overview

Rewriting chat history retains replay metadata for unchanged rows identified by their original sequence number. Edited or new rows do not inherit it.

Anthropic's Messages API supports **prompt caching**: a stable prefix of the prompt (system block, tools, earlier messages) can be marked with `cache_control` so the provider stores it once and serves subsequent requests from cache. Cached reads are billed at **10%** of the input rate or less, depending on the model, and cache writes at **125%**, so multi-turn and tool-heavy Claude chats become markedly cheaper once the cache is warm.

OpenAI-family providers cache automatically rather than through markers, and there the lever is a per-conversation routing key instead — see [OpenAI-family cache routing](#openai-family-cache-routing).

`mouaif` enables this for every Anthropic model, including OAuth-authenticated models. Three breakpoints are sent: the **system block**, the **last native tool definition**, and the **last message**. The combined system block (prompt profile + agent files + skills + feature summary + tagged files + custom prompt) is the most stable part of the prompt across turns, and the last tool definition is marked per Anthropic's own recommendation. The last-message breakpoint is what makes caching pay off: the whole request (system + tools + the conversation so far) is written to the cache, and the next request — the next tool round or the next user turn — replays the same bytes and reads them at the discounted rate. It also makes caching engage at all when the system block and tool set are short, because Anthropic silently ignores a breakpoint whose prefix is below the per-model minimum cacheable length (512 to 4096 tokens depending on the model). The cache read/write token counts are surfaced in the chat usage line and priced at the discounted tiers.

Claude tool calls ride the same multi-turn loop as the OpenAI-shaped providers: the request carries native `tools` (converted from the OpenAI-shaped specs), `tool_use` blocks from the stream are parsed back into the loop, and tool results are sent back as `tool_result` blocks.

## Usage

No user action is required. Every chat turn against an Anthropic API-key model sends:

```jsonc
// Request body, system field (single combined block, marked cacheable):
{
  "system": [
    {
      "type": "text",
      "text": "<profile + agent files + skills + feature summary + tagged files + custom prompt>",
      "cache_control": { "type": "ephemeral" }
    }
  ],
  "tools": [
    { "name": "shell", "description": "Run a shell command", "input_schema": { "type": "object", "properties": { "cmd": { "type": "string" } } } },
    // … every other enabled tool …
    {
      "name": "report_progress",
      "description": "Report progress",
      "input_schema": { /* … */ },
      "cache_control": { "type": "ephemeral" }   // LAST tool only
    }
  ]
}
```

API-key requests need no caching beta header because prompt caching is generally available. OAuth requests retain only their required `anthropic-beta: oauth-2025-04-20` header; stale cache beta names are intentionally not combined with it. The system block is sent as an **array** because a plain string silently drops `cache_control`.

Every request also marks the **last message** with `cache_control`, on its last content block. Everything up to and including the current turn is written to the cache, so the next request reads it back instead of paying the full input rate for it. Marking an earlier message would leave the newest one — usually a large tool result — billed at the full rate now and again as a cache write on the next request.

### Cache metrics

Anthropic reports cache usage on the `message_start` frame:

```jsonc
{ "message": { "usage": {
  "input_tokens": 1200,
  "cache_read_input_tokens": 900,
  "cache_creation_input_tokens": 300
} } }
```

Anthropic's three input fields are disjoint buckets: `input_tokens` is uncached input, while the two cache fields are read and newly-created input. The AI client normalizes them into the provider-neutral contract by setting `promptTokens` to their sum, then folds the result into per-round usage snapshots and the final `done` usage block:

```jsonc
{ "usage": { "promptTokens": 2400, "completionTokens": 400,
             "cacheReadTokens": 900, "cacheCreationTokens": 300 } }
```

The chat UI shows a `cache 900 read · 300 written` token in the per-turn meta line (only when the provider reported any cache activity), and the cost line prices the cached tokens at the discounted rates.

### What later turns replay

A provider only reuses a prefix that is identical from the first byte, so a chat rebuilt from storage has to equal what was sent live. Three things follow:

- **Tool rounds replay exactly.** The model's own argument text, its call ids, the text each tool returned, pictures a tool returned, and Claude's thinking blocks all go back as they were sent. If you switch the chat to another model, that model gets a portable form instead; its cache starts cold anyway.
- **What a prompt brings along stays with it.** `@`-mentioned files, artifacts and the terminal, the artifact list, and context added by a `context.build` hook travel with your message. They are stored with it and replay in the same place on every later turn, as they were when you sent them. The artifact list is only repeated when it changed.
- **This uses context.** A mentioned file, a tool's picture or a hook's context counts toward the context window for the rest of the chat, at the cached rate while the cache is warm.

Some changes still start the cache over: another model, other tools, an edited agent file or tagged file, or a different tool output setting. Chats from before this was stored replay their old tool rounds in the portable form.

### ChatGPT plan models

The system text is the first `developer` message of the request. OpenAI bills the `instructions` field uncached on every request from GPT-6.2 on, so it is not used. On GPT-5.6 and later, each request also asks OpenAI to compare it with the chat's previous response. The answer (for example `cache_miss`, `tools_changed`) is saved as `usage.cacheDiagnostics` on the row. If the plan route refuses that option, the request is resent without it.

### OpenAI-family cache routing

OpenAI-family endpoints cache prompt prefixes automatically and need no `cache_control` markers. What they do need is a routing hint: the cache is machine-local, so two requests of the same conversation only hit a warm cache if they land on the same machine. Every request carries `prompt_cache_key`, derived from the chat id:

```jsonc
// Request body, OpenAI-shaped providers.
{
  "model": "gpt-4o",
  "messages": [ /* … */ ],
  "stream": true,
  "prompt_cache_key": "mouaif-<chatId>"
}
```

The key is byte-identical for every request of one chat — every tool round and every follow-up turn — and different between chats, which is exactly what the hint is for. A request with no chat (a one-shot `POST /api/chat`) omits the field, because there is no conversation worth keeping warm. Hits come back as `prompt_tokens_details.cached_tokens` and are priced by [usage-metrics.md](./usage-metrics.md).

The field is sent only to `openai-compatible`, `azure`, and `openrouter`. `github-copilot` is OpenAI-shaped but rides a gateway of its own, and the remaining OpenAI-shaped providers are non-OpenAI upstreams; a strict gateway that rejects unknown body fields would turn the optimisation into a 400. Anthropic is never sent the field — it uses `cache_control` instead.

| Provider | Caching mechanism | Routing key |
| --- | --- | --- |
| `anthropic` | explicit `cache_control` breakpoints | not applicable |
| `openai-compatible` | automatic | `prompt_cache_key` |
| `azure` | automatic | `prompt_cache_key` |
| `openrouter` | automatic, forwarded to the routed upstream | `prompt_cache_key` |
| `github-copilot` | automatic | not sent |
| `gemini` | automatic (implicit caching) | not applicable |
| `ollama` | none | not applicable |

The derivation lives in `src/ai-stream.js` (`promptCacheKeyFor`) and the provider gate in `src/ai-endpoints.js` (`PROMPT_CACHE_KEY_PROVIDERS`). `scripts/test-prompt-cache-key.js` locks both halves down: which providers receive the field, which must not, and that the key stays stable within a chat and distinct between chats.

## Behavior

- **API-key and OAuth models.** Prompt caching is generally available, so both authentication modes carry `cache_control` markers. OAuth models retain the required `anthropic-beta: oauth-2025-04-20` header; API-key requests do not send any beta header for caching.
- **One combined cacheable system block.** All `system` messages are concatenated into a single text block marked with `cache_control`. String content and text-block arrays both preserve their text before the builder applies one fresh cache marker. The block is stable across every turn of a conversation (profile, agent files, skills, feature summary, tagged files, and the custom prompt are all resolved from persistent state), so the second and subsequent turns read it from cache.
- **The last tool definition is cacheable too.** Every enabled native/MCP tool is converted to Anthropic's `{ name, description, input_schema }` form and the **last** entry carries `cache_control` — the documented best practice. Tool schemas are several thousand tokens, so the cached prefix (system + tools) clears the per-model minimum cacheable length on its own for typical tool sets.
- **The last message carries the conversation breakpoint.** The last message of every request is marked with `cache_control`. Its prefix — system + tools + the whole conversation — is re-sent byte-identically on the next request (each tool round and every follow-up turn replays the full history), so that request reads it from cache. This also makes caching engage when the system + tools prefix is short: no tools enabled, a small tool set, or a terse system block all still cache, because the conversation itself clears the minimum. Plain-text messages are wrapped into a `text` block so the marker is honored; tool results are marked on their last block, and a thinking block never carries the marker.
- **Multi-turn tool loop works for Claude.** The conversation is converted per request: assistant `tool_calls` become `tool_use` blocks, `role: "tool"` messages become `tool_result` blocks in a user message, and streamed `input_json_delta` frames are accumulated into tool calls by the parser. Historical tool pairs are reconstructed the same way when a chat resumes.
- **The cache prefix is kept byte-stable.** The post-tool empty-response retry reminder rides as a `user` message instead of `system` wherever system messages are folded into one block at the head of the prompt: Anthropic, Gemini, Codex, and Claude through OpenRouter (OpenRouter folds them upstream, and the injected system breakpoint sits on the *last* system message, so a late reminder would also steal it). A mid-conversation system message there would change the prefix and invalidate the warm cache for the rest of the chat. The other OpenAI-shaped providers keep system messages in place, so the reminder stays `system` for them (`reminderFoldsIntoSystemPrefix` in `src/ai-stream.js`). If an assistant emits explanatory text before a tool call, storage keeps that text as a separate UI segment beside the tool cards; history reconstruction merges it back into the same assistant message as `tool_calls`, matching the live request shape after a chat is reopened. When the model asks for several tools in one round, the live request carries them as one assistant message followed by all the results; each stored call row keeps a `round` key (the id of the round's first call), and history reconstruction groups the rows that share it back into that one message. Without the key a reopened chat would send one message pair per call, which misses the cache from that round onward and splits results that Anthropic expects together. The agent feature summary (`src/agentFeatures.js`) is also cache-safe: its `[MCP]` line carries only the *configured* server count, never live running/stopped status, because a status flip mid-conversation would change the cached system block and invalidate the warm cache for the rest of the chat — the exact failure mode long, tool-heavy chats hit.
- **Minimum cacheable length still applies.** If a conversation is so short that even the full prefix (system + tools + conversation) is below the per-model minimum, the markers are harmless but inactive — there is simply nothing worth caching yet.
- **Cost is cache-aware and per-model.** `src/usage.js → computeCost` charges cached reads at 10% of the input rate and cache writes at 125%, with the remaining uncached prompt tokens at the full input rate — **multiplied by the model's own input price**. The built-in prices carry a lower read factor where the provider publishes one (5% for Claude Opus and Sonnet 5.5/5.6, 2.5% for Fable 5.1/5.2, 25% for GPT-4.1, 50% for GPT-4o), and a pricing record can override both factors per model (`pricing.cacheReadFactor` / `pricing.cacheWriteFactor`); see [usage-metrics.md](./usage-metrics.md#per-model-pricing). OpenRouter's live model catalog supplies both the per-model base prices and the cache factors from its `/models` API (`pricing.prompt` / `pricing.completion` in $ per token, cache rates in `pricing.input_cache_read` / `pricing.input_cache_write`), so Claude models used through OpenRouter are priced from the provider's real numbers — including non-standard cache tiers (e.g. Gemini 2.5 Pro writes at 0.3×, DeepSeek reads at 0.5×). A `usage` block without cache fields prices identically to before the feature. The per-segment cost attached at `assistant_turn_end` uses the same math via the round snapshot.
- **Claude through OpenRouter carries the breakpoints too.** OpenRouter forwards Anthropic prompt caching, but only when the OpenAI-shaped request body already contains explicit `cache_control` breakpoints on message content blocks — the plain OpenAI body has none, so a Claude model routed through OpenRouter would otherwise get a **0% cache hit on every turn**. `buildOpenAIRequest` (`src/ai-endpoints.js`) detects `anthropic/*` OpenRouter model slugs and injects the same breakpoints the native path uses: the **last system message** and the **last message**. A plain string is wrapped into a single `{ type: "text", … , cache_control }` part; an array keeps its parts and only the last one is marked. Every other OpenAI-shaped provider and every non-Claude OpenRouter model is left untouched. The message breakpoint walks back from the last message to the deepest one that can actually hold a marker: an assistant tool-call message has `content: null` (the OpenAI shape keeps tool calls in `tool_calls`, not in content), and `cache_control` is only honored on a content block.
- **Other providers' cache reads are normalized too.** OpenAI-shaped providers (including OpenAI-compatible endpoints, OpenRouter, Azure, GitHub Copilot, Mistral, Groq, and DeepSeek) and Codex expose cache hits through `prompt_tokens_details.cached_tokens` / `input_tokens_details.cached_tokens`; Gemini exposes `usageMetadata.cachedContentTokenCount` (and folds `thoughtsTokenCount` into `completionTokens`). Cache writes reported by OpenAI-shaped providers map to `cacheCreationTokens`: OpenRouter's `prompt_tokens_details.cache_write_tokens` (Claude with the injected breakpoints, Gemini) and Anthropic's `cache_creation_input_tokens` passed through by LiteLLM-style gateways. Both are treated as a subset of `prompt_tokens`, so local pricing charges them at the write tier instead of the plain input rate. All map to `cacheReadTokens` on the round's `done` event and flow through `runUpstreamTurn` into per-round snapshots and the final turn usage, enabling the same cache-aware usage and pricing path. Ollama does not currently report a cached-token usage bucket.
- **A failed round still counts its cache write.** Anthropic reports input usage, cache read and write included, on `message_start`, before any text, and bills it even when the stream then dies. When a stream breaks after that (Stop, the provider idle timeout, a dropped connection), the round's reported usage is folded into the turn before the error returns, so the failed turn's usage and cost include the input and cache write that were billed. `scripts/test-failed-turn-cache.js` covers this and the reminder role above.
- **Cache fields travel with the transcript.** The `usage` block — including `cacheReadTokens` / `cacheCreationTokens` — is persisted on the assistant message, so a chat re-opened later shows the same numbers that were on screen. A count the provider did not report is left out, not saved as 0. A tool round that wrote no text has no assistant message; its usage is saved on its first tool call row.

## Related

- [docs/features/ai-client.md](./ai-client.md) — request builders and SSE events.
- [docs/features/oauth-anthropic.md](./oauth-anthropic.md) — the API-key vs OAuth header split.
- [docs/features/usage-metrics.md](./usage-metrics.md) — cost and token/s rendering.
