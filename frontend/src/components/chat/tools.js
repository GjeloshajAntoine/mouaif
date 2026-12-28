// mouaif web — Chat tool name + result coercion helpers
//
// Pure functions that don't touch the DOM or any state. They decide
// what "shell" means as a string, what `read_file` should look like
// when summarised, and how a stringy tool result should be turned
// into a structured object for the preview renderers.

// TOOL_ARGS_PREVIEW_CHARS
//
// Budget for the collapsed card head's one-line argument text, shared by
// the main card head and the nested subagent rows so the same call is not
// truncated at two different lengths. It bounds the TEXT only — CSS also
// clips the head to the row width — so the expanded card shows the full
// arguments regardless (see formatToolArgsFull below).
export const TOOL_ARGS_PREVIEW_CHARS = 220;

// normalizeToolName(name) -> string
//
// Strip the optional `functions.` prefix that some providers
// (notably OpenAI) prepend to tool names. The chat UI stores the
// canonical name in `data-tool-name` on every tool card and uses it
// to pick the right preview renderer.
export function normalizeToolName(name) {
  return String(name || '').replace(/^functions\./, '');
}

// isExpectedToolFailure(name, r, ok) -> boolean
//
// True when a tool result that was NOT reported as ok is still not a failure,
// because the user chose it: the only such result today is `ask_user` answered
// with Dismiss. The runner builds that result with `ok: false` on purpose
// (src/tools/ask.js `buildResult`), and `formatResultSummary` already reports
// it as `dismissed` — but both call sites only ask for a summary when the frame
// says ok, so a dismissed question rendered as a red error card with no
// summary. The `dismissed` branch was unreachable and the collapsed card read
// as a failure for something the user deliberately did.
//
// This does not change the error dot: a dismissal is still not success. It
// decides whether the *summary* is reported for a non-ok result, so the card
// reads "dismissed" the way docs/features/ask-user-tool.md describes.
export function isExpectedToolFailure(name, r, ok) {
  if (ok) return false;
  if (normalizeToolName(name) !== 'ask_user') return false;
  return !!(r && typeof r === 'object' && r.cancelled === true);
}

// parseToolArgs(text) -> object | null
//
// Converts user-typed argument text into a JSON object. Tries two
// formats:
//   1. Raw JSON       `{ "path": "/etc", "recursive": true }`
//   2. Key=value      `path=/etc recursive=true key="quoted val"`
//
// Returns null when the input is empty or doesn't match either format.
// The caller (stream.js send()) decides how to handle null — for MCP
// tools it means "no structured args" and the tool is sent to the model;
// for shell it falls back to `{ cmd: text }`.
export function parseAtInvocation(text) {
const match = String(text || '').match(/^@([^\s:]+)(?::([^\s=]+)=)?\s*([\s\S]*)$/);
if (!match) return null;
return {
toolName: match[1],
rest: ((match[2] ? match[2] + '=' : '') + match[3]).trim()
};
}
export function findCustomActionInvocation(text, actions) {
const invocation = parseAtInvocation(String(text || '').trim());
if (!invocation || invocation.rest || !Array.isArray(actions)) return null;
return actions.find((action) => action && action.id &&
action.id.toLowerCase() === invocation.toolName.toLowerCase()) || null;
}
// sameCustomActions(a, b) -> bool
//
// True when two custom-action lists describe the same actions, so a refetch
// can skip a re-render. The server normalizes each action (custom-actions.js)
// and returns a fresh object per request, so reference equality alone never
// matches; comparing the fields callers read (id, label, description, kind
// and the kind's target) is enough, and stops at the first difference instead
// of serializing both lists. `args` (mcp) is compared by its JSON form, since
// it is an arbitrary object.
const ACTION_FIELDS = ['id', 'label', 'description', 'kind', 'command', 'timeoutMs', 'serverId', 'toolName'];
export function sameCustomActions(a, b) {
if (a === b) return true;
if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
for (let i = 0; i < a.length; i++) {
const x = a[i], y = b[i];
if (x === y) continue;
if (!x || !y) return false;
for (const key of ACTION_FIELDS) if (x[key] !== y[key]) return false;
if ((x.args || y.args) && JSON.stringify(x.args || {}) !== JSON.stringify(y.args || {})) return false;
}
return true;
}
export function buildDirectMcpCall({ projectDir, chatId, callId, serverId, toolName, args }) {
return { projectDir, chatId, callId, serverId, toolName, args: args || {} };
}
// The direct restart command takes no arguments: `@restart_app` on its own,
// nothing after it. It used to accept free text (`@restart_app apply the fix`)
// and the `@restart_app:reason=`…`` form the @-picker inserted; both leaked
// arbitrary prose (and the schema's own description) into the restart log, so
// the reason is dropped here. Anything typed after the command is extra text,
// so the turn goes to the model instead of restarting the app.
//
// Autonomous `restart_app` tool calls still pass a reason (see src/tools/restart.js).
export function parseDirectRestartInvocation(text) {
const s = String(text || '').trim();
if (!/^@restart_app$/i.test(s)) return null;
return {};
}
export function parseToolArgs(text) {
const s = (text || '').trim();
  if (!s) return null;

  // 1. Raw JSON. Tool arguments are an object: `42`, `"text"` or `[1]`
  // parse as JSON but are no argument set, so they go to the model.
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { /* not JSON */ }

// 2. key=value pairs (no regex – O(n) char walker, no backtracking).
//
// Accepts: key=val key="quoted val" key='quoted val' key=`quoted val`
// (escape: \"), including the backticks inserted by the @-mention picker.
// Rejects input with any non-kv=value token (e.g. plain words).
// Input longer than 2048 chars is not parsed (it goes to the model): reading
// only the first 2048 chars cut the last value short without a word.
  if (s.length > 2048) return null;
  const len = s.length;
  const isNameChar = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
    || (ch >= '0' && ch <= '9') || ch === '_' || ch === '.' || ch === '-';

  // Phase 1+2: single pass O(n) walker — respects quotes, no regex.
  // Rejects any token that isn't a valid key=value pair.
  const pairs = {};
  let i = 0;
  while (i < len) {
    // skip whitespace
    while (i < len && s[i] === ' ') i++;
    if (i >= len) break;

    // read name
    const nameStart = i;
    while (i < len && isNameChar(s[i])) i++;
    if (i === nameStart) return null; // non-name char where name expected
    const name = s.slice(nameStart, i);

    // expect =
    if (i >= len || s[i] !== '=') return null;
    i++; // skip =

    // read value
    if (i >= len) return null; // key without value

    let value;
if (s[i] === '"' || s[i] === "'" || s[i] === '`') {
const quote = s[i];
      i++; // skip opening quote
      const valStart = i;
      while (i < len && s[i] !== quote) {
        if (s[i] === '\\' && i + 1 < len) i += 2;
        else i++;
      }
      if (i >= len) return null; // unclosed quote
      value = s.slice(valStart, i).replace(/\\(.)/g, '$1');
      i++; // skip closing quote
    } else {
      // unquoted — read until space or end
      const valStart = i;
      while (i < len && s[i] !== ' ') i++;
      value = s.slice(valStart, i);
      if (!value) return null;
    }

    pairs[name] = value;
  }

  return Object.keys(pairs).length > 0 ? pairs : null;
}

