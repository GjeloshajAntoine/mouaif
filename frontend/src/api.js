// mouaif web — shared API client and settings helpers
import { signal } from '@preact/signals';
import { CLI_PROVIDERS, cliProvider, connectionHealth, healthWithoutAsking } from './providerChoices.js';

// ---- API client --------------------------------------------------------

export async function fetchJson(url, init) {
  const r = await fetch(url, init);
  const text = await r.text();
  let body; try { body = JSON.parse(text || '{}'); } catch { body = text; }
  return { status: r.status, body };
}

// ---- Settings shared data ---------------------------------------------

let _appCache = null;
let _appCacheAt = 0;
const APP_CACHE_TTL_MS = 4000;

export async function loadApp({ force = false } = {}) {
  const now = Date.now();
  if (!force && _appCache && (now - _appCacheAt) < APP_CACHE_TTL_MS) return _appCache;
  const r = await fetchJson('/api/settings');
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  _appCache = r.body || {};
  _appCacheAt = now;
  return _appCache;
}

export function appProviders() {
  return (_appCache && Array.isArray(_appCache.app && _appCache.app.providers)) ? _appCache.app.providers : [];
}

export async function saveApp(patch) {
  const r = await fetchJson('/api/settings/app', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch || {})
  });
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  _appCache = Object.assign({}, _appCache, { app: r.body.app || (_appCache && _appCache.app) || {} });
  return _appCache;
}

export async function resetAppKeys(keys) {
  const r = await fetchJson('/api/settings/app/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keys: keys || [] })
  });
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  _appCache = Object.assign({}, _appCache, { app: r.body.app || {} });
  return _appCache;
}

let _accountsCache = null;
let _accountsCacheAt = 0;
const ACCOUNTS_CACHE_TTL_MS = 5000;

export async function loadAccounts({ force = false } = {}) {
  const now = Date.now();
  if (!force && _accountsCache && (now - _accountsCacheAt) < ACCOUNTS_CACHE_TTL_MS) return _accountsCache;
  const r = await fetchJson('/api/auth/accounts');
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  // Preserve the original { provider: [account] } return shape. Non-secret
  // Codex status is non-enumerable metadata on the same snapshot, so a slow
  // response cannot pair one request's names with another request's status.
  const accounts = (r.body && r.body.accounts) || {};
  Object.defineProperty(accounts, 'codexAccounts', {
    value: (r.body && Array.isArray(r.body.codexAccounts)) ? r.body.codexAccounts : [],
    enumerable: false, configurable: true
  });
  _accountsCache = accounts;
  _accountsCacheAt = now;
  return _accountsCache;
}

// codexAccountLabel(account, accounts) — a readable name for an official
// ChatGPT account key. The stored key is "<email> (<subject>; <client ID>)":
// the email is enough when it is unique, and two registrations that share an
// email get a short client-ID suffix so they stay tellable apart. The key
// itself is unchanged and still what every request and selection uses.
export function codexAccountLabel(account, accounts = _accountsCache) {
  const name = typeof account === 'string' ? account : (account && account.account) || '';
  if (!name) return '';
  const paren = name.lastIndexOf(' (');
  const email = paren > 0 ? name.slice(0, paren) : name;
  const rest = paren > 0 ? name.slice(paren + 2).replace(/\)$/, '') : '';
  const semicolon = rest.indexOf('; ');
  const clientId = semicolon >= 0 ? rest.slice(semicolon + 2) : '';
  const list = Array.isArray(accounts && accounts.codex) ? accounts.codex : [];
  const sameEmail = list.filter((entry) => {
    const text = String(entry);
    const at = text.lastIndexOf(' (');
    return (at > 0 ? text.slice(0, at) : text) === email;
  });
  if (sameEmail.length <= 1) return email;
  // A registration that shares this email: show a short issued-client suffix,
  // or "legacy" for a preserved pre-official row that has no issued client.
  const suffix = clientId ? clientId.slice(-6) : 'legacy';
  return email + ' · ' + suffix;
}

