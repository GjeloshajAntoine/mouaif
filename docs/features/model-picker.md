# Model picker

## Overview

The **model picker** is the popover that opens from the header's model trigger. It allows you to search, filter by provider, and switch active models effortlessly across both phone and desktop screens.

The same model picker is also used in subagent authorization cards, the agent editor, CLI auto-approve and the Dictation page. Every one of them looks like the chat header: the same compact, single-line trigger with no provider subline and no extra descriptive text, and, where the surface has a thinking level, the same compact thinking select on the same line beside it. The trigger widens to fill its card.

## Usage

1. Tap the **model trigger** in the chat header (showing the current model and provider).
2. The model picker opens:
   - On phones, it expands to a full-width sheet anchored to the viewport.
   - On wider screens, it floats comfortably below the header.
3. Type in the search input to filter models by name or slug. Each row shows the provider's name for the model, with its exact ID underneath.
4. Tap a provider chip (`All`, `Anthropic`, `OpenRouter`, `OpenAI`, etc.) to scope the list to a specific provider.
5. Tap the model's **Select model** button to choose it for the current conversation. Each model row has a native button, and the optional pin control is a separate button, so keyboard and screen-reader users can activate either action without nested interactive elements.
6. Tap the ↻ refresh button to fetch live model catalogs directly from connected providers. This bypasses the server's 1-hour cache (via a `_bust` cache-buster) so it re-hits the upstream rather than returning the previously fetched list.

Use the **sliders** on a model row for [Model options](./model-preferences.md). A dot marks saved overrides. The **gear** beside chat search sets the [chat-wide fallback cap](./max-output-tokens.md); a saved Chat cap for a particular model wins.

Pressing `Escape` or tapping outside closes the popover.

## Behavior

- **Bookmarks & Recents** — pinned and recently used models stay easily accessible at the top of the picker. Both lists are app-wide (shared across every project) and survive an empty or still-loading catalog, so the sheet stays useful from its first paint.
- **Unavailable / Custom models** — if a model is currently offline or custom-configured, it renders as a distinct selection so you can see what is currently set and switch when ready.
- **Clear names** — rows and the header use the name the provider reports, for example **Claude Opus 5.6** for `anthropic/claude-opus-5.6`. An alias that follows the latest version says which model it is now: Claude Code's `opus` reads **Claude Opus 5.6**, and Mistral's `mistral-large-latest` reads **mistral-large-latest (mistral-large-4)**. These names refresh with the model list. A model whose provider reports no name shows its ID only.
- **Fast search** — filters instantly across all connected provider catalogs.
- **Instantly opens** — tapping the trigger shows the sheet immediately with whatever models are already loaded (project slugs + any live catalog already fetched). The server-backed Recent section refreshes in the background and lands in one re-render once the request resolves, so opening never waits on a network or DB round-trip.
- **Empty-state actions** — **Refresh models** remains the primary action when no models match a search or a provider has no models (where catalog refresh is supported). A non-empty search also offers a separate **Clear search** action: it clears only the text, keeps the selected provider, returns focus to search, and makes no network request. Whitespace-only text is not treated as a search.
- **Refresh without losing your place** — both the header and empty-state refresh actions fetch fresh catalogs, even with no search matches. Refresh keeps the sheet open, retains the query and provider filter, and does not clear the existing catalog while loading. Pointer activation keeps an already-focused search input focused; completion does not steal focus or reopen a dismissed keyboard. Duplicate refreshes are blocked while loading; provider failures and rejected requests show a retryable inline error. Refresh feedback stays inside the picker: it never changes the bottom composer status, which would resize and re-pin the transcript behind the sheet.
- **Native mobile gestures** — swipe the model list vertically or the provider chips horizontally. Slight finger movement on short-list rows no longer cancels selection. Keyboard opening, dismissal, and rotation resize the sheet to the visible viewport.
- **Accessible row actions** — model rows are presentational containers around native buttons rather than a `role="button"` container with a nested pin button. The select and pin controls have distinct accessible names and independent focus targets.

## Related

- [Model bookmarks](./model-bookmarks.md) — pinned and recent models.
- [AI client](./ai-client.md) — connected AI providers and endpoints.
- [Thinking Level](./thinking-level.md) — configuring reasoning effort for thinking models.
- [Max output tokens](./max-output-tokens.md) — token limits configurable in the picker.