// isSubagentTool(name) -> bool
export function isSubagentTool(name) {
  return name === 'subagent' || name === 'functions.subagent';
}

// formatToolArgs(args, toolName) -> string
//
// One-line human summary of the args, shown in the tool card header.
// Strings pass through. Objects go through per-tool formatters and
// fall back to JSON.stringify for unknown shapes.
// mouaifArgSummary(args) -> string
//
// One-line summary for a `mouaif` tool call. The action is always the
// interesting part; the chat id (a bare hex id) is noise on the collapsed
// row, so only the action plus the human-meaningful target is shown.
export function mouaifArgSummary(args) {
  const a = args || {};
  const action = String(a.action || '');
  if (!action) return '';
  if (action === 'search') return action + ': ' + String(a.query || '');
  if (action === 'create') return action + (a.title ? ': ' + a.title : '');
  if (action === 'update') return action + (a.chatId ? ': ' + a.chatId : '');
  if (action === 'attach') return action + ': ' + String(a.path || '') + (a.target === 'message' ? ' (message)' : ' (draft)');
  if (action === 'settings_get' || action === 'settings_update') {
    return action + ': ' + String(a.scope || (action === 'settings_get' ? 'app' : 'project'));
  }
  return action + (a.chatId ? ': ' + a.chatId : '');
}

