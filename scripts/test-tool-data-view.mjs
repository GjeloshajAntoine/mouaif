// The default view of a structured tool result (toolData.js): readable rows,
// state chips and list items instead of `key: {"raw":"json"}` lines.
import assert from 'node:assert/strict';
import { describeToolData, fieldLabel } from '../frontend/src/components/chat/toolData.js';
import { formatResultSummary, formatToolArgs, formatToolArgsFull, scheduleView } from '../frontend/src/components/chat/tools.js';
import { formatClock } from '../frontend/src/components/chat/runDock.js';
import { TOOL_CASES } from './chat-view-mockup/fixtures.js';

const find = (blocks, label) => blocks.find((b) => b.label === label);

assert.equal(fieldLabel('dueInSeconds'), 'Due in seconds');
assert.equal(fieldLabel('chatId'), 'Chat ID');
assert.equal(fieldLabel('repo_path'), 'Repo path');
assert.equal(fieldLabel('src/a.js'), 'src/a.js', 'a path used as a key is not reworded');

// Rows lead, sections follow, and a nested object is a group rather than JSON.
{
  const { blocks, partial } = describeToolData({ ok: true, job: { jobId: 'j1', state: 'running', exitCode: null, logTail: 'a\nb' } });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'group');
  assert.deepEqual(find(blocks[0].blocks, 'State'), { kind: 'row', label: 'State', text: 'running', tone: 'busy' });
  assert.equal(find(blocks[0].blocks, 'Log tail').code, true);
  assert.ok(!find(blocks[0].blocks, 'Exit code'), 'an unset field is left to the raw result');
  assert.ok(partial, 'so the raw result is offered');
}
{
  const { blocks } = describeToolData({ lines: [{ cursor: 1, text: 'hi' }], nextCursor: 1 });
  assert.deepEqual(blocks.map((b) => b.kind), ['row', 'items']);
  assert.equal(blocks[1].items[0].text, 'hi');
}

// List items: title, state, text, and the other scalars as meta.
{
  const { blocks } = describeToolData({ records: [{ id: 'r1', title: 'Fix', status: 'in_progress', tags: ['a', 'b'], deep: { x: { y: 1 } } }] });
  assert.deepEqual(blocks[0].items[0], {
    title: 'Fix', state: { text: 'in progress', tone: 'busy' }, text: '',
    meta: [{ label: 'ID', text: 'r1' }, { label: 'Tags', text: 'a, b' }]
  });
}
// A map of small records is a list named by its keys.
assert.deepEqual(describeToolData({ shell: { enabled: true, mode: 'ask' }, files: { enabled: false, mode: 'allow' } }).blocks[0].items.map((i) => i.title), ['shell', 'files']);

assert.equal(describeToolData({ scope: 'app', tools: { shell: { mode: 'ask' } } }).blocks[1].items[0].title, 'shell', 'one named record is still a record');

// Simple flat data is complete, so it needs no raw result.
assert.equal(describeToolData({ name: 'x', size: 3, on: false }).partial, false);
assert.equal(find(describeToolData({ on: false }).blocks, 'On').text, 'No');
assert.equal(find(describeToolData({ artifacts: [] }).blocks, 'Artifacts').text, 'None');
assert.deepEqual(describeToolData({}).blocks, []);
assert.deepEqual(describeToolData([]).blocks, []);

// Scheduling cards give clock times, not a countdown frozen at the call.
{
  const dueAt = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000).toISOString();
  const when = formatClock(dueAt);
  const once = { ok: true, id: 'wake-1', dueAt, dueInSeconds: 1200, every: null, runsLeft: 1 };
  assert.equal(formatResultSummary('schedule_wake', once), 'for ' + when);
  assert.deepEqual(scheduleView('schedule_wake', once), { Runs: when, Repeats: 'No, once' });
  const daily = { ok: true, id: 'wake-2', dueAt, recurring: true, repeat: 'Every day at 08:00 (Europe/Brussels)', runsLeft: null, until: null, replacedPrevious: true, run: { goal: 'x' } };
  assert.equal(formatResultSummary('schedule_wake', daily), 'first run ' + when + ' · replaced the previous');
  assert.deepEqual(scheduleView('schedule_wake', daily), { 'First run': when, Repeats: daily.repeat, Stops: 'When you stop it', Replaced: 'The earlier recurring task in this chat' });
  assert.equal(scheduleView('schedule_wake', { ...daily, runsLeft: 1 }).Stops, 'after 1 run');
  const { blocks } = describeToolData(scheduleView('schedule_list', { schedules: [{ id: 'wake-1', message: 'Check the build', dueAt, recurring: false, runsLeft: 1 }] }));
  assert.equal(blocks[0].items[0].title, 'Next run ' + when);
  assert.equal(blocks[0].items[0].text, 'Check the build');
  assert.equal(scheduleView('schedule_wake', { ok: false, error: { code: 'EBADINPUT', message: 'no' } }), null, 'an error keeps the error view');
  assert.equal(formatToolArgsFull({ at: '18:00', message: 'Call the garage.' }, 'schedule_wake'), 'At 18:00\nCall the garage.', 'unset options leave no blank lines');
  assert.equal(formatToolArgs({ time: '09:00', days: ['mon', 'fri'], message: 'm' }, 'schedule_wake'), 'mon, fri at 09:00 · m');
}

// Bounds and redaction match the raw view.
{
  const { blocks } = describeToolData({ rows: Array.from({ length: 80 }, (_, i) => ({ id: i + 1 })), apiKey: 'hidden-key' });
  assert.equal(find(blocks, 'Rows').items.length, 30);
  assert.equal(find(blocks, 'Rows').more, 50);
  assert.ok(!JSON.stringify(blocks).includes('hidden-key'));
  const cycle = { name: 'c' }; cycle.self = cycle;
  assert.match(JSON.stringify(describeToolData(cycle)), /circular/);
}

// No fixture falls back to a JSON string in a row or a list item.
for (const test of TOOL_CASES) {
  const walk = (blocks) => blocks.forEach((b) => {
    if (b.kind === 'row') assert.ok(!/^[[{]"/.test(b.text), test.name + ': ' + b.text);
    if (b.kind === 'items') b.items.forEach((i) => assert.ok(!/[[{]"/.test(i.title + i.meta.map((m) => m.text).join()), test.name));
    if (b.blocks) walk(b.blocks);
  });
  walk(describeToolData(test.result).blocks);
}

// The closed head of a tool without a formatter reads like the open one.
assert.equal(formatToolArgs({ pageId: 1, verbose: false }, 'mcp__x__y'), 'pageId: 1 · verbose: false');
assert.equal(formatToolArgs({ pageId: 1 }, 'mcp__x__y'), formatToolArgsFull({ pageId: 1 }, 'mcp__x__y'));
assert.equal(formatToolArgs({}, 'mcp__x__y'), '');
assert.equal(formatResultSummary('job_status', { ok: true, job: { state: 'running' } }), 'running');
assert.equal(formatResultSummary('unknown', { a: 1 }), null);
console.log('PASS structured default tool view: rows, groups, list items, states, bounds, redaction, heads');
