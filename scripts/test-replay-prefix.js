// The prompt prefix a chat replays from the database must equal what was sent
// live, or every provider's prompt cache misses from the first difference on
// (docs/features/prompt-caching.md). Drives the real chat handler for two
// turns against a scripted upstream and compares the request bodies.
'use strict';

const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Isolate the app store before any src module is required.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-replay-'));
process.env.MOUAIF_HOME = path.join(tmp, 'home');

const { handleChatStream } = require('../src/server-handlers-chats.js');
const messages = require('../src/messages.js');
const chats = require('../src/chats.js');
const settings = require('../src/settings.js');
const db = settings.getDb();

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '\n      ' + detail : '')); }
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const requests = [];
let script = [];

function openaiRound(round) {
  const out = [];
  const delta = (d) => out.push({ choices: [{ index: 0, delta: d }] });
  if (round.thinking) {
    // DeepSeek's field, and OpenRouter's in two pieces with the signature last.
    delta({ reasoning_content: round.thinking });
    delta({ reasoning_details: [{ type: 'reasoning.text', text: round.thinking, index: 0 }] });
    delta({ reasoning_details: [{ type: 'reasoning.text', text: '!', signature: 'sig-' + round.thinking, index: 0 }, { type: 'reasoning.encrypted', data: 'enc', index: 1 }] });
  }
  if (round.text) delta({ content: round.text });
  (round.calls || []).forEach((c, index) => delta({ tool_calls: [{ index, id: c.id, function: { name: c.name, arguments: c.args } }] }));
  out.push({ choices: [{ index: 0, delta: {}, finish_reason: round.calls ? 'tool_calls' : 'stop' }] });
  out.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } });
  return out.map((o) => 'data: ' + JSON.stringify(o) + '\n\n').join('') + 'data: [DONE]\n\n';
}

// Each call in its own frame, the signature on the first, as Gemini sends them.
function geminiRound(round) {
  const parts = [];
  if (round.thinking) parts.push({ text: round.thinking, thought: true });
  if (round.text) parts.push({ text: round.text });
  (round.calls || []).forEach((c, i) => parts.push({ functionCall: { name: c.name, args: JSON.parse(c.args), id: c.id }, ...(i ? {} : { thoughtSignature: 'sig-' + c.id }) }));
  return parts.map((part, i) => 'data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, ...(i === parts.length - 1 ? { finishReason: 'STOP' } : {}) }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5 } }) + '\n\n').join('');
}

function anthropicRound(round) {
  const out = [{ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 90 } } }];
  let index = 0;
  const block = (start, deltas) => {
    out.push({ type: 'content_block_start', index, content_block: start });
    for (const d of deltas) out.push({ type: 'content_block_delta', index, delta: d });
    out.push({ type: 'content_block_stop', index });
    index++;
  };
  if (round.thinking) block({ type: 'thinking', thinking: '' }, [{ type: 'thinking_delta', thinking: round.thinking }, { type: 'signature_delta', signature: 'sig-' + round.thinking }]);
  if (round.text) block({ type: 'text', text: '' }, [{ type: 'text_delta', text: round.text }]);
  for (const c of round.calls || []) block({ type: 'tool_use', id: c.id, name: c.name, input: {} }, [{ type: 'input_json_delta', partial_json: c.args }]);
  out.push({ type: 'message_delta', delta: { stop_reason: round.calls ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } });
  out.push({ type: 'message_stop' });
  return out.map((o) => 'event: ' + o.type + '\ndata: ' + JSON.stringify(o) + '\n\n').join('');
}

function mockRes() {
  return { statusCode: 0, body: '', writeHead(code) { this.statusCode = code; }, write(c) { this.body += c; }, end() {}, setHeader() {}, getHeader() { return undefined; } };
}
function mockReq(body) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, on(event, cb) {
    if (event === 'data') process.nextTick(() => cb(Buffer.from(JSON.stringify(body))));
    if (event === 'end') process.nextTick(cb);
  } };
}

const strip = (value) => JSON.parse(JSON.stringify(value, (k, v) => (k === 'cache_control' ? undefined : v)));
// A string body and its one-text-block form are the same prompt; the
// breakpoint wraps whichever message is last.
const canon = (m) => JSON.stringify(m && Array.isArray(m.content) && m.content.length === 1 && m.content[0].type === 'text'
  ? Object.assign({}, m, { content: m.content[0].text }) : m);

