'use strict';

// Tests for src/registry/index.js and extension-contributed agents, skills, and prompts.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-reg-home-'));
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-reg-proj-'));
process.env.MOUAIF_HOME = tmpHome;

const registry = require('../src/registry/index.js');
const extensions = require('../src/extensions.js');
const agents = require('../src/agents.js');
const agentSkills = require('../src/agentSkills.js');
const prompts = require('../src/prompts.js');

function run() {
  // 1. Generic domain registry priority & unregister
  const custom = registry.createDomainRegistry({ name: 'test', keyOf: (x) => x.id });
  const offLow = custom.registerSource('low', 10, () => [{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
  custom.registerSource('high', 20, () => [{ id: 'a', v: 2 }]);
  assert.deepStrictEqual(custom.list(), [{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);
  assert.deepStrictEqual(custom.get('a'), { id: 'a', v: 2 });
  offLow();
  assert.deepStrictEqual(custom.list(), [{ id: 'a', v: 2 }]);

  // 2. Extension manifest validation & summary for agents, skills, prompts
  const manifest = {
    mouaifExtension: 1,
    id: 'bundle-ext',
    name: 'Bundle Extension',
    agents: [{ name: 'ext-reviewer', content: 'Review carefully.', tools: ['read_file'] }],
    skills: [{ name: 'ext-skill', description: 'Do extension skill', body: '# Ext skill\nFollow steps.' }],
    prompts: [{ id: 'review', title: 'Code Review', content: 'You are a reviewer.' }]
  };
  const imported = extensions.importApp(manifest);
  assert.strictEqual(imported.summary.agents.length, 1);
  assert.strictEqual(imported.summary.skills.length, 1);
  assert.strictEqual(imported.summary.prompts.length, 1);

  // Off by default: nothing contributes yet
  assert.strictEqual(agents.get(projectDir, 'ext-reviewer'), null);
  assert.strictEqual(agentSkills.discover(projectDir).find((s) => s.name === 'ext-skill'), undefined);
  assert.strictEqual(prompts.getPrompt(projectDir, 'bundle-ext/review'), null);

  // Turn on: all three appear through their normal APIs
  extensions.setAppEnabled('bundle-ext', true);
  const extAgent = agents.get(projectDir, 'ext-reviewer');
  assert.ok(extAgent, 'extension agent should resolve');
  assert.strictEqual(extAgent.extension, 'bundle-ext');
  assert.deepStrictEqual(extAgent.tools, ['read_file']);

  const extSkill = agentSkills.discover(projectDir).find((s) => s.name === 'ext-skill');
  assert.ok(extSkill, 'extension skill should resolve');
  assert.strictEqual(extSkill.extension, 'bundle-ext');

  const extPrompt = prompts.getPrompt(projectDir, 'bundle-ext/review');
  assert.ok(extPrompt, 'extension prompt should resolve');
  assert.strictEqual(extPrompt.extension, 'bundle-ext');
  assert.strictEqual(extPrompt.scope, 'extension');

  // Project agent with the same name overrides extension agent; remove restores it
  agents.create(projectDir, { name: 'ext-reviewer', content: 'Project override.' });
  assert.strictEqual(agents.get(projectDir, 'ext-reviewer').content, 'Project override.');
  agents.remove(projectDir, 'ext-reviewer');
  assert.strictEqual(agents.get(projectDir, 'ext-reviewer').content, 'Review carefully.');

  // Turn off: all three disappear
  extensions.setAppEnabled('bundle-ext', false);
  assert.strictEqual(agents.get(projectDir, 'ext-reviewer'), null);
  assert.strictEqual(agentSkills.discover(projectDir).find((s) => s.name === 'ext-skill'), undefined);
  assert.strictEqual(prompts.getPrompt(projectDir, 'bundle-ext/review'), null);

  extensions.removeApp('bundle-ext');

  // 3. Tools & commands registries
  require('../src/server-handlers-tools.js');
  const toolList = registry.tools.list({ projectDir });
  assert.ok(toolList.some((t) => t.name === 'shell' && t.kind === 'native'), 'native tools registered');
  assert.ok(toolList.some((t) => t.name === 'read_file' && t.kind === 'native'), 'file tools registered');

  const cmdManifest = {
    mouaifExtension: 1,
    id: 'cmd-ext',
    name: 'Command Extension',
    ui: [{ id: 'pick', slot: 'composer.action', title: 'Pick', command: 'ticket', html: '<!doctype html><p>ok</p>' }]
  };
  extensions.importApp(cmdManifest);
  assert.strictEqual(registry.commands.get('ticket', { projectDir }), null);
  extensions.setAppEnabled('cmd-ext', true);
  const cmd = registry.commands.get('ticket', { projectDir });
  assert.ok(cmd && cmd.extension === 'cmd-ext' && cmd.surfaceId === 'pick', 'extension command registered');
  assert.strictEqual(extensions.surfaces(projectDir, 'composer.action').find(s => s.extensionId === 'cmd-ext').command, 'ticket');
  assert.strictEqual(registry.commands.get('shell', { projectDir }).kind, 'builtin');
  extensions.setProjectOff(projectDir, 'cmd-ext', true);
  assert.ok(!extensions.surfaces(projectDir, 'composer.action').some(s => s.command === 'ticket'));
  extensions.setProjectOff(projectDir, 'cmd-ext', false);
  extensions.setAppEnabled('cmd-ext', false);
  assert.strictEqual(registry.commands.get('ticket', { projectDir }), null);
  assert.ok(!extensions.surfaces(projectDir, 'composer.action').some(s => s.command === 'ticket'));
  extensions.removeApp('cmd-ext');

  // 4. Pipeline hooks: context.build and turn.retry
  const hooks = require('../src/hooks.js');
  assert.ok(hooks.EVENTS.includes('context.build'), 'context.build is a valid hook event');
  assert.ok(hooks.EVENTS.includes('turn.retry'), 'turn.retry is a valid hook event');

  const pipeManifest = {
    mouaifExtension: 1,
    id: 'pipe-ext',
    name: 'Pipeline Extension',
    hooks: [
      { id: 'ctx', event: 'context.build', handler: { kind: 'command', shell: 'bash', script: 'echo "extra-turn-context"' } },
      { id: 'stop-retry', event: 'turn.retry', handler: { kind: 'command', shell: 'bash', script: 'echo "no more retries" >&2; exit 2' } }
    ]
  };
  extensions.importApp(pipeManifest);
  extensions.setAppEnabled('pipe-ext', true);
  return (async () => {
    const ctxOut = await hooks.runHooks('context.build', { model: 'm', provider: 'p', messageCount: 2, toolNames: ['shell'] }, { projectDir, chatId: 'c1' });
    assert.ok(ctxOut.context && ctxOut.context.includes('extra-turn-context'), 'context.build returns context');
    const retryOut = await hooks.runHooks('turn.retry', { model: 'm', provider: 'p', attempt: 2, code: 'EUPSTREAM', message: 'fail' }, { projectDir, chatId: 'c1' });
    assert.strictEqual(retryOut.decision, 'block', 'turn.retry blocks');
    assert.ok(retryOut.reason && retryOut.reason.includes('no more retries'));
    extensions.setAppEnabled('pipe-ext', false);
    extensions.removeApp('pipe-ext');
    console.log('test-registry: OK');
  })();
}

try {
  Promise.resolve(run()).finally(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
} catch (err) {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
  throw err;
}
