'use strict';

const { Worker } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const settings = require('../settings.js');
const contentStores = require('../content/stores/index.js');
const trace = require('../trace.js');

const MODES = new Set(['off', 'ask', 'allowlist', 'allow']);
const DECISIONS = new Set(['allow-once', 'allow-session', 'allow-always', 'deny']);
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 600_000;
const sessions = new Map();

function typedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function sessionKey(projectDir, chatId) {
  return String(projectDir || '') + '\0' + String(chatId || '');
}

// The prompts a chat is parked on. Parking or settling one tells open pages
// (an `auth_pending` notice, src/app-events.js), so an approval card appears
// and goes away in every tab without polling.
class PendingPrompts extends Map {
  constructor(projectDir, chatId) {
    super();
    this.projectDir = projectDir;
    this.chatId = chatId;
  }
  set(callId, value) {
    const added = !this.has(callId);
    super.set(callId, value);
    if (added) require('../app-events.js').authPendingChanged(this.projectDir, this.chatId, callId, true);
    return this;
  }
  delete(callId) {
    const removed = super.delete(callId);
    if (removed) require('../app-events.js').authPendingChanged(this.projectDir, this.chatId, callId, false);
    return removed;
  }
}

function getSession(projectDir, chatId) {
  const key = sessionKey(projectDir, chatId);
  let session = sessions.get(key);
  if (!session) {
    session = {
      projectDir,
      chatId,
      grants: new Set(),
      // Grants made on a subagent's approval card: they cover that subagent
      // run and the subagents it starts, never the main agent or siblings.
      // Keyed by the run's author id (see subagentGrantScopes in ai-stream).
      scopedGrants: new Map(),
      allowedCallIds: new Map(),
      deniedCallIds: new Set(),
      pending: new PendingPrompts(projectDir, chatId)
    };
    sessions.set(key, session);
  }
  return session;
}

// Reject every wait parked on a decision the caller is discarding.
//
// A pending entry owns the promise the tool loop is awaiting. Deleting it
// without settling that promise leaves the loop parked forever — the
// upstream-abort signal never fires while the loop is waiting on a user
// decision rather than a fetch — so the chat keeps its running marker and
// every retry bounces off 409 EALREADY_RUNNING. Rejecting with EDENIED
// unwinds the loop through its normal error path, which clears the marker
// and persists the failure. Returns how many waits were rejected.
function rejectPending(session, message) {
  if (!session || !session.pending.size) return 0;
  let count = 0;
  for (const [callId, pending] of session.pending) {
    session.pending.delete(callId);
    try { pending.reject(typedError('EDENIED', message)); } catch { /* already settled */ }
    count++;
  }
  return count;
}

// Revoke a chat's session grants (a reopened chat loses its blanket
// "allow" state). The pending map is settled first: this used to delete
// the session outright, so a call already parked on `await
// authResult.wait` was orphaned — `recordDecision` then threw ENOTFOUND
// for the decision the user was still able to make, and the run never
// resumed. Returns the number of pending waits that were rejected.
function clearGrants(projectDir, chatId) {
  if (!projectDir || !chatId) return 0;
  const key = sessionKey(projectDir, chatId);
  const session = sessions.get(key);
  if (!session) return 0;
  const rejected = rejectPending(session, 'chat session was reopened');
  sessions.delete(key);
  return rejected;
}

// grantForSession(projectDir, chatId, tool) — a Session grant made by
// something other than a decision button: an approved terminal-access card
// covers reading that terminal (src/tools/cliSession.js).
function grantForSession(projectDir, chatId, tool) {
  if (!projectDir || !chatId || !tool) return;
  getSession(projectDir, chatId).grants.add(tool);
}

// Reject every pending authorization wait for a chat. Called by the
// chat-cancel endpoint when the caller abandons a run. The session itself
// is kept (its grants are still meaningful if the user reconnects), but
// every parked wait is settled so the tool loop can unwind.
function cancelSession(projectDir, chatId) {
  if (!projectDir || !chatId) return 0;
  return rejectPending(sessions.get(sessionKey(projectDir, chatId)), 'client disconnected');
}

function listPending(projectDir, chatId) {
  if (!projectDir || !chatId) return [];
  const session = sessions.get(sessionKey(projectDir, chatId));
  if (!session || !session.pending.size) return [];
  return Array.from(session.pending.entries()).map(([callId, pending]) => {
    const request = pending && pending.request && typeof pending.request === 'object' ? pending.request : {};
    // A pending request carries whatever review had already landed for it
    // (see attachReview). The live `shell_review` event is the only other
    // delivery path, so a page reload mid-review would otherwise lose it.
    const review = pending && pending.review ? pending.review : undefined;
    return Object.assign({ callId, tool: pending.tool }, request, review ? { review } : {});
  });
}

// waitingSince(projectDir, chatId) -> { since, tool } | null
//
// The oldest prompt a chat is parked on. The run bar uses it to say that a
// scheduled run is waiting for the user (src/runs.js).
function waitingSince(projectDir, chatId) {
  if (!projectDir || !chatId) return null;
  const session = sessions.get(sessionKey(projectDir, chatId));
  if (!session) return null;
  let oldest = null;
  for (const pending of session.pending.values()) {
    if (pending.since && (!oldest || pending.since < oldest.since)) oldest = { since: pending.since, tool: pending.tool };
  }
  return oldest;
}

// attachReview(projectDir, chatId, callId, review) -> boolean
//
// Attach a completed shell review (src/shellReview.js) to the approval request
// parked for `callId`, so `listPending` re-delivers it to a client that
// reconnected after the review landed. Display-only: this touches no mode, no
// grant and no decision. Returns false when the call is not pending any more
// (already decided, denied, or the chat was cancelled) — which is expected,
// not an error.
function attachReview(projectDir, chatId, callId, review) {
  if (!projectDir || !chatId || !callId || !review) return false;
  const session = sessions.get(sessionKey(projectDir, chatId));
  const pending = session && session.pending && session.pending.get(callId);
  if (!pending) return false;
  pending.review = review;
  // Keep the public request in sync too: `authorize()` hands the same object
  // to the SSE emitter, and a second read of it must agree with listPending.
  if (pending.publicResult && typeof pending.publicResult === 'object') {
    pending.publicResult.review = review;
  }
  if (pending.request && typeof pending.request === 'object') pending.request.review = review;
  return true;
}

function normalizeConfig(raw, source, enabled, tool) {
  const value = raw && typeof raw === 'object' ? raw : {};
  // Binary-mode tools only support { off, ask } — clamp any legacy
  // allowlist / allow values to `ask` so a hand-edited project file
  // from a future migration can't bypass the prompt.
  let mode = MODES.has(value.mode) ? value.mode : 'ask';
  if (tool && BINARY_MODE_TOOLS.has(tool) && mode !== 'off' && mode !== 'ask') mode = 'ask';
  // Tools that are OFF until the project opts in. This only moves the
  // *default*: a stored mode (project, app, or chat) is honored as written,
  // so the only thing this changes is what an unconfigured project reports.
  // The set is currently empty (its only member, the image tool, was
  // removed); it stays wired for a future tool whose first use has a cost.
  if (tool && DEFAULT_OFF_TOOLS.has(tool) && !Object.prototype.hasOwnProperty.call(value, 'mode')) mode = 'off';
  const maxTimeoutMs = Number.isFinite(value.maxTimeoutMs)
    ? Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.round(value.maxTimeoutMs)))
    : MAX_TIMEOUT_MS;
  const defaultTimeoutMs = Number.isFinite(value.defaultTimeoutMs)
    ? Math.max(1, Math.min(maxTimeoutMs, Math.round(value.defaultTimeoutMs)))
    : Math.min(DEFAULT_TIMEOUT_MS, maxTimeoutMs);
  return {
    enabled: enabled !== false,
    mode,
    allowlist: Array.isArray(value.allowlist) ? value.allowlist.filter((x) => typeof x === 'string') : [],
    defaultTimeoutMs,
    maxTimeoutMs,
    source
  };
}

