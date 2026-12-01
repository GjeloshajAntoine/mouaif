'use strict';

// The agent's hands on the user's own terminal (docs/features/background-terminal.md,
// "Agent access"). Two native tools, `cli_read` and `cli_send`, work on the
// project's live CLI session — the one the CLI sheet shows — and only for a
// chat the user granted access to.
//
// A grant belongs to one chat and one shell session:
//   level    'read' (see output) or 'write' (see output and type)
//   sinceSeq the first output the agent may read. 0 when the user included
//            earlier output; otherwise the buffer position at grant time, so
//            scrollback from before the grant (tokens, env dumps) stays private.
// It ends when the user revokes it, the shell exits (the grants live on the
// session object), or after GRANT_IDLE_MS without use.
//
// A chat without a grant does not get an error: the tool loop sees
// `accessCheck(...).request` and forces an approval card that asks for access
// (src/ai-stream.js). The card's answer comes back as `callOpts.cliGrant`
// and the runner records it before doing the work.

const NAMES = Object.freeze(['cli_read', 'cli_send']);

const MAX_READ_CHARS = 16 * 1024;
const MAX_WAIT_MS = 10_000;
const MAX_SEND_CHARS = 4096;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const MAX_SEND_TIMEOUT_MS = 120_000;
const GRANT_IDLE_MS = 30 * 60 * 1000;
// The user typed within this long: the agent's keystrokes would land in the
// middle of their line, so a send waits for a quiet gap first.
const USER_QUIET_MS = 2000;
const USER_WAIT_LIMIT_MS = 15_000;
// With no prompt marker to go by, a command counts as done once its output
// has been quiet this long. A shell that marks its prompt (bracketed paste)
// is waited on for the marker, with the longer quiet gap as a fallback for a
// program that stopped to ask something.
const QUIET_NO_MARKER_MS = 2000;
const QUIET_WITH_MARKER_MS = 5000;
const PASTE_ON = '\x1b[?2004h';

const REASON_PROP = {
  type: 'string',
  description: 'One short sentence the user sees when you first ask for access to their terminal (e.g. "Answer the npm one-time-code prompt").'
};

const SPECS = Object.freeze({
  cli_read: {
    type: 'function',
    function: {
      name: 'cli_read',
      description: 'Read output from the user\'s own open terminal (the CLI sheet in mouaif). Use it when the user points you at something in their terminal, or to watch a command you started there with cli_send. The first call in a chat asks the user for access. You only see output from when access was granted, unless the user included earlier output. Returns ANSI-stripped text and a `seq` cursor; pass it back as `since` to read only newer output.',
      parameters: {
        type: 'object',
        properties: {
          since: { type: 'integer', minimum: 0, description: 'Return only output after this seq (from an earlier cli_read or cli_send). Omit for everything you may see.' },
          waitMs: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, description: 'Wait up to this long for new output when there is none yet (0-10000, default 0).' },
          maxChars: { type: 'integer', minimum: 256, maximum: MAX_READ_CHARS, description: 'Keep at most this many characters from the end (default 16384).' },
          reason: REASON_PROP
        },
        additionalProperties: false
      }
    }
  },
  cli_send: {
    type: 'function',
    function: {
      name: 'cli_send',
      description: 'Type into the user\'s own open terminal (the CLI sheet in mouaif) and return what it printed. Use it when the work needs that live session: its shell state (venv, env vars, cwd), a program waiting for input (a one-time code, y/n, a REPL), or something the user started there. For ordinary commands use shell or group_cli instead. The first call in a chat asks the user for access to read and type. By default a newline is added and the call waits until the shell prompt is back or output goes quiet; `raw: true` sends keys as-is (e.g. "\\u0003" for Ctrl+C, "q", "y") and returns at once unless `wait` is "prompt".',
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'A command line, or raw keys with `raw: true` (max 4096 characters).' },
          raw: { type: 'boolean', description: 'Send `input` exactly, without Enter. Default false.' },
          wait: { type: 'string', enum: ['prompt', 'none'], description: '"prompt" (default for commands): return when the prompt is back, output goes quiet, or the timeout passes. "none" (default for raw keys): return right after sending.' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: MAX_SEND_TIMEOUT_MS, description: 'Longest wait for "prompt" (default 30000). A command still running when it passes keeps running; read it later with cli_read.' },
          reason: REASON_PROP
        },
        required: ['input'],
        additionalProperties: false
      }
    }
  }
});

