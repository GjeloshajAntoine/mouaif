'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-preferences-'));
process.env.MOUAIF_HOME = home;
try {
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
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
