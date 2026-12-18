'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.MOUAIF_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-recursion-home-'));
const { Scope } = require('../src/tools/subagent-orchestration.js');
const { DEFAULT_LIMITS } = require('../src/tools/subagent-limits.js');
const tick = () => new Promise((r) => setImmediate(r));
const result = () => ({ ok: true, result: { text: 'done' } });
(async () => {
  for (const limits of [{ maxDepth: Infinity }, { maxDepth: 0 }]) assert.throws(() => new Scope('/p', 'c', null, limits), { code: 'EBADINPUT' });
  const root = new Scope('/p', 'c', null, { maxDepth: 3 });
  let resolveA, resolveB;
  const a = root.start('a', '', () => new Promise((r) => { resolveA = r; }), () => {});
  const sibling = root.start('sibling', '', async () => result(), () => {});
  await tick(); await sibling.promise;
  const local = root.child(a);
  const b = local.start('b', '', () => new Promise((r) => { resolveB = r; }), () => {});
  await tick(); const deep = local.child(b);
  assert.equal(b.parentCallId, 'a'); assert.equal(b.depth, 2); assert.equal(a.rootId, b.rootId);
  assert.throws(() => local.dispatch('subagent_status', { callId: 'a' }, a.author), { code: 'EDEADLOCK' });
  assert.throws(() => local.dispatch('subagent_stop', { callId: 'sibling' }, a.author), { code: 'EUNKNOWN_CALL' });
  assert.throws(() => root.dispatch('subagent_stop', { callId: 'b' }), { code: 'EUNKNOWN_CALL' });
  assert.equal(local.dispatch('subagent_send', { callId: 'b', message: 'local guidance' }, a.author).state, 'queued');
  // A local parent is not a teammate: no teammate prefix on its guidance.
  assert.deepEqual(local.drain(b.author), ['local guidance']);
  const group = local.dispatch('subagent_group_create', { name: 'local', objective: 'test', members: [{ memberId: 'm', role: 'test', workspace: '/p' }] }, a.author);
  local.dispatch('subagent_conflict', { groupId: group.groupId, name: 'ownership', summary: 'escalate', members: ['m'] }, a.author);
  assert.equal(root.dispatch('subagent_status', {}).escalations[0].sourceCallId, 'a');
  root.dispatch('subagent_group_update', { groupId: group.groupId, action: 'arbitrate', name: 'ownership', contract: 'root resolution' });
  assert.equal(local.groups.get(group.groupId).conflicts.get('ownership').state, 'resolved');
  assert.throws(() => root.dispatch('subagent_group_update', { groupId: group.groupId, action: 'approve', name: 'x', contract: 'x' }), { code: 'EPARENT_ONLY' });
  local.dispatch('subagent_publish', { name: 'to-parent', summary: 'local publication' }, a.author);
  assert.equal(root.dispatch('subagent_read', { name: 'to-parent' }).author, 'a');
  assert.throws(() => deep.dispatch('subagent_read', { name: 'to-parent' }, b.author), { code: 'EUNKNOWN_PUBLICATION' });
  const release = await local.acquire(a.controller.signal);
  (await deep.acquire(b.controller.signal))(); release(); // no slot to wait for
  deep.dispatch('subagent_publish', { name: 'to-local', summary: 'child artifact' }, b.author);
  assert.equal(local.dispatch('subagent_read', { name: 'to-local' }, a.author).author, 'b');
  const c = deep.start('c', '', async () => result(), () => {}); await c.promise;
  assert.throws(() => deep.child(c), { code: 'EABORTED' });
  // No total-run budget: a fifth run starts like the others.
  const extra = local.start('extra', '', async () => result(), () => {}); await extra.promise;
  root.stop(a); assert.ok(b.controller.signal.aborted);
  resolveB(result()); resolveA(result()); await a.promise; await root.finish();
  assert.equal(root.allRuns.size, 0);
  // Default budget lets nested subagents delegate (root -> child -> grandchild -> leaf).
  // Default budget lets nested subagents delegate (root -> child -> grandchild -> leaf).
  const defaults = new Scope('/p', 'c');
  assert.deepEqual(defaults.limits, { ...DEFAULT_LIMITS });
  assert.equal(defaults.limits.maxDepth, 3);
  // A chat's persistent scope takes each turn's limits and never runs out of runs.
  const orch = require('../src/tools/subagent-orchestration.js');
  const ps = orch.persistentScope('/p', 'persist', { maxDepth: 2 });
  for (let i = 0; i < 40; i++) await ps.start('p' + i, '', async () => result(), () => {}).promise;
  assert.equal(orch.persistentScope('/p', 'persist', { maxDepth: 5 }), ps);
  assert.equal(ps.limits.maxDepth, 5, 'a reused scope takes the new limits');
  await orch.dropPersistentScope('/p', 'persist');
  const d1 = defaults.start('d1', '', () => new Promise(() => {}), () => {}); await tick();
  const d2 = defaults.child(d1).start('d2', '', () => new Promise(() => {}), () => {}); await tick();
  const d3 = defaults.child(d1).child(d2).start('d3', '', () => new Promise(() => {}), () => {}); await tick();
  assert.equal(d3.depth, 3);
  assert.throws(() => defaults.child(d1).child(d2).child(d3).start('d4', '', async () => result(), () => {}), { code: 'EDEPTH' });
  await defaults.finish();
  // maxDepth 1 still opts out of recursion.
  const depth = new Scope('/p', 'c', null, { maxDepth: 1 });
  const parent = depth.start('p', '', () => new Promise(() => {}), () => {}); await tick();
  assert.throws(() => depth.child(parent).start('too-deep', '', async () => result(), () => {}), { code: 'EDEPTH' });
  await depth.finish();
  const shutdown = new Scope('/p', 'c', null, { maxDepth: 3 });
  let lateParent, lateChild, callbacks = 0;
  const p = shutdown.start('p', '', () => new Promise((r) => { lateParent = r; }), () => { callbacks++; }); await tick();
  const subtree = shutdown.child(p);
  const kid = subtree.start('kid', '', () => new Promise((r) => { lateChild = r; }), () => { callbacks++; }); await tick();
  const now = Date.now(); await shutdown.finish();
  assert.ok(Date.now() - now < 1500); assert.equal(callbacks, 2);
  lateParent(result()); lateChild(result()); await Promise.all([p.promise, kid.promise]); assert.equal(callbacks, 2);
  // Model requests are not limited in number; an ended scope refuses them.
  const unlimited = new Scope('/p', 'c', null, {});
  const holds = await Promise.all(Array.from({ length: 40 }, () => unlimited.acquire()));
  holds.forEach((r) => r());
  await unlimited.finish();
  await assert.rejects(unlimited.acquire(), { code: 'EABORTED' });
  // A tool turned off after the subagent started (still on its advertised
  // list) rejects before dispatch/approval: the ceiling is read live.
  let effects = 0;
  const { runSingleToolCall } = require('../src/ai-stream.js');
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-recursion-project-'));
  require('../src/settings.js').setProject(projectDir, { tools: { shell: { mode: 'off' } } });
  const denied = await runSingleToolCall({ name: 'shell', id: 'forged', arguments: '{}' }, { opts: { nestedSubagent: true, projectDir, chatId: 'c', enabledTools: ['shell'] }, onEvent() {}, dispatchTool: () => { effects++; } });
  assert.equal(denied.exec.result.error.code, 'ETOOL_DISABLED'); assert.equal(effects, 0);
  console.log('recursive scope: rooted identities, local controls, visibility, upward arbitration, depth/total budgets, unlimited concurrency, subtree cancellation and ancestor deadlock rejection passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
