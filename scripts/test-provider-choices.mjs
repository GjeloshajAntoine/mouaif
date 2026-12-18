// The add-provider catalog and the rules the form applies to it: every choice
// names a real provider, nothing pre-fills an address that can't work, and an
// answer from the model list reads as the right connection status.
import assert from 'node:assert/strict';
import { SETTINGS_PROVIDERS, browserIsLoopback, codexLocalRuntime, codexAccountLabel, codexAccountStatus, codexTransferEligible, loadAccounts } from '../frontend/src/api.js';
import {
  PROVIDER_CHOICE_GROUPS, baseUrlProblem, connectionHealth, healthWithoutAsking, keyIsRequired, providerChoice, uniqueName
} from '../frontend/src/providerChoices.js';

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

console.log('PASS provider choices: official ChatGPT catalog, consent/legacy status, local-vs-remote runtime, key rule, addresses, connection status, names');
