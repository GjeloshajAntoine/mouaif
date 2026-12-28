'use strict';

// Native tool REST handlers (shell, subagent, tool list). Extracted
// from the original single-file http-server.js. Shared helpers live in
// src/server-shared.js.

const {
  sendJSON,
  qs,
  readJsonOr400,
  resolveModel,
  settings,
  chats,
  messages,
  usage,
  mcp,
  shellTool,
  ai,
  push,
  broadcast
} = require('./server-shared.js');
const { notifyAttention } = require('./attention-push.js');
const registry = require('./registry/index.js');

// ---- Interactive CLI session ------------------------------------------------
//
// A single persistent command-line child per project (the platform shell:
// cmd.exe on Windows, the user's $SHELL or /bin/sh on POSIX) with
// stdin/stdout/stderr carried over HTTP. All commands run in the project
// directory ("default path to the project"). The session is created with
// `windowsHide` and no window is ever shown; output streaming rides the
// SSE endpoint (see startCliSession below).
//
// The child runs on a pseudo-terminal (see src/pty.js), which is what lets
// prompting programs ask a question and keeps tools like npm from masking
// output they only print in full to a terminal. POSIX uses script/python;
// Windows uses node-pty's prebuilt ConPTY bridge. If no backend can load, the
// session falls back to piped stdio and commands that require a TTY fail or
// exit immediately. Everything non-interactive still works in that degraded
// mode.

const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const pty = require('./pty.js');

const cliSessions = new Map(); // projectDir -> { child, projectDir, id, startedAt }

// Reap every live CLI child on parent exit so a server shutdown never
// leaves orphaned cmd.exe processes behind (same pattern as the native
// shell tool's liveChildren set).
let cliExitHooked = false;
function hookCliExit() {
  if (cliExitHooked) return;
  cliExitHooked = true;
  const reap = () => {
    for (const s of cliSessions.values()) {
      try { if (s.child && !s.child.killed) s.child.kill(); } catch { /* already gone */ }
    }
    cliSessions.clear();
  };
  process.on('exit', reap);
  process.on('SIGINT', () => { reap(); process.exit(130); });
  process.on('SIGTERM', () => { reap(); process.exit(143); });
}

function cliShellMeta() {
  // Default grid for a PTY-backed session. The modal renders plain text and
  // does not yet report its own size, so this is a sensible fixed terminal
  // size rather than the browser viewport.
  const cols = 100;
  const rows = 30;
  if (process.platform === 'win32') {
    // Windows Terminal Detection: if the session's env already has a WSL
    // or PowerShell default, use it; otherwise cmd.exe (the classic prompt).
    return {
      exe: process.env.ComSpec || 'cmd.exe',
      args: [],
      label: 'Command Prompt (cmd.exe)',
      windows: true,
      cols,
      rows
    };
  }
  const shellPath = process.env.SHELL || '/bin/sh';
  return {
    exe: shellPath,
    args: [],
    label: 'Shell (' + shellPath + ')',
    windows: false,
    cols,
    rows
  };
}

// A command that starts with a space stays out of the history, which is how an
// agent's commands do (keepOutOfHistory in src/tools/cliSession.js). fish always
// works that way, bash does with HISTCONTROL, and zsh needs this option.
function shellHistoryArgs(exe) {
  return /^zsh/.test(require('node:path').basename(exe)) ? ['-o', 'HIST_IGNORE_SPACE'] : [];
}

