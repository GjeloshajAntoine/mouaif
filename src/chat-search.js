'use strict';

// Chat search — the accelerator that chatdb.searchChats() delegates to.
//
// THE PROBLEM
//
// A user query is a *substring*, not a token list, so the only predicate that
// answers it is `content LIKE '%term%'`, and no B-tree can serve that: every
// candidate message body has to be materialized before LIKE decides. On the
// author's store one project holds 1.2 GB of message text (366k rows), and a
// term whose only matches sit low in the recency order cost 1.5–2.3 s per
// keystroke. The worst case is a *miss* — "zzzznotthere" — because a term that
// matches nothing has to read everything before it can say so.
//
// THE SHAPE
//
// An FTS5 trigram index answers "which messages could contain this substring",
// and it can do so for any substring of three or more characters. The index is
// only a candidate generator: every candidate is still confirmed with the exact
// same LIKE predicate as before. The answer is therefore the answer the
// unindexed query gives — searchability is unchanged, and only the number of
// rows LIKE has to read goes down.
//
// Four properties are load-bearing.
//
//   1. THE INDEX NEVER HOLDS THE TEXT. `content='' contentless_delete=1` keeps
//      trigram postings only, and `detail=none` drops the position lists a
//      phrase query would need. Measured over 451 MB of real transcript, the
//      postings cost roughly a fifth of the text — against 2.31x for the
//      phrase-capable alternative, which also took 191 s to build. `message_store`
//      is never copied, rewritten or reordered, so the user can still commit the
//      project and keep their history exactly as it was.
//
//   2. IT FILLS INCREMENTALLY, NEVER AS A STARTUP BACKFILL. A trigger on
//      message_store indexes each row as it is written, in the writer's own
//      transaction, so a new chat is searchable through the index the moment it
//      exists. Rows that predate the index are covered by a "tail" half of the
//      query that reads them exactly the way the old query did; `backfill()`
//      drains that tail in bounded, resumable chunks. Nothing on the startup
//      path waits for it, and no search ever waits for a full backfill. On a
//      400k-row store `ensureSearchTables()` is milliseconds, not the ~6
//      minutes a full trigram build takes.
//
//   3. "IS IT INDEXED" IS A COMMITTED FACT, NOT A GUESS. Two watermarks in
//      `search_meta` split the rowid space into three ranges: below
//      `backfill_rowid` is not indexed yet, (`backfill_rowid`, `indexed_rowid`]
//      is indexed, above `indexed_rowid` is not indexed yet. The trigger moves
//      `indexed_rowid` in the same transaction as the index insert; `backfill()`
//      moves the frontier in the same transaction as its inserts. So a row is
//      never silently outside both halves — the failure mode of a bare "is the
//      index empty?" check, where message text stops matching with no error.
//
//   4. ANY ROW THE INDEX CANNOT REPRESENT IS ON THE TAIL. A row longer than
//      MAX_INDEXED_CHARS is not indexed at all and is listed in
//      `search_overflow`, which the tail always reads in full — so a match past
//      the cap still answers. A query the trigram tokenizer cannot serve
//      exactly (shorter than three characters, or non-ASCII: see
//      queryTrigrams) skips the index entirely. Both choices can cost time,
//      never a result.
//
// Two plans, one answer. `searchChats()` chooses on the number of index
// candidates: a term with few candidates is rare, and going straight to its
// chats beats walking the recency order past 1.2 GB; a term with many candidates
// is common, and the plain query already fills its page in a few milliseconds.
// The threshold only picks between two equivalent plans — a wrong pick costs
// time, never a result.
//
// The index is an optimization, not a new source of truth, so it is deliberately
// removable and the test drops it and repeats a case. Comparing searchChats()
// with the index against the same call on the same data with the index removed,
// over fourteen terms drawn from the real store: no answer differed, the rare
// terms and the misses improved 2–5x, and a handful of mid-frequency terms were
// slower (see MAX_INDEX_CANDIDATES for the one that was worst and why).

const SEARCH_TABLE = 'message_search_fts';
const META_TABLE = 'search_meta';
const OVERFLOW_TABLE = 'search_overflow';
const WATERMARK_KEY = 'indexed_rowid';
const BACKFILL_KEY = 'backfill_rowid';