// Tools whose authorization is project-scoped (in addition to MCP, which
// has its own block under project.mcp.authorization). The same shape
// works for any future native tool: { mode, allowlist, defaultTimeoutMs,
// maxTimeoutMs } under project.tools.<name>.
const APP_TOOL_DEFINITIONS = require('./appToolNames.js').DEFINITIONS;
const APP_TOOL_NAMES = require('./appToolNames.js').TOOL_NAMES;
// Tools that only support a binary `off` / `ask` mode. `ask_user` is
// the first of its kind: the model can't predict the user's answer,
// so allowlist / allow make no sense. The authorization module still
// owns the gate (so the rest of the pipeline — UI cards, the SSE
// event, the audit log — works the same), but the mode enum is
// narrowed to { off, ask }.
const BINARY_MODE_TOOLS = new Set(['ask_user']);
// Tools whose effective mode is `off` until a mode is stored for them.
// Everything else defaults to `ask` — a prompt on first use — which is the
// right default for a read-mostly tool. These are the tools whose *first use
// without an answer* would already have a cost, so they stay off.
//
// Currently empty: the only member was the image-generation tool, which was
// removed. The set (and the default-off branch in normalizeConfig) is kept
// so a future native tool with a cost can opt in by name alone.
const DEFAULT_OFF_TOOLS = new Set([]);
// The model-facing file operations. Their specs are collected one per
// name, and an `off` on the family (`tools.file`) hides all of them.
const FILE_TOOL_NAMES = new Set(require('./files.js').FILE_TOOL_NAMES);
// The grouped read/edit entry cap, read from the file-tool specs so the
// allowlist gate can never drift from what the runners actually accept.
const MAX_BATCH_ENTRIES = require('./files.js').MAX_BATCH_ENTRIES;
// Every tool that resolves its authorization through the File tools family
// (the `file` gate plus its per-leaf overrides). Used by the effective-mode
// resolver, the chat-override reader/writer, and the GET /api/tools/
// authorization view — including grouped reads and edits.
const FILE_FAMILY_TOOLS = new Set([...FILE_TOOL_NAMES]);
// Multi-tool families: one gate key (`project.tools.<family>`) that covers
// every leaf, plus an optional per-leaf override (`project.tools.<leaf>`).
// The file operations share `file`; the chat and app functions share the
// gate named after their catalog `source` (`chats`, `mouaif`). Every family
// resolves through the same code path, so a new one is a new entry here.
//
// The `mouaif` family also carries the tools that act on the app itself
// rather than on a project: `restart_app`, `list_features` and `group_cli`
// (a group of shell commands in one call, with a background/async mode).
// They used to be single-tool gates of their own (see
// frontend/src/toolGroups.js); they are leaves now, so a stored
// `tools.restart_app` keeps working as that leaf's override.
//
// The `chats` family carries the tools the model uses *inside* a chat:
// `ask_user` (pause and ask a structured question), `task` (track the work),
// `report_progress` (report on it) and `webpreview` (show it a page). They
// were single-tool gates too, and a stored `tools.<leaf>` still works as that
// leaf's override — which is also what keeps a migrated project's binary
// ask_user clamp in place.
const FAMILY_EXTRAS = Object.freeze({
  mouaif: Object.freeze(['restart_app', 'list_features', 'group_cli', 'cli_read', 'cli_send', 'schedule_wake', 'schedule_list', 'schedule_cancel', 'webhook_create', 'webhook_status', 'webhook_delete', 'hook_create', 'hook_list', 'hook_delete']),
  chats: Object.freeze(['ask_user', 'task', 'report_progress', 'webpreview'])
});
const TOOL_FAMILIES = Object.freeze(Object.assign(
  { file: Object.freeze([...FILE_TOOL_NAMES]), subagents: require('./subagent-orchestration.js').FAMILY_NAMES },
  APP_TOOL_NAMES.reduce((families, name) => {
    const source = APP_TOOL_DEFINITIONS[name].source;
    (families[source] = families[source] || []).push(name);
    return families;
  }, {}),
  // Append, never replace: the extras belong to a family the app tools
  // already built (a typo'd family name would otherwise silently vanish).
  Object.fromEntries(Object.entries(FAMILY_EXTRAS).map(([family, names]) =>
    [family, [...(APP_TOOL_NAMES.filter((n) => APP_TOOL_DEFINITIONS[n].source === family)), ...names]]))
));
// leaf name -> family key
const FAMILY_OF = Object.freeze(Object.fromEntries(
  Object.entries(TOOL_FAMILIES).flatMap(([family, leaves]) => leaves.map((leaf) => [leaf, family]))
));
// Every leaf of every family (the names that may carry a per-leaf override).
const FAMILY_TOOLS = new Set(Object.keys(FAMILY_OF));
// The native authorization gates: single tools plus one key per family
// (`restart_app`, `list_features`, `group_cli`, `ask_user`, `task`,
// `report_progress` and `webpreview` resolve through their family instead
// of a gate of their own).
const NATIVE_TOOLS = new Set(['shell', ...Object.keys(TOOL_FAMILIES)]);

// familyTools(gate) -> Set — the tool names an `off` on this gate hides.
function familyTools(gate) {
  return new Set(TOOL_FAMILIES[gate] || [gate]);
}

// ---- Per-chat authorization overrides (decisions §17) --------------------
//
// The Off / Ask / Allow segments in the chat's Tools card and in the
// composer tool popup are CHAT preferences, not project settings: they
// live on the chat record (`chat.toolAuth`, app SQLite store) and are
// never written to `.mouaif.json` / `.mcp.json`. Project settings — and
// only project settings — is where a project-wide gate is changed.
//
// Shape (all keys optional, `null`/absent = inherit):
//   {
//     native: { shell: { mode, allowlist }, file: { mode }, … },
//     mcp: {
//       shared:  { mode, allowlist },      // every MCP call in this chat
//       servers: { <slug>: { mode, allowlist } }, // one server (matched by slug OR id)
//       tools:   { mcp__<slug>__<t>: { mode, allowlist } }  // one composed tool
//     }
//   }
//
// The legacy flat shape (`{ shell: { mode } }`) is still read, so an
// older writer degrades to a native-only override instead of a crash.
//
// `chatId` is accepted for symmetry with the other entry points. Reads
// resolve the chat through chats.getChat(), which the tool loop already
// calls for every request, so no extra lookup is added: by the time the
// advertisement gate runs, the record is in the SQLite page cache.
function readChatAuthOverrides(projectDir, chatId) {
  if (!projectDir || !chatId) return null;
  let chat = null;
  try { chat = require('../chats.js').getChat(projectDir, chatId); }
  catch { return null; }
  const raw = chat && chat.toolAuth;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = { native: {}, mcp: null };
  let any = false;
  // Native half: strict `native` key first, then the legacy flat shape
  // (a raw `mcp` key is never a tool name, so it cannot collide).
  const nativeSource = (raw.native && typeof raw.native === 'object' && !Array.isArray(raw.native))
    ? raw.native
    : raw;
  for (const name of [...NATIVE_TOOLS, ...FAMILY_TOOLS]) {
    const entry = nativeSource[name];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.mode !== 'string' || !MODES.has(entry.mode)) continue;
    if (!out.native[name]) out.native[name] = {};
    out.native[name].mode = entry.mode;
    if (Array.isArray(entry.allowlist)) out.native[name].allowlist = entry.allowlist.filter((x) => typeof x === 'string');
    any = true;
  }
  // MCP half: shared gate, then per-server / per-tool overrides, in the
  // same layering order the project gate uses (decisions §18).
  const m = (raw.mcp && typeof raw.mcp === 'object' && !Array.isArray(raw.mcp)) ? raw.mcp : null;
  if (m) {
    const mcp = {};
    const modeOf = (entry) => (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.mode === 'string' && MODES.has(entry.mode))
      ? entry.mode
      : null;
    const shared = modeOf(m.shared);
    if (shared) { mcp.shared = chatPermission(m.shared); any = true; }
    for (const key of ['servers', 'tools']) {
      const map = (m[key] && typeof m[key] === 'object' && !Array.isArray(m[key])) ? m[key] : null;
      if (!map) continue;
      const kept = {};
      for (const [name, entry] of Object.entries(map)) {
        const mode = modeOf(entry);
        if (!mode) continue;
        kept[name] = chatPermission(entry);
      }
      if (Object.keys(kept).length) { mcp[key] = kept; any = true; }
    }
    if (Object.keys(mcp).length) out.mcp = mcp;
  }
  if (!any) return null;
  return out;
}