export function formatToolArgs(args, toolName) {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  const name = normalizeToolName(toolName);
  if (name === 'shell') return args.cmd || '';
  if (name === 'group_cli') {
    const commands = Array.isArray(args.commands) ? args.commands : [];
    return commands.map((entry) => entry && (entry.label || entry.cmd || entry.command) || '?').join(' › ');
  }
  if (name === 'group_read' || name === 'group_edit') {
    const items = args[name === 'group_read' ? 'files' : 'edits'];
    return Array.isArray(items) ? items.map((item) => item && (item.path || item.file) || '?').join(', ') : '';
  }
  if (name === 'read_file') {
    const range = args.startLine != null || args.endLine != null
      ? (' lines ' + (args.startLine || 1) + '-' + (args.endLine || 'end'))
      : '';
    return (args.path || args.file || '') + range;
  }
  if (name === 'list_files') return args.pattern || 'all text and image files';
  if (name === 'search_files') return [args.path, args.query].filter(Boolean).join(': ');
  if (name === 'write_file' || name === 'edit_file') return args.path || args.file || '';
  if (name === 'subagent') return (args.memberId ? '[' + args.memberId + '] ' : '') + (args.task || '');
  if (name === 'ask_user') return args.question || '';
  if (name === 'task') return (args.action || '') + (args.title ? ': ' + args.title : '');
  if (name === 'report_progress') return args.title || '';
  if (name === 'schedule_wake') return [args.in ? 'in ' + args.in : args.at ? 'at ' + args.at : '', args.every ? 'every ' + args.every : '', args.time ? (Array.isArray(args.days) ? args.days.join(', ') : 'daily') + ' at ' + args.time : '', args.message].filter(Boolean).join(' · ');
  if (name === 'schedule_cancel') return args.id || '';
  if (name === 'webhook_create') return [String(args.method || 'POST').toUpperCase(), args.prompt].filter(Boolean).join(' · ');
  if (name === 'hook_create') return [args.event, args.name, args.command || (args.script ? (args.shell || 'bash') + ' script' : ''), args.scope === 'app' ? 'every chat' : args.scope === 'project' ? 'this project' : ''].filter(Boolean).join(' · ');
  if (name === 'hook_delete') return args.hookId || '';
  if (name === 'hook_list') return args.scope && args.scope !== 'all' ? args.scope + ' hooks' : 'hooks';
  if (name === 'run_start') return [args.goal, args.maxTurns ? args.maxTurns + ' turns' : '', args.maxCostUsd ? '$' + args.maxCostUsd : '', args.maxHours ? args.maxHours + 'h' : ''].filter(Boolean).join(' · ');
  if (name === 'run_end') return [args.outcome, args.summary].filter(Boolean).join(': ') || 'end the run';
  if (name === 'run_status') return 'read the run';
  if (name === 'schedule_list') return 'pending wake-ups';
  if (name === 'webpreview') return args.url || '';
  if (name === 'cli_native_web_search') return args.query || '';
  if (name === 'restart_app') return args.reason || '';
  if (name === 'cli_send') return String(args.input || '') + (args.raw ? ' (keys)' : '');
  if (name === 'cli_read') return 'terminal output';
  if (name === 'mouaif') return mouaifArgSummary(args);
  if (name === 'get_settings') return (args.scope || 'app') + (Array.isArray(args.keys) && args.keys.length ? ': ' + args.keys.join(', ') : '');
  if (name === 'update_settings') {
    const keys = [...Object.keys(args.patch || {}), ...(args.unset || [])];
    return (args.scope || 'project') + (keys.length ? ': ' + keys.join(', ') : '');
  }
  if (name === 'list_chats') return args.limit ? 'limit ' + args.limit : '';
  if (name === 'get_chat' || name === 'delete_chat') return args.chatId || '';
  if (name === 'create_chat') return args.title || args.topic || '';
  if (name === 'update_chat') return [args.chatId, args.title || args.modelId].filter(Boolean).join(' · ');
  if (name === 'change_working_folder') return args.directory || '.';
  if (name === 'search_models' || name === 'search_chats') return args.query || '';
  if (name === 'start_chat') return [args.chatId, args.content].filter(Boolean).join(': ');
  if (name === 'attach_chat_image') return args.path || '';
  if (name === 'list_chat_attachments') return args.chatId || '';
  if (name === 'read_artifact' || name === 'save_artifact' || name === 'delete_artifact') return args.name || '';
  if (name === 'export_artifact') return [args.imageRef || args.name, args.path].filter(Boolean).join(' → ');
  if (name === 'show_chat_app' || name === 'create_mcp_app') return args.message ? [args.name, args.message].filter(Boolean).join(': ') : (args.name || args.filename || args.path || '');
  if (name === 'subagent_status') return args.callId || 'all workers';
  if (name === 'subagent_messages' || name === 'subagent_stop') return args.callId || '';
  if (name === 'subagent_send') return [args.callId, args.message].filter(Boolean).join(': ');
  if (name === 'subagent_group_create') {
    const members = Array.isArray(args.members) ? args.members.map((m) => m && m.memberId).filter(Boolean) : [];
    return [args.name, members.length ? members.join(', ') : args.objective].filter(Boolean).join(' · ');
  }
  if (name === 'subagent_group_update') return [args.action, args.name, args.contract].filter(Boolean).join(' · ');
  if (name === 'subagent_publish') return [args.name, args.summary].filter(Boolean).join(': ');
  if (name === 'subagent_read') return args.name || 'all shared notes';
  if (name === 'subagent_group_status') return /^group-[0-9a-f]{8}-/i.test(String(args.groupId || '')) ? String(args.groupId).slice(0, 14) + '…' : (args.groupId || 'current group');
  if (name === 'subagent_decision') return [args.name, args.proposal].filter(Boolean).join(': ');
  if (name === 'subagent_conflict') return [args.name, args.summary].filter(Boolean).join(': ');
  return genericArgsText(args);
}

// genericArgsText(args) -> string
//
// `key: value · key: value` for a tool without a formatter of its own (every
// MCP tool), in both the closed and the open head.
function genericArgsText(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return Object.entries(args).filter(([, v]) => v !== undefined)
      .map(([k, v]) => k + ': ' + (v && typeof v === 'object' ? JSON.stringify(v) : String(v))).join(' · ');
  }
  try { return JSON.stringify(args, null, 2); } catch { return String(args); }
}

