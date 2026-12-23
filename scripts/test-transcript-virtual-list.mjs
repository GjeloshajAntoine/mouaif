// Unit tests for the immutable transcript row model + isolated live tail store
// (frontend/src/components/chat/transcriptModel.js) and the variable-height
// virtual list math (frontend/src/components/chat/useVariableVirtualList.js).

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  normalizeTranscriptRows,
  layoutChatApps,
  stableRowKey,
  isRowPinned,
  isRunningSubagentRow,
  createLiveTailStore
} from '../frontend/src/components/chat/transcriptModel.js';
import {
  buildPrefixSums,
  findIndexAtOffset,
  projectAnchor,
  computeVirtualRange
} from '../frontend/src/components/chat/useVariableVirtualList.js';

// A prompt an agent sent with a chat tool is labelled with that agent or its
// model, not "user", by the mounted row component.
{
  const require = createRequire(import.meta.url);
  // transcript.js pulls in the app and router; a prompt row does not use it.
  const built = await build({
    stdin: {
      contents: "export { TranscriptRowView } from './TranscriptRows.jsx';",
      resolveDir: fileURLToPath(new URL('../frontend/src/components/chat', import.meta.url))
    },
    bundle: true, write: false, format: 'cjs', platform: 'node', external: ['preact', './transcript.js']
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(module, module.exports,
    (id) => (id === './transcript.js' ? {} : require(id)));
  // A prompt row has no hooks, so its tree can be read without a renderer.
  const find = (node, cls) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) return node.map((n) => find(n, cls)).find(Boolean) || null;
    return node.props.class === cls ? node : find(node.props.children, cls);
  };
  const roleOf = (origin) => {
    const [row] = normalizeTranscriptRows([{ role: 'user', content: 'Hi', seq: 1, origin }]);
    const view = module.exports.TranscriptRowView({ row });
    return find(view.type(view.props), 'chat-msg__role').props.children;
  };
  assert.equal(roleOf(undefined), 'user');
  assert.equal(roleOf({ kind: 'schedule', scheduleId: 's', run: 1 }), 'user');
  assert.equal(roleOf({ kind: 'agent', modelId: 'gpt-5', providerId: 'openai' }), 'gpt-5');
  assert.equal(roleOf({ kind: 'agent', agent: 'reviewer', modelId: 'gpt-5' }), 'reviewer', 'a named agent wins over its model');
  assert.equal(roleOf({ kind: 'agent', chatId: 'calling-chat' }), 'agent', 'the caller is unknown');
}

// A saved open and an optimistic reopen must not compete for one iframe.
{
  const app = (toolCallId, content, ok = true) => ({ role: 'tool', phase: 'result',
    toolCallId, name: 'show_chat_app', ok, content });
  const messages = [
    { ...app('first', JSON.stringify({ path: './a.html', name: 'A', inline: true })), name: 'create_mcp_app' },
    app('second', { path: 'b.html' }),
    app('again', { path: 'a.html', name: 'On-the-fly app' }),
    app('draft', { path: 'a.html', chatId: 'draft' }),
    app('failed', { path: 'a.html' }, false),
    app('send', { mode: 'message', message: 'hi' }),
    { role: 'assistant', content: 'Done', seq: 10 }
  ];
  const { list, bottomApp } = layoutChatApps(normalizeTranscriptRows(messages));
  assert.equal(bottomApp.toolCallId, 'second');
  assert.equal(list[0].appReceipt, true);
  assert.equal(list[0].pinned, false);
  assert.equal(list[1].appInline, true);
  assert.equal(list[1].appTitle, 'A');
  const reopened = layoutChatApps(normalizeTranscriptRows([...messages,
    app('framed', JSON.stringify({ path: 'a.html', inline: false }))]));
  assert.equal(reopened.bottomApp.toolCallId, 'framed');
  assert.equal(reopened.list[1].toolCallId, 'second');
  assert.equal(reopened.list[2].appReceipt, true);
  assert.equal(reopened.list.at(-1).kind, 'assistant');
}