// One native tool's per-chat override, or null. Family leaves resolve
// through the same precedence as project settings: only family Off beats
// an explicit leaf decision (including Ask and allowlist).
function chatNativeOverride(projectDir, chatId, tool, ctx) {
  if (!chatId) return null;
  const overrides = ctx && Object.prototype.hasOwnProperty.call(ctx, 'chatOverrides')
    ? ctx.chatOverrides
    : readChatAuthOverrides(projectDir, chatId);
  if (!overrides) return null;
  const family = configToolName(tool);
  const familyEntry = overrides.native[family] || null;
  const toolEntry = FAMILY_TOOLS.has(tool) ? (overrides.native[tool] || null) : null;
  if (familyEntry && familyEntry.mode === 'off') return familyEntry;
  if (toolEntry && !familyEntry && effectiveConfig(projectDir, family, undefined, ctx).mode === 'off') return null;
  return toolEntry || familyEntry || null;
}

// One MCP tool's per-chat override, or null. `servers` may be keyed by
// the server's slug OR its display id (the write path stores whatever
// the UI sent), so both are tried; the chat's own maps are tiny. A
// server-level `off` disables every tool on that server.
function chatMcpOverride(projectDir, chatId, tool, ctx) {
  if (!chatId) return null;
  const overrides = ctx && Object.prototype.hasOwnProperty.call(ctx, 'chatOverrides')
    ? ctx.chatOverrides
    : readChatAuthOverrides(projectDir, chatId);
  if (!overrides || !overrides.mcp) return null;
  const mcp = overrides.mcp;
  const parsed = parseMcpName(tool);
  if (parsed) {
    let serverHit = null;
    if (mcp.servers) {
      const direct = mcp.servers[parsed.slug];
      if (direct && direct.mode) {
        serverHit = { value: direct, source: 'chat-server' };
      } else {
        for (const [key, entry] of Object.entries(mcp.servers)) {
          if (!entry || !entry.mode) continue;
          const keySlug = serverSlugFor(projectDir, key);
          if (keySlug === parsed.slug) { serverHit = { value: entry, source: 'chat-server' }; break; }
        }
      }
    }
    if (serverHit && serverHit.value.mode === 'off') return serverHit;
    const byTool = mcp.tools && mcp.tools[tool];
    if (byTool && byTool.mode) return { value: byTool, source: 'chat-tool' };
    if (serverHit) return serverHit;
  }
  if (mcp.shared && mcp.shared.mode) return { value: mcp.shared, source: 'chat' };
  return null;
}

// Resolve one registered server's canonical slug from whatever key the
// caller used. Falls back to the key itself when the registry is
// unavailable or the key is unknown (a stale override is harmless).
function serverSlugFor(projectDir, key) {
  let registry;
  try { registry = require('../mcp.js').listServers(projectDir); } catch { registry = null; }
  for (const s of (registry || [])) {
    if (!s) continue;
    if (s.id === key && typeof s.slug === 'string') return s.slug;
    if (s.slug === key) return s.slug;
  }
  return key;
}

// The chat-scoped authorization view the chat UI reads: what THIS chat
// ends up with (chat override → project → app → default) plus the raw
// per-chat override maps so the surfaces can label an override.
// The project's `mcp` document — `.mcp.json`, a DB-mode project's row, or the
// legacy `.mouaif.json` block — through the same store mcp.js uses
// (src/content/stores/project-mcp.js). Reads are cached on the document's
// stamp, so the per-call authorization check costs a stat. Unreadable reads
// as {}.
function getMcpConfig(projectDir) {
  if (!projectDir || typeof projectDir !== 'string') return {};
  try { return contentStores.storeFor('mcp', 'project', projectDir).read(); }
  catch { return {}; }
}

// The project's MCP authorization block, through the content write path
// (the `projectMcpAuthorization` type): the servers and any other key of the
// `mcp` document stay as they are.
function writeMcpAuthorization(projectDir, auth) {
  return require('../content/service.js').writeType({
    type: 'projectMcpAuthorization', scope: 'project', projectDir, value: auth, via: 'route'
  });
}

// A family leaf (a file operation, a chat or app function) shares its
// family gate (project.tools.file / .chats / .mouaif). Keep the original
// name for session grants and audit events, but resolve enablement and
// authorization mode through the canonical family.
function configToolName(tool) {
  return FAMILY_OF[tool] || tool;
}

// Split `mcp__<serverSlug>__<toolName>` into its parts. Returns null for
// anything that is not a well-formed MCP tool name.
function parseMcpName(tool) {
  if (typeof tool !== 'string' || !tool.startsWith('mcp__')) return null;
  const rest = tool.slice('mcp__'.length);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep === rest.length - 2) return null;
  return { slug: rest.slice(0, sep), toolName: rest.slice(sep + 2) };
}

// True when an authorization entry actually carries a decision
// (anything with a mode counts, including `mode: 'ask'`).
function hasMcpOverride(entry) {
  return !!(entry && typeof entry === 'object' && typeof entry.mode === 'string' && entry.mode);
}

// Server Off closes the server. Otherwise, most specific first (decisions §18):
//   1. authorization.tools.<composedName>   — one tool on one server
//   2. authorization.servers.<serverSlug>   — every tool on that server
//   3. authorization                        — the project-wide MCP gate
//   4. app.mcp.authorization                — app-level default
// The per-server / per-tool maps only apply to the project layer: the
// app store has no server registry, so it keeps the single shared gate.
function mcpLayeredConfig(projectDir, project, app, tool) {
  const mcpConfig = getMcpConfig(projectDir);
  const auth = (mcpConfig && mcpConfig.authorization) || (project && project.mcp && project.mcp.authorization) || {};
  const parsed = parseMcpName(tool);
  if (parsed) {
    const toolValue = auth.tools && auth.tools[tool];
    const serversBySlug = auth.servers ? mcpServersBySlug(projectDir, auth.servers) : undefined;
    const serverValue = serversBySlug && serversBySlug[parsed.slug];
    if (serverValue && serverValue.mode === 'off') return { value: serverValue, source: 'project-server' };
    if (hasMcpOverride(toolValue)) return { value: toolValue, source: 'project-tool' };
    if (hasMcpOverride(serverValue)) return { value: serverValue, source: 'project-server' };
  }
  if (hasMcpOverride(auth)) return { value: auth, source: 'project' };
  const appValue = app && app.mcp && app.mcp.authorization;
  if (appValue && typeof appValue === 'object') return { value: appValue, source: 'app' };
  return { value: {}, source: 'default' };
}

// The persisted per-server / per-tool maps for a project's MCP
// authorization. Used by getAuthorization so the REST surface (and the
// Settings UI) can render every override, including ones whose tool is
// not currently advertised.
function mcpOverrideMaps(projectDir) {
  const mcpConfig = getMcpConfig(projectDir);
  const auth = (mcpConfig && mcpConfig.authorization) || {};
  const servers = (auth.servers && typeof auth.servers === 'object' && !Array.isArray(auth.servers)) ? auth.servers : {};
  const tools = (auth.tools && typeof auth.tools === 'object' && !Array.isArray(auth.tools)) ? auth.tools : {};
  return { auth, servers, tools };
}

// Build an id -> slug map for every MCP server registered for the project.
// Used both by the read-path re-key (mcpServersBySlug) and the write-path
// cleanup in setAuthorization. Returns an empty map when the registry is
// unavailable (MCP module failure, bad dir), in which case callers no-op.
function mcpIdToSlug(projectDir) {
  let registry;
  try { registry = require('../mcp.js').listServers(projectDir); } catch { registry = null; }
  const idToSlug = new Map();
  for (const s of (registry || [])) {
    if (s && typeof s.id === 'string' && s.slug && typeof s.slug === 'string') idToSlug.set(s.id, s.slug);
  }
  return idToSlug;
}

