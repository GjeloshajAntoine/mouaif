// Prompt-cache handling around failed and retried rounds.
//
// 1. An Anthropic stream that dies after message_start was already billed
//    for its input, cache write included. The failed turn's usage must
//    still carry it instead of dropping the round.
// 2. The post-tool "your previous response was empty" reminder must not be
//    sent as a system message to Claude through OpenRouter: OpenRouter folds
//    system messages into Anthropic's system block, so a late one changes
//    the cached prefix (and steals the system breakpoint).
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Isolate the app store before any src module is required.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-failed-turn-cache-'));
process.env.MOUAIF_HOME = path.join(tmp, 'home');

const ai = require('../src/ai.js');
const settings = require('../src/settings.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  -- ' + detail : '')); }
}

const projectDir = path.join(tmp, 'project');
fs.mkdirSync(projectDir, { recursive: true });
settings.setProject(projectDir, { tools: { shell: { enabled: true, mode: 'allow' } } });

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function droppedAnthropicStream() {
  const { server, port } = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const frame = (type, obj) => res.write('event: ' + type + '\ndata: ' + JSON.stringify(Object.assign({ type }, obj)) + '\n\n');
      frame('message_start', { message: { usage: { input_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 4000 } } });
      frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Partial' } });
      // The connection drops before message_delta / message_stop.
      setTimeout(() => res.destroy(), 30);
    });
  });
  const events = [];
  const result = await ai.streamChat({
    model: { id: 'claude-sonnet-5', provider: 'anthropic', baseUrl: 'http://127.0.0.1:' + port, apiKey: 'k', auth: 'apikey' },
    messages: [{ role: 'user', content: 'hi' }],
    projectDir,
    chatId: 'failedcache1',
    onEvent: (name, data) => events.push({ name, data })
  });
  server.close();
  check('dropped stream: turn fails', result.ok === false, JSON.stringify(result.error || {}));
  check('dropped stream: error reached the chat', events.some((e) => e.name === 'error'));
  const u = result.usage || {};
  check('dropped stream: billed prompt kept (4200)', u.promptTokens === 4200, JSON.stringify(u));
  check('dropped stream: cache write kept (4000)', u.cacheCreationTokens === 4000, JSON.stringify(u));
}

async function openRouterClaudeEmptyReplyReminder() {
  const bodies = [];
  const delta = (content) => ({ choices: [{ delta: { content }, index: 0 }] });
  const stop = { choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] };
  const toolCall = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'shell', arguments: '{"cmd":"echo hi"}' } }] }, index: 0 }] };
  const toolStop = { choices: [{ delta: {}, finish_reason: 'tool_calls', index: 0 }] };
  const scripts = [[toolCall, toolStop], [stop], [delta('Summary.'), stop]];
  const { server, port } = await listen((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { bodies.push(JSON.parse(raw)); } catch { bodies.push(null); }
      const script = scripts[Math.min(bodies.length - 1, scripts.length - 1)];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const payload of script) res.write('data: ' + JSON.stringify(payload) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  const result = await ai.streamChat({
    model: { id: 'anthropic/claude-sonnet-5', provider: 'openrouter', baseUrl: 'http://127.0.0.1:' + port, apiKey: 'k', auth: 'apikey' },
    messages: [{ role: 'system', content: 'Stable system prompt.' }, { role: 'user', content: 'run it' }],
    projectDir,
    chatId: 'failedcache2',
    onEvent: () => {}
  });
  server.close();
  check('reminder: three requests (tool, empty, retry)', bodies.length === 3, 'got ' + bodies.length);
  check('reminder: turn ends ok', result.ok === true, JSON.stringify(result.error || {}));
  const last = bodies[2] && bodies[2].messages;
  const tail = last && last[last.length - 1];
  check('reminder: rides as a user message', tail && tail.role === 'user', JSON.stringify(tail));
  const systems = (last || []).filter((m) => m.role === 'system');
  check('reminder: only the original system message is sent', systems.length === 1, JSON.stringify(systems));
  check('reminder: system breakpoint stays on the original system prompt',
    systems[0] && JSON.stringify(systems[0].content).includes('cache_control'), JSON.stringify(systems[0]));
}

async function main() {
  await droppedAnthropicStream();
  await openRouterClaudeEmptyReplyReminder();
  console.log('--- ' + passed + ' passed, ' + failed + ' failed ---');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