// 1. normalizeTranscriptRows: immutable rows + tool call/result pairing
{
  const messages = [
    { role: 'user', content: 'Hello', seq: 1, clientId: 'c1', ts: '2026-01-01T00:00:00Z' },
    { role: 'assistant', content: '', reasoning: '', seq: 2 }, // non-renderable stub
    { role: 'assistant', content: 'Let me check.', seq: 3, modelId: 'gpt-5', ts: '2026-01-01T00:00:01Z' },
    { role: 'tool', phase: 'call', toolCallId: 'tc1', name: 'functions.read_file', args: { path: 'a.js' }, seq: 4 },
    { role: 'tool', phase: 'result', toolCallId: 'tc1', name: 'read_file', content: '{"ok":true}', ok: true, seq: 5 },
    { role: 'tool', phase: 'call', toolCallId: 'tc2', name: 'shell', args: { cmd: 'ls' }, seq: 6 },
    { role: 'tool', phase: 'call', toolCallId: 'tc3', name: 'create_mcp_app', args: { filename: 'a.html' }, seq: 7 },
    { role: 'tool', phase: 'result', toolCallId: 'tc3', name: 'create_mcp_app', content: '{"ok":true}', ok: true, seq: 8 },
    { role: 'system', content: '⚠ Network error', seq: 9 }
  ];

  const rows = normalizeTranscriptRows(messages, { defaultModelId: 'fallback-model' });
  assert.equal(Object.isFrozen(rows), true, 'row list is frozen');
  assert.equal(rows.length, 6, 'empty assistant stub filtered and tool call+result paired');

  assert.equal(rows[0].kind, 'user');
  assert.equal(rows[0].key, 'cid:c1');
  assert.equal(rows[0].pinned, false);
  assert.equal(Object.isFrozen(rows[0]), true);

  assert.equal(rows[1].kind, 'assistant');
  assert.equal(rows[1].key, 'seq:3');
  assert.equal(rows[1].modelId, 'gpt-5');

  assert.equal(rows[2].kind, 'tool');
  assert.equal(rows[2].key, 'tool:tc1');
  assert.equal(rows[2].toolName, 'read_file');
  assert.ok(rows[2].call && rows[2].result, 'call and result merged into one row');
  assert.equal(rows[2].ok, true);
  assert.equal(rows[2].pinned, false, 'settled read_file tool is not pinned');

  assert.equal(rows[3].kind, 'tool');
  assert.equal(rows[3].key, 'tool:tc2');
  assert.equal(rows[3].result, null);
  assert.equal(rows[3].pinned, true, 'active unresolved tool call is pinned');

  assert.equal(rows[4].kind, 'tool');
  assert.equal(rows[4].key, 'tool:tc3');
  assert.equal(rows[4].pinned, true, 'MCP app tool card stays pinned even after result');

  assert.equal(rows[5].kind, 'error');
  assert.equal(rows[5].key, 'seq:9');

  assert.equal(stableRowKey({ clientId: 'abc', seq: 10 }), 'cid:abc');
  assert.equal(isRowPinned({ kind: 'overlay' }), true);

  // Running vs completed subagent pinning
  const subMessages = [
    { role: 'tool', phase: 'call', toolCallId: 'sa1', name: 'subagent', args: { task: 'a' }, seq: 10 },
    { role: 'tool', phase: 'call', toolCallId: 'sa2', name: 'subagent', args: { task: 'b' }, seq: 11 },
    { role: 'tool', phase: 'result', toolCallId: 'sa2', name: 'subagent', content: 'done', ok: true, seq: 12 }
  ];
  const subRows = normalizeTranscriptRows(subMessages);
  assert.equal(isRunningSubagentRow(subRows[0]), true, 'running subagent is pinned to bottom');
  assert.equal(subRows[0].pinned, true, 'running subagent stays pinned');
  assert.equal(isRunningSubagentRow(subRows[1]), false, 'completed subagent returns to chronological slot');
  assert.equal(subRows[1].pinned, false, 'completed subagent is not pinned in memory');

  const launch = { ...subMessages[0], args: { background: true } };
  const receipt = { ...launch, phase: 'result', seq: 11,
    content: JSON.stringify({ background: true, state: 'running' }) };
  const [active] = normalizeTranscriptRows([launch, receipt]);
  assert.equal(isRunningSubagentRow(active), true);
  assert.equal(active.pinned, true);
  for (const state of ['completed', 'failed', 'cancelled']) {
    const final = { ...receipt, seq: 12, content: JSON.stringify({ background: true, state }) };
    const settled = normalizeTranscriptRows([launch, receipt, final]);
    assert.equal(settled.length, 1);
    assert.equal(settled[0].key, active.key);
    assert.equal(settled[0].pinned, false);
    assert.equal(isRunningSubagentRow(settled[0]), false);
  }
  // Duplicate tool calls (same toolCallId) and duplicate seqs must never
  // produce repeated rows or duplicate keys.
  const dupMessages = [
    { seq: 1, role: 'user', content: 'hi' },
    { seq: 1, role: 'user', content: 'hi' },
    { role: 'tool', phase: 'call', toolCallId: 'dup1', name: 'shell', args: { cmd: 'ls' } },
    { seq: 2, role: 'tool', phase: 'call', toolCallId: 'dup1', name: 'shell', args: { cmd: 'ls' } },
    { role: 'tool', phase: 'result', toolCallId: 'dup1', name: 'shell', ok: true, content: 'ok' },
    { seq: 3, role: 'tool', phase: 'result', toolCallId: 'dup1', name: 'shell', ok: true, content: 'ok' }
  ];
  const [user, error, progress] = normalizeTranscriptRows([dupMessages[0],
    { role: 'system', content: '⚠ failed', seq: 2 },
    { role: 'tool', name: 'report_progress', phase: 'result', toolCallId: 'p', seq: 3 }]);
  assert.equal(error.retryUser, user.message);
  assert.equal(progress.pinned, false, 'completed progress rows can leave the window');
  const anon = normalizeTranscriptRows([{ ...launch, toolCallId: '' },
    { ...receipt, toolCallId: '', content: 'finished' }]);
  assert.equal(anon.length, 1);
  assert.equal(anon[0].pinned, false);
  const dupRows = normalizeTranscriptRows(dupMessages);
  assert.equal(dupRows.length, 2, 'duplicate user seq and duplicate tool call/result collapse cleanly');
  assert.equal(dupRows[0].key, 'seq:1');
  assert.equal(dupRows[1].key, 'tool:dup1');
  assert.equal(dupRows[1].seq, 2);
  assert.equal(dupRows[1].resultSeq, 3);
  console.log('PASS normalizeTranscriptRows immutable model, pairing, and pinning');
}