export function codexAccountStatus(account, accounts = _accountsCache) {
  const name = typeof account === 'string' ? account : (account && account.account) || '';
  const listed = Array.isArray(accounts && accounts.codex) && accounts.codex.includes(name);
  const details = accounts && Array.isArray(accounts.codexAccounts) ? accounts.codexAccounts : [];
  const detail = details.find((entry) => entry && entry.account === name) || null;
  const displayName = codexAccountLabel(name, accounts);
  // Account names alone cannot prove an official credential or plan consent.
  // Fail closed when the additive status projection is absent or stale.
  if (name && listed && detail && detail.signedOut === true) {
    return { account: name, displayName, state: 'legacy', label: 'Reauthentication required', planEnabled: false, usable: false, detail };
  }
  if (!name || !listed || !detail || detail.status !== 'valid' || detail.version !== 2 || detail.needsReauthentication) {
    return { account: name, displayName, state: 'legacy', label: 'Reauthentication required', planEnabled: false, usable: false, detail };
  }
  const planEnabled = detail.planEnabled === true;
  return {
    account: name, displayName, state: planEnabled ? 'ready' : 'consent', planEnabled, usable: planEnabled, detail,
    label: planEnabled ? 'ChatGPT plan usage enabled' : 'ChatGPT plan usage disabled'
  };
}

export function codexTransferEligible(account, accounts = _accountsCache) {
  const status = codexAccountStatus(account, accounts);
  // Transfer eligibility is distinct from inference eligibility: a validated
  // v2 registration may replace/reauthorize itself even when plan consent was
  // declined or its tokens were signed out. True legacy rows are excluded.
  return !!(status.detail && status.detail.version === 2 && status.detail.status === 'valid'
    && status.detail.legacy !== true && status.detail.accountId && status.detail.clientId);
}

export async function loadCodexRuntime({ force = false } = {}) {
  const r = await fetchJson('/api/auth/codex/runtime', { headers: { Accept: 'application/json' }, cache: force ? 'no-store' : undefined });
  if (r.status !== 200) throw new Error((r.body && r.body.error) || 'HTTP ' + r.status);
  return r.body || {};
}

