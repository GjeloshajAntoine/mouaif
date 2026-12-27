'use strict';

// Tests for the chat search accelerator (src/chat-search.js).
//
// The accelerator is an optimization around a predicate that cannot be indexed:
// `content LIKE '%term%'`. That makes two things worth pinning, and the second
// one matters more than the first.
//
//   1. THE ANSWER MUST NOT CHANGE. Every case below is compared against the
//      unindexed query (`reference()`), which is the definition of the feature.
//      Step 7 then drops the index entirely and repeats a case, so an
//      equivalence that only held because *both* sides used the index cannot
//      pass.
//
//   2. THE STORE MUST NOT WAIT FOR THE INDEX. A 400k-row store cannot be
//      trigram-indexed at startup (~6 minutes measured over 451 MB), and it must
//      not be indexed by the first search either. So: `ensureSearchTables()` has
//      to stay in the millisecond range on a store far bigger than the index,
//      a search has to answer while every row is still unindexed, and a row
//      written *after* the index exists has to be searchable without a backfill
//      (that is the trigger path, which is what keeps a new chat instant).
//
//   3. A PARTLY BUILT INDEX MUST NOT BE WORSE THAN NO INDEX. The dangerous state
//      is "installed, backfill unfinished": the index covers some rows and the
//      tail covers the rest. Step 5 pins that the plan which reads the whole
//      candidate set is not chosen then, because it would fold the entire
//      transcript — the shape this module exists to replace.
//
// Three boundaries are easy to get wrong and each one is a silent wrong answer
// rather than an error, so each gets a case: a term shorter than a trigram, a
// non-ASCII term, and a message past MAX_INDEXED_CHARS (indexed nowhere, listed
// in the overflow table so the tail still reads it in full).

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-chat-search-index-'));
process.env.MOUAIF_HOME = HOME;
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
const PROJECT = fs.mkdtempSync(path.join(HOME, 'project-'));
const OTHER_PROJECT = fs.mkdtempSync(path.join(HOME, 'other-'));

const settings = require('../src/settings.js');
const projects = require('../src/projects.js');
const chats = require('../src/chats.js');
const messages = require('../src/messages.js');
const search = require('../src/chat-search.js');

const ANCIENT = '2000-01-01T00:00:00.000Z';

// The helpers chatdb.js passes in: the chat-list projection and the row -> card
// mapping. Kept in sync with src/chatdb.js LIST_COLUMNS / rowToChatSummary by
// hand, because the point of the parameter is that this module owns neither.
const HELPERS = {
  listColumns: `project_dir, id, title, created_at, last_opened_at,
    substr(draft, 1, 400) AS draft_snippet,
    (draft_attachments IS NOT NULL) AS has_draft_image`,
  rowToChatSummary: (row) => ({
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    lastOpenedAt: row.last_opened_at || null,
    draftSnippet: row.draft_snippet || '',
    hasDraftImage: row.has_draft_image === 1
  })
};

