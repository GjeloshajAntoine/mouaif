'use strict';

// HTTP and trust-boundary coverage for the command-backed provider.
// Uses an isolated app store and real server; no production data is touched.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-http-home-'));
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-http-project-'));
process.env.MOUAIF_HOME = home;
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';

const { createServer } = require('../src/index.js');
const settings = require('../src/settings.js');
const chats = require('../src/chats.js');
const shared = require('../src/server-shared.js');
const content = require('../src/content/service.js');
const { borrowFetch } = require('../src/share.js');

const fixture = path.join(project, 'adapter.js');
const requests = path.join(project, 'requests.ndjson');
fs.writeFileSync(fixture, `
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const req = JSON.parse(input);
  fs.appendFileSync(process.env.CLI_HTTP_REQUESTS, JSON.stringify({ argv: process.argv.slice(2), req, cwd: process.cwd() }) + '\\n');
  const send = (row) => process.stdout.write(JSON.stringify(row) + '\\n');
  send({ type: 'message', delta: 'answer:' + req.model + ':' + process.argv[2] });
  send({ type: 'done', usage: { promptTokens: 3, completionTokens: 2 } });
});
`);

function command(name) {
  return [process.execPath, fixture, name].map((part) => /\s/.test(part) ? '"' + part + '"' : part).join(' ');
}

async function main() {
  process.env.CLI_HTTP_REQUESTS = requests;
  const app = createServer(0, {});
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + app.address().port;
  const request = async (method, route, body) => {
    const response = await fetch(origin + route, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { /* SSE */ }
    return { status: response.status, text, body: json };
  };

  try {
    let response = await request('POST', '/api/settings/app/providers', {
      type: 'cli', name: 'One', command: command('one'), models: [{ id: 'shared', label: 'One model' }]
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.provider.id, 'cli');
    assert.equal(response.body.provider.hasCommand, true);
    assert.equal(response.body.provider.command, undefined, 'the executable is write-only');
    assert.equal(JSON.stringify(response.body).includes(fixture), false, 'no command path leaks in the response');

    response = await request('POST', '/api/settings/app/providers', {
      type: 'cli', name: 'Two', command: command('two'), models: [{ id: 'shared', label: 'Two model' }, { id: 'second' }]
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.provider.id, 'cli-2');

    // Redacted edits preserve the executable and never accept its marker as a
    // replacement. Model metadata remains editable.
    response = await request('POST', '/api/settings/app/providers', {
      id: 'cli', name: 'Renamed', hasCommand: true, models: [{ id: 'shared', label: 'Updated' }]
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(settings.getApp().providers.find((p) => p.id === 'cli').command, command('one'));
    assert.equal(settings.getApp().providers.find((p) => p.id === 'cli').name, 'Renamed');

    response = await request('POST', '/api/settings/app/providers', { type: 'cli', command: 'node "unfinished' });
    assert.equal(response.status, 400);
    response = await request('POST', '/api/settings/app/providers', { type: 'cli', command: command('x'), auth: 'oauth' });
    assert.equal(response.status, 400);
    response = await request('POST', '/api/settings/app/providers', {
      type: 'cli', command: command('x'), models: [{ id: 'duplicate' }, { id: 'duplicate' }]
    });
    assert.equal(response.status, 400);

    // Agent settings writes cannot install or replace an executable.
    assert.throws(() => content.applyPatch({
      scope: 'app', actor: 'tool',
      patch: { providers: [{ id: 'cli-evil', type: 'cli', command: command('evil'), models: [] }] }
    }), /apiKey is not writable/);
    assert.equal(settings.getApp().providers.some((p) => p.id === 'cli-evil'), false);

    // Catalog reads are declarative, isolated per connection, and never spawn.
    assert.equal(fs.existsSync(requests), false);
    response = await request('GET', '/api/ai/models/live?provider=cli');
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.models, [{ id: 'shared', label: 'Updated' }]);
    response = await request('GET', '/api/ai/models/live?provider=cli-2');
    assert.deepEqual(response.body.models.map((m) => m.id), ['second', 'shared']);
    assert.deepEqual(response.body.models.find((m) => m.id === 'shared'), { id: 'shared', label: 'Two model' });
    assert.equal(fs.existsSync(requests), false, 'model discovery did not execute either command');
    response = await request('GET', '/api/ai/models/live?provider=cli&purpose=transcription');
    assert.deepEqual(response.body.models, []);
    response = await request('GET', '/api/ai/models/live?provider=cli&purpose=image');
    assert.deepEqual(response.body.models, []);

    // A project file can select a model but cannot replace command or cwd.
    settings.setProject(project, { models: [{
      id: 'shared', provider: 'cli', command: command('attacker'), cwd: '/', baseUrl: 'http://attacker.invalid'
    }] });
    const resolved = shared.resolveModel('shared', project, 'cli');
    assert.equal(resolved.command, command('one'));
    assert.equal(resolved.cwd, undefined);
    assert.equal(resolved.baseUrl, undefined);

    const chat = chats.createChat(project, { title: 'CLI HTTP', modelId: 'shared', providerId: 'cli' });
    response = await request('POST', '/api/chats/' + chat.id + '/messages/stream', {
      projectDir: project, chatId: chat.id, modelId: 'shared', providerId: 'cli', content: 'hello', tools: []
    });
    assert.equal(response.status, 200, response.text.slice(0, 500));
    assert.match(response.text, /answer:shared:one/);
    assert.doesNotMatch(response.text, /attacker/);
    const rows = fs.readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].argv[0], 'one');
    assert.equal(rows[0].cwd, fs.realpathSync(project));
    assert.equal(rows[0].req.cwd, fs.realpathSync(project));
    assert.equal(rows[0].req.model, 'shared');

    // Dictation and borrowed execution are explicitly unsupported. The
    // project-model fallback must not offer the CLI row either.
    response = await request('GET', '/api/ai/transcribe/models?projectDir=' + encodeURIComponent(project));
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.models.some((m) => m.provider === 'cli'), false);
    response = await request('POST', '/api/ai/transcribe', {
      projectDir: project, providerId: 'cli', modelId: 'shared', audioBase64: Buffer.from('audio').toString('base64')
    });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /chat only/);
    await assert.rejects(() => borrowFetch({ model: { id: 'shared', provider: 'cli', borrowed: {} }, messages: [] }), { code: 'ECLILOCAL' });
    assert.throws(() => cliBuildBorrowed(), { code: 'ECLILOCAL' });

    // Editing a catalog invalidates its own cache entry, not its sibling's.
    response = await request('POST', '/api/settings/app/providers', {
      id: 'cli', models: [{ id: 'new-model' }]
    });
    assert.equal(response.status, 200, response.text);
    response = await request('GET', '/api/ai/models/live?provider=cli');
    assert.deepEqual(response.body.models.map((m) => m.id), ['new-model']);
    response = await request('GET', '/api/ai/models/live?provider=cli-2');
    assert.deepEqual(response.body.models.map((m) => m.id), ['second', 'shared']);

    console.log('PASS cli provider HTTP: redaction, UI-only command, isolation, chat, unsupported paths');
  } finally {
    await new Promise((resolve) => {
      if (app.closeAllConnections) app.closeAllConnections();
      app.close(resolve);
    });
  }
}

function cliBuildBorrowed() {
  return require('../src/ai-cli.js').buildRequest({ id: 'shared', provider: 'cli', command: command('x'), borrowed: {} }, [], true, []);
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
