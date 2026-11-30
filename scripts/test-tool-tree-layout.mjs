// Browser regression: nested tool checkboxes and names indent under their parent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
const { findChrome, createCdp, freePort } = require('./lib/capture-fixture.js');

const contents = `
import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import { ToolTree, buildToolGroups } from './frontend/src/components/ToolTree.jsx';
import { ToolPopup } from './frontend/src/components/chat/ToolPopup.jsx';
import './frontend/src/style.css';
const catalog = ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'group_read', 'group_edit']
  .map(name => ({ name, kind: 'native', source: 'files', description: 'A long file-tool description that should truncate without moving the checkbox.' }));
function Fixture() {
  const [filter, setFilter] = useState(null);
  const [toolAuth, setToolAuth] = useState({ file: { mode: 'allow' } });
  const saveToolAuth = (tool, mode, allowlist) => setToolAuth(auth => Object.assign({}, auth, { [tool]: { mode, allowlist: allowlist || [] } }));
  function toggle(names, checked) {
    setFilter(current => {
      const next = new Set(current || catalog.map(tool => tool.name));
      names.forEach(name => checked ? next.add(name) : next.delete(name));
      return [...next];
    });
  }
  return h('main', null,
    h('header', { class: 'chat-view__head', style: { padding: '0.625rem' } },
      h(ToolPopup, { tools: { catalog, filter }, toolAuth, onSaveToolAuth: saveToolAuth,
        onToggleTool: (name, checked) => toggle([name], checked), onToggleToolGroup: toggle })),
    ...['transcript', 'settings'].map(id => h('section', { id, style: { padding: '0.625rem' } },
      h(ToolTree, { groups: buildToolGroups(catalog, [], filter, new Set(), { native: toolAuth }),
        onToggleTool: (group, name, checked) => toggle([name], checked),
        onToggleGroup: (group, checked) => toggle(catalog.map(tool => tool.name), checked) }))));
}
render(h(Fixture), document.getElementById('fixture'));
// A group with one project-disabled child next to an available one, in its own
// fixture: every selectable child is on, so the group must read fully checked
// instead of a half-check that no tap can ever clear.
const skillGroups = [{ id: 'skills', name: 'Skills', checked: true, alwaysExpanded: true, tools: [
  { id: 'locked', name: 'locked', description: 'Disabled in Settings → Project', checked: false, disabled: true },
  { id: 'open', name: 'open', description: 'Available', checked: true }
] }];
render(h(ToolTree, { groups: skillGroups, collapsedByDefault: false }), document.getElementById('skills-fixture'));
window.ready = true;
`;
const bundle = await build({ stdin: { contents, resolveDir: process.cwd(), loader: 'jsx' }, bundle: true, write: false,
  outdir: '/tmp/mouaif-tool-tree-bundle', format: 'esm', loader: { '.woff2': 'dataurl', '.woff': 'dataurl' } });
