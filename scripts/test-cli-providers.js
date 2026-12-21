'use strict';

// Exercise the real chat and settings routes against four executable fixtures.
// Never run a developer's installed CLI or spend a request on a real account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-native-test-'));
const project = path.join(root, 'project');
fs.mkdirSync(project);
process.env.MOUAIF_HOME = root;
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
process.env.OPENAI_API_KEY = 'not-for-a-cli';
process.env.PATH = root;
const { createServer } = require('../src/index.js');
const { ai, resolveModel, settings, connectionForClient } = require('../src/server-shared.js');
const chats = require('../src/chats.js');
const { applyPatch } = require('../src/content/service.js');
const { offeredModel } = require('../src/share.js');

const samples = {
  claude: [
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer:claude' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'answer:claude' }] } },
    { type: 'result', subtype: 'success', result: 'answer:claude', usage: { input_tokens: 4, cache_read_input_tokens: 1, output_tokens: 2 } }
  ],
  codex: [
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'answer:codex' } },
    { type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 2 } }
  ],
  gemini: [
    { type: 'message', role: 'user', content: 'do not echo' },
    { type: 'message', role: 'assistant', content: 'answer:gemini', delta: true },
    { type: 'result', status: 'success', stats: { input_tokens: 5, cached: 1, output_tokens: 2 } }
  ],
  copilot: [
    { type: 'assistant.message_delta', data: { deltaContent: 'answer:copilot' } },
    { type: 'assistant.message', data: { content: 'answer:copilot' } },
    { type: 'result', exitCode: 0, usage: { premiumRequests: 1 } }
  ]
};
const requests = path.join(root, 'requests');
const readCalls = () => fs.readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse);
function fixture(binary, version = '1.0.129') {
  fs.writeFileSync(path.join(root, binary), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('GitHub Copilot CLI ${version}'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const cwd = process.cwd();
const secret = process.env.OPENAI_API_KEY;
const core = ${binary === 'gemini'} ? JSON.parse(fs.readFileSync('.gemini/settings.json')).tools.core : null;
fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ args, prompt, cwd, secret, core })+'\\n');
const rows = ${JSON.stringify(samples[binary])};
if (args.includes('hang')) { setInterval(()=>{},1000); }
else if (args.includes('bad')) { console.log('garbage'); }
else if (args.includes('error')) { console.log(JSON.stringify({type:'turn.failed',error:{message:'login required'}})); }
else {
  if (args.includes('truncated')) rows.pop();
  process.stdout.write(rows.map(r => JSON.stringify(r)).join('\\n'));
  if (args.includes('fail')) { console.error('private stderr'); process.exitCode = 7; }
}
`, { mode: 0o700 });
}

async function run() {
  const app = createServer(0, {});
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const call = async (route, body, status = 200) => {
    const res = await fetch('http://127.0.0.1:' + app.address().port + '/api/' + route, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const text = await res.text();
    assert.equal(res.status, status, text.slice(0, 500));
    return route.endsWith('/stream') ? text : JSON.parse(text);
  };
  try {
    const add = 'settings/app/providers';
    const type = 'codex-cli';
    const messages = [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi @file' }];
    const send = (id, opts) => ai.chat({ id, provider: type }, messages, opts);
    assert.equal((await send('default')).error.code, 'EPROVIDER_NOT_FOUND');
    assert.throws(() => applyPatch({ scope: 'app', actor: 'tool', patch: { providers: [{ id: type, type }] } }), /Settings/);
    assert.equal(connectionForClient({ id: 'cli', command: 'secret' }).command, undefined);
    for (const extra of [{ command: 'other' }, { auth: 'oauth' }, { apiKey: 'key' }, { baseUrl: 'http://example.test' }]) {
      await call(add, { type, ...extra }, 400);
    }
    for (const binary of Object.keys(samples)) {
      const provider = binary + '-cli';
      const { provider: row } = await call(add, { type: provider, name: binary });
      assert.equal(row.id, provider);
      assert.equal(row.hasApiKey, false);
      const live = 'ai/models/live?provider=' + provider;
      assert.equal((await call(live, undefined, 503)).code, 'EUNREACHABLE');
      fixture(binary);
      assert.equal((await call(live)).models[0].id, 'default');
      for (const slice of ['transcription', 'image']) assert.deepEqual((await call(live + '&purpose=' + slice)).models, []);
      assert.equal(await offeredModel(provider, 'default'), null);
      assert.equal(fs.existsSync(requests), false, 'catalog must not run a CLI');
    }
    settings.setProject(project, { models: [{ id: 'custom', provider: type, command: 'other', cwd: project }] });
    assert.equal(resolveModel('custom', project, type).command, undefined);
    const chat = chats.createChat(project, { title: 'CLI', modelId: 'default', providerId: type });
    for (const binary of Object.keys(samples)) {
      const provider = binary + '-cli';
      const text = await call(`chats/${chat.id}/messages/stream`, {
        projectDir: project, chatId: chat.id, providerId: provider, modelId: 'default', content: `hello ${binary}`, tools: []
      });
      assert.match(text, new RegExp('answer:' + binary));
      assert.doesNotMatch(text, /do not echo|event: error/);
      const last = readCalls().at(-1);
      assert.ok(last.prompt.includes(`hello ${binary}`));
      assert.equal(last.args.includes('--model'), false);
      assert.equal(last.args.some(a => a.includes('hello')), false);
      assert.equal(last.secret, undefined);
      assert.notEqual(last.cwd, project);
      assert.ok(!fs.existsSync(last.cwd));
      if (binary === 'gemini') assert.deepEqual(last.core, []);
      if (binary === 'copilot') assert.ok(last.args.includes('--available-tools='));
      if (binary === 'claude') assert.equal(last.args[last.args.indexOf('--tools') + 1], '');
      if (binary === 'codex') assert.ok(last.args.includes('read-only'));
      const result = await ai.chat({ id: 'custom', provider }, messages);
      assert.equal(result.text, 'answer:' + binary);
      if (binary !== 'copilot') assert.equal(result.usage.promptTokens, 5);
      const custom = readCalls().at(-1);
      assert.equal(custom.args[custom.args.indexOf('--model') + 1], 'custom');
      assert.ok(!custom.prompt.includes('@file'));
    }
    assert.throws(() => [...ai.PARSERS[type]('', JSON.stringify({ type: 'item.started', item: { type: 'command_execution' } }))], /text-only/);
    assert.equal((await send('--unsafe')).error.code, 'EBADMODEL');
    assert.equal((await ai.chat({ id: 'default', provider: type, borrowed: {} }, messages)).error.code, 'ECLILOCAL');
    assert.equal((await ai.chat({ id: 'default', provider: type }, [{ role: 'user', content: [{ type: 'image_url' }] }])).error.code, 'EBADINPUT');
    assert.match((await send('bad')).error.message, /Invalid CLI response/);
    assert.match((await send('error')).error.message, /login required/);
    assert.match((await send('truncated')).error.message, /no complete text/);
    const err = (await send('fail')).error;
    assert.match(err.message, /exited \(7\)/);
    assert.doesNotMatch(err.message, /private stderr/);
    fixture('copilot', '1.0.114');
    assert.match((await ai.chat({ id: 'default', provider: 'copilot-cli' }, messages)).error.message, /1.0.115/);
    const ctrl = new AbortController();
    const task = send('hang', { signal: ctrl.signal });
    for (let i = 0; i < 100 && !readCalls().at(-1).args.includes('hang'); i++) await new Promise(r => setTimeout(r, 20));
    ctrl.abort();
    assert.equal((await task).error.code, 'EABORTED');
    assert.ok(readCalls().at(-1).args.includes('hang'));
    assert.ok(!fs.existsSync(readCalls().at(-1).cwd));
    console.log('PASS native CLI settings, catalogs, HTTP chats, provider streams, usage, failures, permissions and cancellation');
  } finally {
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
