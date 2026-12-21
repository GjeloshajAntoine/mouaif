'use strict';

// The per-provider live model list, shared by the two endpoints that need it.
//
// `/api/ai/models/live` (the chat picker's refresh) and
// `/api/ai/transcribe/models` (the Dictate tab) ask the same question of the
// same upstream — "what models does this provider offer right now?" — and an
// hour-long cache keyed by provider + credential hash already existed for the
// first. Dictation needs a *filtered* slice of the same answer, so the fetch
// and the cache moved here rather than being duplicated.
//
// Errors are typed and propagated; callers decide what a failure means.
// `/api/ai/models/live` maps them onto 4xx/5xx statuses, while the dictation
// catalog treats a provider that cannot answer as "no extra models" — one
// unreachable provider must not empty the whole picker.

const { ai, credentialForProvider, baseUrlForProvider, modelCacheKeyFor, MODEL_LIST_CACHE, MODEL_LIST_TTL_MS, MODEL_LIST_TIMEOUT_MS } = require('./server-shared.js');
const { findConnection, providerTypeOf } = require('./providerConnections.js');

// liveModelsFor(provider, opts) -> { models, fetchedAt, cached }
//
// opts.force — bypass the cache (the chat picker's explicit refresh).
//
// opts.purpose — which slice of the provider's catalog to read:
//   'chat'          (default) the list the model picker offers;
//   'transcription' the speech-to-text slice, read through the provider's
//                   `listTranscriptionModels` adapter when it has one
//                   (OpenRouter's /models is sliced by output modality and
//                   defaults to `text`, so none of its 21 speech-to-text
//                   models are in the chat list at all), and otherwise the
//                   chat list, for the caller to filter;
//   'live'          the realtime slice (Gemini rows answering
//                   `bidiGenerateContent`), for the Live voice session; a
//                   provider without one returns no rows;
//   'image'         the image-generation slice, read through the provider's
//                   `listImageModels` adapter when it has one (OpenRouter's
//                   /images/models, and Gemini's /v1beta/models filtered to
//                   the Imagen rows). A provider without a separate slice
//                   returns its chat list, for the caller to filter.
//
// The slices live under different cache keys. They are different upstream
// questions, and answering one with the other is exactly how dictation came
// to offer chat models that /audio/transcriptions rejects — and how the
// image picker came to offer only the eleven chat models that happen to
// report an image modality.
//
// `cached` reports whether the returned list came from the in-memory cache,
// which the HTTP layer echoes to the client; it must reflect the actual hit,
// not merely that no bypass was requested.
//
// Typed errors: `EUNKNOWN_PROVIDER`, `ENO_APIKEY`, `EUNREACHABLE`, `EUPSTREAM`
// (with `.status`), `ETIMEOUT`. The http-server maps them the same way it
// always did.
//
// `provider` is a connection id. The credential, base URL and cache entry belong
// to that connection, and its type picks the adapter that reads the list.
async function liveModelsFor(provider, opts) {
  const type = providerTypeOf(provider);
  if (!provider || !ai.ENDPOINTS[type]) {
    const e = new Error('unknown provider');
    e.code = 'EUNKNOWN_PROVIDER';
    throw e;
  }
  const purpose = opts && ['transcription', 'image', 'live'].includes(opts.purpose) ? opts.purpose : 'chat';

  // Codex access tokens expire independently of the model-list cache. Chat
  // already refreshes them through requireApiKey(), but the picker used to
  // read the stale stored access token directly and fail with HTTP 401 until
  // the user happened to send a chat (or signed in again). Hydrate the same
  // provider connection through the shared auth path before reading it.
  const connection = findConnection(provider);
  if (type !== 'codex') require('./providerPolicy.js').checkProvider(type, connection?.auth);
  // Resolve the complete v2 record, not just its bearer token. This keeps
  // scope/legacy validation in force and lets the cache follow account/client
  // changes as well as token rotation.
  const session = type === 'codex' && connection ? await require('./ai-endpoints.js').codexSession(connection) : null;
  let cred = null;
  if (session) cred = session.credential;
  else {
    try { cred = credentialForProvider(provider); }
    catch { /* the adapter surfaces ENO_APIKEY when a credential is required */ }
  }

  // The configured base URL matters for the openai-compatible family: a
  // connection pointed at a local llama.cpp / LM Studio server must list that
  // server's models, not the hosted OpenAI default. Passed to the adapter and
  // folded into the cache key so switching the connection to a different
  // server cannot serve the previous server's catalog (a keyless local
  // endpoint has no credential to vary the key instead).
  const baseUrl = session ? null : (() => { try { return baseUrlForProvider(provider); } catch { return null; } })();

  // Keyed by provider + credential hash + base URL + slice so rotating a key
  // cannot serve the previous account's list, so two local servers cannot
  // cross over, and so the two slices cannot cross over.
  const cacheKey = modelCacheKeyFor(provider, purpose, session);
  const now = Date.now();
  if (opts && opts.force) MODEL_LIST_CACHE.delete(cacheKey);
  const cached = MODEL_LIST_CACHE.get(cacheKey);
  if (cached && (now - cached.fetchedAt) < MODEL_LIST_TTL_MS) {
    return { models: cached.models, fetchedAt: cached.fetchedAt, cached: true };
  }

  // Bound the call so a slow upstream cannot hang the request.
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, MODEL_LIST_TIMEOUT_MS);
  try {
    // A provider with a separate catalogue answers this slice; every other
    // provider returns null here and the chat list is filtered by the caller
    // instead.
    const sliced = purpose === 'transcription'
    ? await ai.listTranscriptionModels(type, cred || null, ac.signal, baseUrl)
    : purpose === 'image' ? await ai.listImageModels(type, cred || null, ac.signal, baseUrl)
    : purpose === 'live' ? await ai.listLiveModels(type, cred || null, ac.signal, baseUrl)
    : null;
    // A provider with no realtime slice has no live models: falling back to
    // its chat list would offer models the Live API cannot open.
    const models = sliced || (purpose === 'live' ? [] : await ai.listModels(type, cred || null, ac.signal, baseUrl, session?.fetch,
    { connection, providerId: provider }));
    clearTimeout(timer);
    // Discard the late result: the caller already saw the timeout.
    if (timedOut) {
      const e = new Error('Timed out after ' + Math.round(MODEL_LIST_TIMEOUT_MS / 1000) + 's waiting for ' + provider + ' upstream');
      e.code = 'ETIMEOUT';
      e.status = 504;
      throw e;
    }
    const fetchedAt = Date.now();
    MODEL_LIST_CACHE.set(cacheKey, { models, fetchedAt });
    return { models, fetchedAt, cached: false };
  } catch (err) {
    clearTimeout(timer);
    if (timedOut || (err && err.code === 'ETIMEOUT')) {
      const e = new Error('Timed out after ' + Math.round(MODEL_LIST_TIMEOUT_MS / 1000) + 's waiting for ' + provider + ' upstream');
      e.code = 'ETIMEOUT';
      e.status = 504;
      throw e;
    }
    throw err;
  }
}

// liveModelsForMany(providers, opts) -> { list, failures }
//
// Best-effort across providers, for the dictation catalog: a provider that
// cannot answer contributes nothing and is reported in `failures` instead of
// failing the whole request. Rows are tagged with their provider so a caller
// that merges several catalogs can tell them apart.
async function liveModelsForMany(providers, opts) {
  const list = [];
  const failures = [];
  const results = await Promise.all((Array.isArray(providers) ? providers : []).map(async (provider) => {
    try {
      const result = await liveModelsFor(provider, opts);
      return { provider, models: result.models };
    } catch (e) {
      return { provider, error: e };
    }
  }));
  for (const result of results) {
    if (result.error) {
      failures.push({ provider: result.provider, code: result.error.code || 'EUPSTREAM', error: result.error.message || String(result.error) });
      continue;
    }
    for (const m of (result.models || [])) {
      if (!m || !m.id) continue;
      list.push(Object.assign({}, m, { provider: result.provider }));
    }
  }
  return { list, failures };
}

module.exports = { liveModelsFor, liveModelsForMany };
