'use strict';

// Chat DB — SQLite-backed chat and message storage.
//
// Implements the "store chats in DB by default" design:
//   - chat metadata in `chat_store` table
//   - messages in `message_store` table
//   - both in the same ~/.mouaif/store.sqlite used by settings.js
//
// This module exposes the DB helpers. The public API surface remains
// src/chats.js and src/messages.js, which route through this module.
// It is the only chat/message storage backend.

const { isDeepStrictEqual } = require('node:util');
const { messagesFilePath, normalizeMessage } = require('./messages.js');
// The trigram accelerator behind searchChats(). Kept in its own module because
// it owns extra tables and a query shape of its own; this file only delegates.
const chatSearch = require('./chat-search.js');
const subagentChatStore = require('./subagent-chat-store.js');

// ---- Schema DDL – created lazily via IF NOT EXISTS ------------------------

const CREATE_CHAT_TABLE = `
  CREATE TABLE IF NOT EXISTS chat_store (
    project_dir   TEXT NOT NULL,
    id            TEXT NOT NULL,
    title         TEXT NOT NULL DEFAULT 'New chat',
    created_at    TEXT NOT NULL,
    last_opened_at TEXT,
    trace         INTEGER NOT NULL DEFAULT 0,
    prompt_size   TEXT NOT NULL DEFAULT 'average',
    prompt_id     TEXT,
    prompt_snapshot TEXT,
    provider_id   TEXT,
    model_id      TEXT,
    working_dir   TEXT,
    thinking_level TEXT DEFAULT '',
    max_output_tokens TEXT DEFAULT '',
    draft         TEXT NOT NULL DEFAULT '',
    draft_attachments TEXT,
    tools         TEXT,
  agent_id      TEXT,
  agent_files   INTEGER,
  skills        INTEGER,
  disabled_skills TEXT,
  disabled_agent_files TEXT,
  tool_auth     TEXT,
  auto_retry    INTEGER NOT NULL DEFAULT 1,
total_cost    REAL NOT NULL DEFAULT 0,
cost_known_count INTEGER NOT NULL DEFAULT 0,
PRIMARY KEY (project_dir, id)
)
`;

const CREATE_MESSAGE_TABLE = `
  CREATE TABLE IF NOT EXISTS message_store (
    project_dir   TEXT NOT NULL,
    chat_id       TEXT NOT NULL,
    seq           INTEGER NOT NULL,
    role          TEXT NOT NULL,
    content       TEXT NOT NULL,
    ts            TEXT NOT NULL,
    reasoning     TEXT,
    usage         TEXT,
    cost          TEXT,
    streaming_ms  INTEGER,
    model_id      TEXT,
    attachments   TEXT,
    tool_call_id  TEXT,
    name          TEXT,
    args          TEXT,
    ok            INTEGER,
    phase         TEXT,
    round         TEXT,
    client_id     TEXT,
    origin        TEXT,
    hooks         TEXT,
    wire          TEXT,
    PRIMARY KEY (project_dir, chat_id, seq)
  )
`;

// ---- Lazy DB init (reuses settings.js connection) -------------------------

const INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_chat_store_recent
    ON chat_store (project_dir, COALESCE(last_opened_at, created_at) DESC, id DESC);
  -- The primary key already indexes (project_dir, chat_id, seq).
  DROP INDEX IF EXISTS idx_message_store_lookup;
  CREATE INDEX IF NOT EXISTS idx_message_store_client_id
    ON message_store (project_dir, chat_id, client_id) WHERE client_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_message_store_cost
    ON message_store (project_dir, chat_id)
    WHERE role = 'assistant' AND cost IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_message_store_subagent
    ON message_store (project_dir, chat_id, seq)
    WHERE role = 'tool' AND (name LIKE 'subagent%' OR name LIKE 'functions.subagent%');
  CREATE INDEX IF NOT EXISTS idx_message_store_user_seq
    ON message_store (project_dir, chat_id, seq)
    WHERE role = 'user'
