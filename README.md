# mouaif

**Use an AI coding assistant from your phone or desktop.** Run mouaif where your code lives and open it in a browser. Choose a model, review proposed commands, and check the Git diff before you commit.

mouaif stores chats and settings on your computer. The model you choose receives the conversation and relevant tool results. For local inference, connect a local model server.

[Quick start](#quick-start) · [Install](#install) · [CLI](#cli-at-a-glance) · [Documentation](docs/README.md)

## Quick start

You need **Node.js 20 or newer** (`node --version`) and an AI provider: an API key, a ChatGPT or OpenRouter sign-in, a local model with Ollama, llama.cpp, or LM Studio, or a [signed-in CLI](docs/features/cli-providers.md) such as Claude Code or Codex.

```bash
npx mouaif serve --auth
```

By default, only this computer can connect. For [phone access on trusted Wi-Fi](docs/features/getting-started.md#use-mouaif-from-your-phone), run `npx mouaif serve --auth --host 0.0.0.0` instead and use the network address printed in the terminal.

1. **Create your login.** Open the setup link in the terminal and choose a username and password. Keep the terminal open — `Ctrl+C` stops mouaif.
2. **Connect a provider.** In the app, open **Settings → Providers**, tap **+ Add provider**, and choose how to connect.
3. **Add a project.** In **Chats**, tap **+**, open the project folder and choose [where to store settings](docs/features/folder-picker.md). Choose **App DB** to avoid adding a config file.
4. **Start a chat.** Tap **New chat** on the project card and choose a model. Try: “Read the README and tell me how to run the tests. Don’t change any files.” Set **File tools** to **Ask** to review read requests.

The full walkthrough, with troubleshooting, is in [Getting started](docs/features/getting-started.md).

<img src="docs/features/images/landing/settings.png" width="260" alt="Where to find Providers and Projects in Settings"> <img src="docs/features/images/landing/providers.png" width="260" alt="Choose how to connect a provider">

## Install

| Method | Command |
|---|---|
| Run without installing | `npx mouaif serve --auth` |
| Global command | `npm install -g mouaif` then `mouaif serve --auth` |
| From source | `git clone https://github.com/GjeloshajAntoine/mouaif.git && cd mouaif && npm install && npm link` |

The npm package is [`mouaif`](https://www.npmjs.com/package/mouaif) and ships a pre-built web UI, so there is no build step. In a source checkout, `npm install` builds the UI for you. The server is also available to CommonJS consumers through `require('mouaif')`.

## CLI at a glance

If you skipped the global install, use `npx mouaif` instead of `mouaif`.

```bash
mouaif serve --auth                     # start, login required (recommended)
mouaif serve --auth --host 0.0.0.0      # reach it from a phone on your Wi-Fi
mouaif serve --auth --port 9000         # use another port (default 5732)
mouaif serve --auth-setup               # print a new setup link / QR code
MOUAIF_PASSWORD='a-long-password' \
  mouaif serve --auth --user alice      # set the login from a script
mouaif info                             # version and default port
mouaif --help                           # all commands
```

See [CLI options and environment variables](docs/features/cli-commands.md) or [set up passkeys](docs/features/authentication.md).

## Inspect a page from your phone

Open [Inspector](docs/features/inspector.md), select a Chrome tab and tap **Styles → Pick from preview**. Select a button and adjust its corners. The change appears in Chrome without modifying your source files.

<img src="docs/features/images/inspector/mobile-360-all-on.png" width="280" alt="Trail notes in the phone preview"> <img src="docs/features/images/inspector/pick-360.png" width="280" alt="Pick mode ready to select the Save trail button">

See [Edit CSS in Inspector](docs/features/inspector-styles.md) for a walkthrough, including how to undo an edit.

## Next steps

- [Configure tool approvals](docs/features/tool-authorization.md) before letting the assistant edit files or run commands.
- [Use Draft Craft](docs/features/draft-craft.md) to add selected code or an annotated screenshot to a chat draft.
- [Enable push notifications](docs/features/push-notifications.md) to follow long tasks and respond to approval requests.
- [Browse all guides](docs/README.md) for providers, projects, agents, MCP, and troubleshooting.

## License

MIT — see [LICENSE](LICENSE).
