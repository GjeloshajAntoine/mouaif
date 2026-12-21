# Model options

## Overview

Save options per provider connection and model, including live models you haven't bookmarked. A dot beside the sliders means that model has saved settings in at least one available scope. Two connections to the same provider have independent defaults.

## Usage

In a [shared project](./share-project.md), edit model options on the mouaif where you added the project. Its App defaults apply, and its Project and Chat options are private to that share. Opening the folder directly on the host uses the host’s own options.

On supported ChatGPT models, **Fast mode** requests priority processing and can increase usage. **Native web search** lets OpenAI search the web during a response, independently of local tools. Both are opt-in. Set either to Off to override an inherited On. The sheet shows catalog defaults for verbosity and reasoning summary when reported.

Open the chat model picker and tap the sliders beside a model. On a phone, Model options opens as a bottom sheet. In **Settings → Agents**, the model picker offers Project and App defaults, not Chat. These defaults affect other callers, not just the agent you're editing.

1. Choose **Chat**, **Project** or **App**. Each control shows the inherited value or provider default. A higher-priority setting is marked **In use**.
2. Choose a reasoning level, budget or explicit **Off** when supported. **Custom** accepts a whole token count in the displayed range. Leave numeric inputs blank to inherit. For switches, **Off** explicitly saves false; **Inherit** removes the override. Enter up to four stop sequences, one per line; `\n` represents a newline and `\\` a literal backslash.
3. **Save** applies to subsequent requests. If the catalog is unavailable or changes, saving other controls preserves hidden options. **Reset Chat**, **Reset Project** or **Reset App** clears the entire selected scope, including unavailable options, after you save. Switching scopes or closing with edits prompts before discarding them.

The order from lowest to highest priority is **App → Project → chat header/gear fallback → matching agent → Chat model options → one-run approval**. The header's **Inherit** clears its fallback; it does not erase saved Chat options. An explicitly empty approval requests provider-default reasoning for that run. The [gear's output cap](./max-output-tokens.md) is a chat-wide fallback, not another copy of the model's Chat setting.

## Why options differ between models

- The controls depend on the adapter and catalog. Refresh the picker if model-specific controls are missing. Context, pricing, dates, descriptions and defaults are informational, not request overrides. Search metadata never grants tool access.
- Parallel tool settings are sent only when the request offers tools. OpenRouter ignores **Off** for models marked as requiring reasoning, including agent and approval overrides. Numbered reasoning budgets become `reasoning.max_tokens`, not effort names. Anthropic omits sampling during active thinking; otherwise temperature wins over Top P if both are set. Claude may reserve extra output room for a thinking budget.
- [ChatGPT](./codex.md) uses public Responses fields only. Summary and verbosity require catalog support. Summary **None** omits the summary parameter; parallel tools default to on when tools are offered. There is no ChatGPT sampling, service tier or output-cap control.
- See [implementation and API](../agent/features/model-preferences.md) for validation and storage details.