`;

// Index upgrades, keyed by name, for an index whose DEFINITION changed after
// some databases were already created. `CREATE INDEX IF NOT EXISTS` in
// INDEX_SQL is a no-op on those: the old definition keeps winning, and the
// query silently falls back to a temp B-tree sort. Recreating is cheap (a
// few ms on a 20k-chat store) and happens once per process per stale index,
// so it is not gated on indexes introspected at startup.
//
// idx_chat_store_recent gained a trailing `id DESC` (the chat list's paging
// ORDER BY has that tie-breaker, and without it every page sorts).
const INDEX_UPGRADES = [
  {
    name: 'idx_chat_store_recent',
    sql: 'CREATE INDEX idx_chat_store_recent ON chat_store (project_dir, COALESCE(last_opened_at, created_at) DESC, id DESC)'
  }
];

function ensureIndexes(d) {
  d.exec(INDEX_SQL);
  for (const upgrade of INDEX_UPGRADES) {
    let current = null;
    try {
      current = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(upgrade.name);
    } catch { /* unreadable schema: leave the index as it is */ }
    if (current && String(current.sql || '').includes('id DESC')) continue;
    try {
      if (current) d.exec('DROP INDEX ' + upgrade.name);
      d.exec(upgrade.sql);
    } catch { /* a concurrent creator, or a locked schema: keep the old index */ }
  }
}

// The handle ensureTables() last finished on. Every chat read and write calls
// it, so repeating the CREATE and PRAGMA statements would cost each of them.
let ensuredDb = null;

function ensureTables() {
  const settings = require('./settings.js');
  const d = settings.getDb();
  if (ensuredDb === d) return;
  d.exec(CREATE_CHAT_TABLE);
d.exec(CREATE_MESSAGE_TABLE);
const chatColumns = d.prepare("PRAGMA table_info('chat_store')").all();
if (!chatColumns.some((column) => column.name === 'working_dir')) {
d.exec('ALTER TABLE chat_store ADD COLUMN working_dir TEXT');
}
if (!chatColumns.some((column) => column.name === 'total_cost')) {
d.exec('ALTER TABLE chat_store ADD COLUMN total_cost REAL NOT NULL DEFAULT 0');
}
if (!chatColumns.some((column) => column.name === 'cost_known_count')) {
d.exec('ALTER TABLE chat_store ADD COLUMN cost_known_count INTEGER NOT NULL DEFAULT 0');
}
if (!chatColumns.some((column) => column.name === 'auto_retry')) {
d.exec('ALTER TABLE chat_store ADD COLUMN auto_retry INTEGER NOT NULL DEFAULT 1');
}
for (const column of ['subagent_provider_id', 'subagent_model_id']) {
if (!chatColumns.some((entry) => entry.name === column)) {
d.exec('ALTER TABLE chat_store ADD COLUMN ' + column + ' TEXT');
}
}
// Per-chat skill opt-outs (JSON array of skill ids). NULL means "no
// per-skill opt-outs", which is what every chat written before this
// column existed has.
if (!chatColumns.some((column) => column.name === 'disabled_skills')) {
d.exec('ALTER TABLE chat_store ADD COLUMN disabled_skills TEXT');
}
// Per-chat agent-file opt-outs (JSON array of file names, as listed by
// agentFiles.resolveFileNames). NULL means "no per-file opt-outs".
if (!chatColumns.some((column) => column.name === 'disabled_agent_files')) {
d.exec('ALTER TABLE chat_store ADD COLUMN disabled_agent_files TEXT');
}
// Per-chat tool authorization overrides (decisions §17): the Off / Ask /
// Allow choice made in the chat's own Tools card and composer tool popup.
// NULL means "inherit the project / app value", which is what every chat
// written before this column existed has and what a chat goes back to
// when the user has not touched a tool's mode in this chat.
if (!chatColumns.some((column) => column.name === 'tool_auth')) {
d.exec('ALTER TABLE chat_store ADD COLUMN tool_auth TEXT');
}
// The prompt text a chat was attached to, pinned at attach time (JSON:
// { title, content, role, preset }). NULL means the chat predates the
// snapshot and still resolves live from prompt_id. See src/prompts.js
// snapshotPrompt / resolveChatPrompt.
if (!chatColumns.some((column) => column.name === 'prompt_snapshot')) {
d.exec('ALTER TABLE chat_store ADD COLUMN prompt_snapshot TEXT');
}
// A message's identity before it had a seq (see src/messages.js). NULL for
// every row written before this column existed; the UI then falls back to
// its legacy positional merge for those rows.
const messageColumns = d.prepare("PRAGMA table_info('message_store')").all();
if (!messageColumns.some((column) => column.name === 'client_id')) {
d.exec('ALTER TABLE message_store ADD COLUMN client_id TEXT');
}
// Where a user message came from, as JSON: { kind: 'schedule', scheduleId, run }
// for the prompt a recurring task started. NULL for every typed message.
if (!messageColumns.some((column) => column.name === 'origin')) {
d.exec('ALTER TABLE message_store ADD COLUMN origin TEXT');
}
// What hooks did to a user prompt or a tool call, as JSON: { notes: [...],
// context?: string } (src/hooks.js). NULL when no hook ran.
if (!messageColumns.some((column) => column.name === 'hooks')) {
d.exec('ALTER TABLE message_store ADD COLUMN hooks TEXT');
}
// The round a tool call belonged to when the model asked for several tools
// at once (the id of the round's first call). NULL for a single-call round
// and for every row written before this column existed.
if (!messageColumns.some((column) => column.name === 'round')) {
d.exec('ALTER TABLE message_store ADD COLUMN round TEXT');
}
// What this row looked like in the provider request, as JSON, stored only
// where it differs from what replay would build from the other columns
// (src/replayWire.js). Server-side only: rowToMessage leaves it out.
if (!messageColumns.some((column) => column.name === 'wire')) {
d.exec('ALTER TABLE message_store ADD COLUMN wire TEXT');
}
ensureIndexes(d);
subagentChatStore.ensureSubagentChatTable(d);
ensuredDb = d;
}

// ---- Row <-> object mappers -----------------------------------------------

// normalizePromptSnapshot(raw) -> { title, content, role, preset } | undefined
//
// `prompt_snapshot` is the custom prompt a chat was attached to, pinned at
// attach time so editing the prompt later never rewrites an existing chat
// (docs/features/custom-prompts.md, "Prompt snapshots"). It is stored as
// JSON so the shape can gain fields without another column.
//
// A snapshot is only meaningful with a `content` string — that is the text
// the server prepends. Anything unparseable, non-object, or without content
// resolves to `undefined` ("no snapshot"), which sends the reader back to
// the live `prompt_id` lookup. That is what every chat written before this
// column existed has, so old chats keep behaving exactly as they did.
function normalizePromptSnapshot(raw) {
  if (typeof raw !== 'string' || !raw) return undefined;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  if (typeof parsed.content !== 'string' || !parsed.content.trim()) return undefined;
  const out = {
    title: typeof parsed.title === 'string' ? parsed.title : '',
    content: parsed.content,
    role: 'system'
  };
  if (parsed.preset && typeof parsed.preset === 'object' && !Array.isArray(parsed.preset)) {
    out.preset = parsed.preset;
  }
  return out;
}

function rowToChat(row) {
  if (!row) return null;
  const chat = {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    lastOpenedAt: row.last_opened_at || null,
    trace: row.trace === 1,
    promptSize: row.prompt_size,
    promptId: row.prompt_id || null,
    promptSnapshot: normalizePromptSnapshot(row.prompt_snapshot),
    providerId: row.provider_id || null,
    modelId: row.model_id || null,
    subagentProviderId: row.subagent_provider_id || null,
    subagentModelId: row.subagent_model_id || null,
    workingDir: row.working_dir || null,
    thinkingLevel: row.thinking_level || '',
    maxOutputTokens: row.max_output_tokens || '',
    draft: row.draft || '',
    agentFiles: row.agent_files === null ? undefined : (row.agent_files === 1),
skills: row.skills === null ? undefined : (row.skills === 1),
// disabledSkills: NULL -> undefined (no per-chat opt-outs); otherwise the
// JSON array of skill ids this chat switched off one by one. A chat can
// carry this list while the family flag above stays unset/true — that is
// what a per-skill switch means.
autoRetry: row.auto_retry !== 0,
totalCost: {
      total: typeof row.total_cost === 'number' ? row.total_cost : 0,
      known: typeof row.cost_known_count === 'number' && row.cost_known_count > 0,
      currency: 'USD',
      knownCount: typeof row.cost_known_count === 'number' ? row.cost_known_count : 0
    }
  };
  // draftAttachments: null/'' -> undefined (no image draft); otherwise the
// JSON array of pending image attachments for the composer.
  if (row.draft_attachments) {
  try {
    const parsed = JSON.parse(row.draft_attachments);
    if (Array.isArray(parsed)) chat.draftAttachments = parsed;
  } catch { /* keep undefined */ }
}
// tools: null/undefined -> all tools; [] -> advertise none; [names] -> filter
if (row.tools !== null) {
    try { chat.tools = JSON.parse(row.tools); } catch { /* keep undefined */ }
  }
  if (row.disabled_skills) {
    try {
      const parsed = JSON.parse(row.disabled_skills);
      if (Array.isArray(parsed) && parsed.length) {
        chat.disabledSkills = parsed.map((n) => String(n)).filter(Boolean);
      }
    } catch { /* keep undefined */ }
  }
  // disabledAgentFiles: the agent files this chat switched off one by one,
  // same NULL -> undefined rule as disabledSkills.
  if (row.disabled_agent_files) {
    try {
      const parsed = JSON.parse(row.disabled_agent_files);
      if (Array.isArray(parsed) && parsed.length) {
        chat.disabledAgentFiles = parsed.map((n) => String(n)).filter(Boolean);
      }
    } catch { /* keep undefined */ }
  }
  // toolAuth: this chat's own Off/Ask/Allow overrides, keyed by tool name
  // (`shell`, `file`, …) for native tools and by full composed name
  // (`mcp__<slug>__<tool>`) for MCP ones. NULL/{} -> undefined, meaning
  // every tool inherits the project / app gate. See decisions §17.
  if (row.tool_auth) {
    try {
      const parsed = JSON.parse(row.tool_auth);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length) {
        chat.toolAuth = parsed;
      }
    } catch { /* keep undefined */ }
  }
  // Drop undefined tools so the caller can distinguish "not set" from "empty array"
  if (chat.tools === undefined) delete chat.tools;
  return chat;
}

// ---- Chat list projection -------------------------------------------------
//
// `chat_store` has two unbounded TEXT columns: `draft` (whatever the composer
// holds) and `draft_attachments` (the pending image draft — up to 8 base64
// data URLs, each bounded at 12 MB by frontend/src/components/chat/annotation.js).
// A `SELECT *` list therefore reads those bodies out of SQLite, JSON-parses
// them, and ships them for every row of the page, although the chat list only
// needs a one-line preview of the draft. With an image in a draft that is
// megabytes per row — the difference between an instant Chats tab and a
// multi-second one.
//
// The list query therefore never touches the attachment body. It reads:
//   - `draft_snippet` — a bounded head of the text draft, for the card preview;
//   - `has_draft_image` — whether `draft_attachments` is non-NULL. SQLite
//     answers `IS NOT NULL` from the record header (OPFLAG_TYPEOFARG), so the
//     JSON body is never materialized.
// The full `draft` / `draftAttachments` pair still comes back from getChat() /
// GET /api/chats/:id, which is what the composer restores from.
const DRAFT_SNIPPET_CHARS = 400;

const LIST_COLUMNS = `
  project_dir, id, title, created_at, last_opened_at, trace, prompt_size,
  prompt_id, provider_id, model_id, subagent_provider_id, subagent_model_id, working_dir, thinking_level, max_output_tokens,
  substr(draft, 1, ${DRAFT_SNIPPET_CHARS}) AS draft_snippet,
  (draft_attachments IS NOT NULL) AS has_draft_image,
  tools, agent_id, agent_files, skills, auto_retry,
  total_cost, cost_known_count
