// listAgentRowsPage: the agent network dock's reply stays a projection.
//
// A chat opens on its newest page only, and the dock needs the delegations
// below it to draw a network. Those rows are stored WITH their child's whole
// conversation under `result.chat`: one row in this project's real store is
// 34.5 MB. Sending them verbatim made /agent-rows the heaviest request a long
// chat made on open (45 MB, ~300 ms) to render a graph that reads a handful of
// scalar fields. Checks:
//
//   - a small result is sent verbatim (nothing is rewritten needlessly);
//   - a large one is replaced by the dock projection: `text`, `ok`, `state`,
//     model and group identity survive, `chat` does not, and the row reports
//     its original size so the UI can say it was trimmed;
//   - an oversized non-JSON body is omitted rather than sent as a head;
//   - the page is bounded, keeps the NEWEST rows, and says `truncated`;
//   - the user-row markers are still there.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-agent-rows-page-'));
process.env.MOUAIF_HOME = path.join(tmp, 'home');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const messages = require('../src/messages.js');
const chats = require('../src/chats.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  -- ' + detail : '')); }
}

const dir = path.join(tmp, 'proj');
fs.mkdirSync(dir);
const chat = chats.createChat(dir, {});
const id = chat.id;
const add = (m) => messages.appendMessage(dir, id, m);

add({ role: 'user', content: 'start' });
// Small result: verbatim.
add({ role: 'tool', phase: 'call', toolCallId: 'small', name: 'subagent', args: { task: 'tiny' }, content: '{}' });
add({ role: 'tool', phase: 'result', toolCallId: 'small', name: 'subagent', ok: true, content: '{"ok":true,"text":"done"}' });
// Large result: the child's whole conversation is what must not be sent.
const bigText = 'x'.repeat(200000);
const bigResult = JSON.stringify({
  ok: true,
  text: bigText,
  state: 'completed',
  callId: 'big',
  groupId: 'group-1',
  memberId: 'worker-a',
  model: { id: 'gpt-test', label: 'Test' },
  chat: [{ role: 'assistant', content: 'y'.repeat(500000) }]
});
add({ role: 'tool', phase: 'call', toolCallId: 'big', name: 'subagent', args: { task: 'big', memberId: 'worker-a' }, content: '{}' });
add({ role: 'tool', phase: 'result', toolCallId: 'big', name: 'subagent', ok: true, content: bigResult });
// Oversized, non-JSON result.
add({ role: 'tool', phase: 'call', toolCallId: 'raw', name: 'subagent', args: {}, content: '{}' });
add({ role: 'tool', phase: 'result', toolCallId: 'raw', name: 'subagent', ok: false, content: 'z'.repeat(200000) });

const page = messages.listAgentRowsPage(dir, id);
const bySeq = (n) => page.rows.find((m) => m.seq === n);
const rowsFor = (callId) => page.rows.filter((m) => m.toolCallId === callId);

const smallResult = rowsFor('small').find((m) => m.phase === 'result');
check('a small result is sent verbatim', smallResult.content === '{"ok":true,"text":"done"}', smallResult.content && smallResult.content.slice(0, 80));

const bigRow = rowsFor('big').find((m) => m.phase === 'result');
const projected = JSON.parse(bigRow.content);
check('an oversized result is projected', projected.dockProjection === true);
check('the projection keeps the answer', typeof projected.text === 'string' && projected.text.startsWith('xxx'), typeof projected.text);
check('the projection keeps status and identity',
  projected.ok === true && projected.state === 'completed' && projected.callId === 'big'
  && projected.groupId === 'group-1' && projected.memberId === 'worker-a',
  JSON.stringify({ ok: projected.ok, state: projected.state, callId: projected.callId }));
check('the projection keeps the model', projected.model && projected.model.id === 'gpt-test', JSON.stringify(projected.model));
check('the projection drops the child conversation', projected.chat === undefined);
check('the projection is bounded', bigRow.content.length < 40000, String(bigRow.content.length));
check('the row reports its stored size', bigRow.contentChars > 200000 && bigRow.contentChars < bigResult.length, String(bigRow.contentChars));

const rawRow = rowsFor('raw').find((m) => m.phase === 'result');
check('an oversized non-JSON body is omitted',
  rawRow.content === '' && rawRow.contentOmitted === true && rawRow.contentChars === 200000,
  JSON.stringify({ content: String(rawRow.content).slice(0, 20), omitted: rawRow.contentOmitted }));

check('user markers are still included', page.rows.some((m) => m.role === 'user' && m.seq === 0));
check('call rows keep their args', rowsFor('big').find((m) => m.phase === 'call').args.task === 'big');
check('nothing is truncated for a short history', page.truncated === false);
check('rows are in seq order', page.rows.every((m, i, all) => i === 0 || all[i - 1].seq < m.seq));

// A history longer than one page keeps the NEWEST rows and says so.
const bigChat = chats.createChat(dir, {});
for (let i = 0; i < 520; i++) {
  messages.appendMessage(dir, bigChat.id, { role: 'tool', phase: 'call', toolCallId: 'c' + i, name: 'subagent', args: {}, content: '{}' });
}
const capped = messages.listAgentRowsPage(dir, bigChat.id);
const subagentRows = capped.rows.filter((m) => m.phase === 'call');
check('the page is bounded', subagentRows.length === 500, String(subagentRows.length));
check('the page keeps the newest rows', subagentRows[subagentRows.length - 1].toolCallId === 'c519', subagentRows[subagentRows.length - 1].toolCallId);
check('a capped page says so', capped.truncated === true);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
