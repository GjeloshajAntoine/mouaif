# Model preferences implementation

## Overview

`src/model-fields.js` describes the options the adapter can serialize. `src/model-preferences.js` stores one JSON object per connection, model, project directory and chat in SQLite. An empty directory and chat denote App; an empty chat in a project denotes Project. The picker uses the same credential-aware catalog cache as dispatch. Without a matching row, only known adapter capabilities are available. OpenRouter requires advertised capabilities.

## Usage

Local-only GET and PUT `/api/model-preferences?providerId=…&modelId=…` accept optional `projectId` (registered path or ID) and `chatId` (requires that project). Omit both for App only. The response includes `app`, `project`, `chat`, `fields`, `meta`, `scopes`, `manual`, `effective` and per-field `sources`. Effective values describe the main chat before any agent or approval override. The builder still enforces provider-specific combinations.

`hiddenScopes` lists scopes with saved values unavailable in the current catalog. PUT with `unset` merges `values` into the selected scope and removes only the named, currently supported keys. The editor sends `unset: []` for a save without removals so a catalog refresh cannot erase other settings. `reset: true` clears the entire scope before applying `values`. For older clients, omitting both flags replaces the visible values, and an empty `values` object removes the entire row. Example:

```json
{"scope":"chat","values":{"temperature":0,"maxOutputTokens":2048,"parallelToolCalls":false,"stop":["END"]},"unset":[]}
```

GET `/api/model-preferences?configured=1` accepts the same optional scope identifiers, needs no provider/model, and returns `configured` pairs (`providerId`, `modelId`) without warming catalogs. It reports saved rows, not whether all options still apply.

## Implementation notes

- An active incoming share’s path is also a valid `projectId`. The adding mouaif checks the chat via the existing forwarded chat GET and stores scoped options under `share:<peerId>:<shareId>` rather than a local folder. The preferences endpoint itself is never forwarded. Borrowed requests resolve settings on the adding side at each provider call, not from the host’s preference store.

- Field types are enum, boolean, integer, number and list. PUT rejects unknown keys, wrong JSON types, out-of-range or off-step numbers and invalid enums. Custom `thinkingLevel` budgets are decimal integer **strings**; ordinary numeric fields are JSON numbers. Stops are 1–4 nonempty strings of at most 128 characters each. Legacy temperature strings normalize on read. Values are filtered again before dispatch; catalog keys never become arbitrary request fields.
- `requestPreferences` resolves App → Project → legacy header reasoning/gear cap → agent → per-model Chat. Matching named/default agents can persist `thinkingLevel`, `verbosity`, `summary` and `temperature` through agent configuration. The agent editor's sliders edit Project/App, not agent-specific options. Empty header means inherit. `applyPreferences` applies an explicit approval last, including empty for provider default. Off/none are not inheritance. The main turn snapshots options before the hook; nested runs resolve again for their own model.
- `ai-endpoints.js` maps native sampling keys, caps and reasoning. Anthropic suppresses sampling with thinking and prefers temperature over Top P. `ai-codex.js` keeps `visibility: list`, existing authorization and public Responses transport. No sampling, output limit, service tier, private fields or search permissions are inferred from metadata.

Offline checks:

```bash
node scripts/test-model-preferences.js
node scripts/test-model-option-builders.js
node scripts/test-chatgpt-inference.js
```