`;

// rowToChatSummary(row) -> chat list entry.
//
// Same shape as rowToChat() minus the two unbounded columns: `draft` is
// replaced by `draftSnippet` and `hasDraftImage` reports whether an image
// draft exists without transferring it. Anything that needs the whole draft
// must call getChat().
function rowToChatSummary(row) {
  if (!row) return null;
  const chat = rowToChat(Object.assign({}, row, { draft: '', draft_attachments: null }));
  delete chat.draft;
  chat.draftSnippet = typeof row.draft_snippet === 'string' ? row.draft_snippet : '';
  chat.hasDraftImage = row.has_draft_image === 1;
  return chat;
}

function chatToRow(projectDir, chat) {
  return {
    project_dir: projectDir,
    id: chat.id,
    title: chat.title || 'New chat',
    created_at: chat.createdAt || new Date().toISOString(),
    last_opened_at: chat.lastOpenedAt || null,
    trace: chat.trace ? 1 : 0,
    prompt_size: chat.promptSize || 'average',
    prompt_id: chat.promptId || null,
    prompt_snapshot: chat.promptSnapshot ? JSON.stringify(chat.promptSnapshot) : null,
    provider_id: chat.providerId || null,
    model_id: chat.modelId || null,
    subagent_provider_id: chat.subagentProviderId || null,
    subagent_model_id: chat.subagentModelId || null,
    working_dir: chat.workingDir || null,
    thinking_level: chat.thinkingLevel || '',
    max_output_tokens: chat.maxOutputTokens || '',
    draft: chat.draft || '',
    draft_attachments: (chat.draftAttachments === undefined || chat.draftAttachments === null) ? null : JSON.stringify(chat.draftAttachments),
    tools: chat.tools === undefined ? null : JSON.stringify(chat.tools),
    // agent_id is a legacy column from the removed chat-persona design.
    // It stays in the schema for old DBs but is always written as null.
    agent_id: null,
agent_files: chat.agentFiles === undefined ? null : (chat.agentFiles ? 1 : 0),
skills: chat.skills === undefined ? null : (chat.skills ? 1 : 0),
// An empty list is written as NULL so "no per-skill opt-outs" has a
// single representation in the store instead of two.
disabled_skills: (Array.isArray(chat.disabledSkills) && chat.disabledSkills.length)
  ? JSON.stringify(chat.disabledSkills.map((n) => String(n)).filter(Boolean))
  : null,
disabled_agent_files: (Array.isArray(chat.disabledAgentFiles) && chat.disabledAgentFiles.length)
  ? JSON.stringify(chat.disabledAgentFiles.map((n) => String(n)).filter(Boolean))
  : null,
// Same single-representation rule as disabled_skills: "no per-chat
// overrides" is NULL, never "{}".
tool_auth: (chat.toolAuth && typeof chat.toolAuth === 'object' && !Array.isArray(chat.toolAuth) && Object.keys(chat.toolAuth).length)
  ? JSON.stringify(chat.toolAuth)
  : null,
auto_retry: chat.autoRetry === undefined ? 1 : (chat.autoRetry ? 1 : 0),
total_cost: chat.totalCost && typeof chat.totalCost.total === 'number' ? chat.totalCost.total : 0,
    cost_known_count: chat.totalCost && chat.totalCost.known
      ? (Number.isInteger(chat.totalCost.knownCount) ? chat.totalCost.knownCount : 1)
      : 0
  };
}

function rowToMessage(row) {
  if (!row) return null;
  // seq is the row's stable, monotonically increasing position within
  // this (project_dir, chat_id). It is the ONLY identity the client
  // can reliably dedup on: the SQLite backend assigns it at insert
  // (append-only), so a row kept its seq forever. The client merges
  // by seq and never re-adds a row it already holds.
  const msg = { role: row.role, content: row.content, ts: row.ts, seq: row.seq };
  if (row.client_id) msg.clientId = row.client_id;
  if (row.role === 'user' && row.origin) {
    try { msg.origin = JSON.parse(row.origin); } catch { /* ignore */ }
  }
  if (row.role === 'user' && row.attachments) {
    try { msg.attachments = JSON.parse(row.attachments); } catch { /* ignore */ }
  }
  if (row.hooks && (row.role === 'user' || row.role === 'tool')) {
    try { msg.hooks = JSON.parse(row.hooks); } catch { /* ignore */ }
  }
  if (row.role === 'assistant') {
    if (row.reasoning) msg.reasoning = row.reasoning;
    if (row.usage) try { msg.usage = JSON.parse(row.usage); } catch { /* ignore */ }
    if (row.cost) try { msg.cost = JSON.parse(row.cost); } catch { /* ignore */ }
    if (row.streaming_ms != null) msg.streamingMs = row.streaming_ms;
    if (row.model_id) msg.modelId = row.model_id;
  }
  if (row.role === 'tool') {
    if (row.tool_call_id) msg.toolCallId = row.tool_call_id;
    if (row.name) msg.name = row.name;
    if (row.args) try { msg.args = JSON.parse(row.args); } catch { /* ignore */ }
    if (row.ok != null) msg.ok = row.ok === 1;
    if (row.phase) msg.phase = row.phase;
    if (row.round) msg.round = row.round;
  }
  return msg;
}

function messageToRow(projectDir, chatId, seq, msg) {
  return {
    project_dir: projectDir,
    chat_id: chatId,
    seq,
    role: msg.role,
    content: msg.content,
    ts: msg.ts || new Date().toISOString(),
    reasoning: msg.role === 'assistant' ? (msg.reasoning || null) : null,
    // On a tool call: the usage of a round that wrote no text, so has no
    // assistant row of its own. Kept for analysis; its cost is on the final row.
    usage: (msg.role === 'assistant' || msg.role === 'tool') && msg.usage ? JSON.stringify(msg.usage) : null,
    cost: msg.role === 'assistant' && msg.cost ? JSON.stringify(msg.cost) : null,
    streaming_ms: msg.role === 'assistant' && msg.streamingMs != null ? msg.streamingMs : null,
    model_id: (msg.role === 'assistant' || msg.role === 'tool') && msg.modelId ? msg.modelId : null,
    attachments: msg.role === 'user' && msg.attachments ? JSON.stringify(msg.attachments) : null,
    tool_call_id: msg.role === 'tool' && msg.toolCallId ? msg.toolCallId : null,
    name: msg.role === 'tool' && msg.name ? msg.name : null,
    args: msg.role === 'tool' && msg.args ? JSON.stringify(msg.args) : null,
    ok: msg.role === 'tool' && msg.ok != null ? (msg.ok ? 1 : 0) : null,
    phase: msg.role === 'tool' && msg.phase ? msg.phase : null,
    round: msg.role === 'tool' && msg.round ? msg.round : null,
    client_id: typeof msg.clientId === 'string' && msg.clientId ? msg.clientId : null,
    origin: msg.role === 'user' && msg.origin ? JSON.stringify(msg.origin) : null,
    hooks: (msg.role === 'user' || msg.role === 'tool') && msg.hooks ? JSON.stringify(msg.hooks) : null
  };
}

// ---- Chat CRUD ------------------------------------------------------------

// chatFilterSql(options) -> { where, args }: the extra WHERE for a card filter.
// `draft` is a chat with no persisted message but a composer draft (text or a
// picture); `ids` limits the list to those chats (the ones that repeat).
function chatFilterSql(options) {
  if (options.only === 'draft') {
    return {
      where: " AND (draft_attachments IS NOT NULL OR trim(draft) != '')"
        + ' AND NOT EXISTS (SELECT 1 FROM message_store m WHERE m.project_dir = chat_store.project_dir AND m.chat_id = chat_store.id)',
      args: []
    };
  }
  if (options.only === 'ids') {
    const ids = Array.isArray(options.ids) ? options.ids : [];
    if (ids.length === 0) return { where: ' AND 0', args: [] };
    return { where: ' AND id IN (' + ids.map(() => '?').join(',') + ')', args: ids };
  }
  return { where: '', args: [] };
}

function listChats(projectDir, options = {}) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const offset = Number.isInteger(options.offset) && options.offset > 0 ? options.offset : 0;
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 0;
  const order = 'ORDER BY COALESCE(last_opened_at, created_at) DESC, id DESC';
  const f = chatFilterSql(options);
  // List rows are summaries, never the draft bodies: see LIST_COLUMNS.
  const rows = limit > 0
    ? d.prepare(`SELECT ${LIST_COLUMNS} FROM chat_store WHERE project_dir = ?${f.where} ${order} LIMIT ? OFFSET ?`)
      .all(projectDir, ...f.args, limit, offset)
    : d.prepare(`SELECT ${LIST_COLUMNS} FROM chat_store WHERE project_dir = ?${f.where} ${order}`).all(projectDir, ...f.args);
  return rows.map(rowToChatSummary);
}

function countChats(projectDir, options = {}) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const f = chatFilterSql(options);
  const row = d.prepare(`SELECT COUNT(*) AS total FROM chat_store WHERE project_dir = ?${f.where}`).get(projectDir, ...f.args);
  return row ? row.total : 0;
}

// ---- Chat search ----------------------------------------------------------
//
// A project card's magnifier maps its field to GET /api/chats/search, which
// asks this function. Both the chat's own title and the text of a persisted
// message are searchable, and they live in two tables:
//
//   1. the chat's own title or draft (one row per chat, so the chat row is
//      the match);
//   2. the text of a persisted message (many rows per chat, so the match is a
//      message and the result carries the best — lowest — `seq`, which is the
//      first place the term appears in the transcript).
//
// The cost of this feature is the *number of message rows the query reads*,
// because a substring predicate cannot use an index: every candidate row's
// `content` has to be materialized before LIKE can decide. The query shape
// below exists to keep that number as small as the answer allows.
//
//   * The recency index leads. `ORDER BY COALESCE(last_opened_at, created_at)
//     DESC, id DESC` is the same order `listChats` uses, `idx_chat_store_recent`
//     serves it, and `LIMIT` stops the scan once the page is full. The older
//     shape folded every matching message (`GROUP BY chat_id` over
//     message_store) *before* ranking, so a term like "e" read a project's
//     entire transcript — 850 MB, ~3 s on this store — to return the newest
//     twenty chats. A correlated `MIN(seq)` subquery puts the fold after the
//     sort instead, where the LIMIT can cut it off.
//
//   * A candidate whose title or draft already answered is not scanned at all.
//     `match_seq` is only needed when the label will become "message" or the
//     snippet needs a body, and that is exactly when the scan runs. On a real
//     store the title/draft pass answers most terms on its own.
//
// LIKE, not FTS5: a user query is a substring, not a token list. FTS5 *is*
// compiled into the better-sqlite3 prebuilds, and a trigram mirror of
// message_store is attractive here, but it stores roughly 3.4× the text it
// indexes (~2.9 GB for this project's transcript) and takes about a minute to
// build per 150 MB, on a store whose whole value is that the user can commit
// the project and keep their history. See docs/decisions.md §31; the query
// shape above is the upgrade in its place.
//
// `%` and `_` in the query are escaped so a user typing `%` searches for a
// percent sign instead of matching everything (see escapeLike). LIKE is
// case-insensitive for ASCII by default; `COLLATE NOCASE` is not applied
// because the default already is.
//
// The projection is the same summary the chat list uses (rowToChatSummary +
// a bulk message count), so the card renders a search hit exactly like a
// normal row. `snippet` is a bounded window of the matching text and
// `matchField` says whether the hit was the title, the draft, or a message,
// because the card labels and marks them differently.
const SEARCH_SNIPPET_BEFORE = 30;
const SEARCH_SNIPPET_AFTER = 90;
const SEARCH_MAX_LIMIT = 100;

