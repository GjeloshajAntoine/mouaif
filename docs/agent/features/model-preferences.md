# Model preferences implementation

## Overview

Per-connection and per-model options are saved in the app SQLite database and resolved in a fixed scope order.

## Usage

Run the isolated checks:

```bash
node scripts/test-model-preferences.js
```

## Implementation notes

Local GET and PUT `/api/model-preferences` use `projectId` (registered path or ID), `chatId`, `providerId` and `modelId`. GET returns fields and scoped values. PUT replaces one scope, for example:

```json
{"scope":"chat","values":{"verbosity":"low"}}
```

App defaults are overridden by project settings, then agent reasoning settings, then chat preferences. Explicit manual reasoning and approval choices take precedence; clearing manual reasoning returns to the saved defaults. Inherit removes an individual override and reset clears the selected scope, and changes apply on subsequent requests.

Catalog-dependent options are skipped without matching metadata, and reasoning options follow the existing adapter descriptors. The option surface is an allowlist, not arbitrary request editing: Codex can expose verbosity and summary controls, OpenRouter can expose verbosity and temperature.
