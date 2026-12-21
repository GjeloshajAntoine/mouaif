# Native CLI providers

## Overview

Use Claude Code, Codex CLI, Gemini CLI or GitHub Copilot CLI for text chat with the account already signed in on the machine running mouaif. The CLI handles authentication and billing. No adapter script, API address or key in mouaif is required.

## Usage

1. Install a current official CLI and complete its normal login **as the OS user running mouaif**. For a container, the executable and login must be available inside that container. Check that the command works in the server environment, not just on the phone or laptop opening the page.
2. Open **Settings → Providers → + Add provider → Use a CLI on the server**. Choose the program, optionally name the connection and tap **Add provider**. Saving explicitly authorizes use of that server account. **Check for CLI** checks the executable on PATH without sending a prompt. It does not check credentials or plan eligibility.
3. In a chat, open the model picker and tap the provider chip. Pick **CLI default** or enter an exact model ID supported by that CLI in search and select **Use native ID**. Send a short message to confirm access. The picker does not enumerate your subscription’s models.

| Connection | Server command | Sign-in |
| --- | --- | --- |
| Claude Code | `claude` | `claude auth login` |
| Codex CLI | `codex` | `codex login` |
| Gemini CLI | `gemini` | Start `gemini` and complete the sign-in flow. |
| GitHub Copilot CLI | `copilot` | `copilot login` (use 1.0.115 or newer) |

Use the standalone Copilot CLI, not a `gh` extension. On Windows the PATH lookup requires a native `.exe`, not a `.cmd` shim. If a binary is missing, fix PATH for the service and check again. If it is found but a message fails, update the CLI, verify its noninteractive access, and try **CLI default**. Reauthenticate in that program, not in mouaif. Removing the connection does not log the CLI out.

These are separate from the direct [API and OAuth connections](./providers.md). Existing connections are not converted. Your CLI’s plan, usage limits, provider policies and charges apply; a subscription does not guarantee headless access. The active CLI identity can depend on its environment, including GitHub token variables for Copilot. Use a dedicated server account with trusted CLI configuration. Do not expose a server account to untrusted users.

## Implementation notes

- `src/ai-cli.js` starts a fixed executable without a shell. The conversation, including system context and history, goes to standard input as one text prompt on each turn. No CLI session is resumed. `default` omits `--model`; other IDs are passed as a single argument.
- Claude uses print mode, Codex uses `exec --json`, Gemini uses `stream-json` and Copilot uses JSON streaming. Some clients, including Codex, deliver complete messages rather than individual tokens. Token counts are recorded when available, not an account balance or invoice.
- Each request runs in a private temporary directory, not the project. Claude uses safe mode with no tools. Codex ignores user config, uses read-only sandboxing and disables shell execution and web search. Gemini uses restricted workspace settings. Copilot uses an empty tool allowlist; versions before 1.0.115 are rejected. The CLI still runs as the service user; installed software, global policies, login storage and CLI-managed logs are not isolated by an OS security boundary.
- Text only: no mouaif tool calls, file editing, images, dictation, voice or borrowed-provider execution. Use a tool-capable API connection for agent work. Stop cancels the local process. The input and output limits are 8 and 16 MiB respectively.
- The existing provider settings, model catalog and chat routes use `claude-cli`, `codex-cli`, `gemini-cli` and `copilot-cli`. Run `npm run test:cli-providers` for offline fixture coverage.