// formatToolArgsFull(args, toolName) -> string
//
// The complete call arguments, as the expanded tool card renders them.
// The head shows one clipped line — bounded by TOOL_ARGS_PREVIEW_CHARS in
// text and by the row width in CSS — so a `shell` command (a commit-message
// heredoc, a compound `&&` chain) is unreadable until the card is opened. This
// restores the line breaks the head's one-line formatter collapses, and
// falls back to pretty JSON for unknown shapes — both render in a <pre>.
export function formatToolArgsFull(args, toolName) {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  const name = normalizeToolName(toolName);
  if (name === 'shell') return String(args.cmd || '');
  if (name === 'group_cli') {
    const commands = Array.isArray(args.commands) ? args.commands : [];
    return commands.map((entry, index) => {
      const cmd = entry && (entry.cmd != null ? entry.cmd : entry.command);
      const label = entry && entry.label ? entry.label + ': ' : '';
      return (index + 1) + '. ' + label + String(cmd || '(missing cmd)')
        + (args.async === true || entry && entry.async === true ? '  [background]' : '');
    }).join('\n');
  }
  if (name === 'read_file') {
    const range = args.startLine != null || args.endLine != null
      ? (' lines ' + (args.startLine || 1) + '-' + (args.endLine || 'end'))
      : '';
    return String(args.path || args.file || '') + range;
  }
  if (name === 'list_files') return String(args.pattern || 'all text and image files');
  if (name === 'search_files') return [args.path, args.query].filter(Boolean).join(': ');
  if (name === 'write_file' || name === 'edit_file') return String(args.path || args.file || '');
  if (name === 'subagent') return String(args.task || '');
  if (name === 'ask_user') return String(args.question || '');
  if (name === 'task') return String(args.action || '') + (args.title ? ': ' + args.title : '');
  if (name === 'schedule_wake') return [args.in ? 'In ' + args.in : args.at ? 'At ' + args.at : '', args.every ? 'Every ' + args.every : '', args.time ? 'At ' + args.time + (Array.isArray(args.days) ? ' on ' + args.days.join(', ') : ' every day') + (args.timezone ? ' (' + args.timezone + ')' : '') : '', args.until ? 'Until ' + args.until : '', args.maxRuns ? 'Up to ' + args.maxRuns + ' runs' : '', args.jobId ? 'Or when ' + args.jobId + ' finishes' : ''].filter(Boolean).concat(String(args.message || '')).join('\n').trim();
  if (name === 'schedule_cancel') return String(args.id || '');
  if (name === 'webhook_create') return ['Accepts ' + String(args.method || 'POST').toUpperCase(), '', String(args.prompt || '')].join('\n').trim();
  if (name === 'hook_create') return [String(args.event || '') + (args.name ? ' · ' + args.name : ''), args.command ? String(args.command) : String(args.script || '')].join('\n').trim();
  if (name === 'run_start') return [String(args.goal || ''), '', args.maxTurns ? 'Up to ' + args.maxTurns + ' turns' : '', args.maxCostUsd ? 'Up to $' + args.maxCostUsd : '', args.maxHours ? 'Up to ' + args.maxHours + ' hours' : ''].join('\n').trim();
  if (name === 'run_end') return [args.outcome ? 'Outcome: ' + args.outcome : '', String(args.summary || '')].filter(Boolean).join('\n') || 'End the run';
  if (name === 'run_status') return 'Read the run';
  if (name === 'schedule_list') return 'pending wake-ups';
  if (name === 'webpreview') return String(args.url || '');
  if (name === 'cli_native_web_search') return String(args.query || '');
  if (name === 'restart_app') return String(args.reason || '');
  if (name === 'cli_send') return '$ ' + String(args.input || '') + (args.raw ? '   [keys, no Enter]' : '');
  if (name === 'cli_read') return 'Read terminal output' + (args.since ? ' after #' + args.since : '');
  if (name === 'mouaif') return mouaifArgSummary(args);
  return genericArgsText(args);
}

// isLongToolRequest(full) -> bool
//
// A request too long to print in the card head without burying the output.
export function isLongToolRequest(full) {
  return full.length > 1000 || full.split('\n').length > 12;
}

// expandedHeadArgs(args, toolName) -> string
//
// The complete call, for the head of an OPEN card. The head is the only place
// a request is shown, so opening the card unclips it there instead of printing
// it a second time in the body. Empty when the one-line head must stay as it
// is: no arguments, a delegated run (its conversation holds the task), or a
// long request, which the body folds behind "show full request".
export function expandedHeadArgs(args, toolName) {
  const name = normalizeToolName(toolName);
  if (args == null || isSubagentTool(name)) return '';
  // A batch's full form is raw JSON; its paths are the readable request, and
  // the per-file sections below carry the ranges and diffs.
  const batch = name === 'group_read' || name === 'group_edit';
  const full = (batch ? formatToolArgs(args, name) : formatToolArgsFull(args, name)).trim();
  return !full || full === '{}' || full === '[]' || isLongToolRequest(full) ? '' : full;
}

// coerceToolResult(r, name) -> object | string
//
// Stringify-shaped results come back from the server as text (the
// server wraps them in MCP envelopes). Try to parse, recurse on a
// double-encoded string, and fall back to a plain-text parser for
// the file tools (which emit "# File: …" headers).
export function coerceToolResult(r, name) {
  if (typeof r !== 'string') return r;
  const s = r.trim();
  if (!s) return r;
  try {
    const parsed = JSON.parse(s);
    if (typeof parsed === 'string') return coerceToolResult(parsed, name);
    return parsed;
  } catch { /* plain text */ }
  if (['read_file', 'list_files', 'search_files', 'write_file', 'edit_file'].includes(name)) {
    return parsePlainFileToolResult(r);
  }
  return r;
}

// formatBytes(n) -> "70 B" / "12 KB" / "1.4 MB"
//
// Shared by the collapsed card summary and the read_file image preview so a
// size never reads differently in the two places.
export function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return String(n);
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return Math.round(v / 1024) + ' KB';
  return (Math.round((v / (1024 * 1024)) * 10) / 10) + ' MB';
}

// '14:30' today, 'Tue 14:30' within a week, 'Tue 4 Mar 14:30' further away.
export function formatClock(iso, nowMs = Date.now(), locale) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const time = { hour: '2-digit', minute: '2-digit' };
  if (date.toDateString() === new Date(nowMs).toDateString()) return date.toLocaleTimeString(locale, time);
  const near = Math.abs(date.getTime() - nowMs) < 6 * 24 * 60 * 60 * 1000;
  return date.toLocaleString(locale, near ? { weekday: 'short', ...time } : { weekday: 'short', day: 'numeric', month: 'short', ...time });
}

