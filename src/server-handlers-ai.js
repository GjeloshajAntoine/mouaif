'use strict';

// AI proxy REST handlers. Extracted from the original single-file
// http-server.js. Shared helpers + model resolution live in
// src/server-shared.js.

const {
  sendJSON,
  readJsonOr400,
  resolveModel,
  credentialForProvider,
  baseUrlForProvider,
  settings,
  projects,
  ai,
  auth,
  chatgptCredentials
} = require('./server-shared.js');
const modelList = require('./modelList.js');
const providerCredit = require('./providerCredit.js');
const { connectionType, findConnection, listConnections, providerTypeOf } = require('./providerConnections.js');

// Find the preserved legacy ChatGPT device-flow row that can still read the
// plan's rate-limit windows. The official Sign in with ChatGPT token is
// rejected by that route, and a connection's own oauthAccount may name the
// official registration, so this looks for a legacy row directly: the
// connection's account first, then any saved Codex account whose row is legacy.
function legacyCodexAccount(connection) {
  const candidates = [];
  if (connection && typeof connection.oauthAccount === 'string' && connection.oauthAccount) {
    candidates.push(connection.oauthAccount);
  }
  try {
    for (const account of (auth.listAccounts().codex || [])) {
      if (!candidates.includes(account)) candidates.push(account);
    }
  } catch { /* a missing account index simply yields no candidate */ }
  for (const account of candidates) {
    try {
      const blob = auth.getToken('codex', account);
      const session = blob ? chatgptCredentials.legacySessionOf(blob) : null;
      if (session) return { account, session };
    } catch { /* unreadable rows are skipped */ }
  }
  return null;
}

// GET /api/ai/provider-credit for a Codex connection.
//
// There is no money balance: the chip shows the ChatGPT plan's used share of
// its rate-limit windows, read from chatgpt.com/backend-api/wham/usage with
// the preserved legacy session. Without one (no legacy sign-in on this host),
// nothing is guessed — the chip falls back to a plain link to ChatGPT's own
// Usage page for an official account with the plan grant, and is hidden
// otherwise. The legacy session is renewed transparently when it has expired.
async function codexProviderCredit(res, provider) {
  const connection = findConnection(provider);
  const legacy = legacyCodexAccount(connection);
  if (legacy) {
    let session = legacy.session;
    let refreshed = false;
    try {
      session = await chatgptCredentials.refreshLegacySession(legacy.account, {
        fetchImpl: globalThis.fetch, authImpl: auth, settingsImpl: settings
      });
      refreshed = true;
    } catch { /* a failed renewal falls through to the stored token below */ }
    // A renewal that failed on a session already past its expiry leaves
    // nothing worth asking the plan route with: skip the request rather than
    // sending a token the upstream will only reject.
    const expired = typeof session.expiresAt === 'number' && session.expiresAt <= Date.now();
    if (refreshed || !expired) {
      const result = await providerCredit.lookupBalance({
        provider: 'codex', legacySession: { token: session.accessToken, workspace: session.workspace }
      });
      if (result.ok) {
        const okBody = { provider, supported: true, label: result.label || 'Codex' };
        if (typeof result.value === 'string' && result.value) okBody.value = result.value;
        return sendJSON(res, 200, okBody);
      }
      if (result.code === 'EUNREACHABLE') {
        return sendJSON(res, 503, { provider, supported: true, error: 'Provider unreachable', code: 'EUNREACHABLE' });
      }
    }
  }
  // Nothing readable: no legacy session, or the plan route rejected it. No
  // number is invented and no link chip stands in for one — the chat head
  // simply shows Context and Total.
  return sendJSON(res, 200, { provider, supported: false });
}