function errResult(code, message) {
  const result = { ok: false, code, error: { code, message } };
  return { ok: false, content: JSON.stringify(result), result };
}

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function handlers() { return require('../server-handlers-tools.js'); }

// ---- ANSI → plain text ------------------------------------------------------
//
// What the model reads: escape sequences dropped, CRLF folded, and a line that
// was redrawn with `\r` (a progress bar) reduced to its last state.
function toPlainText(text) {
  const s = String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')       // OSC (title, links)
    .replace(/\x1b[P^_X][^\x1b]*\x1b\\/g, '')                // DCS / PM / APC / SOS
    .replace(/\x1b\[[0-9;?<=>!]*[ -/]*[@-~]/g, '')           // CSI
    .replace(/\x1b[()*+#%][\s\S]?/g, '')                     // charset designators
    .replace(/\x1b[@-_]/g, '')                               // other 2-byte escapes
    .replace(/\r\n/g, '\n');
  return s.split('\n').map((line) => {
    const parts = line.split('\r');
    let out = parts[parts.length - 1];
    if (!out && parts.length > 1) out = parts[parts.length - 2];
    // Backspace erases the character before it (shell echo of a correction).
    while (/[^\x08]\x08/.test(out)) out = out.replace(/[^\x08]\x08/, '');
    return out.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  }).join('\n');
}

// ---- grants ------------------------------------------------------------------

function grantsOf(session) {
  if (!session.agentGrants) session.agentGrants = new Map();
  return session.agentGrants;
}

function chatTitle(projectDir, chatId) {
  try {
    const chat = require('../chats.js').getChat(projectDir, chatId);
    return (chat && chat.title) || 'Untitled chat';
  } catch { return 'Untitled chat'; }
}

// Drop the grants nobody used for GRANT_IDLE_MS. Returns true when one went.
function expireIdle(session, now = Date.now()) {
  let changed = false;
  for (const [chatId, grant] of grantsOf(session)) {
    if (now - grant.lastUsedAt > GRANT_IDLE_MS) { grantsOf(session).delete(chatId); changed = true; }
  }
  if (changed) notifyGrants(session);
  return changed;
}

function publicGrants(session) {
  if (!session) return [];
  expireIdle(session);
  return Array.from(grantsOf(session).values()).map((g) => ({
    chatId: g.chatId,
    chatTitle: g.chatTitle,
    level: g.level,
    history: g.sinceSeq === 0,
    grantedAt: g.grantedAt,
    lastUsedAt: g.lastUsedAt
  }));
}

// Every open CLI sheet (and the File menu badge) follows grant changes live.
function notifyGrants(session) {
  emitMeta(session, { kind: 'grants', grants: publicGrants(session) });
}

function emitMeta(session, meta) {
  try { if (session && typeof session.emitMeta === 'function') session.emitMeta(meta); } catch { /* best-effort */ }
}

function setGrant(session, chatId, level, history) {
  if (!session || !chatId) return null;
  const lvl = level === 'write' ? 'write' : 'read';
  const buf = handlers().readCliBuffer(session, Number.MAX_SAFE_INTEGER);
  const now = Date.now();
  const prev = grantsOf(session).get(chatId);
  const grant = {
    chatId,
    chatTitle: chatTitle(session.projectDir, chatId),
    level: lvl,
    // Changing the level keeps what the chat could already see.
    sinceSeq: history ? 0 : (prev ? prev.sinceSeq : buf.seq),
    grantedAt: prev ? prev.grantedAt : now,
    lastUsedAt: now
  };
  grantsOf(session).set(chatId, grant);
  notifyGrants(session);
  return grant;
}

// revoke(session, chatId?) — one chat's grant, or every grant on the session.
function revoke(session, chatId) {
  if (!session) return 0;
  const grants = grantsOf(session);
  let n = 0;
  if (chatId) { if (grants.delete(chatId)) n = 1; }
  else { n = grants.size; grants.clear(); }
  if (n) notifyGrants(session);
  return n;
}

function grantFor(session, chatId) {
  if (!session || !chatId) return null;
  expireIdle(session);
  return grantsOf(session).get(chatId) || null;
}

function needFor(tool) { return tool === 'cli_send' ? 'write' : 'read'; }

// accessCheck(projectDir, chatId, tool) — read before the approval gate.
//   { ok: true, grant }      the chat already has the access the call needs
//   { request: {...} }       ask the user (forced approval card)
//   { error: execResult }    nothing to grant: no terminal is open
function accessCheck(projectDir, chatId, tool) {
  const h = handlers();
  const session = h.getCliSessionForProject(projectDir);
  if (!session || !h.isCliRunning(session)) {
    return { error: errResult('ENOSESSION', 'The user has no terminal open in this project. Use shell or group_cli for commands; if you need their live session, ask them to open File → Cli and try again.') };
  }
  const grant = grantFor(session, chatId);
  const need = needFor(tool);
  if (grant && (grant.level === 'write' || need === 'read')) return { ok: true, grant, session };
  return {
    request: {
      need,
      current: grant ? grant.level : null,
      sessionId: session.id,
      shell: h.cliShellMeta().label,
      projectDir: session.projectDir
    }
  };
}

// The approval card's text for an access request.
function describeRequest(tool, args, request) {
  const a = args && typeof args === 'object' ? args : {};
  const lines = [];
  if (typeof a.reason === 'string' && a.reason.trim()) lines.push('“' + a.reason.trim().slice(0, 300) + '”', '');
  lines.push((request.need === 'write' ? 'Wants to read and type in' : 'Wants to read') + ' your terminal: ' + request.shell + ' in ' + request.projectDir);
  if (request.current === 'read') lines.push('It can read it already; this asks to type too.');
  if (tool === 'cli_send' && typeof a.input === 'string') lines.push('', 'First input: ' + previewInput(a.input, a.raw === true));
  return lines.join('\n');
}

// What a send looks like on a card or in the terminal's agent marker.
function previewInput(input, raw) {
  const s = String(input == null ? '' : input);
  const shown = raw
    ? Array.from(s).map((ch) => {
        const c = ch.codePointAt(0);
        if (c === 3) return '^C';
        if (c === 4) return '^D';
        if (c === 27) return 'Esc';
        if (c === 13 || c === 10) return '⏎';
        if (c < 32) return '^' + String.fromCharCode(c + 64);
        return ch;
      }).join('')
    : s;
  return shown.length > 200 ? shown.slice(0, 200) + '…' : shown;
}

// ---- reading -----------------------------------------------------------------

function outputSince(session, since) {
  const buf = handlers().readCliBuffer(session, since);
  let text = '';
  let exited = null;
  for (const c of buf.chunks) {
    if (c.stream === 'stdout' || c.stream === 'stderr') text += c.data;
    else if (c.stream === 'exit') exited = c.data;
  }
  return { buf, text, exited };
}

function clip(text, max) {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(text.length - max), truncated: true };
}

function applyGrant(callOpts) {
  const chatId = callOpts && callOpts.chatId;
  const h = handlers();
  const session = h.getCliSessionForProject(callOpts && callOpts.projectDir);
  if (!session || !h.isCliRunning(session)) return { error: accessCheck(callOpts && callOpts.projectDir, chatId, 'cli_read').error || errResult('ENOSESSION', 'No terminal is open.') };
  // Just approved on the access card: record what the user chose.
  const picked = callOpts && callOpts.cliGrant;
  if (picked && typeof picked === 'object') {
    setGrant(session, chatId, picked.level, picked.history === true);
    // Reading is covered by the grant itself; the chat's permission for
    // cli_send still decides whether each command asks (Ask / Allow).
    try { require('./authorization.js').grantForSession(callOpts.projectDir, chatId, 'cli_read'); } catch { /* gate still asks */ }
  }
  const grant = grantFor(session, chatId);
  if (!grant) return { error: errResult('ENOT_GRANTED', 'The user has not given this chat access to their terminal, or revoked it.') };
  grant.lastUsedAt = Date.now();
  return { session, grant, h };
}

async function runCliRead(args, callOpts) {
  const a = args && typeof args === 'object' ? args : {};
  const { session, grant, h, error } = applyGrant(callOpts);
  if (error) return error;
  const asked = Number.isInteger(a.since) && a.since >= 0 ? a.since : 0;
  const since = Math.max(asked, grant.sinceSeq);
  const waitMs = Number.isFinite(a.waitMs) ? Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(a.waitMs))) : 0;
  const maxChars = Number.isFinite(a.maxChars) ? Math.max(256, Math.min(MAX_READ_CHARS, Math.floor(a.maxChars))) : MAX_READ_CHARS;
  const signal = callOpts && callOpts.signal;

  let out = outputSince(session, since);
  if (waitMs > 0 && !out.text && h.isCliRunning(session)) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && !(signal && signal.aborted)) {
      await sleep(Math.min(150, deadline - Date.now()), signal);
      out = outputSince(session, since);
      if (out.text || !h.isCliRunning(session)) break;
    }
  }
  const { text, truncated } = clip(toPlainText(out.text), maxChars);
  const result = {
    ok: true,
    running: h.isCliRunning(session),
    level: grant.level,
    seq: out.buf.seq,
    // The ring buffer evicted output this chat was allowed to see.
    dropped: !!out.buf.dropped && since > 0,
    truncated,
    exitCode: out.exited,
    output: text
  };
  return { ok: true, content: JSON.stringify(result), result };
}

