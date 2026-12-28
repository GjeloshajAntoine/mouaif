# Share a project with another mouaif

## Overview

Share a project from the mouaif that has its folder, and add it on another mouaif. A folder on your home computer can then be used from a public mouaif, and from a phone anywhere.

- **The project runs on the machine that has the folder.** Chats, the agent loop, tools, files, git, hooks, MCP servers and skills all stay there.
- **The mouaif you use supplies the models.** Through the mouaif it was added on, a shared project uses that mouaif's providers and subscriptions, so the sharing machine needs no provider at all. Opened directly on the sharing machine, the project uses that machine's own providers.
- On the same machine or IPv4 LAN, scan the QR code or enter the invitation number. No environment variables or signaling service are needed. To share with a mouaif on another network, such as a public server, share by address: the recipient must be reachable at that address.

[App access](authentication.md) (`--auth`) is optional on either machine. Without it, anyone who can reach the app can manage shares. Enable it before exposing the app to a network.

## Usage

### Share a project (on the mouaif that has the folder)

1. On the project card, open the **⋯** menu and choose **Share project**.
2. No recipient address is needed for an invitation.
3. Choose what the share allows:
   - **Files only**: chats, files and git history. The shell, the terminal, project commands, MCP servers, hooks and scheduled or webhook turns are off.
   - **Files and shell**: also the shell, the terminal and project commands, within the project's own tool settings.
4. The sheet creates an invitation automatically. Show the QR or send the nine-digit number privately. Anyone who redeems it can accept the selected access, including shell if enabled. Invitations last 15 minutes and are consumed on the first connection attempt.

Changing access or requesting a new code waits for withdrawal of the previous invitation. If withdrawal fails, the old code may still work at its original access level. Retry **Stop showing** before closing.

The same sheet lists the project's shares with their state (**Waiting to be added** or **Added**), lets you change what a share allows, and has **Stop sharing**.

### Add the shared project (on the other mouaif)

1. Tap **+** (Add project), then **Join shared project**.
2. Scan the QR (camera permission and HTTPS or localhost required) or enter the invitation number. The scanner also offers number entry after 15 seconds.
3. Review the project and access level before accepting. If details are missing, tap **Refresh details** without reusing the invitation. **Not now** closes the review. Added projects appear with a **Shared from &lt;machine&gt;** label.

### Share by address

Use this when the other mouaif is a server outside your network, or when an invitation cannot be created. In the **Share project** sheet, open **Share by address instead** under the code. Enter a reachable recipient address, such as `mouaif.example.com` or `192.168.1.20:5732`. Send the first-time pairing code privately. The recipient enters it on the pending offer under **Join shared project**, not in the nine-digit field. If the code expires or the sheet is reopened, use **New pairing code** on the pending share. This replaces the previous code for that machine.

### After that

- Each WebRTC invitation is for one project. Subsequent manual shares to the same address need no pairing code.
- **Stop sharing** on the sharing machine removes the project from the other mouaif at once. **Leave shared project** in the card's **⋯** menu, on the other mouaif, does the same from that side. If the sharing machine is off, it is told when it is back.
- Changing what a share allows, or stopping it, also applies to a chat that is running: it loses the shell at once, or ends.
- Adding another project from the same mouaif does not interrupt chats that are running.
- When the sharing machine is off, the card shows **offline** and its chats cannot be read. It comes back on its own when the machine reconnects.
- The cost on a shared card is what the adding mouaif's providers were billed for that project.
- The project count at the top of the list includes shared projects.

There is no start flag and no separate machines page. The connection between two mouaifs is created by the first share, kept for later ones, and closed when the last share between them stops.

### What works through a share

| Works | Not through a share |
| --- | --- |
| Chats, streaming, subagents, re-entry into a running chat | App settings, providers, accounts, sign-in, restart |
| Files (editor, image preview), git history | Browsing folders, other projects |
| Project settings, prompts, agents, tool permissions | Inspector and its WebSocket, web preview of the sharing machine's `localhost` |
| Shell, terminal, git commit, project commands, MCP servers (**Files and shell** only) | MCP Apps, project tags |

## Borrowed providers

For ChatGPT, use **Sign in with ChatGPT** on the machine that added the project. The machine hosting the folder parses the response without needing its own ChatGPT login.

A chat of a shared project, used from the mouaif it was added on, never needs a provider on the sharing machine:

