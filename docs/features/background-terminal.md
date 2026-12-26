# Background terminal

## Overview

The CLI modal's shell keeps running after you close the sheet. An `npm install`, a test run, or a dev server survives going back to the chat, and reopening **Cli** reattaches to the same shell and shows what it printed while you were away.

## Usage

Both typing modes ask the keyboard to disable autocorrection. If double-tapping space still inserts a period, use the terminal’s extra **Space** key or disable the double-space shortcut in your keyboard settings.

1. Open the composer's File button → **Cli** and start a command.
2. Close the sheet (close button or **Escape**). The shell keeps running.
3. While the shell or any background CLI command (`shell` / `group_cli` with `async: true`) runs, the **Cli** row in the File menu shows a green badge with the running count.
4. Reopen **Cli**. The screen replays the buffered output, then continues live.
5. When background commands are available, tap the **Terminal** title beside the shell executable (for example, `/bin/sh`) to switch between the shell and those commands. Selecting a background command tails its log file live and lets you tap **Stop** to cancel it while running.
6. To let the chat's agent use this terminal, type `@`, pick **Terminal** and ask your question, then approve its request (see [Agent access](#agent-access)).
7. Tap **Stop** in the sheet header (and confirm) to kill the shell or the selected running background command.

## Behavior

The background log viewer keeps displayed output during connection and server failures. It shows a retry notice and resumes at the last successful byte offset after 2 seconds, doubling the delay up to 30 seconds. Missing jobs and access errors stop polling; switch away and back to try again.

- One shell per project. Reopening always returns the same session until it exits or is stopped.
- Background CLI commands started by the agent (`shell` or `group_cli` with `async: true`) also appear in the CLI modal's header title dropdown, with their live status (`running`, `done`, `stopped`, `exit <code>`) and live log output.
- Output is kept in a ring buffer of about 256 KB per session. When older output was dropped, the replay starts with `… earlier output dropped …`.
- A shell that exits on its own (`exit`, a crash) is removed; its exit line is part of the replay until then.
- Sessions live in server memory. Restarting mouaif, including the in-chat restart tool, stops them.
- A phone that suspends the tab loses nothing: the shell keeps running and the next open replays.
- CLI output is not written to chat traces.

## Agent access

The agent can work in your own terminal, the one this sheet shows, with two tools: `cli_read` (read its output) and `cli_send` (type a command or keys, then get back what it printed). It uses them for what only your live session has: a venv or env vars you set, a program waiting for input such as an npm one-time code or a `y/n` question, or something you started there. For ordinary commands it keeps using `shell` and `group_cli`.

**Access is per chat.** Each chat needs your permission, and it lasts until you revoke it, the shell stops, or 30 minutes pass without use. Other chats, scheduled wake-ups and webhooks don't share it.

**The agent asks in the chat.** When a chat without access calls either tool, a **Use your terminal** card appears with the agent's reason, the terminal, and the first input it wants to send. On the card you choose:

- **Read only** or **Read and type**. The level the call needs is preselected; a chat with read access that tries to type asks again.
- **Include earlier output**, off by default. The agent then sees only output printed after you allow it, so scrollback with tokens or env dumps stays private.

Then tap **Allow** or **Deny**. Allowing also runs the call that asked. Commands after that follow the tool's permission like any other tool: with **Ask** (the default), each `cli_send` shows its input on a card with **Once / Session / Always**; reading never asks again while access lasts. With no terminal open the tools answer at once and the agent is told to use `shell` or ask you to open **Cli**.

**Pointing the agent at it with `@`.** Type `@` in the composer and pick **Terminal** (first under **CLI**). The message gets a 🖥️ **Terminal** chip; its × takes it back out. Write your question as usual (*why did the build fail?*) and send. That turn the agent gets a note that you mean your open terminal, with whether this chat already has access, so it calls `cli_read` and the access card above appears. With no terminal open the note says so and the agent asks you to open **Cli**; with `cli_read` turned off for the chat it tells you that instead. The **CLI** category lists your open terminals only: `cli_read` and `cli_send` are native tools, so they are picked from **Tools** when you want to call one by hand. The sheet itself has no grant button: access is always asked for, and approved, in the chat.