export function browserIsLoopback(locationObject = typeof window !== 'undefined' ? window.location : null) {
  const hostname = String(locationObject && locationObject.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const octets = hostname.split('.');
  const ipv4Loopback = octets.length === 4 && octets[0] === '127'
    && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '::1' || ipv4Loopback;
}

export function codexLocalRuntime(runtime, locationObject) {
  return !!(runtime && runtime.mode === 'local' && runtime.localLoopback === true && browserIsLoopback(locationObject));
}

// checkConnection(connection, { force }) — does this saved connection work?
// Listing its models is the one call providers answer without spending anything.
// Without `force` the server may answer from its model-list cache, so the provider
// list can check every row on each visit.
export async function checkConnection(connection, { force = false } = {}) {
  const known = healthWithoutAsking(connection);
  if (known) return known;
  if ((connection.type || connection.id) === 'codex') {
    // A model-list success cannot turn a legacy or consent-declined account
    // into an inference-ready one. The server remains the policy authority.
    let accounts;
    try { accounts = await loadAccounts({ force: true }); }
    catch { return { state: 'unknown', text: 'Couldn\'t check account status', detail: '' }; }
    const status = codexAccountStatus(connection.oauthAccount, accounts);
    if (!status.usable) return {
      state: 'error', text: status.label,
      detail: status.state === 'consent'
        ? 'Sign-in is saved, but ChatGPT plan usage is disabled. Enable plan usage or choose a separately billed API key.'
        : 'This saved legacy account is preserved but not used. Sign in again with ChatGPT or import a protected credential file.'
    };
  }
  const query = 'provider=' + encodeURIComponent(connection.id) + (force ? '&_bust=1' : '');
  try {
    const r = await fetchJson('/api/ai/models/live?' + query);
    return connectionHealth(r.status, r.body, connection);
  } catch {
    return { state: 'unknown', text: 'Couldn\'t check', detail: '' };
  }
}

// ---- Models list cache ------------------------------------------------

export async function loadModels(projectDir, { force = false } = {}) {
  const r = await fetchJson('/api/ai/models?projectDir=' + encodeURIComponent(projectDir));
  if (r.status !== 200) return { models: [] };
  return { models: r.body.models || [], projectDir };
}

export function invalidateModelsCache() {
  // No-op (relying entirely on server-side model cache)
}

// ---- Live models cache ------------------------------------------------

export async function fetchLiveModels(provider, { force = false, purpose = '' } = {}) {
  // Convert force to an extra parameter so the server also knows whether to bypass its internal Map cache.
  // `purpose` ('image' | 'transcription') asks the server for that slice of
  // the provider's catalog instead of the chat list; a provider with no
  // separate slice returns its chat list, so the caller can ask on every
  // provider and union the answers.
  const r = await fetchJson('/api/ai/models/live?provider=' + encodeURIComponent(provider)
    + (force ? '&_bust=1' : '')
    + (purpose ? '&purpose=' + encodeURIComponent(purpose) : ''));
  if (r.status !== 200) return { error: r.body, status: r.status, provider };
  const models = Array.isArray(r.body && r.body.models) ? r.body.models : [];
  return { models, cached: r.body.cached, provider };
}

export function invalidateLiveModelsCache(provider) {
  // No-op (relying entirely on server-side model cache)
}

export const SETTINGS_PROVIDERS = [
  // `oauth: true` means the server has an OAuth sign-in flow registered for
  // this provider (see src/index.js → oauth*.register()). ONLY those may show
  // the OAuth auth option; the others use 'apikey' (including keyless CLIs).
  // Offering OAuth for them leads to a 404 at /api/auth/sign-in/<id>. `reserved`
  // implies OAuth-only (no API-key alternative).
  //
  // `signInWith` names the service on a browser sign-in button. Azure has no
  // default URL because its address always contains your own names, so
  // `urlPlaceholder` shows the shape instead of pre-filling text that can't work.
  // The ways to add these providers are in ./providerChoices.js.
  { id: 'openai-compatible', label: 'OpenAI compatible',  defaultBaseUrl: 'https://api.openai.com/v1',                hint: 'Any OpenAI-shaped API, hosted or on your own server. A local server may not need a key.' },
  { id: 'anthropic',         label: 'Anthropic',          defaultBaseUrl: 'https://api.anthropic.com',                hint: 'Paste an Anthropic Console API key. Claude subscriptions cannot be used here.' },
  { id: 'gemini',            label: 'Google Gemini',      defaultBaseUrl: 'https://generativelanguage.googleapis.com', hint: 'Paste an API key from Google AI Studio.' },
  { id: 'codex',             label: 'ChatGPT (Codex)',    defaultBaseUrl: 'https://api.openai.com/v1', oauth: true, reserved: true, signInWith: 'ChatGPT', hint: 'Use your ChatGPT plan through OpenAI’s official sign-in and public API. Plan usage is separate from API billing and must be enabled explicitly.' },
  { id: 'ollama',            label: 'Ollama',             defaultBaseUrl: 'http://127.0.0.1:11434',                   hint: 'An Ollama server you run. No API key needed.' },
  { id: 'openrouter',        label: 'OpenRouter',         defaultBaseUrl: 'https://openrouter.ai/api/v1',             hint: 'One account, many models. Paste an API key, or sign in and OpenRouter creates a key for mouaif.', oauth: true, signInWith: 'OpenRouter' },
  { id: 'github-copilot',    label: 'GitHub Copilot',     disabled: true, hint: 'GitHub Copilot sign-in is disabled. Choose a different provider.' },
  { id: 'azure',             label: 'Azure OpenAI',       urlPlaceholder: 'https://<resource>.openai.azure.com/openai/deployments/<deployment>', hint: 'Enter your deployment URL with your own resource and deployment names, then paste its key.' },
  { id: 'mistral',           label: 'Mistral',            defaultBaseUrl: 'https://api.mistral.ai/v1',                hint: 'Paste an API key from console.mistral.ai.' },
  { id: 'groq',              label: 'Groq',               defaultBaseUrl: 'https://api.groq.com/openai/v1',           hint: 'Paste an API key from console.groq.com.' },
  { id: 'deepseek',          label: 'DeepSeek',           defaultBaseUrl: 'https://api.deepseek.com',                 hint: 'Paste an API key from platform.deepseek.com.' },
  ...CLI_PROVIDERS
];

export function providerDef(id) {
  return SETTINGS_PROVIDERS.find(p => p.id === id) || null;
}

// connectionType(connection) — which SETTINGS_PROVIDERS entry a connection is.
// A connection saved before a type could have several has no `type`, because
// its id is its type.
export function connectionType(connection) {
  return (connection && (connection.type || connection.id)) || '';
}

// providerLabel(id) — how a provider connection reads in a picker: the name the
// user gave it, else its id. Keys, filters and saved selections keep the id.
export function providerLabel(id) {
  const connection = appProviders().find(p => p && p.id === id);
  return (connection && connection.name) || id;
}

// isCliConnection(id) — does this connection run a CLI on the server?
export function isCliConnection(id) {
  return !!cliProvider(connectionType(appProviders().find(p => p && p.id === id)));
}

// ignoresOutputCap(id) — true when a chat's max output tokens never reach this
// connection: mouaif passes none to a CLI, and ChatGPT takes none.
export function ignoresOutputCap(id) {
  return isCliConnection(id) || connectionType(appProviders().find(p => p && p.id === id)) === 'codex';
}

// modelLabel(modelId, providerId) — a CLI's own default is stored as the bare
// ID 'default', which says nothing once its provider is out of sight.
// Saved replies carry no provider, so they get the neutral form.
export function modelLabel(modelId, providerId) {
  if (modelId !== 'default') return modelId;
  if (providerId) return isCliConnection(providerId) ? providerLabel(providerId) + ' default' : modelId;
  return appProviders().some(p => p && isCliConnection(p.id)) ? 'CLI default' : modelId;
}

// modelIdentity(modelId, providerId, separator) — provider and model on one
// line. A CLI default's label already names its provider, so it stands alone.
export function modelIdentity(modelId, providerId, separator = ' / ') {
  const model = modelLabel(modelId, providerId);
  return model !== modelId ? model : [providerLabel(providerId), model].filter(Boolean).join(separator);
}

// authNsForProvider(id) — the *auth* (keyring) namespace a provider connection
// signs in under. It mirrors src/auth.js `AI_TO_AUTH_PROVIDER`; it is
// duplicated here because the web bundle cannot require the server module. The
// two tables are pinned together by scripts/test-provider-namespaces.js, which
// fails if they drift — the previous copy mapped `openai-compatible` but not
// `gemini`, so the provider form looked up `accounts.gemini` while the server
// indexed that account under `google`, and a signed-in Gemini account was
// invisible to the picker.
const PROVIDER_AUTH_NAMESPACE = Object.freeze({
  'openai-compatible': 'openai',
  'gemini': 'google'
});

export function authNsForProvider(id) {
  return PROVIDER_AUTH_NAMESPACE[id] || id;
}

// ---- Model recent (server-side, SQLite) -----------------------------
//
// One app-wide list: the same recent models follow the user across every
// project, because a model id is an app-level resource (its provider
// connection lives in app settings). No `projectDir` is sent.

export async function loadRecentModels() {
  const r = await fetchJson('/api/settings/models/recent');
  if (r.status !== 200) return [];
  return Array.isArray(r.body && r.body.recent) ? r.body.recent : [];
}

export async function touchRecentModel(provider, modelId) {
  if (!provider || !modelId) return;
  await fetchJson('/api/settings/models/recent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, modelId })
  });
}

