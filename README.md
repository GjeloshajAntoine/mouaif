# mouaif 🚀

**Work on a local project from your phone or desktop.** Run mouaif on the computer that holds your code, then open it in a browser. Choose a model, review proposed commands, and check the Git diff before you commit.

mouaif stores chats and settings on your computer. The model you choose receives the conversation and relevant tool results. For local inference, connect a local model server.

## Quick start

You need **Node.js 20 or newer** (`node --version`) and an AI provider: an API key, a browser sign-in (Anthropic, OpenRouter, GitHub Copilot), or a local model with Ollama, llama.cpp, or LM Studio.

```bash
npx mouaif serve --auth
```

This starts mouaif on the same computer. For [phone access on trusted Wi-Fi](docs/features/getting-started.md#use-mouaif-from-your-phone), run `npx mouaif serve --auth --host 0.0.0.0` instead and use the network address printed in the terminal.

1. **Create your login.** Open the setup link in the terminal and choose a username and password. Keep the terminal open — `Ctrl+C` stops mouaif.
2. **Connect a provider.** In the app, open **Settings → Providers**, tap **+ Add provider**, and choose how to connect.
3. **Add a project.** In **Chats**, tap **+**, open the project folder and choose [where to store settings](docs/features/folder-picker.md). Choose **App DB** to avoid adding a config file.
4. **Start a chat.** Tap **New chat** on the project card and choose a model. Try: “Read the README and tell me how to run the tests. Don’t change any files.” Set **File tools** to **Ask** to review read requests.

The full walkthrough, with troubleshooting, is in [Getting started](docs/features/getting-started.md).

## Install

| Method | Command |
|---|---|
| Run without installing | `npx mouaif serve --auth` |
| Global command | `npm install -g mouaif` then `mouaif serve --auth` |
| From source | `git clone https://github.com/GjeloshajAntoine/mouaif.git && cd mouaif && npm install && npm link` |

The npm package is [`mouaif`](https://www.npmjs.com/package/mouaif) and ships a pre-built web UI, so there is no build step. In a source checkout, `npm install` builds the UI for you. The server is also available to CommonJS consumers through `require('mouaif')`.

## CLI at a glance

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

Every option and environment variable: [CLI commands](docs/features/cli-commands.md). App login and passkeys: [Authentication](docs/features/authentication.md). Provider keys: [AI providers](docs/features/providers.md).

## Inspect a page from your phone

Open [Inspector](docs/features/inspector.md), select a Chrome tab and tap **Styles → Pick from preview**. Select a button and adjust its corners. The change appears in Chrome without modifying your source files.

<img src="docs/features/images/landing/inspector.png" width="280" alt="Trail notes in the phone preview, with the Save trail button below the route map"> <img src="docs/features/images/inspector/canvas-360.png" width="258" alt="Styles panel with the Save trail button selected and its border radius set to 13px">

See [Edit CSS in Inspector](docs/features/inspector-styles.md) for a walkthrough, including how to undo an edit.

## What else you can do

- Organize chats by local project and select models per chat.
- Attach files and images, use custom prompts, and control reasoning options.
- Use **Draft Craft** to send selected code or an annotated Inspector image to any chat draft.
- Let the assistant read and edit project files.
- Run approved non-interactive shell commands and view live output.
- Track tasks, answer structured questions, and delegate work to project agents.
- Connect additional tools through MCP.
- Preview pages and inspect console and network activity in the Inspector.
- Gate tools per project with **Off**, **Ask**, or **Allow**.
- Export chat traces and receive browser notifications for long-running work.

## Documentation

- [Getting started](docs/features/getting-started.md) — step-by-step install, first setup, phone access, update, and troubleshooting.
- [CLI commands](docs/features/cli-commands.md) — every command, option, and environment variable.
- [Authentication](docs/features/authentication.md) — require a login to open mouaif.
- [AI providers](docs/features/providers.md) — connect the providers mouaif calls.
- [App abilities](docs/features/app-abilities.md) — projects, chats, coding tools, agents, MCP, and Inspector.
- [Draft Craft](docs/features/draft-craft.md) — add selected code or annotated Inspector images to a chat draft.

Build the static documentation site with:

```bash
npm run docs:build
```

## License

MIT — see [LICENSE](LICENSE).