// escapeLike(q) — the query with LIKE's two wildcards neutralized.
//
// `\` is the escape character (declared per statement as `ESCAPE '\'`), so a
// literal backslash has to be doubled first; doing it in the other order
// would re-escape the backslashes this added.
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

// snippetAround(content, query) -> a one-line preview with the hit in place.
//
// Whitespace is collapsed first (a transcript message is often multi-line and
// the card row is a single line), then the match is located in the collapsed
// text. When the hit is deep in a long message the window slides so the match
// stays visible and both ends are marked with an ellipsis.
function snippetAround(content, query) {
  const flat = String(content || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const needle = String(query || '').toLowerCase();
  const at = needle ? flat.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return flat.slice(0, SEARCH_SNIPPET_BEFORE + SEARCH_SNIPPET_AFTER).trim();
  const start = Math.max(0, at - SEARCH_SNIPPET_BEFORE);
  const end = Math.min(flat.length, at + needle.length + SEARCH_SNIPPET_AFTER);
  return (start > 0 ? '…' : '') + flat.slice(start, end).trim() + (end < flat.length ? '…' : '');
}

// SEARCH_CANDIDATES_SQL — one row per candidate chat, in recency order.
//
// The predicate is "title, draft, or some message matched", and the recency
// index drives it, so the LIMIT below can stop the walk as soon as the page is
// full. The message half is an EXISTS, not a GROUP BY: it stops at the first
// matching row of a chat instead of collecting every one of them, and it is a
// separate step from the label/snippet lookup so a title or draft hit never
// pays for it.
//
// One candidate row per chat is guaranteed by the join — the EXISTS cannot
// multiply a chat row, which is what the old UNION ALL + GROUP BY was for.
const SEARCH_CANDIDATES_SQL = `
  SELECT ${LIST_COLUMNS},
         (c.title LIKE @like ESCAPE '\\') AS title_hit,
         (c.draft LIKE @like ESCAPE '\\') AS draft_hit
  FROM chat_store c
  WHERE c.project_dir = @dir
    AND (c.title LIKE @like ESCAPE '\\'
         OR c.draft LIKE @like ESCAPE '\\'
         OR EXISTS (
              SELECT 1 FROM message_store msg
              WHERE msg.project_dir = c.project_dir AND msg.chat_id = c.id
                AND msg.content LIKE @like ESCAPE '\\'
            ))
  ORDER BY COALESCE(c.last_opened_at, c.created_at) DESC, c.id DESC
  LIMIT @limit
`;

// SEARCH_MATCH_SEQ_SQL — the first matching message of one chat.
//
// `MIN(seq)` over just this chat's rows: the primary key is
// (project_dir, chat_id, seq), so the walk is already in seq order and the
// aggregate is an early exit rather than a fold of the whole transcript.
// Run only for a row that is neither a title nor a draft hit, and only when
// its `matchField` is decided — see searchChats.
const SEARCH_MATCH_SEQ_SQL = `
  SELECT MIN(seq) AS match_seq FROM message_store
  WHERE project_dir = @dir AND chat_id = @chat AND content LIKE @like ESCAPE '\\'
`;

// The head of a draft is enough to build a snippet, and reading the whole
// column for a row that matched only on its draft would ship megabytes when
// the draft holds an image (see the LIST_COLUMNS note). The bound matches the
// 240-char snippet cap plus the window the snippet slides over.
const DRAFT_SNIPPET_SQL = 'SELECT substr(draft, 1, ?) AS head FROM chat_store WHERE project_dir = ? AND id = ?';

// searchChats(projectDir, query, options) -> [{ ...chatSummary, matchField, snippet }]
//
// Ordered by recency, exactly like listChats, so a search result sits where the
// user expects the chat to be. A title hit and a message hit on the same chat
// are one row: `matchField` says "title" when the title matched, then "message",
// then "draft" — title wins because it is what the row already shows.
//
// The query itself lives in src/chat-search.js, which owns the trigram index
// that keeps it from reading the whole transcript. This function is the seam:
// it hands over the chat-list projection and the row mapper, so a result row is
// built by the same code a list row is and the module never keeps a second copy
// of the summary shape.
//
// The index is optional. src/chat-search.js answers from the plain query when
// the database has no index, when the term has no usable trigram (`ab`, a
// non-ASCII one), or when the term is too common for the index to pay — so this
// stays correct on a store that never opted in, and on a store that has only
// been partly backfilled.
function searchChats(projectDir, query, options = {}) {
  ensureTables();
  // Creating the index is schema work only (no rows are read, so it is
  // milliseconds even on a 400k-row store); the rows that predate it are covered
  // by the plain half of the query, and `chatSearch.backfill()` can drain them
  // later in bounded chunks.
  chatSearch.ensureSearchTables(require('./settings.js').getDb());
  return chatSearch.searchChats(require('./settings.js').getDb(), projectDir, query, options, {
    listColumns: LIST_COLUMNS,
    rowToChatSummary,
    snippetAround
  });
}

function getChat(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const row = d.prepare(
    'SELECT * FROM chat_store WHERE project_dir = ? AND id = ?'
  ).get(projectDir, chatId);
  return rowToChat(row);
}

function createChat(projectDir, chat) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const row = chatToRow(projectDir, chat);
  d.prepare(`
INSERT INTO chat_store (project_dir, id, title, created_at, last_opened_at,
trace, prompt_size, prompt_id, prompt_snapshot, provider_id, model_id, subagent_provider_id, subagent_model_id, working_dir, thinking_level, max_output_tokens, draft, draft_attachments, tools,
agent_id, agent_files, disabled_agent_files, skills, disabled_skills, tool_auth, auto_retry, total_cost, cost_known_count)
VALUES (@project_dir, @id, @title, @created_at, @last_opened_at,
@trace, @prompt_size, @prompt_id, @prompt_snapshot, @provider_id, @model_id, @subagent_provider_id, @subagent_model_id, @working_dir, @thinking_level, @max_output_tokens, @draft, @draft_attachments, @tools,
@agent_id, @agent_files, @disabled_agent_files, @skills, @disabled_skills, @tool_auth, @auto_retry, @total_cost, @cost_known_count)
`).run(row);
  return rowToChat(d.prepare(
    'SELECT * FROM chat_store WHERE project_dir = ? AND id = ?'
  ).get(projectDir, chat.id));
}

function updateChat(projectDir, chatId, patch) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const existing = d.prepare(
    'SELECT * FROM chat_store WHERE project_dir = ? AND id = ?'
  ).get(projectDir, chatId);
  if (!existing) return null;

  const merged = Object.assign({}, rowToChat(existing), patch);
  const row = chatToRow(projectDir, merged);
d.prepare(`
UPDATE chat_store SET
title = @title, last_opened_at = @last_opened_at,
trace = @trace, prompt_size = @prompt_size,
prompt_id = @prompt_id, prompt_snapshot = @prompt_snapshot,
provider_id = @provider_id,
model_id = @model_id, subagent_provider_id = @subagent_provider_id,
subagent_model_id = @subagent_model_id, working_dir = @working_dir, thinking_level = @thinking_level,
max_output_tokens = @max_output_tokens,
draft = @draft, draft_attachments = @draft_attachments, tools = @tools,
agent_id = @agent_id, agent_files = @agent_files,
disabled_agent_files = @disabled_agent_files,
skills = @skills, disabled_skills = @disabled_skills,
tool_auth = @tool_auth,
auto_retry = @auto_retry, total_cost = @total_cost,
cost_known_count = @cost_known_count
WHERE project_dir = @project_dir AND id = @id
`).run(row);
  return rowToChat(d.prepare(
    'SELECT * FROM chat_store WHERE project_dir = ? AND id = ?'
  ).get(projectDir, chatId));
}

