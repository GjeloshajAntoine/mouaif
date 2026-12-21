# Native CLI providers

## Overview

Use Claude Code, Codex CLI, Gemini CLI or GitHub Copilot CLI with the account already signed in on the machine running mouaif. The agent can use the chat’s selected mouaif tools, including file editing, shell commands and connected MCP tools. The CLI handles authentication and billing. No adapter script, API address or key in mouaif is required.

## Usage

1. Install a current official CLI and complete its normal login **as the OS user running mouaif**. For a container, the executable and login must be available inside that container. Check that the command works in the server environment, not just on the phone or laptop opening the page.
2. Open **Settings → Providers → + Add provider → Use a CLI on the server**. Choose the program, optionally name the connection and tap **Add provider**. Saving explicitly authorizes use of that server account. **Check for CLI** checks the executable on PATH without sending a prompt. It does not check credentials or plan eligibility.
3. In a chat, open the model picker and tap the provider chip. Pick **CLI default** or enter an exact model ID supported by that CLI in search and select **Use native ID**. Send a short message to confirm access. The picker does not enumerate your subscription’s models.

4. In the chat’s **Tools** menu, select the tools you want. Start with **Ask** for shell and file changes. For example, ask the agent to read a project file and run a test. Review each approval card before allowing the action. File and shell tools use the chat’s working folder. **Stop** cancels the CLI turn and outstanding approval waits; it cannot undo completed actions.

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
- The CLI runs in a private temporary directory. The supplied [MCP stdio server](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) exposes the chat’s enabled tool schemas for one turn, over a local socket or named pipe. It opens no HTTP port. The CLI owns the model loop. `src/cli-mcp.js` forwards requests to mouaif’s normal runner for permission checks, hooks, tool cards and model-facing feedback. Calls run sequentially. Native CLI status events never execute tools. Paired calls and results are replayed on later turns.
- [Claude Code](https://code.claude.com/docs/en/cli-reference) uses restricted mode and explicit MCP configuration, [Codex](https://developers.openai.com/codex/mcp/) uses per-run MCP overrides in read-only mode, [Gemini](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md) uses temporary workspace settings, and [Copilot](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) uses session MCP configuration and tool filters. The CLI’s own shell and file operations are not the project tools. Global policies and CLI configuration may affect availability and persistence; these flags are not OS isolation.
- Use recent CLIs that support these options. If tools are missing, check the chat selection, authorization settings and your provider’s MCP policy. Messages and tool feedback are text; image attachments, dictation, voice and borrowed-provider execution are not supported. Input and output limits are 8 and 16 MiB respectively.
- The existing provider settings, model catalog and chat routes use `claude-cli`, `codex-cli`, `gemini-cli` and `copilot-cli`. Run `npm run test:cli-providers` for offline fixture coverage.