// formatResultSummary(name, r) -> string | null
//
// Ultra-compact one-line summary shown in the collapsed card head
// (next to the status dot) so the user sees key info without tapping.
// Returns null when there's nothing worth adding.
export function formatResultSummary(name, r) {
  if (!r || r.error) return null;
  const n = normalizeToolName(name);
  if (n === 'shell') {
    if (r.async) return 'started · PID ' + (r.pid ?? '?') + (r.logPath ? ' · ' + r.logPath : '');
    if (r.exitCode == null) return null;
    const parts = ['exit ' + r.exitCode];
    if (r.durationMs != null) parts.push(r.durationMs + 'ms');
    return parts.join(' ');
  }
  if (n === 'group_read' || n === 'group_edit') {
    return (r.succeededCount || 0) + ' succeeded' + (r.failedCount ? ' · ' + r.failedCount + ' failed' : '');
  }
  if (n === 'group_cli') {
    const parts = [(r.succeededCount || 0) + ' ok'];
    if (r.failedCount) parts.push(r.failedCount + ' failed');
    if (r.runningCount) parts.push(r.runningCount + ' running');
    if (r.durationMs != null) parts.push(r.durationMs + 'ms');
    return parts.join(' · ');
  }
  if (n === 'read_file') {
    if (r.kind === 'image') {
      const kind = String(r.mimeType || 'image').replace(/^image\//, '').toUpperCase();
      return r.bytes != null ? kind + ' · ' + formatBytes(r.bytes) : kind;
    }
    if (r.lines != null) return r.lines + ' line' + (r.lines === 1 ? '' : 's');
    if (r.startLine != null && r.endLine != null) {
      const count = Math.max(0, Number(r.endLine) - Number(r.startLine) + 1);
      return count + ' line' + (count === 1 ? '' : 's');
    }
    if (r.chars != null) return r.chars + ' chars';
    if (r.size != null && r.size < 1024) return r.size + 'B';
    if (r.size != null) return Math.round(r.size / 1024) + 'KB';
    return null;
  }
  if (n === 'list_files') {
    const count = r.entryCount != null ? r.entryCount : (Array.isArray(r.entries) ? r.entries.length : 0);
    const suffix = r.truncated ? ' (capped at ' + (r.cap != null ? r.cap : count) + ')' : '';
    return count + ' file' + (count === 1 ? '' : 's') + suffix;
  }
  if (n === 'search_files') {
    const count = r.matchCount != null ? r.matchCount : (Array.isArray(r.matches) ? r.matches.length : 0);
    const suffix = r.truncated ? ' (capped at ' + (r.capMatches != null ? r.capMatches : count) + ')' : '';
    return count + ' match' + (count === 1 ? '' : 'es') + suffix;
  }
  if (n === 'edit_file') {
    if (r.addedChars != null) return '+' + r.addedChars + ' chars';
    if (r.bytesWritten != null) return '+' + r.bytesWritten + 'B';
    return null;
  }
  if (n === 'write_file') {
    if (r.chars != null) return r.chars + ' chars';
    if (r.bytesWritten != null) return r.bytesWritten + 'B';
    if (r.size != null) return r.size + 'B';
    return null;
  }
  if (n === 'ask_user') {
    // The question is already the card's head line; what the user needs on
    // the collapsed card is the answer that was recorded for it.
    if (r.cancelled) return 'dismissed';
    const choice = Array.isArray(r.choice) ? r.choice.filter(Boolean) : (r.choice ? [r.choice] : []);
    if (!choice.length) return null;
    return choice.length > 1 ? choice.length + ' choices' : String(choice[0]);
  }
  if (n === 'report_progress') {
    const p = progressLevelOf(n, r);
    if (!p) return null;
    if (p.status === 'completed') return 'completed';
    if (p.status === 'failed') return 'failed · ' + p.percent + '%';
    return p.percent + '%';
  }
  if (n === 'task') {
    if (r.action === 'completed' && r.task) return r.task.title + ' ✓';
    if (r.task && r.task.status) return r.task.status;
    if (Array.isArray(r.tasks)) return r.tasks.length + ' task' + (r.tasks.length === 1 ? '' : 's');
    return null;
  }
  if (n === 'list_chats' || n === 'search_chats') {
    const count = r.returned != null ? r.returned : (Array.isArray(r.chats) ? r.chats.length : null);
    return count != null ? count + ' chat' + (count === 1 ? '' : 's') : null;
  }
  if (n === 'get_chat' || n === 'create_chat' || n === 'update_chat') {
    return (r.chat && (r.chat.title || r.chat.id)) || r.chatId || null;
  }
  if (n === 'delete_chat') return r.deleted ? 'deleted' : null;
  if (n === 'change_working_folder') return r.workingDirectory || null;
  if (n === 'search_models') {
    const count = r.returned != null ? r.returned : (Array.isArray(r.models) ? r.models.length : null);
    return count != null ? count + ' model' + (count === 1 ? '' : 's') : null;
  }
  if (n === 'start_chat') return r.started ? 'started' : null;
  if (n === 'attach_chat_image') return (r.attached && r.attached.name) || (r.attachment && r.attachment.name) || r.target || null;
  if (n === 'list_chat_attachments') {
    if (Array.isArray(r.drafts) || Array.isArray(r.messages) || Array.isArray(r.generated)) {
      const count = (Array.isArray(r.drafts) ? r.drafts.length : 0)
        + (Array.isArray(r.messages) ? r.messages.length : 0)
        + (Array.isArray(r.generated) ? r.generated.length : 0);
      return count + ' image' + (count === 1 ? '' : 's');
    }
    if (Array.isArray(r.attachments)) {
      return r.attachments.length + ' image' + (r.attachments.length === 1 ? '' : 's');
    }
    return null;
  }
  if (n === 'list_artifacts') return Array.isArray(r.artifacts) ? r.artifacts.length + ' artifact' + (r.artifacts.length === 1 ? '' : 's') : null;
  if (n === 'save_artifact') return r.created === true ? 'created' : r.created === false ? 'replaced' : null;
  if (n === 'delete_artifact') return r.removedArtifact ? 'deleted' : null;
  if (n === 'export_artifact') return r.path || null;
  if (n === 'get_settings' || n === 'update_settings') return r.scope || null;
  if (n === 'list_projects') {
    return Array.isArray(r.projects) ? r.projects.length + ' project' + (r.projects.length === 1 ? '' : 's') : null;
  }
  if (n === 'get_app_info') return r.version ? 'v' + r.version : null;
  if (n === 'list_features') {
    const keys = Object.keys(r).filter(k => k !== 'ok');
    return keys.length ? keys.length + ' features' : null;
  }
  if (n === 'show_chat_app' || n === 'create_mcp_app') return (r.mode === 'request' || r.chatId) ? 'draft' : r.mode === 'message' ? 'sent' : r.relinked ? 'data link updated' : r.updated ? 'updated' : (r.path ? 'ready' : null);
  if (n === 'webpreview') return r.mode || null;
  if (n === 'cli_send') return ({ prompt: 'done', settled: 'done', quiet: 'output stopped', timeout: 'still running', exited: 'shell exited', sent: 'sent', cancelled: 'cancelled' })[r.state] || null;
  if (n === 'cli_read') return typeof r.output === 'string' ? (r.output ? r.output.split('\n').length + ' lines' : 'no new output') : null;
  // A clock time stays true after the wake has run; "due in 20m" does not.
  if (n === 'schedule_wake' && r.recurring) return ['first run ' + formatClock(r.dueAt), r.replacedPrevious ? 'replaced the previous' : ''].filter(Boolean).join(' · ');
  if (n === 'schedule_wake') return r.dueAt ? 'for ' + formatClock(r.dueAt) : null;
  if (n === 'schedule_list') return Array.isArray(r.schedules) ? r.schedules.length + ' pending' : null;
  if (n === 'schedule_cancel') return r.cancelled ? 'cancelled' : r.status || null;
  if (n === 'webhook_create') return r.method ? r.method + (r.created ? ' · link ready' : ' · updated') : null;
  if (n === 'webhook_status') return r.webhook ? r.webhook.status + ' · ' + r.webhook.callCount + ' calls' : 'none';
  if (n === 'webhook_delete') return r.deleted ? 'deleted' : null;
  if (n === 'hook_create') return r.hookId ? r.hookId + ' · ' + (r.scope === 'app' ? 'every chat' : r.scope === 'project' ? 'this project' + (r.status === 'needs review' ? ' · needs review' : '') : 'this chat') : null;
  if (n === 'hook_list') return (Array.isArray(r.chat) ? r.chat.length + ' in this chat' : '') + (Array.isArray(r.app) ? (Array.isArray(r.chat) ? ' · ' : '') + r.app.length + ' app-wide' : '') || null;
  if (n === 'hook_delete') return r.deleted ? 'deleted' : null;
  if (n === 'run_start' || n === 'run_status' || n === 'run_end') {
    const run = r.run;
    if (!run) return 'no run';
    return run.status + (run.maxTurns ? ' · ' + run.turnsUsed + '/' + run.maxTurns + ' turns' : '');
  }
  if (n === 'subagent_status') {
    if (Array.isArray(r.runs)) {
      const active = r.runs.filter((x) => x && (x.state === 'running' || x.state === 'waiting' || x.state === 'ready')).length;
      return r.runs.length + ' worker' + (r.runs.length === 1 ? '' : 's') + (active ? ' · ' + active + ' active' : '');
    }
    return [r.memberId, r.state].filter(Boolean).join(' · ') || null;
  }
  if (n === 'subagent_stop' || n === 'subagent_send' || n === 'subagent_decision') {
    return r.state || null;
  }
  if (n === 'subagent_messages') {
    return Array.isArray(r.lines) ? r.lines.length + ' line' + (r.lines.length === 1 ? '' : 's') : (r.state || null);
  }
  if (n === 'subagent_group_create' || n === 'subagent_group_status' || n === 'subagent_group_update') {
    if (Array.isArray(r.groups)) return r.groups.length + ' group' + (r.groups.length === 1 ? '' : 's');
    if (Array.isArray(r.members)) {
      const done = r.members.filter((m) => m && m.state === 'completed').length;
      const count = r.members.length;
      return (r.state ? r.state + ' · ' : '') + done + '/' + count + ' done';
    }
    return r.conflict?.state || r.state || null;
  }
  if (n === 'subagent_publish') return r.name || null;
  if (n === 'subagent_read') {
    if (Array.isArray(r.artifacts)) return r.artifacts.length + ' shared note' + (r.artifacts.length === 1 ? '' : 's');
    return r.name || null;
  }
  if (n === 'subagent_conflict') return r.state || (r.conflict && r.conflict.state) || null;
  // Any other result that reports a state shows it: `{ state }`, or the one
  // object it wraps (`{ job: { state } }`).
  if (typeof r !== 'object' || Array.isArray(r)) return null;
  const inner = Object.values(r).filter((v) => v && typeof v === 'object' && !Array.isArray(v));
  const state = r.state || r.status || (inner.length === 1 && (inner[0].state || inner[0].status));
  return typeof state === 'string' && state.length <= 24 ? state.replace(/_/g, ' ') : null;
}

// progressLevelOf(name, r) -> { current, total, percent, status, message } | null
//
// The progress level a tool result carries, when it carries one:
// `report_progress` echoes its validated args ({ title, current, total,
// status, message }) and a single-task `task` result carries `task.current`
// / `task.total`. Also accepts a raw `progress_update` frame (name null).
// Used by the nested subagent rows so a delegated run's progress is visible
// inside its card, live and after the run settles.
export function progressLevelOf(name, r) {
  if (!r || typeof r !== 'object' || r.error) return null;
  const n = normalizeToolName(name);
  let src = r;
  if (n === 'task') {
    if (!r.task || typeof r.task !== 'object') return null;
    src = r.task;
  } else if (n && n !== 'report_progress') {
    return null;
  }
  const total = Number(src.total);
  if (!isFinite(total) || total <= 0) return null;
  const current = Math.max(0, Math.min(Number(src.current) || 0, total));
  const status = src.status === 'completed' || src.status === 'failed' ? src.status : 'running';
  const percent = status === 'completed' ? 100 : Math.round((current / total) * 100);
  const message = typeof src.message === 'string' ? src.message : '';
  return { current, total, percent, status, message };
}

// boundToolResult(r) -> value
//
// A copy safe to paint: cycles, depth, item counts and total text are capped,
// and secret-shaped fields are redacted. Shared by the structured view
// (toolData.js) and the raw text below.
export function boundToolResult(r) {
  const seen = new WeakSet();
  let nodes = 0;
  let remaining = 60000;
  const bound = (value, depth = 0) => {
    if (++nodes > 2000 || remaining <= 0) return '[preview limit reached]';
    if (typeof value === 'string') {
      const cap = Math.min(12000, remaining);
      remaining -= Math.min(value.length, cap);
      return value.length > cap ? value.slice(0, cap) + '… [capped]' : value;
    }
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return '[circular]';
    if (depth > 8) return '[nested detail capped]';
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 100).map(item => bound(item, depth + 1))
      .concat(value.length > 100 ? ['[additional items capped]'] : []);
    const entries = Object.entries(value);
    return Object.fromEntries(entries.slice(0, 100).map(([key, item]) =>
    [key, /api.?key|password|secret|authorization|cookie|credential|(?:access|refresh|auth)[_-]?token/i.test(key) ? '[redacted]' : bound(item, depth + 1)])
    .concat(entries.length > 100 ? [['[preview]', 'additional fields capped']] : []));
  };
  return bound(r);
}