function deleteChat(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const previous = readChatCostRow(d, projectDir, chatId);
  const tx = d.transaction(() => {
    const info = d.prepare(
      'DELETE FROM chat_store WHERE project_dir = ? AND id = ?'
    ).run(projectDir, chatId);
    d.prepare(
    'DELETE FROM message_store WHERE project_dir = ? AND chat_id = ?'
    ).run(projectDir, chatId);
    subagentChatStore.deleteSubagentChats(d, projectDir, chatId);
    // Rows go with the chat; a chat's folder, if any, once this has committed.
    try { require('./artifactStores.js').dbStore.removeChat(projectDir, chatId); } catch { /* an unusable key holds no rows */ }
    if (info.changes > 0 && (previous.total || previous.knownCount)) {
      require('./projects.js').adjustProjectTotalCost(projectDir, -previous.total, -previous.knownCount);
    }
    return info.changes > 0;
  });
  const removed = tx();
  try { require('./artifactStores.js').fileStore.removeChat(projectDir, chatId); } catch { /* no folder to remove */ }
  return removed;
}

// ---- Message CRUD ---------------------------------------------------------

function knownCostDelta(msg) {
  if (!msg || msg.role !== 'assistant' || !msg.cost || msg.cost.known !== true) return null;
  const total = msg.cost.total;
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return null;
  return total;
}

function readChatCostRow(d, projectDir, chatId) {
  const row = d.prepare(
    'SELECT total_cost, cost_known_count FROM chat_store WHERE project_dir = ? AND id = ?'
  ).get(projectDir, chatId);
  return {
    total: row && typeof row.total_cost === 'number' ? row.total_cost : 0,
    knownCount: row && typeof row.cost_known_count === 'number' ? row.cost_known_count : 0
  };
}

function listMessages(projectDir, chatId) {
ensureTables();
const d = require('./settings.js').getDb();
const rows = d.prepare(
'SELECT * FROM message_store WHERE project_dir = ? AND chat_id = ? ORDER BY seq ASC'
).all(projectDir, chatId);
return rows.map(rowToMessage);
}

// listMessagesFromSeq(projectDir, chatId, fromSeq) -> Array<Message>
//
// Append-only tail fetch: returns only rows with seq >= fromSeq in
// chronological order, avoiding a full-transcript read on tail sync.
function listMessagesFromSeq(projectDir, chatId, fromSeq) {
ensureTables();
const d = require('./settings.js').getDb();
const start = Number.isInteger(fromSeq) && fromSeq >= 0 ? fromSeq : 0;
const rows = d.prepare(
'SELECT * FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq >= ? ORDER BY seq ASC'
).all(projectDir, chatId, start);
return rows.map(rowToMessage);
}
// getMessageBySeq(projectDir, chatId, seq) -> Message | null
function getMessageBySeq(projectDir, chatId, seq) {
ensureTables();
if (!Number.isSafeInteger(seq) || seq < 0) return null;
const d = require('./settings.js').getDb();
const row = d.prepare(
'SELECT * FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = ? LIMIT 1'
).get(projectDir, chatId, seq);
return row ? rowToMessage(row) : null;
}

// listMessagesWindow(projectDir, chatId, opts) -> Array<Message>
//
// Windowed backward fetch for chat pagination. Returns the `limit`
// messages at or just BELOW `beforeSeq` in chronological order. Used
// by the transcript's scroll-up loader so opening a long chat only
// transfers the newest page; older pages are fetched on demand as the
// user scrolls up. The `seq` is the stable, monotonic per-chat row id —
// the same identity the tail sync uses — so the window and the
// append-only tail never disagree.
//
// opts = { limit, beforeSeq }  (limit defaults to 100; beforeSeq is the
// exclusive upper bound, defaulting to "everything")
function listMessagesWindow(projectDir, chatId, opts) {
ensureTables();
const d = require('./settings.js').getDb();
const limitRaw = Number.isInteger(opts && opts.limit) && (opts.limit > 0) ? opts.limit : 100;
const beforeSeq = Number.isInteger(opts && opts.beforeSeq) && opts.beforeSeq >= 0 ? opts.beforeSeq : Infinity;
// Fetch `limit` rows strictly below beforeSeq, ordered newest-last in
// SQL then reversed so the returned array runs oldest -> newest within
// the window. Without a beforeSeq (the first page) we want the newest
// rows overall: ORDER BY seq DESC LIMIT n.
const rows = d.prepare(
'SELECT * FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?'
).all(projectDir, chatId, beforeSeq, limitRaw);
rows.reverse();
return rows.map(rowToMessage);
}

// ---- Agent rows (agent network dock) --------------------------------------
//
// The rows the agent network dock is built from, below `beforeSeq`: every
// subagent tool row, plus each user row reduced to its role and seq (the
// dock only needs where turns start). A chat opens on its newest page, so
// without these an idle chat whose delegations are older than that page
// shows no network at all.
//
// This is a PROJECTION, not the transcript. The dock draws a graph — who
// delegated to whom, whether it finished, the one line it returned — so
// frontend/src/components/chat/agentNetwork.js (ingestMessages /
// noteToolResult) reads only a handful of fields out of a result. A settled
// `subagent` row, though, stores its child's whole conversation under
// `result.chat`: one real row in this store is 34.5 MB. Shipping those bodies
// for every delegation below the page made this the heaviest request a long
// chat makes on open (45 MB and 300 ms for a single chat) for bytes the dock
// parses and discards. Two bounds keep it proportional to the graph:
//
//   - AGENT_ROW_LIMIT rows, the NEWEST below `beforeSeq` (the ones next to
//     what is on screen are the ones that connect to it), and the response
//     reports `truncated` when older rows exist;
//   - `content` verbatim only while it is small (AGENT_ROW_CONTENT_CHARS).
//     A bigger one is replaced by a compact JSON object holding just the
//     fields the dock reads, so every node, status and summary survives and
//     only the body stays in SQLite. That body is still in the transcript
//     itself once the user scrolls the row in.
const AGENT_ROW_LIMIT = 500;
const AGENT_ROW_CONTENT_CHARS = 32 * 1024;
// Caps inside the compact projection, applied to the fields that can be
// arbitrarily long on an otherwise reasonable row.
const AGENT_ROW_TEXT_CHARS = 8 * 1024;
const AGENT_ROW_RUNS = 20;
const AGENT_ROW_RUN_TEXT_CHARS = 2 * 1024;
const AGENT_ROW_LINES = 40;
const AGENT_ROW_LINE_CHARS = 500;

