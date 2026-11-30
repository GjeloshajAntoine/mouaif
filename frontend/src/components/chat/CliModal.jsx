// mouaif web — CLI modal (Command Prompt-style interactive terminal)
//
// Full-screen overlay like the Git modal. Opens a persistent shell
// session on the server for THIS project — the default working
// directory is the project root, so every command runs there. Output
// streams in over the /api/events SSE channel; each prompt line you
// type is POSTed to /api/tools/cli/command and executed by the same
// persistent child process (cmd.exe on Windows, the user's $SHELL on
// POSIX).
//
// The session starts on mount, closes when the modal unmounts or the
// user taps the close button. The screen shows a live terminal readout
// with the shell label + project dir in the header.
//
// On a phone this modal is the app's one *terminal*, and a phone keyboard has
// no Escape, Tab, arrow or Ctrl key — so the sheet carries the rows a hardware
// keyboard would have provided:
//
//   * a **suggestion row** above the prompt (the commands this session sent to
//     the shell, the project's own top-level names from GET /api/files), which
//     saves re-typing a command on a keyboard that covers most of the screen —
//     see ./cliSuggest.js. A chip only rewrites the field; Enter still runs it.
//   * two **key rows** under the prompt (Esc Tab ^C ^D ^Z ^L / ← ↑ ↓ → PgUp
//     PgDn). While the shell owns the line, Tab, the arrows, the Page keys and
//     Esc edit the *field itself* (complete, recall, move the caret, scroll the
//     output, clear), so nothing reaches the child until Enter; while a program
//     owns stdin, every key is a raw write of its VT sequence, so `less`, `top`
//     or `vim` can be driven from a phone — see keyPayload in ./cliKeys.js.
//
// Who reads stdin is taken from the shell itself: on a pseudo-terminal bash and
// zsh switch bracketed paste on at their prompt and off when a command starts
// (lineEditorState in ./cliKeys.js), and a full-screen program enters the
// alternate screen. That decides which mode the keys are in, and whether a
// sent line is remembered — an answer typed to a program (a password, a
// one-time code) never becomes a suggestion.
//
// A pty echoes the shell's command line itself, so the modal writes its own
// `❯ cmd` echo line only for a piped session, which echoes nothing.
//
// Two ways to type (the header's textbox toggle picks one, remembered per
// browser):
//
//   * **direct** (the default on a pty) — you type into the terminal itself.
//     Each keystroke is written to the shell as it happens and the shell's own
//     line editor echoes, edits, completes and recalls, with a caret drawn where
//     the shell's cursor is. An invisible shadow field holds the keyboard (see
//     directInput / directKeyFor in ./cliKeys.js), and the key rows send raw
//     bytes.
//   * **textbox** — the line is composed in a field under the output and only
//     reaches the shell on Enter, with the suggestion row and in-field Tab/↑/↓
//     described above. A piped session (no pty, so nothing echoes a keystroke)
//     always uses it.

import { h } from 'preact';
import { useState, useEffect, useMemo, useRef, useCallback } from 'preact/hooks';
import { fetchJson, shareUrl } from '../../api.js';
import { useModal } from '../../hooks/useModal.js';
import { useVisualViewport } from '../../hooks/useVisualViewport.js';
import { CLI_KEYS, DIRECT_SENTINEL, applyModifiers, cursorKeyMode, directInput, directKeyFor, keepEditorFocus, keyForEvent, keyPayload, lineEditorState, pasteBytes, splitTypedTab } from './cliKeys.js';
import { rememberCommand, suggestionsFor, completeLocally, cycleStep, completionReport, listDirFor, listingFor, stepHistory } from './cliSuggest.js';
import { CliScreen } from './utils.js';

// completionNotice(report) → the one line shown under the prompt when Tab could
// not advance the line, or '' when there is nothing to say.
//
// A silent no-op is the worst outcome: on a phone a Tab that does nothing looks
// exactly like a Tab that is broken, and the user has no way to tell the app
// which one it is. Saying "no match" also documents the rule the row follows —
// only an already-listed directory is searched, so a path into one that was
// never opened is expected to say so rather than look dead.
// The textbox preference, per browser. Direct is the default, so only the
// opt-in is stored.
const TEXTBOX_KEY = 'mouaif.cli.textbox';
function readTextboxPref() {
  try { return localStorage.getItem(TEXTBOX_KEY) === '1'; } catch { return false; }
}
function writeTextboxPref(on) {
  try { localStorage.setItem(TEXTBOX_KEY, on ? '1' : '0'); } catch { /* storage unavailable */ }
}

// paintScreen(el, text, cursor) — put the terminal text into the <pre>, with
// the shell's cursor as a <span> when `cursor` is an index into `text`. The
// cursor cell shows the character under it (a space past the end of a line),
// so the caret sits on the text rather than pushing it along.
function paintScreen(el, text, cursor, marks) {
  if (marks && marks.length) { paintMarked(el, text, cursor, new Set(marks)); return; }
  if (cursor == null || cursor < 0) { el.textContent = text; return; }
  const at = Math.min(cursor, text.length);
  const under = text.charAt(at);
  const onText = under && under !== '\n';
  el.textContent = '';
  if (at) el.appendChild(document.createTextNode(text.slice(0, at)));
  const caret = document.createElement('span');
  caret.className = 'cli__cursor';
  caret.textContent = onText ? under : ' ';
  el.appendChild(caret);
  const rest = text.slice(onText ? at + 1 : at);
  if (rest) el.appendChild(document.createTextNode(rest));
}

// paintMarked — paintScreen with the agent's rows (cli_send) set apart: each
// sits in a span the stylesheet tints and prefixes with ✦, so the marker is
// never part of the text (copying, the cursor index and widths are unchanged).
function paintMarked(el, text, cursor, marked) {
  el.textContent = '';
  const lines = text.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const host = marked.has(i) ? document.createElement('span') : el;
    if (host !== el) { host.className = 'cli__agent-line'; el.appendChild(host); }
    const at = cursor != null && cursor >= offset && cursor <= offset + line.length ? cursor - offset : -1;
    if (at === -1) {
      if (line) host.appendChild(document.createTextNode(line));
    } else {
      if (at) host.appendChild(document.createTextNode(line.slice(0, at)));
      const caret = document.createElement('span');
      caret.className = 'cli__cursor';
      caret.textContent = at < line.length ? line.charAt(at) : ' ';
      host.appendChild(caret);
      if (at + 1 < line.length) host.appendChild(document.createTextNode(line.slice(at + 1)));
    }
    if (i < lines.length - 1) el.appendChild(document.createTextNode('\n'));
    offset += line.length + 1;
  }
}

// The agent-access mark (header button, strip rows). An SVG rather than the
// ✦ character, which some phone and container fonts lack.
function agentSparkle(size) {
  return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true' },
    h('path', { d: 'M12 3c-.35 3.1-1.85 4.6-4.95 4.95 3.1.35 4.6 1.85 4.95 4.95.35-3.1 1.85-4.6 4.95-4.95C13.85 7.6 12.35 6.1 12 3Z', fill: 'currentColor' }),
    h('path', { d: 'M18.5 12.5c-.2 1.6-.9 2.3-2.5 2.5 1.6.2 2.3.9 2.5 2.5.2-1.6.9-2.3 2.5-2.5-1.6-.2-2.3-.9-2.5-2.5Z', fill: 'currentColor' })
  );
}

function completionNotice(report) {
  const n = report && typeof report.candidates === 'number' ? report.candidates : 0;
  switch (report && report.reason) {
    case 'empty': return 'Nothing to complete — type part of a command or a path.';
    // This is not a dead end and must not read like one: the word already names
    // a directory whole, and the suggestion row now shows what is inside it, so
    // the next step is a tap on a name rather than another Tab.
    case 'ambiguous': return n > 1
      ? 'Complete — ' + n + ' inside this folder; tap one below.'
      : 'Nothing more to complete — tap a name below.';
    case 'none': return 'No match here — only this folder and the ones already opened are searched.';
    default: return '';
  }
}

function jobDisplayName(job) {
  if (!job) return 'Background CLI';
  if (job.label) return job.label;
  if (job.cmd) return job.cmd;
  if (job.logPath) {
    const base = String(job.logPath).split('/').pop() || '';
    const m = base.match(/^\d+-\d+-(.+)\.log$/);
    if (m && m[1]) return m[1].replace(/-/g, ' ');
    if (base) return base;
  }
  return job.jobId || 'Background CLI';
}

