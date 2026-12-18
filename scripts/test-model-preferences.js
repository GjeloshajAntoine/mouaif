'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-preferences-'));
process.env.MOUAIF_HOME = home;
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
async function test() {
  const { read, replace } = require('../src/model-preferences');
  const ids = ['/one', 'abcdef01', 'provider', 'org/model'];
  const fields = [{ key: 'level', values: ['high', 'low'] }, { key: 'mode', values: ['on'] }];
  const save = (scope, values) => replace(...ids, scope, values, fields);
  const empty = { app: {}, project: {}, chat: {} };
  assert.deepEqual(read(...ids), empty);
  const app = { level: 'low' }, project = { mode: 'on' }, chat = { level: 'high' };
  save('app', app);
  save('project', project);
  save('chat', { ...chat, ...project });
  save('chat', chat);
  for (const invalid of [null, [], { bogus: 'on' }, { level: 'on' }, { mode: true }]) {
    assert.throws(() => save('chat', invalid), TypeError);
  }
  assert.throws(() => save('other', {}), TypeError);
  assert.throws(() => replace(...ids.with(1, ''), 'chat', {}, fields), TypeError);
  const persisted = execFileSync(process.execPath, ['-e', `console.log(JSON.stringify(
    require('./src/model-preferences').read(...${JSON.stringify(ids)})))`], { cwd: path.join(__dirname, '..') });
  assert.deepEqual(JSON.parse(persisted), { app, project, chat });
  assert.deepEqual(read(...ids.with(0, '/two')), { ...empty, app });
  assert.deepEqual(read(...ids.with(1, 'abcdef02')), { ...empty, app, project });
  assert.deepEqual(read(...ids.with(2, 'other')), empty);
  assert.deepEqual(read(...ids.with(3, 'other')), empty);
  save('project', {});
  assert.deepEqual(read(...ids), { app, project: {}, chat });

  const { describe, select } = require('../src/model-fields');
  const { configured, resolve } = require('../src/model-preferences');
  const catalog = { id: 'anthropic/claude', thinking: { kind: 'budget' },
    supportedParameters: { temperature: {}, reasoning: {}, max_tokens: {}, parallel_tool_calls: {}, stop: {}, seed: {}, arbitrary: {} } };
  const options = describe('openrouter', catalog);
  assert.deepEqual(describe('openrouter'), []);
  assert.deepEqual(describe('codex', { supportsSummary: true }).map(f => f.key), ['summary', 'parallelToolCalls']);
  assert.deepEqual(describe('openrouter', { supportedParameters: ['temperature'] }).map(f => f.key), ['temperature']);
  assert.ok(!options.some(f => f.key === 'arbitrary'));
  assert.ok(options.find(f => f.key === 'thinkingLevel').values.includes('32768'));
  const typed = { temperature: 0, thinkingLevel: '12001', parallelToolCalls: false, stop: ['\n', 'end'], maxOutputTokens: 321, seed: 0 };
  replace(...ids, 'chat', typed, options);
  assert.deepEqual(read(...ids).chat, { ...chat, ...typed }, 'an unavailable key survives a normal save');
  replace(...ids, 'chat', typed, options, { reset: true });
  assert.deepEqual(read(...ids).chat, typed);
  for (const invalid of [{ temperature: -1 }, { temperature: 2.01 }, { temperature: '0' }, { temperature: 0.001 },
    { seed: Infinity }, { seed: 1.5 }, { stop: [] }, { stop: ['x'.repeat(129)] }, { stop: [1] }, { stop: Array(5).fill('x') },
    { maxOutputTokens: 0 }, { maxOutputTokens: '32' }, { parallelToolCalls: 'false' }, { thinkingLevel: '123x' },
    { thinkingLevel: '1023' }, { thinkingLevel: '1e4' }, { arbitrary: 'oops' }]) {
    assert.throws(() => replace(...ids, 'chat', invalid, options), TypeError);
  }
  assert.deepEqual(select(options, { temperature: '0', unknown: 42 }), { temperature: 0 });
  assert.equal(resolve(options, read(...ids)).sources.temperature, 'chat');
  save('app', {});
  assert.equal(configured('/one', 'abcdef01').length, 1);
  assert.equal(configured('/two', 'abcdef01').length, 0);
  assert.equal(configured('/one', 'other').length, 0);
  const dir = path.join(home, 'project');
  fs.mkdirSync(dir);
  const shared = require('../src/server-shared');
  shared.settings.setApp({ providers: [{ id: 'router-two', type: 'openrouter', apiKey: 'fixture' }] });
  shared.seedModelListCache('router-two', [catalog]);
  const { handleSettings } = require('../src/server-handlers-settings');
  const { Readable } = require('node:stream');
  const query = { providerId: 'router-two', modelId: catalog.id };
  async function request(q, body, expected = 200) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = body ? 'PUT' : 'GET';
    let status, response;
    await handleSettings(req, { writeHead(code) { status = code; }, end(text) { response = JSON.parse(text); } },
      { pathname: '/api/model-preferences', query: q });
    assert.equal(status, expected, JSON.stringify(response));
    return response;
  }
  const model = { provider: 'openrouter', providerId: 'router-two', id: catalog.id };
  const { requestPreferences, applyPreferences } = require('../src/ai-stream');
  const original = global.fetch;
  global.fetch = () => { throw new Error('Unexpected upstream request'); };
  try {
    await request(query, { scope: 'app', values: typed });
    const result = await request(query);
    assert.deepEqual(result.scopes, ['app']);
    assert.equal(result.meta.catalogLoaded, true);
    assert.deepEqual(result.effective, typed);
    assert.equal(result.sources.temperature, 'app');
    assert.deepEqual((await request({ configured: '1' })).configured, [query]);
    await request(query, { scope: 'app', values: { temperature: '0' } }, 400);
    await request(query, { scope: 'chat', values: typed }, 400);
    // A reduced catalog must not turn a visible edit into a full replacement.
    shared.seedModelListCache('router-two', [{ id: catalog.id, supportedParameters: ['temperature'] }]);
    const reduced = await request(query, { scope: 'app', values: { temperature: 0.25 }, unset: [] });
    assert.deepEqual(reduced.hiddenScopes, ['app']);
    assert.deepEqual(reduced.app, { temperature: 0.25 });
    assert.deepEqual(reduced.effective, reduced.app);
    await request(query, { scope: 'app', values: {}, unset: ['seed'] }, 400);
    await request(query, { scope: 'app', values: { temperature: 1 }, unset: ['temperature'] }, 400);
    await request(query, { scope: 'app', values: {}, reset: 'yes' }, 400);
    // Catalog recovers after opening the sheet but before clearing its last visible value.
    shared.seedModelListCache('router-two', [catalog]);
    const recovered = await request(query, { scope: 'app', values: {}, unset: ['temperature'] });
    const remaining = { ...typed };
    delete remaining.temperature;
    assert.deepEqual(recovered.app, remaining);
    shared.seedModelListCache('router-two', []);
    assert.deepEqual((await request(query)).hiddenScopes, ['app']);
    await request(query, { scope: 'app', values: {}, reset: true });
    assert.deepEqual((await request({ configured: '1' })).configured, []);
    shared.seedModelListCache('router-two', [catalog]);
    await request(query, { scope: 'app', values: typed });
    const projectId = shared.projects.registerProject(dir).id;
    const chatId = shared.chats.createChat(dir, {}).id;
    const projectQuery = { ...query, projectId };
    await request(projectQuery, { scope: 'project', values: { thinkingLevel: '2048', temperature: 1 } });
    const preferences = (agent, thinkingLevel) => requestPreferences(dir, chatId, model, agent, { thinkingLevel, maxOutputTokens: '432' });
    assert.equal((await preferences(null, '')).thinkingLevel, '2048');
    assert.equal((await preferences(null, 'off')).thinkingLevel, 'off');
    const agents = require('../src/agents');
    agents.create(dir, { name: 'Test', thinkingLevel: '8192', temperature: 0, verbosity: 'low' });
    const agent = agents.get(dir, 'Test');
    assert.equal(agent.temperature, 0);
    const nested = await preferences(agent, 'off');
    assert.equal(nested.thinkingLevel, '8192');
    assert.equal(nested.temperature, 0);
    assert.equal(nested.maxOutputTokens, 432);
    assert.equal(nested.verbosity, undefined);
    await request({ ...projectQuery, chatId }, { scope: 'chat', values: { thinkingLevel: 'off', maxOutputTokens: 123 } });
    const resolved = await preferences(agent, '4096');
    assert.equal(resolved.thinkingLevel, 'off');
    assert.equal(resolved.maxOutputTokens, 123);
    for (const approved of [undefined, 'none', '', '2048']) {
      const target = {};
      applyPreferences(target, resolved, approved);
      assert.equal(target.thinkingLevel, approved === undefined ? 'off' : approved || undefined);
    }
    // Exercise the real stream loop with a stubbed SSE response, not just the resolver.
    let sent;
    global.fetch = async (_, init) => {
      sent = JSON.parse(init.body);
      return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    };
    const run = await require('../src/ai-stream').streamChat({ model: { ...model, apiKey: 'fixture' },
      projectDir: dir, chatId, thinkingLevel: '2048', maxOutputTokens: '456', enabledTools: ['list_features'],
      messages: [{ role: 'user', content: 'Test' }], onEvent() {} });
    assert.equal(run.ok, true, JSON.stringify(run.error));
    assert.deepEqual(sent.reasoning, { enabled: false });
    assert.equal(sent.max_completion_tokens, 123);
    assert.ok(sent.tools?.length);
    assert.equal(sent.parallel_tool_calls, false);
    assert.equal(sent.temperature, 1);

    const toolFree = await require('../src/ai-stream').streamChat({ model: { ...model, apiKey: 'fixture' },
    projectDir: dir, chatId, noTools: true, messages: [{ role: 'user', content: 'Test' }], onEvent() {} });
    assert.equal(toolFree.ok, true, JSON.stringify(toolFree.error));
    assert.equal(sent.tools, undefined);
    assert.equal(sent.parallel_tool_calls, undefined);

    const mandatory = { ...catalog, id: 'vendor/required', reasoningMandatory: true };
    shared.seedModelListCache('router-two', [catalog, mandatory]);
    const { hydrateModel } = require('../src/providerConnections');
    const hydrated = hydrateModel({ id: 'router-two', type: 'openrouter' }, { ...mandatory, provider: 'router-two' });
    assert.equal(hydrated.reasoningMandatory, true);
    const live = shared.resolveModel(mandatory.id, dir, 'router-two');
    for (const override of [{ thinkingLevel: 'off' }, { preferenceAgent: { thinkingLevel: 'none' } },
    { thinkingLevel: 'high', approvedThinking: 'off' }]) {
    const result = await require('../src/ai-stream').streamChat({ model: live, projectDir: dir, chatId,
      ...override, messages: [{ role: 'user', content: 'Test' }], onEvent() {} });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(sent.model, mandatory.id);
    assert.equal(sent.reasoning, undefined, 'cannot turn off mandatory reasoning');
    }
    await request(query, { scope: 'app', values: {} });
    assert.deepEqual((await request({ configured: '1' })).configured, []);
  } finally { global.fetch = original; }
  console.log('Model preferences: typed storage, scopes, routes, badges and dispatch passed');
}
test().finally(() => fs.rmSync(home, { recursive: true, force: true }));