export async function clearRecentModels() {
  await fetchJson('/api/settings/models/recent', { method: 'DELETE' });
}

// ---- Model pinned (server-side, SQLite) -----------------------------
//
// The app-wide ★ list. The picker paints from its localStorage copy; these
// keep the server's record (which the search_models tool reads) in step.

// loadPinnedModels() -> [{ provider, id, ts }] or null when the read failed
export async function loadPinnedModels() {
  const r = await fetchJson('/api/settings/models/pinned');
  if (r.status !== 200) return null;
  return Array.isArray(r.body && r.body.pinned) ? r.body.pinned : null;
}

export async function setPinnedModel(provider, modelId, pinned) {
  if (!provider || !modelId) return false;
  const r = await fetchJson('/api/settings/models/pinned', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, modelId, pinned: !!pinned })
  });
  return r.status === 200;
}

// mergePinnedModels(models) -> [{ provider, id, ts }] or null on failure
export async function mergePinnedModels(models) {
  const r = await fetchJson('/api/settings/models/pinned/merge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ models })
  });
  if (r.status !== 200) return null;
  return Array.isArray(r.body && r.body.pinned) ? r.body.pinned : null;
}

// ---- Project settings storage (file vs DB) ---------------------------
export async function getProjectStorage(projectDir) {
  if (!projectDir) return { dbBacked: false };
  const r = await fetchJson('/api/settings/project/storage?projectDir=' + encodeURIComponent(projectDir));
  if (r.status !== 200) return { dbBacked: false };
  return { dbBacked: !!r.body.dbBacked };
}
export async function setProjectStorage(projectDir, dbBacked) {
  const r = await fetchJson('/api/settings/project/storage', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir, dbBacked: !!dbBacked })
  });
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  return { dbBacked: !!r.body.dbBacked, project: r.body.project || {}, path: r.body.path || null };
}

