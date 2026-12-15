// The run list's jump (frontend/src/components/chat/jumpToRun.js): load older
// pages until the run's row exists, then scroll to it.
import assert from 'node:assert/strict';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { normalizeTranscriptRows } from '../frontend/src/components/chat/transcriptModel.js';
import { useVariableVirtualList } from '../frontend/src/components/chat/useVariableVirtualList.js';
import { findRowBySeq, findToolCard, jumpToSeq } from '../frontend/src/components/chat/jumpToRun.js';

// A transcript with rows by seq; loadOlder reveals the next ten older seqs.
function transcript(visibleFrom, oldest = 0) {
  const rows = new Map();
  const add = (seq) => rows.set(seq, { seq });
  for (let s = visibleFrom; s <= 99; s++) add(s);
  return {
    rows,
    root: { querySelector: (sel) => { const m = sel.match(/data-seq="(\d+)"/); return m && rows.get(Number(m[1])) || null; } },
    hasMore: () => visibleFrom > oldest,
    async loadOlder() {
      const from = Math.max(oldest, visibleFrom - 10);
      for (let s = from; s < visibleFrom; s++) add(s);
      const inserted = visibleFrom > from;
      visibleFrom = from;
      return inserted;
    }
  };
}

const noWait = async () => {};
const landed = [];
const options = (t, seq) => ({ root: t.root, seq, hasMore: t.hasMore, loadOlder: () => t.loadOlder(), scrollTo: (row) => landed.push(row.seq), wait: noWait });

assert.equal(findRowBySeq(null, 3), null);
assert.equal(findRowBySeq({ querySelector() { return null; } }, NaN), null);

// Already on screen: no page is fetched.
let t = transcript(50);
let fetched = 0;
let ok = await jumpToSeq({ ...options(t, 70), loadOlder: async () => { fetched++; return false; } });
assert.deepEqual([ok, fetched, landed.at(-1)], [true, 0, 70]);

// Far above the loaded window: pages are pulled until it appears, and no further.
t = transcript(90);
ok = await jumpToSeq(options(t, 12));
assert.equal(ok, true);
assert.equal(landed.at(-1), 12);
assert.equal(t.hasMore(), true, 'it stopped as soon as the row existed');
assert.ok(t.rows.has(12) && !t.rows.has(1), 'older pages beyond it were not loaded');

// A message that does not exist ends when history runs out.
t = transcript(90);
ok = await jumpToSeq(options(t, 100000));
assert.equal(ok, false);
assert.equal(t.hasMore(), false, 'all of the history was searched first');

// The page latch is held by the background drain: wait and retry until it arrives.
t = transcript(90);
let calls = 0;
const busy = async () => { if (++calls < 4) return false; return t.loadOlder(); };
ok = await jumpToSeq({ ...options(t, 85), loadOlder: busy });
assert.deepEqual([ok, landed.at(-1)], [true, 85]);

// A load that never succeeds gives up at the deadline instead of spinning.
let time = 0;
ok = await jumpToSeq({ root: { querySelector: () => null }, seq: 5, hasMore: () => true, loadOlder: async () => false,
  scrollTo() {}, wait: async () => { time += 5000; }, now: () => time, timeoutMs: 20000 });
assert.equal(ok, false);

// A custom finder (the agent dock's tool card by call id) pages the same way.
t = transcript(90);
let found = null;
ok = await jumpToSeq({ ...options(t), find: () => (t.rows.has(40) ? { seq: 'card' } : null), flash: (el) => { found = el; } });
assert.deepEqual([ok, found && found.seq, landed.at(-1)], [true, 'card', 'card']);
assert.equal(findToolCard(null, 'x'), null);
assert.equal(findToolCard({ querySelector: (sel) => sel }, 'c1'), '.tool-card[data-tool-id="c1"]');