// 2. createLiveTailStore: isolated streaming tail + tool live buffers
{
  const store = createLiveTailStore();
  let notifications = 0;
  const unsub = store.subscribe(() => { notifications++; });

  assert.equal(store.getSnapshot().active, false);
  store.appendReasoning('Thinking...', { modelId: 'claude' });
  store.appendDelta('Hello ', { modelId: 'claude' });
  store.appendDelta('world');
  store.appendShellOutput('tc2', 'line 1\n');
  store.appendShellOutput('tc2', 'line 2\n');
  store.setShellReview('tc2', { verdict: 'SAFE', summary: 'lists files' });

  const snap = store.getSnapshot();
  assert.equal(snap.active, true);
  assert.equal(snap.modelId, 'claude');
  assert.equal(snap.reasoning, 'Thinking...');
  assert.equal(snap.content, 'Hello world');
  assert.equal(snap.shellOutput.tc2, 'line 1\nline 2\n');
  assert.equal(snap.shellReviews.tc2.verdict, 'SAFE');
  assert.equal(notifications, 6);

  store.clearSegment();
  assert.equal(store.getSnapshot().active, false);
  assert.equal(store.getSnapshot().content, '');
  // Tool buffers survive segment clear until reset.
  assert.equal(store.getSnapshot().shellOutput.tc2, 'line 1\nline 2\n');

  store.reset();
  assert.deepEqual(store.getSnapshot().shellOutput, {});
  unsub();
  console.log('PASS createLiveTailStore isolates streaming deltas and tool buffers');
}

