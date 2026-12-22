# Anthropic sign-in

## Overview

**Signing in to mouaif with a Claude account is disabled.** Use an Anthropic Console API key, or connect the Claude Code CLI. Claude subscription credentials are not used by the direct Anthropic provider. See [Anthropic’s credential rules](https://code.claude.com/docs/en/legal-and-compliance).

## Usage

### Replace an old sign-in with an API key

1. Create an API key in the [Anthropic Console](https://console.anthropic.com/). API use is billed separately from a Claude subscription.
2. Open **Settings → Providers** and select your Anthropic connection.
3. Paste the key and save.

The connection keeps its id, so the models, chats and agents that use it keep working.

### Use the Claude Code CLI

Claude Code signs in on its own, and mouaif runs it on the server. Read the setup steps and the provider terms in [Native CLI providers](./cli-providers.md).

## Behavior

- An old sign-in shows **Needs an API key** in **Settings → Providers**. It cannot be refreshed, list models or send messages.
- mouaif never switches a subscription to a separately billed API key by itself.

## Related

- [AI providers](./providers.md) — provider credentials and where they are kept.
- [Native CLI providers](./cli-providers.md) — Claude Code and the other CLIs.