// MCP override maps are layered and looked up by the server's canonical
// *slug*, but hand-edited .mcp.json files (and legacy configs) may key a
// server override by its display *id* instead. A server whose slug and id
// diverge (e.g. id "chrome-debug", slugified to "chrome_debug") would then
// silently fail both the settings checkbox read and the authorize-time gate.
// Re-key the override map onto slugs so the stored key no longer matters:
// an id-keyed override resolves to the same server the slug paths read.
// Servers not present in the registry pass through unchanged (a stale key
// for a deleted server is harmless and left alone).
function mcpServersBySlug(projectDir, servers) {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return servers;
  const idToSlug = mcpIdToSlug(projectDir);
  if (!idToSlug.size) return servers;
  const out = {};
  let changed = false;
  for (const [key, entry] of Object.entries(servers)) {
    const target = idToSlug.has(key) ? idToSlug.get(key) : key;
    if (target !== key) changed = true;
    // If two keys collapse onto the same slug (id key plus an existing
    // slug key), the explicit slug wins — it is the canonical form.
    if (target !== key && Object.prototype.hasOwnProperty.call(out, target)) continue;
    out[target] = entry;
  }
  return changed ? out : servers;
}

function effectiveConfig(projectDir, tool, chatId, ctx) {
  const requestedTool = tool;
  tool = configToolName(tool);
  // Chat decisions change permissions, not the project's timeout bounds.
  const chatOverride = chatNativeOverride(projectDir, chatId, requestedTool, ctx);
  if (chatOverride) {
    const base = effectiveConfig(projectDir, requestedTool, undefined, ctx);
    return normalizeConfig({ ...base, ...chatOverride }, 'chat', true, requestedTool);
  }
  const project = ctx && Object.prototype.hasOwnProperty.call(ctx, 'project') ? ctx.project : settings.getProject(projectDir);
  const app = ctx && Object.prototype.hasOwnProperty.call(ctx, 'app') ? ctx.app : settings.getApp();
  if (NATIVE_TOOLS.has(tool)) {
    const projectToolValue = FAMILY_TOOLS.has(requestedTool) && project && project.tools && project.tools[requestedTool];
    const appToolValue = FAMILY_TOOLS.has(requestedTool) && app && app.tools && app.tools[requestedTool];
    const projectFamilyValue = project && project.tools && project.tools[tool];
    const appFamilyValue = app && app.tools && app.tools[tool];
    let value;
    let source;
    if (FAMILY_TOOLS.has(requestedTool)) {
    // Off closes the gate. Otherwise an explicit leaf, even Ask under Allow, wins.
    if (projectFamilyValue && projectFamilyValue.mode === 'off') { value = projectFamilyValue; source = 'project'; }
    else if (!projectFamilyValue && appFamilyValue?.mode === 'off') { value = appFamilyValue; source = 'app'; }
    else if (projectToolValue) { value = projectToolValue; source = 'project-tool'; }
    else if (projectFamilyValue) { value = projectFamilyValue; source = 'project'; }
    else if (appToolValue) { value = appToolValue; source = 'app-tool'; }
    else if (appFamilyValue) { value = appFamilyValue; source = 'app'; }
    else { value = {}; source = 'default'; }
    } else {
      value = projectFamilyValue || appFamilyValue || {};
      source = projectFamilyValue ? 'project' : (appFamilyValue ? 'app' : 'default');
    }
    // Built-in tools are part of the base agent surface and are always
    // discoverable. Authorization mode is the gate: `ask` prompts on first
    // use, `allow` runs directly, and `off` explicitly disables execution.
    // Keep accepting legacy `enabled` fields in project files, but do not let
    // a missing/false flag make a base tool disappear from the model.
    //
    // The *requested* name decides the default, not the family name: a leaf
    // listed in DEFAULT_OFF_TOOLS resolves to `off` while its siblings
    // default to `ask`. Storing any mode — family or leaf — overrides that.
    if (source === 'project-tool' || source === 'app-tool') {
      const { defaultTimeoutMs, maxTimeoutMs } = projectFamilyValue || appFamilyValue || {};
      value = { defaultTimeoutMs, maxTimeoutMs, ...value };
    }
    return normalizeConfig(value, source, true, requestedTool);
  }
  if (tool.startsWith('mcp__')) {
    const chatOverride = chatMcpOverride(projectDir, chatId, tool, ctx);
    const { value, source } = mcpLayeredConfig(projectDir, project, app, tool);
    const shared = source === 'project-tool' || source === 'project-server'
    ? mcpLayeredConfig(projectDir, project, app, 'mcp__').value : value;
    const { defaultTimeoutMs, maxTimeoutMs } = shared;
    const base = normalizeConfig({ defaultTimeoutMs, maxTimeoutMs, ...value }, source, true, tool);
    return chatOverride ? normalizeConfig({ ...base, ...chatOverride.value }, chatOverride.source, true, tool) : base;
  }
  return normalizeConfig({ mode: 'off' }, 'default', false, tool);
}

function getAuthorization(projectDir, chatId) {
  // mcp.servers / mcp.tools mirror the persisted override maps (not the
  // layered result) so the Settings UI can render every configured
  // override, including ones whose tool or server is currently stopped.
  // Override keys are re-keyed onto server slugs so a hand-edited id-keyed
  // override still lines up with the UI's `servers.<slug>` lookups.
  const project = settings.getProject(projectDir);
  const app = settings.getApp();
  const chatOverrides = chatId ? readChatAuthOverrides(projectDir, chatId) : null;
  const ctx = { project, app, chatOverrides };
  const { servers, tools: toolOverrides } = mcpOverrideMaps(projectDir);
  const chatMcp = chatOverrides && chatOverrides.mcp ? chatOverrides.mcp : null;
  // An uncomposed name resolves only the shared gate, even on a server named 'any'.
  const mcp = effectiveConfig(projectDir, 'mcp__', chatId, ctx);
  const entries = (map, source) => Object.entries(map || {}).map(([name, entry]) => [name, { ...entry, source }]);
  mcp.servers = Object.fromEntries([
    ...entries(mcpServersBySlug(projectDir, servers), 'project-server'),
    ...entries(chatMcp && mcpServersBySlug(projectDir, chatMcp.servers), 'chat-server')
  ]);
  mcp.tools = Object.fromEntries([
    ...entries(toolOverrides, 'project-tool'), ...entries(chatMcp && chatMcp.tools, 'chat-tool')
  ]);
  const view = {
    tools: {
      // Every gate (single tools and family keys), then every family leaf.
      ...Object.fromEntries([...NATIVE_TOOLS, ...FAMILY_TOOLS].map((name) => [name, effectiveConfig(projectDir, name, chatId, ctx)]))
    },
    mcp
  };
  // An Off gate masks the mode but must not hide a leaf's own patterns
  // from the settings editor when it reopens that gate.
  if (!chatId) {
    const stored = project?.tools || {};
    for (const name of FAMILY_TOOLS) {
      if (!stored[name]) continue;
      view.tools[name].explicit = true;
      if (view.tools[name].mode === 'off') view.tools[name].allowlist = normalizeConfig(stored[name], 'project-tool', true, name).allowlist;
    }
  }
  // Chat-scoped reads advertise what this chat has pinned; a project-scoped
  // read never invents a `chat` block, so project settings cannot mistake a
  // per-chat override for a project value.
  if (chatId) view.chat = chatOverrides || null;
  return view;
}

// App-level MCP authorization gate. This is layer 4 of `mcpLayeredConfig`
// (app.mcp.authorization) — the shared fallback for every project that has
// not set its own MCP gate. The app store has no server registry, so it
// carries only the single shared gate (mode + allowlist); per-server and
// per-tool overrides remain project-scoped by design (decisions §18).
function getAppMcpAuthorization() {
  const app = settings.getApp();
  const value = (app && app.mcp && app.mcp.authorization) || {};
  const cfg = normalizeConfig(value, 'app', true);
  // Match the project MCP shape so the UI can share one renderer, but the
  // app layer intentionally exposes no server/tool maps.
  return { mcp: { mode: cfg.mode, allowlist: cfg.allowlist, servers: {}, tools: {} } };
}