// 3. buildPrefixSums, findIndexAtOffset, computeVirtualRange
{
  const items = Array.from({ length: 100 }, (_, i) => ({
    key: 'row:' + i,
    estimatedHeight: 50,
    pinned: i === 5 // stateful pinned row far above viewport
  }));
  const measured = new Map([
    ['row:0', 100],
    ['row:1', 200]
  ]);
  const sums = buildPrefixSums(items, measured, 4, 50);
  assert.equal(sums.length, 101);
  assert.equal(sums[0], 0);
  assert.equal(sums[1], 104); // 100 + 4 gap
  assert.equal(sums[2], 308); // 104 + 200 + 4 gap
  assert.equal(sums[3], 362); // 308 + 50 + 4 gap

  assert.equal(findIndexAtOffset(sums, 0), 0);
  assert.equal(findIndexAtOffset(sums, 103), 0);
  assert.equal(findIndexAtOffset(sums, 104), 1);
  assert.equal(findIndexAtOffset(sums, 307), 1);
  assert.equal(findIndexAtOffset(sums, 308), 2);

  // Scroll to middle of list (offset 2500, viewport 600, overscan 200, keepTail 4)
  const range = computeVirtualRange({
    items,
    sums,
    scrollTop: 2500,
    viewportHeight: 600,
    overscanPx: 200,
    keepTail: 4
  });
  assert.ok(range.indices.includes(5), 'pinned row 5 stays mounted even when far off-screen');
  assert.ok(range.indices.includes(96) && range.indices.includes(99), 'last 4 tail rows stay mounted');
  assert.ok(range.startIndex > 30 && range.endIndex < 70, 'only viewport + overscan band is materialized');
  assert.ok(range.indices.length < 40, 'far fewer than all 100 rows rendered');
  console.log('PASS useVariableVirtualList prefix-sum, binary search, pinned rows, and tail');
}

// 4. Measurements above the viewport must not interrupt a fling. The row at
// the reading line changes as the finger moves between measurement batches.
{
  const items = ['a', 'b', 'c', 'd'].map(key => ({ key, estimatedHeight: 100 }));
  const indices = new Map(items.map(({ key }, i) => [key, i]));
  let layout = { items, sums: buildPrefixSums(items, null, 0), shift: 0 };
  const measured = new Map([['a', 160.5]]);
  let sums = buildPrefixSums(items, measured, 0);
  let anchor = projectAnchor(layout, sums, indices, 315, true);
  assert.deepEqual(anchor, { rangeTop: 375.5, shift: -60.5, rebase: false });
  assert.equal(sums[3] + anchor.shift - 315, -15);
  layout = { items, sums, shift: anchor.shift };
  measured.set('b', 60);
  measured.set('c', 180); // now visible, not part of the correction
  sums = buildPrefixSums(items, measured, 0);
  anchor = projectAnchor(layout, sums, indices, 206, true);
  assert.deepEqual(anchor, { rangeTop: 226.5, shift: -20.5, rebase: false });
  assert.equal(sums[2] + anchor.shift - 206, -6);
  layout = { items, sums, shift: anchor.shift };
  const idle = projectAnchor(layout, sums, indices, 206, false);
  assert.deepEqual(idle, { rangeTop: 226.5, shift: 0, rebase: true });
  assert.equal(sums[2] - idle.rangeTop, -6, 'same reading position after the idle correction');
  assert.equal(projectAnchor(null, sums, indices, 206, false).rebase, false, 'bottom follow owns scrolling');
  assert.equal(projectAnchor(layout, sums, indices, -10, false).shift, 0, 'header resets deferred offsets');
  const older = [{ key: 'older', estimatedHeight: 300 }, ...items];
  const prepended = projectAnchor(layout, buildPrefixSums(older, measured, 0),
    new Map(older.map(({ key }, i) => [key, i])), 206, false);
  assert.equal(prepended.rangeTop, 526.5, 'prepend and outstanding measurements preserve the same key');
  console.log('PASS virtual rows absorb measurements during motion and settle once at idle');
}
