// Exercise the settings forms without a server or a browser. Use real account
// projections, component handlers, chat storage and route parsing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { h, Fragment, toChildArray } from 'preact';

const require = createRequire(import.meta.url);
const home = require('./lib/test-home.js').isolate('mouaif-settings-imports-');
const settings = require('../src/settings.js');
const apps = require('../src/instant-mcp-apps.js');
const chats = require('../src/chats.js');
const source = file => fs.readFileSync(new URL('../frontend/src/' + file, import.meta.url), 'utf8');
const { parseHash } = await import('data:text/javascript;base64,' + Buffer.from(source('routes.js')).toString('base64'));

// Run the initial effects once, then rerender on demand after each interaction.
async function mount(file, component, props, overrides) {
  const hooks = [], effects = [];
  let first = true, cursor, nodes;
  const ctx = vm.createContext({
    h, Fragment, Icon: 'icon', signal: value => ({ value }),
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useState(initial) {
      const slot = cursor++;
      if (first) hooks[slot] = typeof initial === 'function' ? initial() : initial;
      return [hooks[slot], value => { hooks[slot] = typeof value === 'function' ? value(hooks[slot]) : value; }];
    },
    useEffect(effect) { if (first) effects.push(effect); },
    confirmAction: async () => true, back() {}, ...overrides
  });
  for (const filename of ['providerChoices.js', 'api.js', 'components/' + file]) {
    vm.runInContext(source(filename).replace(/^import .*;$/gm, '').replace(/^export /gm, ''), ctx, { filename });
  }
  function walk(node) {
    if (!node?.props) return;
    nodes.push(node);
    toChildArray(node.props.children).forEach(walk);
  }
  function render() {
    cursor = 0;
    nodes = [];
    walk(ctx[component](props));
    first = false;
  }
  render();
  effects.forEach(effect => effect());
  await new Promise(resolve => setImmediate(resolve));
  render();
  return {
    render,
    find: match => nodes.find(match)?.props,
    id: id => nodes.find(n => n.props.id === id)?.props,
    button: text => nodes.find(n => n.type === 'button' && n.props.children === text)?.props
  };
}

const a = 'a@example.test (user-a; client-a)', b = 'b@example.test (user-b; client-b)';
const ready = account => ({ account, accountId: account, clientId: 'fixture', version: 2, status: 'valid', planEnabled: true });
async function editor({ saved = a, unavailable = { signedOut: true }, mode = 'ok', adding = false } = {}) {
  const connection = { id: 'work', type: 'codex', auth: 'oauth', oauthAccount: saved };
  const details = [{ ...ready(a), ...unavailable }, ready(b)];
  const imports = [], saves = [];
  const json = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
  const view = await mount('SettingsProviders.jsx', 'SettingsProviderEditView', adding ? { type: 'codex-sign-in' } : { id: 'work' }, {
    async fetch(url, init) {
      if (url === '/api/settings') return json({ app: { providers: [connection] } });
      if (url === '/api/auth/codex/runtime') return json({ mode: 'remote' });
      if (url === '/api/auth/accounts') {
        if (imports.length && mode === 'offline') throw new Error('offline');
        if (imports.length && mode === 'unavailable') return json({}, 503);
        return json({ accounts: { codex: details.map(d => d.account) }, codexAccounts: details });
      }
      if (url === '/api/auth/codex/import') {
        const { account } = JSON.parse(init.body);
        imports.push(account);
        if (mode === 'reject') return json({ error: 'Registration mismatch' }, 409);
        const imported = { ...ready(account || 'new@example.test'), planEnabled: mode !== 'no-plan' };
        if (account) Object.assign(details.find(d => d.account === account), imported, { signedOut: false });
        else details.push(imported);
        return json({ ok: true, account: imported.account, planEnabled: imported.planEnabled });
      }
      if (url === '/api/settings/app/providers') {
        const provider = JSON.parse(init.body);
        saves.push(provider.oauthAccount);
        return json({ provider: { ...connection, ...provider } });
      }
      if (url.startsWith('/api/ai/models/live?')) return json({ models: [{ id: 'fixture' }] });
      assert.fail('Unexpected endpoint: ' + url);
    }
  });
  function select(value) {
    const options = toChildArray(view.id('sp-account').children);
    assert.ok(options.some(o => o.props.value === value && !o.props.disabled), 'selectable: ' + value);
    view.id('sp-account').onChange({ target: { value } });
    view.render();
  }
  async function transfer() {
    const file = { name: 'fixture.mouaif-chatgpt', size: 100, text: async () => JSON.stringify({ format: 'mouaif-chatgpt', version: 1 }) };
    await view.find(n => n.props.type === 'file').onChange({ currentTarget: { files: [file] } });
    view.id('sp-codex-passphrase').onInput({ target: { value: 'synthetic-only' } });
    view.render();
    assert.equal(view.button('Import protected file').disabled, false);
    await view.button('Import protected file').onClick();
    view.render();
    assert.equal(view.id('sp-codex-passphrase').value, '');
    assert.equal(view.button('Import protected file').disabled, true);
    assert.equal(view.id('sp-account').disabled, false);
    return view.find(n => n.type === 'p' && n.props.class === 'status');
  }
  return { ...view, select, transfer, imports, saves };
}

