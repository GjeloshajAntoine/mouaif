'use strict';

// The can_use_tool transport alone. scripts/test-cli-providers.js runs it
// through a real chat.
const assert = require('node:assert/strict');
const { NAME } = require('../src/cli-native-tools.js');
const { open } = require('../src/cli-native-permissions.js');

const ask = (id = 'tool-1', tool = 'WebSearch', input = { query: 'news', ignored: true }) => ({
  type: 'control_request', request_id: 'r-' + id, request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: id }
});
const result = (id, content, is_error) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness(invoke, signal) {
  const written = [];
  const native = open({ invoke, signal, write: row => written.push(row.response) });
  return { native, written };
}

async function main() {
  { // Other rows go to the ordinary parser.
    const { native } = harness(async () => assert.fail('not a tool call'));
    for (const row of [{ type: 'assistant' }, result('unknown', 'x'), { type: 'control_request', request: { subtype: 'initialize' } }, undefined]) {
      assert.equal(await native.handle(row), false);
    }
    await native.close();
  }
  { // Only the tool this option turns on, and only when its result can be matched.
    const { native, written } = harness(async () => assert.fail('must not be offered'));
    for (const row of [ask('a', 'Bash', { command: 'false' }), ask('')]) assert.equal(await native.handle(row), true);
    assert.deepEqual(written.map(w => w.response.behavior), ['deny', 'deny']);
    await native.close();
  }
  { // Allowed: the CLI goes ahead with the arguments that were judged, and its result comes back.
    let seen;
    const { native, written } = harness(async (call, _signal, run) => {
      assert.equal(call.name, NAME);
      assert.deepEqual(JSON.parse(call.arguments), { query: 'news' });
      seen = await run({ query: 'changed by a hook' });
      return { ok: seen.ok, text: seen.content };
    });
    await native.handle(ask());
    await tick();
    assert.equal(written[0].request_id, 'r-tool-1');
    assert.deepEqual(written[0].response, { behavior: 'allow', updatedInput: { query: 'changed by a hook' }, toolUseID: 'tool-1' });
    assert.equal(await native.handle(result('tool-1', [{ type: 'text', text: 'found' }])), false);
    assert.deepEqual(seen.result, { content: [{ type: 'text', text: 'found' }], isError: false });
    assert.equal(written.length, 1);
    await native.close();
  }
  { // Refused, or a failing gate: never fails open.
    for (const invoke of [async () => ({ ok: false, text: 'user denied' }), async () => { throw new Error('gate'); }]) {
      const { native, written } = harness(invoke);
      await native.handle(ask());
      await tick();
      assert.equal(written[0].response.behavior, 'deny');
      assert.ok(!JSON.stringify(written).includes('gate'));
      await native.close();
    }
  }
  // Stop, the CLI withdrawing its request and the CLI exiting all end the wait.
  for (const end of ['abort', 'cancel', 'close']) {
    for (const phase of ['asking', 'running']) {
      const controller = new AbortController();
      let settled = false;
      const { native, written } = harness((_call, signal, run) => (phase === 'running' ? run({ query: 'news' })
        : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))))
        .finally(() => { settled = true; }), controller.signal);
      await native.handle(ask());
      await tick();
      if (end === 'abort') controller.abort();
      if (end === 'cancel') await native.handle({ type: 'control_cancel_request', request_id: 'r-tool-1' });
      if (end === 'cancel') await tick();
      if (end !== 'close') { await tick(); assert.equal(settled, true, end + ' ' + phase); }
      await native.close();
      assert.equal(settled, true, end + ' ' + phase);
      assert.ok(written.filter(w => w.response.behavior === 'allow').length === (phase === 'running' ? 1 : 0));
    }
  }
  console.log('PASS native CLI tool requests: allow, deny, other tools, hook arguments and cancellation');
}

main().catch(error => { console.error(error); process.exit(1); });