// ---- Web preview refresh ----------------------------------------------
// Direct user-facing refresh of the web preview from the full-screen
// viewer. The user can change the capture resolution with `viewport`
// (preset id like 'phone'/'tablet', or a 'WIDTHxHEIGHT' string). Returns
// the native tool result ({ ok, url, title, thumbnail, width, height,
// viewport, ... }) or throws a decoded error on a non-2xx response.
export async function requestWebpreview({ projectDir, chatId, url, viewport, callId }) {
  const body = { projectDir, chatId, url };
  if (viewport) body.viewport = viewport;
  if (callId) body.callId = callId;
  const r = await fetchJson('/api/tools/webpreview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 409 && r.body && r.body.code === 'EAUTH_REQUIRED') {
    const e = new Error(r.body.error || 'Authorization required');
    e.code = 'EAUTH_REQUIRED';
    e.callId = r.body.callId || '';
    throw e;
  }
  if (r.status !== 200) {
    const e = new Error((r.body && r.body.error) || 'HTTP ' + r.status);
    e.code = (r.body && r.body.code) || 'EHTTP';
    throw e;
  }
  return r.body;
}
// ---- Tiny toast helper -----------------------------------------------
export function setStatus(ref, text, state) {
  if (!ref || !ref.current) return;
  ref.current.textContent = text || '';
  if (state) ref.current.dataset.state = state;
  else delete ref.current.dataset.state;
}

// ---- SSE parser -------------------------------------------------------

export function parseSSEFrame(frame) {
  let eventName = 'message';
  const dataLines = [];
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (!dataLines.length) return null;
  return { eventName, data: dataLines.join('\n') };
}

// ---- Shared signals ---------------------------------------------------

