'use strict';

// Command-backed provider: argv parsing, declarative catalogs, NDJSON
// protocol, real process streaming, native tool rounds, errors and abort.
// The app store is isolated before any src module is loaded.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-provider-home-'));
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-provider-project-'));
process.env.MOUAIF_HOME = home;
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';

const cli = require('../src/ai-cli.js');
const { streamChat, readNDJSON } = require('../src/ai-stream.js');
const modelList = require('../src/modelList.js');
const settings = require('../src/settings.js');

const fixture = path.join(project, 'fixture provider.js');
const marker = path.join(project, 'started.txt');
fs.writeFileSync(fixture, String.raw`
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const req = JSON.parse(input);
  fs.writeFileSync(process.env.CLI_TEST_MARKER, JSON.stringify({ argv: process.argv.slice(2), req, cwd: process.cwd() }));
  const send = (row) => process.stdout.write(JSON.stringify(row) + '\n');
  if (req.model === 'bad-json') {
    process.stdout.write('not json\n');
    fs.writeFileSync(process.env.CLI_TEST_MARKER + '.pid', String(process.pid));
    setTimeout(() => send({ type: 'done', usage: { promptTokens: 1, completionTokens: 1 } }), 30000);
    return;
  }
  if (req.model === 'error-event') {
    send({ type: 'error', code: 'EFIXTURE', message: 'fixture event failed' });
    fs.writeFileSync(process.env.CLI_TEST_MARKER + '.pid', String(process.pid));
    setTimeout(() => send({ type: 'done', usage: { promptTokens: 1, completionTokens: 1 } }), 30000);
    return;
  }
  if (req.model === 'exit-error') { process.stderr.write('fixture failed'); process.exitCode = 7; return; }
  if (req.model === 'slow') {
    send({ type: 'message', delta: 'started' });
    setTimeout(() => send({ type: 'done', usage: { promptTokens: 1, completionTokens: 1 } }), 30000);
    return;
  }
  const toolRound = req.messages.some((m) => m.role === 'tool');
  if (req.model === 'tools' && !toolRound) {
    send({ type: 'message', delta: 'Checking. ' });
    send({ type: 'tool_call', id: 'call_progress', name: 'report_progress', arguments: { title: 'CLI fixture', current: 1, total: 2, status: 'running' } });
    send({ type: 'done', usage: { promptTokens: 10, completionTokens: 2 } });
    return;
  }
  send({ type: 'reasoning', delta: 'thinking ' });
  send({ type: 'message', delta: toolRound ? 'Tool finished.' : 'Hello from CLI.' });
  send({ type: 'done', usage: { promptTokens: toolRound ? 20 : 12, completionTokens: toolRound ? 3 : 4, cacheReadTokens: 2 } });
});
`);

function command() {
  return [process.execPath, fixture, 'literal ; $HOME *'].map((part) => /\s/.test(part) ? '"' + part + '"' : part).join(' ');
}

function configure(models = [{ id: 'local', label: 'Local model', contextWindow: 4096 }]) {
  settings.setApp({ providers: [{ id: 'cli', type: 'cli', name: 'Fixture', command: command(), models }] });
}

async function run(modelId, options = {}) {
  const events = [];
  const result = await streamChat({
    model: { id: modelId, provider: 'cli', command: command(), cwd: project },
    messages: [{ role: 'user', content: 'hello' }],
    enabledTools: ['report_progress'],
    onEvent: (name, data) => events.push({ name, data }),
    ...options
  });
  return { events, result };
}