// reference(projectDir, term, limit) — the search WITHOUT the accelerator.
//
// This is the oracle: the exact SQL chatdb.js ran before this module existed.
// It names message_store directly and never mentions the index, so having the
// index present cannot influence it — which is what lets the equivalence cases
// compare the two on one database. (Step 6 drops the index entirely and repeats
// a case, so an equivalence that only held because both sides used the index
// would fail there.)
//
// A draft hit is not probed for a message seq, because chatdb.js skipped that
// lookup for one and skipping it is observable: a chat matching in both its
// draft and its messages is labelled "message" only because of the probe.
function reference(projectDir, term, limit = 20) {
  const d = settings.getDb();
  const like = '%' + String(term).replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
  const rows = d.prepare(`
    SELECT c.project_dir, c.id, c.title, c.created_at, c.last_opened_at,
           substr(c.draft, 1, 400) AS draft_snippet,
           (c.draft_attachments IS NOT NULL) AS has_draft_image,
           (c.title LIKE @like ESCAPE '\\') AS title_hit,
           (c.draft LIKE @like ESCAPE '\\') AS draft_hit
    FROM chat_store c
    WHERE c.project_dir = @dir
      AND (c.title LIKE @like ESCAPE '\\'
           OR c.draft LIKE @like ESCAPE '\\'
           OR EXISTS (SELECT 1 FROM message_store msg
                      WHERE msg.project_dir = c.project_dir AND msg.chat_id = c.id
                        AND msg.content LIKE @like ESCAPE '\\'))
    ORDER BY COALESCE(c.last_opened_at, c.created_at) DESC, c.id DESC
    LIMIT @limit
  `).all({ dir: projectDir, like, limit });
  const seqStmt = d.prepare(
    'SELECT MIN(seq) AS match_seq FROM message_store WHERE project_dir = ? AND chat_id = ? AND content LIKE ? ESCAPE \'\\\''
  );
  const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const snippetOf = (text) => {
    const one = flat(text);
    const at = one.toLowerCase().indexOf(String(term).toLowerCase());
    if (at < 0) return one.slice(0, 120).trim();
    const start = Math.max(0, at - 30);
    const end = Math.min(one.length, at + String(term).length + 90);
    return (start > 0 ? '…' : '') + one.slice(start, end).trim() + (end < one.length ? '…' : '');
  };
  return rows.map((row) => {
    const chat = HELPERS.rowToChatSummary(row);
    if (row.title_hit === 1) {
      chat.matchField = 'title';
      chat.snippet = snippetOf(chat.title).slice(0, 240);
      return chat;
    }
    // A draft hit is not probed for a message seq: chatdb.js skipped that lookup
    // for one, and skipping it is observable — a chat that matches in both its
    // draft and its messages is labelled "message" only because of the probe.
    let matchSeq = null;
    if (row.draft_hit !== 1) {
      const hit = seqStmt.get(projectDir, row.id, like);
      matchSeq = hit ? hit.match_seq : null;
    }
    if (matchSeq !== null && matchSeq !== undefined) {
      const body = d.prepare('SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = ?')
        .get(projectDir, row.id, matchSeq);
      chat.matchField = 'message';
      chat.snippet = snippetOf(body ? body.content : '').slice(0, 240);
      return chat;
    }
    const draft = d.prepare('SELECT substr(draft, 1, 360) AS head FROM chat_store WHERE project_dir = ? AND id = ?')
      .get(projectDir, row.id);
    chat.matchField = 'draft';
    chat.snippet = snippetOf(draft ? draft.head : '').slice(0, 240);
    return chat;
  });
}

// ask(term, options) — the accelerated search, as chatdb.js calls it.
function ask(term, options = {}) {
  return search.searchChats(
    settings.getDb(),
    PROJECT,
    term,
    Object.assign({ warmupMs: 0 }, options),
    HELPERS
  );
}

// shape(rows) — the part of a result that must be identical: which chats, in
// which order, labelled how, with what preview. Ids alone would let ordering or
// the snippet silently drift.
function shape(rows) {
  return rows.map((row) => [row.id, row.matchField, row.snippet]);
}

function elapsed(fn) {
  const t0 = process.hrtime.bigint();
  const out = fn();
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, out };
}

function best(fn, runs = 3) {
  let ms = Infinity;
  let out;
  for (let i = 0; i < runs; i++) {
    const once = elapsed(fn);
    ms = Math.min(ms, once.ms);
    out = once.out;
  }
  return { ms, out };
}

