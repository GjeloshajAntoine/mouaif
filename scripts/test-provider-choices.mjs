// The add-provider catalog and the rules the form applies to it: every choice
// names a real provider, nothing pre-fills an address that can't work, and an
// answer from the model list reads as the right connection status.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { h, Fragment, toChildArray } from 'preact';
import * as api from '../frontend/src/api.js';
import * as rules from '../frontend/src/providerChoices.js';
import { parseHash } from '../frontend/src/routes.js';
const { SETTINGS_PROVIDERS, browserIsLoopback, codexLocalRuntime, codexAccountLabel, codexAccountStatus, codexTransferEligible, loadAccounts } = api;
const {
  PROVIDER_CHOICE_GROUPS, baseUrlProblem, connectionHealth, healthWithoutAsking, keyIsRequired, providerChoice, uniqueName
} = rules;

const choices = PROVIDER_CHOICE_GROUPS.flatMap((group) => group.choices);
const def = (type) => SETTINGS_PROVIDERS.find((p) => p.id === type);

// ---- The catalog ------------------------------------------------------

assert.equal(new Set(choices.map((c) => c.key)).size, choices.length, 'choice keys are unique');
for (const c of choices) {
  assert.ok(def(c.type), c.key + ' names a real provider');
  assert.ok(c.auth === 'apikey' || c.auth === 'oauth', c.key + ' says how it connects');
  assert.equal(providerChoice(c.key).key, c.key, c.key + ' resolves from its route');
  if (c.auth === 'oauth') assert.ok(def(c.type).oauth, c.key + ' signs in, so its provider must offer it');
}
for (const p of SETTINGS_PROVIDERS) {
  assert.equal(choices.some((c) => c.type === p.id), !p.disabled, p.id + ' availability');
}
for (const c of choices) {
  const start = c.baseUrl !== undefined ? c.baseUrl : (def(c.type).defaultBaseUrl || '');
  if (def(c.type).binary) {
    assert.equal(start, '');
    assert.ok(!c.urlFirst && !c.urlRequired && !def(c.type).oauth);
    continue;
  }
  const required = !!c.urlRequired || !def(c.type).defaultBaseUrl;
  if (start) assert.equal(baseUrlProblem(start, { required }), '', c.key + ' starts from a usable address');
  if (!start) assert.ok(required, c.key + ' starts empty, so it has to ask for an address');
}
assert.equal(providerChoice('nope'), null);
assert.equal(providerChoice(undefined), null);
for (const local of ['ollama', 'lm-studio', 'llama-cpp']) {
  assert.ok(providerChoice(local).local && providerChoice(local).hint, local + ' explains which address to use');
}

// ---- Is a key needed? --------------------------------------------------

assert.equal(keyIsRequired('anthropic', 'https://api.anthropic.com'), true);
assert.equal(keyIsRequired('ollama', 'http://127.0.0.1:11434'), false);
assert.equal(keyIsRequired('openai-compatible', 'https://api.openai.com/v1'), true, 'OpenAI itself needs a key');
assert.equal(keyIsRequired('openai-compatible', 'http://127.0.0.1:1234/v1'), false, 'a local server may not');
assert.equal(keyIsRequired('openai-compatible', ''), false);

// ---- Addresses ---------------------------------------------------------