function trimText(value, max) {
  const s = typeof value === 'string' ? value : '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// boundedLines(lines, pick) -> the dock's tail of a `lines` array, each entry
// clipped. Pure so both the SQL value and the parsed fallback agree.
function boundedLines(lines) {
  if (!Array.isArray(lines)) return undefined;
  return lines.slice(-AGENT_ROW_LINES).map((line) => {
    if (typeof line === 'string') return trimText(line, AGENT_ROW_LINE_CHARS);
    if (!line || typeof line !== 'object') return line;
    const next = { ...line };
    for (const key of ['text', 'message', 'line']) {
      if (next[key] !== undefined) next[key] = trimText(next[key], AGENT_ROW_LINE_CHARS);
    }
    return next;
  });
}

// compactAgentResult(raw) -> JSON string | null
//
// Fallback projection for a row whose body SQLite could not decompose (not
// JSON, or a shape json_extract declined): the head of the body, bounded. The
// dock parses a non-JSON result to `{}` anyway, so the head of one must not be
// passed off as JSON — it returns null and the caller omits the body.
function compactAgentResult(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const out = {};
  for (const key of ['ok', 'agent', 'name', 'memberId', 'groupId', 'callId', 'state', 'background', 'backgroundPending', 'reasoning']) {
    if (parsed[key] !== undefined && parsed[key] !== null) out[key] = parsed[key];
  }
  if (parsed.model && typeof parsed.model === 'object') {
    out.model = { id: parsed.model.id, label: parsed.model.label };
  }
  if (parsed.background === undefined && parsed.backgroundPending === true) out.background = true;
  if (parsed.text !== undefined) out.text = trimText(parsed.text, AGENT_ROW_TEXT_CHARS);
  if (parsed.error !== undefined) {
    out.error = typeof parsed.error === 'string' ? trimText(parsed.error, AGENT_ROW_TEXT_CHARS) : parsed.error;
  }
  if (Array.isArray(parsed.runs)) {
    out.runs = parsed.runs.slice(0, AGENT_ROW_RUNS).map((run) => {
      if (!run || typeof run !== 'object') return run;
      const row = { ...run };
      if (row.text !== undefined) row.text = trimText(row.text, AGENT_ROW_RUN_TEXT_CHARS);
      const lines = boundedLines(row.lines);
      if (lines) row.lines = lines;
      return row;
    });
  }
  const lines = boundedLines(parsed.lines);
  if (lines) out.lines = lines;
  // `chat` is the child's whole conversation — the field that made these rows
  // megabytes. Its own delegations come from the child's own rows when the
  // transcript is paged in, so the projection loses structure only for rows
  // that were never loaded at all.
  out.dockProjection = true;
  return JSON.stringify(out);
}

// A row's result, projected down to what the dock reads — built from SQL
// columns, never from the body. Reading the body into Node to JSON.parse and
// re-serialize it cost ~430 ms of blocking work on a chat with a 34 MB
// subagent row, on every open; json_extract pulls the handful of scalars it
// actually needs in a fraction of that, and `chat` is never materialized.
//
// `json_valid()` guards each extract because json_extract THROWS on a body
// that is not JSON ("malformed JSON" aborts the whole statement) — a plain
// text tool result is normal. A cheaper first-byte test looked tempting, but
// the string is still materialized before a byte is read; json_valid parses
// once and the extracts then reuse that parse, so it is both the safe and the
// faster guard. Both are slow-path only: they run for the rows whose body was
// too big to send verbatim (see listAgentRowsPage), which is a handful per
// chat.
const AGENT_RESULT_SQL = [
  ['ok', '$.ok'],
  ['text', '$.text'],
  ['error', '$.error'],
  ['agent', '$.agent'],
  ['name', '$.name'],
  ['member_id', '$.memberId'],
  ['group_id', '$.groupId'],
  ['call_id', '$.callId'],
  ['state', '$.state'],
  ['background', '$.background'],
  ['background_pending', '$.backgroundPending'],
  ['model_id', '$.model.id'],
  ['model_label', '$.model.label'],
  ['runs', '$.runs'],
  ['lines', '$.lines']
].map(([alias, path]) => 'CASE WHEN LENGTH(content) > ' + AGENT_ROW_CONTENT_CHARS + ' AND json_valid(content) THEN json_extract(content, \'' + path + '\') END AS r_' + alias).join(',\n  ');

// projectAgentResult(row) -> JSON string | null
//
// The dock-shaped result for a projected row. `runCount` and `lineCount` say
// whether an extract was capped, so the dock does not receive an unbounded
// array. Null when the row carried no usable JSON body.
function projectAgentResult(row) {
  const out = {};
  const scalar = {
    ok: row.r_ok,
    agent: row.r_agent,
    name: row.r_name,
    memberId: row.r_member_id,
    groupId: row.r_group_id,
    callId: row.r_call_id,
    state: row.r_state,
    background: row.r_background,
    backgroundPending: row.r_background_pending
  };
  let any = false;
  for (const [key, value] of Object.entries(scalar)) {
    if (value === undefined || value === null) continue;
    // json_extract returns 1/0 for a JSON boolean.
    out[key] = typeof value === 'number' ? value !== 0 : value;
    any = true;
  }
  const text = trimText(row.r_text, AGENT_ROW_TEXT_CHARS);
  if (text) { out.text = text; any = true; }
  if (row.r_error !== undefined && row.r_error !== null) {
    out.error = typeof row.r_error === 'string' ? trimText(row.r_error, AGENT_ROW_TEXT_CHARS) : row.r_error;
    any = true;
  }
  if (row.r_model_id) { out.model = { id: row.r_model_id }; any = true; }
  else if (row.r_model_label) { out.model = { label: row.r_model_label }; any = true; }
  if (out.background === undefined && out.backgroundPending === true) out.background = true;
  if (typeof row.r_runs === 'string') {
    try {
      const runs = JSON.parse(row.r_runs);
      if (Array.isArray(runs)) {
        out.runs = runs.slice(0, AGENT_ROW_RUNS).map((run) => {
          if (!run || typeof run !== 'object') return run;
          const next = { ...run };
          if (next.text !== undefined) next.text = trimText(next.text, AGENT_ROW_RUN_TEXT_CHARS);
          const lines = boundedLines(next.lines);
          if (lines) next.lines = lines;
          return next;
        });
        if (runs.length > AGENT_ROW_RUNS) out.runsTruncated = runs.length;
        any = true;
      }
    } catch { /* an unreadable runs array is simply absent */ }
  }
  if (typeof row.r_lines === 'string') {
    try {
      const lines = JSON.parse(row.r_lines);
      const bounded = boundedLines(lines);
      if (bounded) {
        out.lines = bounded;
        if (lines.length > AGENT_ROW_LINES) out.linesTruncated = lines.length;
        any = true;
      }
    } catch { /* an unreadable lines array is simply absent */ }
  }
  if (!any) return null;
  out.dockProjection = true;
  return JSON.stringify(out);
}

// listAgentRowsPage(projectDir, chatId, beforeSeq) -> { rows, truncated }
//
// See the projection note above. `truncated` says older agent rows exist that
// this page did not include.
function listAgentRowsPage(projectDir, chatId, beforeSeq) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const before = Number.isInteger(beforeSeq) && beforeSeq >= 0 ? beforeSeq : Infinity;
  // Newest first, so the rows next to the page on screen are the ones kept
  // when a chat has more delegations than one response carries. `content` is
  // returned only for a small body; a large one contributes its length and
  // the sql_extract columns below, so the body never enters Node.
  const picked = d.prepare(`
    SELECT seq, role, ts, tool_call_id, name, args, ok, phase, round, client_id, hooks,
           LENGTH(content) AS content_len,
           CASE WHEN LENGTH(content) <= ${AGENT_ROW_CONTENT_CHARS} THEN content END AS content,
           ${AGENT_RESULT_SQL}
    FROM message_store
    WHERE project_dir = ? AND chat_id = ? AND seq < ? AND role = 'tool'
      AND (name LIKE 'subagent%' OR name LIKE 'functions.subagent%')
    ORDER BY seq DESC LIMIT ?
  `).all(projectDir, chatId, before, AGENT_ROW_LIMIT + 1);
  const truncated = picked.length > AGENT_ROW_LIMIT;
  const rows = (truncated ? picked.slice(0, AGENT_ROW_LIMIT) : picked).reverse();
  if (!rows.length) return { rows: [], truncated: false };
  const users = d.prepare(
    "SELECT seq FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq < ? AND role = 'user' ORDER BY seq"
  ).all(projectDir, chatId, before);
  const out = rows.map((row) => {
    const msg = rowToMessage(row);
    if (typeof row.content === 'string') return msg;
    // Too big to send verbatim: the dock sees its shape instead of its body.
    const projected = projectAgentResult(row);
    msg.content = projected === null ? '' : projected;
    msg.contentChars = row.content_len;
    if (projected === null) msg.contentOmitted = true;
    return msg;
  }).concat(users.map((u) => ({ role: 'user', seq: u.seq })));
  out.sort((a, b) => a.seq - b.seq);
  return { rows: out, truncated };
}

// listAgentRows(...) -> Array<Message>  (the page's `rows`)
function listAgentRows(projectDir, chatId, beforeSeq) {
  return listAgentRowsPage(projectDir, chatId, beforeSeq).rows;
}

function appendMessage(projectDir, chatId, msg) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const maxSeq = d.prepare(
    'SELECT COALESCE(MAX(seq), -1) AS max_seq FROM message_store WHERE project_dir = ? AND chat_id = ?'
  ).get(projectDir, chatId);
  const seq = (maxSeq ? maxSeq.max_seq : -1) + 1;
  // clientId must be unique within a chat: the UI keys rows by it. A retry
  // can re-send the id of a user row the server already saved (the failure
  // raced the save), so a taken id is swapped for a fresh one instead of
  // producing two rows under one identity.
  if (msg.clientId) {
    const taken = d.prepare(
      'SELECT 1 FROM message_store WHERE project_dir = ? AND chat_id = ? AND client_id = ? LIMIT 1'
    ).get(projectDir, chatId, msg.clientId);
    if (taken) msg = Object.assign({}, msg, { clientId: require('./messages.js').newClientId('r') });
  }
  const row = messageToRow(projectDir, chatId, seq, msg);
  const extractedChat = (row.role === 'tool' && typeof row.name === 'string' &&
    (row.name === 'subagent' || row.name === 'functions.subagent'))
    ? subagentChatStore.extractSubagentChat(row.content)
    : null;
  if (extractedChat) row.content = extractedChat.strippedContent;
  const costDelta = knownCostDelta(msg);
  const tx = d.transaction(() => {
    if (extractedChat) {
      subagentChatStore.saveSubagentChat(d, projectDir, chatId, seq, extractedChat.chatJson);
    }
    d.prepare(`
      INSERT INTO message_store (project_dir, chat_id, seq, role, content, ts,
        reasoning, usage, cost, streaming_ms, model_id, attachments,
        tool_call_id, name, args, ok, phase, round, client_id, origin, hooks)
      VALUES (@project_dir, @chat_id, @seq, @role, @content, @ts,
        @reasoning, @usage, @cost, @streaming_ms, @model_id, @attachments,
        @tool_call_id, @name, @args, @ok, @phase, @round, @client_id, @origin, @hooks)
    `).run(row);
    if (costDelta !== null) {
      const updated = d.prepare(`
        UPDATE chat_store
        SET total_cost = total_cost + ?, cost_known_count = cost_known_count + 1
        WHERE project_dir = ? AND id = ?
      `).run(costDelta, projectDir, chatId);
      if (updated.changes !== 1) throw new Error('Chat not found while adding message cost');
      require('./projects.js').adjustProjectTotalCost(projectDir, costDelta, 1);
    }
  });
  tx();
  // Tell open pages (src/app-events.js): this is the one place every writer
  // (a turn, a background subagent, a hook, the CLI) goes through.
  require('./app-events.js').chatRowsChanged(projectDir, chatId);
  return rowToMessage(row);
}