// Write the app-level MCP shared gate. Returns the re-read app authorization view.
function setAppMcpAuthorization(patch) {
  if (!patch || typeof patch !== 'object') throw typedError('EBADINPUT', 'authorization patch is required');
  const p = patch.mcp || patch;
  if (typeof p.mode !== 'string' || !p.mode) throw typedError('EBADINPUT', 'app mcp authorization must set mode');
  const app = settings.getApp();
  const auth = (app && app.mcp && app.mcp.authorization && typeof app.mcp.authorization === 'object')
    ? Object.assign({}, app.mcp.authorization)
    : {};
  const cfg = normalizeConfig({ ...auth, ...p }, 'app', true);
  const shaped = mcpPersistShape(cfg);
  auth.mode = shaped.mode;
  if (Object.prototype.hasOwnProperty.call(shaped, 'allowlist')) auth.allowlist = shaped.allowlist;
  else delete auth.allowlist;
  require('../content/service.js').writeType({ type: 'mcpAuthorization', scope: 'app', value: auth, via: 'route' });
  settleLater({});
  return getAppMcpAuthorization();
}

// Keep inactive patterns until the user explicitly clears them.
// Everything else (timeouts) is dropped — the shared gate's timeouts
// still apply to every MCP call.
function mcpPersistShape(cfg) {
  const out = { mode: cfg.mode };
  if (cfg.mode === 'allowlist' || cfg.allowlist.length) out.allowlist = cfg.allowlist;
  return out;
}

// A mode-only edit leaves stored patterns intact, even while inactive.
function chatPermission(entry, previous) {
  const list = Array.isArray(entry.allowlist) ? entry.allowlist : previous?.allowlist;
  return { mode: entry.mode, allowlist: Array.isArray(list) ? list.map(String).filter(Boolean) : [] };
}

// Write the per-chat authorization overrides (decisions §17). This is the
// ONLY writer for the chat's Tools card / tool popup controls, and it
// deliberately never touches `.mouaif.json` or `.mcp.json`: changing a
// project-wide gate is a job for project settings.
//
// Patch shape — every key optional:
//   { native: { shell: { mode, allowlist } | null, … },
//     mcp: { shared: { mode, allowlist } | null,
//            servers: { <slug|id>: { mode, allowlist } | null },
//            tools:   { <composedName>: { mode, allowlist } | null } } }
// A null patch clears both sections.
// A `null` entry clears that one override; `null`/omitted sections are
// left untouched. The whole map is replaced with `null` when the last
// override is cleared, so "no overrides" keeps a single representation.
function setChatAuthorization(projectDir, chatId, patch) {
  if (!projectDir || typeof projectDir !== 'string') throw typedError('EBADINPUT', 'projectDir is required');
  if (!chatId || typeof chatId !== 'string') throw typedError('EBADINPUT', 'chatId is required');
  const chats = require('../chats.js');
  const existing = chats.getChat(projectDir, chatId);
  if (!existing) throw typedError('ENOTFOUND', 'chat not found');
  const current = (patch !== null && readChatAuthOverrides(projectDir, chatId)) || { native: {}, mcp: null };
  const next = {
    native: Object.assign({}, current.native),
    mcp: current.mcp ? JSON.parse(JSON.stringify(current.mcp)) : null
  };
  const p = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch : {};
  // Native tools: `patch.native` when present, otherwise treat the patch
  // itself as the native map (same tolerance as the read path). Both
  // family gates and per-leaf overrides are stored under their own key;
  // when a family gate itself is written, clear any per-leaf overrides in
  // that family that were not also explicitly supplied in the same patch
  // so a family-level pick in the chat view controls the whole family.
  const nativePatch = (p.native && typeof p.native === 'object' && !Array.isArray(p.native)) ? p.native : p;
  for (const [name, entry] of Object.entries(nativePatch)) {
    if (name === 'mcp' || name === 'native') continue;
    const isKnown = NATIVE_TOOLS.has(name) || FAMILY_TOOLS.has(name);
    if (!isKnown) continue;
    if (entry === null) {
      delete next.native[name];
      if (TOOL_FAMILIES[name]) {
        for (const leaf of TOOL_FAMILIES[name]) {
          if (!Object.prototype.hasOwnProperty.call(nativePatch, leaf)) delete next.native[leaf];
        }
      }
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const mode = MODES.has(entry.mode) ? entry.mode : 'ask';
    next.native[name] = chatPermission({ mode, allowlist: entry.allowlist }, next.native[name]);
    if (TOOL_FAMILIES[name]) {
      for (const leaf of TOOL_FAMILIES[name]) {
        if (!Object.prototype.hasOwnProperty.call(nativePatch, leaf)) delete next.native[leaf];
      }
    }
  }
  if (p.mcp && typeof p.mcp === 'object' && !Array.isArray(p.mcp)) {
    const m = next.mcp || {};
    if (Object.prototype.hasOwnProperty.call(p.mcp, 'shared')) {
      const entry = p.mcp.shared;
      if (entry === null) delete m.shared;
      else if (entry && typeof entry === 'object' && MODES.has(entry.mode)) {
        m.shared = chatPermission(entry, m.shared);
      }
    }
    for (const key of ['servers', 'tools']) {
      const incoming = p.mcp[key];
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) continue;
      const map = m[key] || {};
      for (const [name, entry] of Object.entries(incoming)) {
        if (typeof name !== 'string' || !name) continue;
        if (entry === null) { delete map[name]; continue; }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        if (!MODES.has(entry.mode)) continue;
        map[name] = chatPermission(entry, map[name]);
      }
      if (Object.keys(map).length) m[key] = map;
      else delete m[key];
    }
    next.mcp = Object.keys(m).length ? m : null;
  }
  const empty = !Object.keys(next.native).length && !next.mcp;
  chats.updateChat(projectDir, chatId, { toolAuth: empty ? null : next });
  // A prompt already up in this chat follows the new permission.
  settleLater({ projectDir, chatId });
  return getAuthorization(projectDir, chatId);
}

