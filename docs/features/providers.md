# AI providers

## Overview

Connect a provider once in **Settings → Providers** to make its models available across projects. You can sign in with a provider account, enter an API key, or connect to a model server you run yourself.

Provider credentials give mouaif access to models. To sign in to the app itself, see [Authentication](./authentication.md).

## Usage

![Add provider screen with account sign-in and connection choices](./images/landing/providers.png)

### Connect a provider

1. Open **Settings → Providers** and tap **+ Add provider**.
2. Choose how you want to connect:
   - **Sign in with an account** — ChatGPT or OpenRouter.
   - **Paste an API key** — OpenAI, Anthropic, Google Gemini, OpenRouter, Mistral, Groq, DeepSeek, Azure OpenAI, or another OpenAI-compatible service.
   - **Run on your own computer** — Ollama, LM Studio, llama.cpp, or a trusted [local command](./cli-provider.md).
   - **Continue with ChatGPT** — official ChatGPT (Codex) sign-in for local use; see [OpenAI Codex](./codex.md). Remote VMs use protected credential transfer instead.
3. Enter the details for your connection. Open **Advanced** to give it a name or specify a custom address.
4. Tap **Add provider**. If you signed in, the provider is added as soon as sign-in finishes.

mouaif then tests the connection. If it works, you return to the list. If it doesn't, the provider is still saved and you land on its form with the reason, so you can fix it or delete it.

### Connection status

The provider list shows how each connection is doing. Connections with a saved API key show a masked `API key: ••••••••` marker; open the provider to replace the key. The actual key is never sent to or displayed by the browser.


| Status | What it means |
|--------|---------------|
| **Connected · 42 models** | The provider answered and listed its models. |
| **Saved · can't be tested** | mouaif can't test this provider without sending a message: Anthropic and OpenRouter list their models whatever the key or sign-in. Send a message to confirm it works. |
| **Needs an API key** / **Needs sign-in** | The connection has no credential, and this provider requires one. |
| **API key rejected** / **Sign-in rejected** | The provider refused the credential. |
| **Can't reach the server** / **No answer from the server** | Nothing answered at this address. For a local server, check that it's running. |
| **Nothing found at this address** | A server answered, but not with a model list. Check the address. |

Open a connection and tap **Test saved settings** to test it again. It tests what is saved, not changes you haven't saved yet.

The built-in providers are:

- **OpenAI compatible** — any OpenAI-shaped endpoint. You add it as **OpenAI**, **LM Studio**, **llama.cpp**, or **Another OpenAI-compatible service**. Only OpenAI itself requires a key, see [Local OpenAI-compatible servers](./local-openai-servers.md).
- **Anthropic** — API key only. See [replacing legacy Claude sign-in](./oauth-anthropic.md).
- **Google Gemini** — API key. The connection's base URL drives both chat and the model catalog (a proxy, gateway, or regional host works), and OAuth accounts for Gemini are indexed under the `google` namespace the server uses.
- **Ollama** — local server, no API key required. The connection's base URL is used for both chat and its model catalog, so a server on another host (or a non-default port) lists *its* models.
- **Local command** — a trusted executable that receives chat JSON on stdin and returns NDJSON. Its declarative models appear without running it; only chat starts the process. See [Local command AI provider](./cli-provider.md).
- **OpenRouter** — one key for many upstream models, or browser sign-in, see [OpenRouter](./openrouter.md).
- **Azure OpenAI**, **Mistral**, **Groq**, **DeepSeek** — API key, see [Cloud model providers](./cloud-providers.md).
- **ChatGPT (Codex)** — official ChatGPT sign-in with dynamic client registration and a loopback callback on the local installation, followed by the public OpenAI model catalog and Responses API. A remote VM uses authenticated, passphrase-protected credential export/import instead of the browser's loopback; the destination host ID is replaced. Only valid version-2 credentials with the granted plan scope are eligible. Real-account behavior still requires validation with an eligible ChatGPT account; see [OpenAI Codex](./codex.md).

### Connect the same provider more than once

Tap **+ Add provider** again and make the same choice. Each connection keeps its own API key or signed-in account, base URL, model list and balance, so you can use a work and a personal account side by side, or an LM Studio server next to a llama.cpp one.

Give each connection a **Name**, under **Advanced**, so you can tell them apart. The name appears in Settings and in the model pickers, and you can change it at any time. Without a name, pickers show the connection's id. OpenAI, LM Studio and llama.cpp name themselves if you leave it empty.

The first connection of a provider has the provider's own id, such as `openai-compatible`. Later ones get `openai-compatible-2`, `openai-compatible-3` and so on. An id never changes, and you can't change a connection's provider after adding it.

### Add a model to a project

Open a project's settings, then its **Models** editor, and add an entry that names this provider and the model id you want. Use the connection's id as the provider. The live model catalog in the chat's model picker can also refresh and pull the provider's own list.

### Sign in with an account instead of a key

OpenRouter opens in your browser. You authorize mouaif and the issued key is stored on your computer. Finishing sign-in adds the provider. If you've already signed in, choose the account and tap **Add provider**, or tap **Sign in with another account**. To use two accounts at once, add a connection for each.

### Disabled subscription sign-ins and legacy ChatGPT credentials

Legacy Claude and [Copilot](./github-copilot.md) sign-ins cannot start, refresh, list models or send messages. Disabled sign-in and catalog routes return HTTP 410 (`EPROVIDER_DISABLED`). Existing connections remain visible for removal. For Claude, edit the connection and save a separately billed API key. For Copilot, add a supported provider and explicitly select it in chats and agents. No automatic billing switch or deletion occurs. Revoke old grants at the provider if no longer needed.

The old [ChatGPT device flow](./codex.md) and private backend are also retired. Existing legacy ChatGPT rows are preserved but cannot be refreshed, listed, or used for inference as official credentials. They require official Sign in with ChatGPT reauthentication or a validated protected import and must be stored as version 2 before use. Valid v2 credentials are evaluated separately; a validated identity without the plan-usage grant remains saved but cannot run inference.

## Where credentials are kept

- **API keys** are saved in the app's own settings store on the computer that runs mouaif (`~/.mouaif/store.sqlite`), never in a project folder. The web UI only learns whether a key is set; it never receives the key itself.
- **Sign-in tokens and MCP OAuth secrets** are encrypted in a dedicated credential table in the same app SQLite DB, not in settings responses. New sign-ins do not require a keychain.
- **API keys remain unencrypted in app settings.** Protect the DB, its separate credential key, and backups like password files. See [Credential storage](./credential-storage.md).
- Credentials normally leave that computer only in requests to the provider they belong to. The official ChatGPT remote-VM exception is an explicitly confirmed, authenticated, same-origin-protected transfer encrypted with a user-supplied passphrase (scrypt + AES-256-GCM). It is not an unprotected settings export or a full backup; the destination host ID is replaced. See [Credential storage](./credential-storage.md).
- **Delete** in the provider form removes a connection. Project models that use it stop working until you add it again.

## Related

- [Authentication](./authentication.md) — require a login to open mouaif.
- [Settings](./settings-ui.md) — the Providers screen.
- [App and project settings](./app-and-project-settings.md) — where provider connections live.
- [AI client](./ai-client.md) — the server-side proxy that talks to providers.
