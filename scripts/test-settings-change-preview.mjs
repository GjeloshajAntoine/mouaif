// The expanded update_settings card shows the change list as settings rows
// (frontend/src/components/chat/settingsChanges.js).
import assert from 'node:assert/strict';
import { settingsChangeRows, pageHref, displayValue } from '../frontend/src/components/chat/settingsChanges.js';

// No change list (an error, an old transcript): the generic preview stays.
assert.equal(settingsChangeRows(null), null);
assert.equal(settingsChangeRows({ ok: false, error: 'nope' }), null);
assert.deepEqual(settingsChangeRows({ ok: true, changes: [] }), []);

// Values render the way the Settings page shows them.
assert.deepEqual(displayValue(true), { kind: 'bool', on: true, text: 'On' });
assert.deepEqual(displayValue(false), { kind: 'bool', on: false, text: 'Off' });
assert.equal(displayValue(undefined).text, 'default');
assert.equal(displayValue(null).kind, 'empty');
assert.equal(displayValue(['a', 'b']).text, 'a, b');
assert.equal(displayValue('x'.repeat(500)).text.length, 160);

// Links: app pages as is, project pages with their folder, nothing else.
assert.equal(pageHref('settings/defaults', 'app', ''), '#/settings/defaults');
assert.equal(pageHref('settings/project/output', 'project', '/w/a b'), '#/settings/project/output?projectDir=%2Fw%2Fa%20b');
assert.equal(pageHref('settings/project/output', 'project', ''), null);
assert.equal(pageHref('settings/projects', 'app', '/w'), '#/settings/projects');
assert.equal(pageHref(null, 'app', ''), null);
assert.equal(pageHref('javascript:alert(1)', 'app', ''), null);

const rows = settingsChangeRows({
  ok: true,
  scope: 'project',
  projectDir: '/w/p',
  changes: [
    { type: 'toolOutput.size', scope: 'project', op: 'set', key: 'toolOutput.size', label: 'Tool output size', page: 'settings/project/output', before: 'average', after: 'full' },
    { type: 'notifications.login', scope: 'app', op: 'set', key: 'notifications.login', label: 'Sign-in alerts', page: 'settings/notifications', before: false, after: true },
    { type: 'promptSize', scope: 'project', op: 'unset', key: 'promptSize', label: 'Prompt style', page: 'settings/project', before: 'chat' },
    { type: 'agents', scope: 'project', op: 'changed', id: 'reviewer', label: 'Agent “reviewer”', page: 'settings/agents/reviewer',
      fields: [
        { key: 'modelId', label: 'Model', before: 'model-a', after: 'model-b' },
        { key: 'content', label: 'Instructions', large: true, beforeSize: 1204, afterSize: 300 },
        { key: 'token', label: 'Token', secret: true, before: 'not set', after: 'set' }
      ] },
    { type: 'tags', scope: 'app', op: 'added', id: 'x', label: 'Tag “x”', page: 'settings/tags', fields: [{ key: 'color', label: 'Color', after: 'red' }] },
    { type: 'tags', scope: 'app', op: 'removed', id: 'y', label: 'Tag “y”', page: 'settings/tags' },
    { type: 'weird', scope: 'project', op: 'set', key: 'weird', label: 'weird', page: null, raw: true, before: undefined, after: { a: 1 } }
  ]
});

assert.equal(rows.length, 7);
assert.deepEqual(rows[0], {
  title: 'Tool output size', scope: 'Project', op: '', href: '#/settings/project/output?projectDir=%2Fw%2Fp',
  fields: [{ label: '', before: { kind: 'text', text: 'average' }, after: { kind: 'text', text: 'full' } }]
});
assert.equal(rows[1].fields[0].after.kind, 'bool');
assert.equal(rows[1].fields[0].after.on, true);
assert.equal(rows[1].href, '#/settings/notifications');
assert.equal(rows[2].op, 'Reset');
assert.equal(rows[2].fields[0].after.text, 'default');
assert.equal(rows[3].op, 'Changed');
assert.deepEqual(rows[3].fields.map((f) => [f.label, f.before.text, f.after.text]), [
  ['Model', 'model-a', 'model-b'], ['Instructions', '1.2 KB', '300 B'], ['Token', 'not set', 'set']
]);
assert.equal(rows[4].op, 'Added');
assert.equal(rows[4].fields[0].added, true);
assert.equal(rows[5].op, 'Removed');
assert.deepEqual(rows[5].fields, []);
assert.equal(rows[6].href, null);
assert.equal(rows[6].fields[0].after.text, '{"a":1}');

console.log('ok - settings change preview');
