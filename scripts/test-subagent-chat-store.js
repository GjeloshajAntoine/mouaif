'use strict';

// External storage for a subagent's child transcript (src/subagent-chat-store.js).
//
// A `subagent` tool result carried the delegated run's whole conversation
// under `result.chat`: one row in a real project store was 34.5 MB, and every
// transcript read, agent-network page and `get_chat` call paid for it. The
// turns now live in `subagent_chat_store` and the message row keeps
// `chatStored: true` + `chatCount`.
//
// The data being moved is the ONLY copy of a delegated run, so the migration
// checks are about preservation, not about the row getting smaller:
//
//   - extract: a body with an inline `chat` is split, everything else in the
//     body survives, a body without one (plain text, non-array `chat`, an
//     empty array, an already-stripped row) is left alone (null);
//   - save / get / delete round-trip the turns per (project, chat, seq);
//   - migration writes the turns FIRST and only then rewrites the row, leaves
//     rows it cannot split untouched, and preserves every element of `chat`
//     identically (deep-equal against the original) in both the store and
//     the endpoint's shape;
//   - a second run is a no-op, and a batch is bounded.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const store = require('../src/subagent-chat-store.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  -- ' + detail : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-subagent-chat-store-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

// A handle of our own: this module takes the connection as an argument
// precisely so it can be tested without the app store.
const d = new Database(path.join(tmp, 'test.sqlite'));
d.exec(`
  CREATE TABLE message_store (
    project_dir TEXT NOT NULL,
    chat_id     TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    role        TEXT NOT NULL,
    content     TEXT NOT NULL,
    name        TEXT,
    PRIMARY KEY (project_dir, chat_id, seq)
  )
`);

const dir = '/tmp/project';
const chatId = 'chat1';

// A nested conversation with the shapes the UI actually reads: a system
// prompt, a user turn, an assistant turn carrying tool_calls, a tool turn,
// typed content parts, images, reasoning and unicode.
const CHAT = [
  { role: 'system', content: [{ type: 'text', text: 'You are a focused subagent.' }] },
  { role: 'user', content: 'Read the file and summarize it.' },
  {
    role: 'assistant',
    content: null,
    reasoning: 'Let me read the file first.',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }]
  },
  { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: '# File: a.js\nconsole.log(1)\n' },
  { role: 'assistant', content: 'It logs 1 — ünïcode ✓', images: [{ type: 'image', mimeType: 'image/png', contentIndex: 0 }] }
];