**What you see while access is on:**

- A tinted strip under the header: *This chat can read and type here (from 14:05)* with **Revoke**, one row per chat. It updates live in every open tab.
- The **Cli** badge in the File menu shows ✦, even after the sheet is closed.
- Every line the agent typed is tinted with a ✦ in the left margin of the terminal.
- In the chat, each `cli_send` card shows what was typed and the output it got back (raw keys as `[keys sent: ^C]`), and each `cli_read` card the output it read.

**Typing at the same time.** If you typed in the last 2 seconds, the agent's input waits; the strip shows *waiting for you to stop typing*. After 15 seconds of continuous typing the send gives up and the agent is told to try again.

**Your shell history stays yours.** A command the agent types at the shell prompt starts with a space, so bash leaves it out of `~/.bash_history` and ↑ does not bring it back. What you type is saved as usual. This works on Linux, macOS and the BSDs with bash, zsh and fish, unless your own shell config turns it off (bash: a `HISTCONTROL` without `ignorespace` or `ignoreboth`; zsh: `unsetopt HIST_IGNORE_SPACE`). On Windows the terminal is `cmd.exe`, which saves no history. When one send holds several lines, only the first is covered.

**When a send returns.** By default `cli_send` adds Enter and waits until the shell's prompt is back. That is detected from the bracketed-paste marker bash and zsh print with their prompt; a shell without it (`dash`, `sh`) counts 2 seconds of quiet output as done. It also returns when output has been quiet for 5 seconds (often a program waiting for input), when the shell exits, or at its timeout (30 s by default, at most 120 s). In that last case the command keeps running and the agent reads it later with `cli_read`. Raw keys (`raw: true`, such as Ctrl+C) return right away. Output reaches the model with escape codes removed and capped at 16 KB.

## API

All routes sit behind the same access gate as every other `/api` route.

```text
GET  /api/tools/cli/session?projectDir=<abs>   start or reuse; returns { id, seq, agentGrants, ... }
POST /api/tools/cli/command  { projectDir, cmd, raw? }
POST /api/tools/cli/share    { projectDir, chatId?, level: 'read'|'write'|'off', history? }
     -> { ok, id, agentGrants }   grant or change a chat's access; 'off' revokes it (every chat without chatId)
POST /api/tools/cli/close    { projectDir }     explicit Stop
GET  /api/tools/cli/sessions[?projectDir=<abs>]
     -> { sessions: [{ id, projectDir, shell, interactive, startedAt, running, agentGrants, seq, bytes }] }
GET  /api/tools/cli/output?id=<sessionId>&since=<seq>
     -> { id, running, seq, firstSeq, dropped, bytes, chunks: [{ seq, stream, data, meta? }] }
GET  /api/tools/cli/jobs?projectDir=<abs>
     -> { jobs: [{ jobId, state, startedAt, finishedAt, exitCode, signal, logPath, workingDir, pid, label, cmd }] }
GET  /api/tools/cli/job-output?projectDir=<abs>&jobId=<id>&offset=<bytes>
     -> { jobId, state, exitCode, signal, pid, startedAt, finishedAt, logPath, label, cmd, offset, data }
POST /api/tools/cli/job-stop { projectDir, jobId }
```

Live `cli_output` frames on `GET /events` carry the same `seq`, so a client replays with `output`, then ignores live frames at or below the last replayed `seq`.

`agentGrants` entries are `{ chatId, chatTitle, level, history, grantedAt, lastUsedAt }`. Two extra `stream` values carry agent access:

- `agent` — buffered with a `seq`, `data: ""`, `meta: { chatId, chatTitle, input, raw }`. Written just before an agent send reaches the shell, so the sheet marks the row it echoes on. `cli_read` never returns it.
- `meta` — live only, no `seq`: `meta: { kind: 'grants', grants }` when access changes, `{ kind: 'waiting', chatId, waiting }` while a send waits for you to stop typing.

## Related

- [CLI modal](cli-modal.md) — the terminal this extends.
- [Restart from chat](chat-app-restart.md) — a restart drops running sessions.
