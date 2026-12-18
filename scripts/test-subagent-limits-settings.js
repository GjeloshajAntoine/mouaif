'use strict';
// subagentLimits as a stored setting, and model choice below the root:
//   - an invalid stored limit never fails a turn: that field runs on its
//     default and one warning is logged
//   - the subagent tool description states the turn's depth budget, and with
//     maxDepth 1 does not say that subagents can delegate
//   - a nested launch that names no agent runs on its parent's model, with the
//     default subagent's instructions; a nested launch of a named agent whose
//     model differs is still refused
// Upstream is a stubbed fetch; all configuration is temporary.
//
// Run: node scripts/test-subagent-limits-settings.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-subagent-limits-'));
process.env.MOUAIF_HOME = path.join(tmp, 'home');
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
const projectDir = path.join(tmp, 'project');
fs.mkdirSync(projectDir);
const settings = require('../src/settings.js');
const { streamChat } = require('../src/ai-stream.js');
const { resolveLimits, DEFAULT_LIMITS } = require('../src/tools/subagent-limits.js');
const subagentTool = require('../src/tools/subagent.js');

const model = { id: 'parent', provider: 'openai-compatible', baseUrl: 'http://fixture/v1' };
const realFetch = global.fetch;
const realWarn = console.warn;
const requests = [];
const warnings = [];
// script(request) -> delta for the next upstream reply.
let script = () => ({ content: 'Done' });
global.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const users = body.messages.filter((m) => m.role === 'user');
  const lastUser = users.length ? users.at(-1).content : '';
  const request = {
    url, body, task: typeof lastUser === 'string' ? lastUser : '',
    system: (body.messages.find((m) => m.role === 'system') || {}).content,
    toolResults: body.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
  };
  requests.push(request);
  const delta = script(request);
  return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })
    + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
};
const launch = (id, args) => ({ tool_calls: [{ index: 0, id, function: { name: 'subagent', arguments: JSON.stringify(args) } }] });
const describedTool = (request) => (request.body.tools || []).find((t) => t.function.name === 'subagent');
const turn = () => streamChat({ projectDir, chatId: 'limits', model, messages: [{ role: 'user', content: 'root task' }], enabledTools: ['subagent'], onEvent() {} });
const writeProject = (doc) => fs.writeFileSync(path.join(projectDir, '.mouaif.json'), JSON.stringify(doc));