async function main() {
  // argv is data, not shell syntax.
  assert.deepEqual(cli.parseCommand('node "./a file.js" --name \'two words\' ""'), {
    file: 'node', args: ['./a file.js', '--name', 'two words', '']
  });
  assert.deepEqual(cli.parseCommand('node a.js "; $HOME *"').args, ['a.js', '; $HOME *']);
  assert.throws(() => cli.parseCommand('node "unfinished'), /unclosed quote/);
  assert.throws(() => cli.parseCommand('node trailing\\'), /unfinished escape/);
  assert.throws(() => cli.normalizeModels([{ id: 'same' }, { id: 'same' }]), /Duplicate/);
  assert.throws(() => cli.normalizeModels([{ id: 'bad', contextWindow: -1 }]), /positive/);

  // Complete tool calls and streamed OpenAI deltas both normalize.
  const complete = [...cli.parseEvent('', JSON.stringify({ type: 'tool_call', id: 'c1', name: 'read_file', arguments: { path: 'a.js' } }))];
  assert.equal(complete[0].name, 'tool_call_delta');
  assert.equal(complete[0].data.function.arguments, '{"path":"a.js"}');
  assert.equal(complete.at(-1).data.reason, 'tool_calls');
  const deltaRow = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] };
  const delta = [...cli.parseEvent('', JSON.stringify(deltaRow))];
  assert.equal(delta[0].data.function.arguments, '{"path":');
  const fragmented = cli.createParser();
  const first = [...fragmented('', JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] }))];
  const second = [...fragmented('', JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.js"}' } }] } }] }))];
  assert.equal(first[0].data.function.arguments, '{"path":');
  assert.equal(second[0].data.function.name, 'read_file', 'a later fragment inherits the call name');
  assert.equal(second[0].data.function.arguments, '"a.js"}', 'fragments are forwarded once, not accumulated twice');
  assert.throws(() => [...cli.parseEvent('', 'not json')], /not valid JSON/);
  assert.throws(() => [...cli.parseEvent('', JSON.stringify({ type: 'tool_call', name: 'x', arguments: '{bad' }))], /invalid JSON arguments/);

  configure();
  const connection = settings.getApp().providers[0];
  const catalog = await modelList.liveModelsFor('cli');
  assert.deepEqual(catalog.models, [{ id: 'local', label: 'Local model', contextWindow: 4096 }]);
  assert.equal(fs.existsSync(marker), false, 'catalog discovery must not spawn the command');
  assert.deepEqual(await modelList.liveModelsFor('cli', { purpose: 'transcription' }).then((r) => r.models), []);
  assert.deepEqual(await modelList.liveModelsFor('cli', { purpose: 'image' }).then((r) => r.models), []);
  assert.deepEqual(await modelList.liveModelsFor('cli', { purpose: 'live' }).then((r) => r.models), []);
  assert.ok(connection.command.includes('fixture provider.js'));

  process.env.CLI_TEST_MARKER = marker;
  const plain = await run('local');
  assert.equal(plain.result.ok, true, JSON.stringify(plain.result));
  const text = plain.events.filter((e) => e.name === 'message').map((e) => e.data.delta).join('');
  assert.equal(text, 'Hello from CLI.');
  assert.equal(plain.result.usage.promptTokens, 12);
  assert.equal(plain.result.usage.completionTokens, 4);
  assert.equal(plain.result.usage.cacheReadTokens, 2);
  const captured = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.deepEqual(captured.argv, ['literal ; $HOME *'], 'metacharacters remain one literal argument');
  assert.equal(captured.cwd, fs.realpathSync(project));
  assert.equal(captured.req.cwd, fs.realpathSync(project));
  assert.equal(captured.req.model, 'local');
  assert.ok(Array.isArray(captured.req.tools) && captured.req.tools.some((t) => t.function.name === 'report_progress'));

  const tools = await run('tools');
  assert.equal(tools.result.ok, true, JSON.stringify(tools.result));
  assert.ok(tools.events.some((e) => e.name === 'tool_call' && e.data.name === 'report_progress'));
  assert.ok(tools.events.some((e) => e.name === 'tool_result' && e.data.ok === true));
  assert.ok(tools.events.some((e) => e.name === 'progress_update'));
  assert.equal(tools.events.filter((e) => e.name === 'message').map((e) => e.data.delta).join(''), 'Checking. Tool finished.');
  assert.equal(tools.result.usage.promptTokens, 20, 'last round prompt wins');
  assert.equal(tools.result.usage.completionTokens, 5, 'completion tokens sum across rounds');

  const malformed = await run('bad-json');
  assert.equal(malformed.result.ok, false);
  assert.equal(malformed.result.error.code, 'EBADCLIJSON', JSON.stringify(malformed.result.error));
  const malformedPid = Number(fs.readFileSync(marker + '.pid', 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(malformedPid, 0), /ESRCH/, 'parser failure kills a still-running provider');

  const errorEventStarted = Date.now();
  const errorEvent = await run('error-event');
  assert.ok(Date.now() - errorEventStarted < 5000, 'an error event returns without draining the provider timer');
  assert.equal(errorEvent.result.ok, false);
  assert.equal(errorEvent.result.error.code, 'EFIXTURE');
  const errorEventPid = Number(fs.readFileSync(marker + '.pid', 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(errorEventPid, 0), /ESRCH/, 'an error event also kills a still-running provider');

  const exited = await run('exit-error');
  assert.equal(exited.result.ok, false);
  assert.match(exited.result.error.message, /fixture failed/);

  const missing = await streamChat({
    model: { id: 'local', provider: 'cli', command: path.join(project, 'missing executable') },
    messages: [{ role: 'user', content: 'hello' }], onEvent: () => {}
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'EUNREACHABLE');

  const controller = new AbortController();
  const slowPromise = run('slow', { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 300));
  controller.abort();
  const slow = await slowPromise;
  assert.equal(slow.result.ok, false);
  assert.equal(slow.result.error.code, 'EABORTED');

  // The shared NDJSON reader still accepts a final line without LF.
  const rows = [];
  for await (const row of readNDJSON(ReadableStream.from([Buffer.from('{"ok":true}')]))) rows.push(row);
  assert.deepEqual(rows, [{ ok: true }]);

  console.log('PASS cli provider: argv, catalogs, streaming, tools, errors, abort');
}

main().then(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
}, (error) => {
  console.error(error);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
  process.exitCode = 1;
});
