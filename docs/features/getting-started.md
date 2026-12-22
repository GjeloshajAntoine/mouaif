# Getting started

## Overview

Run mouaif on the computer that holds your project. You’ll sign in, connect an AI provider, and open a project folder. For your first chat, ask how to run the tests and review the request to read your README. If the folder is empty, ask for a project layout instead.

## Before you start

You need:

- **Node.js 20 or newer.** Check with `node --version`. If it is missing or older, install it from [nodejs.org](https://nodejs.org/).
- **An AI provider.** One of these:
  - an API key from OpenAI, Anthropic, Google Gemini, OpenRouter, Mistral, Groq, DeepSeek or Azure OpenAI
  - a ChatGPT or OpenRouter account to sign in with
  - a model running locally with Ollama, llama.cpp or LM Studio (no key needed)
  - Claude Code, Codex CLI, Gemini CLI or GitHub Copilot CLI, already signed in on the computer running mouaif
- **A project folder** under your home directory that you want to work on. It can be empty.

```bash
node --version   # must print v20 or higher
```

## Step 1 — Start mouaif

Pick one of the three ways to run it. If you are not sure, use the first.

- **Option A — `npx`:** try it without a global install.
- **Option B — global install:** daily use with a short `mouaif` command.
- **From source:** only if you want to change mouaif itself.

### Option A — run with npx (no install)

```bash
npx mouaif serve --auth
```

The first run downloads the package, which can take a minute. `npx` keeps it in its own cache, so nothing is written to the folder you run it from.

### Option B — install the command globally

```bash
npm install -g mouaif
mouaif serve --auth
```

### Install from source

```bash
git clone https://github.com/GjeloshajAntoine/mouaif.git
cd mouaif
npm install
npm link
mouaif serve --auth
```

`npm install` also builds the web interface, and `npm link` puts the `mouaif` command on your `PATH`.

### What you should see

The terminal prints the address of the app and, the first time, a setup invitation:

```text
🚀 mouaif server running at http://127.0.0.1:5732
   Web:    /             — mobile UI
   ...

🔐 Set up app access (expires in 15 minutes)
   Link:   http://127.0.0.1:5732/#/setup?code=XXXX-XXXX
   Code:   XXXX-XXXX
   (QR code)
   Press Ctrl+C to stop
```

**Leave this terminal open** — closing it or pressing `Ctrl+C` stops mouaif.

`--auth` means a login is required to open the app. It is strongly recommended; leave it out only on a computer nobody else can reach. See [Authentication](./authentication.md) for every access option.

## Step 2 — Create your login

1. Open the **Link** printed in the terminal (or scan the QR code with your phone if the phone can reach this computer — see [Use mouaif from your phone](#use-mouaif-from-your-phone)).
2. Choose a username and a password of at least 8 characters.
3. Optionally add a passkey to sign in with your fingerprint, face, or device PIN.

The invitation works once and expires after 15 minutes. If it expired, stop the server and start it again with `--auth-setup` to get a new one.

From now on, opening `http://127.0.0.1:5732/` shows the login screen.

## Step 3 — Connect an AI provider

1. Open the **Settings** tab, then **Providers**.
2. Tap **+ Add provider** and choose how to connect.
3. Follow the next screen:
   - **Sign in with an account**: tap the sign-in button. The provider is added when you finish.
   - **Paste an API key**: paste the key and tap **Add provider**.
   - **Run on your own server**: start the server, check its address, and tap **Add provider**. See [Local OpenAI-compatible servers](./local-openai-servers.md).
   - **Use a CLI on the server**: choose the CLI and tap **Add provider**. See [Native CLI providers](./cli-providers.md).

mouaif tests the connection and tells you if something is wrong. Some providers, such as Anthropic, OpenRouter and the CLIs, can only be confirmed by sending a message.

Providers are shared by all your projects. Keys stay on the computer running mouaif; the browser never receives them.

## Step 4 — Add a project

1. In **Chats**, tap **+** to open **Add project**.
2. Open the project folder or tap **+ New folder**. Check **Current folder** before continuing. On a phone, you’re browsing the computer running mouaif.
3. Under **Settings stored in**, choose **App DB** to keep settings out of the repository, or leave **.mouaif.json** selected to create a config file at the project root.
4. Tap **Add** followed by the folder name. The new project card appears in **Chats**.

See [Add a project](./folder-picker.md) for a screenshot, all three storage options and how existing config files are handled.

## Step 5 — Start your first chat

1. In project settings, set **File tools** to **Ask**. Leave **Shell** off for this example.
2. Tap **New chat** on the project card. Choose a model in the header. If the list is empty, tap ↻ to refresh it.
3. If the project has a README, ask: “Read the README and tell me how to run the tests. Don’t change any files.” For an empty folder, try: “Suggest a layout for a small website.”
4. Review any tool request before approving it. For the README example, check that the assistant is asking to read the right file.

Your chosen provider receives the prompt and tool results, which can include file contents. Review [tool permissions](./app-abilities.md#coding-tools) before granting broader access.

## Use mouaif from your phone

By default mouaif only listens on the computer that runs it. To open it from a phone on the same Wi-Fi network:

```bash
mouaif serve --auth --host 0.0.0.0
```

The terminal then prints an address such as `http://192.168.1.20:5732` — open that on the phone. If it does not load, allow port `5732` through the computer's firewall.

Keep `--auth` on whenever other devices can reach the app. Passkeys need HTTPS on a remote device; over plain `http://` on your network, sign in with the password. To reach mouaif from outside your network, put it behind an HTTPS reverse proxy and pass `--public-origin` — see [CLI commands](./cli-commands.md#behind-a-reverse-proxy).

## Everyday use

```bash
mouaif serve --auth            # start (login required)
mouaif serve --auth --port 9000 # start on another port
mouaif --version               # show the installed version
```

Stop mouaif with `Ctrl+C` in its terminal. Your projects, chats, and settings are kept and reappear on the next start.

The full list of commands and options is in [CLI commands](./cli-commands.md).

## Update

| Installed with | Update command |
|---|---|
| `npx` | Nothing to do — `npx mouaif` fetches the latest release. Use `npx mouaif@latest serve --auth` if an old copy is cached. |
| `npm install -g` | `npm install -g mouaif@latest` |
| Source checkout | `git pull && npm install` |

Restart `mouaif serve` after updating. Your data is not touched by an update.

## Where your data lives

| What | Where |
|---|---|
| App settings, provider keys, chats, login | `~/.mouaif/store.sqlite` (change with `MOUAIF_HOME`) |
| Browser sign-in tokens (ChatGPT, OpenRouter, MCP) | Same app store, encrypted with the key in `~/.mouaif/credentials.key`. Back up both files together (see [Credential storage](./credential-storage.md)). |
| Project settings | `<project>/.mouaif.json` (can be moved into the app store per project) |
| Chat traces, when enabled | `<project>/.mouaif/traces/` |

## Uninstall

```bash
npm uninstall -g mouaif   # global install
npm unlink -g mouaif      # source checkout linked with npm link
```

This removes the command but keeps your data. To also delete every setting, key, and chat, remove the `~/.mouaif` folder. Project folders keep their `.mouaif.json`, which you can delete by hand.

## Troubleshooting

| Problem | Fix |
|---|---|
| `mouaif: command not found` | Use `npx mouaif …`, or install globally with `npm install -g mouaif`. After `npm link`, open a new terminal. |
| `EADDRINUSE` when starting | Another program uses port 5732 — often a mouaif that is already running. Stop it, or start with `--port 9000`. |
| Install fails while building `better-sqlite3` or `@napi-rs/keyring` | Your platform has no prebuilt binary. Install build tools (Python 3 and a C/C++ compiler; on Windows the "Desktop development with C++" workload) and retry. |
| `zsh: no matches found: mouaif@0.3.0` | Quote the version: `npx --yes --package "mouaif@0.3.0" mouaif serve --auth`. |
| The setup link expired | Restart with `mouaif serve --auth-setup` to print a new one. |
| Forgot the password | Restart with `mouaif serve --auth-setup`, or set a new one with `MOUAIF_PASSWORD='…' mouaif serve --auth --user <name>`. |
| The phone cannot open the app | Start with `--host 0.0.0.0`, use the network address printed in the terminal (not `127.0.0.1`), and check the firewall. |
| The model picker is empty | Check the provider in **Settings → Providers**, then tap ↻ in the picker. For Ollama or a local server, make sure it is running. |
| "Path must be under the user home" when adding a project | Move the project under your home folder, or start mouaif with `MOUAIF_ALLOW_ANY_ROOT=1`. |

## Next steps

- [CLI commands](./cli-commands.md) — every command, option, and environment variable.
- [Authentication](./authentication.md) — logins, passkeys, and sessions.
- [App abilities](./app-abilities.md) — projects, chats, coding tools, agents, MCP, and the Inspector.