const files = Object.fromEntries(bundle.outputFiles.map(file => [file.path.endsWith('.css') ? '/app.css' : '/app.js', file.text]));
const server = http.createServer((req, res) => {
  if (files[req.url]) {
    res.writeHead(200, { 'Content-Type': req.url.endsWith('.css') ? 'text/css' : 'text/javascript' });
    res.end(files[req.url]);
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="fixture"></div><div id="skills-fixture"></div><script type="module" src="/app.js"></script></body></html>');
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let chrome, cdp, profile;
try {
  const binary = findChrome();
  assert.ok(binary, 'Chrome is required for the layout regression');
  const port = await freePort();
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-tool-tree-ui-'));
  chrome = spawn(binary, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page;
  for (let i = 0; i < 100; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(page => page.type === 'page'); } catch {}
    if (page) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(page, 'Chrome started');
  cdp = await createCdp(page.webSocketDebuggerUrl);
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  for (let i = 0; i < 100 && !await evaluate('!!window.ready'); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await evaluate('!!window.ready'), true, 'fixture rendered');
  await evaluate('document.querySelector(".tool-popup__trigger").click()');
  await settle();
  await evaluate('document.querySelector(".tool-popup__tree .tool-tree__chev").click()');
  await settle();
  // A group with one project-disabled child next to an available one, when
  // every selectable child is on, is fully checked: the half-check is computed
  // over selectable children only, so a locked skill can never pin the row on a
  // dash no tap can clear (frontend/src/components/ToolTree.jsx).
  const skillsState = await evaluate(`(() => {
    const row = document.querySelector('#skills-fixture .tool-tree__group > .tool-tree__row');
    const box = row && row.querySelector('.checkbox');
    return box ? { checked: box.checked, indeterminate: box.indeterminate, disabled: box.disabled } : null;
  })()`);
  assert.ok(skillsState, 'the isolated skills group renders');
  assert.equal(skillsState.checked, true, 'every selectable skill on checks the group');
  assert.equal(skillsState.indeterminate, false, 'a project-disabled skill never leaves the group half-checked');
  assert.equal(skillsState.disabled, false, 'an available skill keeps the group selectable');
  for (const width of [360, 390, 430, 768, 1280]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 768 });
    for (const fontSize of [16, 20]) {
      await evaluate(`document.documentElement.style.fontSize = '${fontSize}px'`);
      await settle();
      const trees = await evaluate(`Array.from(document.querySelectorAll('#fixture .tool-tree')).map(tree => {
        const parent = tree.querySelector('.tool-tree__group > .tool-tree__row');
        const childRows = Array.from(tree.querySelectorAll('.tool-tree__row--leaf'));
        const left = (row, selector) => row.querySelector(selector).getBoundingClientRect().left;
        // The chat popup's rows carry an Off/Ask/Allow switch and no checkbox
        // (chat/toolSwitch.js); the bare trees keep their checkboxes.
        const boxes = tree.querySelectorAll('.tool-tree__row .checkbox').length;
        return { children: childRows.length, popup: !!tree.closest('.tool-popup'), boxes,
          checkboxOffsets: boxes ? childRows.map(row => left(row, '.checkbox') - left(parent, '.checkbox')) : [],
          nameOffsets: childRows.map(row => left(row, '.tool-tree__name') - left(parent, '.tool-tree__name')),
          overflow: tree.scrollWidth > tree.clientWidth };
      })`);
      assert.equal(trees.length, 3, 'popup, transcript, and settings use the shared tree');
      for (const tree of trees) {
      assert.equal(tree.children, 7, 'all file tools rendered');
      if (tree.popup) assert.equal(tree.boxes, 0, 'chat popup rows with a switch show no checkbox');
      else assert.equal(tree.boxes, 8, 'trees without switches keep every checkbox');
      const expectedIndent = fontSize * 0.5; // --tool-tree-indent: 0.5rem
      assert.ok(tree.checkboxOffsets.every(offset => Math.abs(offset - expectedIndent) < 0.5), `child checkboxes indent by 0.5rem at ${width}px / ${fontSize}px font: ${tree.checkboxOffsets}`);
      assert.ok(tree.nameOffsets.every(offset => Math.abs(offset - expectedIndent) < 0.5), `tool names indent by 0.5rem under the group name: ${tree.nameOffsets}`);
      assert.equal(tree.overflow, false, 'tree has no horizontal overflow');
      }
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'page fits the viewport');
    }
  }
  await evaluate('document.querySelector(".tool-popup__tree .tool-tree__row--leaf .tool-tree__name").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__count").textContent'), '7/7', 'text taps remain inert');
  // The popup rows carry only the Off/Ask/Allow switch: Off turns one tool
  // off, and Ask turns it back on (frontend/src/components/chat/toolSwitch.js).
  await evaluate('document.querySelector(".tool-popup__tree .tool-tree__row--leaf input[value=off]").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__count").textContent'), '6/7', 'child switch turns only that tool off');
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__row--leaf input[value=off]").checked'), true, 'the switch reads Off');
  await evaluate('document.querySelector(".tool-popup__tree .tool-tree__row--leaf input[value=ask]").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__count").textContent'), '7/7', 'Ask turns the tool back on');
  // Trees without switches keep their checkboxes and the half-check.
  await evaluate('document.querySelector("#transcript .tool-tree__row--leaf .checkbox").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector("#transcript .tool-tree__count").textContent'), '6/7', 'child checkbox toggles only that tool');
  assert.equal(await evaluate('document.querySelector("#transcript .tool-tree__group > .tool-tree__row .checkbox").indeterminate'), true, 'parent shows partial selection');
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__row--leaf input[value=off]").checked'), true, 'a tool left out of the chat reads Off in the popup');
  await evaluate('document.querySelector(".tool-popup__tree .tool-tree__chev").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__children")'), null, 'chevron collapses the child list');
  assert.equal(await evaluate('document.querySelector(".tool-popup__tree .tool-tree__count").textContent'), '6/7', 'collapse preserves selection');
  console.log('tool tree layout: indented checkboxes and names at 360–1280px, enlarged text, switch-only chat rows, toggles, and collapse passed');
} finally {
  cdp?.close();
  if (chrome) { const exited = new Promise(resolve => chrome.once('exit', resolve)); chrome.kill(); await exited; }
  await new Promise(resolve => server.close(resolve));
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
}