assert.equal(baseUrlProblem('https://api.example.com/v1'), '');
assert.equal(baseUrlProblem('http://192.168.1.50:1234/v1'), '');
assert.equal(baseUrlProblem('', { required: false }), '');
assert.match(baseUrlProblem('', { required: true }), /Enter the API address/);
assert.match(baseUrlProblem('https://<resource>.openai.azure.com/openai/deployments/<deployment>'), /angle brackets/);
assert.match(baseUrlProblem('api.example.com'), /http:\/\/ or https:\/\//);
assert.match(baseUrlProblem('ftp://example.com'), /http:\/\/ or https:\/\//);

// ---- Connection status -------------------------------------------------

const key = { auth: 'apikey', hasApiKey: true };
assert.deepEqual(connectionHealth(200, { models: [{}, {}] }, key), { state: 'ok', text: 'Connected · 2 models', detail: '' });
assert.equal(connectionHealth(200, { models: [{}] }, key).text, 'Connected · 1 model');
assert.equal(connectionHealth(400, { code: 'ENO_LIST', error: 'x' }, key).state, 'unknown', 'no list is not a failure');
assert.equal(connectionHealth(400, { code: 'ENO_APIKEY' }, { auth: 'apikey' }).text, 'Needs an API key');
assert.equal(connectionHealth(400, { code: 'ENO_APIKEY' }, { auth: 'oauth' }).text, 'Needs sign-in');
assert.equal(connectionHealth(503, { code: 'EUNREACHABLE' }, key).text, 'Can\'t reach the server');
assert.equal(connectionHealth(504, { code: 'ETIMEOUT' }, key).text, 'No answer from the server');
assert.equal(connectionHealth(401, { code: 'EUPSTREAM', upstreamStatus: 401 }, key).text, 'API key rejected');
assert.equal(connectionHealth(401, { code: 'EUPSTREAM', upstreamStatus: 401 }, { auth: 'apikey', hasApiKey: false }).text, 'Needs an API key');
assert.equal(connectionHealth(403, { code: 'EUPSTREAM', upstreamStatus: 403 }, { auth: 'oauth' }).text, 'Sign-in rejected');
assert.equal(connectionHealth(404, { code: 'EUPSTREAM', upstreamStatus: 404 }, key).text, 'Nothing found at this address');
assert.equal(connectionHealth(500, { code: 'EUPSTREAM', upstreamStatus: 500, error: 'boom' }, key).text, 'Provider error (HTTP 500)');
assert.equal(connectionHealth(500, { code: 'EUPSTREAM', upstreamStatus: 500, error: 'boom' }, key).detail, 'boom');
assert.equal(connectionHealth(502, null, key).state, 'error');

// A list that answers with any key, or none, must not read as connected.
for (const type of ['anthropic', 'openrouter']) {
  assert.equal(healthWithoutAsking({ id: type, type, auth: 'apikey', hasApiKey: true }).state, 'unknown', type + ' with a key');
  assert.equal(healthWithoutAsking({ id: type, type, auth: 'oauth' }).state, type === 'anthropic' ? 'error' : 'unknown', type + ' signed in');
  assert.equal(healthWithoutAsking({ id: type, type, auth: 'apikey', hasApiKey: false }).text, 'Needs an API key', type + ' with no key');
}
assert.equal(healthWithoutAsking({ id: 'groq-2', type: 'groq', auth: 'apikey', hasApiKey: false }).text, 'Needs an API key', 'read by type, not id');
assert.equal(healthWithoutAsking({ id: 'groq', type: 'groq', auth: 'apikey', hasApiKey: true }), null, 'the server is asked');
assert.equal(healthWithoutAsking({ id: 'ollama', type: 'ollama', auth: 'apikey', hasApiKey: false }), null, 'Ollama needs no key');
assert.equal(healthWithoutAsking({ id: 'openai-compatible-2', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1' }), null, 'a local server needs no key');
assert.equal(healthWithoutAsking({ id: 'openai-compatible', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }).state, 'error', 'OpenAI itself does');
assert.deepEqual(choices.filter(c => c.auth === 'oauth').map(c => c.type), ['codex', 'openrouter']);
assert.equal(providerChoice('codex-sign-in').type, 'codex');
assert.match(providerChoice('codex-sign-in').hint, /explicit consent/);
assert.match(providerChoice('codex-sign-in').hint, /never enabled automatically/);
assert.equal(def('codex').reserved, true);
assert.equal(def('codex').defaultBaseUrl, 'https://api.openai.com/v1');
assert.equal(keyIsRequired('codex', def('codex').defaultBaseUrl), false);
assert.ok(!def('anthropic').oauth, 'Anthropic subscription remains unsupported');
assert.equal(def('github-copilot').disabled, true, 'Copilot remains disabled');
assert.equal(healthWithoutAsking({ id: 'github-copilot-2', type: 'github-copilot', auth: 'oauth' }).state, 'error');
assert.equal(healthWithoutAsking({ id: 'anthropic-2', type: 'anthropic', auth: 'oauth' }).text, 'Needs an API key');
assert.equal(healthWithoutAsking({ id: 'codex', type: 'codex', auth: 'oauth' }), null, 'Codex status comes from codexAccounts');

// ---- Native CLI connections -------------------------------------------

const clis = [
  ['claude-cli', 'Claude Code', 'claude'], ['codex-cli', 'Codex CLI', 'codex'],
  ['gemini-cli', 'Gemini CLI', 'gemini'], ['copilot-cli', 'GitHub Copilot CLI', 'copilot']
];
assert.deepEqual(SETTINGS_PROVIDERS.filter(p => p.binary).map(p => [p.id, p.label, p.binary]), clis);
assert.equal(keyIsRequired('unknown-cli'), true, 'not a suffix-based opt-in');

// Like the project-picker render test, retain hook state and run mount effects once.
async function mount(file, component, props) {
  const source = readFileSync(new URL('../frontend/src/components/' + file + '.jsx', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export \{.*;$/gm, '').replace(/^export /gm, '');
  const slots = [], effects = [];
  let cursor, mounted = false;
  const render = runInNewContext(source + '\n' + component, {
    ...api, ...rules, h, Fragment, Icon: 'icon', back() {}, useBackClose() {}, useLayoutEffect() {},
    useMemo: fn => fn(), useCallback: fn => fn, useRef: current => ({ current }),
    useEffect(fn) { if (!mounted) effects.push(fn); },
    useState(initial) {
      const i = cursor++;
      if (!mounted) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    }
  });
  function flatten(node) {
    return node?.props ? [node, ...toChildArray(node.props.children).flatMap(flatten)] : [];
  }
  function draw() {
    cursor = 0;
    return flatten(render(props));
  }
  draw();
  mounted = true;
  for (const effect of effects) effect();
  await new Promise(resolve => setImmediate(resolve));
  return draw;
}

const originalFetch = globalThis.fetch;
try {
  for (const [type, label, binary] of clis) {
    const choice = providerChoice(type);
    assert.equal(choice.label, label);
    assert.equal(choice.auth, 'apikey');
    assert.equal(choice.hint, def(type).hint);
    assert.match(choice.hint, new RegExp(binary + ' on the server.*existing sign-in and billing.*Tools follow mouaif permissions.*CLI default.*native model ID'));
    assert.equal(keyIsRequired(type), false);
    const id = type + '-2';
    const saved = { id, type, name: label, auth: 'apikey', hasApiKey: false };
    assert.equal(healthWithoutAsking(saved), null, 'ask the catalog about the binary');
    const catalog = { models: [{ id: 'default' }] };
    const found = connectionHealth(200, catalog, saved);
    assert.equal(found.state, 'unknown');
    assert.match(found.text, /CLI found.*sign-in not checked/);
    assert.equal(connectionHealth(200, catalog, { id: type }).text, found.text);
    const missing = connectionHealth(503, { code: 'EUNREACHABLE', error: 'Check PATH' }, saved);
    assert.deepEqual(missing, { state: 'error', text: binary + ' not found on the server', detail: 'Check PATH' });

    for (const editing of [false, true]) {
      const route = parseHash('#/settings/providers/' + (editing ? id : 'new/' + type));
      assert.equal(route.name, editing ? 'settingsProviderEdit' : 'settingsProviderNew');
      const requests = [], writes = [];
      globalThis.fetch = async (url, init) => {
        requests.push(url);
        if (url === '/api/settings') return Response.json({ app: { providers: editing ? [saved] : [] } });
        if (init?.method === 'POST') {
          writes.push(JSON.parse(init.body));
          return Response.json({ provider: saved });
        }
        return Response.json(catalog);
      };
      const draw = await mount('SettingsProviders', 'SettingsProviderEditView', route);
      const nodes = draw();
      const live = '/api/ai/models/live?provider=' + id;
      assert.deepEqual(requests, editing ? ['/api/settings', live] : ['/api/settings'], 'no automatic setup or sign-in');
      assert.deepEqual(nodes.filter(n => n.type === 'input' || n.type === 'select').map(n => n.props.id), ['sp-name']);
      const submit = nodes.find(n => n.type === 'button' && n.props.children === (editing ? 'Save' : 'Add provider'));
      assert.ok(submit && !submit.props.disabled);
      await submit.props.onClick();
      assert.deepEqual(writes, [{ ...(editing ? { id } : { type }), auth: 'apikey', name: label }]);
      assert.deepEqual(requests.slice(-2), ['/api/settings/app/providers', live + '&_bust=1']);
    }
  }

  // The shared field is also used for voice and dictation. Only callers that
  // opt in get free-form model selection, and only for a CLI connection.
  const provider = 'claude-cli-2';
  globalThis.fetch = async () => Response.json({ app: { providers: [
    { id: provider, type: 'claude-cli', name: 'My Claude' }, { id: 'local', type: 'openai-compatible' }
  ] } });
  await api.loadApp({ force: true });
  assert.equal(api.modelLabel('default', provider), 'My Claude default');
  assert.equal(api.modelLabel('default', 'local'), 'default', 'a real model may be called default');
  assert.equal(api.modelLabel('default'), 'CLI default');
  assert.equal(api.modelLabel('opus', provider), 'opus');
  assert.equal(api.modelIdentity('default', provider), 'My Claude default', 'the provider is named once');
  assert.equal(api.modelIdentity('opus', provider), 'My Claude / opus');
  assert.equal(api.modelIdentity('default', 'local', ' · '), 'local · default');
  assert.equal(api.modelIdentity('opus'), 'opus');
  assert.equal(api.ignoresOutputCap(provider), true, 'a CLI takes no output cap');
  assert.equal(api.ignoresOutputCap('local'), false);
  assert.equal(api.ignoresOutputCap('gone'), false);
  assert.equal(api.ignoresOutputCap(undefined), false);
  for (const slot of [null, h('p', null, 'cap')]) {
    const draw = await mount('ModelPickerField', 'ModelPickerField', {
      open: true, variant: 'chat', models: [], value: { providerId: provider, modelId: 'default' }, children: slot
    });
    assert.equal(draw().some(n => n.props.title === 'Chat fallbacks'), !!slot, 'no gear without anything behind it');
  }
  const nativeId = 'Vendor/Model_v1.2:Plus+[1m]';
  for (const allowNativeIds of [undefined, true]) {
    let selected;
    const draw = await mount('ModelPickerField', 'ModelPickerField', {
      open: true, variant: 'chat', allowNativeIds,
      value: { providerId: provider, modelId: 'default' },
      models: [{ id: 'default', provider }, { id: 'default', provider: 'local' }],
      onChange: value => { selected = value; }
    });
    const search = value => draw().find(n => n.type === 'input').props.onInput({ currentTarget: { value } });
    const row = id => draw().find(n => n.props['aria-label'] === 'Select model ' + id);
    assert.equal(draw().find(n => n.props.class === 'mp__id').props.children, 'My Claude default');
    assert.equal(draw().filter(n => n.props.m?.label === 'CLI default').length, allowNativeIds ? 1 : 0);
    search(nativeId);
    assert.ok(!row(nativeId), 'no inferred provider on All');
    const chip = label => draw().find(n => /^mp__chip\b/.test(n.props.class) && toChildArray(n.props.children).some(c => c === label || c?.props?.children === label));
    chip('local').props.onClick();
    assert.ok(!row(nativeId), 'API connections keep to their catalog');
    chip('My Claude').props.onClick();
    assert.equal(!!row(nativeId), !!allowNativeIds);
    if (!allowNativeIds) continue;
    row(nativeId).props.onClick();
    assert.equal(selected.providerId, provider);
    assert.equal(selected.modelId, nativeId);
    for (const invalid of ['--model', 'a;b', 'a b', 'a'.repeat(201)]) {
      search(invalid);
      assert.ok(!row(invalid));
    }
    search('a'.repeat(200));
    assert.ok(row('a'.repeat(200)));
  }
  {
    // The name leads, with the exact ID under it, in the rows and the trigger.
    const draw = await mount('ModelPickerField', 'ModelPickerField', {
      open: true, variant: 'chat', value: { providerId: 'local', modelId: 'anthropic/claude-opus-5.6' },
      models: [{ id: 'anthropic/claude-opus-5.6', provider: 'local', label: 'Anthropic: Claude Opus 5.6' },
        { id: 'm-latest', provider: 'local', label: 'm-latest (m-4)' }, { id: 'plain', provider: 'local', label: 'plain', note: 'audio in' }]
    });
    assert.equal(draw().find(n => n.props.class === 'mp__id').props.children, 'Claude Opus 5.6');
    const lines = draw().filter(n => n.type?.name === 'RowName').map(n => toChildArray(n.type(n.props).props.children)
      .map(c => toChildArray(c.props.children).join('')));
    assert.deepEqual(lines, [['Anthropic: Claude Opus 5.6', 'anthropic/claude-opus-5.6'], ['m-latest (m-4)'], ['plain', 'audio in']]);
  }
  for (const [file, wanted] of [['chat/ChatHeader', true], ['SettingsAgents', true], ['ShellReviewPage', true],
    ['AuthModelPicker', true], ['DictationPage', false], ['LiveVoicePage', false]]) {
    const source = readFileSync(new URL('../frontend/src/components/' + file + '.jsx', import.meta.url), 'utf8');
    assert.equal(source.includes('allowNativeIds: true'), wanted, file);
  }
} finally {
  globalThis.fetch = originalFetch;
}

// ---- Official ChatGPT deployment and account status -------------------

for (const hostname of ['127.0.0.1', '127.0.0.2', 'localhost', 'foo.localhost', '[::1]']) {
  assert.equal(browserIsLoopback({ hostname }), true, hostname);
}
for (const hostname of ['192.168.1.20', 'vm.example.com', '127.0.0.1.example.com', '']) {
  assert.equal(browserIsLoopback({ hostname }), false, hostname);
}
const localRuntime = { mode: 'local', localLoopback: true };
assert.equal(codexLocalRuntime(localRuntime, { hostname: '127.0.0.1' }), true);
assert.equal(codexLocalRuntime(localRuntime, { hostname: 'vm.example.com' }), false, 'browser and server must share loopback');
assert.equal(codexLocalRuntime({ mode: 'remote', localLoopback: false }, { hostname: '127.0.0.1' }), false);
assert.equal(codexLocalRuntime(null, { hostname: '127.0.0.1' }), false, 'unknown runtime fails closed');

const accountSnapshot = (codexAccounts) => {
  const value = { codex: codexAccounts.map((entry) => entry.account) };
  Object.defineProperty(value, 'codexAccounts', { value: codexAccounts, enumerable: false });
  return value;
};
const valid = (planEnabled) => ({ account: 'me@example.com', accountId: 'subject-1', clientId: 'oaiapp_test', version: 2, status: 'valid', planEnabled, needsReauthentication: false });
assert.equal(codexAccountStatus('me@example.com', accountSnapshot([valid(true)])).usable, true);
assert.equal(codexAccountStatus('me@example.com', accountSnapshot([valid(false)])).state, 'consent');
assert.equal(codexAccountStatus('me@example.com', accountSnapshot([valid(false)])).usable, false, 'declined consent is not inference-ready');
// A stored official account key is "<email> (<subject>; <client ID>)". The UI
// shows the email alone, or a short client suffix when two registrations share
// one email. Legacy rows get a "legacy" suffix so the two stay tellable apart.
const officialKey = 'me@example.com (subject-1; oaiapp_72CgUvkwYefnHzA4tDftCMAhc)';
assert.equal(codexAccountLabel(officialKey, accountSnapshot([valid(true)])), 'me@example.com', 'a single registration shows the email');
assert.equal(codexAccountLabel(officialKey, { codex: [officialKey, 'other@example.com'] }), 'me@example.com');
const legacyKey = 'me@example.com (cb98c03f-5cd7-4648-be79-1d3fd84a7c01)';
const two = { codex: [officialKey, legacyKey] };
assert.equal(codexAccountLabel(officialKey, two), 'me@example.com · tCMAhc', 'a shared email gets the issued-client suffix');
assert.equal(codexAccountLabel(legacyKey, two), 'me@example.com · legacy', 'a preserved legacy row is labelled legacy');
assert.equal(codexAccountLabel('', two), '');
assert.equal(codexAccountStatus(officialKey, accountSnapshot([valid(true)])).displayName, 'me@example.com');

assert.equal(codexTransferEligible('me@example.com', accountSnapshot([valid(false)])), true, 'declined consent can reauthenticate/replace its registration');
assert.equal(codexTransferEligible('me@example.com', accountSnapshot([{ ...valid(false), signedOut: true, needsReauthentication: true }])), true, 'signed-out v2 registration remains transfer-eligible');
assert.equal(codexTransferEligible('me@example.com', accountSnapshot([{ account: 'me@example.com', version: 1, status: 'legacy' }])), false, 'true legacy rows are not transfer-eligible');
assert.equal(codexAccountStatus('me@example.com', accountSnapshot([{ account: 'me@example.com', version: 1, status: 'legacy', planEnabled: true, needsReauthentication: true }])).label, 'Reauthentication required');
assert.equal(codexAccountStatus('me@example.com', accountSnapshot([{ account: 'me@example.com', version: 2, status: 'valid', planEnabled: false, needsReauthentication: true, signedOut: true }])).state, 'legacy', 'signed-out v2 registration still needs reauthentication');
assert.equal(codexAccountStatus('me@example.com', accountSnapshot([])).state, 'legacy', 'missing metadata fails closed');
assert.equal(codexAccountStatus('other@example.com', accountSnapshot([valid(true)])).state, 'legacy', 'unlisted account fails closed');

const realFetch = globalThis.fetch;
try {
  globalThis.fetch = async () => new Response(JSON.stringify({
    accounts: { codex: ['me@example.com'] }, codexAccounts: [valid(true)]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const snapshot = await loadAccounts({ force: true });
  assert.deepEqual({ ...snapshot }, { codex: ['me@example.com'] }, 'legacy caller shape is preserved');
  assert.equal(codexAccountStatus('me@example.com', snapshot).planEnabled, true);
} finally {
  globalThis.fetch = realFetch;
}

// ---- Names -------------------------------------------------------------

assert.equal(uniqueName('LM Studio', []), 'LM Studio');
assert.equal(uniqueName('LM Studio', ['LM Studio']), 'LM Studio 2');
assert.equal(uniqueName('LM Studio', ['LM Studio', 'LM Studio 2']), 'LM Studio 3');

console.log('PASS provider choices: native CLI forms and model picker, official ChatGPT catalog, consent/legacy status, local-vs-remote runtime, key rule, addresses, connection status, names');