// formatReadableToolResult(r) -> string
//
// Best-effort string view of a structured result. Used when the
// per-tool renderer doesn't have a richer preview.
export function formatReadableToolResult(r, structured = false) {
  if (r == null) return '';
  if (typeof r === 'string') {
    const s = r.trim();
    try { return formatReadableToolResult(JSON.parse(s), structured); } catch { return r; }
  }
  if (!structured) {
    if (r.error) return typeof r.error === 'string' ? r.error : (r.error.message || 'error');
    if (typeof r.output === 'string') return r.output;
    if (typeof r.text === 'string') return r.text;
    if (typeof r.stdout === 'string' || typeof r.stderr === 'string') {
      return [r.stdout, r.stderr].filter(Boolean).join('\n');
    }
  }
  if (typeof r !== 'object') return String(r);
  const safe = boundToolResult(r);
  if (!structured && safe && typeof safe === 'object' && !Array.isArray(safe)) {
    const lines = [];
    for (const [k, v] of Object.entries(safe)) {
      if (v == null || v === '') continue;
      lines.push(k + ': ' + (typeof v === 'object' ? JSON.stringify(v) : String(v)));
    }
    if (lines.length) return lines.join('\n');
  }
  try { return JSON.stringify(safe, null, 2); } catch { return '[result could not be displayed]'; }
}

