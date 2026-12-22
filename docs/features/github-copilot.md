# GitHub Copilot

## Overview

**Signing in to GitHub Copilot from mouaif is disabled.** To use your Copilot plan, connect the standalone GitHub Copilot CLI instead. See [Native CLI providers](./cli-providers.md).

## Usage

### Use the Copilot CLI

1. Install the GitHub Copilot CLI on the computer running mouaif and sign in with `copilot login`.
2. Open **Settings → Providers → + Add provider → Use a CLI on the server** and choose **GitHub Copilot CLI**.
3. Select the new connection in your chats and agents.

### Replace an old connection

An older GitHub Copilot connection stays in **Settings → Providers** as **Sign-in disabled**. It cannot list models or send messages.

1. Add another provider and select it in the chats and agents that used Copilot.
2. Open the old connection and tap **Delete**.
3. Revoke the old access in your GitHub account if you no longer need it.

## Behavior

- mouaif does not exchange or refresh saved GitHub credentials. A custom OAuth client ID does not turn the old sign-in back on.
- Nothing switches automatically: mouaif never moves a chat to a provider that bills separately.
- The [official Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth) is not integrated.

## Related

- [Native CLI providers](./cli-providers.md) — use Copilot through its own CLI.
- [AI providers](./providers.md) — every other way to connect.