function comparePrefix(label, live, replay) {
  const a = strip(live.messages || live.contents);
  const b = strip(replay.messages || replay.contents);
  for (const key of ['system', 'systemInstruction', 'tools']) {
    check(label + ': ' + key + ' unchanged', JSON.stringify(strip(live)[key]) === JSON.stringify(strip(replay)[key]));
  }
  let at = a.findIndex((m, i) => canon(m) !== canon(b[i]));
  if (at < 0) return check(label + ': all ' + a.length + ' live messages replay unchanged', true);
  const x = canon(a[at]);
  const y = canon(b[at]) || '(missing)';
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  check(label + ': all ' + a.length + ' live messages replay unchanged', false,
    'message ' + at + ' differs\n      live   …' + x.slice(Math.max(0, i - 50), i + 90) + '\n      replay …' + y.slice(Math.max(0, i - 50), i + 90));
}

async function twoTurns(projectDir, modelId, rounds, second) {
  const chatId = chats.createChat(projectDir, { title: 'replay' }).id;
  requests.length = 0;
  script = rounds.concat([{ text: 'Second answer.' }]);
  await handleChatStream(mockReq({ projectDir, modelId, content: 'first' }), mockRes(), chatId, null);
  const live = requests[requests.length - 1];
  const res = mockRes();
  await handleChatStream(mockReq({ projectDir, modelId: second || modelId, content: 'next' }), res, chatId, null);
  return { chatId, live, replay: requests[requests.length - 1], count: requests.length };
}