async function main() {
  // ---- resolveLimits: the read boundary --------------------------------
  assert.deepEqual(resolveLimits(undefined), { limits: { ...DEFAULT_LIMITS }, invalid: [] });
  assert.deepEqual(resolveLimits({ maxDepth: 20, maxRuns: 5000 }).limits, { ...DEFAULT_LIMITS, maxDepth: 20 }, 'a stored maxRuns is ignored');
  for (const bad of ['3', 0, 2.5, -1, Infinity, NaN, true, [], {}]) {
    const r = resolveLimits({ maxDepth: bad, maxRuns: 7 });
    assert.deepEqual(r.limits, { ...DEFAULT_LIMITS }, 'maxDepth ' + String(bad));
    assert.equal(r.invalid.length, 1);
    assert.equal(r.invalid[0].name, 'maxDepth');
    assert.equal(r.invalid[0].fallback, DEFAULT_LIMITS.maxDepth);
  }
  // Every other budget behaves the same at the read boundary: an invalid value
  // falls back to its default and is reported, a valid one is taken.
  for (const [name, def] of Object.entries(DEFAULT_LIMITS)) {
    if (name === 'maxDepth') continue;
    const r = resolveLimits({ [name]: 'x' });
    assert.deepEqual(r.limits, { ...DEFAULT_LIMITS }, name + ' falls back');
    assert.deepEqual(r.invalid.map((i) => i.name), [name], name + ' reported');
    assert.equal(r.invalid[0].fallback, def);
  }
  assert.deepEqual(resolveLimits({ maxGroups: 2, maxObservations: 9 }).limits, { ...DEFAULT_LIMITS, maxGroups: 2, maxObservations: 9 }, 'valid non-depth budgets are taken');
  assert.deepEqual(resolveLimits({ maxDepth: 0, maxRuns: 0 }).invalid.map((i) => i.name), ['maxDepth']);
  for (const whole of ['3', 3, []]) {
    const r = resolveLimits(whole);
    assert.deepEqual(r.limits, { ...DEFAULT_LIMITS });
    assert.deepEqual(r.invalid.map((i) => i.name), ['subagentLimits']);
  }

  // ---- The description states the depth budget --------------------------
  assert.match(subagentTool.describe(3), /Subagents may delegate further, up to 3 levels deep in total/);
  assert.match(subagentTool.describe(8), /up to 8 levels deep in total/);
  assert.doesNotMatch(subagentTool.describe(1), /may delegate further|levels deep/);
  assert.match(subagentTool.describe(1), /Subagents cannot delegate further/);
  assert.equal(subagentTool.describe('x'), subagentTool.describe(3), 'an unusable depth reads as the default');
  assert.equal(subagentTool.buildSpec([]), subagentTool.SPEC, 'default depth, no agents: the shared spec');
  const shallow = subagentTool.buildSpec(['Reviewer'], { maxDepth: 1 });
  assert.equal(shallow.function.description, subagentTool.describe(1));
  assert.match(shallow.function.parameters.properties.agent.description, /Available saved agents: Reviewer\./);
  assert.match(subagentTool.SPEC.function.description, /up to 3 levels deep in total/, 'SPEC is never mutated');

  settings.setApp({ providers: [
    { id: 'openai-compatible', baseUrl: 'http://fixture/v1', apiKey: 'fixture-secret' },
    { id: 'second', type: 'openai-compatible', baseUrl: 'http://second/v1', apiKey: 'second-secret' }
  ] });

  // ---- Invalid stored limits: the turn runs, one warning ----------------
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  writeProject({ subagentLimits: { maxDepth: '3', maxRuns: 2.5 }, tools: { subagent: { mode: 'allow' } } });
  for (let i = 0; i < 2; i++) {
    const out = await turn();
    assert.equal(out.ok, true, JSON.stringify(out));
  }
  // A caller that never delegates (the shell reviewer, title generation).
  const plain = await streamChat({ projectDir, chatId: 'limits', model, messages: [{ role: 'user', content: 'title' }], noTools: true, onEvent() {} });
  assert.equal(plain.ok, true);
  const limitWarnings = warnings.filter((w) => w.includes('subagentLimits'));
  assert.equal(limitWarnings.length, 1, 'one warning for the same bad value, not one per turn: ' + JSON.stringify(warnings));
  assert.match(limitWarnings[0], /maxDepth = "3" \(using 3\)/);
  assert.ok(limitWarnings[0].includes(projectDir), 'the warning names the project');
  assert.match(describedTool(requests[0]).function.description, /up to 3 levels deep in total/, 'the invalid depth fell back to 3');
  writeProject({ subagentLimits: 'lots', tools: { subagent: { mode: 'allow' } } });
  assert.equal((await turn()).ok, true, 'a non-object value is ignored too');
  assert.equal(warnings.filter((w) => w.includes('subagentLimits')).length, 2);

  // ---- Configured depth reaches the description -------------------------
  requests.length = 0;
  writeProject({ subagentLimits: { maxDepth: 5 }, tools: { subagent: { mode: 'allow' } } });
  await turn();
  assert.match(describedTool(requests[0]).function.description, /up to 5 levels deep in total/);
  requests.length = 0;
  writeProject({ subagentLimits: { maxDepth: 1 }, tools: { subagent: { mode: 'allow' } } });
  script = (r) => (r.task === 'root task' && !r.toolResults.length ? launch('child', { task: 'child task' }) : { content: 'Done' });
  assert.equal((await turn()).ok, true);
  const rootDescription = describedTool(requests[0]).function.description;
  assert.doesNotMatch(rootDescription, /may delegate further|levels deep/);
  assert.match(rootDescription, /Subagents cannot delegate further/);
  const childRequest = requests.find((r) => r.task === 'child task');
  assert.ok(childRequest, 'the child ran');
  assert.equal(describedTool(childRequest), undefined, 'at depth 1 of 1 the child is not offered the subagent tool');
  assert.equal(warnings.filter((w) => w.includes('subagentLimits')).length, 2, 'valid limits do not warn');

  // ---- Every cap is a setting: enforcement and the advertised schema follow it ----
  writeProject({ subagentLimits: { maxObservations: 7, maxTextChars: 128, maxGroupMembers: 3, maxSummaryChars: 200, maxLines: 11, maxLineChars: 80, maxSettledRows: 0 }, tools: { subagent: { mode: 'allow' } } });
  requests.length = 0;
  script = (r) => (r.task === 'root task' && !r.toolResults.length ? launch('child', { task: 'child task' }) : { content: 'Done' });
  await turn();
  const { collectToolSpecs } = require('../src/ai-stream.js');
  const configured = collectToolSpecs({ projectDir, enabledTools: null }).visibleToolSpecs.map((s) => s.function);
  const byName = (name) => configured.find((f) => f.name === name);
  assert.match(byName('subagent_status').description, /share 7 calls per turn/, 'observation budget is advertised from the setting');
  assert.equal(byName('subagent_send').parameters.properties.message.maxLength, 128);
  assert.equal(byName('subagent_group_create').parameters.properties.members.maxItems, 3);
  assert.equal(byName('subagent_publish').parameters.properties.summary.maxLength, 200);
  assert.equal(byName('subagent_conflict').parameters.properties.members.maxItems, 3);
  // And the runtime enforces the same numbers.
  const { Scope, persistentScope, dropPersistentScope } = require('../src/tools/subagent-orchestration.js');
  const scoped = new Scope('/p', 'configured', null, { maxObservations: 2, maxTextChars: 10, maxGroupMembers: 1, maxSummaryChars: 20, maxLines: 1, maxLineChars: 4, maxSettledRows: 0 });
  assert.throws(() => scoped.dispatch('subagent_group_create', { name: 'g', objective: 'o', members: [{ memberId: 'a', role: 'r', workspace: 'w' }, { memberId: 'b', role: 'r', workspace: 'w' }] }), { code: 'EBADINPUT' });
  scoped.dispatch('subagent_group_create', { name: 'one', objective: 'o', members: [{ memberId: 'a', role: 'r', workspace: 'w' }] });
  let releaseLive;
  const live = scoped.start('live', '', () => new Promise((resolve) => { releaseLive = resolve; }), () => {});
  await new Promise((r) => setImmediate(r));
  assert.throws(() => scoped.dispatch('subagent_send', { callId: 'live', message: 'x'.repeat(11) }), { code: 'EBADINPUT' });
  assert.equal(scoped.dispatch('subagent_send', { callId: 'live', message: 'x'.repeat(10) }).state, 'queued');
  scoped.event(live, 'message', { delta: 'longer-than-four' });
  assert.equal(live.lines.at(-1).text, 'long', 'a line is cut at maxLineChars');
  scoped.event(live, 'message', { delta: '\nsecond' });
  assert.equal(live.lines.length, 1, 'the window is maxLines');
  releaseLive({ ok: true, result: { text: 'done', chat: [{ role: 'user', content: 'transcript' }] } });
  await live.promise;
  assert.equal(live.trimmed, true, 'maxSettledRows 0 trims right after settlement');
  assert.equal(live.exec.result.chat, undefined, 'and drops the nested transcript');
  scoped.dispatch('subagent_status', {});
  scoped.dispatch('subagent_status', {});
  assert.throws(() => scoped.dispatch('subagent_status', {}), { code: 'EPOLL_LIMIT' }, 'the observation budget is the setting');
  await scoped.finish();
  console.warn = realWarn;

  // ---- Nested model choice ---------------------------------------------
  // The default subagent is pinned to another model, and the project has a
  // subagent default too. The root's unnamed launch uses the pin (unchanged);
  // below the root an unnamed launch stays on its parent's model.
  writeProject({
    tools: { subagent: { mode: 'allow' } },
    subagentModelId: 'project-default', subagentProviderId: 'second',
    defaultAgent: { content: 'DEFAULT PERSONA', modelId: 'default-pin', providerId: 'second' },
    agents: [
      { name: 'Pinned', content: 'PINNED PERSONA', modelId: 'named-pin', providerId: 'second' },
      { name: 'Same', content: 'SAME PERSONA', modelId: 'default-pin', providerId: 'second' }
    ]
  });
  requests.length = 0;
  const childSteps = [
    launch('leaf-unnamed', { task: 'leaf unnamed' }),
    launch('leaf-pinned', { task: 'leaf pinned', agent: 'Pinned' }),
    launch('leaf-same', { task: 'leaf same', agent: 'Same' }),
    { content: 'child final' }
  ];
  const childResults = [];
  script = (r) => {
    if (r.task === 'root task') return r.toolResults.length ? { content: 'root final' } : launch('child', { task: 'child task' });
    if (r.task === 'child task') {
      if (r.toolResults.length) childResults[r.toolResults.length - 1] = r.toolResults.at(-1);
      return childSteps[r.toolResults.length];
    }
    return { content: r.task + ' final' };
  };
  const out = await turn();
  assert.equal(out.ok, true, JSON.stringify(out));
  const child = requests.find((r) => r.task === 'child task');
  assert.equal(child.body.model, 'default-pin', 'root launch: the default subagent pin still applies');
  assert.ok(child.url.startsWith('http://second/'));
  assert.equal(child.system, 'DEFAULT PERSONA');

  const unnamed = requests.find((r) => r.task === 'leaf unnamed');
  assert.ok(unnamed, 'the nested unnamed launch ran: ' + JSON.stringify(childResults[0]));
  assert.equal(unnamed.body.model, 'default-pin', 'nested unnamed launch runs on the executing parent model');
  assert.ok(unnamed.url.startsWith('http://second/'), 'on the parent connection');
  assert.equal(unnamed.system, 'DEFAULT PERSONA', 'and keeps the default subagent instructions');
  assert.equal(childResults[0].error, undefined, JSON.stringify(childResults[0]));

  assert.equal(requests.some((r) => r.task === 'leaf pinned'), false, 'a nested named agent on another model never starts');
  assert.equal(childResults[1].error.code, 'EDENIED');
  assert.match(childResults[1].error.message, /explicit user override on the approval card required/);

  const same = requests.find((r) => r.task === 'leaf same');
  assert.ok(same, 'a nested named agent pinned to the parent model runs: ' + JSON.stringify(childResults[2]));
  assert.equal(same.body.model, 'default-pin');
  assert.equal(same.system, 'SAME PERSONA');

  // With the parent on the chat model, the unnamed nested launch must not
  // pick up the default pin or the project default either.
  writeProject({
    tools: { subagent: { mode: 'allow' } },
    subagentModelId: 'project-default', subagentProviderId: 'second',
    agents: [{ name: 'Root', content: 'ROOT PERSONA', modelId: 'parent', providerId: 'openai-compatible' }]
  });
  requests.length = 0;
  script = (r) => {
    if (r.task === 'root task') return r.toolResults.length ? { content: 'root final' } : launch('child', { task: 'child task', agent: 'Root' });
    if (r.task === 'child task') return r.toolResults.length ? { content: 'child final' } : launch('leaf', { task: 'leaf task' });
    return { content: 'leaf final' };
  };
  assert.equal((await turn()).ok, true);
  assert.equal(requests.find((r) => r.task === 'child task').body.model, 'parent');
  const leaf = requests.find((r) => r.task === 'leaf task');
  assert.ok(leaf, 'the leaf ran');
  assert.equal(leaf.body.model, 'parent', 'the project subagent default does not switch a nested unnamed launch');
  assert.ok(leaf.url.startsWith('http://fixture/'));
  assert.equal(leaf.body.messages.filter((m) => m.role === 'user').at(-1).content, 'leaf task');

  // ---- Writes: the settings routes and update_settings validate ---------
  // Real handlers in-process; no server is started.
  writeProject({ tools: { subagent: { mode: 'allow' } } });
  const { Readable } = require('node:stream');
  const { handleSettings } = require('../src/server-handlers-settings.js');
  async function put(pathname, body) {
    const req = Readable.from([JSON.stringify(body)]);
    req.method = 'PUT';
    req.headers = {};
    const res = { statusCode: 0, body: '', setHeader() {}, writeHead(code) { this.statusCode = code; }, end(value) { this.body += value || ''; } };
    await handleSettings(req, res, { pathname, query: {} });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }
  const appWrite = await put('/api/settings/app', { subagentLimits: { maxDepth: 2 } });
  assert.equal(appWrite.status, 200, JSON.stringify(appWrite.body));
  assert.deepEqual(appWrite.body.app.subagentLimits, { maxDepth: 2 }, 'an app-scope write is accepted and returned to the client');
  assert.deepEqual(settings.getResolved(projectDir).subagentLimits, { ...DEFAULT_LIMITS, maxDepth: 2 });
  for (const [pathname, extra] of [['/api/settings/app', {}], ['/api/settings/project', { projectDir }]]) {
    for (const value of [{ maxDepth: '3' }, { maxDepth: 0 }, { maxDepth: 2.5 }, { maxDepth: -1 }]) {
      const refused = await put(pathname, { ...extra, subagentLimits: value });
      assert.equal(refused.status, 400, pathname + ' ' + JSON.stringify(value));
      assert.match(refused.body.error, /^subagentLimits\.max(Depth|Concurrent|Runs) must be a whole number of at least 1$/);
    }
  }
  const projectWrite = await put('/api/settings/project', { projectDir, subagentLimits: { maxDepth: 1 } });
  assert.equal(projectWrite.status, 200, JSON.stringify(projectWrite.body));
  assert.deepEqual(settings.getResolved(projectDir).subagentLimits, { ...DEFAULT_LIMITS, maxDepth: 1 }, 'project overrides app');
  const tools = require('../src/tools/mouaif.js');
  const toolBad = await tools.runAppTool('update_settings', { scope: 'project', patch: { subagentLimits: { maxDepth: 0 } } }, { projectDir });
  assert.equal(toolBad.ok, false, JSON.stringify(toolBad));
  assert.match(JSON.stringify(toolBad), /subagentLimits\.maxDepth must be a whole number of at least 1/);
  const toolGood = await tools.runAppTool('update_settings', { scope: 'app', patch: { subagentLimits: { maxDepth: 4 } } }, { projectDir });
  assert.equal(toolGood.ok, true, JSON.stringify(toolGood));
  assert.deepEqual(settings.getApp().subagentLimits, { maxDepth: 4 });
  assert.equal(settings.getProject(projectDir).subagentLimits.maxDepth, 1, 'refused writes left the project value alone');

  console.log('subagent limits settings: validated writes at both scopes, tolerant read with one warning, depth-aware description, nested unnamed model inheritance and named-pin rejection passed');
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
  console.warn = realWarn;
  global.fetch = realFetch;
  try { settings.close(); } catch { /* already closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});
