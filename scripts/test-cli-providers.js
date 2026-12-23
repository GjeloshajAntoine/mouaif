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
// With web search on, answers share standard input with the prompt, so it stays
// open: read only the prompt's line.
const search = args.includes('--permission-prompt-tool');
const readLine = () => {
  const bytes = [], byte = Buffer.alloc(1);
  while (fs.readSync(0, byte, 0, 1) && byte[0] !== 10) bytes.push(byte[0]);
  return Buffer.from(bytes).toString();
};
let prompt = search ? readLine() : fs.readFileSync(0, 'utf8');
// The images as this CLI would find them, in order.
let images = args.flatMap((a, i) => a.startsWith('--image=') ? [a.slice(8)] : a === '--attachment' ? [args[i + 1]] : [])
  .concat(${binary === 'gemini'} ? (prompt.match(/@\\S+/g) || []).map(f => f.slice(1)) : []).map(f => fs.readFileSync(f, 'base64'));
if (args.includes('--input-format') && JSON.parse(prompt).type === 'user') {
  const { content } = JSON.parse(prompt).message;
  images = content.filter(p => p.type === 'image').map(p => p.source.data);
  prompt = content.at(-1).text;
}
else if (args.includes('--input-format')) {
  // Claude Code's model list: answered before any prompt, so not a request.
  if (JSON.parse(prompt).request.subtype !== 'initialize') process.exit(1);
  if (!fs.existsSync(${JSON.stringify(path.join(root, 'names'))})) process.exit(1);
  const m = (value, displayName, more) => ({ value, displayName, ...more });
  console.log(JSON.stringify({ type: 'control_response', response: { response: { models: [
    m('default', 'Default (recommended)'), m('opus', 'Opus 5.6'), m('claude-opus-5', 'Opus 5', { overflow: true }) ] } } }));
  process.exit(0);
}
const cwd = process.cwd();
const secret = process.env.OPENAI_API_KEY;
const settings = ${binary === 'gemini'} ? JSON.parse(fs.readFileSync('.gemini/settings.json')) : {};
const gemini = settings.tools || {};
const systemFile = args.includes('--system-prompt-file') ? args[args.indexOf('--system-prompt-file') + 1] : process.env.GEMINI_SYSTEM_MD;
const system = systemFile && fs.readFileSync(systemFile, 'utf8');
fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ args, prompt, images, system, cwd, secret, core: gemini.core, cut: gemini.truncateToolOutputThreshold, configs: settings.modelConfigs })+'\\n');
const rows = ${JSON.stringify(samples[binary])};
if (search) {
  // Two searches at once and one tool that was never offered, as Claude Code
  // prints them. The results come back in reverse order.
  const print = row => fs.writeSync(1, JSON.stringify(row) + '\\n');
  const ask = (id, tool_name, input) => {
    print({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id, name: tool_name } } });
    print({ type: 'control_request', request_id: 'r-' + id, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: id } });
  };
  ask('one', 'WebSearch', { query: 'first', allowed_domains: ['example.com'] });
  ask('two', 'WebSearch', { query: 'second' });
  ask('three', 'Bash', { command: 'false' });
  const answers = {};
  for (let i = 0; i < 3; i++) {
    const { request_id, response } = JSON.parse(readLine()).response;
    answers[request_id] = response;
  }
  fs.writeFileSync(${JSON.stringify(path.join(root, 'answers'))}, JSON.stringify(answers));
  for (const id of ['two', 'one']) {
    const allowed = answers['r-' + id].behavior === 'allow';
    print({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !allowed, content: allowed ? 'found ' + id : 'refused' }] } });
  }
  for (const row of rows) print(row);
  if (readLine()) process.exitCode = 9;
}
else if (args.some(a => a.startsWith('exercise'))) {
  if (args.includes('exercise-silent')) {
    // Text, then tools, then only the terminal row.
    const last = rows.pop();
    if (last.result) last.result = 'working';
    console.log(JSON.stringify(rows.find(r => JSON.stringify(r).includes('answer:'))).replace(/answer:\\w+/, 'working'));
    rows.splice(0, rows.length, last);
  }
  require(${JSON.stringify(require.resolve('./cli-mcp-fixture.js'))}).exercise(${JSON.stringify(binary)}, args, rows).catch(e => {
    console.log(JSON.stringify({ type: 'error', message: e.message }));
    process.exitCode = 1;
  });
}
else if (args.includes('hang')) { setInterval(()=>{},1000); }
else if (args.includes('bad')) { console.log('garbage'); }
else if (args.includes('dropped')) { console.log(JSON.stringify({type:'error',message:'Reconnecting... 5/5'})); process.exitCode = 1; }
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
      assert.deepEqual((await call(live)).models.slice(1).map(m => m.id), provider === 'claude-cli' ? ['fable', 'opus', 'sonnet', 'haiku'] : []);
      if (provider === 'claude-cli') {
        fs.writeFileSync(path.join(root, 'names'), '');
        assert.deepEqual((await call(live + '&_bust=1')).models.slice(1).map(m => [m.id, m.label]), [['opus', 'Claude Opus 5.6']],
          'the CLI names the version behind each alias');
      }
      const levels = provider === 'gemini-cli' ? ['low', 'medium', 'high']
        : [...(provider === 'claude-cli' ? ['off'] : []), 'low', 'medium', 'high', 'xhigh', 'max'];
      assert.deepEqual((await call(live)).models[0].thinking?.levels, levels, 'the chat header offers the same levels');
      assert.deepEqual(require('../src/model-fields.js').describe(provider, { id: 'default' })[0]?.values, levels);
      const buildWith = options => ai.BUILDERS[provider]({ id: 'default', provider, ...options }, messages);
      const build = thinkingLevel => buildWith({ thinkingLevel }).args;
      const effort = { 'claude-cli': ['--effort', 'high'], 'codex-cli': ['-c', 'model_reasoning_effort="high"'], 'copilot-cli': ['--effort=high'] }[provider] || [];
      const plain = build();
      const at = plain.length - (provider === 'codex-cli' ? 1 : 0); // codex reads stdin through a final `-`
      assert.deepEqual(build('high'), [...plain.slice(0, at), ...effort, ...plain.slice(at)]);
      for (const other of ['8192', 'none', 'ultra', 'x" y']) assert.deepEqual(build(other), plain, other + ' is not one of its efforts');
      // Claude Code takes one --settings value; each option is added to it.
      const withSettings = extra => plain.map(a => (a === '{"showThinkingSummaries":true}' ? JSON.stringify({ showThinkingSummaries: true, ...extra }) : a));
      assert.deepEqual(build('off'), provider === 'claude-cli' ? withSettings({ alwaysThinkingEnabled: false }) : plain);
      const sampling = { temperature: 0.5, top_p: 0.9, top_k: 20, frequency_penalty: 0.1, presence_penalty: -0.1, seed: 1, stop: ['END'] };
      const all = buildWith({ verbosity: 'low', summary: 'auto', fastMode: true, longContext: true, nativeWebSearch: true, maxOutputTokens: 99, ...sampling });
      assert.deepEqual(all.args, {
        'claude-cli': [...withSettings({ fastMode: true }).map(a => a || 'WebSearch'), '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual'],
        'codex-cli': [...plain.slice(0, at), '-c', 'model_verbosity="low"', '-c', 'model_reasoning_summary="auto"',
          '-c', 'service_tier="priority"', '-c', 'model_context_window=872000', ...plain.slice(at)],
        'copilot-cli': [...plain, '--context', 'long_context']
      }[provider] || plain, 'each CLI only gets options it has');
      assert.deepEqual(all.options, { 'claude-cli': { fastMode: true, nativeWebSearch: true }, 'codex-cli': { verbosity: 'low', summary: 'auto', fastMode: true, longContext: true },
        'gemini-cli': sampling, 'copilot-cli': { longContext: true } }[provider]);
      assert.deepEqual(buildWith({ fastMode: false, longContext: false, nativeWebSearch: false, verbosity: 'x" y', temperature: 9 }).args,
        { 'claude-cli': withSettings({ fastMode: false }), 'copilot-cli': [...plain, '--context', 'default'] }[provider] || plain);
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
      if (binary === 'gemini') { assert.deepEqual(last.core, []); assert.equal(last.cut, 0); }
      if (binary === 'copilot') assert.ok(last.args.includes('--available-tools=mouaif/*'));
      if (binary === 'claude') assert.equal(last.args[last.args.indexOf('--tools') + 1], '');
      if (binary === 'codex') assert.ok(last.args.includes('read-only'));
      const result = await ai.chat({ id: 'custom', provider }, messages);
      assert.equal(result.text, 'answer:' + binary);
      if (binary !== 'copilot') assert.equal(result.usage.promptTokens, 5);
      const custom = readCalls().at(-1);
      const own = ['claude', 'gemini'].includes(binary);
      assert.equal(custom.system, own ? 'be brief' : undefined);
      assert.equal(custom.prompt.includes('be brief'), !own, 'the instructions are sent once');
      assert.equal(custom.args.some(a => a.includes('be brief')), false);
      assert.equal(custom.args[custom.args.indexOf('--model') + 1], 'custom');
      assert.ok(!custom.prompt.includes('@file'));
    }
    const work = path.join(project, 'work');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'note.txt'), 'working folder content');
    chats.updateChat(project, chat.id, { workingDir: work, tools: ['read_file', 'shell'] });
    const auth = require('../src/tools/authorization.js');
    auth.setAuthorization(project, { tools: { file: { mode: 'allow' }, shell: { mode: 'ask' } } });
    for (const binary of Object.keys(samples)) {
    const events = [];
    const approved = binary === 'claude';
    const result = await ai.streamChat({
      model: { id: 'exercise', provider: binary + '-cli' }, projectDir: project, chatId: chat.id,
      enabledTools: ['read_file', 'shell'], messages, signal: AbortSignal.timeout(10000),
      onEvent(name, data) {
      events.push({ name, data });
      if (name === 'authorization_required') auth.recordDecision(project, chat.id, data.callId, approved ? 'allow-once' : 'deny');
      }
    });
    assert.ok(result.ok, JSON.stringify(result.error));
    assert.deepEqual(events.filter(e => e.name === 'tool_call').map(e => e.data.name), ['read_file', 'shell']);
    assert.deepEqual(events.filter(e => e.name === 'tool_result').map(e => e.data.ok), [true, approved]);
    assert.equal(events.filter(e => e.name === 'authorization_required').length, 1);
    assert.equal(events.filter(e => e.name === 'message').map(e => e.data.delta).join(''), (approved ? 'approved:' : 'denied:') + binary);
    assert.equal(fs.existsSync(path.join(work, 'unexpected')), false);
    const output = path.join(work, 'result.txt');
    assert.equal(fs.existsSync(output), approved);
    if (approved) fs.unlinkSync(output);
    }
    // Claude Code's own web search: the option allows it, so nothing asks. It
    // has the card, history and hooks of any other tool.
    const NAME = require('../src/cli-native-tools.js').NAME;
    const searcher = { id: 'default', provider: 'claude-cli', nativeWebSearch: true };
    const searchWith = async more => {
      const events = [];
      const result = await ai.streamChat({
        model: searcher, projectDir: project, chatId: chat.id, enabledTools: ['read_file'], messages,
        signal: AbortSignal.timeout(10000), ...more,
        onEvent(name, data) { events.push({ name, data }); more?.onEvent?.(name, data); }
      });
      return { result, events, of: name => events.filter(e => e.name === name).map(e => e.data) };
    };
    const answers = () => JSON.parse(fs.readFileSync(path.join(root, 'answers'), 'utf8'));
    for (const enabledTools of [undefined, [], ['read_file']]) {
      const { result, events, of } = await searchWith({ enabledTools });
      assert.ok(result.ok, JSON.stringify(result.error));
      assert.equal(of('authorization_required').length, 0, 'the option is the permission');
      assert.ok(of('tool_call').every(d => d.name === NAME));
      assert.deepEqual(of('tool_call').map(d => d.args), [{ query: 'first', allowed_domains: ['example.com'] }, { query: 'second' }]);
      const byId = Object.fromEntries(of('tool_call').map(d => [d.id, d.args.query]));
      assert.deepEqual(Object.fromEntries(of('tool_result').map(d => [byId[d.id], d.result.content[0].text])), { first: 'found one', second: 'found two' });
      const reply = answers();
      assert.deepEqual([reply['r-one'].behavior, reply['r-one'].updatedInput], ['allow', { query: 'first', allowed_domains: ['example.com'] }]);
      assert.equal(reply['r-two'].behavior, 'allow');
      assert.equal(reply['r-three'].behavior, 'deny', 'no other built-in tool runs');
      assert.ok(events.findLastIndex(e => e.name === 'tool_result') < events.findIndex(e => e.name === 'message'), 'cards are complete before the reply');
      assert.equal(of('message').map(d => d.delta).join(''), 'answer:claude');
      assert.match(readCalls().at(-1).prompt, /WebSearch is also available/);
    }
    { // A hook can still stop a search, by blocking it or asking for a card.
      const hooks = require('../src/hooks.js');
      const { runHooks } = hooks;
      hooks.runHooks = async (event, data, ctx) => (event !== 'tool.before' ? runHooks(event, data, ctx) : data.args.query === 'first'
        ? { decision: 'block', reason: 'no searching', by: 'h', notes: [] } : { decision: 'ask', reason: 'check', by: 'h', notes: [] });
      try {
        const { result, of } = await searchWith();
        assert.ok(result.ok, JSON.stringify(result.error));
        assert.deepEqual(of('tool_result').map(d => [d.ok, d.result.code]), [[false, 'EHOOK_BLOCKED'], [false, 'EHOOK_BLOCKED']]);
        assert.deepEqual([answers()['r-one'].behavior, answers()['r-two'].behavior], ['deny', 'deny']);
        assert.match(answers()['r-one'].message, /no searching/);
      } finally { hooks.runHooks = runHooks; }
    }
    { // Without any mouaif tool, not even skills.
      const run = (_call, _signal, go) => go({ query: 'first' }).then(r => ({ ok: r.ok, text: r.content }));
      const { body } = await ai.ENDPOINTS['claude-cli'].openStream(ai.BUILDERS['claude-cli'](searcher, messages), AbortSignal.timeout(10000), { specs: [], invoke: run });
      let printed = '';
      for await (const chunk of body) printed += chunk;
      assert.match(printed, /answer:claude/);
      assert.match(readCalls().at(-1).prompt, /^WebSearch is the only tool available/);
      assert.equal(readCalls().at(-1).args.includes('--mcp-config'), false);
    }
    {
      const { result, of } = await searchWith('allow', () => 'deny', { enabledTools: ['read_file'] });
      assert.ok(result.ok, JSON.stringify(result.error));
      assert.equal(of('authorization_required').length, 0);
      assert.deepEqual(of('tool_result').map(d => d.ok), [true, true]);
      assert.match(readCalls().at(-1).prompt, /^Use only mouaif MCP tools.*WebSearch is also available/);
    }
    { // Without a chat, the option does nothing.
      const result = await ai.chat(searcher, messages);
      assert.ok(result.ok, JSON.stringify(result.error));
      const { args } = readCalls().at(-1);
      assert.equal(args[args.indexOf('--tools') + 1], '');
      assert.equal(args.includes('--permission-prompt-tool'), false);
    }
    { // Stop during a search.
      const stop = new AbortController();
      const { result } = await searchWith({ signal: stop.signal, onEvent(name) { if (name === 'tool_call') setImmediate(() => stop.abort()); } });
      assert.equal(result.error.code, 'EABORTED');
      assert.equal(fs.existsSync(readCalls().at(-1).cwd), false);
    }
    // Ending on a tool call is a finished turn, not a failure, for every CLI.
    // The approval wait must not count as generation time.
    for (const binary of Object.keys(samples)) {
      const events = [], rounds = [];
      const calls = readCalls().length;
      const result = await ai.streamChat({
        model: { id: 'exercise-silent', provider: binary + '-cli' }, projectDir: project, chatId: chat.id,
        enabledTools: ['read_file', 'shell'], messages, signal: AbortSignal.timeout(10000),
        onRoundUsage: usage => rounds.push(usage),
        onEvent(name, data) {
          events.push({ name, data });
          if (name === 'authorization_required') setTimeout(() => auth.recordDecision(project, chat.id, data.callId, 'deny'), 1500);
        }
      });
      assert.ok(result.ok, binary + ' ' + JSON.stringify(result.error));
      assert.equal(events.filter(e => e.name === 'error').length, 0);
      assert.equal(readCalls().length, calls + 1, 'never rerun a CLI whose actions already ran');
      const texts = events.filter(e => e.name === 'message').map(e => e.data.delta);
      assert.equal(texts.length, 2, JSON.stringify(texts));
      assert.equal(texts[0], 'working');
      assert.match(texts[1], /did not provide a final response/);
      if (binary !== 'copilot') assert.ok(rounds.at(-1).streamingMs < 1400, binary + ' ' + rounds.at(-1).streamingMs);
    }
    // A run's token counts add up every model request. The price needs that
    // sum, the context size needs the last request alone.
    const context = async (provider, id) => {
      const inputs = [], rounds = [];
      const result = await ai.streamChat({
        model: { id, provider }, projectDir: project, chatId: chat.id, enabledTools: ['read_file', 'shell'], messages,
        onRoundUsage: usage => rounds.push(usage),
        onEvent(name, data) {
          if (name === 'usage_input') inputs.push(data.promptTokens);
          if (name === 'authorization_required') auth.recordDecision(project, chat.id, data.callId, 'deny');
        }
      });
      assert.ok(result.ok, JSON.stringify(result.error));
      return { inputs, shown: result.usage.promptTokens, billed: rounds.at(-1).promptTokens };
    };
    assert.deepEqual(await context(type, 'default'), { inputs: [5], shown: 5, billed: 5 });
    assert.deepEqual(await context(type, 'exercise'), { inputs: [], shown: 0, billed: 5 }, 'not known after a tool call');
    const start = n => ({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: n, cache_read_input_tokens: 100 } } } });
    samples.claude.unshift(start(10), start(20));
    samples.claude.at(-1).usage = { input_tokens: 30, cache_read_input_tokens: 200, output_tokens: 2 };
    fixture('claude');
    assert.deepEqual(await context('claude-cli', 'exercise'), { inputs: [120], shown: 120, billed: 230 });
    // Claude Code's thinking and its own cost estimate reach the chat.
    samples.claude.splice(1, 0, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'let me think' } } });
    samples.claude.at(-1).total_cost_usd = 0.0125;
    fixture('claude');
    const thoughts = [];
    const priced = await ai.streamChat({ model: { id: 'default', provider: 'claude-cli' }, messages,
      onEvent(name, data) { if (name === 'reasoning') thoughts.push(data.delta); } });
    assert.deepEqual(thoughts, ['let me think']);
    assert.equal(priced.providerCost, 0.0125);
    assert.match(readCalls().at(-1).args.join(' '), /--settings \{"showThinkingSummaries":true\}/);
    // So does the thinking of the CLIs that report it, once each.
    const thinkingOf = (provider, rows) => {
      const parse = require('../src/ai-cli.js').createParser(provider);
    return rows.flatMap(row => [...parse('', JSON.stringify(row))]).filter(e => e.name === 'reasoning').map(e => e.data.delta);
    };
    const thinks = text => ({ type: 'item.completed', item: { type: 'reasoning', text } });
    assert.deepEqual(thinkingOf('codex-cli', [thinks('one'), thinks('two')]), ['one', '\n\ntwo']);
    const whole = { type: 'assistant.reasoning', data: { content: 'hmm' } };
    assert.deepEqual(thinkingOf('copilot-cli', [{ type: 'assistant.reasoning_delta', data: { deltaContent: 'hmm' } }, whole]), ['hmm']);
    assert.deepEqual(thinkingOf('copilot-cli', [whole]), ['hmm']);
    // Only the opening instructions move; without any, the CLI keeps its own.
    const claude = { id: 'default', provider: 'claude-cli' };
    await ai.chat(claude, [...messages, { role: 'system', content: 'wrap up' }, { role: 'user', content: 'go' }]);
    assert.equal(readCalls().at(-1).system, 'be brief');
    assert.match(readCalls().at(-1).prompt, /wrap up/);
    await ai.chat(claude, messages.slice(1));
    assert.equal(readCalls().at(-1).system, undefined);
    // Gemini takes its options from the private workspace settings.
    const gemini = options => ai.chat({ id: 'default', provider: 'gemini-cli', ...options }, messages).then(() => readCalls().at(-1).configs);
    assert.equal(await gemini({}), undefined);
    const given = await gemini({ thinkingLevel: 'low', temperature: 0, seed: 7, stop: ['END'], frequency_penalty: 0.5, presence_penalty: 0 });
    assert.deepEqual(given.customOverrides.map(o => [o.match.model, o.modelConfig.generateContentConfig]), [
    ['chat-base', { temperature: 0, frequencyPenalty: 0.5, presencePenalty: 0, seed: 7, stopSequences: ['END'] }], ['chat-base-2.5', { thinkingConfig: { thinkingBudget: 2048 } }], ['chat-base-3', { thinkingConfig: { thinkingLevel: 'LOW' } }]
    ]);

    auth.setAuthorization(project, { tools: { file: { mode: 'allow' }, shell: { mode: 'allow' } } });
    await context('claude-cli', 'exercise-large');
    auth.setAuthorization(project, { tools: { file: { mode: 'allow' }, shell: { mode: 'ask' } } });

    const cancel = new AbortController();
    const stopped = await ai.streamChat({
    model: { id: 'exercise', provider: type }, projectDir: project, chatId: chat.id,
    enabledTools: ['read_file', 'shell'], messages, signal: cancel.signal,
    onEvent(name) { if (name === 'authorization_required') cancel.abort(); }
    });
    assert.equal(stopped.error.code, 'EABORTED');
    assert.equal(fs.existsSync(path.join(work, 'result.txt')), false);
    assert.equal(fs.existsSync(readCalls().at(-1).cwd), false);

    // Exercise persistence and the next turn through the actual SSE route.
    auth.setAuthorization(project, { tools: { shell: { mode: 'allow' } } });
    const post = modelId => call(`chats/${chat.id}/messages/stream`, {
    projectDir: project, chatId: chat.id, providerId: type, modelId, content: 'check tools'
    });
    const mcp = require('../src/mcp.js');
    const { listComposedToolSpecs, callTool } = mcp;
    chats.updateChat(project, chat.id, { tools: ['read_file', 'shell', 'mcp__test__echo'] });
    auth.setChatAuthorization(project, chat.id, { mcp: { servers: { test: { mode: 'allow' } } } });
    mcp.listComposedToolSpecs = () => [{ name: 'mcp__test__echo', parameters: { type: 'object' } }];
    mcp.callTool = async (dir, server, name, args) => {
    assert.deepEqual([dir, server, name, args.text], [project, 'test', 'echo', 'ping']);
    return { ok: true, content: [{ type: 'text', text: 'pong' }] };
    };
    let stream;
    try { stream = await post('exercise'); }
    finally { Object.assign(mcp, { listComposedToolSpecs, callTool }); }
    assert.match(stream, /pong/);
    assert.match(stream, /approved:codex/);
    assert.match(stream, /event: tool_call[\s\S]*event: tool_result/);
    await post('default');
    const history = readCalls().at(-1).prompt;
    assert.match(history, /tool_calls/);
    assert.match(history, /working folder content/);
    assert.match(history, /tool_call_id/);
    assert.throws(() => [...ai.PARSERS[type]('', JSON.stringify({ type: 'item.started', item: { type: 'command_execution' } }))], /unexpected tool/);
    assert.equal((await send('--unsafe')).error.code, 'EBADMODEL');
    assert.equal((await ai.chat({ id: 'default', provider: type, borrowed: {} }, messages)).error.code, 'ECLILOCAL');
    assert.equal((await ai.chat({ id: 'default', provider: type }, [{ role: 'user', content: [{ type: 'image_url' }] }])).error.code, 'EBADINPUT');
    // Every CLI gets the images of the chat, in order and never as text.
    const picture = (data, mime = 'image/png') => ({ type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } });
    const older = [{ role: 'user', content: [{ type: 'text', text: 'see this' }, picture('QUJD')] }, { role: 'assistant', content: 'seen' }];
    for (const binary of Object.keys(samples)) {
      const look = content => ai.chat({ id: 'default', provider: binary + '-cli' }, [...older, { role: 'user', content }]);
      assert.equal((await look([{ type: 'text', text: 'and @this' }, picture('REVG', 'image/jpg')])).text, 'answer:' + binary);
      const sent = readCalls().at(-1);
      assert.deepEqual(sent.images, ['QUJD', 'REVG'], binary);
      assert.match(sent.prompt, /see this\\n\[attached image 1\].*and .*this\\n\[attached image 2\]/);
      assert.ok(!/QUJD|REVG/.test(sent.prompt) && !fs.existsSync(sent.cwd));
      if (binary === 'codex') assert.equal(sent.args.at(-1), '-');
    }
    const show = (...parts) => ai.chat({ id: 'default', provider: type }, [...older, { role: 'user', content: parts }]);
    assert.equal((await show(picture('QUJD', 'image/bmp'))).error.code, 'EBADINPUT');
    assert.equal((await show(...Array(21).fill(0).map(() => picture('REVG')))).error.code, 'ETOOLARGE');
    // An old image over the limit must not block the chat.
    assert.equal((await show(...Array(20).fill(0).map(() => picture('REVG')))).text, 'answer:codex');
    assert.match(readCalls().at(-1).prompt, /\[image no longer available\]/);
    // A picture a tool returns reaches the CLI as a picture.
    fs.writeFileSync(path.join(work, 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    for (const binary of Object.keys(samples)) {
      const seen = await ai.streamChat({ model: { id: 'exercise-image', provider: binary + '-cli' }, projectDir: project, chatId: chat.id,
        enabledTools: ['read_file', 'shell'], messages, onEvent() {} });
      assert.ok(seen.ok, binary + ' ' + JSON.stringify(seen.error));
    }
    // Codex reports a reconnect it recovers from as an error row.
    samples.codex.splice(1, 0, { type: 'error', message: 'Reconnecting... 1/5' });
    // Two whole messages in a row stay apart.
    samples.codex.splice(1, 0, { type: 'item.completed', item: { type: 'agent_message', text: 'Checking.' } });
    fixture('codex');
    assert.equal((await send('default')).text, 'Checking.\n\nanswer:codex');
    assert.match((await send('dropped')).error.message, /Codex CLI: Reconnecting\.\.\. 5\/5/);
    assert.match((await send('bad')).error.message, /Invalid CLI response/);
    assert.match((await send('error')).error.message, /login required/);
    assert.match((await send('truncated')).error.message, /no complete text/);
    // One failure, one frame: it carries the saved row's id for the UI card.
    const failed = await post('error');
    assert.equal(failed.match(/^event: error$/gm).length, 1, failed);
    assert.match(failed, /event: error\ndata: .*login required.*"clientId":"e_/);
    const err = (await send('fail')).error;
    assert.match(err.message, /exited \(7\)/);
    assert.doesNotMatch(err.message, /private stderr/);
    fixture('copilot', '1.0.114');
    assert.match((await ai.chat({ id: 'default', provider: 'copilot-cli' }, messages)).error.message, /1.0.115/);
    // A silent CLI gets far longer than an HTTP provider, but not forever.
    const endpoint = ai.ENDPOINTS[type];
    assert.ok(endpoint.idleMs > 10 * 60 * 1000);
    const { idleMs } = endpoint;
    endpoint.idleMs = 1000;
    try { assert.equal((await send('hang')).error.code, 'ETIMEOUT'); }
    finally { endpoint.idleMs = idleMs; }
    const ctrl = new AbortController();
    const task = send('hang', { signal: ctrl.signal });
    for (let i = 0; i < 100 && !readCalls().at(-1).args.includes('hang'); i++) await new Promise(r => setTimeout(r, 20));
    ctrl.abort();
    assert.equal((await task).error.code, 'EABORTED');
    assert.ok(readCalls().at(-1).args.includes('hang'));
    assert.ok(!fs.existsSync(readCalls().at(-1).cwd));
    console.log('PASS native CLI settings, catalogs, HTTP chats, MCP tools, working folders, approvals, history, usage, failures and cancellation');
  } finally {
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
