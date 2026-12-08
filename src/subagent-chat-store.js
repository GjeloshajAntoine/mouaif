'use strict';

// External storage for a subagent's child transcript.
//
// A `subagent` tool result carries the delegated run's whole conversation
// under `result.chat` (src/ai-stream.js builds it from the nested event
// stream). That body is what makes one `message_store` row megabytes large —
// one row in a real store is 34.5 MB — and every reader paid for it: opening
// the chat, the agent network's page, `get_chat`, an export.
//
// The conversation is never dropped, only moved: the row keeps a marker
//
//     { ok, text, ..., chatStored: true, chatCount: N }
//
// and the turns themselves are copied verbatim into `subagent_chat_store`,
// one row per (project, chat, message seq). The UI fetches them back when the
// subagent card is opened (GET /api/chats/:id/messages/:seq/subagent-chat).
//
// Two properties this module must keep, because the data it moves is the
// only copy a delegated run ever produced:
//
//   - **Nothing is deleted.** extractSubagentChat() returns the stripped body
//     and the turns to store; the caller writes the turns FIRST and rewrites
//     the row second, inside one transaction. A failure between the two
//     leaves the row exactly as it was.
//   - **Nothing is rewritten needlessly.** A body without an inline `chat`
//     array is left byte-identical, so running the migration twice is a
//     no-op the second time.

// A stripped row's marker keys, read by the transcript's subagent card.
const STORED_KEY = 'chatStored';
const COUNT_KEY = 'chatCount';

