# Model preferences

## Overview

Save options independently for each provider connection and model, including live models without bookmarks. Only controls recognized by the adapter and model catalog appear.

## Usage

Open the chat model picker and tap the settings control beside a model. Choose App, Project or Chat, change options and save. Inherit removes an individual override; reset clears the selected scope. Changes apply on subsequent requests.

App defaults are overridden by project settings, then agent reasoning settings, then chat preferences. Explicit manual reasoning and approval choices take precedence. Clear manual reasoning to use saved defaults.

## Implementation notes

Local GET and PUT `/api/model-preferences` use `projectId` (registered path or ID), `chatId`, `providerId` and `modelId`. GET returns fields and scoped values. PUT replaces one scope, for example:

```json
{"scope":"chat","values":{"verbosity":"low"}}
```

Preferences live in the app SQLite database. Catalog-dependent options are skipped without matching metadata. Reasoning options follow existing adapter descriptors. Codex can expose verbosity and summary controls; OpenRouter can expose verbosity and temperature. This is an allowlist, not arbitrary request editing.