(async function main() {
  const projectDir = path.join(tmp, 'project');
  fs.mkdirSync(path.join(projectDir, 'dir'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'alpha "quoted"\nbeta\n');
  fs.writeFileSync(path.join(projectDir, 'dir', 'pic.png'), Buffer.from(PNG, 'base64'));

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const round = script.shift() || { text: 'ok' };
      if (round.status) { res.writeHead(round.status, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: round.error } })); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(/\/messages$/.test(req.url) ? anthropicRound(round) : /:streamGenerateContent/.test(req.url) ? geminiRound(round) : openaiRound(round));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  settings.setProject(projectDir, {
    models: [
      { id: 'mock', provider: 'openai-compatible', label: 'Mock' },
      { id: 'mock-two', provider: 'openai-compatible', label: 'Mock two' },
      { id: 'claude-opus-4-8', provider: 'anthropic', label: 'Claude' },
      { id: 'deepseek-flash', provider: 'deepseek', label: 'DeepSeek' },
      { id: 'google/gemini-4-neon', provider: 'openrouter', label: 'Router' },
      { id: 'anthropic/claude-opus-5.6', provider: 'openrouter', label: 'Router Claude' },
      { id: 'gemini-4-neon', provider: 'gemini', label: 'Gemini' }
    ],
    tools: { shell: { enabled: true, mode: 'allow' }, file: { enabled: true, mode: 'allow' }, subagent: { enabled: true, mode: 'allow' } }
  });
  settings.setApp({ providers: [
    { id: 'openai-compatible', type: 'openai-compatible', baseUrl, apiKey: 'k' },
    { id: 'anthropic', type: 'anthropic', baseUrl, apiKey: 'k' },
    ...['deepseek', 'openrouter', 'gemini'].map((id) => ({ id, type: id, baseUrl, apiKey: 'k' }))
  ] });

  // One round per way the replay used to drift from the live request.
  const cases = {
    'arguments written with spaces': [{ text: 'Looking.', calls: [{ id: 'call_a', name: 'shell', args: '{"cmd": "echo one"}' }] }],
    'call id over 40 characters': [{ calls: [{ id: 'call-' + 'e'.repeat(36), name: 'shell', args: '{"cmd":"echo one"}' }] }],
    'whitespace before a call': [{ text: '\n\n', calls: [{ id: 'call_b', name: 'shell', args: '{"cmd":"echo one"}' }] }],
    'file tools': [
      { calls: [{ id: 'call_c', name: 'read_file', args: '{"path":"a.txt"}' }] },
      { calls: [{ id: 'call_d', name: 'list_files', args: '{"path":"."}' }] },
      { calls: [{ id: 'call_e', name: 'search_files', args: '{"query":"alpha"}' }] }
    ],
    'several calls in one round': [{ text: 'Both.', calls: [
      { id: 'call_f', name: 'shell', args: '{"cmd": "echo one"}' }, { id: 'call_g', name: 'read_file', args: '{"path": "a.txt"}' }] }],
    'a tool that returns an image': [{ calls: [{ id: 'call_h', name: 'read_file', args: '{"path":"dir/pic.png"}' }] }, { calls: [{ id: 'call_i', name: 'shell', args: '{"cmd":"echo two"}' }] }]
  };
  for (const [label, rounds] of Object.entries(cases)) {
    const r = await twoTurns(projectDir, 'mock', rounds.concat([{ text: 'Done.' }]));
    comparePrefix(label, r.live, r.replay);
  }

  const think = [
    { thinking: 'plan', text: 'Looking.', calls: [{ id: 'toolu_1', name: 'shell', args: '{"cmd": "echo one"}' }] },
    { thinking: 'more', calls: [{ id: 'toolu_2', name: 'shell', args: '{"cmd":"echo two"}' }, { id: 'toolu_3', name: 'read_file', args: '{"path":"a.txt"}' }] },
    { thinking: 'last', text: 'Done.' }
  ];
  const claude = await twoTurns(projectDir, 'claude-opus-4-8', think);
  comparePrefix('Claude thinking blocks', claude.live, claude.replay);

  const lastAnswer = claude.replay.messages[claude.replay.messages.length - 2];
  check('Claude: the final answer keeps its thinking block', lastAnswer.content[0].signature === 'sig-last', JSON.stringify(lastAnswer));

  // ---- Reasoning other providers want back -------------------------------
  {
    const replies = (request) => request.messages.filter((m) => m.role === 'assistant');
    const deep = await twoTurns(projectDir, 'deepseek-flash', think);
    comparePrefix('DeepSeek reasoning', deep.live, deep.replay);
    check('DeepSeek: every reply goes back with its reasoning', JSON.stringify(replies(deep.replay).map((m) => m.reasoning_content)) === '["plan","more","last"]', JSON.stringify(replies(deep.replay)));
    const moved = await twoTurns(projectDir, 'mock', [think[0], { text: 'Done.' }], 'deepseek-flash');
    check('DeepSeek: a reply by another model gets an empty reasoning field', replies(moved.replay).length === 2 && replies(moved.replay).every((m) => m.reasoning_content === ''), JSON.stringify(replies(moved.replay)));
    const away = await twoTurns(projectDir, 'deepseek-flash', think, 'mock');
    check('DeepSeek: another provider never gets the field', !/reasoning_content/.test(JSON.stringify(away.replay)));

    const router = await twoTurns(projectDir, 'google/gemini-4-neon', think);
    comparePrefix('OpenRouter reasoning details', router.live, router.replay);
    check('OpenRouter: streamed pieces are joined, with their signature', JSON.stringify(replies(router.live)[0].reasoning_details)
      === '[{"type":"reasoning.text","text":"plan!","index":0,"signature":"sig-plan"},{"type":"reasoning.encrypted","data":"enc","index":1}]', JSON.stringify(replies(router.live)[0]));
    const bound = await twoTurns(projectDir, 'anthropic/claude-opus-5.6', think);
    check('OpenRouter: bound Claude thinking goes back within the turn only', /sig-plan/.test(JSON.stringify(bound.live)) && !/sig-/.test(JSON.stringify(bound.replay)));

    const gemini = await twoTurns(projectDir, 'gemini-4-neon', think);
    comparePrefix('Gemini tool rounds', gemini.live, gemini.replay);
    const turns = gemini.replay.contents;
    check('Gemini: tools are declared', gemini.live.tools[0].functionDeclarations.some((f) => f.name === 'shell' && f.parametersJsonSchema.type === 'object'));
    check('Gemini: turns alternate and one round\'s results share a turn', turns.map((t) => t.role).join() === 'user,model,user,model,user,model,user'
      && turns[4].parts.length === 2 && turns[4].parts.every((p) => p.functionResponse && p.functionResponse.response.result), JSON.stringify(turns));
    check('Gemini: calls go back with their own signature and id', turns[3].parts[0].thoughtSignature === 'sig-toolu_2' && turns[3].parts[1].functionCall.id === 'toolu_3' && !turns[3].parts[1].thoughtSignature, JSON.stringify(turns[3]));
    check('Gemini: thoughts are shown', messages.listMessages(projectDir, gemini.chatId).some((m) => m.role === 'assistant' && m.reasoning === 'plan'));
    const foreign = await twoTurns(projectDir, 'mock', [think[0], { text: 'Done.' }], 'gemini-4-neon');
    check('Gemini: a call by another model gets the stand-in signature', foreign.replay.contents[1].parts.find((p) => p.functionCall).thoughtSignature === 'skip_thought_signature_validator', JSON.stringify(foreign.replay.contents[1]));
  }

  // ---- What the row store keeps, and for whom ----------------------------
  {
    const r = await twoTurns(projectDir, 'mock', cases['file tools'].concat([{ text: 'Done.' }]));
    check('ordinary rounds store nothing extra', messages.listWire(projectDir, r.chatId).size === 0);
    const calls = db.prepare("SELECT usage, model_id FROM message_store WHERE chat_id = ? AND role = 'tool' AND phase = 'call' ORDER BY seq").all(r.chatId);
    check('a round without text keeps its usage on its call row', calls.length === 3 && calls.every((c) => JSON.parse(c.usage || '{}').cacheReadTokens === 40 && c.model_id === 'mock'), JSON.stringify(calls));
    const usage = messages.listMessages(projectDir, r.chatId).find((m) => m.role === 'assistant').usage;
    check('an unreported cache count is left out, not saved as 0', usage.cacheReadTokens === 40 && !('cacheCreationTokens' in usage), JSON.stringify(usage));
  }
  {
    const long = 'call-' + 'e'.repeat(36);
    const r = await twoTurns(projectDir, 'mock', [{ calls: [{ id: long, name: 'shell', args: '{"cmd": "echo one"}' }] }, { text: 'Done.' }], 'mock-two');
    const call = r.replay.messages.find((m) => m.tool_calls).tool_calls[0];
    check('another model gets the portable form', call.id !== long && call.function.arguments === '{"cmd":"echo one"}', JSON.stringify(call));
    const c = await twoTurns(projectDir, 'claude-opus-4-8', think, 'mock');
    check('another provider gets no thinking blocks', !/anthropicBlocks|sig-/.test(JSON.stringify(c.replay)));
    check('the page never receives the stored provider form', !/"wire"|sig-/.test(JSON.stringify(messages.listMessages(projectDir, c.chatId))));
  }

  {
    // The round after a background delegation starts on a row whose own result
    // is still missing. Its fields must not be compared with that call.
    const { roundWire } = require('../src/replayWire.js');
    const call = (seq, id, args) => ({ seq, role: 'tool', phase: 'call', toolCallId: id, name: 'shell', args, content: '{}' });
    const rows = [call(5, 'c5', { cmd: 'b' }), { seq: 6, role: 'tool', phase: 'result', toolCallId: 'c5', name: 'shell', content: '{"ok":true}' }];
    const fn = (id, args) => ({ id, type: 'function', function: { name: 'shell', arguments: args } });
    const options = { model: { provider: 'p', id: 'm' } };
    const out = roundWire(rows, { assistant: { content: null, tool_calls: [fn('c5', '{"cmd": "b"}')] }, tools: [{ tool_call_id: 'c5', content: 'text' }], images: [] }, options, messages.reconstructUpstreamHistory);
    check('a round stores exactly its own differences', JSON.stringify(out) === '[[5,{"model":"p/m","args":"{\\"cmd\\": \\"b\\"}"}],[6,{"model":"p/m","content":"text"}]]', JSON.stringify(out));
    const pending = roundWire([call(7, 'c7', { cmd: 'b' })], { assistant: { content: null, tool_calls: [fn('c7', '{"cmd": "b"}')] }, tools: [{ tool_call_id: 'c7', content: 'started' }], images: [] }, options, messages.reconstructUpstreamHistory);
    check('a call still waiting for its result keeps its exact arguments', pending.length === 1 && pending[0][1].args === '{"cmd": "b"}', JSON.stringify(pending));
  }

  // ---- What a prompt brings along stays where it was ----------------------
  {
    settings.setProject(projectDir, Object.assign({}, settings.getProject(projectDir), { tags: { 'a.txt': { tags: ['x'], includeInChat: true } } }));
    const n = path.join(tmp, 'n');
    settings.setApp({ hooks: { enabled: true, list: [{ id: 'ctx', event: 'context.build', handler: { kind: 'command', shell: 'node',
      script: "const fs=require('fs');const p=" + JSON.stringify(n) + ";const i=fs.existsSync(p)?+fs.readFileSync(p):0;fs.writeFileSync(p,String(i+1));process.stdout.write(JSON.stringify({context:'turn '+i}))" } }] } });
    for (const modelId of ['mock', 'claude-opus-4-8']) {
      fs.writeFileSync(path.join(projectDir, 'note.md'), 'mentioned body\n');
      const rewrite = chats.createChat(projectDir, { title: 'rewrite' }).id;
      messages.replaceMessages(projectDir, rewrite, ['one', 'two'].map(content => ({ role: 'user', content })));
      messages.saveWire(projectDir, rewrite, [[0, { context: 'a' }], [1, { context: 'b' }]]);
      const [one, two] = messages.listMessages(projectDir, rewrite);
      messages.replaceMessages(projectDir, rewrite, [two, { ...one, content: 'edited' }]);
      const saved = messages.listWire(projectDir, rewrite);
      check('rewrite retains moved metadata but drops edited metadata', saved.size === 1 && saved.get(0)?.context === 'b');
      const chatId = chats.createChat(projectDir, { title: 'extras' }).id;
      requests.length = 0;
      const artifacts = require('../src/artifacts.js');
      const turns = ['look at @note.md and @a.txt', 'plain', 'third'];
      for (let i = 0; i < turns.length; i++) {
        artifacts.save(projectDir, chatId, 'file' + i + '.txt', 'x');
        // The mentioned file changes on disk; what was sent must not.
        if (i) fs.writeFileSync(path.join(projectDir, 'note.md'), 'edited ' + i + '\n');
        script = [{ text: 'Answer ' + i }];
        await handleChatStream(mockReq({ projectDir, modelId, content: turns[i] }), mockRes(), chatId, null);
      }
      check(modelId + ' extras: three requests', requests.length === 3, String(requests.length));
      comparePrefix(modelId + ' extras, turn 1 to 2', requests[0], requests[1]);
      comparePrefix(modelId + ' extras, turn 2 to 3', requests[1], requests[2]);
      const sent = JSON.stringify(requests[2].messages);
      check(modelId + ' extras: mention, artifact list and hook context reach the model',
        sent.includes('mentioned body') && sent.includes('3 in this chat') && sent.includes('turn ') && sent.includes('The user points at this file'));
      // Nothing new to say: the list is not repeated.
      script = [{ text: 'Answer 3' }];
      await handleChatStream(mockReq({ projectDir, modelId, content: 'fourth' }), mockRes(), chatId, null);
      check(modelId + ' extras: an unchanged artifact list is not repeated', JSON.stringify(requests[3].messages).split('[artifacts]').length === JSON.stringify(requests[2].messages).split('[artifacts]').length);
    }
    settings.setApp({ hooks: { enabled: true, list: [] } });
  }

  // ---- Cost: segments and the final row share one turn total --------------
  {
    const priced = { inputPer1K: 1, outputPer1K: 1 };
    const project = settings.getProject(projectDir);
    project.models.find((m) => m.id === 'mock').pricing = priced;
    settings.setProject(projectDir, project);
    // The delegated run uses a model without a price, so the turn has no exact split.
    const r = await twoTurns(projectDir, 'mock', [
      { text: 'Delegating.', calls: [{ id: 'call_sub', name: 'subagent', args: JSON.stringify({ task: 'say hi', providerId: 'openai-compatible', modelId: 'mock-two' }) }] },
      { text: 'hi' }, { text: 'Done.' }]);
    const rows = messages.listMessages(projectDir, r.chatId).filter((m) => m.role === 'assistant').slice(0, 2);
    const total = rows.reduce((sum, m) => sum + (m.cost && m.cost.known ? m.cost.total : 0), 0);
    // Two parent rounds of 105 tokens at $1/1K. Cached reads cost 10%: 0.069 each.
    check('an unpriced subagent does not bill the first segment twice', rows.length === 2 && rows[0].cost.known && total < 0.069 * 3, JSON.stringify(rows.map((m) => m.cost)));
  }

  // ---- Request builders ---------------------------------------------------
  {
    const { BUILDERS } = require('../src/ai-endpoints.js');
    const convo = [{ role: 'system', content: 's' }, { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', anthropicBlocks: [{ type: 'thinking', thinking: 't', signature: 'x' }, { type: 'text', text: 'a' }] }, { role: 'user', content: 'r' }];
    const build = (id, extra) => BUILDERS.anthropic(Object.assign({ provider: 'anthropic', id, apiKey: 'k' }, extra), convo, true, []);
    const bound = build('claude-opus-5-6');
    check('a model that binds thinking is told to drop a stale block', bound.body.thinking.block_binding.prefix_mismatch_behavior === 'drop_block'
      && bound.body.thinking.type === 'adaptive' && bound.headers['anthropic-beta'] === 'thinking-binding-controls-2026-08-01', JSON.stringify(bound.body.thinking));
    const older = build('claude-opus-4-8');
    check('an older model gets no binding option', !(older.body.thinking && older.body.thinking.block_binding) && !older.headers['anthropic-beta']);
    const { replaysThinkingBlocks } = require('../src/ai-endpoints.js');
    check('a proxy gets no bound blocks from earlier turns', !replaysThinkingBlocks({ provider: 'anthropic', id: 'claude-opus-5-6', baseUrl: 'https://proxy.test' })
      && replaysThinkingBlocks({ provider: 'anthropic', id: 'claude-opus-5-6' }));
  }
  {
    const codex = require('../src/ai-codex.js');
    const done = [...codex.parseEvent('', JSON.stringify({ type: 'response.completed', response: { id: 'resp_1',
      usage: { input_tokens: 2000, output_tokens: 5, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 1500 } },
      prompt_cache_diagnostics: { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 900 } } }))][0].data;
    check('ChatGPT: cache writes and the miss reason are read', done.usage.cacheCreationTokens === 1500 && done.usage.cacheReadTokens === 0
      && done.usage.cacheDiagnostics.reason === 'tools_changed' && done.responseId === 'resp_1', JSON.stringify(done));
    const credential = { version: 2, clientId: 'c', hostId: 'urn:uuid:123e4567-e89b-42d3-a456-426614174000', account: 'a', accountId: 's', accessToken: 'tok', refreshToken: 'r',
      expiresAt: Date.now() + 3600000, scope: 'openid profile email offline_access resource.invoke ' + codex.PLAN_SCOPE };
    const build = (id) => codex.buildRequest({ provider: 'codex', id, auth: 'oauth', __credential: JSON.stringify(credential) },
      [{ role: 'user', content: 'q' }], true, [], { promptCacheKey: 'mouaif-x' }).body;
    const first = build('gpt-6.2-sol');
    check('ChatGPT: the first request compares with nothing', !first.prompt_cache_options);
    codex.rememberResponse(first, 'resp_1');
    const second = build('gpt-6.2-sol');
    check('ChatGPT: the next one names the previous response', second.prompt_cache_options && second.prompt_cache_options.comparison_response_id === 'resp_1');
    const old = build('gpt-5.4');
    codex.rememberResponse(old, 'resp_0');
    check('ChatGPT: older models are not asked', !build('gpt-5.4').prompt_cache_options);
    const other = await codex.withoutDiagnostics(second, new Response('{"error":{"message":"bad input"}}', { status: 400 }));
    const refused = await codex.withoutDiagnostics(second, new Response('{"error":{"param":"prompt_cache_options"}}', { status: 400 }));
    check('ChatGPT: a refused comparison is dropped and not asked again', other === null && refused && !refused.prompt_cache_options
      && refused.prompt_cache_key === 'mouaif-x' && !build('gpt-6.2-sol').prompt_cache_options);
  }

  server.close();
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dir */ }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