function setAuthorization(projectDir, patch) {
  if (!projectDir || typeof projectDir !== 'string') throw typedError('EBADINPUT', 'projectDir is required');
  if (!patch || typeof patch !== 'object') throw typedError('EBADINPUT', 'authorization patch is required');
  const project = settings.getProject(projectDir);
  const next = {};
  // Each native tool (shell, file, ...) gets its own block under
  // project.tools.<name>. The shape is the same: { mode, allowlist,
  // defaultTimeoutMs, maxTimeoutMs }. The caller's `enabled` flag is
  // owned by the project tools toggle (a different setting) and is
  // not duplicated here.
  for (const name of [...NATIVE_TOOLS, ...FAMILY_TOOLS]) {
    if (patch.tools && patch.tools[name]) {
      // A permission-only edit must not reset the current timeout bounds,
      // including bounds inherited from the app or the file-tool family.
      const stored = project.tools && project.tools[name];
      const family = FAMILY_OF[name];
      // Older settings clients fan a family pick out to every member.
      // Do not overwrite a pinned leaf with that copy of the gate.
      const gate = family && patch.tools[family];
      if (gate?.mode && TOOL_FAMILIES[family].every((leaf) => {
      const copy = patch.tools[leaf];
      const mode = BINARY_MODE_TOOLS.has(leaf) && gate.mode === 'allow' ? 'ask' : gate.mode;
      return copy?.mode === mode && JSON.stringify(copy.allowlist) === JSON.stringify(gate.allowlist)
      && copy.defaultTimeoutMs === undefined && copy.maxTimeoutMs === undefined;
      })) continue;
      // Explicit leaf patches may carry their own patterns and timeout bounds.
      const cfg = normalizeConfig(Object.assign({}, effectiveConfig(projectDir, name), stored, patch.tools[name]), 'project', true, name);
      // Preserve entries already applied from this patch. A request can
      // update the file family and every nested file tool atomically.
      next.tools = Object.assign({}, project.tools, next.tools);
      next.tools[name] = Object.assign({}, project.tools && project.tools[name], {
        mode: cfg.mode,
        allowlist: cfg.allowlist,
        defaultTimeoutMs: cfg.defaultTimeoutMs,
        maxTimeoutMs: cfg.maxTimeoutMs
      });
    }
  }
  if (patch.mcp) {
    const p = patch.mcp;
    const hasShape = (typeof p.mode === 'string' && p.mode)
      || (p.servers && typeof p.servers === 'object' && !Array.isArray(p.servers))
      || (p.tools && typeof p.tools === 'object' && !Array.isArray(p.tools));
    if (!hasShape) throw typedError('EBADINPUT', 'mcp authorization must set mode, servers, or tools');
    const mcpConfig = getMcpConfig(projectDir);
    const auth = (mcpConfig && mcpConfig.authorization && typeof mcpConfig.authorization === 'object')
      ? Object.assign({}, mcpConfig.authorization)
      : {};
    if (typeof p.mode === 'string' && p.mode) {
      const mcpAuth = normalizeConfig({ ...auth, ...p }, 'project', true);
      const shaped = mcpPersistShape(mcpAuth);
      shaped.defaultTimeoutMs = mcpAuth.defaultTimeoutMs;
      shaped.maxTimeoutMs = mcpAuth.maxTimeoutMs;
      auth.mode = shaped.mode;
      if (Object.prototype.hasOwnProperty.call(shaped, 'allowlist')) auth.allowlist = shaped.allowlist;
      else delete auth.allowlist;
      auth.defaultTimeoutMs = shaped.defaultTimeoutMs;
      auth.maxTimeoutMs = shaped.maxTimeoutMs;
    }
    for (const key of ['servers', 'tools']) {
      const map = p[key];
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      if (!auth[key] || typeof auth[key] !== 'object' || Array.isArray(auth[key])) auth[key] = {};
      // Server overrides are stored under the server's canonical *slug*,
      // but callers (and hand-edited files) may key by the display *id*.
      // Normalize the write key to the slug up front: without this, an
      // id-keyed write lands under the id and the cleanup pass below then
      // deletes the just-written entry (its twin, the slug key, was never
      // stored) — the override silently vanishes, so the settings
      // checkbox looks like it never saved.
      const idToSlug = key === 'servers' ? mcpIdToSlug(projectDir) : new Map();
      for (const [name, entry] of Object.entries(map)) {
        if (typeof name !== 'string' || !name) continue;
        const storeKey = idToSlug.has(name) ? idToSlug.get(name) : name;
        if (entry == null) { delete auth[key][storeKey]; continue; }
        const cfg = normalizeConfig({ ...(auth[key][storeKey] || auth[key][name]), ...entry }, 'project', true);
        auth[key][storeKey] = mcpPersistShape(cfg);
      }
      // Normalize the server map on write too: a hand-edited override
      // keyed by a server's display *id* (e.g. "chrome-debug") should not
      // linger next to the canonical slug entry. When a server override is
      // written or cleared here, drop any other key that resolves to the
      // same slug, so the stored map never holds a stale twin that a later
      // read (and the settings checkbox) has to second-guess.
      if (key === 'servers' && Object.keys(auth.servers).length && idToSlug.size) {
        // Drop any stale twin keys (id-keyed leftovers) that resolve to a
        // slug this patch just wrote, so the stored map never holds two
        // entries for the same server.
        for (const written of Object.keys(map)) {
          const writtenSlug = idToSlug.has(written) ? idToSlug.get(written) : written;
          for (const candidate of Object.keys(auth.servers)) {
            if (candidate === writtenSlug) continue;
            const candidateSlug = idToSlug.has(candidate) ? idToSlug.get(candidate) : candidate;
            if (candidateSlug === writtenSlug) delete auth.servers[candidate];
          }
        }
      }
      // Drop empty maps so .mcp.json stays small and honest.
      if (!Object.keys(auth[key]).length) delete auth[key];
    }
    writeMcpAuthorization(projectDir, auth);
  }
  if (!Object.keys(next).length && !patch.mcp) throw typedError('EBADINPUT', 'tools.shell, tools.file, or mcp authorization is required');
  if (Object.keys(next).length) settings.setProject(projectDir, next);
  settleLater({ projectDir });
  return getAuthorization(projectDir);
}

function regexMatch(pattern, value, timeoutMs = 1) {
  return new Promise((resolve) => {
    const source = String(pattern || '');
    const anchored = source.startsWith('^') ? source : '^(?:' + source + ')$';
    let settled = false;
    let worker;
    try {
      worker = new Worker(
        "const { parentPort, workerData } = require('node:worker_threads');" +
        "parentPort.once('message', (data) => {" +
        "try { parentPort.postMessage(new RegExp(data.pattern).test(data.value)); }" +
        "catch { parentPort.postMessage(false); }});",
        { eval: true }
      );
    } catch {
      resolve(false);
      return;
    }
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(result === true);
    };
    let timer = null;
    worker.once('online', () => {
      // The timeout guards against catastrophic backtracking inside the
      // worker's RegExp — it is NOT a deadline for worker startup. A
      // freshly spawned worker thread can take tens of milliseconds to
      // come online on a loaded machine; starting the timeout before
      // the pattern is even posted would reject legitimate patterns
      // that simply lost the startup race. Start the clock only once
      // the worker is actually running the regex.
      timer = setTimeout(() => finish(false), Math.max(timeoutMs, 1000));
      worker.postMessage({ pattern: anchored, value: String(value || '') });
    });
    worker.once('message', finish);
    worker.once('error', () => finish(false));
    worker.once('exit', () => finish(false));
  });
}

async function matchesAllowlist(summary, allowlist) {
  for (const pattern of allowlist || []) {
    if (await regexMatch(pattern, summary, 1)) return true;
  }
  return false;
}

// Shell allowlists cover both the command and an explicitly requested
// interpreter. A command pattern must not authorize a different executable
// through the `shell` override; the override needs its own matching pattern.
async function matchesShellAllowlist(cmd, shellOverride, allowlist) {
  if (!await matchesAllowlist(cmd, allowlist)) return false;
  const override = typeof shellOverride === 'string' ? shellOverride.trim() : '';
  return !override || override === 'default' || await matchesAllowlist(override, allowlist);
}

function clampTimeout(requested, config) {
  const value = Number.isFinite(requested) ? Math.round(requested) : config.defaultTimeoutMs;
  return Math.max(1, Math.min(config.maxTimeoutMs, value));
}

// Canonical JSON for security-sensitive comparisons. Object key insertion
// order is not meaningful in tool arguments, while array order is. JSON-only
// tool input keeps this small; unsupported values retain a type tag rather
// than silently collapsing into another value (JSON.stringify alone turns
// undefined and functions into the same missing object property).
function canonicalJson(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
  if (typeof value === 'undefined') return '"[undefined]"';
  if (typeof value === 'bigint') return '"[bigint:' + value.toString() + ']"';
  if (typeof value === 'function' || typeof value === 'symbol') return JSON.stringify('[' + typeof value + ']');
  if (value && typeof value === 'object') {
    // Tool arguments arrive as JSON, but in-process callers can supply class
    // instances or cycles. Refuse those instead of recursing forever or
    // comparing mutable object identities as though they were stable payloads.
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw typedError('EBADINPUT', 'tool arguments must be JSON values');
    }
    if (seen.has(value)) throw typedError('EBADINPUT', 'tool arguments must not contain cycles');
    seen.add(value);
    const encoded = Array.isArray(value)
      ? '[' + value.map((item) => canonicalJson(item, seen)).join(',') + ']'
      : '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key], seen)).join(',') + '}';
    seen.delete(value);
    return encoded;
  }
  return JSON.stringify(String(value));
}