function main() {
  settings.runMigrations();
  projects.registerProject(PROJECT);
  projects.registerProject(OTHER_PROJECT);

  // ---- fixture -------------------------------------------------------------
  //
  // A rare match buried at the bottom of the recency order, which is the case
  // the index exists for: the old query has to read the rest of the project's
  // transcript before it can report it. The bulk chats are what it reads.

  const byTitle = chats.createChat(PROJECT, { title: 'Rebuild the release pipeline' });
  const byDraft = chats.createChat(PROJECT, { title: 'Scratch notes' });
  chats.updateChat(PROJECT, byDraft.id, { draft: 'a draft about kumquats not sent yet' });

  const byMessage = chats.createChat(PROJECT, { title: 'Untitled work' });
  const filler = 'the quick brown fox jumps over the lazy dog '.repeat(40);
  messages.appendMessage(PROJECT, byMessage.id, { role: 'user', content: filler, ts: new Date().toISOString() });
  messages.appendMessage(PROJECT, byMessage.id, {
    role: 'assistant',
    content: filler + ' then the KUMQUAT handler moved to src/pipeline.js ' + filler,
    ts: new Date().toISOString()
  });

  // Both a title and message hit: one row, labelled title.
  const both = chats.createChat(PROJECT, { title: 'kumquat notes' });
  for (let i = 0; i < 12; i++) {
    messages.appendMessage(PROJECT, both.id, { role: 'user', content: 'kumquat round ' + i, ts: new Date().toISOString() });
  }

  // Wildcard bait: `%` and `_` are literals, not wildcards.
  const percent = chats.createChat(PROJECT, { title: 'coverage is 100% done' });
  messages.appendMessage(PROJECT, percent.id, { role: 'user', content: 'nothing to search here', ts: new Date().toISOString() });
  const under = chats.createChat(PROJECT, { title: 'snake_case naming' });
  messages.appendMessage(PROJECT, under.id, { role: 'user', content: 'nothing to search here', ts: new Date().toISOString() });

  // Boundaries that a trigram index cannot serve, so they must fall back.
  const shortTerm = chats.createChat(PROJECT, { title: 'ab and xy notes' });
  messages.appendMessage(PROJECT, shortTerm.id, { role: 'user', content: 'ab is short, xy too', ts: new Date().toISOString() });
  const unicode = chats.createChat(PROJECT, { title: 'Ünïcødé notes' });
  messages.appendMessage(PROJECT, unicode.id, {
    role: 'user',
    content: 'the ünïcødé identifier and an emoji 🍊 here',
    ts: new Date().toISOString()
  });

  // A message body past MAX_INDEXED_CHARS: not indexed at all, so the overflow
  // list must put it back on the tail and a term inside it must still match.
  //
  // It lives in the *other* project on purpose. The tail reads an oversized row
  // on every search that reaches it, so keeping it out of PROJECT means the
  // timings below measure the query shape rather than one giant blob; and
  // `search_overflow` carries `project_dir` so another project's blob is never
  // even looked at.
  const oversized = chats.createChat(OTHER_PROJECT, { title: 'huge tool dump' });
  const giant = 'filler line of a long tool result\n'.repeat(Math.ceil(search.MAX_INDEXED_CHARS / 33) + 2);
  messages.appendMessage(OTHER_PROJECT, oversized.id, {
    role: 'tool',
    name: 'shell',
    content: giant + ' DEEPINOVERSIZE marker',
    ts: new Date().toISOString()
  });

  // Bulk chats behind the rare match. This is the transcript the unindexed
  // query has to read before it can report the rare chat, so it has to be big
  // enough for the difference to be measurable rather than noise.
  const BULK = 900;
  const bulkBody = 'the quick brown fox jumps over the lazy dog; function handler(options) { return compute(options); }\n'
    .repeat(700);
  for (let i = 0; i < BULK; i++) {
    const chat = chats.createChat(PROJECT, { title: 'bulk work ' + i });
    messages.appendMessage(PROJECT, chat.id, {
      role: 'assistant',
      content: 'bulk ' + i + ' ' + bulkBody + ' tail ' + i,
      ts: new Date().toISOString()
    });
  }
  // The rare match, in the oldest chat of the project.
  const rare = chats.createChat(PROJECT, { title: 'old archived notes' });
  messages.appendMessage(PROJECT, rare.id, {
    role: 'assistant',
    content: 'archived ' + filler + ' ZEBRAFISHQUARTZ appears once ' + filler,
    ts: ANCIENT
  });
  settings.getDb()
    .prepare('UPDATE chat_store SET created_at = ?, last_opened_at = NULL WHERE id = ?')
    .run(ANCIENT, rare.id);

  // A chat in a different project with the same rare term, to prove the project
  // scope is still the boundary.
  const foreign = chats.createChat(OTHER_PROJECT, { title: 'other project ZEBRAFISHQUARTZ' });
  messages.appendMessage(OTHER_PROJECT, foreign.id, { role: 'user', content: 'ZEBRAFISHQUARTZ elsewhere', ts: new Date().toISOString() });

  const d = settings.getDb();
  const textBytes = d.prepare('SELECT SUM(length(content)) AS bytes FROM message_store WHERE project_dir = ?').get(PROJECT).bytes;
  assert.ok(textBytes > 40 * 1000 * 1000, 'fixture must be big enough for the index to matter, got ' + textBytes + ' bytes');

  // ---- 1. it answers with no index at all ----------------------------------
  //
  // The first search after an upgrade runs on a store where no row is indexed
  // yet. It must answer, and it must answer the reference query exactly.

  const before = search.searchStats(d);
  assert.equal(before.installed, false, 'the accelerator is off until it is asked for');
  assert.deepEqual(
    shape(ask('kumquat')),
    shape(reference(PROJECT, 'kumquat')),
    'an unindexed database answers exactly like the query it replaces'
  );
  const rareCold = best(() => ask('ZEBRAFISHQUARTZ'));
  assert.equal(rareCold.out.length, 1, 'a rare term is found on an unindexed store');
  assert.equal(rareCold.out[0].id, rare.id, 'and it is the right chat');
  assert.equal(rareCold.out[0].matchField, 'message', 'and it is labelled as a message hit');
  assert.ok(/ZEBRAFISHQUARTZ/.test(rareCold.out[0].snippet), 'the snippet carries the match');

  // ---- 2. creating the index does not index the backlog --------------------
  //
  // The property that keeps startup fast: install is schema work only. The
  // fixture is orders of magnitude smaller than the author's store, so the
  // budget here is deliberately generous; what it pins is that install does not
  // touch the transcript, not a wall-clock number.

  const install = elapsed(() => search.ensureSearchTables(d));
  assert.equal(search.searchStats(d).installed, true, 'the accelerator installs');
  assert.ok(
    install.ms < 500,
    'creating the index must not walk the transcript, took ' + install.ms.toFixed(0) + ' ms'
  );
  const afterInstall = search.searchStats(d);
  assert.equal(afterInstall.indexedRowids, 0, 'install indexes no existing row: they stay on the tail');
  assert.ok(afterInstall.tailRowids > 0, 'the whole store is on the tail right after install');

  // Every case still answers identically with the index present but empty, i.e.
  // with the tail doing all the work.
  for (const term of ['kumquat', 'ZEBRAFISHQUARTZ', 'pipeline', '100%', 'snake_', 'ab', 'ünïcødé']) {
    assert.deepEqual(
      shape(ask(term)),
      shape(reference(PROJECT, term)),
      'empty index, tail only: ' + JSON.stringify(term)
    );
  }

  // ---- 3. the trigger indexes new rows, without a backfill -----------------
  //
  // This is what makes a chat searchable the moment it exists, and it is the
  // only path a live server uses. No backfill is called here.

  search.ensureSearchTables(d);
  const fresh = chats.createChat(PROJECT, { title: 'brand new chat' });
  messages.appendMessage(PROJECT, fresh.id, {
    role: 'user',
    content: 'a freshly indexed PLATYPUSQUARTZ message',
    ts: new Date().toISOString()
  });
  const afterWrite = search.searchStats(d);
  assert.ok(afterWrite.indexedRowids > 0, 'a write after install moves the watermark: new rows are indexed');

  const freshHits = ask('PLATYPUSQUARTZ');
  assert.equal(freshHits.length, 1, 'a row written after install is searchable with no backfill');
  assert.equal(freshHits[0].id, fresh.id, 'and it is the new chat');

  // A draft and a sent message share the term, but not the preview. Index
  // coverage must not change the badge or replace the draft with sent text.
  const draft = 'unsent PLATYPUSQUARTZ follow-up';
  chats.updateChat(PROJECT, fresh.id, { draft });
  assert.deepEqual(shape(ask('PLATYPUSQUARTZ')), [[fresh.id, 'draft', draft]]);

  // ---- 4. backfill covers the tail, and changes no answer -------------------

  const filled = elapsed(() => search.backfill(d, { maxMs: 60000, maxRows: 100000 }));
  assert.ok(filled.out > 0, 'backfill indexes rows');
  const afterBackfill = search.searchStats(d);
  assert.equal(afterBackfill.tailRowids, 0, 'after a full pass the tail is empty except oversized rows');
  assert.equal(afterBackfill.overflow, 1, 'the oversized row is listed for the tail, not indexed');

  const CASES = [
    'kumquat',            // title + draft + many messages, one row per chat
    'KUMQUAT',            // case-insensitive
    'KumQuat',
    'PLATYPUSQUARTZ',     // draft and message in the same chat
    'ZEBRAFISHQUARTZ',    // rare, and the only match sits behind the bulk
    'pipeline',
    'src/pipeline.js',    // punctuation inside the term
    '100%',               // a literal percent sign
    'snake_',             // a literal underscore
    'snakeX',             // `_` must not act as a single-char wildcard
    'ab',                 // shorter than a trigram: no index, no false negative
    'ünïcødé',            // non-ASCII: no trustworthy trigram
    'ÜNÏCØDÉ',            // and LIKE's ASCII-only folding means this one misses
    'nothing to search',  // a common phrase across several chats
    'zzzznotthere'        // a miss must be a fast empty result, not an error
  ];
  for (const term of CASES) {
    assert.deepEqual(
      shape(ask(term)),
      shape(reference(PROJECT, term)),
      'indexed answer must equal the unindexed answer: ' + JSON.stringify(term)
    );
  }

  // A body past MAX_INDEXED_CHARS is never in the index, so the overflow list is
  // the only thing that can put it back on the tail. Asserted in the project
  // that holds it, against the same oracle.
  assert.deepEqual(
    shape(search.searchChats(d, OTHER_PROJECT, 'DEEPINOVERSIZE', { warmupMs: 0 }, HELPERS)),
    shape(reference(OTHER_PROJECT, 'DEEPINOVERSIZE')),
    'a body past MAX_INDEXED_CHARS is still found through the overflow list'
  );

  // Scoping: the same term in another project is not returned here.
  assert.deepEqual(ask('ZEBRAFISHQUARTZ').map((c) => c.id), [rare.id], 'search stays inside the project');
  const foreignHit = search.searchChats(d, OTHER_PROJECT, 'ZEBRAFISHQUARTZ', { warmupMs: 0 }, HELPERS);
  assert.deepEqual(foreignHit.map((c) => c.id), [foreign.id], 'and the other project still finds its own');

  // One row per chat, however many of its messages matched.
  const many = ask('kumquat');
  assert.equal(new Set(many.map((c) => c.id)).size, many.length, 'a chat is returned once, not once per matching message');
  assert.equal(many.find((c) => c.id === both.id).matchField, 'title', 'a title hit wins the label');

  // Ordering and the cap: the page is the newest matches, as the chat list is.
  const capped = ask('kumquat', { limit: 2 });
  assert.equal(capped.length, 2, 'limit caps the chat rows');
  assert.deepEqual(shape(capped), shape(reference(PROJECT, 'kumquat', 2)), 'the capped page matches the unindexed one');

  // ---- 5. a partly-built index must not be worse than no index -------------
  //
  // The dangerous state is "installed, backfill unfinished": the index covers
  // some rows and the tail covers the rest. If the plan that reads the whole
  // candidate set ran then, it would fold the entire tail — the exact shape
  // this module exists to replace. So an uncovered store must fall back to the
  // plain query, and the answer must not change either way.

  search.dropSearchIndex(d);
  search.ensureSearchTables(d);
  search.invalidate(d);
  const uncovered = search.searchStats(d);
  assert.equal(uncovered.indexedRowids, 0, 'a freshly installed index covers no rows');
  assert.ok(uncovered.tailRowids > 0, 'the whole store is the tail at that point');
  assert.deepEqual(
    shape(ask('ZEBRAFISHQUARTZ')),
    shape(reference(PROJECT, 'ZEBRAFISHQUARTZ')),
    'a partly built index answers exactly like the plain query'
  );

  // Leave the oldest messages outside the index, but cover enough rows to
  // exercise the index-first plan. Inspect the actual SQL, not a copy: an
  // empty upper range must not cost a walk of every message in the project.
  search.backfill(d, { maxMs: 0, maxRows: BULK });
  const partial = search.searchStats(d);
  assert.ok(partial.backfill > 0 && partial.backfill < partial.maxRowid / 2);
  let plan = '';
  const traced = {
    prepare(sql) {
      if (sql.includes('WITH matched AS')) {
        plan = d.prepare('EXPLAIN QUERY PLAN ' + sql).all({
          dir: PROJECT, like: '%kumquat%', match: search.matchExpression(search.queryTrigrams('kumquat')),
          backfill: partial.backfill, watermark: partial.watermark, limit: 20
        }).map((row) => row.detail).join('\n');
      }
      return d.prepare(sql);
    }
  };
  assert.deepEqual(shape(search.searchChats(traced, PROJECT, 'kumquat', {}, HELPERS)),
    shape(reference(PROJECT, 'kumquat')), 'old messages are still found below the backfill frontier');
  assert.match(plan, /INTEGER PRIMARY KEY \(rowid<\?\)/, 'seek below the backfill frontier');
  assert.match(plan, /INTEGER PRIMARY KEY \(rowid>\?\)/, 'seek above the watermark');

  // Finish the backfill and check the fully indexed path again.
  search.backfill(d, { maxMs: 60000, maxRows: 100000 });
  const covered = search.searchStats(d);
  assert.equal(covered.tailRowids, 0, 'backfill covers the tail');
  assert.deepEqual(
    shape(ask('ZEBRAFISHQUARTZ')),
    shape(reference(PROJECT, 'ZEBRAFISHQUARTZ')),
    'a fully built index answers exactly like the plain query'
  );

  // ---- 6. it is faster than the transcript scan it replaces ----------------
  //
  // The rare term is the shape the index exists for: its only match is the
  // oldest chat, so the unindexed query reads the project's whole transcript
  // before it can report it, while the indexed one reads the handful of rows
  // the trigrams named.
  //
  // Asserted as a ratio against the *plain query*, not against a wall-clock
  // budget: the oracle above also does the label and snippet lookups in JS, so
  // timing it would measure the harness rather than the query. A term whose only
  // hit is 900 chats back cannot be answered in a couple of milliseconds by a
  // scan of a multi-megabyte transcript, so a 10x margin is a statement about
  // the shape of the query and stays true on a slow or a busy machine.

  const indexedRare = best(() => ask('ZEBRAFISHQUARTZ'));
  assert.equal(indexedRare.out.length, 1, 'the rare term resolves to its one chat');

  const like = '%ZEBRAFISHQUARTZ%';
  const plainRare = best(() => d.prepare(`
    SELECT c.id FROM chat_store c
    WHERE c.project_dir = @dir
      AND (c.title LIKE @like ESCAPE '\\'
           OR c.draft LIKE @like ESCAPE '\\'
           OR EXISTS (SELECT 1 FROM message_store msg
                      WHERE msg.project_dir = c.project_dir AND msg.chat_id = c.id
                        AND msg.content LIKE @like ESCAPE '\\'))
    ORDER BY COALESCE(c.last_opened_at, c.created_at) DESC, c.id DESC
    LIMIT 20
  `).all({ dir: PROJECT, like }));
  assert.equal(plainRare.out.length, 1, 'the plain query resolves to the same one chat');
  assert.ok(
    indexedRare.ms * 10 < plainRare.ms,
    'a rare term must be cheaper through the index: '
      + indexedRare.ms.toFixed(1) + ' ms indexed vs ' + plainRare.ms.toFixed(1) + ' ms unindexed'
  );

  // A *common* term is the case the index cannot help: "handler" is in every
  // bulk message, so its candidate count is in the thousands and planPlain()
  // must be what ran. Compared on the SQL alone — ask() additionally resolves
  // labels and snippets for twenty rows, which is work both plans share and
  // which would swamp the difference at this scale.
  const common = best(() => ask('handler'));
  assert.equal(common.out.length, 20, 'a common term still fills the page');
  const plainCommon = (query) => d.prepare(`
    SELECT c.id FROM chat_store c
    WHERE c.project_dir = @dir
      AND (c.title LIKE @like ESCAPE '\\'
           OR c.draft LIKE @like ESCAPE '\\'
           OR EXISTS (SELECT 1 FROM message_store msg
                      WHERE msg.project_dir = c.project_dir AND msg.chat_id = c.id
                        AND msg.content LIKE @like ESCAPE '\\'))
    ORDER BY COALESCE(c.last_opened_at, c.created_at) DESC, c.id DESC
    LIMIT 20
  `).all({ dir: PROJECT, like: '%' + query + '%' });
  const commonShape = best(() => plainCommon('handler'));
  assert.equal(commonShape.out.length, 20, 'the plain shape fills the same page');
  assert.ok(
    common.ms < commonShape.ms * 40 + 25,
    'a common term must stay on the plain query: ' + common.ms.toFixed(1)
      + ' ms through search() vs ' + commonShape.ms.toFixed(1) + ' ms for the query alone'
  );

  // ---- 7. the index is not a second copy of the data ----------------------
  //
  // Drop it and everything above still holds: the accelerator holds trigram
  // postings, never message text, and message_store is never rewritten.

  const textBefore = d.prepare('SELECT SUM(length(content)) AS bytes FROM message_store').get().bytes;
  const rowsBefore = d.prepare('SELECT COUNT(*) AS total FROM message_store').get().total;
  search.dropSearchIndex(d);
  assert.equal(search.searchStats(d).installed, false, 'the accelerator can be removed');
  const textAfter = d.prepare('SELECT SUM(length(content)) AS bytes FROM message_store').get().bytes;
  assert.equal(textAfter, textBefore, 'dropping the index leaves every message byte untouched');
  assert.equal(d.prepare('SELECT COUNT(*) AS total FROM message_store').get().total, rowsBefore, 'and every row');
  assert.deepEqual(
    shape(ask('ZEBRAFISHQUARTZ')),
    shape(reference(PROJECT, 'ZEBRAFISHQUARTZ')),
    'without the index the answer is still the same one'
  );

  console.log('ok — chat search accelerator: '
    + (textBytes / 1000 / 1000).toFixed(1) + ' MB transcript, '
    + CASES.length + ' equivalence cases, rare-term '
    + indexedRare.ms.toFixed(1) + ' ms indexed vs ' + plainRare.ms.toFixed(1) + ' ms unindexed, '
    + 'install ' + install.ms.toFixed(1) + ' ms');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* ignore */ }
}
