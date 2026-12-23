# Native CLI providers

## Overview

Use Claude Code, Codex CLI, Gemini CLI or GitHub Copilot CLI with the account already signed in on the machine running mouaif. The agent can use the chat’s selected mouaif tools, including file editing, shell commands and connected MCP tools. The CLI handles authentication and billing. No adapter script, API address or key in mouaif is required.

## Usage

1. Install a current official CLI and complete its normal login **as the OS user running mouaif**. For a container, the executable and login must be available inside that container. Check that the command works in the server environment, not just on the phone or laptop opening the page.
2. Open **Settings → Providers → + Add provider → Use a CLI on the server**. Choose the program, optionally name the connection and tap **Add provider**. Saving explicitly authorizes use of that server account. **Check for CLI** checks the executable on PATH without sending a prompt. It does not check credentials or plan eligibility.
3. In a chat, open the model picker and tap the provider chip. Pick **CLI default**, or for Claude Code one of its current models, such as `opus`. Each entry follows the latest model of its family, so its version changes when Claude Code moves on. **Model options** on its row shows the current version, for example **Claude Opus 5.6**. That name comes from the installed CLI, without sending a prompt; if the CLI cannot answer, it reads **(latest)** instead. For any other or older model, enter its exact ID in search and select **Use native ID**. Send a short message to confirm access. The picker does not check which models your subscription includes. The header, chat switcher, agent list, agent details and review cards name the CLI, for example **Codex CLI default**. The agent editor, the subagent approval card and CLI auto-approve accept native IDs the same way.
4. In the chat’s **Tools** menu, select the tools you want. Start with **Ask** for shell and file changes. For example, ask the agent to read a project file and run a test. Review each approval card before allowing the action. File and shell tools use the chat’s working folder. **Stop** cancels the CLI turn and outstanding approval waits; it cannot undo completed actions.

| Connection | Server command | Sign-in |
| --- | --- | --- |
| Claude Code | `claude` | `claude auth login` |
| Codex CLI | `codex` | `codex login` |
| Gemini CLI | `gemini` | Start `gemini` and complete the sign-in flow. |
| GitHub Copilot CLI | `copilot` | `copilot login` (use 1.0.115 or newer) |

Use the standalone Copilot CLI, not a `gh` extension. On Windows the PATH lookup requires a native `.exe`, not a `.cmd` shim. If a binary is missing, fix PATH for the service and check again. If it is found but a message fails, update the CLI, verify its noninteractive access, and try **CLI default**. Reauthenticate in that program, not in mouaif. Removing the connection does not log the CLI out.

These are separate from the direct [API and OAuth connections](./providers.md). Existing connections are not converted. Your CLI’s plan, usage limits, provider policies and charges apply; a subscription does not guarantee headless access. The active CLI identity can depend on its environment, including GitHub token variables for Copilot. Use a dedicated server account with trusted CLI configuration. Do not expose a server account to untrusted users.

### Provider terms

Checked on 21 December 2026. This is a summary, not legal advice; read the current terms for your plan.

