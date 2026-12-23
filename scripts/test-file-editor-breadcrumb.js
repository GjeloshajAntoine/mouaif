'use strict';

// Exercise the real breadcrumb renderer without loading CodeMirror or a browser.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('frontend/src/components/FileEditor.jsx', 'utf8');
const start = source.indexOf('  function renderBreadcrumb() {');
const end = source.indexOf('\n  // Full screen applies', start);
assert.ok(start >= 0 && end > start, 'breadcrumb renderer exists');

for (const base of ['/home/user', '/']) {
  const current = base === '/' ? '/home/user/project/src' : base + '/project/src';
  const visited = [];
  const context = {
    browseTop: base, projectDir: '/home/user/project',
    currentDir: { current }, isArtifact: () => false,
    loadDir: (path) => visited.push(path),
    Fragment: 'fragment',
    h: (type, props, ...children) => ({ type, props, children })
  };
  const tree = vm.runInNewContext(source.slice(start, end) + '\nrenderBreadcrumb();', context);
  const buttons = tree.children[0].filter((item) => item.type === 'button');
  for (const button of buttons) button.props.onClick();
  const expected = base === '/'
    ? ['/', '/home', '/home/user', '/home/user/project', current]
    : [base, base + '/project', current];
  assert.deepEqual(visited, expected, 'each crumb navigates to its own ancestor from ' + base);
}
console.log('File editor breadcrumb navigation passed');

// Full screen: the open file's bar is the only one, with one Close.
const css = fs.readFileSync('frontend/src/file-editor.css', 'utf8');
assert.match(source, /!full && h\('div', \{ class: 'fe__head' \}/, 'the top bar is dropped in full screen');
assert.match(source, /fullBtn, full\s*\? closeBtn\s*: h\(BarButton, \{ icon: 'close', label: 'Close preview'/,
  'a preview bar has one close button: the preview in split view, the modal in full screen');
// The full-screen button lives in the file's bar only, so it never moves, and
// its icon, name and highlight all follow the state.
assert.equal((source.match(/'fe__editor-nav' \}, fullBtn/g) || []).length, 2, 'both file bars carry the button');
assert.equal((source.match(/\bfullBtn\b/g) || []).length, 3, 'and no other bar does');
assert.match(source, /icon: full \? 'shrink' : 'expand',\s*label: full \? 'Exit full screen' : 'Full screen'/);
assert.doesNotMatch(css, /grid-template-areas/, 'the full-screen bar stays on one row');
assert.match(css, /\.fe__editor-wrap \{[^}]*min-width: 0;/, 'a long file name cannot push the actions off the sheet');
// Every button in the bars goes through BarButton, so sizes and glyphs match.
const buttons = source.match(/h\('button', \{[^}]*?class: '[^']*/g) || [];
for (const b of buttons) assert.match(b, /fe__crumb|fe__btn/, 'bar button bypasses BarButton: ' + b);
console.log('File editor single bar passed');