// Start the persistent session (idempotent) and return the session handle.
//
// The session runs on a pseudo-terminal when one can be allocated. That
// matters for prompting programs: over pipes (`stdio: ['pipe', ...]`) the
// child's stdin is not a TTY, so a program that asks a question either gets
// an immediate EOF or refuses to prompt at all — `npm publish` under 2FA
// answers `EOTP` with a masked auth URL instead of asking for a code, and
// `read` returns an empty answer. With a PTY the prompt is written to the
// screen, the user types the answer into the modal's prompt line, and it is
// delivered to the still-running child.
//
// The TTY comes from src/pty.js. POSIX uses util-linux/BSD `script(1)` or
// python3's `pty` module without a native addon. Windows uses node-pty's
// published ConPTY prebuild; node-pty is optional, so an unavailable binary
// keeps the piped spawn below instead of preventing mouaif from starting.
//
// A PTY merges stdout and stderr into one stream, so `attachCliStream`
// labels every chunk `stdout`; there is no separate stderr channel to
// preserve. The piped fallback keeps the old triple and stderr keeps its own
// channel.
function ensureCliSession(projectDir) {
  const key = String(projectDir || '');
  const existing = cliSessions.get(key);
  if (existing && existing.child && !existing.child.killed) return existing;
  const meta = cliShellMeta();
  let child = null;
  let isPty = false;
  if (pty.isAvailable()) {
    try {
      // The shell is only interactive once it has a TTY, so ask for `-i`
      // here rather than in cliShellMeta (the piped fallback must not: bash
      // warns about job control with no TTY).
      const ptyArgs = (!meta.windows && meta.args.indexOf('-i') === -1)
        ? meta.args.concat(shellHistoryArgs(meta.exe), '-i')
        : meta.args;
      child = pty.spawnPty(meta.exe, ptyArgs, {
        cwd: projectDir,
        // The child inherits the server's env; force a colour-capable TERM
        // so utilities that gate formatting on terminfo behave.
        // A "dumb" or empty TERM (the server was started from a service
        // manager or a pipe) would tell programs there is no real terminal.
        env: Object.assign({}, process.env, {
          TERM: (process.env.TERM && process.env.TERM !== 'dumb') ? process.env.TERM : 'xterm-256color',
          // The bash half of shellHistoryArgs. The user's own .bashrc still
          // has the last word.
          HISTCONTROL: process.env.HISTCONTROL || 'ignorespace'
        })
      });
      isPty = !!child;
    } catch {
      child = null;
      isPty = false;
    }
  }
  if (!child) {
    child = spawn(meta.exe, meta.args, {
      cwd: projectDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }
  const session = {
    id: 'cli_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    projectDir,
    child,
    startedAt: Date.now(),
    // True when the child runs on a pseudo-terminal (see src/pty.js).
    pty: isPty,
    // Record the platform so command writes use the correct line
    // terminator: CRLF for cmd.exe on Windows, LF for sh/bash on POSIX.
    windows: !!meta.windows,
    // Chats the user let read (or read and type in) this terminal, keyed by
    // chat id (src/tools/cliSession.js). They live and die with the session.
    agentGrants: new Map(),
    // When the user last typed here: an agent send waits for a quiet gap.
    lastUserInputAt: 0,
    // True once the shell marked its prompt (bracketed paste), so an agent
    // send can wait for the prompt instead of guessing from quiet output.
    promptMarker: false,
    // What the shell last said about its line editor: true when it is waiting
    // for a command, false once it took one, null when it never said.
    lineEditor: null
  };
  hookCliExit();
  cliSessions.set(key, session);
  // Reap on exit so a closed session doesn't leak. A PTY reports exit
  // through `onExit`; a piped child uses the standard `exit` event.
  const reap = () => { session.exited = true; if (cliSessions.get(key) === session) cliSessions.delete(key); };
  if (isPty) child.onExit(reap);
  else child.on('exit', reap);
  return session;
}

function closeCliSession(projectDir) {
  const key = String(projectDir || '');
  const session = cliSessions.get(key);
  if (!session) return false;
  try {
    if (session.child && !session.child.killed) session.child.kill();
  } catch { /* already gone */ }
  cliSessions.delete(key);
  return true;
}

function findCliSessionById(id) {
  for (const s of cliSessions.values()) if (s.id === id) return s;
  return null;
}

function getCliSessionForProject(projectDir) {
  if (!projectDir) return null;
  return cliSessions.get(cliSessionKey(projectDir)) || cliSessions.get(String(projectDir)) || null;
}

function isCliRunning(session) {
  return !!(session && session.child && !session.child.killed && !session.exited);
}

// Public, secret-free summary of a session for GET /api/tools/cli/sessions.
function describeCliSession(s) {
  const buf = ensureCliBuffer(s);
  return {
    id: s.id,
    projectDir: s.projectDir,
    shell: cliShellMeta().label,
    interactive: !!s.pty,
    startedAt: s.startedAt,
    running: isCliRunning(s),
    agentGrants: require('./tools/cliSession.js').publicGrants(s),
    seq: buf.seq,
    bytes: buf.bytes
  };
}

// The session map is keyed by the *real* path (GET /cli/session resolves
// symlinks before creating the session), so the command and close handlers
// must resolve the path the browser sends the same way — otherwise a project
// opened through a symlink gets a 404 on every command and its shell is never
// closed. Falls back to the raw string when the path no longer exists, which
// still matches a session keyed before the directory disappeared.
function cliSessionKey(projectDir) {
  const raw = String(projectDir || '');
  try { return require('node:fs').realpathSync(raw); } catch { return raw; }
}

// Write one command line to the session's stdin. Shared by the HTTP handler
// and the tests so the terminator rule lives in exactly one place: CRLF for
// cmd.exe on Windows, LF for sh/bash on POSIX. A PTY in canonical mode also
// accepts CR to submit, but LF is what the piped path needs and what the
// shell consumes cleanly under both.
//
// `raw` writes the text with no terminator: an interactive program waiting on
// a single key (a `y/n` confirmation, a pager, a TUI) needs the byte alone,
// where appending a newline would answer a *second* prompt.
function writeCliCommand(session, cmd, raw) {
  if (!session || !session.child) return false;
  const newline = session.windows ? '\r\n' : '\n';
  const line = String(cmd) + (raw ? '' : newline);
  if (session.pty) {
    if (typeof session.child.write !== 'function') return false;
    session.child.write(line);
    return true;
  }
  if (!session.child.stdin || !session.child.stdin.writable) return false;
  session.child.stdin.write(line);
  return true;
}

// ---- Background output ring buffer ------------------------------------------
//
// A session outlives the modal (docs/features/background-terminal.md), so a
// client that reattaches needs the output it missed. Every broadcast chunk is
// kept in a bounded per-session ring, tagged with a monotonically increasing
// `seq`. Once the ring holds more than CLI_BUFFER_BYTES the oldest chunks are
// dropped and `firstSeq` moves forward, so a replay can tell the client that
// a prefix is gone instead of silently showing a truncated transcript.
const CLI_BUFFER_BYTES = 256 * 1024;

function ensureCliBuffer(session) {
  if (!session.output) session.output = { seq: 0, chunks: [], bytes: 0, firstSeq: 1, cap: CLI_BUFFER_BYTES };
  return session.output;
}

// Append one chunk and return the stored entry (with its seq). `meta` rides
// along on non-output chunks (the `agent` marker); `data` stays the text a
// client paints, so an older client paints nothing for them.
function bufferCliChunk(session, stream, data, meta) {
  const buf = ensureCliBuffer(session);
  const entry = { seq: ++buf.seq, stream, data: String(data) };
  if (meta && typeof meta === 'object') entry.meta = meta;
  buf.chunks.push(entry);
  buf.bytes += entry.data.length;
  // Drop from the front, but always keep the newest chunk even if it alone
  // is larger than the cap (a single huge write is still worth replaying).
  while (buf.bytes > buf.cap && buf.chunks.length > 1) {
    const old = buf.chunks.shift();
    buf.bytes -= old.data.length;
    buf.firstSeq = buf.chunks[0].seq;
  }
  return entry;
}

// The chunks after `since` (exclusive). `since` omitted / 0 means "the whole
// retained tail". `dropped` is true when chunks the caller has not seen were
// evicted from the ring before it asked.
function readCliBuffer(session, since) {
  const buf = ensureCliBuffer(session);
  const after = Number.isFinite(since) && since > 0 ? since : 0;
  const chunks = buf.chunks.filter((c) => c.seq > after);
  const dropped = buf.chunks.length > 0 && buf.chunks[0].seq > after + 1;
  return { seq: buf.seq, firstSeq: buf.firstSeq, dropped, bytes: buf.bytes, chunks };
}

// Forward a session's stdout/stderr to the SSE broadcast channel. The
// browser opens GET /events, receives the session id, and listens for
// `cli_output` frames tagged with that id. Every frame is also kept in the
// session's ring buffer (see bufferCliChunk) and carries its `seq`, so a
// modal that reopens later can replay what it missed.
function attachCliStream(session, broadcast) {
  if (!session || !session.child || !broadcast) return;
  ensureCliBuffer(session);
  session._broadcast = broadcast;
  // Agent-access state (grants, "waiting to type") for open sheets. Not
  // buffered and without a seq: a reopening sheet reads the current state
  // from GET /cli/session instead of replaying old ones.
  session.emitMeta = (meta) => broadcast('cli_output', { id: session.id, stream: 'meta', data: '', meta });
  const send = (stream, data) => {
    const entry = bufferCliChunk(session, stream, data);
    if (stream === 'stdout') {
      const on = entry.data.lastIndexOf('\x1b[?2004h');
      const off = entry.data.lastIndexOf('\x1b[?2004l');
      if (on !== -1) session.promptMarker = true;
      if (on !== off) session.lineEditor = on > off;
    }
    broadcast('cli_output', { id: session.id, stream, data: entry.data, seq: entry.seq });
  };
  // Output arrives in arbitrary byte chunks, so a multi-byte UTF-8 character
  // (`é`, `✓`, an emoji, a box-drawing border) can be split across two of
  // them. Decoding each chunk on its own turns both halves into U+FFFD `�`.
  // A StringDecoder per stream holds the incomplete tail until the rest
  // arrives; `end()` flushes whatever is left when the child exits.
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const emit = (stream, d) => {
    const data = Buffer.isBuffer(d) ? decoders[stream].write(d) : String(d);
    if (data) send(stream, data);
  };
  const flush = () => {
    for (const stream of Object.keys(decoders)) {
      const rest = decoders[stream].end();
      if (rest) send(stream, rest);
    }
  };
  if (session.pty) {
    // A PTY merges stdout and stderr into one readable stream and reports
    // the exit code through onExit (the child has no `exit` event). Every
    // chunk is labelled stdout because the two channels are no longer
    // distinguishable.
    session.child.onData((d) => emit('stdout', d));
    session.child.onExit(({ exitCode }) => { flush(); emit('exit', String(exitCode)); });
    return;
  }
  session.child.stdout.on('data', (d) => emit('stdout', d));
  session.child.stderr.on('data', (d) => emit('stderr', d));
  session.child.on('exit', (code) => { flush(); emit('exit', String(code)); });
}

// The marker an agent send leaves in the output stream, just before its keys
// reach the shell: the sheet marks the row the echo lands on, and cli_read
// never returns it (it reads stdout/stderr only).
function bufferAgentInput(session, meta) {
  if (!session) return null;
  const entry = bufferCliChunk(session, 'agent', '', meta);
  if (typeof session._broadcast === 'function') {
    try { session._broadcast('cli_output', { id: session.id, stream: 'agent', data: '', seq: entry.seq, meta }); } catch { /* best-effort */ }
  }
  return entry;
}

// ---- Tools API ---------------------------------------------------------------
//
// REST surface for the native tool set (shell, file tools).
// Routes:
//   GET  /api/tools/list?projectDir=<abs>
//        Catalog of every tool the model can be advertised to use on
//        this project: native shell + file tools, plus MCP-discovered
//        tools whose server is currently running. The chat UI reads
//        this to render the per-chat tool toggles shown below the
//        system prompt on a brand-new chat.
//   POST /api/tools/shell  body: { projectDir, cmd, timeoutMs? }
//     -> NDJSON stream (application/x-ndjson): `output` lines while the
//        command runs, then `result` line with
//        { ok, stdout, stderr, exitCode, durationMs } | { ok:false, error, code }
// The tool is off unless the project's resolved settings enable it
// (settings.tools.shell.enabled). A disabled project returns
// ETOOL_DISABLED with HTTP 403.

// pushNativeTool(tools, opts) — append one built-in tool entry to the
// catalog. All the single native tools advertise the same shape
// ({ name, kind: 'native', source, description }); only the module to
// load, its spec accessor and the fallback description differ, so the
// six repetitive try/catch + push blocks collapse into one loader.
// `opts.spec(mod)` returns the tool's `function` block (or undefined).
// If the module cannot be loaded the tool is silently omitted.
function pushNativeTool(tools, opts) {
  try {
    const mod = require(opts.load);
    const fn = opts.spec(mod) || {};
    tools.push({
      name: opts.name,
      kind: 'native',
      source: opts.source,
      description: fn.description || opts.fallback,
      parameters: fn.parameters || null
    });
  } catch { /* module unavailable; omit */ }
}

// listNativeTools() -> Array<{ name, kind, source, description, parameters }>
//
// The native half of the tool catalog (shell, tasks, progress, file tools,
// the chat/app functions, and the feature report) with no project context —
// the same entries GET /api/tools/list serves before MCP tools are appended.
// Grouping consumers (the agent feature summary) need the names, and reusing
// this builder keeps them from enumerating the tools a second time.
function listNativeTools() {
  const tools = [];
pushNativeTool(tools, { load: './tools/shell.js', name: 'shell', source: 'shell', fallback: 'Run a shell command in the project directory.', spec: (m) => m.SPEC && m.SPEC.function });
pushNativeTool(tools, { load: './tools/subagent.js', name: 'subagent', source: 'subagent', fallback: 'Delegate a focused task to a nested AI call.', spec: (m) => m.SPEC && m.SPEC.function });
for (const spec of require('./tools/subagent-orchestration.js').SPECS) {
  pushNativeTool(tools, { load: './tools/subagent-orchestration.js', name: spec.function.name, source: 'subagent', fallback: spec.function.description, spec: () => spec.function });
}
pushNativeTool(tools, { load: './agentFeatures.js', name: 'list_features', source: 'mouaif', fallback: 'Describe mouaif feature state.', spec: (m) => m.LIST_FEATURES_SPEC && m.LIST_FEATURES_SPEC.function });
// ask_user, task, report_progress and webpreview advertise the `chats`
// source: they are leaves of that family in frontend/src/toolGroups.js
// (which is authoritative for grouping), so the catalog must not name a
// group the trees do not render.
pushNativeTool(tools, { load: './tools/ask.js', name: 'ask_user', source: 'chats', fallback: 'Ask the user a structured question with options.', spec: (m) => m.SPEC && m.SPEC.function });
pushNativeTool(tools, { load: './tools/task.js', name: 'task', source: 'chats', fallback: 'Create, update, track progress on, and list structured tasks with subtasks.', spec: (m) => m.SPEC && m.SPEC.function });
pushNativeTool(tools, { load: './tools/progress.js', name: 'report_progress', source: 'chats', fallback: 'Report real-time progress on a long-running operation.', spec: (m) => m.SPEC && m.SPEC.function });
pushNativeTool(tools, { load: './tools/webpreview.js', name: 'webpreview', source: 'chats', fallback: 'Open a web URL in the debug Chrome and return a small screenshot of the page.', spec: (m) => m.SPEC && m.SPEC.function });
// restart_app and list_features advertise the `mouaif` source:
// they are leaves of that family in frontend/src/toolGroups.js (which is
// authoritative for grouping), so the catalog must not name a group the
// trees do not render.
pushNativeTool(tools, { load: './tools/restart.js', name: 'restart_app', source: 'mouaif', fallback: 'Gracefully restart mouaif from the current chat.', spec: (m) => m.SPEC && m.SPEC.function });
pushNativeTool(tools, { load: './tools/groupCli.js', name: 'group_cli', source: 'mouaif', fallback: 'Run an ordered group of shell commands.', spec: (m) => m.SPEC && m.SPEC.function });
// cli_read and cli_send work in the user's own terminal, for a chat the user granted access.
for (const [name, spec] of Object.entries(require('./tools/cliSession.js').SPECS)) {
  pushNativeTool(tools, { load: './tools/cliSession.js', name, source: 'mouaif', fallback: spec.function.description, spec: () => spec.function });
}
// schedule_wake, schedule_list and schedule_cancel queue wake-ups for the chat.
for (const [name, spec] of Object.entries(require('./tools/schedule.js').SPECS)) {
  pushNativeTool(tools, { load: './tools/schedule.js', name, source: 'mouaif', fallback: spec.function.description, spec: () => spec.function });
}
// webhook_create, webhook_status and webhook_delete manage the chat's webhook.
for (const [name, spec] of Object.entries(require('./tools/webhook.js').SPECS)) {
  pushNativeTool(tools, { load: './tools/webhook.js', name, source: 'mouaif', fallback: spec.function.description, spec: () => spec.function });
}
// hook_create, hook_list and hook_delete manage the chat's hooks.
for (const [name, spec] of Object.entries(require('./tools/hooks.js').SPECS)) {
  pushNativeTool(tools, { load: './tools/hooks.js', name, source: 'mouaif', fallback: spec.function.description, spec: () => spec.function });
}
for (const [name, definition] of Object.entries(require('./tools/appToolNames.js').DEFINITIONS)) {
  pushNativeTool(tools, { load: './tools/mouaif.js', name, source: definition.source,
    fallback: definition.description, spec: (m) => m.SPECS[name].function });
}
try {
  const ft = require('./tools/files.js');
  for (const name of ft.FILE_TOOL_NAMES) {
    const spec = ft.SPECS && ft.SPECS[name];
    tools.push({
      name,
      kind: 'native',
      source: 'files',
      description: (spec && spec.function && spec.function.description) || '',
      parameters: (spec && spec.function && spec.function.parameters) || null
    });
  }
} catch { /* files module unavailable; omit */ }
  return tools;
}

registry.tools.registerSource('native', registry.PRIORITIES.builtin, () => listNativeTools());
registry.tools.registerSource('mcp', registry.PRIORITIES.extension, ({ projectDir } = {}) => {
  if (!projectDir) return [];
  try {
    const mcpMod = require('./mcp.js');
    const specs = mcpMod.listComposedToolSpecs(projectDir);
    return (specs || []).map((s) => ({
      name: s.name,
      kind: 'mcp',
      source: s.serverSlug || '',
      serverId: s.serverId || '',
      description: s.description || '',
      parameters: s.parameters || null
    }));
  } catch { return []; }
});

async function handleTools(req, res, parsed, sessionToken = '') {
  const urlPath = parsed.pathname;
  const method = req.method;
  const q = parsed.query || {};

  // GET /api/tools/list[?projectDir=<abs>]
  // The catalog is read-only; it does not require a chat id. Native
  // tools are always present; MCP tools are filtered to servers
  // whose session is currently 'ready' (decisions §18: tools belong
  // to a running session). A server that is not running is not
  // listed — the user can start it from Settings → MCP, and a
  // subsequent call will pick up the newly discovered tools.
  //
  // `projectDir` is OPTIONAL: the native tools are the same for every
  // project, so the app-level surfaces (Custom prompts → Chat preset)
  // ask for the catalog with no project. Only the MCP half is
  // project-scoped, and it is simply skipped when no project is given.
  if (urlPath === '/api/tools/list' && method === 'GET') {
    const projectDir = qs(q, 'projectDir');
    // A chat opening (or the mobile UI re-loading a project) should
    // re-attach the MCP servers it needs. The Settings UI documents
    // this as "open a chat that references a stopped server" — without
    // it, the tool list comes back empty after a server restart.
    // Wait for discovery so this response is authoritative. Returning
    // before the servers finish starting makes a fresh .mcp.json
    // configuration disappear from the first tool catalog (there may be
    // no cache yet), and callers have no completion signal to know when
    // to retry. ensureServersRunning isolates failures per server, so one
    // broken MCP process does not fail the native-tool catalog.
    // Both MCP calls are project-scoped — skipped when no project is given.
    if (projectDir) await mcp.ensureServersRunning(projectDir).catch(() => []);
    const tools = registry.tools.list({ projectDir });
    // A shared project used from another mouaif: the catalog lists only what
    // the share allows, from the same gate the tool loop enforces, so the
    // chat's Tools card matches what the model is offered
    // (docs/features/share-project.md).
    const shareGate = require('./share-gate.js');
    const visible = shareGate.currentCaller() ? shareGate.filterToolList(tools) : tools;
    // The project's simplified tool view (docs/features/simplified-tool-view.md)
    // rides along so the chat regroups the catalog without a second request.
    let toolView = null;
    if (projectDir) {
      try { toolView = settings.getResolved(projectDir).toolView || null; } catch { toolView = null; }
    }
    return sendJSON(res, 200, { tools: visible, toolView });
  }

  // POST /api/tools/shell/review  body: { projectDir, cmd, cwd?, chatId? }
  //   -> { ok, text, verdict, model, usage, cost, durationMs } | { ok:false, error, code }
  //
  // The shell-review reviewer (src/shellReview.js): a second model reads one
  // command and reports what it does. Display-only — this route never runs the
  // command, never grants a permission and never answers an approval; it is
  // what the composer's review button and an on-demand review use. The
  // automatic (`mode: 'always'`) path runs inside the tool loop and emits
  // `shell_review` on the chat stream instead of calling this endpoint.
  //
  // The reviewer's own cost is attributed to the chat when one is given: it is
  // billed work that is not a chat turn, the same rule dictation follows
  // (see src/server-handlers-transcribe.js).
  if (urlPath === '/api/tools/shell/review' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const cmd = body && typeof body.cmd === 'string' ? body.cmd : '';
    const chatId = body && typeof body.chatId === 'string' ? body.chatId : '';
    let cwd = body && typeof body.cwd === 'string' ? body.cwd : '';
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (!cmd.trim()) return sendJSON(res, 400, { error: 'cmd is required' });
    if (chatId && !chats.getChat(projectDir, chatId)) {
    return sendJSON(res, 404, { error: 'Chat not found', chatId });
    }
    if (!cwd && chatId) {
    try { cwd = require('./chatWorkingFolder.js').resolve(projectDir, chatId); }
    catch { cwd = projectDir; }
    } else if (!cwd) {
    cwd = projectDir;
    }
    const review = await require('./shellReview.js').reviewCommand({ projectDir, cmd, cwd, chatId });
    if (review.ok && chatId && review.cost && review.cost.known && Number.isFinite(review.cost.total) && review.cost.total > 0) {
      try { messages.addChatCost(projectDir, chatId, review.cost.total); } catch { /* non-fatal */ }
    }
    // A failure keeps the HTTP status meaningful for a misconfigured review
    // and stays 200 for an upstream problem: the caller renders the same text
    // either way, and a 5xx would read as "the app is broken" rather than
    // "the reviewer could not answer".
    const status = review.ok ? 200
      : (review.code === 'EBADINPUT' ? 400
        : (review.code === 'EREVIEW_OFF' || review.code === 'EREVIEW_MODEL' ? 409 : 502));
    return sendJSON(res, status, review);
  }

  if (urlPath === '/api/tools/shell' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const cmd = body && typeof body.cmd === 'string' ? body.cmd : '';
    const shellOverride = body && typeof body.shell === 'string' ? body.shell : '';
    const timeoutMs = body && typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined;
    const chatId = body && typeof body.chatId === 'string' ? body.chatId : '';
    const callId = body && typeof body.callId === 'string' ? body.callId : '';
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (!cmd) return sendJSON(res, 400, { error: 'cmd is required' });
    if (!chatId || !callId) return sendJSON(res, 400, { error: 'chatId and callId are required' });
    if (!chats.getChat(projectDir, chatId)) return sendJSON(res, 404, { error: 'Chat not found', chatId });

    // The authorization gate owns enablement. A legacy `tools.shell.enabled`
    // check used to short-circuit here, but the authorization refactor
    // stores enablement as `mode` (off = disabled, ask/allow/allowlist =
    // enabled) with no `enabled` field — so that stale check always read
    // `false` and every direct `/shell` call failed with ETOOL_DISABLED
    // before ever reaching the prompt. authorize() below rejects `off` mode
    // itself (defense-in-depth), so the pre-check is dropped entirely.

    let authorization;
    const authorizationArgs = {
    cmd,
    ...(shellOverride ? { shell: shellOverride } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
    };
    try {
    authorization = await require('./tools/authorization.js').authorize({
    projectDir, chatId, callId, tool: 'shell', cmd, shell: shellOverride, summary: cmd, timeoutMs, flow: 'retry',
    args: authorizationArgs
    });
    } catch (e) {
    const status = e.code === 'ETOOL_DISABLED' || e.code === 'EDENIED' ? 403 : 400;
    return sendJSON(res, status, { ok: false, error: e.message, code: e.code || 'EAUTH' });
    }
    let autoReview = null;
    if (authorization.decision === 'prompt') {
    try {
      const shellReview = require('./shellReview.js');
      if (shellReview.shouldAutoReview(projectDir)) {
      let reviewCwd = projectDir;
      try { reviewCwd = require('./chatWorkingFolder.js').resolve(projectDir, chatId); } catch { reviewCwd = projectDir; }
      autoReview = await shellReview.startReview({ projectDir, chatId, callId, cmd, cwd: reviewCwd });
      if (autoReview && autoReview.autoAllowed) {
        authorization = await require('./tools/authorization.js').authorize({
        projectDir, chatId, callId, tool: 'shell', cmd, shell: shellOverride, summary: cmd, timeoutMs, flow: 'retry',
        args: authorizationArgs
        });
      }
      }
    } catch { /* a reviewer that fails never blocks the prompt */ }
    }
    if (authorization.decision === 'prompt') {
    notifyAttention({ sessionId: push.sessionIdFromToken(sessionToken), projectDir, chatId,
    name: 'authorization_required', data: { callId, tool: 'shell' } });
    return sendJSON(res, 409, {
    ok: false,
    code: 'EAUTH_REQUIRED',
    chatId,
    callId,
    tool: 'shell',
    cmd,
    timeoutMs: authorization.timeoutMs,
    projectDir,
    review: autoReview || undefined
    });
    }

    let workingDir;
    try { workingDir = require('./chatWorkingFolder.js').resolve(projectDir, chatId); }
    catch (e) { return sendJSON(res, 400, { ok: false, error: e.message, code: e.code || 'EBADPATH' }); }

    // Streamed NDJSON response (Content-Type: application/x-ndjson):
    // one line per live output chunk while the command is still running,
    // then a final `result` line with the complete tool result. The chat
    // composer's /shell card renders the output lines into its live
    // preview, so a direct run behaves exactly like a model-driven run
    // (which streams `shell_output` SSE frames). Error frames never
    // appear here — the pre-run failures above (authorization, bad
    // input) are plain JSON responses; only the run itself streams.
    // The client treats a non-NDJSON body as a fallback and reads it as
    // JSON, so an older server still works.
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    const out = await shellTool.runShell({
    projectDir: workingDir, cmd,
      shell: shellOverride || undefined,
      timeoutMs: authorization.timeoutMs,
      // Live output deltas for the composer card, mirroring the
      // `shell_output` SSE event of the model-driven path.
      onOutput: (stream, delta) => {
        try {
          res.write(JSON.stringify({ type: 'output', stream, delta }) + '\n');
        } catch { /* client disconnected; the run keeps going server-side */ }
      }
    });
    // Same identity header the model-facing tool message carries, so a
    // composer /shell run reads exactly like a model-driven run.
    if (out && typeof out === 'object' && !out.identity) out.identity = 'mouaif shell';
    try {
      res.end(JSON.stringify({ type: 'result', result: out }) + '\n');
    } catch { /* client gone */ }
    return;
  }

  // GET /api/tools/cli/session?projectDir=<abs>
  // Start (or reuse) the persistent interactive terminal session for the
  // project and return its id. The browser then opens GET /events and
  // listens for `cli_output` frames tagged with that id.
  if (urlPath === '/api/tools/cli/session' && method === 'GET') {
    const projectDir = qs(q, 'projectDir');
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    const fs = require('node:fs');
    let real;
    try { real = fs.realpathSync(projectDir); } catch { return sendJSON(res, 400, { error: 'project directory not found', code: 'ENOENT' }); }
    let st;
    try { st = fs.statSync(real); } catch { return sendJSON(res, 400, { error: 'project directory not found', code: 'ENOENT' }); }
    if (!st.isDirectory()) return sendJSON(res, 400, { error: 'projectDir is not a directory', code: 'ENOTDIR' });
    const session = ensureCliSession(real);
    // Attach the SSE output stream to the newly created (or reused)
    // session. Re-used sessions already have their stream attached —
    // attaching twice would double every output frame in the browser.
    if (!session._streamAttached) {
      session._streamAttached = true;
      attachCliStream(session, broadcast);
    }
    const meta = cliShellMeta();
    return sendJSON(res, 200, {
      id: session.id,
      projectDir: real,
      shell: meta.label,
      // True when the session runs on a pseudo-terminal — every POSIX host
      // (src/pty.js tries util-linux script, BSD script, then python3).
      // Diagnostic only: the modal no longer shows a badge for it.
      interactive: !!session.pty,
      // Chats that may read / type here (src/tools/cliSession.js).
      agentGrants: require('./tools/cliSession.js').publicGrants(session),
      startedAt: session.startedAt,
      defaultDir: real,
      // The newest buffered seq. A reopening modal replays up to here via
      // GET /api/tools/cli/output, then keeps only live frames above it.
      seq: ensureCliBuffer(session).seq
    });
  }

  // POST /api/tools/cli/share  body: { projectDir, chatId?, level, history? }
  // Give a chat access to this project's terminal, change it, or take it
  // back: level 'read' | 'write' grants (chatId required), 'off' revokes that
  // chat's grant, or every grant when chatId is omitted.
  if (urlPath === '/api/tools/cli/share' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = typeof body.projectDir === 'string' ? body.projectDir : '';
    const chatId = typeof body.chatId === 'string' ? body.chatId : '';
    const level = body.level;
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (level !== 'read' && level !== 'write' && level !== 'off') return sendJSON(res, 400, { error: "level must be 'read', 'write' or 'off'" });
    if (level !== 'off' && !chatId) return sendJSON(res, 400, { error: 'chatId is required to grant access' });
    const session = getCliSessionForProject(projectDir);
    if (!session || !isCliRunning(session)) return sendJSON(res, 404, { error: 'No terminal is open in this project — reopen Cli', code: 'ENOSESSION' });
    const access = require('./tools/cliSession.js');
    if (level === 'off') access.revoke(session, chatId || undefined);
    else {
      access.setGrant(session, chatId, level, body.history === true);
      // Reading is covered by the grant, as when it is allowed on the card.
      try { require('./tools/authorization.js').grantForSession(projectDir, chatId, 'cli_read'); } catch { /* the gate still asks */ }
    }
    return sendJSON(res, 200, { ok: true, id: session.id, agentGrants: access.publicGrants(session) });
  }

  // GET /api/tools/cli/sessions
  // Every live background terminal, so a UI can show "a shell is still
  // running in this project" without opening the modal. Optional
  // `projectDir` narrows the list to that project.
  if (urlPath === '/api/tools/cli/sessions' && method === 'GET') {
    const filter = qs(q, 'projectDir');
    const key = filter ? cliSessionKey(filter) : '';
    const out = [];
    for (const s of cliSessions.values()) {
      if (key && s.projectDir !== key && s.projectDir !== filter) continue;
      out.push(describeCliSession(s));
    }
    return sendJSON(res, 200, { sessions: out });
  }

  // GET /api/tools/cli/output?id=<sessionId>&since=<seq>
  // One-shot JSON replay of the session's buffered output after `since`
  // (exclusive; omitted = the whole retained tail). `dropped` is true when
  // the ring evicted chunks the caller never saw.
  if (urlPath === '/api/tools/cli/output' && method === 'GET') {
    const id = qs(q, 'id');
    if (!id) return sendJSON(res, 400, { error: 'id is required' });
    const session = findCliSessionById(id);
    if (!session) return sendJSON(res, 404, { error: 'cli session not found', code: 'ENOSESSION' });
    const since = parseInt(qs(q, 'since') || '0', 10);
    const r = readCliBuffer(session, Number.isFinite(since) ? since : 0);
    return sendJSON(res, 200, Object.assign({ id: session.id, running: isCliRunning(session) }, r));
  }

  // POST /api/tools/cli/command  body: { projectDir, cmd }
  // Write one command to the persistent session's stdin. The session
  // stays open; the next command appends after it.
  if (urlPath === '/api/tools/cli/command' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const cmd = body && typeof body.cmd === 'string' ? body.cmd : '';
    // `raw` sends the text with no line terminator (a single-key answer).
    const raw = !!(body && body.raw);
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    const session = cliSessions.get(cliSessionKey(projectDir)) || cliSessions.get(String(projectDir));
    if (!session) return sendJSON(res, 404, { error: 'cli session not found — reopen the command prompt', code: 'ENOSESSION' });
    session.lastUserInputAt = Date.now();
    try {
      if (!writeCliCommand(session, cmd, raw)) {
        return sendJSON(res, 410, { ok: false, error: 'cli session is not accepting input — reopen the command prompt', code: 'ENOWRITE' });
      }
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: e.message });
    }
  }

  // POST /api/tools/cli/close  body: { projectDir }
  // Kill the persistent session (idempotent).
  if (urlPath === '/api/tools/cli/close' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    // Close under both keys: the resolved one the session is stored under,
    // and the raw one in case the directory has since been removed.
    if (!closeCliSession(cliSessionKey(projectDir))) closeCliSession(projectDir);
    return sendJSON(res, 200, { ok: true });
  }

  // GET /api/tools/cli/jobs?projectDir=<abs>
  // List background CLI commands (started via shell / group_cli with async: true)
  // for this project, newest first, so the CLI modal can show them in its switcher.
  if (urlPath === '/api/tools/cli/jobs' && method === 'GET') {
    const projectDir = qs(q, 'projectDir');
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    const fs = require('node:fs');
    const path = require('node:path');
    const backgroundJobs = require('./tools/backgroundJobs.js');
    const resolved = path.resolve(projectDir);
    let jobs = [];
    try { jobs = backgroundJobs.listByProject(resolved); } catch { jobs = []; }
    // Also check realpath if different from lexical path (symlinked project dir).
    try {
      const real = fs.realpathSync(resolved);
      if (real !== resolved) {
        const seen = new Set(jobs.map((j) => j.jobId));
        for (const j of backgroundJobs.listByProject(real)) {
          if (!seen.has(j.jobId)) jobs.push(j);
        }
        jobs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      }
    } catch { /* ignore */ }
    return sendJSON(res, 200, { jobs });
  }

  // GET /api/tools/cli/job-output?projectDir=<abs>&jobId=<id>&offset=<bytes>
  // Read a background CLI command's log file incrementally from `offset` bytes.
  if (urlPath === '/api/tools/cli/job-output' && method === 'GET') {
    const projectDir = qs(q, 'projectDir');
    const jobId = qs(q, 'jobId');
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (!jobId) return sendJSON(res, 400, { error: 'jobId is required' });
    const fs = require('node:fs');
    const path = require('node:path');
    const backgroundJobs = require('./tools/backgroundJobs.js');
    let job = null;
    const resolved = path.resolve(projectDir);
    try { job = backgroundJobs.getByProject(resolved, jobId); } catch { /* try realpath */ }
    if (!job) {
      try {
        const real = fs.realpathSync(resolved);
        if (real !== resolved) job = backgroundJobs.getByProject(real, jobId);
      } catch { /* not found */ }
    }
    if (!job) return sendJSON(res, 404, { error: 'background job not found', code: 'ENOTARGET' });
    const reqOffset = Math.max(0, parseInt(qs(q, 'offset') || '0', 10) || 0);
    let data = '';
    let nextOffset = reqOffset;
    if (job.logPath && job.workingDir) {
      const absLog = path.resolve(job.workingDir, job.logPath);
      const base = path.resolve(job.workingDir) + path.sep;
      if (absLog.startsWith(base)) {
        try {
          const st = fs.statSync(absLog);
          const size = st.size;
          if (size > reqOffset) {
            const maxRead = 256 * 1024;
            const start = size - reqOffset > maxRead ? size - maxRead : reqOffset;
            const len = size - start;
            const buf = Buffer.alloc(len);
            const fd = fs.openSync(absLog, 'r');
            try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
            data = buf.toString('utf8');
            nextOffset = size;
          } else {
            nextOffset = size;
          }
        } catch { /* log may not exist yet */ }
      }
    }
    return sendJSON(res, 200, {
      jobId: job.jobId,
      state: job.state,
      exitCode: job.exitCode,
      signal: job.signal,
      pid: job.pid,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      logPath: job.logPath,
      label: job.label || null,
      cmd: job.cmd || null,
      offset: nextOffset,
      data
    });
  }

  // POST /api/tools/cli/job-stop  body: { projectDir, jobId }
  // Cancel a running background CLI command for this project.
  if (urlPath === '/api/tools/cli/job-stop' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const jobId = body && typeof body.jobId === 'string' ? body.jobId : '';
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (!jobId) return sendJSON(res, 400, { error: 'jobId is required' });
    const fs = require('node:fs');
    const path = require('node:path');
    const groupCli = require('./tools/groupCli.js');
    const resolved = path.resolve(projectDir);
    try {
      const result = groupCli.cancelBackgroundJobByProject(resolved, jobId);
      return sendJSON(res, 200, Object.assign({ ok: true }, result));
    } catch (e) {
      try {
        const real = fs.realpathSync(resolved);
        if (real !== resolved) {
          const result = groupCli.cancelBackgroundJobByProject(real, jobId);
          return sendJSON(res, 200, Object.assign({ ok: true }, result));
        }
      } catch { /* fall through */ }
      return sendJSON(res, e.code === 'ENOTARGET' ? 404 : 500, { ok: false, error: e.message, code: e.code });
    }
  }

  // POST /api/tools/webpreview  body: { projectDir, chatId, url, viewport?, mode? }
  // Direct user-facing refresh of the web preview from the full-screen
  // viewer (and the dock's Dismiss/Refresh cycle). The user may change the
  // capture resolution with `viewport` (preset id or "WIDTHxHEIGHT"). The
  // run goes through the same webpreview authorization gate as the
  // model-driven path, so a disabled tool (mode 'off') is refused and an
  // 'ask'-gated project still prompts. The result is returned as plain JSON
  // (no SSE stream) — the chat UI publishes the fresh screenshot into its
  // preview dock exactly as a model-driven capture does.
  if (urlPath === '/api/tools/webpreview' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const chatId = body && typeof body.chatId === 'string' ? body.chatId : '';
    const url = body && typeof body.url === 'string' ? body.url.trim() : '';
    const viewport = body && typeof body.viewport === 'string' ? body.viewport : '';
    const mode = body && typeof body.mode === 'string' ? body.mode : '';
    const callId = (body && typeof body.callId === 'string' && body.callId) ||
      ('ui_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7));
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (!url) return sendJSON(res, 400, { error: 'url is required' });
    if (!chatId) return sendJSON(res, 400, { error: 'chatId is required' });
    if (!chats.getChat(projectDir, chatId)) return sendJSON(res, 404, { error: 'Chat not found', chatId });
    // Gate through the same authorization module the model path uses. The URL
    // is the summary (matching the allowlist by hostname / full URL) and the
    // flow is 'retry' so a prompt resolves as a normal user decision.
    let authorization;
    try {
      authorization = await require('./tools/authorization.js').authorize({
      projectDir, chatId, callId, tool: 'webpreview', url, summary: url, flow: 'retry',
      viewport, previewMode: mode,
      args: { url, ...(viewport ? { viewport } : {}), ...(mode ? { mode } : {}) }
      });
    } catch (e) {
      const status = e.code === 'ETOOL_DISABLED' || e.code === 'EDENIED' ? 403 : 400;
      return sendJSON(res, status, { ok: false, error: e.message, code: e.code || 'EAUTH' });
    }
    if (authorization.decision === 'prompt') {
    notifyAttention({ sessionId: push.sessionIdFromToken(sessionToken), projectDir, chatId,
      name: 'authorization_required', data: { callId, tool: 'webpreview' } });
    return sendJSON(res, 409, {
      ok: false,
      code: 'EAUTH_REQUIRED',
      chatId,
      callId,
      tool: 'webpreview',
        url,
        projectDir
      });
    }
    // Run the native capture. Only the user-facing result is returned; the
    // screenshot is published to the dock by the same tool-publish hook the
    // model path uses.
    let wp;
    try { wp = require('./tools/webpreview.js'); }
    catch (e) {
      return sendJSON(res, 500, { ok: false, error: 'webpreview tool module unavailable: ' + (e.message || e), code: 'EMODULE' });
    }
    try {
      const out = await wp.runWebpreview({ url, viewport: viewport || undefined, mode: mode || undefined });
      return sendJSON(res, 200, out);
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: e.message || String(e), code: e.code || 'EWEBPREVIEW' });
    }
  }
// POST /api/tools/subagent  body: { projectDir, chatId, task, agent?, context?, images?, modelId?, providerId? }
// Direct subagent dispatch from the composer (@agent <task>). Runs the
// native subagent tool through the same authorization gate and the
  // same dispatcher the model-driven loop uses — one tool_call +
  // tool_result pair. JSON by default; Accept: application/x-ndjson opts
  // into live event frames followed by the same final result payload.
  if (urlPath === '/api/tools/subagent' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const chatId = body && typeof body.chatId === 'string' ? body.chatId : '';
    const task = body && typeof body.task === 'string' ? body.task.trim() : '';
    const agentName = body && typeof body.agent === 'string' ? body.agent.trim() : '';
    const context = body && typeof body.context === 'string' ? body.context : '';
    if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
    if (!chatId) return sendJSON(res, 400, { error: 'chatId is required' });
    if (!task) return sendJSON(res, 400, { error: 'task is required' });
    const chat = chats.getChat(projectDir, chatId);
    if (!chat) return sendJSON(res, 404, { error: 'Chat not found', chatId });

    // Model: the launching model is the chat's (or body.modelId when the chat
    // has none). An explicit body pair is also forwarded to the dispatcher as
    // the call's requested model below, so it beats an agent pin or a
    // chat/project subagent default like a model-chosen one does; before,
    // it only replaced the last-resort fallback and a pin silently won.
    const requested = require('./ai-stream.js').requestedSubagentModel(body);
    if (requested && (!requested.providerId || !requested.modelId)) return sendJSON(res, 400, { error: 'providerId and modelId must be supplied together', code: 'EBADINPUT' });
    const modelId = requested ? requested.modelId : (chat.modelId || '');
    const providerId = requested ? requested.providerId : (chat.providerId || '');
    if (!modelId) return sendJSON(res, 400, { error: 'No model selected for this chat' });
    let model;
    try { model = resolveModel(modelId, projectDir, providerId); }
    catch (e) { return sendJSON(res, e.code === 'EMODEL_NOT_FOUND' || e.code === 'EPROVIDER_NOT_FOUND' ? 404 : 400, { error: e.message, code: e.code || 'EBADMODEL' }); }
    // Inherit the chat's thinking level so a delegated run (agent pin or
    // generic) matches what a normal chat turn would send. An agent's own
    // thinkingLevel still wins inside the dispatcher.
    if ((!requested || (requested.modelId === chat.modelId && requested.providerId === chat.providerId)) &&
        typeof chat.thinkingLevel === 'string' && chat.thinkingLevel) model.thinkingLevel = chat.thinkingLevel;

    let appSettings;
    try { appSettings = settings.getApp(); } catch { /* defaults apply */ }
    const args = { task };
    if (agentName) args.agent = agentName;
    if (context) args.context = context;
    if (Object.prototype.hasOwnProperty.call(body, 'images')) args.images = body.images;
    if (requested) Object.assign(args, requested);

    const callId = 'direct_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const events = [];
    // Opt-in streaming keeps existing JSON callers compatible. The prompt
    // and activity arrive before the final result on direct @agent runs.
    const streaming = String(req.headers.accept || '').includes('application/x-ndjson');
    if (streaming) res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff'
    });
    const finish = (status, payload) => {
    if (!streaming) return sendJSON(res, status, payload);
    try { res.end(JSON.stringify({ type: 'result', result: payload }) + '\n'); }
    catch { /* disconnected client; dispatch already completed */ }
    };
    try {
    const out = await ai.runSingleToolCall(
        { id: callId, name: 'subagent', arguments: JSON.stringify(args) },
        {
          opts: {
          projectDir,
          chatId,
          appSettings,
          promptSize: chat.promptSize,
          enabledTools: Array.isArray(chat.tools) ? chat.tools : null,
          model,
          // The direct @agent dispatch is a one-shot synchronous call, not
          // a chat turn: keep its orchestration scope turn-local so no
          // chat-scoped persistent scope is created for it.
          persistentScope: false
          },
          onEvent: (name, data) => {
          notifyAttention({ sessionId: push.sessionIdFromToken(sessionToken), projectDir, chatId, name, data });
          events.push({ name, data });
          if (streaming) {
          try { res.write(JSON.stringify({ type: 'event', name, data }) + '\n'); }
          catch { /* client disconnected; keep the authorized run going */ }
          }
          },
          convo: null,
          toolSpecs: [],
          promptProfilesMod: null,
          discoveredToolNames: null,
          modelContentForTool: (name, exec) => (exec && exec.content) || '',
          getLastToolCallKey: () => null,
          setLastToolCallKey: () => {},
          getRepeatedToolCallCount: () => 0,
          setRepeatedToolCallCount: () => {},
          REPEATED_TOOL_CALL_LIMIT: 3
          }
      );
      const exec = out && out.exec;
      const result = exec && exec.result;
      const toolCall = events.find((e) => e.name === 'tool_call');
      const hasImages = result && Array.isArray(result.content) && result.content.some((block) => block.type === 'image');
      if (exec && exec.ok && result && ((typeof result.text === 'string' && result.text) || hasImages)) {
      let total = result.totalCost == null ? NaN : Number(result.totalCost);
        if (!(isFinite(total) && total >= 0) && result.model && result.usage) {
          try {
            const estimated = usage.computeCost({ model: result.model, usage: result.usage, app: appSettings });
            total = estimated.known ? estimated.total : NaN;
          } catch { total = NaN; }
        }
        const cost = isFinite(total) && total >= 0
          ? { known: true, input: 0, output: 0, total, currency: 'USD' }
          : { known: false, input: 0, output: 0, total: 0, currency: 'USD' };
        // Store generated artwork on an ordinary subagent result card so
        // direct @agent images survive reload. The assistant row owns billing.
        result.cost = cost;
        try {
        if (hasImages) messages.appendMessage(projectDir, chatId, {
        role: 'tool', phase: 'result', name: 'subagent', toolCallId: callId,
        ok: true, content: JSON.stringify(result)
        });
        messages.appendMessage(projectDir, chatId, {
        role: 'assistant',
        content: result.text || 'Generated image.',
            usage: result.usage || undefined,
            cost,
            modelId: result.model && result.model.id ? result.model.id : model.id,
            clientId: messages.normalizeClientId(body.clientId) || messages.newClientId('g')
          });
        } catch { /* direct dispatch still returns its result if persistence fails */ }
      }
      const payload = {
        ok: !!(exec && exec.ok),
        id: callId,
        name: 'subagent',
        args,
        result,
        toolCall: toolCall ? { id: toolCall.data && toolCall.data.id, name: toolCall.data && toolCall.data.name, args: toolCall.data && toolCall.data.args } : { id: callId, name: 'subagent', args }
      };
      return finish(200, payload);
      } catch (e) {
      const status = e && (e.code === 'ETOOL_DISABLED' || e.code === 'EDENIED') ? 403 : 500;
      return finish(status, { ok: false, error: (e && e.message) || String(e), code: (e && e.code) || 'ESUBAGENT' });
    }
  }

  return sendJSON(res, 404, { error: 'Not found' });
}

module.exports = {
  handleTools, ensureCliSession, closeCliSession, writeCliCommand, cliShellMeta, attachCliStream, cliSessionKey,
  // shared projects: which project a terminal session belongs to
  findCliSessionById, getCliSessionForProject, isCliRunning,
  // background terminal (docs/features/background-terminal.md)
  bufferCliChunk, readCliBuffer, bufferAgentInput, CLI_BUFFER_BYTES,
  // native tool catalog (shared with the agent feature summary)
  listNativeTools
};