export const projectsReload = signal(0);
export const route = signal({ name: 'chats' });

// Active project — the project the user is currently looking at on a
// project-scoped screen. Set when entering a chat, the project picker,
// Settings → Project, or any view that needs to know the project.
// Read by SettingsPrompts and similar project-scoped views. Persisted
// across route changes so navigating to Settings and back keeps the
// context.
export const activeProject = signal({ dir: '', name: '' });

export function setActiveProject(dir, name) {
  activeProject.value = { dir: dir || '', name: name || '' };
}

export function clearActiveProject() {
  activeProject.value = { dir: '', name: '' };
}

// ---- Shared projects (docs/features/share-project.md) -----------------
//
// A project added from another mouaif ("Shared with me") lives on the
// machine that has its folder. Its project-scoped calls go to
// `/s/<share>/api/…` on this mouaif, which forwards them there. Everything
// else — models, providers, dictation, app settings — stays on this mouaif,
// because the mouaif being used supplies the models.
//
// One helper decides, for every call: `shareUrl(url, body)` prefixes a
// project-scoped URL whose project is a shared one. `fetch` is wrapped once
// below so the many `fetch('/api/…')` call sites need no change; the places
// that cannot go through fetch (EventSource) call shareUrl themselves.

export const shareState = signal({ enabled: false, machine: '', incoming: [], outgoing: [], addresses: [], loaded: false });
const sharedByDir = new Map();

// Project-scoped routes, the client-side mirror of the server allowlist in
// src/share-gate.js. Anything not listed is never forwarded.
const SHARE_ROUTE_PREFIXES = [
  '/api/chats', '/api/settings/project', '/api/settings/resolved', '/api/settings/hide-file-content',
  '/api/file', '/api/prompts', '/api/agents', '/api/features', '/api/tools/', '/api/git',
  '/api/mcp/servers', '/api/mcp/call', '/api/actions', '/api/hooks/project', '/events'
];

const rawFetch = typeof window !== 'undefined' && window.fetch ? window.fetch.bind(window) : null;

function isShareRoute(pathname) {
  return SHARE_ROUTE_PREFIXES.some((p) => pathname === p || pathname.startsWith(p.endsWith('/') ? p : p + '/')
    || (p === '/api/file' && (pathname === '/api/files' || pathname === '/api/file-media')));
}

function bodyProjectDir(body) {
  if (typeof body !== 'string' || body.length > 2_000_000 || body.charAt(0) !== '{') return '';
  try { const parsed = JSON.parse(body); return parsed && typeof parsed.projectDir === 'string' ? parsed.projectDir : ''; }
  catch { return ''; }
}

// shareIdFor(dir) — the share id of an added shared project, or ''.
export function shareIdFor(dir) {
  return (dir && sharedByDir.get(dir)) || '';
}

// shareUrl(url, body?, dir?) — `url` itself, or `/s/<share>` + url when it is
// a project-scoped call of a shared project. The project comes from `dir`
// (for the few calls that name a terminal session instead of a project, such
// as the terminal's event stream), the `projectDir` query parameter, or the
// JSON body. A call that names no project stays on this mouaif.
export function shareUrl(url, body, dir) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('/s/') || !sharedByDir.size) return url;
  const q = url.indexOf('?');
  const pathname = q >= 0 ? url.slice(0, q) : url;
  if (!isShareRoute(pathname)) return url;
  let project = dir || '';
  if (!project && q >= 0) project = new URLSearchParams(url.slice(q + 1)).get('projectDir') || '';
  if (!project) project = bodyProjectDir(body);
  const id = shareIdFor(project);
  return id ? '/s/' + id + url : url;
}