function subagentBody(chat, extra) {
  return JSON.stringify(Object.assign({
    ok: true,
    text: 'done',
    chat,
    model: { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
    totalCost: 0.0042,
    agent: 'reviewer'
  }, extra || {}));
}

function insertRow(seq, content, name) {
  d.prepare('INSERT INTO message_store (project_dir, chat_id, seq, role, content, name) VALUES (?, ?, ?, ?, ?, ?)')
    .run(dir, chatId, seq, 'tool', content, name || 'subagent');
}

// ---- ensureSubagentChatTable ------------------------------------------

store.ensureSubagentChatTable(d);
const created = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'subagent_chat_store'").get();
check('creates subagent_chat_store', !!created);
check('primary key is (project_dir, chat_id, seq)',
  !!created && /PRIMARY KEY \(project_dir, chat_id, seq\)/i.test(created.sql), created && created.sql);
check('every column is NOT NULL',
  !!created && ['project_dir', 'chat_id', 'seq', 'chat_json'].every((c) => new RegExp(c + '\\s+TEXT NOT NULL|' + c + '\\s+INTEGER NOT NULL').test(created.sql)),
  created && created.sql);
store.ensureSubagentChatTable(d);
store.ensureSubagentChatTable(d);
check('ensure is idempotent', true);

// ---- extractSubagentChat ----------------------------------------------

const body = subagentBody(CHAT);
const extracted = store.extractSubagentChat(body);
check('extracts a body with an inline chat', !!extracted);
check('chatCount is the array length', extracted && extracted.chatCount === CHAT.length);
const stripped = extracted ? JSON.parse(extracted.strippedContent) : {};
check('stripped body marks chatStored', stripped.chatStored === true);
check('stripped body records chatCount', stripped.chatCount === CHAT.length);
check('stripped body has no chat key', !Object.prototype.hasOwnProperty.call(stripped, 'chat'));
check('stripped body keeps every other field',
  stripped.ok === true && stripped.text === 'done' && stripped.agent === 'reviewer'
  && stripped.model && stripped.model.id === 'gpt-5-codex' && stripped.totalCost === 0.0042,
  extracted && extracted.strippedContent);
check('chatJson round-trips every element identically',
  extracted && JSON.stringify(JSON.parse(extracted.chatJson)) === JSON.stringify(CHAT));

// Rows that must not be touched.
check('plain text is null', store.extractSubagentChat('read the file') === null);
check('empty string is null', store.extractSubagentChat('') === null);
check('non-string is null', store.extractSubagentChat({ chat: CHAT }) === null);
check('a chat that is not an array is null', store.extractSubagentChat(JSON.stringify({ ok: true, chat: 'nope' })) === null);
check('an empty chat array is null', store.extractSubagentChat(JSON.stringify({ ok: true, chat: [] })) === null);
check('a top-level array is null', store.extractSubagentChat(JSON.stringify(CHAT)) === null);
check('an already-stripped body is null',
  store.extractSubagentChat(JSON.stringify({ ok: true, text: 'done', chatStored: true, chatCount: 5 })) === null);
check('a body with no chat is null', store.extractSubagentChat(JSON.stringify({ ok: true, text: 'done' })) === null);
// A tool result whose TEXT merely mentions the field must not be parsed as
// one carrying a transcript.
check('a mention of "chat" elsewhere is not a match',
  store.extractSubagentChat(JSON.stringify({ ok: true, text: 'the "chat":[ field' })) === null);
check('whitespace around the field is accepted',
  !!store.extractSubagentChat('{"ok":true, "chat" : ' + JSON.stringify(CHAT) + ' }'));

// ---- save / get / delete ----------------------------------------------

store.saveSubagentChat(d, dir, chatId, 7, extracted.chatJson);
const readBack = store.getSubagentChat(d, dir, chatId, 7);
check('get returns the saved turns', Array.isArray(readBack) && readBack.length === CHAT.length);
check('get preserves every element identically', JSON.stringify(readBack) === JSON.stringify(CHAT));
check('get of an unknown seq is null', store.getSubagentChat(d, dir, chatId, 999) === null);
check('get of a negative seq is null', store.getSubagentChat(d, dir, chatId, -1) === null);
check('a different project sees nothing', store.getSubagentChat(d, '/tmp/other', chatId, 7) === null);
check('a different chat sees nothing', store.getSubagentChat(d, dir, 'chat2', 7) === null);

// Saving again replaces, never accumulates.
store.saveSubagentChat(d, dir, chatId, 7, JSON.stringify([CHAT[0]]));
const replaced = store.getSubagentChat(d, dir, chatId, 7);
check('re-saving a seq replaces it', Array.isArray(replaced) && replaced.length === 1);
store.saveSubagentChat(d, dir, chatId, 7, extracted.chatJson);

// A JSON value rather than text is accepted and stored as JSON.
store.saveSubagentChat(d, dir, chatId, 8, CHAT.slice(0, 2));
check('save accepts a value, not only a string', (store.getSubagentChat(d, dir, chatId, 8) || []).length === 2);
check('a bad seq is rejected',
  (() => { try { store.saveSubagentChat(d, dir, chatId, -3, '[]'); return false; } catch (e) { return e.code === 'EBADINPUT'; } })());

check('delete removes only that chat', store.deleteSubagentChats(d, dir, 'chat2') === 0);
store.deleteSubagentChats(d, dir, chatId);
check('delete removes the chat rows', store.getSubagentChat(d, dir, chatId, 7) === null);
check('delete reports how many rows it removed', store.deleteSubagentChats(d, dir, chatId) === 0);

// ---- migrateBatch ------------------------------------------------------

// Fresh rows: two subagent results holding an inline transcript, one ordinary
// tool result, one subagent result with no transcript, and one that looks
// like one but is not JSON.
insertRow(0, JSON.stringify({ role: 'tool' }) && subagentBody(CHAT));
insertRow(1, subagentBody(CHAT.concat([{ role: 'assistant', content: 'second run' }])));
insertRow(2, 'plain text output from a subagent');
insertRow(3, JSON.stringify({ ok: true, text: 'no transcript here' }));
insertRow(4, subagentBody([{ role: 'assistant', content: 'third' }]));
d.prepare("INSERT INTO message_store (project_dir, chat_id, seq, role, content, name) VALUES (?, ?, ?, ?, ?, ?)")
  .run(dir, chatId, 5, 'tool', '{"chat":[ not json', 'subagent');
// A non-subagent tool row that happens to carry a transcript-shaped body.
d.prepare('INSERT INTO message_store (project_dir, chat_id, seq, role, content, name) VALUES (?, ?, ?, ?, ?, ?)')
  .run(dir, chatId, 6, 'tool', subagentBody(CHAT), 'shell');

const before = new Map();
for (const row of d.prepare('SELECT seq, content FROM message_store').all()) before.set(row.seq, row.content);

const first = store.migrateBatch(d, 50);
check('migrates the rows that hold a transcript', first.migrated === 3, JSON.stringify(first));
check('reports bytes freed', first.bytesFreed > 0);
// `scanned` is the prefilter's match count, not the row count: rows 0, 1, 4
// hold a transcript, row 5 is an unparseable lookalike. Nothing else in the
// table is read at all — that is what keeps the sweep cheap.
check('scans only the rows that could hold a transcript', first.scanned === 4, JSON.stringify(first));

// Preservation: every element, from the store and from the rewritten row.
const migrated = store.getSubagentChat(d, dir, chatId, 0);
check('migration stored the first chat', Array.isArray(migrated) && migrated.length === CHAT.length);
check('migration preserved every element of chat 0', JSON.stringify(migrated) === JSON.stringify(CHAT));
const migrated1 = store.getSubagentChat(d, dir, chatId, 1);
check('migration stored the second chat', Array.isArray(migrated1) && migrated1.length === CHAT.length + 1);
check('migration preserved every element of chat 1',
  JSON.stringify(migrated1) === JSON.stringify(CHAT.concat([{ role: 'assistant', content: 'second run' }])));
check('migration stored the third chat', JSON.stringify(store.getSubagentChat(d, dir, chatId, 4))
  === JSON.stringify([{ role: 'assistant', content: 'third' }]));

// The rewritten rows: stripped, marker present, everything else identical.
const row0 = d.prepare('SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = 0').get(dir, chatId);
const stripped0 = JSON.parse(row0.content);
check('the migrated row no longer carries chat', !Object.prototype.hasOwnProperty.call(stripped0, 'chat'));
check('the migrated row is marked chatStored', stripped0.chatStored === true && stripped0.chatCount === CHAT.length);
check('the migrated row keeps its other fields',
  stripped0.ok === true && stripped0.text === 'done' && stripped0.model && stripped0.model.id === 'gpt-5-codex');
check('the migrated row got smaller', row0.content.length < before.get(0).length);

// Untouched rows are byte-identical, including the ones that look migratable.
const same = (seq) => d.prepare('SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = ?')
  .get(dir, chatId, seq).content === before.get(seq);
check('a subagent row without a transcript is untouched', same(3));
check('a plain-text subagent row is untouched', same(2));
check('an unparseable body is untouched', same(5));
check('a non-subagent tool row is untouched', same(6));

// A migrated row must not be re-extracted: the marker is what
// extractSubagentChat would return null for, so a second pass is a no-op.
check('a second run migrates nothing', store.migrateBatch(d, 50).migrated === 0);
// The only row the prefilter still matches is the unparseable lookalike
// (`{"chat":[ not json`): it must never be rewritten, so it is matched and
// skipped on every pass. One row per sweep is the price of never destroying a
// body this module does not fully understand.
check('a second run re-matches only the row it must not touch', store.migrateBatch(d, 50).scanned === 1);
// A bounded batch takes the biggest rows first and stops at `limit`.
insertRow(10, subagentBody(CHAT));
insertRow(11, subagentBody(CHAT.concat([{ role: 'assistant', content: 'x'.repeat(5000) }])));
const bounded = store.migrateBatch(d, 1);
check('a bounded batch migrates at most limit rows', bounded.migrated === 1, JSON.stringify(bounded));
check('a bounded batch takes the largest row first', store.getSubagentChat(d, dir, chatId, 11) !== null);
check('the row a bounded batch left behind is intact',
  JSON.parse(d.prepare('SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = 10').get(dir, chatId).content).chat.length === CHAT.length);
check('the rest migrates on the next call', store.migrateBatch(d, 10).migrated === 1);

// A limit of 0 / a bad limit falls back to the default rather than moving
// nothing forever.
check('a non-positive limit falls back to the default', typeof store.migrateBatch(d, 0).migrated === 'number');

// ---- Non-destructive on failure ---------------------------------------

// A store that throws on write must leave message_store untouched. The
// transaction rolls back, so the inline transcript is still there.
insertRow(20, subagentBody(CHAT));
const beforeFail = d.prepare('SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = 20').get(dir, chatId).content;
d.exec('DROP TABLE subagent_chat_store');
store.ensureSubagentChatTable(d);
// Make the UPDATE blow up after the INSERT: a table that rejects the write is
// the realistic failure (a full disk, a locked database).
d.exec('CREATE TRIGGER reject_update BEFORE UPDATE ON message_store BEGIN SELECT RAISE(ABORT, \'disk full\'); END');
let threw = false;
try { store.migrateBatch(d, 50); } catch { threw = true; }
d.exec('DROP TRIGGER reject_update');
check('a failed migration throws rather than reporting success', threw);
check('a failed migration leaves the row byte-identical',
  d.prepare('SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = 20').get(dir, chatId).content === beforeFail);
check('a failed migration stored no orphan turns', store.getSubagentChat(d, dir, chatId, 20) === null);
// And it still works afterwards.
check('the row migrates once the failure is gone', store.migrateBatch(d, 50).migrated >= 1);
check('and its turns are intact', JSON.stringify(store.getSubagentChat(d, dir, chatId, 20)) === JSON.stringify(CHAT));

// ---- Summary ----------------------------------------------------------

d.close();
console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