// ---- sending -----------------------------------------------------------------

async function waitForUserQuiet(session, chatId, signal) {
  const started = Date.now();
  let announced = false;
  try {
    while (Date.now() - (session.lastUserInputAt || 0) < USER_QUIET_MS) {
      if (signal && signal.aborted) return false;
      if (Date.now() - started > USER_WAIT_LIMIT_MS) return false;
      if (!announced) { announced = true; emitMeta(session, { kind: 'waiting', chatId, waiting: true }); }
      await sleep(200, signal);
    }
    return true;
  } finally {
    if (announced) emitMeta(session, { kind: 'waiting', chatId, waiting: false });
  }
}

async function runCliSend(args, callOpts) {
  const a = args && typeof args === 'object' ? args : {};
  if (typeof a.input !== 'string') return errResult('EINVAL', 'input must be a string');
  if (a.input.length > MAX_SEND_CHARS) return errResult('EINVAL', 'input is longer than ' + MAX_SEND_CHARS + ' characters');
  const { session, grant, h, error } = applyGrant(callOpts);
  if (error) return error;
  if (grant.level !== 'write') return errResult('ENOT_GRANTED', 'The user gave this chat read-only access to their terminal. Ask them in the chat to type it, or to allow typing.');
  const chatId = callOpts && callOpts.chatId;
  const signal = callOpts && callOpts.signal;
  const raw = a.raw === true;
  const wait = a.wait === 'prompt' || a.wait === 'none' ? a.wait : (raw ? 'none' : 'prompt');
  const timeoutMs = Number.isFinite(a.timeoutMs) ? Math.max(1000, Math.min(MAX_SEND_TIMEOUT_MS, Math.floor(a.timeoutMs))) : DEFAULT_SEND_TIMEOUT_MS;

  if (!(await waitForUserQuiet(session, chatId, signal))) {
    if (signal && signal.aborted) return errResult('EABORTED', 'cancelled');
    return errResult('EBUSY', 'The user kept typing in the terminal for ' + (USER_WAIT_LIMIT_MS / 1000) + 's. Nothing was sent; try again shortly.');
  }
  if (!h.isCliRunning(session)) return errResult('ENOSESSION', 'The terminal closed.');

  // The marker goes into the output stream before the keys, so the sheet
  // marks the row the shell echoes them on (src/server-handlers-tools.js).
  const marker = h.bufferAgentInput(session, { chatId, chatTitle: grant.chatTitle, input: previewInput(a.input, raw), raw });
  if (!h.writeCliCommand(session, a.input, raw)) return errResult('ENOWRITE', 'The terminal is not accepting input.');
  grant.lastUsedAt = Date.now();
  const startSeq = marker ? marker.seq : h.readCliBuffer(session, Number.MAX_SAFE_INTEGER).seq;

  let state = 'sent';
  if (wait === 'prompt') {
    const started = Date.now();
    let lastSeq = startSeq;
    let lastChangeAt = started;
    const markerShell = !!session.promptMarker;
    for (;;) {
      if (signal && signal.aborted) { state = 'cancelled'; break; }
      await sleep(100, signal);
      const now = Date.now();
      const out = outputSince(session, startSeq);
      if (out.exited != null || !h.isCliRunning(session)) { state = 'exited'; break; }
      if (out.text.includes(PASTE_ON)) { state = 'prompt'; break; }
      if (out.buf.seq !== lastSeq) { lastSeq = out.buf.seq; lastChangeAt = now; }
      const quietFor = now - lastChangeAt;
      // Without a prompt marker, quiet output is how a command is seen to end.
      if (quietFor >= (markerShell ? QUIET_WITH_MARKER_MS : QUIET_NO_MARKER_MS) && now - started >= 300) { state = markerShell ? 'quiet' : 'settled'; break; }
      if (now - started >= timeoutMs) { state = 'timeout'; break; }
    }
  }
  const out = outputSince(session, startSeq);
  const { text, truncated } = clip(toPlainText(out.text), MAX_READ_CHARS);
  const result = {
    ok: true,
    input: previewInput(a.input, raw),
    raw,
    // prompt: the shell is back at its prompt. settled: a shell that does not
    // mark its prompt went quiet (taken as done). quiet: output stopped
    // without the prompt — a program may be waiting for input, or it is slow.
    // timeout: still printing. exited: the shell ended. sent: did not wait.
    state,
    seq: out.buf.seq,
    truncated,
    exitCode: out.exited,
    output: text
  };
  return { ok: true, content: JSON.stringify(result), result };
}