- **Claude Code**: [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) lets a user sign in to the unmodified Claude Code binary with their own subscription. It does not let third-party apps offer Claude.ai login or route requests through plan credentials on behalf of their users. Its page does not explicitly cover a local app that starts your own CLI. Use only your own account, for yourself. For a shared or hosted server, use the direct Anthropic provider with an API key.
- **Codex CLI**: OpenAI documents [non-interactive use](https://learn.chatgpt.com/docs/non-interactive-mode) with the saved sign-in, and recommends API keys for automation.
- **Gemini CLI**: [Google](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md) prohibits third-party software from directly accessing the services behind Gemini CLI, and says accounts may be suspended. mouaif starts the CLI rather than calling those services, but the page does not say that this is allowed. A direct Gemini API key is the safer choice.
- **GitHub Copilot CLI**: GitHub documents [programmatic use](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/run-cli-programmatically). That page does not address third-party apps.

## Behavior

- **mouaif stays in charge of tools.** The CLI runs its own model loop, but each tool call goes through mouaif's permission checks, hooks and tool cards. Calls run one at a time.
- **No CLI session is resumed.** The conversation is sent to the CLI again on each turn.
- **Streaming depends on the CLI.** Some clients, including Codex, deliver whole messages instead of individual tokens.
- **Thinking is shown when the CLI reports it.** Claude Code and Copilot do. Codex does once you choose a **Reasoning summary** in Model options. Gemini CLI does not report it.
- **Claude Code shows a cost.** It is Claude Code's own estimate at API prices. On a subscription it is not what you pay. The other CLIs report no cost.
- **Each CLI has its own options.** Set them in [Model options](./model-preferences.md); reasoning is also in the chat header. Without a choice, the CLI uses its own default. A value the CLI does not know is not sent.

  | Connection | Options |
  | --- | --- |
  | Claude Code | Reasoning **off** and **low** to **max**, fast mode, native web search |
  | Codex CLI | Reasoning **low** to **max**, verbosity, reasoning summary, fast mode, long context |
  | Gemini CLI | Reasoning **low** to **high**, temperature, Top P, Top K, frequency and presence penalty, seed, stop sequences |
  | GitHub Copilot CLI | Reasoning **low** to **max**, long context |

  The options are the same for every model of a CLI, but not every model supports each one. `gpt-5.5` in Codex, for example, has no **max**, and some Gemini models refuse the penalties.
- **Claude Code ignores what a model cannot do.** Reasoning **off** works on Opus 5, Sonnet 5, Haiku 4.5 and other older models; newer ones keep thinking. Fast mode works on Fable 5.2, Opus 5.5 and Opus 5; others, including Opus 5.6, run at normal speed. With **CLI default**, fast mode can switch to Opus 5.5.
- **Fast mode and long context cost more.** On a Claude subscription, fast mode is billed to usage credits, not to your plan. In Codex and Copilot, these options use more of your plan. Long context applies only to models with a larger window.
- **Claude Code can search the web.** Turn on **Native web search** in Model options. Claude Code then searches whenever it needs to, without asking you first, and each search appears in the chat as a card with its results. The option applies in chats only, not to titles or summaries. The other CLIs do not have it.
- **Your instructions replace the CLI's own.** For Claude Code and Gemini CLI, the chat's system prompt and project instructions are the real system prompt. A chat without any, such as one with the **Chat** prompt size, keeps the CLI's default. Codex and Copilot receive them as part of the conversation, which they may follow less strictly.
- **No output cap.** The [Max output tokens](./max-output-tokens.md) gear is hidden while a CLI is selected. Claude Code does not stop at such a limit: it asks for the rest of the reply and can then fail the turn. Gemini CLI would cut the reply without saying so. The others have no such option.
- **Token counts are not an invoice or balance.** They are recorded when the CLI reports them. After a turn with tool calls, the context size is shown for Claude Code only; the other CLIs report just the total of all their requests. Tokens per second leaves out approval waits and tool execution. The CLI handles billing itself, and mouaif has no verified remaining-credit API for these connections, so the chat shows no **Balance** chip. Per-run cost estimates, premium-request counts and spending limits are not remaining credit; check the CLI's own usage or account page.
- **A turn can end on a tool call.** mouaif adds a note instead of asking the CLI again, because a new run could repeat its actions.
- **Long silences are allowed.** A CLI that prints nothing for 30 minutes is stopped. Use **Stop** to end it sooner.
- **Text and images.** Attach PNG, JPEG, WebP or GIF images as usual; the model must accept images. Pictures a tool returns, such as an image file or a screenshot, are passed on during that turn. The CLI gets up to 20 images of the chat, 15 MiB in total. Older ones over the limit are replaced by a short note.
- **Not supported.** Dictation, voice and borrowed providers. Text input is limited to 8 MiB and output to 64 MiB.
- **Not a sandbox.** The CLI starts in a private temporary directory with restrictive options, but this is not OS isolation. Its global policies and configuration can still affect which tools are available.

If tools are missing, check the chat's tool selection, the project's authorization settings and your provider's MCP policy, then update the CLI.

## Related

- [AI providers](./providers.md) — API key, sign-in and local connections.
- [Tool authorization](./tool-authorization.md) — Off, Ask and Allow.
- [Model picker](./model-picker.md) — choose the CLI default or a native model ID.