// listWire(projectDir, chatId) -> Map<seq, object>: the stored provider-side
// form of rows that need one (see the `wire` column).
function listWire(projectDir, chatId) {
  ensureTables();
  const out = new Map();
  const rows = require('./settings.js').getDb().prepare(
    'SELECT seq, wire FROM message_store WHERE project_dir = ? AND chat_id = ? AND wire IS NOT NULL'
  ).all(projectDir, chatId);
  for (const row of rows) {
    try { out.set(row.seq, JSON.parse(row.wire)); } catch { /* unreadable: plain replay */ }
  }
  return out;
}

// saveWire(projectDir, chatId, entries) — entries: iterable of [seq, object|null].
function saveWire(projectDir, chatId, entries) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const update = d.prepare('UPDATE message_store SET wire = ? WHERE project_dir = ? AND chat_id = ? AND seq = ?');
  d.transaction(() => {
    for (const [seq, wire] of entries) update.run(wire ? JSON.stringify(wire) : null, projectDir, chatId, seq);
  })();
}

function replaceMessages(projectDir, chatId, list) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const previous = readChatCostRow(d, projectDir, chatId);
  let nextTotal = 0;
  let nextKnownCount = 0;
  for (const msg of list) {
    const cost = knownCostDelta(msg);
    if (cost !== null) {
      nextTotal += cost;
      nextKnownCount++;
    }
  }
  const totalDelta = nextTotal - previous.total;
  const knownCountDelta = nextKnownCount - previous.knownCount;
  const tx = d.transaction(() => {
    // Match by original identity, never by the replacement list position.
    const originals = new Map(d.prepare(`SELECT * FROM message_store
      WHERE project_dir = ? AND chat_id = ? AND wire IS NOT NULL`)
      .all(projectDir, chatId).map(row => [row.seq, row]));
    d.prepare('DELETE FROM message_store WHERE project_dir = ? AND chat_id = ?').run(projectDir, chatId);
    subagentChatStore.deleteSubagentChats(d, projectDir, chatId);
    const insert = d.prepare(`
      INSERT INTO message_store (project_dir, chat_id, seq, role, content, ts,
        reasoning, usage, cost, streaming_ms, model_id, attachments,
        tool_call_id, name, args, ok, phase, round, client_id, origin, hooks, wire)
      VALUES (@project_dir, @chat_id, @seq, @role, @content, @ts,
        @reasoning, @usage, @cost, @streaming_ms, @model_id, @attachments,
        @tool_call_id, @name, @args, @ok, @phase, @round, @client_id, @origin, @hooks, @wire)
      `);
      for (let i = 0; i < list.length; i++) {
      const r = messageToRow(projectDir, chatId, i, list[i]);
      const ex = (r.role === 'tool' && typeof r.name === 'string' &&
        (r.name === 'subagent' || r.name === 'functions.subagent'))
        ? subagentChatStore.extractSubagentChat(r.content)
        : null;
      if (ex) {
        subagentChatStore.saveSubagentChat(d, projectDir, chatId, i, ex.chatJson);
        r.content = ex.strippedContent;
      }
      const old = originals.get(list[i].seq);
      r.wire = old && Object.keys(r).every(key => key === 'seq' || r[key] === old[key])
        ? old.wire : null;
      if (old) originals.delete(old.seq);
      insert.run(r);
      }
      d.prepare(`
      UPDATE chat_store SET total_cost = ?, cost_known_count = ?
      WHERE project_dir = ? AND id = ?
    `).run(nextTotal, nextKnownCount, projectDir, chatId);
    if (totalDelta || knownCountDelta) {
      require('./projects.js').adjustProjectTotalCost(projectDir, totalDelta, knownCountDelta);
    }
  });
  tx();
  require('./app-events.js').chatRowsChanged(projectDir, chatId);
  return listMessages(projectDir, chatId);
}

function clearMessages(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const previous = readChatCostRow(d, projectDir, chatId);
  const tx = d.transaction(() => {
    const info = d.prepare(
      'DELETE FROM message_store WHERE project_dir = ? AND chat_id = ?'
    ).run(projectDir, chatId);
    d.prepare(`
      UPDATE chat_store SET total_cost = 0, cost_known_count = 0
      WHERE project_dir = ? AND id = ?
    `).run(projectDir, chatId);
    if (previous.total || previous.knownCount) {
      require('./projects.js').adjustProjectTotalCost(projectDir, -previous.total, -previous.knownCount);
    }
    return info.changes;
  });
  const changes = tx();
  require('./app-events.js').chatRowsChanged(projectDir, chatId);
  return changes;
}

function getMessageCount(projectDir, chatId) {
ensureTables();
const d = require('./settings.js').getDb();
const row = d.prepare(
'SELECT COUNT(*) AS count FROM message_store WHERE project_dir = ? AND chat_id = ?'
).get(projectDir, chatId);
return row ? row.count : 0;
}
// projectMessageCounts(projectDir, chatIds) -> { [chatId]: count }
//
// Bulk row count for a set of chats in one indexed GROUP BY (the chat list
// renders 30–100 rows at a time, so a per-chat COUNT would be too many
// queries). The count is what the project card uses to flag "draft-only"
// chats — those with zero persisted messages. Rides the
// (project_dir, chat_id, seq) index, so it never scans a transcript.
function projectMessageCounts(projectDir, chatIds) {
ensureTables();
const d = require('./settings.js').getDb();
const ids = Array.isArray(chatIds)
? [...new Set(chatIds.filter((id) => typeof id === 'string' && id))]
: null;
if (ids && ids.length === 0) return {};
const idFilter = ids ? ' AND chat_id IN (' + ids.map(() => '?').join(',') + ')' : '';
const rows = d.prepare(
'SELECT chat_id, COUNT(*) AS count FROM message_store WHERE project_dir = ?' + idFilter + ' GROUP BY chat_id'
).all(projectDir, ...(ids || []));
const out = {};
for (const r of rows) out[r.chat_id] = r.count;
return out;
}

// messageCursorDb(projectDir, chatId) -> { nextSeq }
//
// Cheap append-only recovery cursor: the next persisted seq for this
// chat. Derive it from MAX(seq)+1 rather than COUNT(*) so the cursor
// stays monotonic even if seq ever becomes non-contiguous (e.g. a
// future delete/reinsert path); the client treats `nextSeq` as a seq
// cursor, not a row count.
function messageCursorDb(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const row = d.prepare(
    'SELECT COALESCE(MAX(seq), -1) + 1 AS nextSeq FROM message_store WHERE project_dir = ? AND chat_id = ?'
  ).get(projectDir, chatId);
  return { nextSeq: row && typeof row.nextSeq === 'number' ? row.nextSeq : 0 };
}

// ---- Cost aggregation (SQL, no full-transcript reads) ---------------------

// One aggregate row per selected chat (or every project chat when no IDs
// are supplied): the known assistant-turn cost total and whether any known
// cost exists. Matches the JS loop in chats.chatTotalCost exactly
// (cost.known === true && total >= 0), but uses one indexed aggregate instead
// of one full listMessages call per chat.
// json_extract is a SQLite JSON1 builtin — present in every Node.js
// better-sqlite3 build (verified).
function projectCostTotals(projectDir, chatIds) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const ids = Array.isArray(chatIds)
    ? [...new Set(chatIds.filter((id) => typeof id === 'string' && id))]
    : null;
  if (ids && ids.length === 0) return {};
  const idFilter = ids ? ` AND chat_id IN (${ids.map(() => '?').join(',')})` : '';
  const rows = d.prepare(`
    SELECT chat_id,
           SUM(CASE WHEN json_extract(cost, '$.known') = 1
                     AND CAST(json_extract(cost, '$.total') AS REAL) >= 0
                    THEN CAST(json_extract(cost, '$.total') AS REAL) ELSE 0 END) AS total,
MAX(CASE WHEN json_extract(cost, '$.known') = 1
AND CAST(json_extract(cost, '$.total') AS REAL) >= 0
THEN 1 ELSE 0 END) AS known,
SUM(CASE WHEN json_extract(cost, '$.known') = 1
AND CAST(json_extract(cost, '$.total') AS REAL) >= 0
THEN 1 ELSE 0 END) AS known_count
    FROM message_store
    WHERE project_dir = ?
      AND role = 'assistant'
      AND cost IS NOT NULL${idFilter}
    GROUP BY chat_id
  `).all(projectDir, ...(ids || []));
  const out = {};
  for (const r of rows) {
    out[r.chat_id] = {
      total: typeof r.total === 'number' ? r.total : 0,
      known: r.known === 1,
      knownCount: typeof r.known_count === 'number' ? r.known_count : 0
    };
  }
  return out;
}