// ---- @terminal ---------------------------------------------------------------

// The composer's @ list offers "Terminal": picking it puts `@terminal` in the
// message (a chip in the composer), so the user points the agent at their open
// terminal without naming a tool. Like an @-mentioned file, it adds a context
// message for that turn; the access card still comes from the agent's cli_read.
const TERMINAL_MENTION_RE = /(^|\s)@terminal(?=$|[\s.,;:!?)])/i;

function mentionsTerminal(text) {
  return typeof text === 'string' && TERMINAL_MENTION_RE.test(text);
}

function toolIsOff(projectDir, chatId, tool) {
  try {
    const cfg = require('./authorization.js').effectiveConfig(projectDir, tool, chatId);
    return !!cfg && (cfg.enabled === false || cfg.mode === 'off');
  } catch { return false; }
}

// mentionMessage(projectDir, chatId, text) -> { role, content } | null
function mentionMessage(projectDir, chatId, text) {
  if (!mentionsTerminal(text)) return null;
  const head = '# Terminal (@terminal)\nThe user pointed you at their own terminal, the Cli sheet in mouaif.';
  if (toolIsOff(projectDir, chatId, 'cli_read')) {
    return { role: 'user', content: head + '\nThe cli_read tool is turned off for this chat, so you cannot see it. Tell the user to turn cli_read on in the chat\'s Tools, or to paste the output.' };
  }
  const h = handlers();
  const session = h.getCliSessionForProject(projectDir);
  if (!session || !h.isCliRunning(session)) {
    return { role: 'user', content: head + '\nNo terminal is open in this project. Ask the user to open File \u2192 Cli, then call cli_read.' };
  }
  const grant = grantFor(session, chatId);
  const where = h.cliShellMeta().label + ' in ' + session.projectDir;
  const access = grant
    ? 'This chat can already ' + (grant.level === 'write' ? 'read and type in' : 'read') + ' it.'
    : 'This chat has no access yet: your first cli_read (or cli_send) shows the user a card asking for it, with your `reason`.';
  return {
    role: 'user',
    content: head + ' It is open: ' + where + '.\n' + access
      + '\nCall cli_read to see what it shows before you answer. Use cli_send only when the user wants you to type there.'
  };
}

async function runCliTool(name, args, callOpts) {
  if (name === 'cli_read') return runCliRead(args, callOpts);
  if (name === 'cli_send') return runCliSend(args, callOpts);
  return errResult('EUNKNOWN_TOOL', 'Unknown CLI tool: ' + name);
}

module.exports = {
  NAMES, SPECS, runCliTool,
  accessCheck, describeRequest, previewInput, toPlainText,
  setGrant, revoke, grantFor, publicGrants, notifyGrants,
  mentionsTerminal, mentionMessage,
  GRANT_IDLE_MS, USER_QUIET_MS
};