// parsePlainFileToolResult(text) -> object
//
// Splits the "# File: …\n# Lines: …\n\nbody" envelope that the
// native file tools (read_file, list_files, search_files,
// write_file, edit_file) emit into a structured object the
// per-tool preview renderers can read.
export function parsePlainFileToolResult(text) {
  const s = typeof text === 'string' ? text : '';
  const parts = s.split(/\n\n/);
  const header = parts.shift() || '';
  const body = parts.join('\n\n');
  const out = { body };
  for (const line of header.split('\n')) {
    let m;
    if ((m = line.match(/^# File: (.*)$/))) out.relPath = m[1];
    else if ((m = line.match(/^# Lines: (\d+)-(\d+)(?: \/ (\d+))?/))) {
      out.startLine = Number(m[1]); out.endLine = Number(m[2]); if (m[3]) out.totalLines = Number(m[3]);
    } else if ((m = line.match(/^# Listing: (.*)$/))) out.pattern = /^<all text/.test(m[1]) ? '' : m[1];
    else if ((m = line.match(/^# Kind: image \((.*), (\d+) bytes\)$/))) {
      out.kind = 'image'; out.mimeType = m[1]; out.bytes = Number(m[2]);
    }
    else if ((m = line.match(/^# Search: (.*)$/))) out.query = m[1];
    else if ((m = line.match(/^# Wrote: (.*)$/))) out.relPath = m[1];
    else if ((m = line.match(/^# Count: (\d+)(?: \(capped at (\d+)\))?/))) {
      out.entryCount = Number(m[1]);
      if (m[2] != null) { out.truncated = true; out.cap = Number(m[2]); }
    } else if ((m = line.match(/^# Matches: (\d+)(?: \(capped at (\d+) matches \/ (\d+) chars\))?/))) {
      out.matchCount = Number(m[1]);
      if (m[2] != null) { out.truncated = true; out.capMatches = Number(m[2]); out.capBytes = Number(m[3]); }
    } else if ((m = line.match(/^# Skipped: (\d+)/))) out.skipped = Number(m[1]);
  }
  // Rebuild the structured arrays the per-tool renderers and the
  // collapsed summary rely on. The plain-text form prints each file as an
  // indented tree path (the model-facing layout), so parse the body back
  // into the same `entries` / `matches` objects the live SSE path emits.
  // Without this, a list_files / search_files result that reaches the UI as
  // text (subagent nested results, tool-feedback replay) would report an
  // empty count and the summary would say "0 files" / "0 matches".
  // Transcripts written before the tree layout — the old `# dir/` grouped
  // header form — still parse, because a `# ` header line is handled too.
  if (out.pattern != null) {
    out.entries = parseListEntriesBody(out.body);
    if (out.entryCount != null && out.entries.length > out.entryCount) out.entries = out.entries.slice(0, out.entryCount);
  } else if (out.query != null) {
    out.matches = parseSearchMatchesBody(out.body);
    if (out.matchCount != null && out.matches.length > out.matchCount) out.matches = out.matches.slice(0, out.matchCount);
  }
  return out;
}
// Rebuild `entries: [{ path }]` from the list_files body. Two text forms:
//
//   tree (current)    indentation encodes the path — every `name/` line
//                     pushes a directory level, every other line is a file
//                     under the directories currently on the stack;
//   `# dir/` (legacy) a `# dir/` header sets the current directory, and the
//                     bare names under it belong to that directory.
//
// Both are recognized so a card replayed from an old transcript renders the
// same rows the live result did.
function parseListEntriesBody(body) {
  const entries = [];
  const stack = [];       // tree: directory names at each depth
  let legacyDir = '';     // legacy: current `# dir/` header
  let legacy = false;
  for (const line of String(body || '').split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('# ')) {
      legacy = true;
      legacyDir = line.slice(2).replace(/\/+$/, '');
      continue;
    }
    if (legacy) {
      // Legacy: the whole (two-space indented) line is a bare basename.
      pushListEntry(entries, legacyDir ? legacyDir + '/' + line.trim() : line.trim());
      continue;
    }
    const indent = line.match(/^ */)[0].length;
    const depth = Math.floor(indent / 2);
    let name = line.trim();
    // A directory row ends with `/`; everything else is a file.
    if (name.endsWith('/')) {
      stack.length = depth;
      stack[depth] = name.slice(0, -1);
      continue;
    }
    stack.length = depth;
    pushListEntry(entries, stack.filter(Boolean).concat(name).join('/'));
  }
  return entries;
}
// One list_files row. An image row is flagged by the tool (`dot.png (image)`);
// keep the flag so the replayed card renders the same row the live result did.
function pushListEntry(entries, raw) {
  let path = raw;
  let image = false;
  if (path.endsWith(' (image)')) { image = true; path = path.slice(0, -8); }
  entries.push(image ? { path, image: true } : { path });
}
// Rebuild `matches: [{ path, line, text }]` from the search_files body. The
// tree layout prints each file's path segments once (`dir/` then a deeper
// `name`), then its `lineno: text` rows one level deeper; the legacy grouped
// layout used a `# path` header followed by the same rows.
function parseSearchMatchesBody(body) {
  const matches = [];
  const stack = [];
  let currentPath = '';
  let legacy = false;
  const rowRe = /^(\d+): ?(.*)$/;
  for (const line of String(body || '').split('\n')) {
    if (line.startsWith('# ')) {
      legacy = true;
      currentPath = line.slice(2);
      continue;
    }
    // Tree rows are indented one level under their file, so match on the
    // trimmed line; the legacy grouped rows are already flush left.
    const row = line.trim().match(rowRe);
    if (row) {
      matches.push({ path: currentPath, line: Number(row[1]), text: row[2] });
      continue;
    }
    if (legacy || !line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    const depth = Math.floor(indent / 2);
    const name = line.trim();
    if (name.endsWith('/')) {
      stack.length = depth;
      stack[depth] = name.slice(0, -1);
      continue;
    }
    stack.length = depth;
    currentPath = stack.filter(Boolean).concat(name).join('/');
  }
  return matches;
}

// scheduleView(name, r) -> object | null
//
// What an opened scheduling card says: when it runs, how it repeats and when it
// stops, in the reader's own time zone. The request (with the prompt) is in the
// card head, and ids, run limits and UTC times stay in the raw result. The keys
// are the labels; toolRender.js paints them with the shared data view.
export function scheduleView(name, r) {
  if (!r || r.error || typeof r !== 'object') return null;
  const n = normalizeToolName(name);
  const runs = (count) => count + (count === 1 ? ' run' : ' runs');
  const ends = (x) => [x.runsLeft != null ? 'after ' + runs(x.runsLeft) : '', x.until ? 'on ' + formatClock(x.until) : ''].filter(Boolean).join(' or ');
  if (n === 'schedule_wake' && r.dueAt) {
    const repeats = r.recurring || !!r.every;
    const view = { [repeats ? 'First run' : 'Runs']: formatClock(r.dueAt), Repeats: repeats ? r.repeat || 'every ' + r.every : 'No, once' };
    if (repeats) view.Stops = ends(r) || 'When you stop it';
    if (r.replacedPrevious) view.Replaced = 'The earlier recurring task in this chat';
    return view;
  }
  if (n === 'schedule_list' && Array.isArray(r.schedules)) {
    return { Scheduled: r.schedules.map((x) => {
      const repeats = x.recurring || !!x.every;
      const item = { title: 'Next run ' + formatClock(x.dueAt), message: x.message, Repeats: repeats ? x.repeat || 'every ' + x.every : 'No, once' };
      if (repeats && ends(x)) item.Stops = ends(x);
      if (x.lastError) item['Last error'] = x.lastError;
      return item;
    }) };
  }
  return null;
}