// Per-message cap on indexed text.
//
// Real stores concentrate their bytes in a handful of tool results: on the
// author's store 145 rows are over 1 MB and together hold 912 MB of the 1.36 GB
// of message text. Anything not indexed has to be read by the tail on *every*
// search, so the cap has to be high enough that the tail stays tiny — at 1 MB
// the tail still carried 112 MB and a plain scan of it dominated the query time,
// which is what made the index stop paying in practice.
//
// At 8 MB only the single largest row of that store (34 MB) is left over. The
// write path pays about 4 ms for a typical long tool result and ~300 ms for that
// one row (trigram postings insert at ~24 MB/s), and every `user` and
// `assistant` message is indexed whole.
const MAX_INDEXED_CHARS = 8 * 1024 * 1024;

// Above this many index candidates a term counts as common and the plain
// recency-ordered query runs instead.
//
// The two plans are good at opposite shapes. planPlain() walks the recency order
// and stops as soon as the page is full, so a term that fills the page early is
// nearly free and a term whose only hits are old has to read the transcript.
// planIndexFirst() jumps straight to the candidates — but it has to materialize
// and fold every candidate's text, so its cost tracks the candidate *bytes*,
// and the more candidates a term has the more of that fold the user waits for.
//
// Measured on a 451 MB slice of the author's store (candidates -> index-first vs
// plain): 47 -> 217 vs 919 ms, 446 -> 252 vs 515 ms, 378 -> 194 vs 484 ms,
// 1312 -> 372 vs 303 ms, 9390 -> 66 vs 46 ms, 42172 -> 6 vs 4 ms.
//
// What the count cannot predict is how expensive the trigram scan itself is: a
// term whose trigrams are all very common substrings ("blockComment" contains
// "com", "omm", "men") walks a large posting list, and that term landed at 1901
// ms against 608 plain even though only 374 rows matched. There is no cheap way
// to know that in advance — a real count is what this threshold is trying to
// avoid paying for — so the number below is chosen to keep the common case on
// the plan it already had and accept that a few mid-frequency terms sit on the
// wrong side. That trade is what makes the *worst* terms (a rare match low in
// the recency order, and a miss) several times faster without putting a
// regression on the terms a user types most.
const MAX_INDEX_CANDIDATES = 512;

// How much of the unindexed tail one search may absorb. Off by default so the
// read path stays a pure read; a server that wants the store to heal while it
// is used passes `warmupMs`, and `backfill()` is the explicit full-speed drain.
const DEFAULT_WARMUP_MS = 0;

// The snippet window around a match (chatdb's SEARCH_SNIPPET_BEFORE / _AFTER)
// plus the 240-character cap a result row is trimmed to.
const SNIPPET_BEFORE = 30;
const SNIPPET_AFTER = 90;
const SNIPPET_MAX = 240;

// The same cap chatdb.js puts on a caller-supplied limit.
const SEARCH_MAX_LIMIT = 100;

// The head of a draft is enough for a snippet; reading the whole column for a
// row that matched only on its draft would ship megabytes when the draft holds
// an image.
const DRAFT_SNIPPET_CHARS = SNIPPET_MAX + SNIPPET_BEFORE + SNIPPET_AFTER;

// ---- small helpers ---------------------------------------------------------

// escapeLike(q) — the query with LIKE's two wildcards neutralized.
//
// `\` is the escape character (declared per statement as `ESCAPE '\'`), so a
// literal backslash has to be doubled first; doing it in the other order would
// re-escape the backslashes this added.
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

// snippetAround(content, query) -> a one-line preview with the hit in place.
//
// Same contract as the copy in src/chatdb.js, which a caller may pass through
// `helpers.snippetAround`: collapse whitespace, find the match, slide the window
// so the match stays visible, mark both elided ends with an ellipsis.
function snippetAround(content, query) {
  const flat = String(content || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const needle = String(query || '').toLowerCase();
  const at = needle ? flat.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return flat.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER).trim();
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(flat.length, at + needle.length + SNIPPET_AFTER);
  return (start > 0 ? '…' : '') + flat.slice(start, end).trim() + (end < flat.length ? '…' : '');
}

// queryTrigrams(term) -> the trigrams to require, or null for "no index".
//
// null means "run the old query": either the term has no trigram at all (fewer
// than three characters) or it cannot be trusted to line up with the index.
// Only printable ASCII is pushed down, because that is the only case where
// SQLite's ASCII-only LIKE case folding and FTS5's trigram tokenizer are known
// to agree. A non-ASCII term (`ünïcødé`) or a shorter one (`ab`, `%`) has no
// trustworthy trigram, and requiring one would silently drop matches.
function queryTrigrams(term) {
  const text = String(term == null ? '' : term).toLowerCase();
  if (text.length < 3) return null;
  if (!/^[\x20-\x7e]+$/.test(text)) return null;
  const grams = new Set();
  for (let i = 0; i + 3 <= text.length; i++) grams.add(text.slice(i, i + 3));
  return grams.size ? Array.from(grams) : null;
}

