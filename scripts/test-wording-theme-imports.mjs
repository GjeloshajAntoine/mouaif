// Exercise the live settings handlers and page event callbacks without HTTP or a browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { h, Fragment, toChildArray } from 'preact';

const require = createRequire(import.meta.url);
const home = require('./lib/test-home.js').isolate('mouaif-wording-themes-');
const settings = require('../src/settings.js');
const { handleSettings } = require('../src/server-handlers-settings.js');
const { handleThemes } = require('../src/server-handlers-themes.js');
const themes = require('../src/themes.js');
const source = file => fs.readFileSync(new URL('../frontend/src/' + file, import.meta.url), 'utf8');

async function request(url, { method = 'GET', body } = {}) {
  const { pathname, searchParams } = new URL(url, 'http://example.test');
  // Avoid starting MCP discovery. Only the settings and theme stores are under test.
  if (pathname === '/api/tools/list') return { status: 200, text: async () => '{"tools":[]}' };
  const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, headers: {} });
  const res = { writeHead(status) { this.status = status; }, end(text) { this.text = async () => text; } };
  const handler = pathname.startsWith('/api/themes') ? handleThemes : handleSettings;
  await handler(req, res, { pathname, query: Object.fromEntries(searchParams) });
  assert.ok(res.status, url);
  return res;
}