// The parts of a call the gate judges it by, kept on a parked prompt so it can
// be judged again when a grant or a permission changes (settleAnsweredPrompts).
function gateCheck(input) {
  return {
    tool: input.tool,
    // `forcePrompt` marks one call that must reach the user even when the
    // tool is `allow`, allowlisted, or session-granted (e.g. update_settings
    // writing permission keys). Only a decision on this very call resolves it.
    forcePrompt: input.forcePrompt === true,
    // A subagent call carries its own run's author id first, then its
    // ancestors'. A grant made on that subagent's (or an ancestor
    // subagent's) card answers it.
    grantScopes: Array.isArray(input.grantScopes) ? input.grantScopes.filter((x) => typeof x === 'string' && x) : [],
    // A subagent call (inherited permissions): while the chat's permission
    // for the tool is ask or allowlist, chat-wide grants and the allowlist do
    // not answer it, only the subagent's own grants do. Read against the
    // CURRENT permission, so switching the tool to Allow during a run reaches
    // the subagents already running.
    inheritAsk: input.inheritAsk === true,
    // Supplied by the dispatcher from saved configuration, never tool args.
    // Keep this on pending requests so a live mode change respects Ask.
    agentMode: input.inheritAsk === true ? input.agentMode : undefined,
    args: input.args,
    cmd: input.cmd,
    summary: input.summary,
    shell: input.shell
  };
}

// Bind a one-time retry allowance to the exact security-relevant payload that
// was approved. Only the digest is retained, not another copy of tool args.
// Summaries and subagent grant metadata are deliberately excluded: summaries
// can contain display-derived key ordering, while args and the normalized
// execution fields are what the endpoints actually pass to the tool.
function retryFingerprint(input) {
  return createHash('sha256').update(canonicalJson({
    tool: input.tool,
    args: input.args,
    cmd: input.cmd,
    shell: typeof input.shell === 'string' ? input.shell : '',
    path: input.path,
    query: input.query,
    url: input.url,
    viewport: input.viewport,
    previewMode: input.previewMode,
    timeoutMs: input.timeoutMs,
    workspaceChatId: input.workspaceChatId
  })).digest('hex');
}

function setRetryAllowance(session, callId, pending) {
  session.allowedCallIds.set(callId, {
    tool: pending.tool,
    fingerprint: pending.fingerprint
  });
}

// answeredWithoutPrompt(session, config, check) -> Promise<boolean>
//
// Whether the gate allows the call without asking: a grant made on this
// subagent's card, a chat-wide session grant, the tool's `allow` mode or its
// allowlist. Binary-mode tools (`ask_user`) and `forcePrompt` calls always
// reach the user: no session state may silently resolve them.
async function answeredWithoutPrompt(session, config, check) {
  const tool = check.tool;
  if (BINARY_MODE_TOOLS.has(tool) || check.forcePrompt) return false;
  if (check.grantScopes.some((s) => session.scopedGrants.get(s)?.has(tool))) return true;
  if (check.agentMode === 'ask') return false;
  if (check.agentMode === 'allow') return true;
  if (check.inheritAsk && config.mode !== 'allow') return false;
  if (session.grants.has(tool)) return true;
  if (config.mode === 'allow') return true;
  if (config.mode !== 'allowlist') return false;
  // A batch is approved only when EVERY target matches. Matching just
  // the first path (or a combined summary) could approve unlisted files.
  // The same rule covers `group_cli`, where the targets are commands:
  // one listed command must not vouch for the rest of the batch.
  const batchKey = tool === 'group_read' ? 'files' : tool === 'group_edit' ? 'edits' : tool === 'group_cli' ? 'commands' : null;
  if (batchKey) {
    const items = check.args && check.args[batchKey];
    if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_ENTRIES) return false;
    for (const item of items) {
      const target = batchKey === 'commands'
        ? (item && (typeof item.cmd === 'string' ? item.cmd : item.command))
        : (item && (item.path || item.file));
      if (typeof target !== 'string' || !target) return false;
      const rawEntryShell = batchKey === 'commands' && item && typeof item.shell === 'string'
        ? item.shell.trim() : '';
      const itemShell = batchKey === 'commands' ? (rawEntryShell || check.shell) : check.shell;
      const matches = batchKey === 'commands'
        ? await matchesShellAllowlist(target, itemShell, config.allowlist)
        : await matchesAllowlist(target, config.allowlist);
      if (!matches) return false;
    }
    return true;
  }
  if (tool === 'shell') return matchesShellAllowlist(check.cmd || check.summary || '', check.shell, config.allowlist);
  return matchesAllowlist(check.summary || check.cmd || '', config.allowlist);
}

// settleAnsweredPrompts({ projectDir?, chatId? }) -> Promise<number>
//
// Judge the parked prompts again after something that may answer them
// changed: a Session / Always grant on another card (parallel subagents often
// ask for the same tool at once), or the chat's, project's or app's
// permissions. A prompt the gate would now allow is allowed and one whose
// tool is now off is refused; either way its card goes away in every tab (the
// `auth_pending` notice). With no projectDir every chat is checked. Returns how
// many prompts were settled.
async function settleAnsweredPrompts(scope) {
  const { projectDir, chatId } = scope || {};
  let settled = 0;
  for (const session of Array.from(sessions.values())) {
    if (projectDir && session.projectDir !== projectDir) continue;
    if (chatId && session.chatId !== chatId) continue;
    for (const [callId, pending] of Array.from(session.pending)) {
      if (!pending.check || BINARY_MODE_TOOLS.has(pending.tool)) continue;
      let outcome = null;
      try {
        const config = effectiveConfig(session.projectDir, pending.tool, session.chatId);
        if (!config.enabled || config.mode === 'off') outcome = 'off';
        else if (await answeredWithoutPrompt(session, config, pending.check)) outcome = 'allow';
      } catch { continue; }
      // Answered on its own card while the allowlist was being matched.
      if (!outcome || session.pending.get(callId) !== pending) continue;
      session.pending.delete(callId);
      try {
      const liveChat = require('../live-chat.js');
      liveChat.pruneLive(session.projectDir + '\0' + session.chatId, callId);
      } catch { /* non-fatal */ }
      settled++;
      if (outcome === 'off') {
        appendAudit(session.projectDir, session.chatId, pending.tool, callId, 'disabled');
        pending.reject(typedError('ETOOL_DISABLED', pending.tool + ' is disabled'));
      } else {
        if (pending.flow === 'retry') setRetryAllowance(session, callId, pending);
        appendAudit(session.projectDir, session.chatId, pending.tool, callId, 'allow-auto');
        pending.resolve({ decision: 'allow' });
      }
    }
  }
  return settled;
}

function settleLater(scope) {
  if (!sessions.size) return;
  setImmediate(() => { settleAnsweredPrompts(scope).catch(() => {}); });
}