function jobStateLabel(state, exitCode) {
  if (state === 'running') return 'running';
  if (state === 'completed') return 'done';
  if (state === 'cancelled') return 'stopped';
  if (state === 'lost') return 'lost';
  if (state === 'failed') return exitCode != null ? ('exit ' + exitCode) : 'failed';
  return state || '';
}

export function CliModal(props) {
  // `chatId`: the chat the sheet was opened from — the one a grant made here
  // goes to (docs/features/background-terminal.md, "Agent access").
  const { projectDir, chatId, onClose } = props;

  // 'shell' shows the interactive terminal; a jobId shows that background CLI's log.
  const [activeTarget, setActiveTarget] = useState('shell');
  const [bgJobs, setBgJobs] = useState([]);
  const [jobText, setJobText] = useState('');
  const [jobLoading, setJobLoading] = useState(false);
  const [jobState, setJobState] = useState(null);
  const jobOffsetRef = useRef(0);
  const jobOutRef = useRef(null);
  const jobPinnedRef = useRef(true);

  const [loading, setLoading] = useState(true);
  // `textbox` — the user's choice of the line field over typing into the
  // terminal; `interactive` — the session is a pty. Direct typing needs both a
  // pty (a piped child echoes nothing) and the choice not made.
  const [textbox, setTextbox] = useState(readTextboxPref);
  const [interactive, setInteractive] = useState(false);
  // Chats that may read / type in this terminal (server: src/tools/cliSession.js),
  // the chats whose send is held while the user types, and the grant row.
  const [grants, setGrants] = useState([]);
  const [agentWaiting, setAgentWaiting] = useState({});
  const [offerOpen, setOfferOpen] = useState(false);
  const [offerHistory, setOfferHistory] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState('');
  const direct = interactive && !textbox;
  const directRef = useRef(null);       // the shadow field direct mode types into
  const [directFocused, setDirectFocused] = useState(false);
  const [error, setError] = useState('');
  const [shellLabel, setShellLabel] = useState('');
  const [dirLabel, setDirLabel] = useState(projectDir || '');
  // The session's own commands, newest first — the history half of the
  // suggestion row and what ↑/↓ recall from (see rememberCommand in
  // cliSuggest.js).
  const [history, setHistory] = useState([]);
  // `entries` — the project's top-level names, the file half of the suggestion
  // row (`null` until the listing answers: a fetch that has not happened
  // invents no chips).
  const [entries, setEntries] = useState(null);
  // `dirsRef` caches every listing the sheet has fetched (dir → names), so
  // returning to a folder the user visited earlier is synchronous and free — and
  // so the *parent* folder is still there after a completion walks into a
  // subfolder. It is bounded by the folders actually opened, not by the project's
  // size. `[dirsVersion]` bumps when the cache changes, which is what re-derives
  // `dirEntries` below.
  const dirsRef = useRef(null);
  if (!dirsRef.current) dirsRef.current = new Map();
  const [dirsVersion, setDirsVersion] = useState(0);

  // Where the field sits in the ↑/↓ walk over the session's own history: -1
  // means "not walking" (the field holds a fresh line). Reset whenever the user
  // types or sends, so the next ↑ starts from the newest command.
  const recallIndexRef = useRef(-1);

  const outRef = useRef(null);       // <pre> terminal output
  const inputRef = useRef(null);
  const sessionIdRef = useRef(null);
  const evtSourceRef = useRef(null);
  // Highest output seq already written to the screen (replay + live).
  const lastSeqRef = useRef(0);
  const [outBuffer, setOutBuffer] = useState('');   // accumulated output
  // Who is reading the session's stdin: 'shell' (its line editor is waiting),
  // 'program' (a command is running and may be asking a question), 'piped' (no
  // pseudo-terminal — nothing can prompt), or null (unknown: not started yet,
  // exited, or a shell that never says). On a pty the shell says so itself by
  // switching bracketed paste on and off around every command line (see
  // lineEditorState in cliKeys.js). The key row dims Tab and ↑/↓ for
  // 'program', and the suggestion row only remembers lines sent to 'shell' or
  // 'piped', so a program's answer — possibly a password — is never kept.
  const [owner, setOwner] = useState(null);
  const ownerRef = useRef(null);
  const editorTailRef = useRef('');
  const setOwnerBoth = useCallback((next) => {
    if (ownerRef.current === next) return;
    ownerRef.current = next;
    setOwner(next);
  }, []);
  const interactiveRef = useRef(false);
  const appCursorRef = useRef(false);
  const cursorTailRef = useRef('');

const screenRef = useRef(null);
if (!screenRef.current) screenRef.current = new CliScreen();
// Whether the user is "pinned" to the bottom. True while output streams
// normally (the last frame fills the view, so new rows scroll into view).
// Once the user drags up to read history, stop auto-scrolling so the view
// isn't yanked down on every refresh (the "scroll but refreshes" symptom).
const pinnedRef = useRef(true);
  // writeOut(text) — the single sink for everything that reaches the screen:
  // session output, the piped session's echo line, and request errors.
  const writeOut = useCallback((text) => {
    if (!screenRef.current) screenRef.current = new CliScreen();
    screenRef.current.write(String(text == null ? '' : text));
    setOutBuffer(screenRef.current.render());
  }, []);
  const appendOut = useCallback((text, stream) => {
    if (!screenRef.current) screenRef.current = new CliScreen();
    // The agent is about to type (cli_send): mark the row its keys echo on.
    if (stream === 'agent') {
      screenRef.current.markAgentRow();
      setOutBuffer(screenRef.current.render());
      return;
    }
    if (stream === 'exit') {
      // Record the exit status as a trailing scrollback line below the current
      // frame (a TUI leaves its last frame in the grid, so it stays readable).
      // The shell is gone, so what is on screen is no longer a live prompt.
      screenRef.current.write('\r\n\u00A0\u2514\u2500 process exited with code ' + text + '\n');
      setOutBuffer(screenRef.current.render());
      setOwnerBoth(null);
      return;
      }
      // On a pty, follow the shell's bracketed-paste markers to know who owns
      // stdin. The scan is over this chunk plus a few carried bytes, never the
      // whole buffer, so a long build costs the same per chunk as a short one.
      if (interactiveRef.current && stream !== 'stderr') {
      const next = lineEditorState(editorTailRef.current, text);
      editorTailRef.current = next.tail;
      // The shell says its line editor is waiting again. A killed full-screen
      // program never wrote its restore sequence, so the screen is dropped out
      // of full-screen here too — otherwise every key would keep writing raw
      // bytes at a shell that is back at its prompt (Tab would never complete).
      if (next.state === 'shell' && screenRef.current) screenRef.current.leaveFullScreen();
      if (next.state) setOwnerBoth(next.state);
      // Application cursor mode (DECCKM): a full-screen program may expect
      // `ESC O A` for the arrows instead of `ESC [ A` (see cursorKeyMode).
      const ck = cursorKeyMode(cursorTailRef.current, text);
      cursorTailRef.current = ck.tail;
      if (ck.app !== null) appCursorRef.current = ck.app;
      }
    // The session is a piped (non-TTY) child, so full-screen programs (htop,
    // top, less) emit escape codes that arrive split across SSE frames. Feed
    // them to the stateful CliScreen, which buffers in-flight sequences and
    // rebuilds a text grid — so a TUI redraw replaces its frame in place
    // instead of appending raw `[39;49m` / `[8;1H` garbage each refresh.
    writeOut(text);
  }, [writeOut, setOwnerBoth]);

  // Render `outBuffer` into the <pre> and decide whether to auto-scroll.
//
// Two distinct cases:
//   * Full-screen TUI (htop / top / less) — the frame redraws *in place* at a
//     fixed height, so force-pinning to `scrollHeight` on every refresh would
//     yank the view down to the help row (the "scrolls down each time it
//     refreshes" symptom). Preserve the current scroll position instead.
//   * Normal scrollback — output grows downward. Pin to the bottom only while
//     the user is near the bottom; once they drag up to read history, stop
//     following so new rows don't yank the view around.
useEffect(() => {
const el = outRef.current;
if (!el) return;
// Direct mode draws the shell's cursor; the textbox has its own caret.
const shot = direct && screenRef.current ? screenRef.current.renderWithCursor() : null;
const paint = () => paintScreen(el, shot ? shot.text : outBuffer, shot ? shot.cursor : -1, shot ? shot.marks : (screenRef.current && screenRef.current.lastAgentLines));
const wasNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
const full = screenRef.current ? screenRef.current.isFullScreen : false;
if (full) {
// In-place TUI redraw: keep whatever position the user is at. Setting
// textContent resets scrollTop, so capture and restore it.
const prevTop = el.scrollTop;
const prevHeight = el.scrollHeight;
paint();
// If the user is pinned to the bottom, keep them pinned to the new
// bottom (the frame may have grown/shrunk a line); otherwise stay put.
if (pinnedRef.current || wasNearBottom) {
el.scrollTop = el.scrollHeight;
} else {
el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
}
} else if (pinnedRef.current || wasNearBottom) {
paint();
el.scrollTop = el.scrollHeight;
} else {
const prevTop = el.scrollTop;
paint();
el.scrollTop = prevTop;
}
// New output moves the end of the screen, so the remembered distance from it
// (see attachOutRef) is re-read here, where nothing else would update it.
el._fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
}, [outBuffer, direct]);
// Track whether the user has scrolled away from the bottom. Wire this via a
// callback ref so it attaches as soon as the <pre> mounts (the modal renders
// the terminal only after the session loads, so a mount-time effect sees a
// null node). While pinned, new output keeps the view glued to the latest
// row; when the user drags up we stop following so they can read history.
//
// The screen also shrinks when a phone keyboard opens and grows when it
// closes. The browser keeps scrollTop (the *top* edge) across that, so the rows
// at the bottom — the prompt, the line being typed, or whatever was being read
// there — would slide under the keyboard. A ResizeObserver keeps the *bottom*
// edge instead: the distance from the end of the output (`_fromBottom`) is the
// same after the resize as before, so the text above the keyboard does not move
// as it opens, and the view comes back to the same place when it closes.
//
// That distance is recorded on the user's own scrolls only. A scroll event
// that comes with a size change is the browser clamping scrollTop to the new
// size, not the user, and recording it would lose the place being restored.
const detachOut = (node) => {
if (!node) return;
if (node._onScroll) node.removeEventListener('scroll', node._onScroll);
if (node._resizeObs) node._resizeObs.disconnect();
};
const attachOutRef = useCallback((node) => {
detachOut(outRef.current);
outRef.current = node;
if (node) {
node._lastH = node.clientHeight;
node._fromBottom = 0;
const onScroll = () => {
if (node.clientHeight !== node._lastH) return;
node._fromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
pinnedRef.current = node._fromBottom < 48;
};
node._onScroll = onScroll;
node.addEventListener('scroll', onScroll, { passive: true });
if (typeof ResizeObserver === 'function') {
node._resizeObs = new ResizeObserver(() => {
if (node.clientHeight === node._lastH) return;
node._lastH = node.clientHeight;
node.scrollTop = pinnedRef.current
? node.scrollHeight
: Math.max(0, node.scrollHeight - node.clientHeight - (node._fromBottom || 0));
});
node._resizeObs.observe(node);
}
}
}, []);
useEffect(() => {
return () => detachOut(outRef.current);
}, []);

  // ---- session start ------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    let evtSource = null;
    async function start() {
      try {
        const r = await fetchJson('/api/tools/cli/session?projectDir=' + encodeURIComponent(projectDir || ''));
        if (cancelled) return;
        if (r.status !== 200) {
          setError((r.body && r.body.error) || ('HTTP ' + r.status));
          setLoading(false);
          return;
        }
        sessionIdRef.current = r.body.id;
        interactiveRef.current = !!r.body.interactive;
        setInteractive(!!r.body.interactive);
        setGrants(Array.isArray(r.body.agentGrants) ? r.body.agentGrants : []);
        // A piped child has no line editor and cannot prompt: every line is a
        // command. A pty starts unknown until the shell's first marker.
        setOwnerBoth(r.body.interactive ? null : 'piped');
        setShellLabel(r.body.shell || '');
        if (r.body.projectDir) setDirLabel(r.body.projectDir);
        // The session id is ready — open the SSE channel and listen
        // for this session's cli_output frames. The session may be a
        // background terminal that kept running while the modal was closed
        // (docs/features/background-terminal.md), so live frames that arrive
        // before the backlog replay finishes are held, then everything at or
        // below the replayed seq is dropped: no gap, no duplicate.
        const pending = [];
        let replayed = false;
        const deliver = (data) => {
        if (typeof data.seq === 'number') {
        if (data.seq <= lastSeqRef.current) return;
        lastSeqRef.current = data.seq;
        }
        appendOut(data.data, data.stream);
        };
        // A shared project's terminal runs on the sharing machine: its output
        // comes through the share (docs/features/share-project.md).
        evtSource = new EventSource(shareUrl('/events', undefined, projectDir));
        evtSourceRef.current = evtSource;
        evtSource.addEventListener('cli_output', (e) => {
        let data;
        try { data = JSON.parse(e.data); } catch { return; }
        if (!data || data.id !== sessionIdRef.current) return;
        // Agent-access state: current, never replayed (no seq).
        if (data.stream === 'meta') {
          const meta = data.meta || {};
          if (meta.kind === 'grants' && Array.isArray(meta.grants)) setGrants(meta.grants);
          if (meta.kind === 'waiting' && meta.chatId) {
            setAgentWaiting((prev) => Object.assign({}, prev, { [meta.chatId]: !!meta.waiting }));
          }
          return;
        }
        if (!replayed) { pending.push(data); return; }
        deliver(data);
        });
        // Replay the retained backlog (empty for a fresh session).
        try {
        const rr = await fetchJson(shareUrl('/api/tools/cli/output?id=' + encodeURIComponent(r.body.id) + '&since=0', undefined, projectDir));
        if (cancelled) return;
        if (rr.status === 200 && rr.body && Array.isArray(rr.body.chunks)) {
        if (rr.body.dropped) writeOut('\u2026 earlier output dropped \u2026\r\n');
        for (const c of rr.body.chunks) deliver({ data: c.data, stream: c.stream, seq: c.seq });
        }
        } catch { /* replay is best-effort; live frames still flow */ }
        replayed = true;
        for (const d of pending.splice(0)) deliver(d);
        setLoading(false);
        // Focus the prompt (or the terminal itself) once the screen is up —
        // after the render that mounts it.
        setTimeout(() => {
          if (cancelled) return;
          const target = directRef.current || inputRef.current;
          if (target) target.focus();
        }, 0);
        // The file half of the suggestion row, fetched after the session is up
        // so a slow listing cannot delay the terminal. A rejected fetch leaves
        // `entries` null and the row simply shows history only.
        fetchJson('/api/files?projectDir=' + encodeURIComponent(projectDir || ''))
        .then((fr) => {
        if (cancelled) return;
        if (fr.status === 200 && fr.body && Array.isArray(fr.body.entries)) {
        setEntries(fr.body.entries.map((e) => ({ name: e.name, type: e.type })));
        }
        })
        .catch(() => {});
      } catch (err) {
        if (!cancelled) { setError(String(err)); setLoading(false); }
      }
      }
    start();
    return () => {
      cancelled = true;
      // Detach only. The shell keeps running in the background and the next
      // open replays what it printed meanwhile; Stop is the explicit kill.
      if (evtSource) evtSource.close();
    };
  }, [projectDir]);

  // Poll background CLI jobs for this project so the title dropdown stays up to date.
  const refreshBgJobs = useCallback(async () => {
    if (!projectDir) { setBgJobs([]); return; }
    try {
      const r = await fetchJson('/api/tools/cli/jobs?projectDir=' + encodeURIComponent(projectDir));
      if (r.status === 200 && r.body && Array.isArray(r.body.jobs)) {
        setBgJobs(r.body.jobs);
      }
    } catch { /* best-effort */ }
  }, [projectDir]);

  useEffect(() => {
    refreshBgJobs();
    const timer = setInterval(refreshBgJobs, 3000);
    return () => clearInterval(timer);
  }, [refreshBgJobs]);

  // Poll the selected background CLI job's log file incrementally.
  useEffect(() => {
    if (activeTarget === 'shell' || !projectDir) return;
    let cancelled = false;
    jobOffsetRef.current = 0;
    jobPinnedRef.current = true;
    setJobText('');
    setJobLoading(true);
    const current = bgJobs.find((j) => j.jobId === activeTarget) || null;
    setJobState(current ? current.state : null);

    let timer = null;
    async function poll() {
      try {
        const url = '/api/tools/cli/job-output?projectDir=' + encodeURIComponent(projectDir)
          + '&jobId=' + encodeURIComponent(activeTarget)
          + '&offset=' + jobOffsetRef.current;
        const r = await fetchJson(url);
        if (cancelled) return;
        setJobLoading(false);
        if (r.status === 200 && r.body) {
          if (typeof r.body.offset === 'number') jobOffsetRef.current = r.body.offset;
          if (r.body.data) {
            setJobText((prev) => prev + r.body.data);
          }
          if (r.body.state) {
            setJobState(r.body.state);
            setBgJobs((prev) => prev.map((j) => j.jobId === activeTarget
              ? Object.assign({}, j, { state: r.body.state, exitCode: r.body.exitCode, finishedAt: r.body.finishedAt })
              : j));
          }
          if (r.body.state === 'running') {
            timer = setTimeout(poll, 1000);
          }
        }
      } catch {
        if (!cancelled) {
          setJobLoading(false);
          timer = setTimeout(poll, 2000);
        }
      }
    }
    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeTarget, projectDir]);

  useEffect(() => {
    const el = jobOutRef.current;
    if (!el || !jobPinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [jobText]);

  const stopBgJob = useCallback(() => {
    if (activeTarget === 'shell') return;
    const ok = typeof window === 'undefined' || typeof window.confirm !== 'function'
      || window.confirm('Stop this background command?');
    if (!ok) return;
    fetchJson('/api/tools/cli/job-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir, jobId: activeTarget })
    }).catch(() => {}).then(() => { refreshBgJobs(); });
  }, [activeTarget, projectDir, refreshBgJobs]);

  // stop() — the header's Stop action: the only way the UI kills the shell.
  // Closing the sheet merely detaches (see the effect above).
  const stop = useCallback(() => {
    const ok = typeof window === 'undefined' || typeof window.confirm !== 'function'
      || window.confirm('Stop this shell? Anything still running in it is killed.');
    if (!ok) return;
    fetchJson('/api/tools/cli/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir })
    }).catch(() => {}).then(() => { if (onClose) onClose(); });
  }, [projectDir, onClose]);

  // fitViewport(vv) — keep the sheet inside the part of the screen the keyboard
  // leaves visible. Android resizes the page for the keyboard (the viewport's
  // `interactive-widget=resizes-content`), but iOS Safari does not: the
  // keyboard covers the bottom of a full-height fixed sheet and the browser
  // scrolls the page instead. Sizing the overlay to the visual viewport puts
  // the key rows and the shell's prompt line just above the keyboard on both.
  const overlayRef = useRef(null);
  const fitViewport = useCallback((vv) => {
    const el = overlayRef.current;
    if (!el || !vv || typeof window === 'undefined') return;
    const covered = window.innerHeight - vv.height - vv.offsetTop;
    if (covered > 1 || vv.offsetTop > 1) {
      el.style.top = Math.round(vv.offsetTop) + 'px';
      el.style.bottom = 'auto';
      el.style.height = Math.round(vv.height) + 'px';
    } else {
      el.style.removeProperty('top');
      el.style.removeProperty('bottom');
      el.style.removeProperty('height');
    }
  }, []);
  useVisualViewport(fitViewport);

  // Escape, the Tab cycle and focus restore come from the shared sheet hook
  // (frontend/src/hooks/useModal.js); the backdrop is this component's own.
  const sheetRef = useModal({ onClose: () => { if (onClose) onClose(); } });

  const [cmdText, setCmdText] = useState('');
  // cycleSessionRef — the run of Tabs on one unchanged line: the candidate list
  // frozen when the run started, and which entry it is showing. Each further tap
  // puts the next match in the box (see cycleStep in cliSuggest.js). Typing,
  // recalling a command or sending clears it, so the next Tab starts a fresh run
  // from whatever is in the box then.
  const cycleSessionRef = useRef(null);
  const endCycle = useCallback(() => { cycleSessionRef.current = null; }, []);
  // The listing that answers the current line — derived from the line itself and
  // the cache (see `dirsRef` and `listingFor` in cliSuggest.js), never a second
  // piece of state a completion can overwrite. Deriving it per line is what keeps
  // the *parent* folder's listing alive after a completion walks into a subfolder.
  const dirEntries = useMemo(() => listingFor(cmdText, dirsRef.current), [cmdText, dirsVersion]);
  // `notice` — the line under the prompt that explains a Tab which could not
  // advance the field (see completionNotice). Cleared by the next keystroke and
  // by a Tab that works, so it never becomes standing chrome.
  const [notice, setNotice] = useState('');
  const noticeTimerRef = useRef(null);
  const showNotice = useCallback((text) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setNotice(String(text || ''));
    if (!text) return;
    noticeTimerRef.current = setTimeout(() => { noticeTimerRef.current = null; setNotice(''); }, 4000);
  }, []);
  useEffect(() => () => { if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current); }, []);

  // Writes are serialised through one outbox instead of disabling the
  // prompt while a request is in flight. Disabling the focused <input> blurs
  // it, which on a phone closes the soft keyboard on every Enter or key tap —
  // and a later `focus()` from a fetch callback runs outside the tap, so iOS
  // does not reopen it. With the chain the field stays enabled and focused,
  // two quick taps still reach the shell in the order they were made, and ^C
  // is never blocked behind the request it is meant to interrupt.
  //
  // Raw writes queued behind one in flight are merged into a single request:
  // in direct mode every keystroke is a write, and on a slow link (a shared
  // project) one request per letter would trail far behind the typing. A
  // terminated line is never merged, so the order of lines and keys holds.
  const outboxRef = useRef([]);
  const sendingRef = useRef(false);

  // post(text, raw) — queue one write to the session. `raw: true` omits the
  // line terminator, for a single key or a single-key answer; a normal send
  // terminates the line so the shell runs it. An empty `text` sends a bare
  // newline, which accepts a prompt's default. The terminator rule is the
  // server's (`writeCliCommand`); this end only decides which of the two.
  const post = useCallback((text, raw) => {
    const box = outboxRef.current;
    const last = box[box.length - 1];
    const str = String(text == null ? '' : text);
    if (raw && last && last.raw) last.text += str;
    else box.push({ text: str, raw: !!raw });
    if (sendingRef.current) return;
    sendingRef.current = true;
    const pump = () => {
      const item = outboxRef.current.shift();
      if (!item) { sendingRef.current = false; return; }
      fetchJson('/api/tools/cli/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir, cmd: item.text, raw: item.raw })
      }).then((r) => {
        if (r.status !== 200) {
          writeOut('\n' + ((r.body && r.body.error) || ('HTTP ' + r.status)) + '\n');
        }
      }).catch((err) => {
        writeOut('\nerror: ' + String(err) + '\n');
      }).then(pump);
    };
    pump();
  }, [projectDir, writeOut]);

  // ---- armed modifiers & expanded tray -------------------------------
  // Ctrl, Alt and Fn (see CLI_KEYS in cliKeys.js) are *modifiers*: a tap arms
  // one, and the next letter or digit typed becomes a control character (`c` →
  // ETX), a Meta chord (`b` → ESC b) or a function key (`2` → F2). That is how
  // a compact bar reaches every control character, Meta shortcut, and F-key
  // without a button per letter.
  //
  // `expanded` toggles the extra key rows (`row: 2..4` in CLI_KEYS) beneath the
  // single swipeable primary row (`row: 1`), so the default footprint is one
  // line with a pinned Expand (`▾`/`▴`) button on the right.
  const [expanded, setExpanded] = useState(false);
  const [armed, setArmed] = useState({});
  const armedRef = useRef(armed);
  armedRef.current = armed;
  const toggleArm = useCallback((id) => {
    if (!id) return;
    setArmed((a) => (a[id] ? {} : { [id]: true }));
  }, []);
  // A modifier describes the *next* key, so anything else the user does spends
  // it (see spendArmed).
  const spendArmed = useCallback(() => {
    if (armedRef.current.ctrl || armedRef.current.alt || armedRef.current.fn) {
      armedRef.current = {};
      setArmed({});
    }
  }, []);
  // Modifiers are told apart in one place; the label under the rows says
  // what the armed one is about to do.
  const armedLabel = armed.ctrl ? 'Ctrl armed — a letter is that control key: c is ^C, u is ^U, [ is Esc.'
    : armed.alt ? 'Alt armed — a key sends ESC + that key (Meta: b back word, f forward word).'
      : armed.fn ? 'Fn armed — a digit is a function key: 1 is F1, 2 is F2.'
        : '';

  // sendKey(key) — one on-screen key from the row below the prompt (see
  // keyPayload in cliKeys.js). Every key is a raw write: a terminator after
  // Ctrl+C would also press Enter, answering a prompt the user has not seen.
  // Tab and ↑/↓ are the exception: they edit the *local* field and write
  // nothing to the child (see completeLocally / stepHistory in ./cliSuggest.js),
  // so completion and recall never cost a round-trip and never move the text
  // out of the box the user is looking at.
  // programMode() — whether a key should go to the child as bytes rather than
  // edit the field: a command is running (the shell switched bracketed paste
  // off) or a full-screen program holds the alternate screen.
  //
  // In direct mode the shell's own line editor has the line, so every key is
  // bytes there too.
  function programMode() {
    return direct || ownerRef.current === 'program' || !!(screenRef.current && screenRef.current.isFullScreen);
  }
  // atShellDirect() — direct mode with the shell (not a program) reading:
  // PgUp/PgDn then scroll the output, as they do in a terminal window, since a
  // shell prompt has no use for them.
  function atShellDirect() {
    return direct && ownerRef.current !== 'program' && !(screenRef.current && screenRef.current.isFullScreen);
  }

  // moveCaret(delta) / jumpCaret(toEnd) / deleteAtCaret() / insertAtCaret(str) /
  // pasteClipboard() / scrollOut(dir) / clearField() — the local actions of the
  // helper bar keys (see `local` and `insert` in cliKeys.js).
  function moveCaret(delta) {
    const el = inputRef.current;
    if (!el) return;
    const at = Math.max(0, Math.min(el.value.length, (el.selectionStart == null ? el.value.length : el.selectionStart) + delta));
    el.setSelectionRange(at, at);
  }
  function jumpCaret(toEnd) {
    const el = inputRef.current;
    if (!el) return;
    const at = toEnd ? el.value.length : 0;
    el.setSelectionRange(at, at);
  }
  function insertAtCaret(str) {
    const el = inputRef.current;
    const val = el ? el.value : cmdText;
    const start = el && typeof el.selectionStart === 'number' ? el.selectionStart : val.length;
    const end = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    const next = val.slice(0, start) + str + val.slice(end);
    const pos = start + str.length;
    endCycle();
    recallIndexRef.current = -1;
    setCmdText(next);
    if (el) {
      el.value = next;
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }
  function deleteAtCaret() {
    const el = inputRef.current;
    const val = el ? el.value : cmdText;
    const start = el && typeof el.selectionStart === 'number' ? el.selectionStart : val.length;
    const end = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    if (start === end && start >= val.length) return;
    const next = start !== end ? val.slice(0, start) + val.slice(end) : val.slice(0, start) + val.slice(start + 1);
    endCycle();
    recallIndexRef.current = -1;
    setCmdText(next);
    if (el) {
      el.value = next;
      el.setSelectionRange(start, start);
    }
  }
  function pasteClipboard() {
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      showNotice('Clipboard read is unavailable — long-press the prompt to paste.');
      return;
    }
    navigator.clipboard.readText()
      .then((clip) => {
        if (!clip) return;
        if (direct) sendPaste(clip);
        else if (programMode()) post(clip, true);
        else insertAtCaret(clip);
      })
      .catch(() => {
        showNotice('Clipboard permission denied — long-press the prompt to paste.');
      });
  }
  function scrollOut(dir) {
    const el = outRef.current;
    if (!el) return;
    el.scrollTop += dir * Math.max(40, el.clientHeight - 40);
    el._fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedRef.current = el._fromBottom < 48;
  }
  function clearField() {
    recallIndexRef.current = -1;
    setCmdText('');
    if (inputRef.current) inputRef.current.value = '';
  }

  // sendKey(key) — one key, from the row or a hardware key press: a local
  // edit while the shell owns the line, raw bytes while a program does. A
  // modifier key (`role: 'modifier'`) arms or disarms instead of sending.
  function sendKey(key) {
    if (!key) return;
    if (key.role === 'modifier') { toggleArm(key.id); return; }
    // If a modifier is armed and the user taps a single-character helper key
    // (such as `-`, `/`, or Space), apply the modifier to that character.
    const armedNow = armedRef.current;
    if ((armedNow.ctrl || armedNow.alt || armedNow.fn) && key.insert) {
      const modHit = applyModifiers(armedNow, key.insert);
      spendArmed();
      if (modHit.seq != null) {
        pinnedRef.current = true;
        post(modHit.seq, true);
        return;
      }
    }
    if (atShellDirect() && (key.id === 'pgup' || key.id === 'pgdn')) { scrollOut(key.id === 'pgup' ? -1 : 1); return; }
    const payload = keyPayload(key, { program: programMode(), appCursor: appCursorRef.current });
    switch (payload.local) {
      case 'complete': complete(); return;
      case 'history-up': recall('up'); return;
      case 'history-down': recall('down'); return;
      case 'caret-left': moveCaret(-1); return;
      case 'caret-right': moveCaret(1); return;
      case 'caret-home': jumpCaret(false); return;
      case 'caret-end': jumpCaret(true); return;
      case 'delete-char': deleteAtCaret(); return;
      case 'insert': insertAtCaret(payload.insert || ''); return;
      case 'paste': pasteClipboard(); return;
      case 'page-up': scrollOut(-1); return;
      case 'page-down': scrollOut(1); return;
      case 'clear': clearField(); return;
      default: break;
    }
    if (payload.clearDraft) {
      clearField();
      // ^C drops the shell's line, so the shadow field forgets it too — or a
      // later Backspace would delete into nothing.
      if (direct) resetDirect();
    }
    // The answer to "the key did nothing": a full-screen program reads the
    // key, then redraws — follow it to the bottom.
    pinnedRef.current = true;
    // A modifier that turned this key into a different byte (Ctrl + a letter,
    // Fn + a digit) is spent; one that matched nothing stays armed.
    post(payload.seq, true);
    spendArmed();
  }

  // fetchDir(relDir) — make one directory the completion source, listing it if
  // this sheet has not listed it yet.
  //
  // Synchronous from the cache, so returning to a directory already visited
  // works on the same tap; only the first visit costs a round-trip, and that tap
  // is the one whose completion *reveals* the directory and so cannot use its
  // children anyway. A failure leaves the source where it was: a Tab with no
  // candidates changes nothing.
  const fetchDir = useCallback((relDir) => {
    const target = String(relDir == null ? '' : relDir).replace(/\/+$/, '');
    if (!target || dirsRef.current.has(target)) return;
    // Reserve the entry first, so a Tab that fires again before the answer
    // arrives does not send a second request for the same folder.
    dirsRef.current.set(target, null);
    fetchJson('/api/files?projectDir=' + encodeURIComponent(projectDir || '') + '&dir=' + encodeURIComponent(target))
      .then((r) => {
        if (r.status !== 200 || !r.body || !Array.isArray(r.body.entries)) { dirsRef.current.delete(target); return; }
        dirsRef.current.set(target, r.body.entries.map((e) => (e.type === 'dir' ? e.name + '/' : e.name)));
        setDirsVersion((v) => v + 1);
      })
      .catch(() => { dirsRef.current.delete(target); });
  }, [projectDir]);

  // complete() — what the key row's Tab, a hardware Tab, and a Tab a phone
  // keyboard typed into the field all run. It rewrites the field with the
  // completion and leaves the caret at the end; nothing reaches the shell until
  // Enter. A completion that does not change the text (no match, or several
  // matches that agree on nothing more) leaves the field alone.
  //
  // The line is the cue to list a directory. `cd scr` → `cd src/` starts the
  // listing of `src`, so the *next* Tab can complete inside it; `git add`
  // `src/com` → `src/components/` does the same one level deeper. The listing is
  // deliberately not used by the tap that triggers it — that one is the deep
  // directory it just named — and is there for the next one, which is exactly
  // the case no client-side source can ever answer.
  function complete() {
    const el = inputRef.current;
    const current = el ? el.value : cmdText;
    // One Tab's worth of work: the first tap completes as it always did, and
    // each further tap on the same line puts the *next* match in the box (see
    // cycleStep). The candidates are frozen for the run, so the box never
    // appends to itself.
    const step = cycleStep(cycleSessionRef.current, current, history, entries, dirEntries);
    if (step.next == null) {
      // Nothing to put in the box. Say why under the keys for a moment — silence
      // would be indistinguishable from a broken button on a phone — and list the
      // folder the line names, so the next Tab can complete inside it.
      showNotice(completionNotice(completionReport(current, history, entries, dirEntries)));
      const pending = listDirFor(current, dirEntries);
      if (pending) fetchDir(pending);
      return;
    }
    cycleSessionRef.current = { list: step.list, index: step.index };
    // Make sure the folder the *result* needs is listed: a result that lands on a
    // directory lists it, and a result inside one (`ls src/comp`) lists the folder
    // it lives in. Walking back to an earlier candidate is covered too — it names
    // a folder that was listed on the way in, and `fetchDir` is a no-op then.
    const landedOnDir = step.next.endsWith('/') ? step.next : null;
    const dir = listDirFor(landedOnDir != null ? landedOnDir : step.next, dirEntries);
    if (dir) fetchDir(dir);
    showNotice('');
    setCmdText(step.next);
    if (el) { el.value = step.next; el.setSelectionRange(step.next.length, step.next.length); }
  }

  // recall(dir) — the key row's ↑/↓, walking the session's own history (newest
  // first) into the field.
  function recall(dir) {
    const el = inputRef.current;
    const stepped = stepHistory(history, recallIndexRef.current, dir);
    if (stepped.text == null) { recallIndexRef.current = -1; return; }
    recallIndexRef.current = stepped.index;
    endCycle();
    setCmdText(stepped.text);
    if (el) { el.value = stepped.text; el.setSelectionRange(stepped.text.length, stepped.text.length); }
  }

  // onPromptInput — the field's `input` handler, which is where the modifiers
  // land. Everything a phone keyboard has arrives here as text — a letter, a
  // digit, a tab it typed instead of a Tab key press — so the modifiers are read
  // off the same text: `Ctrl` + `c` is a tap on the modifier and then a `c` in
  // the field, `Fn` + `2` a tap and then a `2`.
  //
  // The field's whole value is offered to the armed modifier, and a single
  // character is what applies (see applyModifiers in cliKeys.js). When it lands,
  // the character is *consumed*: it is sent as its bytes and the prompt is left
  // as it was, so `c` under Ctrl never appears on the command line.
  //
  // A modifier is for the next key, so it is spent here whether or not it changed
  // anything — a Ctrl armed by mistake cannot silently hold back the letter you
  // typed and turn the one after it into a control character.
  function onPromptInput(e) {
    const el = e.currentTarget;
    // Typing is the user answering the notice (or moving past it), so it goes
    // away at the first keystroke — it is feedback on one tap, not a status bar.
    if (notice) showNotice('');
    const text = el.value;
    // Read through the ref: a tap arms a modifier and the keystroke that follows
    // can arrive before the rows have re-rendered.
    const armedNow = armedRef.current;
    if (armedNow.ctrl || armedNow.alt || armedNow.fn) {
      // Offer the newly typed character (or the whole field when a single
      // character is in it) so arming Ctrl/Alt while text is already in the
      // prompt still converts the newly typed character and keeps the rest.
      const candidate = text.length === 1
        ? text
        : (text.length === cmdText.length + 1 && text.startsWith(cmdText) ? text.slice(-1) : text);
      const hit = applyModifiers(armedNow, candidate);
      spendArmed();
      if (hit.seq != null) {
        const restored = text.length === 1 ? '' : cmdText;
        el.value = restored;
        setCmdText(restored);
        if (restored === '') recallIndexRef.current = -1;
        endCycle();
        pinnedRef.current = true;
        post(hit.seq, true);
        return;
      }
    }
    // A phone keyboard's Tab key usually arrives as a literal HT in the text
    // rather than as a Tab `keydown` (see splitTypedTab in cliKeys.js), so the
    // text before the tab is completed exactly like a tap on the key row's Tab,
    // and anything after it stays in the field.
    const typed = splitTypedTab(text);
    if (!typed) { endCycle(); setCmdText(text); recallIndexRef.current = -1; return; }
    el.value = typed.before;
    complete();
    const done = el.value;
    const rest = done + typed.rest;
    el.value = rest;
    setCmdText(rest);
  }

  function runCommand() {
    // An empty line is meaningful to a prompt (accept the default) and is a
    // harmless fresh prompt otherwise — always forward the Enter.
    const cmd = cmdText;
    endCycle();
    setCmdText('');
    recallIndexRef.current = -1;
    // Remember the line as history only when it is known to be a command for
    // the shell — never when a program might be reading it (a password, a
    // one-time code). `!!` is the shell's own history expansion and is not
    // remembered as a command of its own.
    setHistory((h) => rememberCommand(h, cmd, ownerRef.current));
    // A pty echoes the line itself (the shell's prompt shows it; a program
    // reading with echo off shows nothing, as it should). Only a piped child
    // needs the modal's echo line, or the screen would show the answer with no
    // record of the question.
    if (!interactiveRef.current) writeOut('\u276F ' + cmd + '\n');
    post(cmd, false);
  }

  // Ctrl+Enter: the field's text with no terminator, for a program waiting on
  // a single key. Never echoed and never remembered — it is an answer.
  function runRaw() {
    const raw = cmdText;
    endCycle();
    setCmdText('');
    recallIndexRef.current = -1;
    post(raw, true);
  }

  // ---- direct mode ---------------------------------------------------
  // The shadow field's last value, against which each change is diffed (see
  // directInput in cliKeys.js).
  const directPrevRef = useRef(DIRECT_SENTINEL);
  const resetDirect = useCallback(() => {
    directPrevRef.current = DIRECT_SENTINEL;
    const el = directRef.current;
    if (el) { el.value = DIRECT_SENTINEL; el.setSelectionRange(DIRECT_SENTINEL.length, DIRECT_SENTINEL.length); }
  }, []);
  // A fresh field each time direct mode comes up (or the session restarts).
  useEffect(() => { if (direct) resetDirect(); }, [direct, loading, resetDirect]);

  function onDirectInput(e) {
    const el = e.currentTarget;
    const next = el.value;
    const change = directInput(directPrevRef.current, next);
    directPrevRef.current = next;
    let bytes = change.bytes;
    // An armed modifier turns the one character typed into its chord, exactly
    // as it does on the textbox prompt (Ctrl then `c` is ^C).
    const armedNow = armedRef.current;
    if (bytes && (armedNow.ctrl || armedNow.alt || armedNow.fn)) {
      const hit = applyModifiers(armedNow, bytes);
      spendArmed();
      if (hit.seq != null) { bytes = hit.seq; resetDirect(); }
    }
    if (change.reset) resetDirect();
    else if (next.length > 512 && !e.isComposing) resetDirect();
    if (!bytes) return;
    pinnedRef.current = true;
    post(bytes, true);
  }

  function onDirectKeyDown(e) {
    if (e.key === 'PageUp' || e.key === 'PageDown') {
      if (atShellDirect() && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); scrollOut(e.key === 'PageUp' ? -1 : 1); return; }
    }
    const sel = typeof window !== 'undefined' && window.getSelection ? String(window.getSelection() || '') : '';
    const bytes = directKeyFor(e, { appCursor: appCursorRef.current, hasSelection: !!sel });
    if (bytes == null) return;
    e.preventDefault();
    spendArmed();
    pinnedRef.current = true;
    post(bytes, true);
  }

  // sendPaste(text) — pasted text, written the way a terminal writes a paste
  // (see pasteBytes): bracketed while the shell's line editor owns stdin, so a
  // multi-line paste waits for Enter instead of running line by line.
  function sendPaste(text) {
    const bytes = pasteBytes(text, ownerRef.current === 'shell');
    if (!bytes) return;
    pinnedRef.current = true;
    post(bytes, true);
  }

  // A paste in direct mode — into the shadow field, or onto the screen itself,
  // which holds the focus after the user selects text there to copy it (so
  // Ctrl+V right after a copy used to do nothing). The text goes to the shell
  // whole, never through the field's diff, and the keyboard goes back to the
  // field.
  function onDirectPaste(e) {
    if (!direct) return;
    const data = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    e.preventDefault();
    sendPaste(data);
    if (directRef.current && document.activeElement !== directRef.current) directRef.current.focus({ preventScroll: true });
  }

  // A key pressed while the screen (not the shadow field) has the focus — after
  // a click that selected text. Keys with no text go to the shell as they would
  // from the field; a typed character moves the focus to the field first, so it
  // lands there and reaches the shell. Copy and paste chords stay the browser's.
  function onScreenKeyDown(e) {
    if (!direct || !directRef.current || e.isComposing) return;
    onDirectKeyDown(e);
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace') {
      directRef.current.focus({ preventScroll: true });
    }
  }

  // A tap on the screen brings up the keyboard — unless the tap ended a text
  // selection, which the user made to copy.
  function onScreenClick() {
    if (!direct || !directRef.current) return;
    const sel = typeof window !== 'undefined' && window.getSelection ? String(window.getSelection() || '') : '';
    if (sel) return;
    directRef.current.focus({ preventScroll: true });
  }

  const toggleTextbox = useCallback(() => {
    setTextbox((on) => {
      const next = !on;
      writeTextboxPref(next);
      return next;
    });
    // Move the keyboard to whichever control now takes the typing.
    setTimeout(() => {
      const target = directRef.current || inputRef.current;
      if (target) target.focus();
    }, 0);
  }, []);

  // setAccess(level, forChat) — grant this chat 'read' / 'write', or 'off' to
  // revoke: one chat's grant with forChat, every grant without.
  const setAccess = useCallback(async (level, forChat) => {
    if (shareBusy) return;
    setShareBusy(true);
    setShareError('');
    try {
      const r = await fetchJson('/api/tools/cli/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir, chatId: forChat || undefined, level, history: level !== 'off' && offerHistory })
      });
      if (r.status === 200 && r.body && r.body.ok) {
        setGrants(Array.isArray(r.body.agentGrants) ? r.body.agentGrants : []);
        setOfferOpen(false);
        setOfferHistory(false);
      } else {
        setShareError((r.body && r.body.error) || ('Could not change access (HTTP ' + r.status + ')'));
      }
    } catch {
      setShareError('Could not change access \u2014 check the connection and try again.');
    } finally { setShareBusy(false); }
  }, [shareBusy, projectDir, offerHistory]);

  // applySuggestion(text) — a chip only rewrites the field. Enter still runs it,
  // so a suggestion is exactly as reversible as anything typed — the rule the
  // inspector's value suggestions follow for a property.
  const applySuggestion = useCallback((text) => {
    // A chip replaces the line outright, so any Tab run in progress is over.
    endCycle();
    setCmdText(String(text == null ? '' : text));
    if (inputRef.current) inputRef.current.focus();
  }, [endCycle]);

  // The suggestion row. Both sources are short capped lists (see
  // cliSuggest.js), so the row costs the same on a long build as on `ls`:
  // it does not depend on the output at all.
  const suggestions = useMemo(() => suggestionsFor({
    draft: cmdText,
    history,
    entries,
    dirEntries
  }), [cmdText, history, entries, dirEntries]);

  // Read at render: every output frame re-renders (outBuffer), so this follows
  // a program entering or leaving the alternate screen.
  const isProgram = owner === 'program' || !!(screenRef.current && screenRef.current.isFullScreen);

  const activeJob = activeTarget === 'shell' ? null : (bgJobs.find((j) => j.jobId === activeTarget) || null);
  const viewingJob = activeTarget !== 'shell';
  const activeJobState = jobState || (activeJob && activeJob.state) || '';

  return h('div', { class: 'cli__overlay', ref: overlayRef, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command prompt' },
    h('div', { class: 'cli__sheet', ref: sheetRef },
      h('div', { class: 'cli__head' },
        h('div', { class: 'cli__title-stack' },
          h('select', {
            class: 'cli__title-select',
            'aria-label': 'Select terminal or background CLI',
            value: activeTarget,
            onChange: (e) => setActiveTarget(e.target.value)
          },
            h('option', { value: 'shell' }, shellLabel ? ('CLI — ' + shellLabel) : 'CLI'),
            bgJobs.map((j) => h('option', { key: j.jobId, value: j.jobId },
              (j.state === 'running' ? '\u25CF ' : '') + jobDisplayName(j) + ' (' + jobStateLabel(j.state, j.exitCode) + ')'
            ))
          ),
          h('span', { class: 'cli__dir', title: viewingJob && activeJob && activeJob.logPath ? activeJob.logPath : dirLabel },
            viewingJob && activeJob && activeJob.logPath ? activeJob.logPath : dirLabel
          )
        ),
        // Type into the terminal itself, or into a line field under it.
        // Hidden on a piped session, which only has the field, and when viewing a background job.
        !viewingJob && !loading && !error && interactive ? h('button', {
          class: 'icon-btn cli__iconbtn cli__iconbtn--sm cli__mode' + (textbox ? ' is-on' : ''),
          type: 'button',
          onClick: toggleTextbox,
          'aria-pressed': textbox ? 'true' : 'false',
          'aria-label': 'Type in a textbox',
          title: textbox ? 'Textbox on — tap to type straight into the terminal' : 'Type in a textbox instead of straight into the terminal'
        },
          h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true' },
            h('path', { d: 'M3 6h18a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm1 2v8h16V8H4Zm2 2h2v4H6v-4Z', fill: 'currentColor' })
          )
        ) : null,
        // Agent access: opens the strip below to give this chat access (or
        // change it). Lit while any chat has access to this terminal.
        !viewingJob && !loading && !error && chatId ? h('button', {
          class: 'icon-btn cli__iconbtn cli__iconbtn--sm cli__agent-btn' + (grants.length ? ' is-on' : ''),
          type: 'button',
          onClick: () => { setShareError(''); setOfferOpen((o) => !o); },
          'aria-expanded': offerOpen ? 'true' : 'false',
          'aria-label': grants.length ? 'Agent access is on \u2014 change it' : 'Give this chat access to the terminal',
          title: grants.length ? 'Agent access is on \u2014 change it' : 'Give this chat access to the terminal'
        },
          agentSparkle(16),
          grants.length ? h('span', { class: 'cli__agent-btn-dot', 'aria-hidden': 'true' }) : null
        ) : null,
        // Stop kills the shell or the selected running background command;
        // the close button only hides the sheet.
        !viewingJob && !loading && !error ? h('button', {
          class: 'btn btn--danger cli__stop',
          type: 'button',
          onClick: stop,
          'aria-label': 'Stop shell',
          title: 'Stop shell (kills running commands)'
        }, 'Stop') : null,
        viewingJob && activeJobState === 'running' ? h('button', {
          class: 'btn btn--danger cli__stop',
          type: 'button',
          onClick: stopBgJob,
          'aria-label': 'Stop background command',
          title: 'Stop background command'
        }, 'Stop') : null,
        h('button', {
          class: 'icon-btn icon-btn--close cli__iconbtn',
          type: 'button',
          onClick: onClose,
          'aria-label': 'Close',
          title: 'Close'
        },
          h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true' },
            h('path', { d: 'M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 4.3 19.71 2.88 18.3 9.17 12 2.88 5.71 4.3 4.3l6.29 6.29 6.3-6.29 1.41 1.41Z', fill: 'currentColor' })
          )
        )
      ),
      // Who can use this terminal, and the row that grants access. Shown only
      // while a chat has access, the row is open, or a change failed.
      !viewingJob && !loading && !error && (grants.length || offerOpen || shareError) ? h('div', { class: 'cli__agent-strip' },
        grants.map((g) => h('div', { key: g.chatId, class: 'cli__agent-row', role: 'status' },
          h('span', { class: 'cli__agent-mark', 'aria-hidden': 'true' }, agentSparkle(12)),
          h('span', { class: 'cli__agent-text' },
            (g.chatId === chatId ? 'This chat' : '\u201c' + (g.chatTitle || 'Another chat') + '\u201d')
            + (g.level === 'write' ? ' can read and type here' : ' can read this terminal')
            + (g.history ? '' : ' (from ' + new Date(g.grantedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ')')
            + (agentWaiting[g.chatId] ? ' \u00b7 waiting for you to stop typing' : '')
          ),
          h('button', { class: 'cli__agent-link', type: 'button', disabled: shareBusy, onClick: () => setAccess('off', g.chatId) }, 'Revoke')
        )),
        offerOpen ? h('div', { class: 'cli__agent-row cli__agent-offer' },
          h('span', { class: 'cli__agent-text cli__agent-text--label' }, 'Let this chat'),
          h('button', { class: 'btn cli__agent-pick', type: 'button', disabled: shareBusy, onClick: () => setAccess('read', chatId) }, 'Read'),
          h('button', { class: 'btn cli__agent-pick', type: 'button', disabled: shareBusy, onClick: () => setAccess('write', chatId) }, 'Read & type'),
          h('label', { class: 'cli__agent-hist' },
            h('input', { type: 'checkbox', checked: offerHistory, onChange: (e) => setOfferHistory(e.currentTarget.checked) }),
            'earlier output'
          )
        ) : null,
        shareError ? h('p', { class: 'cli__agent-error', role: 'alert' }, shareError) : null
      ) : null,
      h('div', { class: 'cli__body' },
        viewingJob
          ? (jobLoading && !jobText
              ? h('div', { class: 'cli__empty' }, 'Loading background CLI output\u2026')
              : h('div', { class: 'cli__terminal' },
                  h('pre', {
                    ref: jobOutRef,
                    class: 'cli__out',
                    'aria-label': 'Background CLI output',
                    tabindex: '-1',
                    onScroll: (e) => {
                      const el = e.currentTarget;
                      jobPinnedRef.current = (el.scrollHeight - el.scrollTop - el.clientHeight) <= 12;
                    }
                  }, jobText || (activeJobState === 'running' ? 'Waiting for output\u2026' : '(no output)')),
                  h('p', { class: 'cli__hint' },
                    (activeJob && activeJob.cmd ? activeJob.cmd + ' \u2014 ' : '')
                    + jobStateLabel(activeJobState, activeJob && activeJob.exitCode)
                    + (activeJob && activeJob.pid ? ' (pid ' + activeJob.pid + ')' : '')
                  )
                ))
          : loading
          ? h('div', { class: 'cli__empty' }, 'Starting command prompt\u2026')
          : error
            ? h('div', { class: 'cli__error' },
                h('p', null, error),
                h('button', { class: 'btn', type: 'button', onClick: onClose }, 'Close')
              )
            : h('div', { class: 'cli__terminal' },
                h('pre', {
                  ref: attachOutRef,
                  class: 'cli__out' + (direct ? ' cli__out--direct' + (directFocused ? ' is-focused' : '') : ''),
                  'aria-label': 'Command output',
                  tabindex: '-1',
                  // Esc on the screen goes to the shell, as it does from the
                  // shadow field (see onScreenKeyDown).
                  'data-own-escape': direct ? '' : undefined,
                  onClick: onScreenClick,
                  onKeyDown: onScreenKeyDown,
                  onPaste: onDirectPaste
                }),
                // Direct mode's shadow field: invisible, it holds the keyboard
                // and turns what is typed into bytes for the shell (see
                // onDirectInput). It owns Tab and Escape, which go to the shell
                // too — the header's close button closes the sheet.
                direct
                  ? h('textarea', {
                      ref: directRef,
                      class: 'cli__direct',
                      'aria-label': 'Terminal input — type to send keys to the shell',
                      autocomplete: 'off',
                      autocorrect: 'off',
                      autocapitalize: 'off',
                      spellcheck: 'false',
                      enterkeyhint: 'enter',
                      rows: 1,
                      'data-own-tab': '',
                      'data-own-escape': '',
                      onInput: onDirectInput,
                      onKeyDown: onDirectKeyDown,
                      onPaste: onDirectPaste,
                      onFocus: () => setDirectFocused(true),
                      onBlur: () => setDirectFocused(false)
                    })
                  : null,
                // The suggestion row: the session's own commands and the
                // project's own top-level names. A chip only rewrites the
                // field (see applySuggestion) — Enter still runs it.
                !direct && suggestions.length
                  ? h('div', { class: 'cli__suggest', role: 'group', 'aria-label': 'Command suggestions' },
                      suggestions.map((s) => h('button', {
                        key: s.kind + ':' + s.text,
                        class: 'cli__suggest-chip',
                        type: 'button',
                        title: 'Use “' + s.text + '”',
                        onMouseDown: keepEditorFocus,
                        onClick: () => applySuggestion(s.text)
                      }, s.text))
                    )
                  : null,
                direct ? null : h('div', { class: 'cli__prompt-row' },
                h('span', { class: 'cli__prompt-mark', 'aria-hidden': 'true' }, '❯'),
                h('input', {
                ref: inputRef,
                class: 'input cli__prompt',
                type: 'text',
                value: cmdText,
                onInput: onPromptInput,
                placeholder: 'Type a command — runs in the project folder',
                'aria-label': 'Command line',
                autocomplete: 'off',
                autocapitalize: 'off',
                // Labels the phone's own action key with what it does here.
                enterkeyhint: 'send',
                spellcheck: 'false',
                // Plain Tab is the shell's completion key here, not focus
                // navigation: the sheet's Tab cycle (useModal) skips a
                // control marked `data-own-tab`. Shift+Tab still moves on.
                'data-own-tab': '',
                // Never disabled: disabling a focused input blurs it, which
                // closes a phone's keyboard. Writes are queued instead.
                onKeyDown: (e) => {
                // A hardware Tab, arrow or Page key does what the same
                // key on the row does (local edit at the shell, bytes to
                // a program). ←/→/Home/End at the shell keep the
                // browser's own caret movement.
                const hk = keyForEvent(e);
                if (hk) {
                if (!programMode() && (hk.id === 'left' || hk.id === 'right' || hk.id === 'home' || hk.id === 'end')) return;
                e.preventDefault();
                sendKey(hk);
                return;
                }
                if (e.key !== 'Enter') return;
                e.preventDefault();
                // Ctrl+Enter (or Cmd+Enter) sends the line with no
                // terminator, for a program waiting on a single key.
                if (e.ctrlKey || e.metaKey) runRaw();
                else runCommand();
                }
                }),
                cmdText
                ? h('button', {
                class: 'cli__prompt-clear',
                type: 'button',
                title: 'Clear command line',
                'aria-label': 'Clear command line',
                tabindex: '-1',
                onMouseDown: keepEditorFocus,
                onClick: clearField
                }, '✕')
                : null,
                h('button', {
                class: 'cli__prompt-send',
                type: 'button',
                title: 'Run command (Enter)',
                'aria-label': 'Run command',
                tabindex: '-1',
                onMouseDown: keepEditorFocus,
                onClick: runCommand
                }, '↵')
                ),
                // The key bar: a single swipeable primary row (`row === 1`)
                // with a pinned Expand (`▾`/`▴`) toggle on the right. Tapping
                // Expand reveals the drawer (`row === 2..4`) with Home/End,
                // PgUp/PgDn, Fn, ^D/^Z/^L, Del, Space, Paste, and the extra
                // shell symbols (`~`, `$`, `*`, `&`, `>`).
                h('div', {
                class: 'cli__keys cli__keys--primary' + (isProgram ? ' is-prompt' : ''),
                role: 'group',
                'aria-label': 'Terminal control keys'
                },
                h('div', { class: 'cli__keys-track' },
                CLI_KEYS.filter((k) => k.row === 1).map((k) => h('button', {
                key: k.id,
                class: 'cli__key'
                + (k.role === 'modifier' ? ' cli__key--mod' : '')
                + (k.kind === 'sym' ? ' cli__key--sym' : '')
                + (k.kind === 'danger' ? ' cli__key--danger' : ''),
                type: 'button',
                title: k.title,
                'aria-label': k.title,
                'aria-pressed': k.role === 'modifier' ? (armed[k.id] ? 'true' : 'false') : null,
                tabindex: '-1',
                onMouseDown: keepEditorFocus,
                onClick: () => sendKey(k)
                }, k.label))
                ),
                h('button', {
                class: 'cli__key-expand' + (expanded ? ' is-open' : ''),
                type: 'button',
                title: expanded ? 'Hide extra terminal keys' : 'Show more terminal keys',
                'aria-label': expanded ? 'Hide extra terminal keys' : 'Show more terminal keys',
                'aria-expanded': expanded ? 'true' : 'false',
                tabindex: '-1',
                onMouseDown: keepEditorFocus,
                onClick: () => setExpanded((v) => !v)
                }, expanded ? '▴' : '▾')
                ),
                expanded
                ? h('div', {
                class: 'cli__keys-drawer' + (isProgram ? ' is-prompt' : ''),
                role: 'group',
                'aria-label': 'More terminal keys'
                },
                [2, 3, 4].map((row) => h('div', {
                key: 'drawer' + row,
                class: 'cli__keys cli__keys--drawer-row' + (isProgram ? ' is-prompt' : '')
                },
                CLI_KEYS.filter((k) => k.row === row).map((k) => h('button', {
                key: k.id,
                class: 'cli__key'
                + (k.role === 'modifier' ? ' cli__key--mod' : '')
                + (k.kind === 'sym' ? ' cli__key--sym' : '')
                + (k.kind === 'danger' ? ' cli__key--danger' : ''),
                type: 'button',
                title: k.title,
                'aria-label': k.title,
                'aria-pressed': k.role === 'modifier' ? (armed[k.id] ? 'true' : 'false') : null,
                tabindex: '-1',
                onMouseDown: keepEditorFocus,
                onClick: () => sendKey(k)
                }, k.label))
                ))
                )
                : null,
                // One-line hint under the rows, naming the current mode — and,
                // while a modifier is armed, what it is about to do. A Tab that
                // could not advance the line replaces it for a moment with the
                // reason (see completionNotice) — never a silent no-op.
                h('p', { class: 'cli__hint' + (notice ? ' cli__hint--notice' : ''), role: notice ? 'status' : null },
                notice
                ? notice
                : armedLabel
                ? armedLabel
                : isProgram
                ? 'Keys go to the running program — ^C stops it, Esc leaves it.'
                : direct
                ? 'Typing goes straight to the shell — tap the screen for the keyboard.'
                : 'Tab completes, ↑/↓ recall. Ctrl/Alt + a key sends a chord, ▾ shows more keys.'
                )
              )
      )
    )
  );
}