1. The sharing machine runs the turn as usual, up to the provider call.
2. It sends the model and chat IDs, provider, messages, tool list, thinking level, output cap and any agent or approval overrides. The adding mouaif resolves [model options](./model-preferences.md) against its own catalog and saved App, Project and Chat settings. These settings stay on the adding mouaif.
3. The adding mouaif checks that it offers that model (one of its configured models, or one in its provider's live model list), builds the request with its own credentials (refreshing an OAuth token if needed), calls the provider, and pipes the raw answer back.
4. The sharing machine parses the stream with the same parser it uses for its own providers.

- Cancelling a run, or the 3-minute idle timeout, cancels the provider call on the adding side. If the connection drops, both sides stop.
- Both machines check for [repeated tool calls](shell-tool.md#behavior). If the same short sequence keeps returning unchanged results, the turn stops with `ELOOP` before another provider call. You can send a new message in the same chat.
- If the adding mouaif has several connections of one provider, the chat uses the one picked for its model.
- A model the adding mouaif does not offer is refused with `EMODEL_NOT_OFFERED`. So the connection cannot be used to sign arbitrary requests with its credentials.
- The adding mouaif records each call's tokens and cost. The sharing machine prices the chat with the same pricing the adding mouaif sent back, so both sides show the same cost.
- The model picker of a shared project lists the adding mouaif's models. Dictation also uses the adding mouaif's providers.

### Scheduled wake-ups

A [wake-up or recurring task](scheduled-wakes.md) set in a shared chat uses the same model and provider as the chat, so it is billed to the adding mouaif, even when nobody has the chat open.

- If the two machines are not connected when it comes due, it waits and runs once they reconnect.
- If the project is no longer shared, or the share now allows files only, the wake is cancelled and the chat says so.
- This needs an up-to-date mouaif on the sharing machine. A wake set before the sharing machine was updated keeps using that machine's own providers: ask for it again.

## Rules

- If you enable `--auth`, finish account setup before sharing or adding projects.
- First-time codes are single use, expire after 15 minutes, and are void after 5 wrong answers. Wrong codes also count against the sign-in attempt limit of the adding mouaif.
- After the first code, each side stores the other's public key (Ed25519). Every later connection proves both identities by signing fresh nonces. If the key at a known address changes, the sharing machine refuses to connect.
- A forwarded request passes an allowlist of project-scoped routes, then the share's access level, then the project filter. It must name the shared project, and every file path it names must stay inside the project, after resolving symlinks. Only then does a handler run.
- On the sharing machine, a forwarded request and everything it starts runs as a *share caller*:
  - Tools a **Files only** share does not allow are not offered to the model, and are refused if called anyway. The chat's Tools panel shows the same thing: those tools are not listed, read as off, and no MCP server is shown.
  - `restart_app`, `list_projects` and app-scoped settings are refused on every share.
  - `change_working_folder` must stay inside the project.
- The sharing machine shows a push notification when one of its shares is added.
- The connection never carries provider credentials.

## Limits

- The adding mouaif sees chat content, because it makes the provider calls.
- Chat history lives on the sharing machine. When that machine is off, the chats cannot be read from the other mouaif.
- Webhook turns of a shared chat run on the sharing machine later, outside the request. They use the sharing machine's own providers.
- The `search_models` tool lists the sharing machine's provider catalogs, not the adding mouaif's.
- If the same folder path is already a registered project on the adding mouaif, adding is refused (`ESHARE_DIR_CONFLICT`).
- A live view of the sharing machine's browser is not available. NAT and firewall restrictions may prevent direct connectivity.

## Local discovery

With `MOUAIF_SHARE_SIGNAL` unset on both servers, mouaif discovers invitations using IPv4 multicast (UDP 5734). The number stays out of discovery packets and authenticates a temporary TLS connection on a dynamic TCP port for WebRTC setup. Keep the number private. Guest Wi-Fi isolation, container networks or firewalls can block discovery or direct connections.

## Optional signaling service for separate networks

Run the included signaling service on a trusted host (defaults to loopback port 5733):

```sh
node src/share-signal.js
```

Put it behind a private TLS WebSocket proxy or VPN. Restrict access to trusted participants; the broker has no accounts and can see invitation numbers, identities and network candidates. Allow idle WebSockets for at least 15 minutes. Set the same environment variable on both mouaif servers before startup:

```sh
export MOUAIF_SHARE_SIGNAL=wss://signal.example.org
```

Setting a broker replaces local discovery. Configure `MOUAIF_ICE_SERVERS` as a JSON array of ICE server objects for routed networks. The broker matches peers and relays negotiation, not project data. The servers then use the signed share protocol over a reliable WebRTC data channel.

`POST /api/share/invite` takes `projectDir` and `access` and returns `number` and `expiresAt`. `POST /api/share/cancel` and `POST /api/share/join` take `number`; joining returns the pending `shareId` and pairing `code` for the existing accept endpoint.