async function handleAI(req, res, parsed) {
  const urlPath = parsed.pathname;
  const method = req.method;

  // GET /api/ai/models?projectDir=<abs>  -> list models visible to this project
  if (urlPath === '/api/ai/models' && method === 'GET') {
    const projectDir = typeof parsed.query.projectDir === 'string' ? parsed.query.projectDir : '';
    const resolved = settings.getResolved(projectDir || null);
    const models = (resolved.models || []).map(m => {
      const rec = {
        id: m.id, provider: m.provider, label: m.label, auth: m.auth || 'apikey'
      };
      // Thinking options come from the provider when it reports them
      // (per-model on live lists, provider-level otherwise); a
      // user-set model.thinking always wins.
      const def = ai.ENDPOINTS[providerTypeOf(m.provider)];
      const thinking = m.thinking || (def && def.thinkingDescriptor) || null;
      if (thinking) rec.thinking = thinking;
      return rec;
    });
    return sendJSON(res, 200, { models, providers: Object.keys(ai.ENDPOINTS) });
  }

  // GET /api/ai/models/live?provider=<id>  -> { models, fetchedAt, cached }
  // Live model list fetched from the upstream /models endpoint
  // (OpenAI-shaped), Gemini's /v1beta/models, Ollama's /api/tags, or
  // the curated Copilot catalog. Results are cached per-provider in
  // memory for an hour so opening many chats does not re-hit the
  // upstream. The chat UI calls this from the refresh button next to
  // the model <select>.
  //
  // The fetch + cache live in src/modelList.js, because the dictation
  // catalog needs the same answer filtered differently. `_bust=1` forces a
  // reload (the picker's explicit refresh).
  if (urlPath === '/api/ai/models/live' && method === 'GET') {
    const provider = typeof parsed.query.provider === 'string' ? parsed.query.provider : '';
    if (!provider || !ai.ENDPOINTS[providerTypeOf(provider)]) {
      return sendJSON(res, 400, { error: 'unknown provider', provider });
    }
    // `purpose` selects which slice of the provider's catalog to read:
    // `chat` (default), `transcription`, or `image`. A provider without a
    // separate slice returns its chat list, so a caller can safely ask for
    // the image slice on every provider and union the results — which is
    // what the agent editor's model picker does so an image model reaches
    // it even though the chat list never carries one.
    const purposeRaw = typeof parsed.query.purpose === 'string' ? parsed.query.purpose : '';
    const purpose = (purposeRaw === 'image' || purposeRaw === 'transcription') ? purposeRaw : undefined;
    try {
    const result = await modelList.liveModelsFor(provider, { force: !!parsed.query._bust, purpose });
    return sendJSON(res, 200, { models: result.models, fetchedAt: result.fetchedAt, cached: result.cached });
    } catch (err) {
      // Map typed error codes to HTTP statuses. 502 is reserved for
      // "upstream answered with a non-2xx" (EUPSTREAM) — anything
      // that isn't a recognized failure shape falls through to a
      // generic 502 so a regression in the adapter still surfaces
      // somewhere observable. Distinct failure modes get distinct
      // statuses so the chat UI can show a useful next step.
      const code = err && err.code;
      let status;
      if (code === 'EPROVIDER_DISABLED') status = 410;
      else if (code === 'ENO_LIST') status = 400;
      else if (code === 'ENO_APIKEY') status = 400;
      else if (code === 'ENOAUTH') status = 409;
      else if (code === 'EINVALID_CREDENTIAL') status = 422;
      else if (code === 'EUNREACHABLE') status = 503;
      else if (code === 'ETIMEOUT') status = 504;
      else if (code === 'EUPSTREAM' && typeof err.status === 'number') status = err.status;
      else                            status = 502;
      const body = { error: String((err && err.message) || err), code: code || 'ELIVE', provider };
      if (code === 'EUPSTREAM' && typeof err.status === 'number') body.upstreamStatus = err.status;
      return sendJSON(res, status, body);
    }
  }

  // GET /api/ai/provider-credit?provider=<id> -> { supported, remaining? , label?, value? }
  // Provider-specific account balance lookup. OpenRouter exposes a simple
  // key-scoped credits endpoint; DeepSeek answers its own /user/balance;
  // Mistral's Admin API answers /v1/admin/spend-limit (Admin key only); Codex
  // has no money balance at all and reports its ChatGPT plan's rate-limit
  // windows instead, as an already-formatted `value` plus a `subscription`
  // detail block, read with the preserved legacy ChatGPT session (the official
  // Sign in with ChatGPT token is rejected by that route); and OpenAI
  // compatible reaches the OpenAI dashboard billing routes — credit grants
  // first, then the subscription limit minus usage — in src/providerCredit.js.
  // Groq publishes no balance API, so it reports { supported: false } rather
  // than firing a request that can only 404. Every other provider does the
  // same, so the chat head hides the pill instead of showing a guessed number.
  if (urlPath === '/api/ai/provider-credit' && method === 'GET') {
    const provider = typeof parsed.query.provider === 'string' ? parsed.query.provider : '';
    const type = providerTypeOf(provider);
    const balances = providerCredit.supportsBalance(type);
    if (type === 'codex') {
      return codexProviderCredit(res, provider);
    }
    if (type !== 'openrouter' && !balances) {
      return sendJSON(res, 200, { provider, supported: false });
    }
    let cred;
    const baseUrl = baseUrlForProvider(provider) || ai.ENDPOINTS[type].baseUrl;
    try { cred = credentialForProvider(provider); }
    catch (e) { return sendJSON(res, 400, { provider, supported: true, error: e.message, code: e.code || 'ENO_APIKEY' }); }
    if (!cred) {
      // A local OpenAI-shaped server needs no key at all, so it simply has no
      // account balance to report rather than being an error.
      if (balances) return sendJSON(res, 200, { provider, supported: false });
      return sendJSON(res, 400, { provider, supported: true, error: 'OpenRouter API key required', code: 'ENO_APIKEY' });
    }
    if (balances) {
      const result = await providerCredit.lookupBalance({ provider: type, baseUrl, cred });
      if (!result.ok) {
        if (result.code === 'EUNREACHABLE') {
          return sendJSON(res, 503, { provider, supported: true, error: 'Provider unreachable', code: 'EUNREACHABLE' });
        }
        // A provider that answers but reports no account balance (a local
        // server, or a key with no billing scope) is not an error the UI can
        // act on — report it as "no balance pill" instead of a failure.
        return sendJSON(res, 200, { provider, supported: false });
      }
      const okBody = { provider, supported: true, label: result.label || 'Balance' };
      if (isFinite(result.totalCredits)) okBody.totalCredits = result.totalCredits;
      if (isFinite(result.totalUsage)) okBody.totalUsage = result.totalUsage;
      if (typeof result.remaining === 'number') okBody.remaining = result.remaining;
      return sendJSON(res, 200, okBody);
    }
    let r;
    try {
      r = await fetch(ai.ENDPOINTS.openrouter.baseUrl + '/credits', {
        headers: { ...ai.ENDPOINTS.openrouter.authHeader(cred), ...ai.ENDPOINTS.openrouter.staticHeaders }
      });
    } catch (e) {
      return sendJSON(res, 503, { provider, supported: true, error: 'OpenRouter unreachable', code: 'EUNREACHABLE' });
    }
    if (!r.ok) return sendJSON(res, r.status, { provider, supported: true, error: 'OpenRouter returned ' + r.status, code: 'EUPSTREAM' });
    const body = await r.json().catch(() => ({}));
    const data = body && body.data ? body.data : body;
    const totalCredits = Number(data && (data.total_credits ?? data.totalCredits ?? data.credits));
    const totalUsage = Number(data && (data.total_usage ?? data.totalUsage ?? data.usage));
    const remaining = Number(data && (data.remaining_credits ?? data.remainingCredits ?? data.remaining));
    const value = isFinite(remaining) ? remaining : (isFinite(totalCredits) && isFinite(totalUsage) ? totalCredits - totalUsage : NaN);
    if (!isFinite(value)) return sendJSON(res, 502, { provider, supported: true, error: 'OpenRouter credit response missing totals', code: 'EBAD_CREDITS' });
    return sendJSON(res, 200, { provider, supported: true, label: 'Balance', remaining: value, totalCredits: isFinite(totalCredits) ? totalCredits : undefined, totalUsage: isFinite(totalUsage) ? totalUsage : undefined });
  }

  // GET /api/ai/models/providers -> { providers: [{ id, type, name? }] }
  // The chat uses this when a project has no model records yet. Returning
  // every configured connection avoids the old "first provider wins"
  // fallback, which silently queried OpenAI when the user wanted OpenRouter.
  if (urlPath === '/api/ai/models/providers' && method === 'GET') {
    const providers = listConnections()
      .filter((p) => typeof p.id === 'string' && ai.ENDPOINTS[connectionType(p)])
      .map((p) => {
        const row = { id: p.id, type: connectionType(p) };
        if (p.name) row.name = p.name;
        return row;
      });
    return sendJSON(res, 200, { providers });
  }

  // GET /api/ai/models-all  -> { ids: [..] }
  // Union of every model id the user has configured across every
  // registered project + the app-level models list. Used by the
  // SettingsPricing view to surface "the ids you might want to
  // price" without forcing the user to remember project paths.
  if (urlPath === '/api/ai/models-all' && method === 'GET') {
    const ids = new Set();
    // App-level models (legacy / inline pricing tests)
    const app = settings.getApp();
    if (Array.isArray(app.models)) {
      for (const m of app.models) if (m && m.id) ids.add(m.id);
    }
    // Project-level models. Each registered project has its own
    // .mouaif.json; the registry is the source of truth for which
    // projects still exist on disk.
    const registered = projects.listProjects();
    for (const p of registered) {
      if (!p || !p.path) continue;
      try {
        const projSettings = settings.getProject(p.path);
        if (Array.isArray(projSettings.models)) {
          for (const m of projSettings.models) if (m && m.id) ids.add(m.id);
        }
      } catch { /* unreadable project file — skip */ }
    }
    return sendJSON(res, 200, { ids: Array.from(ids).sort() });
  }

  // POST /api/ai/test  body: { modelId, projectDir? }  -> { ok, error? }
  // Lightweight connectivity test: sends a single "hi" message and
  // checks whether the upstream returns a typed error or a 200 SSE
  // stream. Aborts after 10 s so the user never waits long.
  if (urlPath === '/api/ai/test' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;

    let model;
    try { model = resolveModel(body.modelId, body.projectDir); }
    catch (e) { return sendJSON(res, 400, { error: e.message, code: e.code }); }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 10000);
    try {
      const result = await ai.streamChat({
        model,
        messages: [{ role: 'user', content: 'Hi' }],
        signal: controller.signal,
        onEvent: () => {} // discard events, we only care about ok/error
      });
      clearTimeout(timer);
      if (result.ok) return sendJSON(res, 200, { ok: true });
      if (timedOut && result.error && result.error.code === 'EABORTED') {
        return sendJSON(res, 200, { ok: false, error: 'timed out after 10 s', code: 'ETIMEDOUT' });
      }
      return sendJSON(res, 200, { ok: false, error: (result.error && result.error.message) || 'upstream error' });
    } catch (e) {
      clearTimeout(timer);
      const code = e.code || 'ETEST';
      if (timedOut || code === 'EABORTED') {
        return sendJSON(res, 200, { ok: false, error: 'timed out after 10 s', code: 'ETIMEDOUT' });
      }
      return sendJSON(res, 200, { ok: false, error: e.message, code });
    }
  }

  // POST /api/ai/chat  body: { modelId, providerId?, messages, projectDir? }  -> SSE stream
  // `providerId` pins the model id to one provider connection: the same id can
  // exist under several providers, and without it resolution picks the first
  // project model with that id (surface-level callers such as the Inspector
  // pass the provider they picked the model from).
  if (urlPath === '/api/ai/chat' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;

    let model;
    try { model = resolveModel(body.modelId, body.projectDir, body.providerId); }
    catch (e) { return sendJSON(res, 400, { error: e.message, code: e.code }); }

    // Open SSE.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    // Initial comment so the client sees headers immediately.
    res.write(': connected\n\n');

    const controller = new AbortController();
    req.on('close', () => { try { controller.abort(); } catch { /* ignore */ } });

    function emit(name, data) {
      try {
        res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
      } catch { /* socket already closed */ }
    }

    const result = await ai.streamChat({
      model,
      messages: body.messages || [],
      signal: controller.signal,
      onEvent: (name, data) => emit(name, data)
    });

    if (!result.ok) {
      emit('error', Object.assign({ code: result.error.code || 'EUPSTREAM' }, result.error));
    }
    res.end();
    return;
  }

  return sendJSON(res, 404, { error: 'Not found', scope: 'ai' });
}

module.exports = { handleAI };
