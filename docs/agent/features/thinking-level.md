# Thinking Level — implementation notes

> Agent-facing reference for [`docs/features/thinking-level.md`](../../features/thinking-level.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

### Server side

- **Database**: `chat_store.thinking_level TEXT DEFAULT ''` column on the `chat_store` table.
- **Chat record**: `thinkingLevel` is serialized/deserialized in `src/chatdb.js` (DB) and `src/chats.js` (JSON file).
- **PATCH**: `thinkingLevel` can be set via `PATCH /api/chats/:id` with `{ thinkingLevel: "medium" }`.
- **Stream**: `POST /api/chats/:id/messages/stream` accepts an optional `thinkingLevel` field, which is passed to `ai.streamChat()` as `thinkingLevel`.
- **`GET /api/ai/models`**: attaches the provider-level `thinkingDescriptor` (Ollama's `toggle`) to each project model; a user-set `thinking` on the model record always wins.
- **`GET /api/ai/models/live`**: per-model `thinking` descriptors ride along with the live catalog (OpenRouter `supported_parameters`, Anthropic/Copilot curated catalogs, Gemini id inference).

### AI request builders

In `src/ai.js`:

- `buildOpenAIRequest` — passes any non-empty `model.thinkingLevel` verbatim as `body.reasoning_effort`. The valid set is provider-defined, so there is no client-side whitelist to lag new upstream values.
- `buildAnthropicRequest` — reads `anthropicModelTraits(model.id)` (src/ai-endpoints.js). Adaptive models (Opus 4.6+, Sonnet 5+, Claude 5) get `thinking: { type: 'adaptive', display: 'summarized' }` and `output_config.effort` from `anthropicEffort()`; a numeric level maps to an effort. Older models get `{ type: 'enabled', budget_tokens }`: Low=2048, Medium=8192, High=16384, custom via `parseInt`, capped at `min(100000, maxOutput - 4096)`, and `max_tokens` is raised to at least `budget_tokens + 4096`.
- `anthropicModelTraits` also says whether thinking can be turned off (`canDisable`) and whether sampling parameters are accepted (`sampling`). `src/model-fields.js` uses both to choose the offered settings. Check a new model against [the thinking configuration table](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration), and keep `ANTHROPIC_MODEL_CATALOG` to active models.
- `parseAnthropicSSE` emits `assistant_block` events (thinking with signature, redacted thinking, text, tool_use slots) in streamed order; the tool loop stores them on the round's assistant message as `anthropicBlocks`, and `openAIMessageToAnthropic` replays them unchanged in the next request.
- `onPickerPick` (frontend/src/components/chat/modelPicker.js) runs `reconcileThinkingLevel()` from thinking.js against the new model's descriptor and saves the adjusted level with the model change.
- `buildGeminiRequest` — maps presets/custom numbers to `generationConfig.thinkingConfig.thinkingBudget`, and sets `includeThoughts` when `geminiThinks(model)` says the model thinks. A call without a signature gets `skip_thought_signature_validator` on Gemini 3 and later, which refuse it otherwise.
- `buildOllamaRequest` — any non-empty thinking level sets `body.think = true`.

### Frontend

- **`thinking.js`** (new): `thinkingDescriptorFor(state)` resolves the active model's descriptor from the live model cache; `thinkingOptionsFor(descriptor)` builds the option list; `syncThinkingSelect(refs, state)` rebuilds the `<select>` options and restores the stored selection; `setThinkingCustomOpen(refs, open, value)` reveals the custom input, and `commitThinkingCustom(refs)` / `thinkingCustomOpen(refs)` own its open flag in the refs bag (`_thinkingCustomOpen`). `commitThinkingCustom` clears the flag *without* hiding the field — a blur is not a dismissal.
- **`Chat.jsx`**: the `<select>` is rendered empty and populated by `syncThinkingSelect`; the custom input is shown for the `__custom__` sentinel via `setThinkingCustomOpen`. Its `onBlur` commits a *typed* value and then re-syncs (so a known level closes the field and a free-form number keeps it open); an empty blur returns early and leaves the field alone. `onKeydown` Enter is the explicit commit, including an empty field.
- **`useChatState.js`**: `updateChatBound` calls `state._onChatChanged()` after a successful patch, so the head reconciles the thinking dropdown against the newly stored value instead of waiting for an unrelated model-catalog event.
- **`useChatState.js`**: seeds the live cache with project-model descriptors, calls `syncThinkingSelect` on load, on chat patch, and whenever live model data arrives (`state._onLiveModels` hook, fired by the model picker's refresh paths).
- **`stream.js`**: passes `thinkingLevel` in the stream request body.
- **`chat-view.css`**: `.chat-view__thinking-select` and `.chat-view__thinking-custom` styles.

### Persistence

The thinking level is persisted on the chat record and survives reloads. If the stored value is not in the provider-reported option set (e.g. the model changed), it is kept via the custom input where available; for `toggle` models the dropdown shows "No thinking" without destroying the stored value. Switching chats clears the in-progress custom-entry flag first, so an entry typed in one chat's field cannot reopen the field for the next chat.