async function authorize(input) {
  const projectDir = input && input.projectDir;
  const chatId = input && input.chatId;
  const tool = input && input.tool;
  const callId = input && input.callId;
  if (!projectDir || !chatId || !tool || !callId) {
    throw typedError('EBADINPUT', 'projectDir, chatId, tool, and callId are required');
  }
  let fingerprint;
  try { fingerprint = retryFingerprint(input); }
  catch (error) {
    if (error.code === 'EBADINPUT') throw error;
    throw typedError('EBADINPUT', 'tool arguments must be JSON values');
  }
  // A shared project used from another mouaif (src/share-gate.js): the
  // share's own limits come before the project's tool settings. The gate is
  // per caller — the same project used directly on this machine is unchanged.
  const shareDenied = require('../share-gate.js').toolDenied(tool, input.args);
  if (shareDenied) throw typedError('ETOOL_DISABLED', shareDenied);
  const config = effectiveConfig(projectDir, tool, chatId);
  if (!config.enabled || config.mode === 'off' || input.agentMode === 'off') throw typedError('ETOOL_DISABLED', tool + ' is disabled');

  const session = getSession(projectDir, chatId);
  const check = gateCheck(input);
  if (!BINARY_MODE_TOOLS.has(tool)) {
    if (session.deniedCallIds.has(callId)) throw typedError('EDENIED', 'user denied');
    const allowance = session.allowedCallIds.get(callId);
    if (allowance && allowance.tool === tool && allowance.fingerprint === fingerprint) {
    session.allowedCallIds.delete(callId);
    // If a changed payload parked a replacement card under this callId,
    // consuming the original grant retires that stale card as well.
    const stale = session.pending.get(callId);
    if (stale && stale.flow === 'retry' && stale.fingerprint !== fingerprint) {
      session.pending.delete(callId);
      stale.reject(typedError('EDENIED', 'authorization request was superseded by the approved retry'));
    }
    return { decision: 'allow', timeoutMs: clampTimeout(input.timeoutMs, config) };
    }
  }
  if (await answeredWithoutPrompt(session, config, check)) return { decision: 'allow', timeoutMs: clampTimeout(input.timeoutMs, config) };

  const existing = session.pending.get(callId);
  if (existing) {
    // A direct caller can reuse a callId with different arguments. Never show
    // or settle a card for the old payload: replace retry prompts when their
    // fingerprint changes, rejecting the obsolete wait so no runner hangs.
    if (existing.flow !== 'retry' || existing.fingerprint === fingerprint) return existing.publicResult;
    session.pending.delete(callId);
    existing.reject(typedError('EDENIED', 'authorization request was superseded by changed arguments'));
  }

  let resolveWait;
  let rejectWait;
  const wait = new Promise((resolve, reject) => { resolveWait = resolve; rejectWait = reject; });
  if (input.flow === 'retry') wait.catch(() => {});
  const publicResult = {
    decision: 'prompt',
    timeoutMs: clampTimeout(input.timeoutMs, config),
    wait
  };
  session.pending.set(callId, {
    tool,
    since: Date.now(),
    flow: input.flow === 'retry' ? 'retry' : 'wait',
    resolve: (value) => { cleanupAbort(); resolveWait(value); },
    reject: (value) => { cleanupAbort(); rejectWait(value); },
    publicResult,
    check,
    fingerprint,
    grantScope: check.grantScopes[0] || null,
    request: {
      chatId,
      // Which subagent asks; its card's grant covers only that subagent.
      subagent: check.grantScopes.length && input.subagent && typeof input.subagent === 'object' ? input.subagent : undefined,
      callId,
      tool,
      cmd: input.cmd,
      path: input.path,
      query: input.query,
      summary: input.summary,
      images: Array.isArray(input.images) && input.images.length ? input.images : undefined,
      subagentModel: input.subagentModel,
      shell: input.shell,
      timeoutMs: input.timeoutMs,
      projectDir,
      args: input.args && typeof input.args === 'object' ? input.args : undefined,
      details: require('../toolApproval.js').buildApprovalDetails(input)
    }
  });
  // A child's abort removes ONLY this pending decision. Never cancel the
  // shared parent-chat session: siblings can have approvals there too.
  const abortPending = () => {
    const pending = session.pending.get(callId);
    if (!pending || pending.publicResult !== publicResult) return;
    session.pending.delete(callId);
    pending.reject(typedError('EABORTED', 'delegated run cancelled'));
  };
  const cleanupAbort = () => { if (input.signal) input.signal.removeEventListener('abort', abortPending); };
  if (input.signal) {
    if (input.signal.aborted) abortPending();
    else input.signal.addEventListener('abort', abortPending, { once: true });
  }
  return publicResult;
}

function appendAudit(projectDir, chatId, tool, callId, decision) {
  try {
    const project = settings.getProject(projectDir);
    const chat = Array.isArray(project.chats) && project.chats.find((item) => item && item.id === chatId);
    if (!chat || chat.trace !== true) return;
    const stream = trace.open(projectDir, chatId);
    trace.write(stream, 'system', { event: 'auth_decision', tool, callId, decision });
    trace.close(stream);
  } catch { /* audit failure must not execute or deny a tool */ }
}

function recordDecision(projectDir, chatId, callId, decision, payload) {
  if (!DECISIONS.has(decision)) throw typedError('EBADINPUT', 'invalid authorization decision');
  const session = sessions.get(sessionKey(projectDir, chatId));
  const pending = session && session.pending.get(callId);
  if (!pending) throw typedError('ENOTFOUND', 'authorization request not found');
  session.pending.delete(callId);

  // Binary-mode tools never earn session/persistent state from a decision:
  // an allow is for this one question only, and a deny must not block a
  // re-issued call later in the session. Otherwise a single Dismiss would
  // make every subsequent ask_user auto-cancel without ever prompting.
  const binary = BINARY_MODE_TOOLS.has(pending.tool);
  // A subagent's card changes only that subagent: Session and Always both
  // grant the tool to that run (and the subagents it starts) and write no
  // chat or project setting.
  if (pending.grantScope && !binary && (decision === 'allow-session' || decision === 'allow-always')) {
    let set = session.scopedGrants.get(pending.grantScope);
    if (!set) session.scopedGrants.set(pending.grantScope, (set = new Set()));
    set.add(pending.tool);
  } else if (decision === 'allow-session' && !binary) session.grants.add(pending.tool);
  if (decision === 'allow-always' && !binary && !pending.grantScope) {
    const family = configToolName(pending.tool);
    if (NATIVE_TOOLS.has(family)) {
      const current = effectiveConfig(projectDir, family);
      setAuthorization(projectDir, { tools: { [family]: {
        mode: 'allow',
        allowlist: current.allowlist,
        defaultTimeoutMs: current.defaultTimeoutMs,
        maxTimeoutMs: current.maxTimeoutMs
      } } });
    } else if (family.startsWith('mcp__')) {
      // "Always allow" on an MCP call pins THAT tool (and nothing else)
      // to mode 'allow'. Writing the shared gate to 'allow' would
      // silently auto-approve every other server and tool in the
      // project — the opposite of the per-MCP, per-tool granularity the
      // gate now exposes.
      setAuthorization(projectDir, { mcp: { tools: { [pending.tool]: { mode: 'allow' } } } });
    }
    session.grants.add(pending.tool);
  }
  if (decision === 'allow-once' && pending.flow === 'retry' && !binary) setRetryAllowance(session, callId, pending);
  if (decision === 'deny' && !binary) session.deniedCallIds.add(callId);

  appendAudit(projectDir, chatId, pending.tool, callId, decision);
  // A Session / Always grant answers the other prompts already up for the
  // same tool (parallel subagents, or the main agent and a subagent). Always
  // on a main-agent card also changed the project setting, so every chat in
  // the project is checked.
  if (!binary && (decision === 'allow-session' || decision === 'allow-always')) {
    settleLater(decision === 'allow-always' && !pending.grantScope ? { projectDir } : { projectDir, chatId });
  }
  if (decision === 'deny') pending.reject(typedError('EDENIED', 'user denied'));
  else {
    // `ask_user` carries a structured answer alongside the decision
    // so the runner can hand the user's { choice, extra } to the
    // model. For every other tool `payload` is undefined and the
    // wait() resolves to the original { decision: 'allow' } shape.
    if (payload && typeof payload === 'object') {
      pending.resolve({ decision: 'allow', payload });
    } else {
      pending.resolve({ decision: 'allow' });
    }
  }
  return { ok: true };
}

module.exports = {
NATIVE_TOOLS,
MODES,
FILE_TOOL_NAMES,
// Every tool that resolves through the File tools family (`file` gate plus
// its per-leaf overrides), including grouped reads and edits.
FILE_FAMILY_TOOLS,
// Generic family model: gate -> leaves, leaf -> gate, every leaf.
TOOL_FAMILIES,
FAMILY_OF,
FAMILY_TOOLS,
familyTools,
readChatAuthOverrides,
setChatAuthorization,
getAuthorization,
  setAuthorization,
  getAppMcpAuthorization,
  setAppMcpAuthorization,
  // The layered read path that every tool-advertisement gate uses to drop
  // tools whose resolved mode is `off`. Both were defined but never
  // exported, so each `authz.effectiveConfig(...)` call threw a TypeError
  // that the surrounding `catch {}` swallowed. The visible effect was that
  // a per-project MCP `off` override kept advertising its tools: the
  // `.mcp.json` authorization block was read, but nothing acted on it.
  effectiveConfig,
  mcpLayeredConfig,
  authorize,
  recordDecision,
  clearGrants,
  grantForSession,
  cancelSession,
  listPending,
  waitingSince,
  settleAnsweredPrompts,
  // Attach a completed shell review to a parked approval request so a
  // reconnecting client still sees the verdict (see src/shellReview.js).
  attachReview,
  regexMatch,
  matchesAllowlist,
  configToolName,
  parseMcpName,
  _sessions: sessions
};