let sharesReady = null;
// True when the last load could not read the list (signed out, offline):
// the next project-scoped call tries again, so signing in is enough.
let sharesStale = true;
let sharesLoading = false;
let sharesAsked = 0;
let sharesApplied = 0;
export async function loadShareState() {
  const turn = ++sharesAsked;
  let next = null;
  let status = 0;
  try {
    const r = await (rawFetch || fetch)('/api/share/state');
    status = r.status;
    if (r.status === 200) next = await r.json();
  } catch { /* offline: no shares for now */ }
  // A newer load already answered: this list is older than the one in use.
  if (turn < sharesApplied) return shareState.value;
  sharesApplied = turn;
  // Signed out (401), offline (0) or a server that is failing: try again on the
  // next project call. Any other answer (an older server's 404) means no
  // sharing here.
  const unknown = !next && (status === 0 || status === 429 || status >= 500);
  sharesStale = unknown || status === 401;
  // Not knowing is not the same as having no shares: dropping the list would
  // send a shared project's calls to this mouaif, which does not have it.
  if (unknown && shareState.value.loaded) return shareState.value;
  sharedByDir.clear();
  const s = next || { enabled: false, machine: '', incoming: [], outgoing: [], addresses: [] };
  for (const share of s.incoming || []) {
    if (share.status === 'active') sharedByDir.set(share.projectDir, share.id);
  }
  shareState.value = Object.assign({}, s, { loaded: true });
  return shareState.value;
}

// Wrap fetch once. A project-scoped call waits for the first share list (one
// request at start-up) so a deep link into a shared chat is routed correctly.
if (rawFetch) {
  sharesLoading = true;
  sharesReady = loadShareState().catch(() => null).finally(() => { sharesLoading = false; });
  window.fetch = function shareAwareFetch(input, init) {
    if (typeof input === 'string' && input.startsWith('/api/') && isShareRoute(input.split('?')[0])) {
      if (sharesStale && !sharesLoading) {
        sharesLoading = true;
        sharesReady = loadShareState().catch(() => null).finally(() => { sharesLoading = false; });
      }
      return sharesReady.then(() => rawFetch(shareUrl(input, init && init.body), init));
    }
    return rawFetch(input, init);
  };
}

// whenSharesReady() -> Promise — resolves once the first share list is in, so
// a caller that cannot go through fetch (EventSource) routes a shared
// project's stream correctly.
export function whenSharesReady() {
  return sharesReady ? sharesReady.then(() => undefined, () => undefined) : Promise.resolve();
}

export async function shareApi(method, url, body) {
  const r = await fetchJson(url, body === undefined ? { method } : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (r.status < 200 || r.status >= 300) {
    const e = new Error((r.body && r.body.error) || 'HTTP ' + r.status);
    e.code = r.body && r.body.code;
    e.status = r.status;
    throw e;
  }
  return r.body;
}

// ---- Pairing by number (QR-first) --------------------------------------
//
// Sharing a project no longer asks for an address: the sharing mouaif asks
// for an invite and shows it as a QR code (the nine-digit `number`), the other
// mouaif scans it, reviews the offer and adds it. All three calls are
// app-level (never forwarded through a share), so they go straight to this
// mouaif.

// shareInvite(projectDir, access) -> { number, expiresAt }
// `access` is the level the share will have: 'files' | 'full' (the values the
// share store, and the ones the sheets show).
export function shareInvite(projectDir, access) {
  return shareApi('POST', '/api/share/invite', { projectDir, access });
}

// shareCancelInvite(number) — withdraw an invite that has not been used, so a
// number shown on screen stops working the moment it leaves it.
export async function shareCancelInvite(number) {
  const result = await shareApi('POST', '/api/share/cancel', { number });
  if (result?.ok !== true) throw new Error('Invitation withdrawal was not confirmed.');
  return result;
}

// shareJoin(number) -> { shareId, code } — the incoming pending offer the
// number names. The offer is *reviewed* first: the sheet shows the project,
// its path and what the share allows, and only then accepts with `code`
// (POST /api/share/shares/<shareId>/accept).
export function shareJoin(number) {
  return shareApi('POST', '/api/share/join', { number });
}