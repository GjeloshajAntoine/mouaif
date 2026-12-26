# CLI modal — implementation notes

> Agent-facing reference for [`docs/features/cli-modal.md`](../../features/cli-modal.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

Hardware keys are mapped by `keyForEvent` and passed to the same `sendKey`
handler as the on-screen key rows. The prompt's `data-own-tab` marker bypasses
modal focus cycling for plain Tab; Shift+Tab remains focus navigation.
`scripts/test-modal-hook.js` guards this wiring, and
`scripts/test-cli-suggest.js` checks the Tab mapping and local completion rules.

### Session lifecycle

- `GET /api/tools/cli/session?projectDir=<abs>` starts or reuses the per-project session and returns `{ id, projectDir, shell, interactive, startedAt, defaultDir }`. `interactive` is `true` when a pseudo-terminal backend loaded. It is diagnostic only; the modal shows no badge for it.
- `POST /api/tools/cli/command` with `{ projectDir, cmd, raw? }` writes one line to the session's stdin. `raw: true` omits the line terminator.
- `POST /api/tools/cli/close` with `{ projectDir }` kills the session (idempotent).
- **Access:** these routes sit behind the app's access protection (session login and same-origin/CSRF checks), like every `/api/*` route. They do **not** consult the project's **Shell** tool Off/Ask/Allow mode. That mode governs what the *model* may run; the CLI modal is typed by the signed-in user, so it is treated like a terminal on the host.
- The session is keyed by the project's **real** path: `session` resolves symlinks with `realpath`, and `command` / `close` resolve the `projectDir` they receive the same way, so a project opened through a symlink reaches (and closes) the same shell.
- Output is broadcast over the `GET /events` SSE channel as `cli_output` frames `{ id, stream, data }`, filtered client-side by session id. A PTY merges stdout and stderr, so every chunk is labelled `stdout`; the piped fallback keeps a separate `stderr` channel.

The session helpers live in [src/server-handlers-tools.js](../../../src/server-handlers-tools.js) (`ensureCliSession`, `writeCliCommand`, `attachCliStream`, `closeCliSession`), the pseudo-terminal shim in [src/pty.js](../../../src/pty.js). The modal is [frontend/src/components/chat/CliModal.jsx](../../../frontend/src/components/chat/CliModal.jsx), and the stateful ANSI/VT screen decoder it renders through is `CliScreen` in [frontend/src/components/chat/utils.js](../../../frontend/src/components/chat/utils.js).

### Pseudo-terminal

The session is spawned on a pseudo-terminal by [src/pty.js](../../../src/pty.js). Over pipes (`stdio: ['pipe', ...]`) the child is **not** a TTY, so a prompting program gets an immediate EOF — `read` returns an empty answer and `npm publish` refuses to prompt at all, answering `EOTP` with a **redacted** `…/auth/cli/***` URL (npm's `@npmcli/redact` masks the one-time token before printing it; the `*` characters are npm's placeholder, not the modal's).

`src/pty.js` selects a platform backend. On POSIX it uses a tool the host already has, avoiding a native-addon build. On Windows it uses the optional `node-pty` package and its published x64/ARM64 ConPTY prebuilds, so a normal `npx mouaif` installation does not need Python or Visual Studio Build Tools. A missing or unsupported optional binary does not fail installation; that host uses the existing piped fallback.

The POSIX backends are tried in order, and the first that passes a one-time probe is kept (the probe command must see a terminal on **both** stdin and stdout and hand back its exit code):

| Backend | Where | What runs |
| --- | --- | --- |
| `node-pty` / ConPTY | Windows x64 and ARM64 | the platform prebuild shipped by `node-pty` |
| util-linux `script` | every Linux distro and base image | `script -qefc "<cmd>" /dev/null` |
| BSD `script` | macOS, FreeBSD, OpenBSD, NetBSD | `script -q /dev/null /bin/sh -c "<cmd>"` |
| `python3` `pty` | any POSIX host with Python (a stripped container without util-linux) | a small `pty.fork()` relay passed with `python3 -c` |

```bash
# the util-linux case, roughly:
script -qefc "stty rows 30 cols 100; exec '/bin/bash' '-i'" /dev/null
```

`-c` runs the shell on a pty slave, `-e` propagates the child's exit code, `-f` flushes each write so output is not delayed, and `-q` drops the "Script started" banner. `script` sizes the pty from its own stdin, which is a pipe here, so the grid would read `0 0`; the `stty` step sets it to 100×30 first, and `exec` keeps the shell's exit code. The python3 relay sets the same grid with `TIOCSWINSZ`, forwards SIGTERM/SIGHUP to the shell as SIGHUP, and exits with the shell's status. `TERM` is inherited, or set to `xterm-256color` when it is empty or `dumb`. Closing the session signals every process in the terminal session `script` created (found through `/proc`, before anything is signalled): SIGHUP and SIGTERM first, then SIGKILL after a one-second grace period. An interactive shell gives each job its own process group, so signalling `script`'s group alone would miss a backgrounded job (`npm run dev &`); the session id is what they all share. A program that called `setsid()` itself (a daemon) has left the session on purpose and keeps running.

Backend resolution runs once, at the first session. Windows loads `node-pty`; POSIX probes the command-based backends. If none is available, the session falls back to a **piped** child (`interactive: false`). Everything non-interactive works identically in that degraded mode, but prompting programs cannot ask a question and npm prints its link masked.

### Line terminator

`writeCliCommand` is the single place the terminator is chosen: CRLF for `cmd.exe` on Windows, LF for sh/bash on POSIX. Writing CRLF to a POSIX shell makes the trailing `\r` part of the command token (`ls\r` → `command not found`), which is why the rule lives in one shared helper rather than at each call site.

### Stdin owner and echo line

On a pty the shell's line editor echoes what is typed at its prompt, and a program that turns echo off (`read -s`, `sudo`, npm's OTP prompt) shows nothing. The modal therefore writes **no** echo line of its own on a pty — an earlier version did, which showed every command twice and printed hidden answers as `❯ secret123`. Only a **piped** session (`interactive: false`) gets the modal's `❯ <cmd>\n` line, because nothing else echoes there.

Who reads stdin is tracked as `owner` in [CliModal.jsx](../../../frontend/src/components/chat/CliModal.jsx):

| `owner` | Source | Meaning |
| --- | --- | --- |
| `'shell'` | `ESC [?2004h` in the output | bash (readline ≥ 8.1) / zsh (≥ 5.1) enabled bracketed paste: its prompt is waiting |
| `'program'` | `ESC [?2004l` in the output | the shell accepted a line and a command is running |
| `'piped'` | `interactive: false` from the session endpoint | no TTY, nothing can prompt |
| `null` | session start on a pty, `exit` frame, or a shell that never sends the markers (dash) | unknown |

`lineEditorState(tail, chunk)` in [cliKeys.js](../../../frontend/src/components/chat/cliKeys.js) finds the last marker in one chunk plus a carry of `marker.length - 1` bytes, so a marker cut across two SSE frames is still seen, only once, and the per-chunk cost does not grow with the session's output. `owner` is a real statement from the child, not a guess from what the output looks like.

`!!` is left to the shell's own history expansion (pty only; a piped `sh -c`-style child and `cmd.exe` have none).

### Suggestions

`frontend/src/components/chat/cliSuggest.js` is pure (no Preact, no DOM) and is unit-tested by `scripts/test-cli-suggest.js`. Two client-side sources, no new endpoint:

- **history** — a short list in the modal's state, updated by `rememberCommand(history, cmd, owner)` when Enter sends a line: newest first, de-duped, capped at `MAX_HISTORY` (40). A line is kept only when `owner` is `'shell'` or `'piped'`, so an answer typed to a program — possibly a password — never becomes a chip; blank lines and history expansions (`!!`, `!git`) are skipped, and so is the rest of a line a readline key already pushed to the shell (`lineDirtyRef`), whose full text the modal no longer knows. The history is never read back from the screen: that would re-split the whole output on every chunk and pick up anything a program echoed.
- **names** — the top level of the project, from `GET /api/files?projectDir=…` (the endpoint [FileEditor.jsx](../../../frontend/src/components/FileEditor.jsx) already browses with), fetched once after the session starts so a slow listing cannot delay the terminal. Hidden dot-entries are skipped; a directory is offered as `name/`.
- **`dirEntries`** — the names of the directory the current line is completing *inside* (`{ relDir, names }`), so Tab can continue inside it (`src/comp` → `src/components/`). `listDirFor(line, cache)` in [cliSuggest.js](../../../frontend/src/components/chat/cliSuggest.js) reads the line's trailing word and names the directory to list — `git add src/components/` → `src/components`, `ls src/comp` → `src`, `frontend/` → `frontend` (a word that *is* a folder), a `./` prefix dropped, an absolute path kept absolute, a bare name `null`. `complete()` calls `fetchDir` for that directory on **every** Tab, not only when a completion lands on one: `frontend/` typed by hand is a dead end otherwise. `fetchDir` is synchronous from a `Map` cache of listings the sheet has already fetched and only round-trips on a first visit — that visit is the tap whose completion *reveals* the directory, which cannot use its children anyway. Returning to a directory visited earlier is therefore free, which matters because a Tab that does nothing reports "only this folder and the ones already opened are searched" and must not lie about a folder it has listed.

Claims scoping: `namesIn(dirEntries, word)` matches a word only when it lies inside `dirEntries.relDir` (or *is* it — `src` completes to `src/`), and returns the whole word up to the names being appended, prefix included. That last part is load-bearing: without it a name-phase completion drops the command, and `ls src/` becomes `src/`.

`suggestionsFor({ draft, history, entries, dirEntries })` filters by the draft (substring, prefix matches first, source order inside a rank), drops a candidate equal to the draft, de-dupes and caps at `MAX_SUGGESTIONS` (7). It never refuses to run anything: a chip only calls `applySuggestion`, which rewrites `.cli__prompt` — **Enter is still the decision**.

A draft whose trailing word *names a listed folder* — `src`, `src/`, or a partial segment inside it (`src/comp`) — short-circuits to that folder's contents instead: `folderToList(dirEntries, word)` returns `{ head, names }`, and each chip is the whole line with a name appended (`ls src/` → `ls src/components/`). This is the phone's `ls`: Tab can only say "no further completion" at `src/`, which is true and useless without a way to see inside.

### Key row

`frontend/src/components/chat/cliKeys.js` holds the twelve keys as one table (`CLI_KEYS`), so each byte sequence lives in exactly one place:

| id | row | label | sequence | app-cursor form | local action (at the shell) |
| --- | --- | --- | --- | --- | --- |
| `esc` | 1 | `Esc` | `\x1b` | | `clear` — empty the field |
| `tab` | 1 | `Tab` | `\t` | | `complete` |
| `int` | 1 | `^C` | `\x03` | | — (always sent, clears the draft) |
| `eof` | 1 | `^D` | `\x04` | | — |
| `susp` | 1 | `^Z` | `\x1a` | | — |
| `ff` | 1 | `^L` | `\x0c` | | — |
| `left` | 2 | `←` | `\x1b[D` | `\x1bOD` | `caret-left` |
| `up` | 2 | `↑` | `\x1b[A` | `\x1bOA` | `history-up` |
| `down` | 2 | `↓` | `\x1b[B` | `\x1bOB` | `history-down` |
| `right` | 2 | `→` | `\x1b[C` | `\x1bOC` | `caret-right` |
| `pgup` | 2 | `PgUp` | `\x1b[5~` | | `page-up` — scroll the output |
| `pgdn` | 2 | `PgDn` | `\x1b[6~` | | `page-down` |

`keyPayload(key, { program, appCursor })` decides what a tap does. With `program` false (the shell's line editor owns stdin, the session is piped, or nobody has said yet) a key with a `local` action returns `{ seq: '', local }` and `sendKey` in [CliModal.jsx](../../../frontend/src/components/chat/CliModal.jsx) runs it on the field: `completeLocally` / `stepHistory` from [cliSuggest.js](../../../frontend/src/components/chat/cliSuggest.js), caret moves, output scrolling, clearing. Nothing reaches the child until Enter. With `program` true every key returns its sequence (the `app` form when `appCursor`) and is written with **`raw: true`**, so `writeCliCommand` appends no terminator. `^C` returns `clearDraft: true` in both modes.

`program` is `owner === 'program'` (bash/zsh switched bracketed paste off — `lineEditorState`) **or** `CliScreen.isFullScreen` (the alternate screen, `ESC[?1049h`). `appCursor` follows DECCKM (`ESC[?1h` / `ESC[?1l`) through `cursorKeyMode(tail, chunk)`, which carries a cut marker across chunks the same way `lineEditorState` does.

The full-screen half of that latch is cleared by the shell's own `ESC[?2004h`. A program that is **killed** — `^C` in `less`, `top`, `htop` — never writes `ESC[?1049l`, and the latch would stay on for the rest of the session: every key would keep writing raw bytes at a shell that is back at its prompt, which reads as "the Tab button does nothing". `CliScreen` handles the marker itself, in stream order, and restores the ordinary screen. vim switches bracketed paste on too, but before it draws, so the marker only counts once the full-screen program has printed something.

Why the earlier row failed: Tab and ↑/↓ were hard-wired to the local field, so while `less`, `top`, `vim` or an interactive picker ran they did nothing at all — the row only dimmed them. Esc was always sent, and at a bash prompt a bare ESC is readline's Meta prefix, so the next letter typed was eaten (`Esc`, `ls` → `M-l` + `s`). At the shell Esc now clears the field instead.

Hardware keys go through the same table: `keyForEvent(e)` maps unmodified Tab, arrows and PgUp/PgDn to their row key, and the prompt's `keydown` calls `sendKey`. ←/→ at the shell are left to the browser's own caret handling. Escape is not mapped — the sheet's `useModal` closes on it.

Every control in both rows cancels `mousedown` (`keepEditorFocus`) so the browser cannot move focus to the button — on iOS and Android that would close the soft keyboard on every tap. The prompt is **never disabled**: disabling a focused input blurs it, and a `focus()` issued later from a fetch callback runs outside the user gesture, which iOS will not honour with a keyboard. Instead every write goes through one promise chain (`queueRef` / `post`), so taps reach the shell in the order they were made and `^C` is never blocked behind the request it is meant to interrupt.

While a program owns stdin the rows get `.cli__keys.is-prompt` (an accent border, nothing dimmed) and the hint reads `Keys go to the running program — ^C stops it, Esc leaves it.` The header's close button (`.cli__iconbtn`) is pinned to `--tap` (44 px).

### Silent no-ops are reported

`candidatesFor` / `completionReport` in [cliSuggest.js](../../../frontend/src/components/chat/cliSuggest.js) return not just what Tab would complete but *why* it cannot: `'completed'`, `'ambiguous'` (several candidates agree on nothing more than the typed text), `'none'`, `'empty'`, plus `list` — the matches as the user would type them, whole paths and commands included. `completeLocally` is a thin wrapper over the same candidate step, so the two cannot disagree about what Tab would have done.

`complete()` in [CliModal.jsx](../../../frontend/src/components/chat/CliModal.jsx) puts the result in the **prompt** rather than the terminal (see "Tab is a walk over the candidates" above). `showNotice` remains for the one case with nothing to put there — a Tab that found no candidate at all — in the hint line under the key rows (`.cli__hint--notice`, cleared by typing, replacing the mode hint so the sheet's height never changes).

### Tab is a walk over the candidates

`cycleStep(session, current, history, entries, dirEntries)` in [cliSuggest.js](../../../frontend/src/components/chat/cliSuggest.js) is one Tab's work: with no run in progress it is the ordinary completion (`completeLocally`, first and then the matches); with one in progress it advances to the next match and wraps. `cycleList(report)` puts the completion first and the matches after it, so the first tap keeps its meaning, and `session` (`{ list, index }` in `cycleSessionRef`) freezes the list — recomputing it against the text a previous tap wrote is what made it append to itself (`frontend/public/` → `frontend/public/public/`). A run whose list has a single name is abandoned instead of repeating, so a listing that lands after the first tap is picked up by the next one. Typing, ↑/↓ recall, a chip, Enter and Ctrl+Enter all call `endCycle`.

The folder that answers a line is **derived**, never stored as a second state variable: `listingFor(line, dirsRef.current)` looks the line's trailing word up in the cache (`frontend/`), then the folder it lives in (`src/comp` → `src`), and `dirEntries` is `useMemo` over `[cmdText, dirsVersion]`. That is what keeps the parent's listing alive after a completion walks into a subfolder — the previous `setDirEntries` overwrote it, which emptied the chip row at `ls frontend`. `fetchDir` reserves a cache entry before the request (so a second tap does not refetch) and bumps `dirsVersion` when a listing lands.

`namesIn` answers only for the folder a word actually lives in (`folderOf`: `src/comp` → `src`, `src/components/C` → `src/components`, `src/components/` → `src/components`), so a parent's listing can never complete a child's name into a path that does not exist; the modal fetches the deeper folder and a later Tab uses it.

### Screen decoding

`CliScreen` keeps the state a terminal keeps, on the same 100×30 grid as the pty (`CLI_COLS` / `CLI_ROWS` must match `COLS` / `ROWS` in `src/pty.js`). It is a plain-text view: colours are dropped.

- **Line editing.** `ESC[nP`, `ESC[n@` and `ESC[nX` (delete, insert, erase characters) are what bash sends when a line is edited or a shorter command is recalled. Ignoring them left the tail of the old line on screen (`ls /tmp/nonelonger command here`).
- **Wrapping.** Text wraps at column 100, because the shell moves up a row to redraw a wrapped line. The row is flagged `wrapped` and rendered joined to the next one, so the sheet wraps it to its own width and a copied URL has no line break.
- **Positions** (`ESC[H`, `ESC[nd`) count from the top of the visible 30 rows, not of the scrollback. `top` redraws this way without the alternate screen.
- **Full-screen programs** draw on their own screen. The ordinary one comes back when they end, as in any terminal. Scroll regions, insert/delete line and reverse line feed are applied, so scrolling back in `less` moves the page.
- **Characters.** Tabs move to the next stop of 8, the line-drawing charset (`ESC ( 0`) becomes box characters, and CJK characters and emoji take two cells.
- **Blank lines** inside the output are kept; blank rows before and after it are dropped.

A bare line feed also returns to column 1 on the ordinary screen, since a piped session sends no `\r`; on the alternate screen it only goes down.

The agent's `cli_read` has its own, smaller version: `toPlainText` in [src/tools/cliSession.js](../../../src/tools/cliSession.js) applies the edits within each line and does not follow moves between lines.

Output reaches the modal in arbitrary chunks, so a token can be cut anywhere. Both layers hold an incomplete token until the rest arrives, so nothing half-finished is ever rendered as text:

- **Bytes → text (server).** `attachCliStream` decodes each channel through its own `StringDecoder`, so a multi-byte UTF-8 character split across two chunks (`é`, `✓`, an emoji, a TUI's box-drawing border) is joined instead of becoming two `�`. A dangling partial character is flushed before the `exit` frame.
- **Text → screen (browser).** `CliScreen.write()` keeps any unterminated sequence in `pending` and completes it on the next chunk. That covers CSI (`ESC [ … final`, and the 8-bit `U+009B` form), OSC (window titles, `OSC 8` hyperlinks) terminated by BEL or `ESC \`, the DCS / SOS / PM / APC control strings, one-byte designators such as `ESC ( B`, and a lone `ESC` at the very end of a chunk. A malformed CSI is abandoned at the first byte that cannot belong to it, and an unterminated control string is dropped once it passes 8,192 code points, so neither can swallow the output that follows.

```text
chunk 1: "build \x1b"      chunk 2: "[32mok\x1b[0m"
before:  build [32mok      after:  build ok
```

### Limits

- A PTY has a fixed grid size (100×30). The modal does not yet report its own dimensions, so `resize` is not driven from the browser.
- Some single-key prompts (a `y/n` confirmation that reads raw mode) expect the key byte alone — use **Ctrl+Enter** so no trailing newline is sent.
- **Ctrl+Enter** (the raw single-key send) is a desktop chord: a soft keyboard cannot produce it, which is why the key row exists — `^C` and `^D` reach the two bytes that matter most, and the suggestion row removes the need to retype a command at all.
- The suggestion and key rows are fixed the sheet's height, so on a short viewport (a phone with the keyboard up) the terminal output is what shrinks; both rows keep their 44 px targets and never scroll out of reach.