try {
  for (const options of [{}, { unavailable: { planEnabled: false } }, { unavailable: { version: 1 } }, { saved: 'missing' }]) {
    const view = await editor(options);
    assert.equal(view.id('sp-account').value, '', 'do not choose the other ready registration');
    view.id('sp-name').onInput({ target: { value: 'Renamed' } });
    view.render();
    assert.equal(view.button('Save'), undefined, 'an unrelated edit cannot switch account');
    view.select(b);
    await view.button('Save').onClick();
    assert.deepEqual(view.saves, [b], 'explicit switch is allowed');
  }
  assert.equal((await editor({ adding: true })).id('sp-account').value, b, 'one ready account defaults only when adding');
  assert.equal((await editor({ unavailable: {} })).id('sp-account').value, a, 'preserve the ready saved account');
  const replacement = await editor();
  replacement.select(a);
  assert.equal(replacement.button('Save'), undefined, 'signed-out account can receive credentials but cannot be used');
  assert.equal((await replacement.transfer())['data-state'], 'success');
  assert.deepEqual(replacement.imports, [a]);
  assert.deepEqual(replacement.saves, []);
  await replacement.button('Save').onClick();
  assert.deepEqual(replacement.saves, [a]);
  const fresh = await editor({ saved: b });
  fresh.select('');
  await fresh.transfer();
  assert.deepEqual(fresh.imports, [undefined]);
  assert.equal(fresh.id('sp-account').value, '', 'import as new does not select a different account on edit');
  assert.equal(fresh.button('Save'), undefined, 'import as new still requires explicit account selection');
  const adding = await editor({ adding: true });
  adding.select('');
  await adding.transfer();
  assert.equal(adding.id('sp-account').value, 'new@example.test', 'adding can use the new account');
  for (const mode of ['offline', 'unavailable']) {
    const offline = await editor({ mode });
    offline.select(a);
    const notice = await offline.transfer();
    assert.equal(notice['data-state'], 'success');
    assert.match(notice.children, /^Imported .*Could not refresh.*Reload/);
    assert.equal(offline.id('sp-account').value, a);
    assert.deepEqual(offline.imports, [a]);
    assert.deepEqual(offline.saves, []);
  }
  const disabled = await editor({ unavailable: { planEnabled: false }, mode: 'no-plan' });
  disabled.select(a);
  const imported = await disabled.transfer();
  assert.equal(imported['data-state'], 'success');
  assert.match(imported.children, /plan usage is disabled/);
  assert.equal(disabled.button('Save'), undefined);
  const rejected = await editor({ mode: 'reject' });
  const error = await rejected.transfer();
  assert.equal(error['data-state'], 'error');
  assert.equal(error.children, 'Registration mismatch');
  console.log('PASS Codex account selection, explicit replacement, import cleanup and separate refresh failure');

  const root = path.join(path.dirname(home), 'real');
  const projectDir = path.join(path.dirname(home), 'alias #&? +% café');
  fs.mkdirSync(root);
  fs.symlinkSync(root, projectDir, 'dir');
  let response, hash;
  const form = await mount('settings/InstantMcpApp.jsx', 'InstantMcpApp', { projectDir }, {
    async fetch(url, init) {
      assert.equal(url, '/api/mcp/apps/request');
      const body = JSON.parse(init.body);
      response = apps.createApp(body.projectDir, body);
      return { status: 201, text: async () => JSON.stringify(response) };
    },
    nav(target) { hash = '#/' + target; }
  });
  form.id('instant-mcp-app-request').onInput({ target: { value: 'Build a checklist' } });
  form.render();
  await form.find(n => n.type === 'form').onSubmit({ preventDefault() {} });
  assert.equal(hash, response.url);
  const route = parseHash(hash);
  assert.deepEqual(route, { name: 'chat', chatId: response.chatId, projectDir });
  assert.match(chats.getChat(route.projectDir, route.chatId).draft, /Build a checklist/);
  assert.equal(chats.countChats(projectDir), 1);
  const native = apps.createApp(root, { request: 'Second request' }, { projectDir });
  assert.equal(parseHash(native.url).projectDir, projectDir);
  assert.match(chats.getChat(projectDir, native.chatId).draft, /Second request/);
  console.log('PASS MCP app request form, draft route and stored project key including symlinks and special characters');
} finally {
  settings.close();
  fs.rmSync(path.dirname(home), { recursive: true, force: true });
}