// Run the initial hooks, then render the same page after each event.
async function mount(name, props = {}, { fetch = request, safe = false } = {}) {
  const hooks = [], effects = [], routes = [], navigations = [], styles = {};
  let first = true, cursor, nodes;
  const ctx = vm.createContext({
    h, Fragment, fetch, Blob, URLSearchParams, queueMicrotask,
    Icon: 'icon', ThemeCard: 'card', SCRIPT_EXAMPLES: [], SCRIPT_TEMPLATE: '', sectionIcon() {},
    nav: route => routes.push(route),
    replace: route => navigations.push({ method: 'replace', route }),
    back: route => navigations.push({ method: 'back', route }),
    signal: value => ({ value }),
    backTarget: () => ({}), backHref() {}, settingsLink() {}, confirmAction: async () => true,
    useMemo: fn => fn(), useEffect(fn) { if (first) effects.push(fn); },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useState(initial) {
      const slot = cursor++;
      if (first) hooks[slot] = initial;
      return [hooks[slot], next => { hooks[slot] = typeof next === 'function' ? next(hooks[slot]) : next; }];
    },
    window: { addEventListener() {}, location: { search: safe ? '?safe' : '' } },
    document: {
      getElementById: id => styles[id], createElement: () => ({}), querySelector() {},
      head: { appendChild(el) { styles[el.id] = el; } }, documentElement: { dataset: {} }
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' })
  });
  const modules = name === 'ToolOverridesPage' ? ['components/settings/toolOverrides.js'] : ['theme/builtin.js', 'theme/file.js', 'theme/runtime.js'];
  for (const file of ['providerChoices.js', 'api.js', ...modules, `components/${name}.jsx`]) {
    vm.runInContext(source(file).replace(/^import [^;]*;/gm, '').replace(/^export /gm, ''), ctx, { filename: file });
  }
  function walk(node) {
    if (!node?.props) return;
    nodes.push(node);
    toChildArray(node.props.children).forEach(walk);
  }
  function render() {
    cursor = 0;
    nodes = [];
    walk(ctx[name + 'View'](props));
    first = false;
  }
  render();
  effects.forEach(fn => fn());
  await new Promise(resolve => setImmediate(resolve));
  render();
  const find = match => nodes.find(node => match(node.props, node.type))?.props;
  const button = text => find((p, type) => type === 'button' && p.children === text);
  return {
    find, button, ctx, styles, routes, navigations, render,
    async click(text) {
      const control = button(text);
      assert.ok(control && !control.disabled, text);
      await control.onClick();
      render();
    }
  };
}

async function wording(legacy) {
  const projectDir = path.join(path.dirname(home), legacy ? 'legacy' : 'prior # &');
  fs.mkdirSync(projectDir);
  const tools = { shell: { description: 'Existing wording' } };
  const active = legacy ? 'custom' : 'prior';
  const existing = { name: legacy ? 'Custom' : 'Prior', tools };
  const seed = legacy ? { toolOverrides: tools } : { toolWording: { active, sets: { prior: existing } } };
  const url = '/api/settings/project';
  const setup = await request(url, { method: 'PUT', body: JSON.stringify({ projectDir, ...seed }) });
  assert.equal(setup.status, 200, await setup.text());
  const page = await mount('ToolOverridesPage', { projectDir });
  if (legacy) {
    assert.ok(page.button('Save'), 'migration is offered');
    await page.click('Discard');
    assert.equal(page.button('Save'), undefined);
  }
  await page.click('Import');
  const empty = { name: 'New', tools: {} };
  page.find(p => p.id === 'to-import').onInput({ currentTarget: { value: page.ctx.exportText(empty) } });
  page.render();
  await page.click('Import as new set');
  await page.click('Save');
  const response = await request(url + '?projectDir=' + encodeURIComponent(projectDir));
  const { project } = JSON.parse(await response.text());
  assert.deepEqual(project.toolWording, { active, sets: { [active]: existing, new: empty } });
  assert.equal(project.toolOverrides, undefined);
}

async function importTheme(mode) {
  let posts = 0;
  const count = themes.list().themes.length;
  const page = await mount('SettingsThemes', {}, {
    async fetch(url, init) {
      if (init?.method === 'POST') posts++;
      else if (posts && mode === 'offline') throw new Error('offline');
      else if (posts && mode === 'http') return { status: 503, text: async () => '{}' };
      return request(url, init);
    }
  });
  const theme = { name: 'Neon', base: 'light', vars: { '--accent': 'red' }, css: 'body { color: red }', js: '' };
  const file = page.ctx.themeFileText(theme);
  assert.deepEqual(JSON.parse(JSON.stringify(page.ctx.parseThemeFile(file))), theme);
  const minimal = page.ctx.parseThemeFile('{"mouaifTheme":1,"name":"Minimal"}');
  assert.deepEqual(JSON.parse(JSON.stringify(minimal)), { name: 'Minimal', base: 'dark', vars: {}, css: '', js: '' });
  const input = page.find(p => p.type === 'file');
  async function upload(text) {
    await input.onChange({ currentTarget: { files: [{ text: async () => text }] } });
    page.render();
    return page.find(p => p.class === 'status settings-themes__status');
  }
  for (const [field, value] of [['base', 'bad'], ['vars', []], ['vars', null], ['vars', { '--fg': 4 }], ['css', 0], ['js', {}], ['js', null]]) {
    const notice = await upload(JSON.stringify({ mouaifTheme: 1, name: 'Bad', [field]: value }));
    assert.match(notice.children, new RegExp('Import failed: ' + field));
  }
  assert.equal(posts, 0, 'malformed file never written');
  const status = await upload(file);
  assert.equal(posts, 1);
  assert.equal(themes.list().themes.length, count + 1);
  assert.equal(themes.list().active, '');
  if (mode === 'ok') {
    assert.equal(page.routes.length, 1);
    return page.routes[0].split('/').pop();
  }
  assert.equal(status['data-state'], 'success');
  assert.match(status.children, /^Imported .*Could not refresh.*Reload/);
  assert.deepEqual(page.routes, []);
}

try {
  await wording(false);
  await wording(true);
  const bad = await mount('ToolOverridesPage', { projectDir: '/fixture' }, {
    fetch: async url => ({ status: 200, text: async () => url.startsWith('/api/tools') ? '{"tools":[]}' : '{"resolved":{}}' })
  });
  assert.match(bad.find(p => p.role === 'status').children, /Cannot load/);
  assert.equal(bad.button('Import'), undefined);
  assert.equal(bad.button('Save'), undefined);
  console.log('PASS project GET → empty import → PUT → GET, default retention, legacy migration and invalid response');

  await importTheme('offline');
  await importTheme('http');
  const id = await importTheme('ok');
  assert.ok(themes.get(id));
  console.log('PASS theme validation, successful import and committed POST with failed refresh');
  for (const safe of [true, false]) {
    const editor = await mount('SettingsThemeEdit', { id }, { safe });
    const css = `body { color: ${safe ? 'green' : 'blue'} }`;
    editor.find(p => p['aria-label'] === 'Theme CSS').onInput({ currentTarget: { value: css } });
    editor.render();
    await editor.click('Save');
    assert.equal(themes.get(id).css, css);
    const painted = () => editor.styles['mouaif-theme-css'].textContent;
    assert.equal(painted() === css, !safe, 'inactive draft preview after save');
    editor.ctx.previewTheme({ id, css: 'direct' });
    assert.equal(painted() === 'direct', !safe, 'runtime preview guard');
  }
  console.log('PASS normal and safe mode inactive theme save and preview');

  const created = await mount('SettingsThemeEdit');
  await created.click('Save');
  const createdId = themes.list().themes.at(-1).id;
  assert.deepEqual(created.navigations, [
    { method: 'replace', route: 'settings/themes/' + encodeURIComponent(createdId) }
  ], 'creating replaces New with the saved editor instead of pushing it');
  assert.deepEqual(created.routes, [], 'creation does not push a history entry');

  const removed = await mount('SettingsThemeEdit', { id: createdId });
  await removed.click('Delete');
  assert.equal(themes.get(createdId), null);
  assert.deepEqual(removed.navigations, [
    { method: 'back', route: 'settings/themes' }
  ], 'deleting returns without pushing the deleted editor back into history');
  assert.deepEqual(removed.routes, [], 'deletion does not push a history entry');
  console.log('PASS theme create replaces New and delete uses Back navigation');
} finally {
  settings.close();
  fs.rmSync(path.dirname(home), { recursive: true, force: true });
}