function chatTotalCostDb(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const row = d.prepare(`
    SELECT COALESCE(SUM(CASE WHEN role = 'assistant'
                   AND cost IS NOT NULL
                   AND json_extract(cost, '$.known') = 1
                   AND CAST(json_extract(cost, '$.total') AS REAL) >= 0
                  THEN CAST(json_extract(cost, '$.total') AS REAL) ELSE 0 END), 0) AS total,
           MAX(CASE WHEN role = 'assistant'
                   AND cost IS NOT NULL
                   AND json_extract(cost, '$.known') = 1
                   AND CAST(json_extract(cost, '$.total') AS REAL) >= 0
                  THEN 1 ELSE 0 END) AS known
    FROM message_store
    WHERE project_dir = ? AND chat_id = ?
  `).get(projectDir, chatId);
  return {
    total: typeof row.total === 'number' ? row.total : 0,
    known: row.known === 1
  };
}

// addChatCost(projectDir, chatId, amount) -> { total, known, currency, knownCount } | null
//
// Attribute one *known* priced run to a chat's persisted total without writing
// a message row. This is the second writer of `total_cost` /
// `cost_known_count` (appendMessage is the first) and it exists because
// dictation is billed work that is not a chat turn: the transcription's cost
// belongs in the chat and project totals, but no assistant message carries it
// (docs/features/dictation.md).
//
// The chat row and the registered project's total move together, in one
// transaction, exactly like the message path — the two must never disagree.
// Returns null when the chat does not exist, so a caller that has already
// performed (and billed) the upstream call can ignore attribution instead of
// failing the run.
function addChatCost(projectDir, chatId, amount) {
  const delta = Number(amount);
  if (!projectDir || !chatId || !Number.isFinite(delta) || delta < 0) return null;
  ensureTables();
  const d = require('./settings.js').getDb();
  let updated = false;
  const tx = d.transaction(() => {
    const info = d.prepare(`
      UPDATE chat_store
      SET total_cost = total_cost + ?, cost_known_count = cost_known_count + 1
      WHERE project_dir = ? AND id = ?
    `).run(delta, projectDir, chatId);
    if (info.changes !== 1) return;
    require('./projects.js').adjustProjectTotalCost(projectDir, delta, 1);
    updated = true;
  });
  tx();
  if (!updated) return null;
  require('./app-events.js').chatCostChanged(projectDir, chatId);
  const row = readChatCostRow(d, projectDir, chatId);
  return {
    total: row.total,
    known: row.knownCount > 0,
    currency: 'USD',
    knownCount: row.knownCount
  };
}

// ---- Import from JSON files ------------------------------------------------
//
// Legacy one-shot import from `.mouaif.messages.*.json` transcripts and the
// old `<projectDir>/.mouaif.json` `chats` array. Kept so users who ran the
// earlier file-based storage can migrate that history into the DB; it is
// no longer an active backend and the import migration is retired.

function importFromJson(projectDir, opts) {
  ensureTables();
  const settings = require('./settings.js');
  const d = settings.getDb();
  const chatsFile = settings.getProjectPath(projectDir);
  const imported = { chats: 0, messages: 0, skipped: 0, errors: [] };
  let project;
  try {
    project = settings.readProjectJson(chatsFile);
    if (!project || typeof project !== 'object' || Array.isArray(project) ||
        (project.chats !== undefined && !Array.isArray(project.chats))) {
      throw new Error('Expected a project object with an optional chats array');
    }
  } catch (e) {
    imported.errors.push('Failed to read ' + chatsFile + ': ' + e.message);
    return imported;
  }

  // Keep the prefix check and write under the same lock. Never rewrite a
  // recovered prefix: it can carry newer wire data or child transcripts.
  const commit = d.transaction((chat, source, list) => {
    const exists = !!getChat(projectDir, chat.id);
    if (exists && !opts?.skipExisting) throw new Error('Already exists; retry with --skip-existing');
    const count = getMessageCount(projectDir, chat.id);
    if (!exists && count) throw new Error('Existing messages have no chat metadata');
    if (exists && count >= list.length) return { created: false, added: 0 };
    if (!exists) createChat(projectDir, { ...chat, totalCost: null });
    if (!count) {
      if (list.length) replaceMessages(projectDir, chat.id, list);
    } else {
      const rows = d.prepare('SELECT * FROM message_store WHERE project_dir = ? AND chat_id = ? ORDER BY seq').all(projectDir, chat.id);
      for (const [i, row] of rows.entries()) {
        const expected = messageToRow(projectDir, chat.id, row.seq, list[i]);
        // Legacy rows without timestamps got the import time on first read.
        if (!source[i].ts) expected.ts = row.ts;
        if (expected.role === 'tool' && ['subagent', 'functions.subagent'].includes(expected.name)) {
          const child = subagentChatStore.extractSubagentChat(expected.content);
          if (child && isDeepStrictEqual(JSON.parse(child.chatJson), subagentChatStore.getSubagentChat(d, projectDir, chat.id, row.seq))) {
            expected.content = child.strippedContent;
          }
        }
        if (Object.keys(expected).some(key => expected[key] !== row[key])) {
          throw new Error('Stored history differs at message ' + (i + 1) + '; no messages added');
        }
      }
      for (let i = count; i < list.length; i++) appendMessage(projectDir, chat.id, list[i]);
    }
    return { created: !exists, added: list.length - count };
  });

  for (const [index, chat] of (project.chats || []).entries()) {
    try {
      const file = messagesFilePath(projectDir, chat?.id);
      const raw = settings.readProjectJson(file, { messages: [] });
      if (!Array.isArray(raw?.messages)) throw new Error('Expected a messages array in ' + file);
      const list = raw.messages.map((m, i) => {
        const message = normalizeMessage(m);
        if (!message) throw new Error('Invalid message ' + (i + 1) + ' in ' + file);
        return message;
      });
      const { created, added } = commit.immediate(chat, raw.messages, list);
      if (created) imported.chats++;
      else if (!added) imported.skipped++;
      imported.messages += added;
    } catch (e) {
      imported.errors.push('Chat ' + (chat?.id || '#' + (index + 1)) + ': ' + e.message);
    }
  }
  return imported;
}

// The prompts a recurring task started in a chat, oldest first:
// [{ seq, ts, run, scheduleId }]. The rows are never pruned, so this is the
// chat's full run history.
function listScheduledRuns(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  return d.prepare("SELECT seq, ts, origin FROM message_store WHERE project_dir = ? AND chat_id = ? AND role = 'user' AND origin IS NOT NULL ORDER BY seq")
    .all(projectDir, chatId).flatMap((row) => {
      try {
        const origin = JSON.parse(row.origin);
        return origin && origin.kind === 'schedule' ? [{ seq: row.seq, ts: row.ts, run: origin.run, scheduleId: origin.scheduleId }] : [];
      } catch { return []; }
    });
}

// The prompts webhook calls started in a chat, by event id:
// { [eventId]: { seq, ts, run } }. The webhook panel links each call to its turn.
function listWebhookRuns(projectDir, chatId) {
  ensureTables();
  const d = require('./settings.js').getDb();
  const out = {};
  for (const row of d.prepare("SELECT seq, ts, origin FROM message_store WHERE project_dir = ? AND chat_id = ? AND role = 'user' AND origin IS NOT NULL ORDER BY seq")
    .all(projectDir, chatId)) {
    try {
      const origin = JSON.parse(row.origin);
      if (origin && origin.kind === 'webhook' && origin.eventId) out[origin.eventId] = { seq: row.seq, ts: row.ts, run: origin.run };
    } catch { /* skip a malformed row */ }
  }
  return out;
}

module.exports = {
  // Chat CRUD
  listChats,
  countChats,
  searchChats,
  getChat,
  createChat,
  updateChat,
  deleteChat,
  // Message CRUD
listMessages,
listMessagesFromSeq,
listMessagesWindow,
getMessageBySeq,
listAgentRows,
listAgentRowsPage,
listScheduledRuns,
listWebhookRuns,
appendMessage,
  listWire,
  saveWire,
replaceMessages,
clearMessages,
getMessageCount,
projectMessageCounts,
messageCursorDb,
// Cost aggregation
projectCostTotals,
chatTotalCostDb,
addChatCost,
  // Legacy import
  importFromJson,
  // Exported so settings migrations can create the tables before their ALTERs.
  ensureChatTables: ensureTables,
  // The search accelerator, for a caller that wants to drain the unindexed
  // tail in the background (src/chat-search.js backfill(d, { maxMs })).
  ensureSearchTables: chatSearch.ensureSearchTables,
  backfillSearchIndex: chatSearch.backfill
};