// Run the real virtual hook with a DOM-shaped scroller. Only rows in the
// hook's output are discoverable; do not rely on a native scroll event.
{
  globalThis.document = {};
  const host = {};
  let visible = [];
  let jumps = 0;
  const root = {
    scrollTop: 0, scrollHeight: 15000, clientHeight: 400, clientTop: 0,
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ top: 0 }),
    scrollTo({ top }) { jumps++; this.scrollTop = top; },
    querySelector(selector) {
      if (selector === '.chat-view__virtual-spacer') {
        return { getBoundingClientRect: () => ({ top: 90 - this.scrollTop }) };
      }
      return visible.find(({ item }) => selector === `[data-seq="${item.seq}"]` ||
        selector === `.tool-card[data-tool-id="${item.toolCallId}"]`) || null;
    }
  };
  const refs = { transcript: { current: root }, pinnedToBottom: { current: true }, jumpBtn: { current: null } };
  function List({ items }) {
    visible = useVariableVirtualList({ items, scrollRef: refs.transcript, chatRefs: refs }).virtualRows;
    return null;
  }
  const messages = Array.from({ length: 200 }, (_, seq) => ({ role: 'user', seq, clientId: 'c' + seq, content: 'hello' }));
  messages[100] = { role: 'tool', phase: 'call', toolCallId: 'parent', name: 'subagent', seq: 100 };
  messages[101] = { role: 'tool', phase: 'result', toolCallId: 'parent', name: 'subagent', seq: 101, content: '{}' };
  const show = from => act(() => render(h(List, { items: normalizeTranscriptRows(messages.slice(from)) }), host));
  show(40);
  let flashed;
  let aligned;
  let clock = 0;
  const opts = {
    root, hasMore: () => true, loadOlder: () => assert.fail('already loaded'),
    scrollTo: row => { aligned = row; }, flash: row => { flashed = row; },
    wait: async () => { clock += 16; }, now: () => clock, timeoutMs: 200
  };
  assert.equal(findRowBySeq(root, 45), null);
  assert.equal(await jumpToSeq({ ...opts, seq: 45 }), true);
  assert.equal(refs.pinnedToBottom.current, false, 'unpins before virtual navigation');
  assert.equal(aligned.item.seq, 45, 'find by seq even for a client-id key');
  assert.equal(root.scrollTop, 90 + aligned.offsetTop, 'includes header offset');
  assert.equal(flashed, aligned);

  // Exhausted history must still mount a completed agent's card and then
  // let the custom finder select its nested child.
  assert.equal(findToolCard(root, 'parent'), null);
  const child = {};
  const find = r => findToolCard(r, 'parent') && child;
  assert.equal(await jumpToSeq({ ...opts, callId: 'parent', find, hasMore: () => false }), true);
  assert.equal(aligned, child);
  assert.equal(flashed, child);
  assert.equal(jumps, 2);

  // A page prepend changes every index. Mount the first loaded row without
  // requesting any further pages and without waiting for the drain to end.
  let pages = 0;
  const loadOlder = async () => { assert.equal(++pages, 1); show(10); return true; };
  assert.equal(await jumpToSeq({ ...opts, seq: 10, loadOlder }), true);
  assert.equal(aligned.item.seq, 10);
  assert.equal(pages, 1);
  assert.equal(jumps, 3);
  assert.equal(await jumpToSeq({ ...opts, callId: 'parent' }), true);
  assert.equal(aligned.item.toolCallId, 'parent');
  assert.equal(jumps, 4);

  // Even when hasMore is already false, the last background prepend can
  // still be committing. Check the model again after the drain wait.
  const wait = async () => { if (pages === 1) { pages++; show(0); } };
  assert.equal(await jumpToSeq({ ...opts, seq: 0, hasMore: () => false, wait }), true);
  assert.equal(aligned.item.seq, 0);
  assert.equal(jumps, 5);
  // A missing child cannot be found by paging past its loaded parent.
  assert.equal(await jumpToSeq({ ...opts, callId: 'parent', find: () => null, wait: noWait }), false);
  assert.equal(jumps, 6, 'does not repeatedly yank the scroll position while mounting');
  act(() => render(null, host));
  assert.equal(root._revealVirtualRow, undefined, 'unmount removes the lookup');
  delete globalThis.document;
}

console.log('jump to run: paging, drain, timeout, virtual seq and tool jumps passed');