// The JSON shape `JSON.stringify` writes for the array (`{"chat":[...]}`).
// Used as a cheap pre-test before parsing: most tool results have no `chat`
// at all, and JSON.parse of a multi-MB body is the expensive part of this
// module. extractSubagentChat() accepts the whitespace spellings too
// (CHAT_FIELD); the SQL prefilter in migrateBatch can only spell one.
const CHAT_INLINE_SQL = '"chat":[';
const CHAT_FIELD = /"chat"\s*:\s*\[/;

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS subagent_chat_store (
    project_dir TEXT NOT NULL,
    chat_id     TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    chat_json   TEXT NOT NULL,
    PRIMARY KEY (project_dir, chat_id, seq)
  )
`;

// ensureSubagentChatTable(d)
//
// Create the table if it is missing. Called by every entry point, so callers
// never have to know whether the store was initialized yet — `d` is the
// shared app-store handle (src/settings.js getDb()).
//
// Deliberately NOT memoized on the handle, unlike src/chatdb.js ensureTables:
// this module's entry points run once per subagent row written or one card
// opened, so the statement costs nothing measurable, while a memo turned a
// table that went away underneath the process (a dropped table, a restored
// store.sqlite) into every read failing with "no such table" until restart.
function ensureSubagentChatTable(d) {
  if (!d || typeof d.prepare !== 'function') {
    throw new TypeError('ensureSubagentChatTable(d) needs a better-sqlite3 handle');
  }
  d.exec(CREATE_TABLE);
}

// extractSubagentChat(content) -> { strippedContent, chatJson, chatCount } | null
//
// Split a tool-result body into the turns to store away and the body to keep.
// Returns null — and the caller must then leave the row alone — for anything
// that is not a JSON object carrying a non-empty `chat` array: a plain-text
// result, a result that was already stripped (no `chat` left), and a `chat`
// that is not an array.
//
// `chatJson` is the array re-serialized, not the original text: it round-trips
// every element unchanged (JSON.parse then JSON.stringify), and it is what
// getSubagentChat() hands back.
function extractSubagentChat(content) {
  if (typeof content !== 'string' || !content) return null;
  if (!CHAT_FIELD.test(content)) return null;
  let parsed;
  try { parsed = JSON.parse(content); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const chat = parsed.chat;
  if (!Array.isArray(chat) || !chat.length) return null;
  const stripped = Object.assign({}, parsed);
  delete stripped.chat;
  stripped[STORED_KEY] = true;
  stripped[COUNT_KEY] = chat.length;
  return {
    strippedContent: JSON.stringify(stripped),
    chatJson: JSON.stringify(chat),
    chatCount: chat.length
  };
}

// The upsert every writer shares. Re-saving a seq replaces its turns: the
// stored copy is a cache of what one row said, and a rewritten row must not
// leave the older conversation behind.
function saveStmt(d) {
  return d.prepare(`
    INSERT INTO subagent_chat_store (project_dir, chat_id, seq, chat_json)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (project_dir, chat_id, seq) DO UPDATE SET chat_json = excluded.chat_json
  `);
}

// saveSubagentChat(d, projectDir, chatId, seq, chatJson)
//
// Store one message row's child transcript. `seq` is the message_store seq of
// the subagent result row, so the pair (chatId, seq) is the identity the
// endpoint and the card already have.
function saveSubagentChat(d, projectDir, chatId, seq, chatJson) {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw Object.assign(new TypeError('seq must be a non-negative integer'), { code: 'EBADINPUT' });
  }
  ensureSubagentChatTable(d);
  const json = typeof chatJson === 'string' ? chatJson : JSON.stringify(chatJson);
  if (typeof json !== 'string' || !json) {
    throw Object.assign(new TypeError('chatJson must be JSON'), { code: 'EBADINPUT' });
  }
  saveStmt(d).run(projectDir, chatId, seq, json);
}

// getSubagentChat(d, projectDir, chatId, seq) -> Array | null
//
// The stored turns, or null when nothing was stored for that row (never
// migrated, or the row is not a delegation). A stored body that no longer
// parses to an array resolves to null rather than throwing: a card must be
// able to say "unavailable" instead of breaking the transcript.
function getSubagentChat(d, projectDir, chatId, seq) {
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  ensureSubagentChatTable(d);
  const row = d.prepare(
    'SELECT chat_json FROM subagent_chat_store WHERE project_dir = ? AND chat_id = ? AND seq = ? LIMIT 1'
  ).get(projectDir, chatId, seq);
  if (!row || typeof row.chat_json !== 'string') return null;
  let chat;
  try { chat = JSON.parse(row.chat_json); } catch { return null; }
  return Array.isArray(chat) ? chat : null;
}

// deleteSubagentChats(d, projectDir, chatId) -> rows removed
//
// Only for a chat that is itself going away (src/chatdb.js deleteChat /
// clearMessages): the stored turns belong to message rows that no longer
// exist. Nothing else in the app deletes from this table.
function deleteSubagentChats(d, projectDir, chatId) {
  ensureSubagentChatTable(d);
  const info = d.prepare(
    'DELETE FROM subagent_chat_store WHERE project_dir = ? AND chat_id = ?'
  ).run(projectDir, chatId);
  return info.changes;
}

// Rows still holding an inline transcript. Ordered biggest first: a bounded
// batch should move the rows that actually hurt (the multi-MB ones) before
// the small ones, and a row that has been migrated no longer matches, so
// repeated calls keep making progress.
const PENDING_SQL = `
  SELECT project_dir, chat_id, seq, content
  FROM message_store
  WHERE role = 'tool'
    AND (name LIKE 'subagent%' OR name LIKE 'functions.subagent%')
    AND instr(content, ?) > 0
  ORDER BY LENGTH(content) DESC, project_dir, chat_id, seq
  LIMIT ?
`;

// migrateBatch(d, limit = 50) -> { migrated, scanned, bytesFreed }
//
// Move up to `limit` existing subagent result rows out of `message_store`.
//
// Non-destructive by construction: for each row the turns are written to
// subagent_chat_store first and the row is rewritten to its stripped body
// second, all inside one transaction. A row whose body does not actually hold
// an inline array (a lookalike string, a `chat` that is not an array) is
// skipped untouched, and a throw anywhere rolls the whole batch back — the
// transcripts are still in `message_store` exactly as they were.
function migrateBatch(d, limit = 50) {
  ensureSubagentChatTable(d);
  const max = Number.isInteger(limit) && limit > 0 ? limit : 50;
  const rows = d.prepare(PENDING_SQL).all(CHAT_INLINE_SQL, max);
  const out = { migrated: 0, scanned: rows.length, bytesFreed: 0 };
  if (!rows.length) return out;
  const save = saveStmt(d);
  const update = d.prepare(
    'UPDATE message_store SET content = ? WHERE project_dir = ? AND chat_id = ? AND seq = ?'
  );
  const tx = d.transaction(() => {
    for (const row of rows) {
      const extracted = extractSubagentChat(row.content);
      if (!extracted) continue;
      save.run(row.project_dir, row.chat_id, row.seq, extracted.chatJson);
      const info = update.run(extracted.strippedContent, row.project_dir, row.chat_id, row.seq);
      // 0 changes would mean the row vanished mid-batch, which a synchronous
      // single-connection store cannot do. The stored copy is then an unused
      // extra, never a lost transcript, so it is not an error.
      if (info.changes !== 1) continue;
      out.migrated++;
      out.bytesFreed += Math.max(0, row.content.length - extracted.strippedContent.length);
    }
  });
  tx();
  return out;
}

module.exports = {
  ensureSubagentChatTable,
  extractSubagentChat,
  saveSubagentChat,
  getSubagentChat,
  deleteSubagentChats,
  migrateBatch
};