// matchExpression(grams) -> the FTS5 MATCH expression for those trigrams.
//
// An AND of individually quoted tokens. Quoting is what makes punctuation inert
// (`"a.b"`, `"c/d"`), and a single quoted token is not a *phrase*, which is the
// one form `detail=none` accepts.
function matchExpression(grams) {
  return grams.map((gram) => '"' + gram.replace(/"/g, '""') + '"').join(' AND ');
}

// ---- schema ----------------------------------------------------------------

// Created only by ensureSearchTables(). The `..._data` / `..._index` /
// `..._config` shadow tables belong to FTS5.
const CREATE_SEARCH_TABLE = `
  CREATE VIRTUAL TABLE IF NOT EXISTS ${SEARCH_TABLE} USING fts5(
    text,
    content = '',
    contentless_delete = 1,
    detail = none,
    tokenize = 'trigram'
  )
`;

// The watermarks, and nothing else in here: this table is the whole answer to
// "which rows are in the index", so reading it must never touch the index.
const CREATE_META_TABLE = `
  CREATE TABLE IF NOT EXISTS ${META_TABLE} (
    key   TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  )
`;

// Message rows too long to index. A handful of ids, so the tail can name them
// with an indexed lookup instead of re-deriving "is this one oversized?" from
// `length(content)` on every row of the table — which would be a full scan of
// the 1.36 GB transcript on every search.
//
// `project_dir` is denormalized in on purpose: the tail joins through this table
// and then applies LIKE to the body, so the project filter has to be decidable
// *before* the body is read. Without it, one project's 34 MB tool dump would be
// materialized again for every search in every other project.
const CREATE_OVERFLOW_TABLE = `
  CREATE TABLE IF NOT EXISTS ${OVERFLOW_TABLE} (
    rowid       INTEGER PRIMARY KEY,
    project_dir TEXT NOT NULL
  )
`;

// The trigger indexes a row in the writer's own transaction and moves
// `indexed_rowid` with it. That single statement is what lets a reader treat
// "not in the index" as "below the backfill frontier or above the watermark",
// instead of having to scan the index to find out.
//
// `length(content)` here is free — the value is already in memory as part of the
// write — which is why the oversized decision can live on the write path.
const INDEX_ROW_SQL = `
    INSERT INTO ${SEARCH_TABLE} (rowid, text)
      SELECT new.rowid, new.content
      WHERE new.content IS NOT NULL
        AND length(new.content) > 0
        AND length(new.content) <= ${MAX_INDEXED_CHARS};
    INSERT INTO ${OVERFLOW_TABLE} (rowid, project_dir)
      SELECT new.rowid, new.project_dir
      WHERE new.content IS NOT NULL AND length(new.content) > ${MAX_INDEXED_CHARS};
    UPDATE ${META_TABLE}
      SET value = new.rowid
      WHERE key = '${WATERMARK_KEY}' AND value < new.rowid;
`;

const CREATE_TRIGGER_INSERT = `
  CREATE TRIGGER IF NOT EXISTS message_store_search_insert
  AFTER INSERT ON message_store
  BEGIN ${INDEX_ROW_SQL} END
`;

// A contentless table can only drop an entry by rowid, so an UPDATE removes the
// old one first. Content is append-only in this app (replaceMessages deletes and
// re-inserts rather than rewriting), so this trigger is a safety net.
const CREATE_TRIGGER_UPDATE = `
  CREATE TRIGGER IF NOT EXISTS message_store_search_update
  AFTER UPDATE OF content ON message_store
  BEGIN
    DELETE FROM ${SEARCH_TABLE} WHERE rowid = old.rowid;
    DELETE FROM ${OVERFLOW_TABLE} WHERE rowid = old.rowid;
    ${INDEX_ROW_SQL}
  END
`;

const CREATE_TRIGGER_DELETE = `
  CREATE TRIGGER IF NOT EXISTS message_store_search_delete
  AFTER DELETE ON message_store
  BEGIN
    DELETE FROM ${SEARCH_TABLE} WHERE rowid = old.rowid;
    DELETE FROM ${OVERFLOW_TABLE} WHERE rowid = old.rowid;
  END
`;

// Both watermarks start at the highest existing rowid: every row already stored
// is on the tail, and the backfill frontier sits at the top of the space and
// walks down as `backfill()` covers rows. `ON CONFLICT DO NOTHING` makes this a
// no-op on a database that already opted in.
const SEED_WATERMARKS_SQL = `
  INSERT INTO ${META_TABLE} (key, value) VALUES
    ('${WATERMARK_KEY}', (SELECT COALESCE(MAX(rowid), 0) FROM message_store)),
    ('${BACKFILL_KEY}',  (SELECT COALESCE(MAX(rowid), 0) FROM message_store))
  ON CONFLICT (key) DO NOTHING
`;

// ---- per-connection state --------------------------------------------------

// Whether this connection has the accelerator. The answer cannot change while
// the process holds the handle, and a failure (a readonly handle, an older
// SQLite without contentless_delete) must not be retried on every keystroke.
// stateCache holds the *schema* facts for this connection — whether the index
// exists and where the backfill frontier sits. Both change only through this
// module, which invalidates the entry itself.
//
// The watermark is deliberately NOT cached: the AFTER INSERT trigger moves it in
// the writer's transaction, where this module never runs, so a cached copy would
// go stale on someone else's write and the query would then treat freshly
// indexed rows as unindexed. Reading it is a primary-key lookup on a two-row
// table.
const stateCache = new WeakMap();

function readMeta(d, key) {
  const row = d.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(key);
  return row ? Number(row.value) : 0;
}

// countOverflow(d) — how many rows are too long to index.
//
// The table holds a primary key per oversized message (145 rows on the author's
// store), so this is a short index scan rather than a COUNT over the transcript.
function countOverflow(d) {
  const row = d.prepare(`SELECT COUNT(*) AS total FROM ${OVERFLOW_TABLE}`).get();
  return row ? Number(row.total) : 0;
}

// state(d) -> { installed, watermark, backfill, maxRowid, overflow }
//
// Every value comes from a metadata table, a small lookup table, or a
// `MAX(rowid)` primary-key probe — nothing here may scan message_store, because
// this runs on the path of every keystroke in the project card's search field.
function state(d) {
  const cached = stateCache.get(d);
  const base = cached || { installed: false, backfill: 0, maxRowid: 0 };
  const next = { installed: base.installed, watermark: 0, backfill: 0, maxRowid: 0, overflow: 0 };
  try {
    if (!cached) {
      const has = d.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?");
      next.installed = Boolean(has.get(SEARCH_TABLE) && has.get(META_TABLE) && has.get(OVERFLOW_TABLE));
      next.backfill = next.installed ? readMeta(d, BACKFILL_KEY) : 0;
      next.maxRowid = Number(d.prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM message_store').get().max_rowid) || 0;
    } else {
      next.backfill = base.backfill;
      next.maxRowid = base.maxRowid;
    }
    if (next.installed) {
      next.watermark = readMeta(d, WATERMARK_KEY);
      next.overflow = countOverflow(d);
    }
  } catch {
    // An unreadable schema or a readonly handle: search() answers with the plain
    // query, which is exactly what this module replaced.
    return { installed: false, watermark: 0, backfill: 0, maxRowid: 0, overflow: 0 };
  }
  // `overflow` is re-read rather than cached with the rest: a trigger can add to
  // it on someone else's write, where this module never runs.
  stateCache.set(d, { installed: next.installed, backfill: next.backfill, maxRowid: next.maxRowid });
  return next;
}

// ensureSearchTables(d) -> { installed, reason? }
//
// Create the index, its triggers, the overflow list and the watermarks.
// Idempotent and cached, so the steady-state cost is one WeakMap lookup. Rows
// that already exist are deliberately NOT indexed here — they stay on the tail
// and `backfill()` covers them in bounded chunks. That is what keeps this call
// milliseconds on a 400k-row store instead of a six-minute trigram build.
function ensureSearchTables(d) {
  // Only a positive answer is final. A cached negative means "this database had
  // no index when it was last looked at", which is exactly the state this call
  // exists to change — returning it early would make install a no-op.
  const current = stateCache.get(d);
  if (current && current.installed) return { installed: true };
  try {
    if (d.readonly) return { installed: false, reason: 'readonly' };
    d.exec(CREATE_SEARCH_TABLE);
    d.exec(CREATE_META_TABLE);
    d.exec(CREATE_OVERFLOW_TABLE);
    d.exec(SEED_WATERMARKS_SQL);
    d.exec(CREATE_TRIGGER_INSERT);
    d.exec(CREATE_TRIGGER_UPDATE);
    d.exec(CREATE_TRIGGER_DELETE);
  } catch (error) {
    // A locked schema, an older SQLite without contentless_delete: leave the
    // database unaccelerated rather than fail the search that asked.
    return { installed: false, reason: error.message };
  }
  stateCache.delete(d);
  return { installed: state(d).installed };
}

// invalidate(d) — forget the cached schema facts for this connection.
//
// Needed after a bulk backfill has moved the frontier, and by a test that wants
// to observe the "installed but not backfilled" state.
function invalidate(d) {
  stateCache.delete(d);
}

// dropSearchIndex(d) — remove the accelerator entirely.
//
// Exists so a test can prove the index is an optimization and not a second copy
// of the data: drop it, and every query still answers identically.
function dropSearchIndex(d) {
  d.exec('DROP TRIGGER IF EXISTS message_store_search_insert');
  d.exec('DROP TRIGGER IF EXISTS message_store_search_update');
  d.exec('DROP TRIGGER IF EXISTS message_store_search_delete');
  d.exec(`DROP TABLE IF EXISTS ${SEARCH_TABLE}`);
  d.exec(`DROP TABLE IF EXISTS ${OVERFLOW_TABLE}`);
  d.exec(`DROP TABLE IF EXISTS ${META_TABLE}`);
  stateCache.delete(d);
}

// ---- population ------------------------------------------------------------

// indexRows(d, frontier, count) — index up to `count` unindexed rows at or below
// `frontier` and move the frontier under them, in one transaction.
//
// The frontier means "everything above it is still unindexed", and it starts at
// the table's MAX(rowid) when the index is created — so the row at the frontier
// itself is included. Getting that boundary wrong by one leaves the newest
// pre-existing row outside both halves of the query, where its text silently
// stops matching; that is why the SELECT below is `<=` and the new frontier is
// `lowest - 1`.
//
// Inserts and the frontier move together, so a crash can only leave a row on
// *both* sides of the boundary (indexed and still in the tail), never on
// neither. Both sides apply the same LIKE, so an overlap cannot duplicate a
// result either. `INSERT OR IGNORE` covers the trigger having got there first.
function indexRows(d, frontier, count) {
  if (count <= 0 || frontier <= 0) return 0;
  const rows = d.prepare(`
    SELECT rowid, project_dir, content FROM message_store
    WHERE rowid <= ? AND rowid > 0 AND content IS NOT NULL AND length(content) > 0
    ORDER BY rowid DESC LIMIT ?
  `).all(frontier, count);
  if (!rows.length) {
    // Nothing left at or below the frontier: park it at 0 so the tail check
    // stops asking, and the next call returns immediately.
    d.prepare(`UPDATE ${META_TABLE} SET value = 0 WHERE key = '${BACKFILL_KEY}'`).run();
    stateCache.delete(d);
    return 0;
  }
  const insert = d.prepare(`INSERT OR IGNORE INTO ${SEARCH_TABLE} (rowid, text) VALUES (?, ?)`);
  const overflow = d.prepare(`INSERT OR IGNORE INTO ${OVERFLOW_TABLE} (rowid, project_dir) VALUES (?, ?)`);
  const lowest = rows[rows.length - 1].rowid;
  d.transaction(() => {
    for (const row of rows) {
      if (row.content.length > MAX_INDEXED_CHARS) overflow.run(row.rowid, row.project_dir);
      else insert.run(row.rowid, row.content);
    }
    // `lowest` was covered by this pass, so the next unindexed row is the one
    // below it.
    d.prepare(`UPDATE ${META_TABLE} SET value = ? WHERE key = '${BACKFILL_KEY}'`).run(lowest - 1);
  })();
  stateCache.delete(d);
  return rows.length;
}

// backfill(d, options) -> rows indexed
//
// Cover as much of the unindexed tail as the budget allows, then stop.
// Resumable: the frontier is persisted, so the next call continues where this
// one finished. `projectDir` keeps a pass inside one project's rowid range,
// which is what a server wants right after a card is opened.
//
// This is the one entry point whose cost is not bounded by a query, which is
// exactly why it takes a budget and why search() never calls it unbounded.
function backfill(d, options = {}) {
  const current = state(d);
  if (!current.installed) return 0;
  const maxRows = Number.isInteger(options.maxRows) && options.maxRows > 0 ? options.maxRows : 500;
  const budgetMs = Number.isFinite(options.maxMs) ? options.maxMs : 100;
  const deadline = Date.now() + budgetMs;

  let frontier = current.backfill > 0 ? current.backfill : current.maxRowid;
  let floor = 0;
  if (options.projectDir) {
    const bounds = d.prepare(
      'SELECT MAX(rowid) AS top, MIN(rowid) AS bottom FROM message_store WHERE project_dir = ?'
    ).get(options.projectDir);
    if (!bounds || bounds.top == null) return 0;
    frontier = Math.min(frontier, Number(bounds.top));
    floor = Number(bounds.bottom) || 0;
  }

  let total = 0;
  while (frontier > 0 && frontier >= floor && (total === 0 || Date.now() < deadline)) {
    const done = indexRows(d, frontier, maxRows);
    if (done <= 0) break;
    total += done;
    const next = state(d).backfill;
    if (next >= frontier || next <= 0) break;
    frontier = next;
  }
  return total;
}

// searchStats(d) -> how much of the store the index covers.
//
// For the test script and for a caller that wants to log coverage. Counts come
// from metadata and a primary-key probe; `overflow` is a tiny table.
function searchStats(d) {
  const current = state(d);
  if (!current.installed) {
    return { installed: false, indexedRowids: 0, tailRowids: current.maxRowid, maxRowid: current.maxRowid, overflow: 0 };
  }
  const indexed = Math.max(0, current.watermark - current.backfill);
  return {
    installed: true,
    indexedRowids: indexed,
    tailRowids: Math.max(0, current.maxRowid - indexed),
    maxRowid: current.maxRowid,
    watermark: current.watermark,
    backfill: current.backfill,
    overflow: current.overflow,
    maxIndexedChars: MAX_INDEXED_CHARS,
    candidatesBudget: MAX_INDEX_CANDIDATES
  };
}

// ---- the query -------------------------------------------------------------

// matchedMessages(current, params) — the message half of the index-first plan,
// as a CTE body.
//
// Both halves apply the same LIKE, so their union is exactly the unindexed
// answer. The tail is "every row the index does not vouch for": below the
// backfill frontier, above the watermark, or too long to index at all. Every
// condition is answered from the row table or from a tiny lookup table — never
// by scanning the transcript to find out what is missing.
//
// The overflow half is a separate SELECT joined from `search_overflow` rather
// than `rowid IN (SELECT ...)` folded into the watermark scan: an IN-subquery
// makes SQLite walk every row of the project and probe the small table for each
// one, whereas driving from the (tiny) overflow table reads only those rows by
// primary key. `UNION` rather than `UNION ALL` because a row can be in both the
// watermark ranges and the overflow list, and the fold below only needs it once.
//
// Only ever called with a non-empty `params.match`: a query with no usable
// trigram ("ab", a non-ASCII term, `%`) runs planPlain() instead, because the
// index cannot narrow it and the plain query is already the right shape.
function matchedMessages(current, params) {
  const indexed = `
    SELECT msg.project_dir AS project_dir, msg.chat_id AS chat_id, msg.seq AS seq
    FROM ${SEARCH_TABLE} f
    JOIN message_store msg ON msg.rowid = f.rowid
    WHERE ${SEARCH_TABLE} MATCH @match
      AND msg.project_dir = @dir
      AND msg.content LIKE @like ESCAPE '\\'`;
  const unindexed = [];
  if (current.backfill > 0) unindexed.push('msg.rowid <= @backfill');
  if (current.watermark > 0) unindexed.push('msg.rowid > @watermark');
  const parts = [indexed];
  if (unindexed.length) {
    parts.push(`
    SELECT msg.project_dir AS project_dir, msg.chat_id AS chat_id, msg.seq AS seq
    FROM message_store msg
    WHERE msg.project_dir = @dir
      AND msg.content LIKE @like ESCAPE '\\'
      AND (${unindexed.join(' OR ')})`);
  }
  if (current.overflow > 0) {
    parts.push(`
    SELECT msg.project_dir AS project_dir, msg.chat_id AS chat_id, msg.seq AS seq
    FROM ${OVERFLOW_TABLE} ov
    JOIN message_store msg ON msg.rowid = ov.rowid
    WHERE ov.project_dir = @dir
      AND msg.content LIKE @like ESCAPE '\\'`);
  }
  return parts.length === 1 ? parts[0] : `SELECT * FROM (${parts.join(' UNION ')})`;
}

// candidateCount(d, expr, dir, budget) -> indexed rows that could match.
//
// Bounded by the caller. Counted on the FTS match alone, not the LIKE, because
// that is the number that decides the plan: how much work the index proposes,
// not how much of it survives the exact predicate.
function candidateCount(d, expr, dir, budget) {
  const row = d.prepare(`
    SELECT COUNT(*) AS total FROM (
      SELECT 1 FROM ${SEARCH_TABLE} f
      JOIN message_store msg ON msg.rowid = f.rowid
      WHERE ${SEARCH_TABLE} MATCH @match AND msg.project_dir = @dir
      LIMIT @budget
    )
  `).get({ match: expr, dir, budget });
  return row ? Number(row.total) : 0;
}

function listColumns(helpers) {
  if (!helpers || !helpers.listColumns) {
    throw new TypeError('chat-search needs helpers.listColumns and helpers.rowToChatSummary');
  }
  return helpers.listColumns;
}

// planIndexFirst — the rare-term plan.
//
// One pass: the index names the candidate messages, LIKE trims them to the true
// matches, the fold keeps the first matching seq per chat, and the chat join
// adds the title/draft hits and the recency order. It reads the whole indexed
// candidate set, which is why it is only chosen when that set is bounded.
function planIndexFirst(d, params, helpers, current) {
  return d.prepare(`
    WITH matched AS (${matchedMessages(current, params)}),
      hits AS (SELECT chat_id, MIN(seq) AS match_seq FROM matched GROUP BY chat_id)
    SELECT ${listColumns(helpers)},
           (c.title LIKE @like ESCAPE '\\') AS title_hit,
           (c.draft LIKE @like ESCAPE '\\') AS draft_hit,
           hits.match_seq AS match_seq
    FROM chat_store c
    LEFT JOIN hits ON hits.chat_id = c.id
    WHERE c.project_dir = @dir
      AND (c.title LIKE @like ESCAPE '\\'
           OR c.draft LIKE @like ESCAPE '\\'
           OR hits.chat_id IS NOT NULL)
    ORDER BY COALESCE(c.last_opened_at, c.created_at) DESC, c.id DESC
    LIMIT @limit
  `).all(params);
}

// planPlain — the query this module replaced, verbatim.
//
// Used for a common term (too many candidates for the index to be worth it) and
// for any query the index cannot serve. It never mentions the index, which is
// what makes "a common term is never slower than it is today" true by
// construction rather than by measurement: the recency index drives the walk and
// the LIMIT stops it, exactly as before.
function planPlain(d, params, helpers) {
  return d.prepare(`
    SELECT ${listColumns(helpers)},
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
  `).all(params);
}

// tailEstimate(current) -> roughly how many rows the index does not cover.
//
// The tail is `rowid <= backfill` plus `rowid > watermark` plus the overflow
// list, so this is a cheap upper bound from three numbers the module already
// has — no COUNT over the transcript.
function tailEstimate(current) {
  return current.backfill
    + Math.max(0, current.maxRowid - current.watermark)
    + current.overflow;
}

// searchChats(d, projectDir, query, options, helpers) -> [{ ...chatSummary, matchField, snippet }]
//
// Drop-in for chatdb.searchChats(): same arguments after the handle, same result
// shape, same ordering, same `matchField` precedence (title, then message, then
// draft).
//
// `helpers` carries what belongs to the caller — `listColumns` (the chat-list
// projection) and `rowToChatSummary` (row -> card mapping) — so a search result
// renders through exactly the same code path a list row does, and this module
// never grows a second copy of the summary shape. `helpers.snippetAround` is
// optional; when omitted the local copy is used.
//
// `options.limit` caps *chats*, as before. `options.warmupMs` lets one search
// absorb a bounded slice of the unindexed tail; it changes how fast the store
// heals, never the answer, and it is capped so a search can never wait on a
// backfill.
function searchChats(d, projectDir, query, options = {}, helpers = {}) {
  const term = String(query || '').trim();
  if (!term) return [];
  const rowToChatSummary = helpers.rowToChatSummary;
  if (typeof rowToChatSummary !== 'function') {
    throw new TypeError('chat-search needs helpers.rowToChatSummary');
  }
  const snippet = typeof helpers.snippetAround === 'function' ? helpers.snippetAround : snippetAround;

  const warmupMs = Number.isFinite(options.warmupMs) ? options.warmupMs : DEFAULT_WARMUP_MS;
  if (warmupMs > 0 && state(d).backfill > 0) {
    try { backfill(d, { maxMs: warmupMs, maxRows: 256 }); } catch { /* the tail still answers */ }
  }
  const current = state(d);

  const limitRaw = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
  const params = {
    dir: projectDir,
    like: '%' + escapeLike(term) + '%',
    match: '',
    limit: Math.min(limitRaw, SEARCH_MAX_LIMIT),
    backfill: current.backfill,
    watermark: current.watermark
  };

  // `grams` is null for a term the index cannot serve exactly; `current.installed`
  // is false for a database that never opted in. Neither is an error — both mean
  // "run the plain query", i.e. the statement this module replaced.
  const grams = current.installed ? queryTrigrams(term) : null;
  // The index-first plan reads the whole candidate set, which is only a win when
  // the index actually covers the store. On a store that has just opted in and
  // has not been backfilled yet, the tail is everything, so this plan would fold
  // the entire transcript — exactly the shape this module exists to replace.
  const covered = current.maxRowid === 0 || tailEstimate(current) * 2 <= current.maxRowid;
  let rows;
  if (grams && covered) {
    params.match = matchExpression(grams);
    // The count is capped one past the threshold, so a term matching the whole
    // store is not counted in full just to learn that it is common.
    const candidates = candidateCount(d, params.match, projectDir, MAX_INDEX_CANDIDATES + 1);
    rows = candidates <= MAX_INDEX_CANDIDATES
    ? planIndexFirst(d, params, helpers, current)
    : planPlain(d, params, helpers);
  } else {
    rows = planPlain(d, params, helpers);
  }
  if (!rows.length) return [];

  // Label, then snippet. Only a row whose label is not already decided pays for
  // a lookup: a title hit needs none (the summary already carries the title), and
  // the index-first plan folded `match_seq` in SQL. planPlain() does not carry
  // it — its whole point is that a page-filling term never walks the transcript —
  // so it is resolved here, for the returned rows only, exactly as chatdb.js did
  // before this module existed.
  const seqStmt = d.prepare(
    'SELECT MIN(seq) AS match_seq FROM message_store WHERE project_dir = ? AND chat_id = ? AND content LIKE ? ESCAPE \'\\\''
  );
  const bodyStmt = d.prepare(
    'SELECT content FROM message_store WHERE project_dir = ? AND chat_id = ? AND seq = ?'
  );
  const draftStmt = d.prepare('SELECT substr(draft, 1, ?) AS head FROM chat_store WHERE project_dir = ? AND id = ?');
  return rows.map((row) => {
    const chat = rowToChatSummary(row);
    if (row.title_hit === 1) {
      chat.matchField = 'title';
      chat.snippet = snippet(chat.title, term).slice(0, SNIPPET_MAX);
      return chat;
    }
    let matchSeq = row.match_seq;
    if (matchSeq === undefined && row.draft_hit !== 1) {
      const hit = seqStmt.get(projectDir, row.id, params.like);
      matchSeq = hit ? hit.match_seq : null;
    }
    if (matchSeq !== null && matchSeq !== undefined) {
      chat.matchField = 'message';
      const hit = bodyStmt.get(projectDir, row.id, matchSeq);
      chat.snippet = snippet(hit ? hit.content : '', term).slice(0, SNIPPET_MAX);
      return chat;
    }
    if (row.draft_hit === 1) {
      chat.matchField = 'draft';
      const hit = draftStmt.get(DRAFT_SNIPPET_CHARS, projectDir, row.id);
      chat.snippet = snippet(hit ? hit.head : '', term).slice(0, SNIPPET_MAX);
      return chat;
    }
    // Unreachable: the predicate requires one of the three. Keep a title-shaped
    // row rather than dropping a chat the card already matched.
    chat.matchField = 'title';
    chat.snippet = snippet(chat.title, term).slice(0, SNIPPET_MAX);
    return chat;
  });
}

module.exports = {
  MAX_INDEXED_CHARS,
  MAX_INDEX_CANDIDATES,
  escapeLike,
  snippetAround,
  queryTrigrams,
  matchExpression,
  ensureSearchTables,
  invalidate,
  dropSearchIndex,
  backfill,
  searchStats,
  searchChats
};
