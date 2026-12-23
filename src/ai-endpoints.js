'use strict';

// Provider registry + request builders + event parsers for the AI client.
//
// Implements docs/decisions.md section 10: server-side proxy with SSE
// streaming for the configured providers. The mobile UI never holds an
// API key — it POSTs to /api/ai/chat and reads the SSE stream back.
//
// This module owns the provider definitions (ENDPOINTS), the model-list
// adapters (listModels / listTranscriptionModels / listImageModels), the request builders
// (BUILDERS), and the event parsers (PARSERS). The multi-turn streaming loop
// lives in src/ai-stream.js; the public facade is src/ai.js.
//
// Adding a provider is a localized change: an ENDPOINTS entry here, a
// BUILDERS + PARSERS entry at the bottom, and (if the auth shape
// differs) an entry in src/auth.js.

const crypto = require('node:crypto');
const { joinUrl, firstStringField } = require('./util.js');
const codex = require('./ai-codex.js');
const cli = require('./ai-cli.js');
const { checkProvider } = require('./providerPolicy.js');
const { providers, PRIORITIES } = require('./registry');

// openAIShapedListModels(def, cred, signal) — shared fetch + error
// mapping for the OpenAI-shaped /models adapters (openai-compatible,
// openrouter, azure, mistral, groq, deepseek), which previously each
// carried an identical copy of this scaffold. `def`:
//   name            provider key (for typed errors)
//   url             the /models endpoint
//   authHeader(cred) header builder (same shape as ENDPOINTS entries)
//   thinkingFor     model -> { kind } mapper for parseOpenAIShapedModels
//   requireCred     true -> 401/403 with no cred is a typed ENO_APIKEY
//                   (openai-compatible, azure, mistral, groq, deepseek);
//                   false -> unauthenticated list works (openrouter)
//   labelFor        optional upstream row -> name shown for it
//   keep            optional upstream row -> boolean; drops rows of this slice
//   extra           optional fields every kept row gets
async function openAIShapedListModels(def, cred, signal) {
  let r;
  try {
    r = await fetch(def.url, { headers: cred ? def.authHeader(cred) : {}, signal });
  } catch (e) { throw unreachableError(def.name, e); }
  if (def.requireCred !== false && (r.status === 401 || r.status === 403)) {
    if (!cred) throw noApiKeyError(def.name);
    throw httpError(r);
  }
  if (!r.ok) throw httpError(r);
  const body = await r.json();
  const rows = def.keep && Array.isArray(body?.data) ? { ...body, data: body.data.filter((m) => m && def.keep(m)) } : body;
  const models = parseOpenAIShapedModels(rows, def.thinkingFor, def.labelFor);
  return def.extra ? models.map((m) => ({ ...m, ...def.extra })) : models;
}

// ---- Provider endpoints ------------------------------------------------

// catalogUrl(provider, baseUrl, path) — a catalog request goes where the chat
// goes: to the connection's own base URL when it has one. Asking the public
// service instead would hand it the key of a private gateway.
function catalogUrl(provider, baseUrl, path) {
  return (String(baseUrl || '').trim() || ENDPOINTS[provider].baseUrl).replace(/\/+$/, '') + path;
}

// geminiModelsUrl(baseUrl) — the Gemini catalog endpoint for a connection.
// The models list is a fixed path under the API root, so a connection pointed
// at a proxy or a regional host lists *that* host's catalog. Falls back to the
// shipped public base when the connection carries none.
// geminiBase(model) — the API root a Gemini request goes to. The connection's
// configured base URL wins (a proxy, gateway, or regional host), matching the
// Anthropic and Ollama builders and the dictation path in src/transcribe.js,
// which already honored model.baseUrl. The catalogue adapter reads the same
// value, so list and chat can no longer disagree about the host.
function geminiBase(model) {
  const raw = String((model && model.baseUrl) || '').trim();
  return raw || ENDPOINTS.gemini.baseUrl;
}

function geminiModelsUrl(baseUrl) {
  return (baseUrl || ENDPOINTS.gemini.baseUrl).replace(/\/+$/, '') + '/v1beta/models?pageSize=200';
}

// Share header auth across all slices. Never log keys in URLs or forward
// the custom credential header to a redirect target.
async function geminiCatalog(cred, signal, baseUrl, slice) {
  const headers = cred ? ENDPOINTS.gemini.authHeader(cred) : {};
  let r;
  try { r = await fetch(geminiModelsUrl(baseUrl), { headers, signal, redirect: 'error' }); }
  catch (e) { throw unreachableError('gemini', e); }
  if (!cred && (r.status === 401 || r.status === 403)) throw noApiKeyError('gemini');
  if (!r.ok) throw httpError(r);
  return parseGeminiModels(await r.json(), { slice });
}

// azureModelsUrl(baseUrl) — the Azure deployment catalog. Azure's base URL is
// the *deployment* URL (`https://<res>.openai.azure.com/openai/deployments/…`)
// while the catalog is served from the resource root (`/openai/models`), so
// only the origin is kept. An unset base URL leaves nothing to derive from:
// Azure has no public default resource, so we surface a typed EBADINPUT rather
// than fetch a relative path (which throws a bare TypeError in fetch()).
function azureModelsUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  let origin = '';
  try { origin = new URL(raw).origin; } catch { origin = ''; }
  if (!origin) {
    const e = new Error('Azure OpenAI needs the resource base URL (https://<resource>.openai.azure.com/openai/deployments/<deployment>) before its model list can be read.');
    e.code = 'EBADINPUT';
    throw e;
  }
  return origin + '/openai/models?api-version=' + encodeURIComponent(ENDPOINTS.azure.apiVersion);
}

const ENDPOINTS = {
  ...cli.endpoints,
  'codex': codex.endpoint,
  'openai-compatible': {
    baseUrl: 'https://api.openai.com/v1',
    chatPath: '/chat/completions',
    authHeader: (apiKey) => ({ 'Authorization': 'Bearer ' + apiKey }),
    // A keyless connection is valid for a local OpenAI-shaped server —
    // llama.cpp's `llama-server` (http://127.0.0.1:8080/v1) or LM Studio —
    // where there is no credential to send. `keyOptional` tells
    // requireApiKey() to accept a model with no apiKey and buildOpenAIRequest()
    // to omit the Authorization header entirely (an empty
    // `Authorization: Bearer undefined` is rejected by some local servers).
    // Hosted endpoints are unaffected: a 401 with no key still surfaces as a
    // typed ENO_APIKEY from the model list.
    keyOptional: true,
    // GET {baseUrl}/models — OpenAI-shaped. The URL is resolved from the
    // connection's configured base URL (passed in by the caller) so a local
    // llama.cpp / LM Studio server lists *its* models instead of the hosted
    // OpenAI default. Falls back to the conventional OpenAI endpoint.
    listModels: async (cred, signal, baseUrl) => openAIShapedListModels({
      name: 'openai-compatible',
      url: (baseUrl || ENDPOINTS['openai-compatible'].baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/models',
      authHeader: ENDPOINTS['openai-compatible'].authHeader,
      thinkingFor: (m) => thinkingForOpenAIModel(m.id)
    }, cred, signal)
  },
  'anthropic': {
    baseUrl: 'https://api.anthropic.com',
    chatPath: '/v1/messages',
    anthropicVersion: '2023-06-01',
    // A curated catalog, so an Anthropic-compatible proxy without a models
    // endpoint works too. Keep it to the models that are active on
    // https://platform.claude.com/docs/en/about-claude/model-deprecations:
    // a request to a retired one fails with a 404.
    // Each entry's thinking descriptor follows the model: effort levels
    // for adaptive-thinking models, a token budget for the older ones.
    listModels: async () => parseCuratedModels(ANTHROPIC_MODEL_CATALOG, anthropicThinkingFor),
    authHeader: (cred, model) => {
    checkProvider('anthropic', model?.auth);
    return { 'x-api-key': cred, 'anthropic-version': '2023-06-01' };
    }
  },
  'gemini': {
    // Gemini uses a per-model action path; see buildRequest.
    baseUrl: 'https://generativelanguage.googleapis.com',
    authHeader: (apiKey) => ({ 'x-goog-api-key': apiKey }),
    listModels: (cred, signal, baseUrl) => geminiCatalog(cred, signal, baseUrl),
    // The same /v1beta/models response, read through the image slice: it keeps
    // the `predict`-only Imagen rows the chat list drops, so the agent
    // editor's model picker can offer them. There is no separate Gemini image
    // endpoint — the catalogue is one list, filtered by generation method.
    listImageModels: (cred, signal, baseUrl) => geminiCatalog(cred, signal, baseUrl, 'image'),
    // The realtime slice: the same /v1beta/models response, read for the rows
    // that answer `bidiGenerateContent` — the models a Live voice session can
    // open (docs/features/live-voice.md).
    listLiveModels: (cred, signal, baseUrl) => geminiCatalog(cred, signal, baseUrl, 'live')
  },
  'ollama': {
    baseUrl: 'http://127.0.0.1:11434',
    chatPath: '/api/chat',
    // No auth header. Ollama streams NDJSON, not SSE — we adapt below.
    authHeader: () => ({}),
    streamFormat: 'ndjson',
    // GET /api/tags — Ollama's local catalog (no auth). When the local
    // server is not running, fetch() throws TypeError("fetch failed")
    // (Node 18+ collapses ECONNREFUSED / ENOTFOUND into a generic
    // failure). Surface that as EUNREACHABLE so the HTTP layer can
    // return 503 "service unavailable" instead of a misleading 502
    // "bad gateway".
    //
    // The connection's configured base URL is honored (same rule as
    // buildOllamaRequest below): a connection pointed at a remote Ollama
    // host must list *that* server's models, not the loopback default's.
    // Hard-coding the default here made the picker offer localhost's
    // catalog while the chat went to the configured host.
    listModels: async (cred, signal, baseUrl) => {
      const url = (baseUrl || ENDPOINTS.ollama.baseUrl).replace(/\/+$/, '') + '/api/tags';
      let r;
      try { r = await fetch(url, { signal }); }
      catch (e) { throw unreachableError('ollama', e); }
      if (!r.ok) throw httpError(r);
      const body = await r.json();
      return parseOllamaModels(body);
    },
    // Ollama exposes reasoning as a boolean `think` flag on the chat
    // request for thinking-capable models (deepseek-r1, qwq, gpt-oss).
    thinkingDescriptor: { kind: 'toggle' }
  },
  'github-copilot': {
    // The base URL points at the Copilot API. Calls require a
    // short-lived Copilot token that is derived per-request from the
    // GitHub OAuth token stored in the keychain. The exchange is
    // performed by oauth-github-copilot.js and the resolved token
    // lands on model.__accessToken (replacing the GitHub token that
    // requireApiKey wrote there). The auth header is identical to
    // the openai-compatible path: a plain Bearer credential.
    baseUrl: 'https://api.githubcopilot.com',
    chatPath: '/chat/completions',
    authHeader: (cred) => ({ 'Authorization': 'Bearer ' + cred }),
    // Copilot does not expose a public list-models endpoint. Return
    // a small curated list of the model ids the Copilot API actually
    // serves today. Kept in sync with the public Copilot docs; the
    // `contextWindow` field is the upstream maximum. Thinking support
    // is limited to effort levels: the Chat Completions adapter has
    // no native Claude or Gemini budget field.
    // With a signed-in GitHub token the live <api>/models list is used (it
    // reflects the account's plan and org policy); without one, or if that
    // call fails, the curated catalog below keeps the picker usable.
    listModels: async (cred, signal) => {
      const thinkingFor = (m) => {
        const id = String(m.id || '');
        if (/^(gpt-5|o\d)/.test(id)) return { kind: 'levels', levels: OPENAI_THINKING_LEVELS.slice() };
        return undefined;
      };
      if (cred) {
        try {
          const live = await listCopilotModels(cred, signal);
          if (live && live.length) {
            const curated = new Map(COPILOT_MODEL_CATALOG.map((m) => [m.id, m]));
            return parseCuratedModels(live.map((m) => Object.assign({ contextWindow: (curated.get(m.id) || {}).contextWindow }, m)), thinkingFor);
          }
        } catch { /* fall back to the curated catalog */ }
      }
      return parseCuratedModels(COPILOT_MODEL_CATALOG, thinkingFor);
    },
    staticHeaders: { 'User-Agent': 'mouaif/' + require('../package.json').version }
  },
  // OpenRouter: OpenAI-shaped chat completions at
  // https://openrouter.ai/api/v1/chat/completions. API-key only
  // (OpenRouter does not expose an OAuth flow); the key lives in
  // the standard OpenAI keyring namespace so users do not have to
  // juggle a second credential store. Per OpenRouter's docs, every
  // request should carry an `HTTP-Referer` and `X-OpenRouter-Title`
  // header so the app shows up correctly on the public leaderboard.
  // The X-OpenRouter-Title is resolved at request time from
  // app.openRouter.appName; the shipped defaults are the floor
  // (mouaif is the only client that makes these calls).
  'openrouter': {
    baseUrl: 'https://openrouter.ai/api/v1',
    chatPath: '/chat/completions',
    authHeader: (cred) => ({ 'Authorization': 'Bearer ' + cred }),
    // GET /api/v1/models — OpenAI-shaped. OpenRouter allows the public
    // list unauthenticated, so missing cred is fine here; upstream
    // errors are surfaced as EUPSTREAM with the upstream status, and
    // a network failure is EUNREACHABLE (handled like the others).
    listModels: async (cred, signal, baseUrl) => openAIShapedListModels({
name: 'openrouter',
url: catalogUrl('openrouter', baseUrl, '/models'),
authHeader: ENDPOINTS.openrouter.authHeader,
thinkingFor: thinkingForOpenRouterModel,
requireCred: false
}, cred, signal),
// POST {baseUrl}/audio/transcriptions takes only the *speech-to-text*
// models, and they are not in the list above. /models is sliced by
// output modality and defaults to `output_modalities=text`, so the 21
// transcription models (`openai/whisper-1`, `openai/gpt-4o-transcribe`,
// `google/chirp-3`, `mistralai/voxtral-mini-transcribe`, …) are absent
// from the chat catalog — asking for one of the chat models it *does*
// carry (an audio-input chat row such as `openai/gpt-audio`) answers
// `400 Model openai/gpt-audio does not exist`. The dictation catalog
// therefore reads this slice instead of filtering the chat one.
listTranscriptionModels: async (cred, signal, baseUrl) => openAIShapedListModels({
name: 'openrouter',
url: catalogUrl('openrouter', baseUrl, '/models?output_modalities=transcription'),
authHeader: ENDPOINTS.openrouter.authHeader,
thinkingFor: thinkingForOpenRouterModel,
requireCred: false
}, cred, signal),
// GET {baseUrl}/images/models — OpenRouter's *image* catalogue, and the
// same story as the transcription slice above, one product further out:
// /models defaults to `output_modalities=text`, so most of the 52 image
// models are simply not in the chat list at all (`openai/gpt-image-2`,
// `black-forest-labs/flux.2-max`, the whole Recraft/Seedream/Krea families).
// This slice lets the agent editor's model picker offer an image model so a
// subagent can be pinned to one. Unauthenticated like /models (its docs
// call it anonymously too).
listImageModels: async (cred, signal, baseUrl) => openAIShapedListModels({
name: 'openrouter',
url: catalogUrl('openrouter', baseUrl, '/images/models'),
authHeader: ENDPOINTS.openrouter.authHeader,
thinkingFor: thinkingForOpenRouterModel,
requireCred: false
}, cred, signal),
staticHeaders: {
      'HTTP-Referer': 'https://mouaif.local',
      // The current OpenRouter API uses `X-OpenRouter-Title` as the
      // canonical attribution header. The earlier `X-Title` alias is
      // still accepted for back-compat but is silently dropped on
      // newer versions of the SSO/leaderboard path, so it is no
      // longer the primary signal. We send BOTH names so older and
      // newer OpenRouter releases both attribute the request
      // correctly. The values are placeholders; the real ones are
      // resolved at request time from app.openRouter.appName via
      // resolveOpenRouterStaticHeaders(). The shipped 'mouaif' is
      // the fallback when the user has not configured one.
      'X-OpenRouter-Title': 'mouaif',
      'X-Title': 'mouaif'
    }
  },
  // Azure OpenAI: OpenAI-shaped chat completions at
  // https://<resource>.openai.azure.com/openai/deployments/<deployment>/
  // chat/completions?api-version=<version>. The resource name is the
  // first path segment of the base URL; the deployment name is the
  // model id (a custom deployment, not a raw model name). This is the
  // standard OpenAI SDK request shape with `api-version` as a query
  // parameter — no Azure-specific headers — so the openai-compatible
  // builder and parser apply unchanged. The API key goes in the
  // standard `api-key` header (the SDK does this too; Azure rejects
  // `Authorization: Bearer` unless you use Entra ID instead).
  'azure': {
    baseUrl: '',
    chatPath: '/chat/completions',
    authHeader: (cred) => ({ 'api-key': cred }),
    // GET {resource}/openai/models?api-version=<version> — OpenAI-shaped.
    // Azure requires an `api-version` query param on every call and
    // a valid deployment key, so the missing-cred path surfaces as
    // ENO_APIKEY.
    //
    // The catalog lives at the *resource* root, while the connection's base
    // URL is the deployment URL (`.../openai/deployments/<deployment>`), so
    // the resource origin is derived from it. ENDPOINTS.azure.baseUrl is the
    // empty string — Azure has no public default resource — and the previous
    // hard-coded join therefore produced a relative `/openai/models` URL that
    // fetch() rejects outright, so the live catalog could never answer.
    listModels: async (cred, signal, baseUrl) => openAIShapedListModels({
      name: 'azure',
      url: azureModelsUrl(baseUrl),
      authHeader: ENDPOINTS.azure.authHeader,
      thinkingFor: (mm) => thinkingForOpenAIModel(mm.id)
    }, cred, signal),
    // Every Azure request must carry an api-version query parameter.
    // model.apiVersion is user-settable (provider form); the builder
    // appends it unless the caller already set one.
    apiVersion: '2024-10-21'
  },
  // Mistral: OpenAI-shaped chat completions at
  // https://api.mistral.ai/v1/chat/completions with a Bearer key.
  // The model catalog (GET /v1/models) is OpenAI-shaped, so the
  // openai-compatible builder and parser apply unchanged.
  'mistral': {
    baseUrl: 'https://api.mistral.ai/v1',
    chatPath: '/chat/completions',
    authHeader: (cred) => ({ 'Authorization': 'Bearer ' + cred }),
    // The connection's configured base URL wins, so a gateway, proxy, or
    // regional host lists its own catalog — the same rule buildOpenAIRequest
    // applies to chat. Hard-coding the public endpoint here made the picker
    // offer api.mistral.ai's models while the chat went to the configured one.
    listModels: async (cred, signal, baseUrl) => openAIShapedListModels({
      name: 'mistral',
      url: catalogUrl('mistral', baseUrl, '/models'),
      authHeader: ENDPOINTS.mistral.authHeader,
      // Mistral lists every product together and says which rows can chat. The
      // others (embeddings, OCR, moderation, speech) only fail in a chat. A
      // gateway that reports no capabilities keeps all its rows.
      keep: (m) => m.capabilities?.completion_chat !== false,
      labelFor: labelForMistralModel,
      thinkingFor: thinkingForMistralModel
      }, cred, signal),
      // The speech-to-text rows of the same list, for dictation. The realtime
      // ones speak another protocol and are not marked audio_transcription.
      listTranscriptionModels: async (cred, signal, baseUrl) => {
      const def = { name: 'mistral', url: catalogUrl('mistral', baseUrl, '/models'), authHeader: ENDPOINTS.mistral.authHeader, labelFor: labelForMistralModel };
      const rows = await openAIShapedListModels({ ...def, keep: (m) => m.capabilities?.audio_transcription === true,
        extra: { inputModalities: ['audio'], outputModalities: ['transcription'] } }, cred, signal);
      // Nothing marked (a gateway): let the caller filter the chat list by name.
      return rows.length ? rows : ENDPOINTS.mistral.listModels(cred, signal, baseUrl);
      },
  },
  // Groq: OpenAI-shaped chat completions at
  // https://api.groq.com/openai/v1/chat/completions with a Bearer key.
  // The catalog (GET /openai/v1/models) is OpenAI-shaped, so the
  // openai-compatible builder and parser apply unchanged.
  'groq': {
    baseUrl: 'https://api.groq.com/openai/v1',
    chatPath: '/chat/completions',
    authHeader: (cred) => ({ 'Authorization': 'Bearer ' + cred }),
    listModels: async (cred, signal, baseUrl) => openAIShapedListModels({
      name: 'groq',
      url: catalogUrl('groq', baseUrl, '/models'),
      authHeader: ENDPOINTS.groq.authHeader,
      thinkingFor: (mm) => thinkingForOpenAIModel(mm.id)
    }, cred, signal),
  },
  // DeepSeek: OpenAI-shaped chat completions at
  // https://api.deepseek.com/chat/completions with a Bearer key.
  // The catalog (GET /models) is OpenAI-shaped, so the openai-
  // compatible builder and parser apply unchanged.
  'deepseek': {
    baseUrl: 'https://api.deepseek.com',
    chatPath: '/chat/completions',
    authHeader: (cred) => ({ 'Authorization': 'Bearer ' + cred }),
    listModels: async (cred, signal, baseUrl) => openAIShapedListModels({
      name: 'deepseek',
      url: catalogUrl('deepseek', baseUrl, '/models'),
      authHeader: ENDPOINTS.deepseek.authHeader,
      thinkingFor: (mm) => thinkingForOpenAIModel(mm.id)
    }, cred, signal),
  }
};

// resolveOpenRouterStaticHeaders() — returns the shipped static headers for
// the OpenRouter endpoint verbatim. The per-install app name override was
// removed; only the shipped defaults are used.
//
// Exists as a function so the call site (buildOpenAIRequest) can branch on
// `model.provider === 'openrouter'` without an ENDPOINTS mutation.
function resolveOpenRouterStaticHeaders() {
  return ENDPOINTS.openrouter.staticHeaders;
}

// ---- Model-list adapters ----------------------------------------------
//
// The chat <select> is populated dynamically from the upstream
// /models endpoint. Each ENDPOINTS entry above carries a listModels(cred)
// that returns a normalized [{ id, label, contextWindow? }]. Curated
// catalogs (Copilot) are listed inline so the picker still works when the
// upstream has no public list endpoint.
//
// A provider may also carry an optional listTranscriptionModels(cred): the
// slice of its catalog that can transcribe, when that is not simply "the
// same list, filtered" (OpenRouter slices /models by output modality). The
// dictation catalog prefers it and falls back to listModels + filtering, so
// only a provider that really needs the distinction pays for one.

const COPILOT_MODEL_CATALOG = [
  { id: 'gpt-4o',           label: 'GPT-4o',                      contextWindow: 128000 },
  { id: 'gpt-4.1',          label: 'GPT-4.1',                     contextWindow: 1047576 },
  { id: 'gpt-5',            label: 'GPT-5',                       contextWindow: 400000 },
  { id: 'gpt-5-mini',       label: 'GPT-5 mini',                  contextWindow: 400000 },
  { id: 'claude-sonnet-4',  label: 'Claude Sonnet 4',             contextWindow: 200000 },
  { id: 'claude-sonnet-4.5',label: 'Claude Sonnet 4.5',           contextWindow: 200000 },
  { id: 'claude-opus-4',    label: 'Claude Opus 4',               contextWindow: 200000 },
  { id: 'gemini-2.5-pro',   label: 'Gemini 2.5 Pro',              contextWindow: 1048576 }
];

const ANTHROPIC_MODEL_CATALOG = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', contextWindow: 1000000 },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', contextWindow: 1000000 },
  { id: 'claude-fable-5', label: 'Claude Fable 5', contextWindow: 1000000 },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', contextWindow: 1000000 },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 1000000 },
  { id: 'claude-opus-5', label: 'Claude Opus 5', contextWindow: 1000000 },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', contextWindow: 1000000 },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', contextWindow: 1000000 },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 1000000 },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', contextWindow: 1000000 },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextWindow: 1000000 },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', contextWindow: 1000000 },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 1000000 },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', contextWindow: 1000000 },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', contextWindow: 200000 }
];

function httpError(resp) {
  const e = new Error('upstream ' + resp.status + ' ' + resp.statusText);
  e.code = 'EUPSTREAM';
  e.status = resp.status;
  return e;
}

// noApiKeyError(provider, hint) — typed error thrown by listModels adapters
// when a provider requires a credential but none is configured. Lets the
// HTTP layer distinguish "add a key" (400 ENO_APIKEY) from "upstream
// misbehaved" (502 EUPSTREAM) so the chat UI can show an actionable
// message instead of a generic "model list failed".
function noApiKeyError(provider, hint) {
  const e = new Error('No API key configured for ' + provider + '. ' + (hint || 'Add one in Settings \u2192 Providers.'));
  e.code = 'ENO_APIKEY';
  e.provider = provider;
  return e;
}

// unreachableError(provider, cause) — typed error thrown when the upstream
// is not reachable (ECONNREFUSED, ENOTFOUND, fetch failed). Distinct from
// EUPSTREAM (upstream answered with a non-2xx) so the HTTP layer can
// return 503 "service unavailable" instead of 502 "bad gateway".
function unreachableError(provider, cause) {
  const e = new Error('Cannot reach ' + provider + ' upstream: ' + (cause && cause.message ? cause.message : String(cause || 'unknown')));
  e.code = 'EUNREACHABLE';
  e.provider = provider;
  e.cause = cause;
  return e;
}

// abortedError(provider) — typed error thrown when the upstream call was
// aborted by the per-call AbortController (timeout). Distinct from
// EUNREACHABLE so the HTTP layer can return 504 "gateway timeout" with
// a clear message instead of 503.
function abortedError(provider) {
  const e = new Error('Timed out waiting for ' + provider + ' upstream');
  e.code = 'EABORTED';
  e.provider = provider;
  return e;
}

// ---- Thinking capability descriptors ----------------------------------
//
// Each live model record may carry a `thinking` field describing the
// reasoning controls the provider actually accepts for that model:
//
//   { kind: 'levels', levels: ['low','medium','high'] }  — effort presets
//   { kind: 'budget'  }                                   — raw token budget
//
// The chat UI builds its thinking dropdown from this descriptor when
// present; when absent it falls back to the generic presets. The
// request builders accept any provider-reported level verbatim (they
// no longer whitelist only low/medium/high) so new upstream values
// (e.g. OpenAI's "minimal"/"xhigh") work without a client update.

// Effort levels known to be valid on OpenAI-shaped reasoning endpoints.
// Order matters: the UI shows them in this sequence.
const OPENAI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

// thinkingForOpenAIModel(id) — best-effort static inference for the
// openai-compatible provider, whose /models endpoint does not report
// reasoning support. Returns undefined when the id gives no signal so
// the UI falls back to generic presets.
function thinkingForOpenAIModel(id) {
  const s = String(id || '').toLowerCase();
  // OpenAI reasoning families (o1/o3/o4, gpt-5*), plus common
  // reasoning-flagged models on OpenAI-shaped third-party endpoints.
  // OpenAI reasoning models take effort levels; reasoning models from
  // other vendors behind an OpenAI-shaped gateway (DeepSeek's `deepseek-
  // reasoner`, Qwen's `qwq` / `-thinking` variants, Kimi's `k2-thinking`)
  // also accept `reasoning_effort` levels or a boolean toggle — levels
  // are the safe common denominator for those too.
  const isReasoning = /^(o\d|gpt-5)/.test(s)
    || /reasoning|think|\br1\b|qwq/.test(s)
    || /deepseek-(reasoner|r1)/.test(s)
    || /k2-thinking/.test(s);
  if (!isReasoning) return undefined;
  return { kind: 'levels', levels: OPENAI_THINKING_LEVELS.slice() };
}

// thinkingForMistralModel(m) — Mistral reports each model's own
// `reasoning_efforts`; a row without the field falls back to its name.
function thinkingForMistralModel(m) {
  if (!Array.isArray(m.reasoning_efforts)) return m.capabilities ? undefined : thinkingForOpenAIModel(m.id);
  const levels = m.reasoning_efforts.filter((v) => typeof v === 'string' && /^[a-z_-]{1,32}$/i.test(v));
  return levels.length ? { kind: 'levels', levels } : undefined;
}

// thinkingForOpenRouterModel(m) — OpenRouter reports per-model
// `supported_parameters` (and on some revisions a `reasoning` block)
// on GET /api/v1/models. Map that onto our descriptor.
function thinkingForOpenRouterModel(m) {
  const sp = supportedParameters(m);
  if (!sp || !['reasoning', 'reasoning_effort', 'include_reasoning'].some(key => Object.hasOwn(sp, key) && sp[key] !== false)) return undefined;
  const reasoning = m.reasoning;
  if (reasoning?.supports_max_tokens === true) return { kind: 'budget' };
  if (Array.isArray(reasoning?.supported_efforts)) {
    const levels = reasoning.supported_efforts.filter(v => typeof v === 'string' && /^[a-z_-]{1,32}$/i.test(v));
    if (levels.length) return { kind: 'levels', levels };
  }
  if (/^~?anthropic\//i.test(m.id)) return { kind: 'budget' };
  return { kind: 'levels', levels: OPENAI_THINKING_LEVELS.slice() };
}

// contextWindowFrom(m) — the model's context window under whichever name the
// provider uses, or undefined when it reports none.
//
// Only `context_window` used to be read, so two whole catalogues silently
// lost their window and the chat header's Context pill fell back to a bare
// `context 14.8K` with no `/200K (7%)` fraction:
//
//   * OpenRouter reports `context_length` on all 465 of its chat rows and
//     `context_window` on none (verified live);
//   * Mistral reports `max_context_length`.
//
// Reading the union is the same "provider's own report, else absent" rule the
// rest of this parser follows: a provider that reports nothing still yields
// undefined, which the UI renders as no window rather than a guessed one.
function contextWindowFrom(m) {
  const candidates = [
    m && m.context_window,
    m && m.context_length,
    m && m.max_context_length,
    m && m.max_model_len,
    m && m.top_provider && m.top_provider.context_length
  ];
  for (const v of candidates) {
    if (typeof v === 'number' && isFinite(v) && v > 0) return v;
  }
  return undefined;
}

// labelForMistralModel(row) — Mistral lists each model once per alias, and
// `name` is the ID of the model behind it, or a real name for a few. An alias
// that hides its version (`mistral-large-latest`) says which one it is now.
function labelForMistralModel(m) {
  const id = String(m.id);
  const aliases = Array.isArray(m.aliases) ? m.aliases.filter((a) => typeof a === 'string') : [];
  const name = typeof m.name === 'string' ? m.name.trim() : '';
  if (name && name !== id && !aliases.includes(name)) return name;
  const versioned = (s) => /\d/.test(s) && !/latest/.test(s);
  if (versioned(id)) return id;
  const target = [name, ...aliases].find(versioned);
  return target ? `${id} (${target})` : id;
}

function parseOpenAIShapedModels(body, thinkingFor, labelFor) {
  const arr = Array.isArray(body && body.data) ? body.data : [];
  const out = [];
  for (const m of arr) {
    if (!m || !m.id) continue;
    const rec = {
      id: String(m.id),
      label: labelFor ? labelFor(m) : (typeof m.name === 'string' && m.name.trim()) || String(m.id),
      contextWindow: contextWindowFrom(m)
    };
    // OpenRouter advertises real per-model prices on GET /api/v1/models
    // (`pricing.prompt` / `pricing.completion`, strings in $ per TOKEN)
    // plus cache rates (`pricing.input_cache_read` / `pricing.input_cache_write`,
    // also $ per token). When present, fold them into the record as a
    // `pricing` block so the cost line uses the provider's actual numbers
    // instead of the best-effort built-in table. All values are optional
    // and validated — a missing or malformed field is dropped, never a
    // crash.
    const pricing = openRouterPricingFromModel(m);
    if (pricing) rec.pricing = pricing;
    // OpenRouter advertises each model's input *and* output modalities
    // (`architecture.input_modalities` / `architecture.output_modalities`).
    // Both are carried through because the dictation catalog selects on them:
    //
    //   * `output_modalities: ["transcription"]` is the definitive "this is a
    //     speech-to-text model" — and those rows only exist in a *sliced* view
    //     of /models that the chat list never sees (see the openrouter
    //     `listTranscriptionModels` adapter);
    //   * a reported output list *without* `transcription` is the definitive
    //     "this is not one", however much audio the row accepts
    //     (`openai/gpt-audio`, `google/gemini-2.5-flash`). Sending one of those
    //     to /audio/transcriptions answers `400 Model … does not exist`, which
    //     is exactly what a picker selecting on audio input alone offered;
    //   * `input_modalities` stays as the fallback capability signal for a
    //     provider that reports what goes in but not what comes out.
    const inputs = modalityList(m, 'input_modalities');
    if (inputs) rec.inputModalities = inputs;
    const outputs = modalityList(m, 'output_modalities');
    if (outputs) rec.outputModalities = outputs;
    // `supported_parameters` is carried through for the same reason the
    // modalities are: it is the provider's own report of what each model can
    // be *asked* for, and an image model picker needs it to tell a generator
    // from an editor. OpenRouter is the provider that publishes it; a row that
    // requires `input_references` cannot draw from a prompt alone, and
    // offering it in a picture picker is a menu entry that cannot work.
    // Absent stays absent — unknown is never "no".
    const supported = supportedParameters(m);
    if (supported) rec.supportedParameters = supported;
    if (typeof m.description === 'string' && m.description) rec.description = m.description.slice(0, 4096);
    if (typeof m.knowledge_cutoff === 'string') rec.knowledgeCutoff = m.knowledge_cutoff;
    if (typeof m.expiration_date === 'string') rec.expirationDate = m.expiration_date;
    if (typeof m.reasoning?.default_effort === 'string') rec.defaultReasoningLevel = m.reasoning.default_effort;
    if (typeof m.reasoning?.mandatory === 'boolean') rec.reasoningMandatory = m.reasoning.mandatory;
    if (m.default_parameters && typeof m.default_parameters === 'object' && !Array.isArray(m.default_parameters)) {
      // Informational only: never merge upstream defaults into a request.
      rec.defaultParameters = Object.fromEntries(Object.entries(m.default_parameters).filter(([key, value]) =>
        /^[a-z][a-z0-9_]{0,63}$/.test(key) && (value === null || ['number', 'boolean', 'string'].includes(typeof value))));
    }
    const thinking = typeof thinkingFor === 'function' ? thinkingFor(m) : undefined;
    if (thinking) rec.thinking = thinking;
    out.push(rec);
  }
  return out;
}

// supportedParameters(m) — OpenRouter's per-model `supported_parameters` map
// (parameter name -> its descriptor), carried onto the record so a consumer
// can consult one parameter without the whole upstream body. Returns null
// when the provider sent nothing usable.
function supportedParameters(m) {
  const raw = m && m.supported_parameters;
  if (!raw || typeof raw !== 'object') return null;
  // Some OpenAI-shaped servers send an array of names instead of a map; both
  // are accepted, and anything else is treated as "said nothing".
  if (Array.isArray(raw)) {
    const out = {};
    for (const name of raw) if (typeof name === 'string') out[name] = {};
    return Object.keys(out).length ? out : null;
  }
  const out = {};
  for (const key of Object.keys(raw)) {
    if (typeof key === 'string' && key) out[key] = raw[key];
  }
  return Object.keys(out).length ? out : null;
}

// modalityList(m, key) — one of `architecture.input_modalities` /
// `architecture.output_modalities` as a lowercased, validated string list, or
// null when the provider said nothing. Absent is "unknown", never "no": the
// dictation filter treats a report it *did* get as authoritative and falls
// back to name/capability guessing only when there is none.
function modalityList(m, key) {
const arch = m && m.architecture;
const list = arch && arch[key];
if (!Array.isArray(list)) return null;
const out = list
.filter((x) => typeof x === 'string')
.map((x) => x.toLowerCase());
return out.length ? out : null;
}
// openRouterPricingFromModel(m) -> { inputPer1K, outputPer1K, cacheReadFactor?, cacheWriteFactor? } | undefined
//
// OpenRouter's GET /api/v1/models returns, per model:
//   pricing: { prompt: "0.000003", completion: "0.000015",   // $ per TOKEN, strings
//              input_cache_read: "0.0000003",                // $ per TOKEN (prompt cache read)
//              input_cache_write: "0.00000375" }             // $ per TOKEN (prompt cache write)
//   // newer models may instead ship prompt_cache_read_breakpoints /
//   // prompt_cache_write_breakpoints with the same $ per token values
// Values are in dollars per single token, so we multiply by 1000 to get
// the per-1K shape the rest of src/usage.js uses. Cache rates are turned
// into unit-free factors (cache rate ÷ base prompt rate) so the cost
// layer can apply them to any input price.
function openRouterPricingFromModel(m) {
  const p = m && m.pricing;
  const promptStr = p && (p.prompt ?? p.prompt_per_token);
  const completionStr = p && (p.completion ?? p.completion_per_token);
  const inputPer1K = pricePer1K(promptStr);
  const outputPer1K = pricePer1K(completionStr);
  if (inputPer1K == null && outputPer1K == null) return undefined;
  const out = {};
  if (inputPer1K != null) out.inputPer1K = inputPer1K;
  if (outputPer1K != null) out.outputPer1K = outputPer1K;
  // Cache factors, when the provider publishes them: read = input_cache_read /
  // prompt, write = input_cache_write / prompt (both $ per token, so the
  // ratio is unit-free). Fall back to the breakpoint arrays for models
  // that ship those instead.
  const read = cacheFactor(p && (p.input_cache_read ?? p.input_cache_read_per_token), promptStr)
    ?? breakpointFactor(m && m.prompt_cache_read_breakpoints, promptStr);
  const write = cacheFactor(p && (p.input_cache_write ?? p.input_cache_write_per_token), promptStr)
    ?? breakpointFactor(m && m.prompt_cache_write_breakpoints, promptStr);
  if (read != null) out.cacheReadFactor = read;
  if (write != null) out.cacheWriteFactor = write;
  return out;
}

// pricePer1K(v) — OpenRouter prices are in $ per single token
// (strings, e.g. "0.000003" for $3 per 1M). Multiply by 1000 to get
// the per-1K shape the rest of src/usage.js uses. Returns null when
// unusable.
function pricePer1K(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!isFinite(n) || n < 0) return null;
  return n * 1000;
}

// cacheFactor(cachePriceStr, basePriceStr) -> number | null
// Ratio of a cache rate to the base prompt rate (both $ per token, so
// the ratio is unit-free). Missing or garbage values yield null (the
// caller's default applies).
function cacheFactor(cachePriceStr, basePriceStr) {
  if (cachePriceStr == null || cachePriceStr === '') return null;
  const n = Number(cachePriceStr);
  if (!isFinite(n) || n < 0) return null;
  const base = Number(basePriceStr);
  if (!isFinite(base) || base <= 0) return null;
  const factor = n / base;
  // A factor must be a sane positive ratio (0.01–10); anything else is
  // a malformed provider response and should not distort pricing.
  return (factor > 0.01 && factor < 10) ? factor : null;
}

// breakpointFactor(breakpoints, basePriceStr) -> number | null
// The cache breakpoints carry the cached price at each tier
// (`cost.prompt`, $ per token). The factor is cached price / base
// prompt price. Missing base prompt price or missing/garbage breakpoints
// yield null (the caller's default applies).
function breakpointFactor(breakpoints, basePriceStr) {
  const arr = Array.isArray(breakpoints) ? breakpoints : [];
  for (const b of arr) {
    const cost = b && b.cost;
    const v = cost && (cost.prompt ?? cost.prompt_per_token);
    if (v == null || v === '') continue;
    const n = Number(v);
    if (!isFinite(n) || n < 0) continue;
    const base = Number(basePriceStr);
    if (base == null || base <= 0) return null;
    const factor = n / base;
    // A factor must be a sane positive ratio (0.01–10); anything else is
    // a malformed provider response and should not distort pricing.
    return (factor > 0.01 && factor < 10) ? factor : null;
  }
  return null;
}

function parseGeminiModels(body, opts) {
  // Gemini: { models: [{ name: 'models/<id>', displayName, inputTokenLimit, ... }] }
  // opts.slice — 'chat' (default) keeps only rows the chat route can use;
  // 'image' additionally keeps `predict`-only rows (Imagen), so the image
  // slice can offer them without leaking an unusable chat model into the
  // picker's chat list.
  const slice = opts && (opts.slice === 'image' || opts.slice === 'live') ? opts.slice : 'chat';
  const arr = Array.isArray(body && body.models) ? body.models : [];
  const out = [];
  for (const m of arr) {
    if (!m || !m.name) continue;
    const id = String(m.name).replace(/^models\//, '');
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    // Keep a model that can answer a request this slice can send: a text/image
    // chat model answers `generateContent`, a realtime Live model answers
    // `bidiGenerateContent`, and an Imagen model answers `predict`.
    // The chat slice includes both `generateContent` and `bidiGenerateContent`
    // rows so Live-capable models appear directly in the chat model picker
    // (tagged with `live: true` and `liveOnly: true` when they cannot answer
    // `generateContent`).
    const methodsOk = slice === 'image'
    ? ['generateContent', 'predict', 'predictLongRunning']
    : (slice === 'live' ? ['bidiGenerateContent'] : ['generateContent', 'bidiGenerateContent']);
    if (slice === 'live' && !methods.length) continue;
    if (methods.length && !methods.some((x) => methodsOk.includes(x))) continue;
    const rec = {
    id,
    label: m.displayName || id,
    contextWindow: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined
    };
    if (typeof m.description === 'string' && m.description) rec.description = m.description.slice(0, 4096);
    if (methods.length) rec.generationMethods = methods;
    if (methods.includes('bidiGenerateContent')) {
    rec.live = true;
    if (!methods.includes('generateContent')) rec.liveOnly = true;
    }
    // Carry Gemini's own report of what a model produces so an image picker
    // can tell an Imagen row (produces an image) from a text model without
    // guessing on the id alone. A row that answers only `predict` (Imagen) or
    // names an image product is treated as an image producer.
    if (/imagen/i.test(id) || /(^|-)image($|-)/i.test(id)
      || (methods.length && methods.includes('predict') && !methods.includes('generateContent'))) {
    rec.outputModalities = ['image'];
    }
    // Gemini 2.5+ models accept generationConfig.thinkingConfig with a
    // raw thinkingBudget token count.
    if (m.thinking === true || /gemini-(2\.5|[3-9])/.test(id)) rec.thinking = { kind: 'budget' };
    out.push(rec);
  }
  return out;
}

function parseOllamaModels(body) {
  const arr = Array.isArray(body && body.models) ? body.models : [];
  const out = [];
  for (const m of arr) {
    if (!m || !m.name) continue;
    out.push({
      id: String(m.name),
      label: m.name,
      contextWindow: undefined  // Ollama doesn't expose context in /api/tags.
    });
  }
  return out;
}

function parseCuratedModels(catalog, thinkingFor) {
  return catalog.map((m) => {
    const rec = {
      id: m.id,
      label: m.label || m.id,
      contextWindow: m.contextWindow
    };
    const thinking = typeof thinkingFor === 'function'
      ? thinkingFor(m)
      : (thinkingFor || m.thinking);
    if (thinking) rec.thinking = thinking;
    return rec;
  });
}

// normalizeModelList(out) — stable, friendly order (by id ascending) and
// deduped. Both model-list entry points go through it so a caller cannot tell
// the chat catalog from the speech-to-text one by shape alone.
function normalizeModelList(out, preserveOrder = false) {
const seen = new Set();
const dedup = [];
const rows = Array.isArray(out) ? out.slice() : [];
if (!preserveOrder) rows.sort((a, b) => a.id.localeCompare(b.id));
for (const m of rows) {
if (!m || !m.id || seen.has(m.id)) continue;
seen.add(m.id);
dedup.push(m);
}
return dedup;
}
// listModels(provider, cred, signal, baseUrl) -> Promise<[{ id, label, contextWindow? }]>
// Returns the live list for a provider; throws on upstream error so the
// caller can surface a typed error to the chat UI.
//
// `baseUrl` is the connection's configured base URL (from the app store). It
// is meaningful for the openai-compatible family, where a local llama.cpp /
// LM Studio server must be asked for its own models rather than the hosted
// OpenAI default; adapters that hard-code a public URL ignore it.
async function listModels(provider, cred, signal, baseUrl, fetchImpl) {
const def = providers.get(provider)?.endpoint;
if (!def || typeof def.listModels !== 'function') {
const e = new Error('no listModels for provider: ' + provider);
e.code = 'ENO_LIST';
throw e;
}
const models = await def.listModels(cred, signal, baseUrl, fetchImpl);
  return def.preserveOrder ? normalizeModelList(models, true) : normalizeModelList(models);
}
// listTranscriptionModels(provider, cred, signal)
//   -> Promise<[...] | null>
//
// The slice of a provider's catalog that can transcribe, when that is not
// simply "the chat list, filtered": OpenRouter's /models is sliced by output
// modality and defaults to `text`, so its 21 speech-to-text models are absent
// from the chat list and /audio/transcriptions rejects the audio-input chat
// models that *are* in it. `null` means "this provider has no separate
// speech-to-text catalog" — the caller filters the chat list instead, which is
// what every provider but OpenRouter needs. Throws the same typed errors as
// listModels.
async function listTranscriptionModels(provider, cred, signal, baseUrl) {
const def = providers.get(provider)?.endpoint;
if (!def || typeof def.listTranscriptionModels !== 'function') return null;
return normalizeModelList(await def.listTranscriptionModels(cred, signal, baseUrl));
}

// listImageModels(provider, cred, signal) -> Promise<[...] | null>
//
// The slice of a provider's catalogue that can generate pictures, when that
// is not "the chat list, filtered": OpenRouter's /models defaults to
// `output_modalities=text`, so its image catalogue is a different endpoint
// (`/images/models`) that the chat list never sees; Gemini's catalogue is one
// list where the chat slice drops the `predict`-only Imagen rows. `null` means
// "this provider has no separate image catalogue" — a caller reading this slice
// falls back to the chat list. OpenRouter and Gemini have one; every other
// provider does not.
async function listImageModels(provider, cred, signal, baseUrl) {
const def = providers.get(provider)?.endpoint;
if (!def || typeof def.listImageModels !== 'function') return null;
const models = normalizeModelList(await def.listImageModels(cred, signal, baseUrl));
// These rows belong to the dedicated Image API, not chat completions.
if (provider === 'openrouter') return models.map((m) => ({ ...m, imageEndpoint: 'images' }));
return models;
}

// listLiveModels(provider, cred, signal, baseUrl) -> rows | null
// The realtime (Live API) slice of a provider's catalog, or null when the
// provider has none. Only Gemini has one today.
async function listLiveModels(provider, cred, signal, baseUrl) {
const def = providers.get(provider)?.endpoint;
if (!def || typeof def.listLiveModels !== 'function') return null;
return normalizeModelList(await def.listLiveModels(cred, signal, baseUrl));
}

function providerFor(model) {
  // Borrowed ChatGPT turns only parse here. The adding machine checks
  // its own OAuth connection before building and sending the request.
  const remoteChatGPT = model.provider === 'codex' && model.auth === 'borrowed' && model.borrowed;
  if (!remoteChatGPT) checkProvider(model.provider, model.auth);
  const def = providers.get(model.provider);
  if (!def) {
    const e = new Error('Unknown provider: ' + model.provider);
    e.code = 'EUNKNOWN_PROVIDER';
    throw e;
  }
  if (def.endpoint.localOnly && (model.borrowed || require('./share-gate.js').currentCaller())) {
    throw Object.assign(new Error('CLI connections cannot be shared.'), { code: 'ECLILOCAL' });
  }
  return def;
}

// requireApiKey(model, def) — returns true when the model has a usable
// credential (or doesn't need one), throws a typed error otherwise.
// The def is the ENDPOINTS[model.provider] record, passed in by the
// caller so we can branch on the provider's auth shape (e.g. Ollama's
// authHeader: () => ({}) doesn't take a credential at all).
//
// Async because the OAuth path may need to proactively refresh an
// expiring access token (and persist the new blob) before the chat
// hits the wire. The API-key path is sync-fast and does not await.
async function requireApiKey(model, def, rejectedToken) {
  // Official v2 credentials are validated after the parent-owned shared
  // loader resolves them. Never fall back to a bare token or an API key.
  checkProvider(model.provider, model.auth);
  if (def?.localOnly) {
    // A project record alone must never authorize use of the server's CLI login.
    const { findConnection, connectionType } = require('./providerConnections.js');
    const connection = findConnection(model.providerId || model.provider);
    if (connectionType(connection) !== model.provider || connection.auth === 'oauth') {
      throw Object.assign(new Error('Add this CLI in Settings → Providers first.'), { code: 'EPROVIDER_NOT_FOUND' });
    }
    return true;
  }
  if (def && def.oauthOnly && model.auth !== 'oauth') {
    throw Object.assign(new Error('ChatGPT requires official Sign in with ChatGPT. Use OpenAI compatible for API keys.'), { code: 'ENOAUTH' });
  }
  if (model.auth === 'oauth') {
    // OAuth path: the access token comes from the OS keychain via
    // src/auth.js. The keychain is keyed by auth provider (openai,
    // anthropic, google, github-copilot), not by AI client provider
    // (openai-compatible, etc). The mapping from the model record's
    // `provider` to the auth provider lives in src/auth.js
    // (AI_TO_AUTH_PROVIDER); the same function (authProviderFor) is
    // what the auth subsystem uses to look up accounts, so adding a
    // new AI client only requires one edit.
    const authMod = require('./auth.js');
    const authProvider = authMod.authProviderFor(model);
    if (!authProvider) {
      const e = new Error('Cannot resolve auth provider for "' + model.provider + '"');
      e.code = 'EUNKNOWN_PROVIDER';
      throw e;
    }
    const lookModel = Object.assign({}, model, { provider: authProvider });
    // Resolve the keychain account once, up front. tokenForModel falls
    // back to the single signed-in account when the model carries no
    // oauthAccount; the refresh path below must persist under that
    // same account, or it would write a second 'default' entry and the
    // single-account fallback would stop resolving on the next chat.
    const resolvedAccount = typeof authMod.resolveAccount === 'function'
    ? authMod.resolveAccount(lookModel)
    : null;
    const token = authMod.tokenForModel(lookModel);
    if (!token) {
      const e = new Error(
        'No OAuth account is signed in for provider "' + authProvider + '"' +
        (model.oauthAccount ? '' : ' (no oauthAccount on model, no signed-in account found)') +
        '. Sign in via the loopback callback.'
      );
      e.code = 'ENOAUTH';
      throw e;
    }
    let parsed;
    if (model.provider === 'codex') {
    // Fail closed before refresh or network: legacy rows and v2 identities
    // without the direct-plan grant are retained but never sent upstream.
    parsed = codex.requirePlanCredential(token);
    } else {
    try { parsed = JSON.parse(token); }
    catch {
      const e = new Error('Stored OAuth token for "' + authProvider + '" is not valid JSON');
      e.code = 'EOAUTH_BLOB';
      throw e;
    }
    if (!parsed.accessToken) {
      const e = new Error('Stored OAuth token for "' + authProvider + '" has no accessToken');
      e.code = 'EOAUTH_BLOB';
      throw e;
    }
    }
    // Proactive refresh. If the stored access_token expires within
    // OAUTH_REFRESH_LEAD_MS (or is already past), and the provider
    // has a registered refresher + we have a refresh_token, swap
    // it for a fresh one and persist the new blob to the keychain.
    // Skipped silently when no refresher is registered yet, or when
    // the user signed in via a flow that did not issue a
    // refresh_token. A failure here is non-fatal: we fall through
    // with the existing token; the upstream will return a clean
    // 401 if the token is actually stale, which the user can
    // recover from by re-signing in.
    const now = Date.now();
    const nearExpiry = typeof parsed.expiresAt === 'number'
      ? (parsed.expiresAt - now) <= OAUTH_REFRESH_LEAD_MS
      : false;
    if ((nearExpiry || parsed.accessToken === rejectedToken) && parsed.refreshToken) {
      const refresher = authMod.getRefresher(authProvider);
      if (refresher) {
        const baseUrl = (model.baseUrl
          || (ENDPOINTS[authProvider] && ENDPOINTS[authProvider].baseUrl)
          || null);
        const account = resolvedAccount || lookModel.oauthAccount || parsed.account || null;
        try {
          const next = await refresher({
            provider: authProvider,
            account,
            refreshToken: parsed.refreshToken,
            scope: parsed.scope || null,
            // Official refresh uses this to recognize an already-completed
            // rotation without replacing newer identity/client fields.
            ...(model.provider === 'codex' ? { credential: parsed } : {}),
            baseUrl
          });
          const refreshed = next && (next.credential || next);
          if (refreshed && refreshed.accessToken) {
          parsed = model.provider === 'codex' && next.credential
          ? codex.requirePlanCredential(next.credential)
          : Object.assign({}, parsed, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || parsed.refreshToken,
          expiresAt: typeof refreshed.expiresAt === 'number' ? refreshed.expiresAt : parsed.expiresAt,
          scope: model.provider === 'codex' && typeof refreshed.scope === 'string'
          ? refreshed.scope
          : next.scope || parsed.scope
          });
          if (model.provider === 'codex') parsed = codex.requirePlanCredential(parsed);
          // The official Codex refresher owns atomic persistence and may
          // return the complete stored v2 record. Never overwrite it with a
          // generic partial blob after it reports persisted:true.
          if (model.provider !== 'codex' || !next.persisted) {
          const blob = JSON.stringify(parsed);
          const saved = await authMod.setToken(authProvider, account || 'default', blob, token);
          // Two requests can share one rotation. A different replacement
          // (including deletion) must invalidate this request instead.
          if (saved === false && authMod.getToken(authProvider, account) !== blob) {
          throw Object.assign(new Error('OAuth account changed during refresh.'), { code: 'EAUTH_CHANGED' });
          }
          }
          }
          } catch (e) {
          if (e.code === 'EAUTH_CHANGED' || model.provider === 'codex') throw e;
          // Best effort: use the in-memory token if persistence failed.
          }
          }
        }
        model.__accessToken = parsed.accessToken;
        if (model.provider === 'codex') {
        model.oauthAccount = resolvedAccount || model.oauthAccount || parsed.account;
        // Keep the complete v2 record local to this resolved model. No
        // account ID, JWT claim, or legacy OAuth helper enters headers.
        model.__credential = parsed;
        }
    // Per-request Copilot token exchange. The keychain holds a
    // long-lived GitHub OAuth token; api.githubcopilot.com expects
    // a short-lived Copilot API token in the Authorization header.
    // The exchange is performed on every chat; the resulting token
    // is request-scoped (we never persist it) and a revocation
    // takes effect within minutes rather than at next sign-in.
    // Failure to exchange (no subscription, revoked token, network)
    // is surfaced as a typed error so the UI can prompt the user.
    if (model.provider === 'github-copilot') {
      let copilot;
      try {
        copilot = await exchangeCopilotTokenIfNeeded(model, parsed);
      } catch (e) {
        // Re-throw with the typed code preserved.
        throw e;
      }
      if (copilot) {
        model.__accessToken = copilot.token;
        // Business / Enterprise seats are served from a per-account host
        // (`endpoints.api` in the exchange response, e.g.
        // https://api.business.githubcopilot.com). Use it unless the model
        // record pins a custom base URL of its own.
        if (copilot.apiBase && (!model.baseUrl || model.baseUrl === ENDPOINTS['github-copilot'].baseUrl)) {
          model.baseUrl = copilot.apiBase;
        }
      }
    }
    return true;
  }
  if (!model.apiKey || typeof model.apiKey !== 'string') {
    // Providers whose authHeader takes no parameters (Ollama today)
    // don't need a credential. We detect that by arity: zero = no
    // credential, one or more = needs a key. Robust to future providers.
    if (def && typeof def.authHeader === 'function' && def.authHeader.length === 0) return true;
    // A provider that marks its key optional (openai-compatible, so a local
    // llama.cpp / LM Studio endpoint can be reached without a credential) is
    // allowed through with no apiKey. Its request builder omits the
    // Authorization header; a hosted endpoint that really needs a key still
    // fails upstream with a 401 the UI can surface.
    if (def && def.keyOptional) return true;
    const e = new Error('Model "' + model.id + '" has no apiKey.');
    e.code = 'ENOAPIKEY';
    throw e;
  }
  return true;
}

// Refresh lead window. If a stored access token expires within this
// many ms, we proactively swap it for a fresh one before the chat
// hits the wire. 60s matches the SDK's typical advisory-refresh
// threshold and is short enough that a flaky refresh never holds a
// chat hostage for long.
const OAUTH_REFRESH_LEAD_MS = 60 * 1000;

// Catalog lookups use the same resolved v2 credential as chat, including
// when a rotation succeeds. Account/client identity also scopes the cache.
async function codexSession(connection) {
  const model = { ...connection, provider: 'codex', type: 'codex' };
  await requireApiKey(model, codex.endpoint);
  return {
    get token() { return model.__accessToken; },
    get credential() { return model.__credential; },
    get accountId() { return model.__credential.accountId; },
    get cacheKey() { return model.__credential.accountId + ':' + model.__credential.clientId; },
    fetch: (url, init) => fetchWithAuth(model, url, init)
  };
}

// Only retry a rejected HTTP request, never a partial or failed stream.
// A concurrent refresh may already have replaced the rejected credential.
async function fetchWithAuth(model, url, init = {}) {
  checkProvider(model.provider, model.auth);
  if (model.provider !== 'codex') return fetch(url, init);
  // Pin both catalog and inference to the official public origins. A saved
  // legacy base URL, borrowed request URL, or caller header cannot redirect
  // the user's ChatGPT token to another service.
  const target = String(url || '');
  if (target !== codex.MODELS_URL && target !== codex.RESPONSES_URL) {
    throw Object.assign(new Error('ChatGPT credentials may only be sent to the official public API.'), { code: 'EPROVIDER_DISABLED' });
  }
  const method = String(init.method || (target === codex.MODELS_URL ? 'GET' : 'POST')).toUpperCase();
  const expectedMethod = target === codex.MODELS_URL ? 'GET' : 'POST';
  if (method !== expectedMethod) {
    throw Object.assign(new Error('ChatGPT official API requires ' + expectedMethod + ' ' + target + '.'), { code: 'EPROVIDER_DISABLED' });
  }
  const send = async () => {
    const credential = codex.requirePlanCredential(model.__credential);
    const headers = codex.headersFor(credential, init.headers);
    if (target === codex.RESPONSES_URL) {
      headers['Content-Type'] = 'application/json';
      headers.Accept = 'text/event-stream';
    } else {
      headers.Accept = 'application/json';
    }
    return fetch(target, { ...init, method, headers, redirect: 'error' });
  };
  const credential = codex.requirePlanCredential(model.__credential);
  const response = await send();
  // Retry only an authentication rejection, once, after the shared OAuth
  // loader actually rotated the credential. Structured 401 errors from a
  // Responses stream are handled by the parser and are not retried here.
  if (response.status !== 401 || init.signal?.aborted) return response;
  const previous = credential.accessToken;
  try { await requireApiKey(model, codex.endpoint, previous); }
  catch (cause) {
    // A terminal refresh/revocation or account race must not be hidden by
    // replaying the rejected response as though it were the final diagnosis.
    if (cause?.code === 'EAUTH_CHANGED' || cause?.code === 'EREAUTH_REQUIRED') throw cause;
    return response;
  }
  if (previous === model.__accessToken || init.signal?.aborted) return response;
  await response.body?.cancel?.().catch(() => {});
  return send();
}

// Copilot token cache. The exchange is per-request but the result
// is request-scoped — there's no value in caching it across chats
// because it expires in ~30 min and a fresh derivation costs one
// HTTPS round-trip. We keep a small in-process LRU so a chat that
// streams multiple turns does not re-exchange on every turn; each
// entry tracks the GitHub token + the resolved Copilot token + its
// expiry. The cache key includes the GitHub token, so a sign-out /
// sign-in of a different account starts fresh.
const _copilotCache = new Map(); // key: githubToken -> { copilotToken, expiresAt, ts }
const COPILOT_CACHE_TTL_MS = 5 * 60 * 1000; // drop cache entries after 5 min idle

function copilotCacheGet(githubToken) {
  const entry = _copilotCache.get(githubToken);
  if (!entry) return null;
  if (Date.now() - entry.ts > COPILOT_CACHE_TTL_MS) { _copilotCache.delete(githubToken); return null; }
  if (typeof entry.expiresAt === 'number' && entry.expiresAt - Date.now() <= OAUTH_REFRESH_LEAD_MS) {
    _copilotCache.delete(githubToken);
    return null;
  }
  // Touch on read so a streaming chat does not evict its own entry.
  entry.ts = Date.now();
  return entry;
}
function copilotCachePut(githubToken, copilotToken, expiresAt, apiBase) {
  // Cap the map at 16 entries — should never hit this in practice
  // (one per signed-in account per process), but defensive against
  // memory growth in a long-lived server.
  if (_copilotCache.size >= 16) {
    const first = _copilotCache.keys().next().value;
    if (first !== undefined) _copilotCache.delete(first);
  }
  _copilotCache.set(githubToken, { copilotToken, expiresAt, apiBase: apiBase || null, ts: Date.now() });
}
function copilotCacheClear() { _copilotCache.clear(); }

// exchangeCopilotTokenIfNeeded(model, parsedBlob) — derives a
// short-lived Copilot API token from the GitHub OAuth token stored
// in the keychain. Returns the token string, or throws a typed
// error. Caches per-GitHub-token to avoid re-deriving within a
// streaming chat.
async function exchangeCopilotTokenIfNeeded(model, parsedBlob) {
  checkProvider('github-copilot');
  const githubToken = (parsedBlob && parsedBlob.accessToken) || model.__accessToken;
  if (!githubToken) {
    const e = new Error('GitHub Copilot: no GitHub access token on the stored blob');
    e.code = 'EOAUTH_BLOB';
    throw e;
  }
  const cached = copilotCacheGet(githubToken);
  if (cached) return { token: cached.copilotToken, apiBase: cached.apiBase || null };
  let oauthCopilot;
  try {
    oauthCopilot = require('./oauth-github-copilot.js');
  } catch {
    const e = new Error('GitHub Copilot OAuth module is not available in this build');
    e.code = 'EMODULE';
    throw e;
  }
  let out;
  try {
    out = await oauthCopilot.exchangeCopilotToken({ githubToken });
  } catch (e) {
    // Re-throw with the typed code preserved (ESSO_REQUIRED, ENOCOPILOT,
    // EUPSTREAM, EPARSE, ETOKEN).
    throw e;
  }
  if (!out || !out.token) {
    const e = new Error('GitHub Copilot: token exchange returned no token');
    e.code = 'ETOKEN';
    throw e;
  }
  const apiBase = safeCopilotApiBase(out.endpoints && out.endpoints.api);
  copilotCachePut(githubToken, out.token, out.expiresAt, apiBase);
  return { token: out.token, apiBase };
}

// Only accept an https *.githubcopilot.com host from the exchange response,
// so a tampered or unexpected value can never redirect chats (and the
// short-lived token) elsewhere.
function safeCopilotApiBase(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:') return null;
    if (u.hostname !== 'githubcopilot.com' && !u.hostname.endsWith('.githubcopilot.com')) return null;
    return u.origin;
  } catch { return null; }
}

// listCopilotModels(githubToken) — the live Copilot catalog. Exchanges the
// GitHub token, then GETs <api>/models. Returns null when there is no token
// so the caller falls back to the curated list.
async function listCopilotModels(githubToken, signal) {
  if (!githubToken) return null;
  const ex = await exchangeCopilotTokenIfNeeded({ provider: 'github-copilot' }, { accessToken: githubToken });
  const base = ex.apiBase || ENDPOINTS['github-copilot'].baseUrl;
  const res = await fetch(joinUrl(base, '/models'), {
    headers: Object.assign({ 'Authorization': 'Bearer ' + ex.token, 'Accept': 'application/json' }, ENDPOINTS['github-copilot'].staticHeaders),
    signal
  });
  if (!res.ok) {
    const e = new Error('Copilot /models failed: HTTP ' + res.status);
    e.code = 'EUPSTREAM';
    e.status = res.status;
    throw e;
  }
  const body = await res.json();
  const rows = Array.isArray(body && body.data) ? body.data : [];
  const out = [];
  for (const m of rows) {
    if (!m || typeof m.id !== 'string') continue;
    // Skip embedding / completion-only rows and models the account's policy
    // has turned off; the chat picker only wants chat models it may call.
    const caps = m.capabilities || {};
    if (caps.type && caps.type !== 'chat') continue;
    if (m.model_picker_enabled === false) continue;
    if (m.policy && m.policy.state && m.policy.state !== 'enabled') continue;
    const limits = caps.limits || {};
    const rec = { id: m.id, label: m.name || m.id };
    const ctx = limits.max_context_window_tokens || limits.max_prompt_tokens;
    if (typeof ctx === 'number' && ctx > 0) rec.contextWindow = ctx;
    out.push(rec);
  }
  return out;
}

// ---- Request builders --------------------------------------------------

// joinUrl() is shared from src/util.js.

// Returns the effective bearer-style credential: the OAuth access token
// if one was resolved by requireApiKey, otherwise the plain apiKey.
function credential(model) {
  return model.__accessToken || model.apiKey;
}

// Providers whose upstream accepts OpenAI's `prompt_cache_key`. The field
// is OpenAI-specific: OpenAI and Azure OpenAI document it, and OpenRouter
// forwards it to the OpenAI-family upstream it routes to. It is deliberately
// NOT sent to every OpenAI-shaped provider — a strict gateway that rejects
// unknown body fields would turn the optimisation into a 400 — and never to
// Anthropic, which uses explicit `cache_control` breakpoints instead
// (see docs/features/prompt-caching.md).
const PROMPT_CACHE_KEY_PROVIDERS = new Set(['openai-compatible', 'azure', 'openrouter']);

// Image APIs accept a prompt, not a chat/tool transcript. Keep the agent's
// instructions and task/context in order, without serializing image bytes.
function imagePrompt(messages) {
  return messages.map((m) => systemContentText(m.content)).filter(Boolean).join('\n\n');
}

function generatedImageEvent(data, mimeType = 'image/png') {
  if (typeof data !== 'string' || !data) return null;
  const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(data);
  if (match) { mimeType = match[1]; data = match[2]; }
  if (!/^image\/(png|jpe?g|webp|gif)$/i.test(mimeType) || !/^[A-Za-z0-9+/=\s]+$/.test(data)) {
    return { name: 'error', data: { code: 'EIMAGE_FORMAT', message: 'Provider returned an unsupported image payload; expected inline PNG, JPEG, WebP, or GIF.' } };
  }
  if (data.length > 12 * 1024 * 1024) {
    return { name: 'error', data: { code: 'ETOOLARGE', message: 'Generated image exceeds the 12 MiB encoded-image limit.' } };
  }
  return { name: 'image', data: { type: 'image', data, mimeType } };
}

// Scoped options arrive validated and typed. Keep legacy decimal strings for
// temperature and output caps; never spread the model or catalog onto the wire.
function positiveInteger(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function samplingOptions(model, names, supports = () => true) {
  const options = {};
  for (const [key, wire] of Object.entries(names)) {
    if (!supports(key)) continue;
    let value = model[key];
    if (key === 'stop') {
      if (Array.isArray(value) && value.length && value.length <= 4 &&
          value.every(v => typeof v === 'string' && v.length && v.length <= 128)) options[wire] = value;
      continue;
    }
    if (key === 'temperature' && typeof value === 'string' && value.trim()) value = Number(value);
    if (key === 'top_k' || key === 'seed') {
      if (!Number.isSafeInteger(value) || (key === 'top_k' && value < 0)) continue;
    }
    if (Number.isFinite(value)) options[wire] = value;
  }
  return options;
}

// Mistral accepts only tool call ids of exactly nine letters or digits. Ids from
// another model, a subagent or a rebuilt history are hashed, the same way every
// time, so a call and its result still match and the prompt cache holds.
function mistralCallId(id) {
  if (!id || /^[A-Za-z0-9]{9}$/.test(id)) return id;
  return crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 9);
}

function withMistralCallIds(m) {
  if (m && m.role === 'tool' && m.tool_call_id) return { ...m, tool_call_id: mistralCallId(m.tool_call_id) };
  if (m && Array.isArray(m.tool_calls)) return { ...m, tool_calls: m.tool_calls.map((c) => ({ ...c, id: mistralCallId(c.id) })) };
  return m;
}

// DeepSeek answers 400 to a request with tools when an earlier assistant message
// lacks its `reasoning_content`. A message another model wrote has none.
function withDeepSeekReasoning(m) {
  return m && m.role === 'assistant' && typeof m.reasoning_content !== 'string' ? { ...m, reasoning_content: '' } : m;
}

function buildOpenAIRequest(model, messages, stream, specs, requestOpts) {
  checkProvider(model.provider, model.auth);
  const def = ENDPOINTS[model.provider] || ENDPOINTS['openai-compatible'];
  // Fall back to the per-provider defaultBaseUrl when the saved
  // record's baseUrl is empty. Without this, an openai-compatible or
  // openrouter model with baseUrl: '' would collapse the URL to the
  // relative path '/chat/completions' instead of the upstream
  // endpoint. The Settings UI snaps baseUrl to defaultBaseUrl on
  // save, but a hand-edited .mouaif.json or a future provider that
  // forgets to set one would otherwise break.
  const baseUrl = (model && model.baseUrl) || (def && def.baseUrl) || '';
  const headers = { 'Content-Type': 'application/json' };
  // Auth header: a provider with its own authHeader (azure's `api-key`,
  // the Bearer-key providers) uses it; the generic fallback is the
  // OpenAI Bearer header.
  const authFn = (def && typeof def.authHeader === 'function')
    ? def.authHeader
    : ENDPOINTS['openai-compatible'].authHeader;
  // A keyless provider (def.keyOptional with no credential) must send no
  // Authorization header at all: an empty local server such as llama.cpp's
  // `llama-server` runs unauthenticated, and `Authorization: Bearer undefined`
  // is worse than nothing. Every other path keeps the auth header verbatim.
  const credentialValue = credential(model);
  const hasCredential = typeof credentialValue === 'string' && credentialValue.length > 0;
  if (hasCredential || !(def && def.keyOptional)) {
    Object.assign(headers, authFn(credentialValue));
  }
  // Per-provider static headers. github-copilot requires editor
  // identification headers; openrouter carries the per-install
  // X-OpenRouter-Title (canonical) + X-Title (deprecated alias)
  // + HTTP-Referer, resolved at request time from
  // app.openRouter.appName. The order (auth first,
  // static second) means a caller-supplied model.headers can
  // still override the defaults — useful for tests and for a
  // future per-model override.
  if (def && def.staticHeaders) {
    Object.assign(headers, model.provider === 'openrouter'
      ? resolveOpenRouterStaticHeaders()
      : def.staticHeaders);
  }
  if (model && model.headers && typeof model.headers === 'object') Object.assign(headers, model.headers);
  // Claude routed through OpenRouter supports Anthropic prompt caching,
  // but only when the OpenAI-shaped request carries explicit
  // cache_control breakpoints on message content blocks. The native
  // Anthropic builder adds them; the plain OpenAI body has none, so
  // Claude-via-OpenRouter would get a 0% cache hit on every turn. Inject
  // the same breakpoints (last system message + last message) the
  // native path uses. Other OpenAI-shaped providers are untouched.
  const effectiveMessages = isOpenRouterAnthropicModel(model)
    ? injectOpenRouterAnthropicCache(messages)
    : model.provider === 'mistral' ? messages.map(withMistralCallIds)
    : model.provider === 'deepseek' ? messages.map(withDeepSeekReasoning)
    : messages;

  const body = {
    model: model.id,
    messages: effectiveMessages,
    stream: !!stream
  };
  if (model.provider === 'openrouter' && Array.isArray(model.outputModalities) && model.outputModalities.includes('image')) {
    body.modalities = model.outputModalities.includes('text') ? ['text', 'image'] : ['image'];
  }
  if (stream && (model.provider === 'openai-compatible' || model.provider === 'openrouter'
    || model.provider === 'azure' || model.provider === 'mistral' || model.provider === 'groq' || model.provider === 'deepseek')) {
    // OpenAI-shaped streaming APIs do not include final token usage by
    // default. Request it explicitly so the chat's Context/Cost line is
    // based on upstream counts instead of staying at zero.
    body.stream_options = { include_usage: true };
  }
  if (stream && model.provider === 'openrouter') {
    // OpenRouter only includes its authoritative billed `usage.cost` when
    // asked. Prefer that over local pricing when present.
    body.usage = { include: true };
  }
  // OpenAI-family prompt caching. The upstream caches prompt prefixes
  // automatically, but it can only serve a warm cache when consecutive
  // requests of one conversation land on the same machine. `prompt_cache_key`
  // is the documented routing hint for exactly that: a stable key per
  // conversation raises the hit rate, and the hits are already reported back
  // through `prompt_tokens_details.cached_tokens` (see src/usage.js). The key
  // is supplied by the caller (src/ai-stream.js) because only it knows the
  // chat id; a request with no chat omits the field.
  const cacheKey = requestOpts && requestOpts.promptCacheKey;
  if (cacheKey && PROMPT_CACHE_KEY_PROVIDERS.has(model.provider)) {
    body.prompt_cache_key = String(cacheKey);
  }
  // Azure OpenAI requires an `api-version` query parameter on every
  // request. The provider form lets the user set model.apiVersion
  // (defaults to the ENDPOINTS default below); an explicit query
  // already present in the base URL wins. Azure's URL shape is
  // https://<res>.openai.azure.com/openai/deployments/<deploy>/chat/
  // completions?api-version=<version> — the query goes on the joined
  // deployment URL (after the /chat/completions suffix).
  let effectiveUrl = joinUrl(baseUrl, ENDPOINTS['openai-compatible'].chatPath);
  if (model.provider === 'azure') {
    const apiVersion = (model && model.apiVersion)
      || (def && def.apiVersion)
      || '2024-10-21';
    if (effectiveUrl.indexOf('api-version=') < 0) {
      const separator = effectiveUrl.indexOf('?') >= 0 ? '&' : '?';
      effectiveUrl = effectiveUrl + separator + 'api-version=' + encodeURIComponent(apiVersion);
    }
  }
  const router = model.provider === 'openrouter';
  // Scoped values already passed model-fields. If the catalog is attached
  // directly (e.g. live models), respect its allowlist here as well.
  const sp = model.supportedParameters;
  const supports = key => !router || !sp || (Array.isArray(sp) ? sp.includes(key) : Object.hasOwn(sp, key) && sp[key] !== false);
  Object.assign(body, samplingOptions(model, {
    temperature: 'temperature', top_p: 'top_p', frequency_penalty: 'frequency_penalty',
    presence_penalty: 'presence_penalty', stop: 'stop',
    seed: model.provider === 'mistral' ? 'random_seed' : 'seed',
    ...(router ? { top_k: 'top_k', min_p: 'min_p', repetition_penalty: 'repetition_penalty' } : {})
  }, supports));
  if (router && supports('verbosity') && ['low', 'medium', 'high'].includes(model.verbosity)) body.verbosity = model.verbosity;
  // The stream loop attaches specs only for non-image chat requests.
  if (Array.isArray(specs) && specs.length && !body.modalities?.includes('image') &&
      typeof model.parallelToolCalls === 'boolean' && supports('parallel_tool_calls')) {
    body.parallel_tool_calls = model.parallelToolCalls;
  }
  const tl = String(model.thinkingLevel || '').trim();
  const disabled = /^(off|none)$/i.test(tl);
  if (router && (supports('reasoning') || supports('reasoning_effort') || supports('include_reasoning'))) {
    const budget = positiveInteger(tl);
    if (budget) body.reasoning = { max_tokens: budget };
    else if (disabled && !model.reasoningMandatory) body.reasoning = { enabled: false };
    else if (tl === 'on') body.reasoning = { enabled: true };
    else if (!disabled && /^[a-z_-]+$/i.test(tl)) body.reasoning = { effort: tl };
  } else if (model.provider === 'deepseek' && disabled) {
    body.thinking = { type: 'disabled' };
  } else if (!router && /^[a-z_-]+$/i.test(tl)) {
    body.reasoning_effort = disabled ? 'none' : tl;
  }
  const maxOut = positiveInteger(model.maxOutputTokens);
  if (maxOut && (supports('max_completion_tokens') || supports('max_tokens'))) {
    const legacy = ['mistral', 'deepseek'].includes(model.provider);
    body[legacy ? 'max_tokens' : 'max_completion_tokens'] = maxOut;
  }
  if (model.provider === 'openrouter' && model.imageEndpoint === 'images') {
    const refs = model.supportedParameters && model.supportedParameters.input_references;
    const inputReferences = messages.flatMap((message) => Array.isArray(message.content)
    ? message.content.filter((part) => part && part.type === 'image_url') : []);
    if (refs && ((Number(refs.min) > inputReferences.length)
    || (Number.isFinite(Number(refs.max)) && inputReferences.length > Number(refs.max)))) {
    throw Object.assign(new Error('Selected image count does not fit this model\'s input_references limits.'), { code: 'EBADINPUT' });
    }
    if (inputReferences.length && model.supportedParameters && !refs) {
    throw Object.assign(new Error('This image model does not support reference images.'), { code: 'EBADINPUT' });
    }
    return { url: joinUrl(baseUrl, '/images'), headers,
    body: { model: model.id, prompt: imagePrompt(messages), n: 1, stream: false,
      ...(inputReferences.length ? { input_references: inputReferences } : {}) }, responseFormat: 'json', expectsImage: true };
  }
  return {
    url: effectiveUrl,
    headers,
    body,
    expectsImage: !!(body.modalities && body.modalities.includes('image'))
  };
}

function openAIContentToAnthropic(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (!part || typeof part !== 'object') return { type: 'text', text: String(part || '') };
    if (part.type === 'text') return { type: 'text', text: part.text || '' };
    if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
      const m = part.image_url.url.match(/^data:([^;]+);base64,(.*)$/);
      if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
    }
    return { type: 'text', text: '' };
  }).filter((part) => part.type !== 'text' || part.text);
}

function openAIContentToGeminiParts(content) {
  if (!Array.isArray(content)) return [{ text: content == null ? '' : String(content) }];
  return content.map((part) => {
    if (!part || typeof part !== 'object') return { text: String(part || '') };
    if (part.type === 'text') return { text: part.text || '' };
    if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
      const m = part.image_url.url.match(/^data:([^;]+);base64,(.*)$/);
      if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
    }
    return { text: '' };
  }).filter((part) => part.text || part.inlineData);
}

function systemContentText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part == null) return '';
      if (typeof part === 'string') return part;
      if (typeof part === 'object' && part.type === 'text') return part.text || '';
      return '';
    }).filter(Boolean).join('\n');
  }
  return String(content);
}

// openAIToolsToAnthropic(specs) -> [{ name, description, input_schema }]
// Converts the OpenAI-shaped tool specs ({ type:'function',
// function:{ name, description, parameters } }) into Anthropic's native
// tool form. The `parameters` block is already JSON Schema, which is
// exactly what Anthropic's input_schema expects.
function openAIToolsToAnthropic(specs) {
  return (Array.isArray(specs) ? specs : [])
    .map((s) => {
      const fn = s && s.function;
      if (!fn || typeof fn.name !== 'string' || !fn.name) return null;
      return {
        name: fn.name,
        description: typeof fn.description === 'string' ? fn.description : '',
        input_schema: fn.parameters || { type: 'object', properties: {} }
      };
    })
    .filter(Boolean);
}

// openAIMessageToAnthropic(m) -> Anthropic message | null
// Converts one OpenAI-shaped conversation message to the Anthropic shape:
//   - assistant + tool_calls -> text block (when present) + tool_use blocks
//   - role 'tool'            -> user message with a tool_result block
//   - everything else        -> role + content converted via
//                               openAIContentToAnthropic (images etc.)
// Returns null for a message with no representable content.
function openAIMessageToAnthropic(m) {
  if (!m || typeof m !== 'object') return null;
  if (m.role === 'tool') {
    // OpenAI tool-result -> Anthropic tool_result block inside a user
    // message. tool_use_id must reference a prior tool_use block's id
    // in the same conversation; the tool loop preserves the upstream id
    // across the assistant(tool_use) -> tool_result round trip.
    return {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: m.tool_call_id || m.toolCallId || '',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content == null ? '' : m.content)
      }]
    };
  }
  if (m.role === 'assistant') {
    const blocks = [];
    const toolUses = [];
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const fn = tc.function || {};
        let input = {};
        if (typeof fn.arguments === 'string') {
          try { input = JSON.parse(fn.arguments); } catch { input = {}; }
        } else if (fn.arguments && typeof fn.arguments === 'object') {
          input = fn.arguments;
        }
        toolUses.push({ type: 'tool_use', id: tc.id || undefined, name: fn.name || 'tool', input });
      }
    }
    // A live tool round recorded Anthropic's own content blocks (thinking
    // with signatures, text, tool_use slots) in the order they streamed.
    // Replay that order exactly; the tool_use slots take this message's
    // calls, whose ids the loop may have rewritten.
    if (Array.isArray(m.anthropicBlocks) && m.anthropicBlocks.length) {
      let next = 0;
      for (const b of m.anthropicBlocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use') { if (next < toolUses.length) blocks.push(toolUses[next++]); }
        else if (b.type === 'thinking') blocks.push({ type: 'thinking', thinking: b.thinking || '', signature: b.signature || '' });
        else if (b.type === 'redacted_thinking') blocks.push({ type: 'redacted_thinking', data: b.data || '' });
        else if (b.type === 'text' && b.text) blocks.push({ type: 'text', text: b.text });
      }
      blocks.push(...toolUses.slice(next));
      return blocks.length ? { role: 'assistant', content: blocks } : null;
    }
    if (typeof m.content === 'string' && m.content) blocks.push({ type: 'text', text: m.content });
    else if (Array.isArray(m.content)) blocks.push(...openAIContentToAnthropic(m.content));
    blocks.push(...toolUses);
    if (!blocks.length) return null;
    return { role: 'assistant', content: blocks };
  }
  const content = openAIContentToAnthropic(m.content);
  if (content == null || content === '') return null;
  return { role: m.role || 'user', content };
}

// markLastMessage(messages) — add a cache_control breakpoint to the last
// converted message. The whole request up to and including the current turn
// is then written to the cache, and the next request (the next tool round or
// the next user turn) replays it byte-identically and reads it at the
// discounted rate. Marking an earlier message instead leaves the newest one
// — usually a large tool result — billed at the full input rate now and
// again as a cache write on the next request. Plain-text messages are
// wrapped in a text block because cache_control is only honored on object
// blocks; thinking blocks cannot carry a marker, so the last other block is
// used.
function markLastMessage(messages) {
  const target = messages[messages.length - 1];
  if (!target || !target.content) return;
  if (!Array.isArray(target.content)) {
    target.content = [{ type: 'text', text: String(target.content), cache_control: { type: 'ephemeral' } }];
    return;
  }
  for (let i = target.content.length - 1; i >= 0; i--) {
    const block = target.content[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
    if (!block.cache_control) block.cache_control = { type: 'ephemeral' };
    return;
  }
}

// isOpenRouterAnthropicModel(model) — true for a Claude model routed
// through OpenRouter. OpenRouter forwards Anthropic prompt caching but
// only when the OpenAI-shaped request carries explicit `cache_control`
// breakpoints on message content blocks; the vanilla OpenAI body has
// none, so Claude-via-OpenRouter never gets a cache hit without this.
// The slug is vendor-prefixed (`anthropic/claude-...`); we match the
// vendor prefix so every current and future Claude slug is covered.
function isOpenRouterAnthropicModel(model) {
  return !!(model && model.provider === 'openrouter'
    && typeof model.id === 'string'
    && /^anthropic\//i.test(model.id));
}

// markOpenAIMessageCache(message) — add a cache_control breakpoint to an
// OpenAI-shaped message by wrapping/annotating its content parts. Mirrors
// markLastMessage but for the OpenAI content shape OpenRouter
// consumes: a plain string is wrapped in a single text part, and the last
// part of an existing array gets the marker. Returns a NEW message object
// so the caller never mutates the shared conversation array.
function markOpenAIMessageCache(message) {
  if (!message || message.content == null) return message;
  if (typeof message.content === 'string') {
    if (!message.content) return message;
    return Object.assign({}, message, {
      content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }]
    });
  }
  if (Array.isArray(message.content) && message.content.length) {
    const parts = message.content.map((p) => (p && typeof p === 'object') ? Object.assign({}, p) : p);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i] && typeof parts[i] === 'object') {
        if (!parts[i].cache_control) parts[i].cache_control = { type: 'ephemeral' };
        break;
      }
    }
    return Object.assign({}, message, { content: parts });
  }
  return message;
}

// injectOpenRouterAnthropicCache(messages) — return a copy of the
// conversation with cache_control breakpoints placed the same way
// buildAnthropicRequest places them on the native path: the LAST system
// message (the stable profile + agent files + custom prompt block) and
// the last message (so the whole request is written to the cache and the
// next request reads it). The input array is never mutated.
function injectOpenRouterAnthropicCache(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const out = messages.slice();
  // Last system message → cache the stable system prefix.
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] && out[i].role === 'system') { out[i] = markOpenAIMessageCache(out[i]); break; }
  }
  // Last message → cache system + tools + the whole conversation. Walk back
  // to the deepest message that can actually carry a breakpoint: an
  // assistant tool-call message has `content: null` (the OpenAI shape keeps
  // tool calls in `tool_calls`, not in content), and cache_control is only
  // honored on a content block.
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (!m || m.role === 'system' || m.content == null || m.content === '') continue;
    out[i] = markOpenAIMessageCache(out[i]);
    break;
  }
  return out;
}

// anthropicModelTraits(id) -> { known, maxOutput, thinking, efforts, bindsThinking }
//
// What a Claude model accepts, read from its id (first-party
// `claude-opus-4-7`, dotted catalog ids such as `claude-opus-4.5`, Bedrock's
// `anthropic.` prefix and dated snapshots all parse). `thinking` is
//   'adaptive' — `thinking: { type: 'adaptive' }` + `output_config.effort`;
//                a `budget_tokens` request is rejected with a 400 on
//                Opus 4.7+, Sonnet 5+ and every Claude 5 model
//   'budget'   — `thinking: { type: 'enabled', budget_tokens }`
//   'none'     — no extended thinking (Claude 3.5 and older)
// `maxOutput` is the model's output ceiling, used to size the default
// `max_tokens`. An id that is not a Claude model (an Anthropic-compatible
// proxy serving another family) keeps the budget form and a moderate cap
// that such endpoints accept. `bindsThinking` marks the models that check a
// replayed thinking block against the conversation that produced it
// (Fable/Mythos 5.1+, Opus/Sonnet/Haiku 5.5+). `canDisable`: thinking can be
// turned off; the others answer 400 to `disabled`. `sampling`: temperature,
// top_p and top_k are accepted (Claude 4.7 and later answer 400).
function anthropicModelTraits(id) {
  const s = String(id || '').toLowerCase();
  let family = '';
  let major = 0;
  let minor = 0;
  let m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d{1,2})(?!\d))?/.exec(s);
  if (m) { family = m[1]; major = Number(m[2]); minor = Number(m[3] || 0); }
  else if ((m = /claude-(\d+)(?:[.-](\d))?-(opus|sonnet|haiku)/.exec(s))) {
    family = m[3]; major = Number(m[1]); minor = Number(m[2] || 0);
  }
  const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
  if (!family) {
    if (/claude/.test(s)) return { known: false, maxOutput: 64000, thinking: 'adaptive', efforts: ALL, canDisable: false, sampling: false };
    return { known: false, maxOutput: 16000, thinking: 'budget', efforts: [], canDisable: true, sampling: true };
  }
  if (family === 'fable' || family === 'mythos' || major >= 5) {
    const bindsThinking = major > 5 || (major === 5 && minor >= (family === 'fable' || family === 'mythos' ? 1 : 5));
    const canDisable = major === 5 && (family === 'haiku' || ((family === 'opus' || family === 'sonnet') && minor < 5));
    return { known: true, maxOutput: 128000, thinking: 'adaptive', efforts: ALL, bindsThinking, canDisable, sampling: false };
  }
  if (major === 4) {
    if (minor >= 7) return { known: true, maxOutput: 128000, thinking: 'adaptive', efforts: ALL, canDisable: true, sampling: false };
    if (minor === 6) return { known: true, maxOutput: 128000, thinking: 'adaptive', efforts: ['low', 'medium', 'high', 'max'], canDisable: true, sampling: true };
    if (family === 'opus' && minor < 5) return { known: true, maxOutput: 32000, thinking: 'budget', efforts: [], canDisable: true, sampling: true };
    return { known: true, maxOutput: 64000, thinking: 'budget', efforts: [], canDisable: true, sampling: true };
  }
  if (major === 3 && minor >= 7) return { known: true, maxOutput: 64000, thinking: 'budget', efforts: [], canDisable: true, sampling: true };
  if (major === 3 && minor >= 5) return { known: true, maxOutput: 8192, thinking: 'none', efforts: [], canDisable: true, sampling: true };
  return { known: true, maxOutput: 4096, thinking: 'none', efforts: [], canDisable: true, sampling: true };
}

// The beta that lets a request say what happens to a thinking block whose
// conversation changed since it was written.
const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01';

function isAnthropicHost(model) {
  if (!model || !model.baseUrl) return true;
  try { return new URL(model.baseUrl).hostname === 'api.anthropic.com'; } catch { return false; }
}

// replaysThinkingBlocks(model) — may a later turn send back the thinking
// blocks of earlier turns? Always right for the prompt cache, but a model that
// binds them answers 400 once anything before a block changed (a setting, a
// tool switched off). Anthropic's own API can be told to drop such a block
// instead; a proxy may not know that beta, so it gets the turns without them.
// OpenRouter's `reasoning_details` follow the same rule, and it cannot be told
// to drop one.
function replaysThinkingBlocks(model) {
  if (model && model.provider === 'openrouter') {
    const traits = anthropicModelTraits(model.id);
    return !/claude/i.test(model.id) || (traits.known && !traits.bindsThinking);
  }
  if (!model || model.provider !== 'anthropic') return false;
  return !anthropicModelTraits(model.id).bindsThinking || isAnthropicHost(model);
}

// anthropicThinkingFor(model) — the picker's thinking descriptor for one
// catalog entry: effort levels for adaptive models, a raw budget for the
// older ones, nothing for models without extended thinking.
function anthropicThinkingFor(m) {
  const traits = anthropicModelTraits(m && m.id);
  if (traits.thinking === 'adaptive') return { kind: 'levels', levels: traits.efforts.slice() };
  if (traits.thinking === 'budget') return { kind: 'budget' };
  return undefined;
}

// anthropicEffort(level, efforts) — map a chat's thinking level onto an
// adaptive model's `output_config.effort`. A raw token budget (the older
// models' setting, still stored on chats and agents) maps to the nearest
// effort; a level the model lacks steps down to the closest one it has.
function anthropicEffort(level, efforts) {
  const tl = String(level || '').trim().toLowerCase();
  if (!tl || tl === 'none' || tl === 'off') return '';
  let effort = tl;
  if (tl === 'minimal') effort = 'low';
  else if (/^\d+$/.test(tl)) {
    const n = parseInt(tl, 10);
    if (!(n > 0)) return '';
    effort = n <= 4096 ? 'low' : n <= 12000 ? 'medium' : n <= 32000 ? 'high' : 'xhigh';
  }
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  if (!order.includes(effort)) return '';
  if (efforts.includes(effort)) return effort;
  for (let i = order.indexOf(effort); i >= 0; i--) if (efforts.includes(order[i])) return order[i];
  return efforts[0] || '';
}

// mergeAnthropicToolResults(messages) — fold the tool_result messages of
// one round into a single user message. The tool loop appends one `tool`
// message per call; Anthropic expects every result of a round together
// (split results teach the model to stop making parallel calls). Other user
// content (image follow-ups, the next prompt) stays in its own message.
function mergeAnthropicToolResults(messages) {
  const onlyToolResults = (msg) => msg && msg.role === 'user' && Array.isArray(msg.content)
    && msg.content.length > 0 && msg.content.every((b) => b && b.type === 'tool_result');
  const out = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (onlyToolResults(prev) && onlyToolResults(msg)) {
      out[out.length - 1] = { role: 'user', content: prev.content.concat(msg.content) };
    } else {
      out.push(msg);
    }
  }
  return out;
}

// anthropicModelId(model) — Anthropic's ids have no dots, but this app's catalog
// once offered `claude-haiku-4.5`, and saved chats still name it. A proxy keeps
// whatever id it was given.
function anthropicModelId(model) {
  const id = String(model.id || '');
  return isAnthropicHost(model) && /^claude-/.test(id) ? id.replace(/(\d)\.(?=\d)/g, '$1-') : model.id;
}

function buildAnthropicRequest(model, messages, stream, specs) {
  const systemMsgs = messages.filter(m => m.role === 'system');
  const systemContent = systemMsgs.map(m => systemContentText(m.content)).filter(Boolean).join('\n\n');
  const chatMessages = messages.filter(m => m.role !== 'system');
  const maxOutputNum = positiveInteger(model.maxOutputTokens);
  // Prompt caching is generally available on the Messages API.
  // Convert the conversation to Anthropic's native shape: assistant
  // tool_calls become tool_use blocks, `tool` role messages become
  // tool_result user messages. Without this conversion the multi-turn
  // tool loop could never run against Claude. Conversion happens first
  // because empty segments drop out — the message breakpoint below must
  // target the array actually sent upstream.
  const convertedMessages = mergeAnthropicToolResults(chatMessages.map(openAIMessageToAnthropic).filter(Boolean));
  const traits = anthropicModelTraits(model.id);
  // Without an explicit cap, ask for the model's room: a streamed reply
  // has no HTTP timeout to fear, and a low default (this used to be 1024)
  // silently cut answers and tool arguments short.
  const defaultMaxTokens = stream ? Math.min(64000, traits.maxOutput) : Math.min(16000, traits.maxOutput);
  // Cache breakpoint on the last message. Anthropic only honors a
  // cache_control marker when the prompt prefix before it reaches the
  // per-model minimum cacheable length (512 to 4096 tokens depending on the
  // model). The system block alone — and even the system block plus a small
  // tool set — is often below that, so a system-only breakpoint is silently
  // ignored. The last-message breakpoint covers system + tools + the whole
  // conversation, so the next request reads all of it from the cache, even
  // with every tool switched off.
  markLastMessage(convertedMessages);
  const body = {
    model: anthropicModelId(model),
    max_tokens: maxOutputNum || defaultMaxTokens,
    // Anthropic prompt caching: the system message (profile + agent files +
    // custom prompt + feature summary) is stable across every turn of a
    // multi-tool conversation, so marking it with cache_control means the
    // second and subsequent turns read it from cache (~90% discount).
    // The system block is sent as an array so the cache_control field is
    // accepted; a plain string would silently ignore it.
    system: systemContent
      ? [{ type: 'text', text: systemContent, cache_control: { type: 'ephemeral' } }]
      : undefined,
    messages: convertedMessages,
    stream: !!stream
  };
  // Native Anthropic tools, converted from the same OpenAI-shaped specs
  // the other providers advertise. Marking the LAST tool definition with
  // cache_control extends the cached prefix far past the system block, so
  // the tool marker alone usually clears the minimum cacheable length.
  // The last-message breakpoint above still applies for requests
  // whose prefix is short (no tools, or a small tool set).
  const tools = openAIToolsToAnthropic(specs);
  if (tools.length) {
    body.tools = tools;
    body.tools[body.tools.length - 1].cache_control = { type: 'ephemeral' };
  }
  // Thinking. Current models (Opus 4.6+, Sonnet 5+, every Claude 5) take
  // adaptive thinking with an effort level and reject `budget_tokens`;
  // their thinking text is omitted by default, so `display: 'summarized'`
  // keeps the chat's Thinking block filling in. Older models take a raw
  // token budget: "low"=2048, "medium"=8192, "high"=16384, or a number.
  // An empty level sends no thinking field (the model's default).
  // Thinking that cannot be turned off runs at the lowest effort instead.
  const off = ['off', 'none'].includes(String(model.thinkingLevel || '').trim());
  const disabled = off && traits.canDisable;
  if (disabled && traits.thinking !== 'none') {
    body.thinking = { type: 'disabled' };
  } else if (off && traits.thinking === 'adaptive') {
    body.output_config = { effort: 'low' };
  } else if (model.thinkingLevel && traits.thinking === 'adaptive') {
    const effort = anthropicEffort(model.thinkingLevel, traits.efforts);
    if (effort) {
      body.thinking = { type: 'adaptive', display: 'summarized' };
      body.output_config = { effort };
    }
  } else if (model.thinkingLevel && traits.thinking === 'budget') {
    const tl = String(model.thinkingLevel).trim();
    let budget = 0;
    if (tl === 'low' || tl === 'minimal') budget = 2048;
    else if (tl === 'medium') budget = 8192;
    else if (tl === 'high' || tl === 'xhigh' || tl === 'max') budget = 16384;
    else budget = positiveInteger(tl) || 0;
    if (budget > 0) {
    // The budget is capped so a bogus "999999" from a project file cannot
    // ask for an absurd thinking window (Anthropic's minimum is 1024), and
    // so budget plus answer room stays within the model's output ceiling.
    // max_tokens must clear the thinking budget with room left for the
    // answer and any tool arguments; 256 tokens of headroom truncated
    // most replies, so at least 4096 are kept beyond the budget.
    const capped = Math.max(1024, Math.min(budget, 100000, traits.maxOutput - 4096));
    body.thinking = { type: 'enabled', budget_tokens: capped };
    if (body.max_tokens < capped + 4096) body.max_tokens = capped + 4096;
    }
  }
  Object.assign(body, samplingOptions(model, { stop: 'stop_sequences' }));
  // Settings, tools and tagged files can change between turns, which breaks
  // the binding of every later thinking block. Drop those instead of failing.
  let beta = '';
  if (traits.bindsThinking && isAnthropicHost(model) && hasThinkingBlock(convertedMessages)) {
    if (disabled) {
      // block_binding needs adaptive thinking; without thinking, send none.
      for (const m of convertedMessages) if (m.role === 'assistant' && Array.isArray(m.content)) m.content = m.content.filter((b) => !isThinkingBlock(b));
      body.messages = convertedMessages.filter((m) => !Array.isArray(m.content) || m.content.length);
    } else {
      body.thinking = Object.assign({ type: 'adaptive' }, body.thinking, { block_binding: { prefix_mismatch_behavior: 'drop_block' } });
      beta = THINKING_BINDING_BETA;
    }
  }
  if (traits.sampling && (!body.thinking || disabled)) {
    const sampling = samplingOptions(model, { temperature: 'temperature', top_p: 'top_p', top_k: 'top_k' });
    // Claude rejects simultaneous temperature and nucleus sampling.
    if (sampling.temperature != null) delete sampling.top_p;
    Object.assign(body, sampling);
  }
  return {
    // model.baseUrl wins when set, so test mocks and Anthropic-compatible
    // proxies (Bedrock, Vertex, Foundry) can route the call. Production
    // Anthropic usage leaves baseUrl unset, in which case the
    // per-provider default applies.
    url: joinUrl(model.baseUrl || ENDPOINTS.anthropic.baseUrl, ENDPOINTS.anthropic.chatPath),
    headers: {
      'Content-Type': 'application/json',
      ...ENDPOINTS.anthropic.authHeader(credential(model), model),
      ...(beta ? { 'anthropic-beta': beta } : {})
    },
    body
  };
}

const isThinkingBlock = (b) => !!b && (b.type === 'thinking' || b.type === 'redacted_thinking');
const hasThinkingBlock = (list) => list.some((m) => Array.isArray(m.content) && m.content.some(isThinkingBlock));

// Gemini 3 and later refuse a function call sent back without the signature it
// came with. This documented value stands in for a call another model made.
const GEMINI_NO_SIGNATURE = 'skip_thought_signature_validator';

// geminiThinks(model) — may the request ask for thought summaries? A model that
// does not think refuses it.
function geminiThinks(model) {
  if (/image|tts|audio|live|banana|2\.5-flash-lite/i.test(model.id)) return false;
  return !!model.thinking || /gemini-(2\.5|[3-9]|[a-z]+$|(pro|flash|flash-lite)-latest$)/i.test(model.id);
}

// geminiContents(model, messages) — the conversation in Gemini's shape. Tool
// calls are `functionCall` parts of a model turn; the results of one round
// share the turn right after it.
function geminiContents(model, messages) {
  const signed = /^gemini-(?![12]\b)/i.test(model.id);
  const out = [];
  const add = (role, parts, kind) => {
    if (!parts.length) return;
    const last = out[out.length - 1];
    // A function call must directly follow a user turn, so two model turns in
    // a row become one.
    if (last && last.role === role && (role === 'model' || (kind && last.kind === kind))) last.parts.push(...parts);
    else out.push({ role, parts, kind });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const text = typeof m.content === 'string' ? m.content : systemContentText(m.content);
      add('user', [{ functionResponse: { id: m.tool_call_id || undefined, name: m.name || 'tool', response: { result: text } } }], 'results');
    } else if (m.role === 'assistant') {
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const parts = m.content || !calls.length ? openAIContentToGeminiParts(m.content) : [];
      calls.forEach((c, index) => {
        let args = {};
        try { args = JSON.parse(c.function.arguments); } catch { /* unreadable arguments */ }
        if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
        const thoughtSignature = c.thoughtSignature || (signed && index === 0 ? GEMINI_NO_SIGNATURE : undefined);
        parts.push({ functionCall: { id: c.id || undefined, name: c.function.name, args }, ...(thoughtSignature ? { thoughtSignature } : {}) });
      });
      add('model', parts);
    } else {
      add('user', openAIContentToGeminiParts(m.content));
    }
  }
  return out.map(({ role, parts }) => ({ role, parts }));
}

function openAIToolsToGemini(specs) {
  const functionDeclarations = (Array.isArray(specs) ? specs : [])
    .map((s) => s && s.function)
    .filter((fn) => fn && fn.name)
    .map((fn) => ({ name: fn.name, description: fn.description || fn.name, ...(fn.parameters ? { parametersJsonSchema: fn.parameters } : {}) }));
  return functionDeclarations.length ? [{ functionDeclarations }] : null;
}

function buildGeminiRequest(model, messages, stream, specs) {
  const methods = Array.isArray(model.generationMethods) ? model.generationMethods : [];
  const imagen = /^imagen/i.test(model.id) || (methods.includes('predict') && !methods.includes('generateContent'));
  if (imagen) {
    if (messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part && part.type === 'image_url'))) {
      throw Object.assign(new Error('Imagen predict does not support image inputs here; choose a Gemini image-chat model.'), { code: 'EBADINPUT' });
    }
    return {
      url: joinUrl(geminiBase(model), '/v1beta/models/' + encodeURIComponent(model.id) + ':predict'),
      headers: { 'Content-Type': 'application/json', ...ENDPOINTS.gemini.authHeader(credential(model)) },
      body: { instances: [{ prompt: imagePrompt(messages) }], parameters: { sampleCount: 1 } },
      responseFormat: 'json', expectsImage: true
    };
  }
  // Gemini uses ?alt=sse for streaming responses.
  const url = joinUrl(geminiBase(model), '/v1beta/models/' + encodeURIComponent(model.id) + ':' + (stream ? 'streamGenerateContent?alt=sse' : 'generateContent'));
  const systemMsgs = messages.filter(m => m.role === 'system');
  // systemContentText handles both shapes a system message can take: a
  // plain string, and the block array the subagent runner pushes
  // (`[{ type: 'text', text }]`). Joining `m.content` directly sent
  // "[object Object]" as the entire system instruction.
  const systemContent = systemMsgs.map(m => systemContentText(m.content)).filter(Boolean).join('\n\n');
  const body = { contents: geminiContents(model, messages) };
  const image = (Array.isArray(model.outputModalities) && model.outputModalities.includes('image')) || /(^|-)image($|-)/i.test(model.id);
  const config = samplingOptions(model, {
    temperature: 'temperature', top_p: 'topP', top_k: 'topK', seed: 'seed',
    frequency_penalty: 'frequencyPenalty', presence_penalty: 'presencePenalty', stop: 'stopSequences'
  });
  if (image) config.responseModalities = ['TEXT', 'IMAGE'];
  // Image models and the older Gemma models take no function declarations.
  const tools = image || /^gemma-[123]/i.test(model.id) ? null : openAIToolsToGemini(specs);
  if (tools) body.tools = tools;
  const maxOut = positiveInteger(model.maxOutputTokens);
  if (maxOut) config.maxOutputTokens = maxOut;
  if (systemContent) body.systemInstruction = { role: 'system', parts: [{ text: systemContent }] };
  // Inject thinking budget for Gemini 2.5+ models. The thinking level
  // maps to generationConfig.thinkingConfig.thinkingBudget. Known
  // presets: "low"=2048, "medium"=8192, "high"=16384; a plain number
  // string is used directly. Empty string leaves thinking at the
  // upstream default (dynamic).
  if (model.thinkingLevel) {
    const tl = String(model.thinkingLevel).trim();
    let budget = 0;
    if (tl === 'low') budget = 2048;
    else if (tl === 'medium') budget = 8192;
    else if (tl === 'high') budget = 16384;
    else budget = positiveInteger(tl) || 0;
    if (budget > 0 || (['off', 'none'].includes(tl) && /gemini-2\.5-flash/i.test(model.id))) {
      config.thinkingConfig = { thinkingBudget: budget };
    }
  }
  // Thoughts come back only on request, and only while thinking is on.
  if (geminiThinks(model) && config.thinkingConfig?.thinkingBudget !== 0) {
    config.thinkingConfig = { ...config.thinkingConfig, includeThoughts: true };
  }
  if (Object.keys(config).length) body.generationConfig = config;
  return {
    url,
    headers: { 'Content-Type': 'application/json', ...ENDPOINTS.gemini.authHeader(credential(model)) },
    body,
    expectsImage: image
  };
}

function buildOllamaRequest(model, messages, stream) {
  // Ollama's /api/chat takes OpenAI-shaped messages but expects `content`
  // to be a string: a block array (the subagent runner's system message)
  // is rejected or mis-parsed upstream. Flatten the same way the Anthropic
  // and Gemini builders do.
  const normalized = messages.map((m) => (
    m && Array.isArray(m.content)
      ? Object.assign({}, m, { content: systemContentText(m.content),
        ...(m.content.some((part) => part && part.type === 'image_url') ? {
          images: m.content.filter((part) => part && part.type === 'image_url')
            .map((part) => part.image_url.url.replace(/^data:[^;]+;base64,/, ''))
        } : {}) })
      : m
  ));
  const body = { model: model.id, messages: normalized, stream: !!stream };
  const tl = String(model.thinkingLevel || '').trim();
  if (tl) body.think = tl !== 'off' && tl !== 'none';
  const options = samplingOptions(model, {
    temperature: 'temperature', top_p: 'top_p', top_k: 'top_k', min_p: 'min_p',
    repetition_penalty: 'repeat_penalty', seed: 'seed', stop: 'stop'
  });
  const maxOut = positiveInteger(model.maxOutputTokens);
  if (maxOut) options.num_predict = maxOut;
  if (Object.keys(options).length) body.options = options;
  return {
    url: joinUrl(model.baseUrl || ENDPOINTS.ollama.baseUrl, ENDPOINTS.ollama.chatPath),
    headers: { 'Content-Type': 'application/json' },
    body
  };
}

const BUILDERS = {
  ...cli.builders,
  'codex': codex.buildRequest,
  'openai-compatible': buildOpenAIRequest,
  'anthropic': buildAnthropicRequest,
  'gemini': buildGeminiRequest,
  'ollama': buildOllamaRequest,
  'github-copilot': buildOpenAIRequest, // same shape; ENOAUTH gate above
  'openrouter':       buildOpenAIRequest,  // same shape; apikey-only, reuses staticHeaders
  'azure':            buildOpenAIRequest,  // OpenAI-shaped; api-version appended below
  'mistral':          buildOpenAIRequest,
  'groq':             buildOpenAIRequest,
  'deepseek':         buildOpenAIRequest
};

// ---- Event parsers -----------------------------------------------------
// Each parser reads one event from the upstream and emits zero or more
// normalized events. The normalized event names are:
//   message   -> { delta: 'text' }
//   reasoning -> { delta: 'thinking/reasoning text' }
//   done      -> { usage: { promptTokens, completionTokens } }
//   error     -> { code, message }
// Anything else from the upstream is passed through as `passthrough` so
// the UI can render it for debugging.

const PARSERS = {
  ...cli.parsers,
  // Parent integration: use codex.createParser() per upstream turn and call
  // finish() after EOF. A module-level stateful parser would mix chats.
  'codex': codex.parseEvent,
  'openai-compatible': parseOpenAISSE,
  'github-copilot':   parseOpenAISSE,
  'openrouter':       parseOpenAISSE,     // OpenAI-shaped SSE; [DONE] sentinel suppressed
  'azure':            parseOpenAISSE,
  'mistral':          parseOpenAISSE,
  'groq':             parseOpenAISSE,
  'deepseek':         parseOpenAISSE,
  'anthropic':        parseAnthropicSSE,
  'gemini':           parseGeminiSSE,
  'ollama':           parseOllamaNDJSON
};

function firstFiniteNumber(...values) {
  const n = firstFiniteNumberOrNull(...values);
  return n == null ? 0 : n;
}

function firstFiniteNumberOrNull(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (isFinite(n) && n >= 0) return n;
  }
  return null;
}

// firstStringField() is shared from src/util.js.

// contentPartEvents(content) — Mistral's reasoning models stream `content` as
// a list of parts: `{ type: 'thinking', thinking: [{ type: 'text', text }] }`
// and `{ type: 'text', text }`. One chunk can end the thinking and start the
// answer, so skipping lists loses the first characters of the reply.
function* contentPartEvents(content) {
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
      yield { name: 'message', data: { delta: part.text } };
    } else if (part?.type === 'thinking') {
      const text = Array.isArray(part.thinking)
        ? part.thinking.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
        : typeof part.thinking === 'string' ? part.thinking : '';
      if (text) yield { name: 'reasoning', data: { delta: text } };
    }
  }
}

function* parseOpenAISSE(eventName, data) {
  if (!data) return;
  // OpenAI uses the literal "[DONE]" as a stream terminator. Suppress it.
  if (data.trim() === '[DONE]') return;
  let obj;
  try { obj = JSON.parse(data); } catch { yield { name: 'passthrough', data: { raw: data } }; return; }
  if (obj.error) {
    yield { name: 'error', data: { code: 'EUPSTREAM', message: obj.error.message || String(obj.error) } };
    return;
  }
  const choice = obj.choices && obj.choices[0];
  const delta = choice && choice.delta;
  for (const item of Array.isArray(obj.data) ? obj.data : []) {
    const image = generatedImageEvent(item.b64_json || item.url, item.media_type || item.mime_type || 'image/png');
    if (image) yield image;
  }
  const message = delta || (choice && choice.message);
  for (const item of message && Array.isArray(message.images) ? message.images : []) {
    const image = generatedImageEvent(item.image_url && item.image_url.url || item.b64_json, item.mimeType || 'image/png');
    if (image) yield image;
  }
  if (!delta && message && typeof message.content === 'string') yield { name: 'message', data: { delta: message.content } };
  if (message && Array.isArray(message.content)) yield* contentPartEvents(message.content);
  const reasoning = firstStringField(delta, [
    'reasoning',
    'reasoning_content',
    'reasoningContent',
    'thinking',
    'thought',
    'chain_of_thought'
  ]);
  if (reasoning) {
    yield { name: 'reasoning', data: { delta: reasoning } };
  }
  // OpenRouter: the same reasoning with its signatures, to send back.
  if (delta && Array.isArray(delta.reasoning_details) && delta.reasoning_details.length) {
    yield { name: 'reasoning_details', data: delta.reasoning_details };
  }
  if (choice && choice.message) {
    const messageReasoning = firstStringField(choice.message, [
      'reasoning',
      'reasoning_content',
      'reasoningContent',
      'thinking',
      'thought',
      'chain_of_thought'
    ]);
    if (messageReasoning) yield { name: 'reasoning', data: { delta: messageReasoning } };
  }
  if (delta && typeof delta.content === 'string') {
    yield { name: 'message', data: { delta: delta.content } };
  }
  // OpenAI tool calls stream as a `delta.tool_calls` array. The id
  // appears on the first delta for a given index; subsequent deltas
  // fill in `function.name` and the streamed `function.arguments`
  // string. We accumulate by index and emit a `tool_call` event when
  // we see a `finish_reason === 'tool_calls'`.
  if (choice && Array.isArray(choice.delta && choice.delta.tool_calls)) {
    for (const tc of choice.delta.tool_calls) {
      yield { name: 'tool_call_delta', data: tc };
    }
  }
  if (choice && choice.finish_reason) {
    yield { name: 'finish', data: { reason: choice.finish_reason } };
  }
  if (obj.usage) {
    const promptTokens = firstFiniteNumber(
      obj.usage.prompt_tokens,
      obj.usage.input_tokens,
      obj.usage.promptTokens,
      obj.usage.inputTokens
    );
    const completionTokens = firstFiniteNumber(
      obj.usage.completion_tokens,
      obj.usage.output_tokens,
      obj.usage.completionTokens,
      obj.usage.outputTokens
    );
    // OpenAI and OpenAI-shaped providers report cache hits as a subset
    // of prompt_tokens. Accept snake_case, camelCase, DeepSeek's
    // prompt_cache_hit_tokens, and nested variants; OpenRouter and
    // compatible gateways may preserve any of these shapes.
    const promptDetails = obj.usage.prompt_tokens_details || obj.usage.promptTokensDetails || {};
    // Absent stays undefined: not reported is not the same as zero.
    const cacheReadTokens = firstFiniteNumberOrNull(
      promptDetails.cached_tokens,
      promptDetails.cachedTokens,
      obj.usage.cached_tokens,
      obj.usage.cachedTokens,
      obj.usage.prompt_cache_hit_tokens,
      obj.usage.promptCacheHitTokens
    );
    // Cache writes are a subset of prompt_tokens too. OpenRouter reports them
    // as prompt_tokens_details.cache_write_tokens for the models that bill a
    // write (Claude with the injected breakpoints, Gemini); LiteLLM-style
    // gateways pass Anthropic's cache_creation_input_tokens through. Without
    // them, local pricing charged the writes at the plain input rate and the
    // usage line never showed "written".
    const cacheCreationTokens = firstFiniteNumberOrNull(
      promptDetails.cache_write_tokens,
      promptDetails.cacheWriteTokens,
      obj.usage.cache_creation_input_tokens,
      obj.usage.cacheCreationInputTokens
    );
    const providerCost = firstFiniteNumberOrNull(
      obj.usage.cost,
      obj.usage.total_cost,
      obj.usage.totalCost
    );
    // OpenRouter additionally reports a cost split under cost_details
    // (docs: usage.cost_details.upstream_inference_prompt_cost /
    // completions_cost). Capture it so persisted segments can show a
    // real input/output cost breakdown instead of a bare total. Missing
    // cost fields stay null; otherwise an absent field would look like a
    // provider-authoritative $0.00 and suppress local pricing fallback.
    const cd = (obj.usage && obj.usage.cost_details) || {};
    const providerCostInput = firstFiniteNumberOrNull(
      cd.upstream_inference_prompt_cost,
      cd.prompt_cost,
      cd.input_cost
    );
    const providerCostOutput = firstFiniteNumberOrNull(
      cd.upstream_inference_completions_cost,
      cd.completion_cost,
      cd.completions_cost,
      cd.output_cost
    );
    // Reasoning tokens are a subset of completion_tokens. The tok/s line
    // leaves them out when the round streamed no reasoning text, since
    // their generation time is then outside the measured window.
    const completionDetails = obj.usage.completion_tokens_details || obj.usage.completionTokensDetails
      || obj.usage.output_tokens_details || obj.usage.outputTokensDetails || {};
    const reasoningTokens = firstFiniteNumber(
      completionDetails.reasoning_tokens,
      completionDetails.reasoningTokens
    );
    yield {
      name: 'done',
      data: {
        usage: { promptTokens, completionTokens, cacheReadTokens: cacheReadTokens ?? undefined, cacheCreationTokens: cacheCreationTokens ?? undefined, reasoningTokens },
        providerCost,
        providerCostInput,
        providerCostOutput
      }
    };
  }
}

// Some models routed through OpenRouter (notably MiniMax) occasionally put
// their private tool-call serialization in `delta.content` instead of using
// the OpenAI `delta.tool_calls` field. OpenRouter forwards that text verbatim:
//
//   ]<]minimax[>[<tool_call> ... <invoke name="search_files"> ...
//
// Parse that compatibility form only after a complete upstream turn. Keeping
// it out of parseOpenAISSE avoids interpreting ordinary XML/code examples as
// calls, and the MiniMax sentinel makes the fallback deliberately narrow.
function parseMiniMaxTextToolCalls(text) {
  const source = String(text || '');
  if (source.indexOf(']<]minimax[>[') < 0 || source.indexOf('<tool_call>') < 0) {
    return { text: source, calls: [] };
  }

  const calls = [];
  const blockRe = /\]<\]minimax\[>\[<tool_call>[\s\S]*?\]<\]minimax\[>\[<\/tool_call>/g;
  let match;
  while ((match = blockRe.exec(source))) {
    const block = match[0];
    const invoke = /<invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/.exec(block);
    if (!invoke) continue;
    const args = {};
    const argRe = /<([A-Za-z_][\w.-]*)>([\s\S]*?)<\/\1>/g;
    let arg;
    while ((arg = argRe.exec(invoke[2]))) {
      const value = arg[2].trim();
      try { args[arg[1]] = JSON.parse(value); }
      catch { args[arg[1]] = value; }
    }
    calls.push({
      id: 'call_minimax_' + (calls.length + 1),
      name: invoke[1],
      arguments: JSON.stringify(args)
    });
  }

  if (!calls.length) return { text: source, calls: [] };
  return { text: source.replace(blockRe, '').trim(), calls };
}

// parseAnthropicSSE(eventName, data, toolAcc) — Anthropic stream parser.
//
// The third argument is a shared per-turn accumulator for tool_use
// blocks. Anthropic streams a tool call as three separate frames:
//   content_block_start  (type: 'tool_use', id, name, input: {})
//   content_block_delta  (type: 'input_json_delta', partial_json: '...')
//   content_block_stop   (index of the finished block)
// The caller in src/ai-stream.js re-creates the generator for every SSE
// frame, so the accumulator must live outside the generator (one per
// upstream turn); a per-generator map is used for direct one-shot usage
// (tests). Each finished block is emitted as a `tool_call_delta` shaped
// like the OpenAI accumulator expects: { index, id, function: { name,
// arguments } }.
function* parseAnthropicSSE(eventName, data, toolAcc) {
  const acc = toolAcc || new Map();
  if (!data) return;
  let obj;
  try { obj = JSON.parse(data); } catch { yield { name: 'passthrough', data: { raw: data } }; return; }
  switch (obj.type) {
    case 'message_start':
      // usage is reported here for input tokens.
      if (obj.message && obj.message.usage) {
        const usage = obj.message.usage;
        const uncachedInputTokens = Number(usage.input_tokens) || 0;
        const cacheReadTokens = firstFiniteNumberOrNull(usage.cache_read_input_tokens) ?? undefined;
        const cacheCreationTokens = firstFiniteNumberOrNull(usage.cache_creation_input_tokens) ?? undefined;
        yield { name: 'usage_input', data: {
          // Anthropic reports three disjoint input buckets. Normalize them
          // to the provider-neutral contract where promptTokens is the full
          // prompt total; computeCost subtracts the cache buckets to recover
          // the full-rate, uncached portion.
          promptTokens: uncachedInputTokens + (cacheReadTokens || 0) + (cacheCreationTokens || 0),
          cacheReadTokens,
          cacheCreationTokens
        } };
      }
      break;
    case 'content_block_start': {
      // Every block is tracked so the round's assistant content can be
      // replayed in order: a tool round with thinking on must send its
      // thinking blocks (and their signatures) back unchanged, ahead of the
      // tool_use blocks they produced, or the follow-up request is refused.
      const block = obj.content_block || {};
      // Generation has begun. Thinking that is redacted or omitted and
      // tool arguments stream no user-facing delta, so the tok/s window
      // opens here rather than on the first visible text.
      yield { name: 'stream_start', data: {} };
      if (block.type === 'tool_use') {
        acc.set(obj.index, { kind: 'tool_use', id: block.id, name: block.name, partial: '' });
      } else if (block.type === 'thinking') {
        acc.set(obj.index, { kind: 'thinking', thinking: block.thinking || '', signature: block.signature || '' });
      } else if (block.type === 'redacted_thinking') {
        acc.set(obj.index, { kind: 'redacted_thinking', data: block.data || '' });
      } else if (block.type === 'text') {
        acc.set(obj.index, { kind: 'text', text: block.text || '' });
      }
      break;
    }
    case 'content_block_delta': {
      const entry = acc.get(obj.index);
      if (obj.delta && obj.delta.type === 'text_delta' && typeof obj.delta.text === 'string') {
        if (entry && entry.kind === 'text') entry.text += obj.delta.text;
        yield { name: 'message', data: { delta: obj.delta.text } };
      } else if (obj.delta && obj.delta.type === 'thinking_delta' && typeof obj.delta.thinking === 'string') {
        if (entry && entry.kind === 'thinking') entry.thinking += obj.delta.thinking;
        yield { name: 'reasoning', data: { delta: obj.delta.thinking } };
      } else if (obj.delta && obj.delta.type === 'signature_delta') {
        // Not user-facing, but required to replay the block in a tool round.
        if (entry && entry.kind === 'thinking' && typeof obj.delta.signature === 'string') entry.signature += obj.delta.signature;
      } else if (obj.delta && obj.delta.type === 'input_json_delta' && typeof obj.delta.partial_json === 'string') {
        if (entry && entry.kind === 'tool_use') entry.partial += obj.delta.partial_json;
      }
      break;
    }
    case 'content_block_stop': {
      const entry = acc.get(obj.index);
      if (!entry) break;
      acc.delete(obj.index);
      if (entry.kind === 'tool_use' && entry.name) {
        yield {
          name: 'tool_call_delta',
          data: {
            index: obj.index,
            id: entry.id || undefined,
            function: { name: entry.name, arguments: entry.partial || '{}' }
          }
        };
        yield { name: 'assistant_block', data: { type: 'tool_use' } };
      } else if (entry.kind === 'thinking') {
        yield { name: 'assistant_block', data: { type: 'thinking', thinking: entry.thinking, signature: entry.signature } };
      } else if (entry.kind === 'redacted_thinking') {
        yield { name: 'assistant_block', data: { type: 'redacted_thinking', data: entry.data } };
      } else if (entry.kind === 'text' && entry.text) {
        yield { name: 'assistant_block', data: { type: 'text', text: entry.text } };
      }
      break;
    }
    case 'message_delta':
      if (obj.usage && typeof obj.usage.output_tokens === 'number') {
        yield { name: 'usage_output', data: { completionTokens: obj.usage.output_tokens } };
      }
      // `max_tokens`, `refusal`, `pause_turn` and friends must reach the
      // tool loop (a cut-off tool call is not dispatched) and the chat UI
      // (a truncated reply is labelled). `tool_use` maps to the OpenAI name
      // the loop already filters out.
      if (obj.delta && typeof obj.delta.stop_reason === 'string' && obj.delta.stop_reason) {
        const reason = obj.delta.stop_reason === 'tool_use' ? 'tool_calls' : obj.delta.stop_reason;
        yield { name: 'finish', data: { reason } };
      }
      break;
    case 'message_stop':
      yield { name: 'done', data: {} };
      break;
    case 'error':
      yield { name: 'error', data: { code: 'EUPSTREAM', message: obj.error && obj.error.message || 'anthropic error' } };
      break;
  }
}

// `turn` ({ calls }) numbers the function calls across the frames of one upstream
// turn, like the Anthropic accumulator above.
function* parseGeminiSSE(eventName, data, turn = { calls: 0 }) {
  if (!data) return;
  let obj;
  try { obj = JSON.parse(data); } catch { yield { name: 'passthrough', data: { raw: data } }; return; }
  for (const item of Array.isArray(obj.predictions) ? obj.predictions : []) {
    const image = generatedImageEvent(item.bytesBase64Encoded, item.mimeType || 'image/png');
    if (image) yield image;
  }
  const cand = obj.candidates && obj.candidates[0];
  if (cand && cand.content && cand.content.parts) {
    for (const part of cand.content.parts) {
      const inline = part.inlineData || part.inline_data;
      if (inline && part.thought !== true) {
        const image = generatedImageEvent(inline.data, inline.mimeType || inline.mime_type);
        if (image) yield image;
      }
      if (part.functionCall && part.functionCall.name) {
        yield { name: 'tool_call_delta', data: {
          index: turn.calls++, id: part.functionCall.id || undefined, thoughtSignature: part.thoughtSignature || undefined,
          function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) }
        } };
      }
      if (typeof part.thought === 'string') yield { name: 'reasoning', data: { delta: part.thought } };
      else if (part.thought === true && typeof part.text === 'string') yield { name: 'reasoning', data: { delta: part.text } };
      else if (typeof part.text === 'string') yield { name: 'message', data: { delta: part.text } };
    }
  }
  if (cand && cand.finishReason) yield { name: 'finish', data: { reason: cand.finishReason } };
  // A blocked prompt gets no candidate at all.
  const blocked = obj.promptFeedback && obj.promptFeedback.blockReason;
  if (blocked) yield { name: 'error', data: { code: 'EFILTERED', message: 'Gemini blocked this prompt (' + blocked + '). Rephrase it and try again.' } };
  if (obj.usageMetadata) {
    const metadata = obj.usageMetadata;
    yield {
      name: 'done',
      data: { usage: {
        // Gemini includes cachedContentTokenCount in promptTokenCount, so
        // it maps directly to the provider-neutral cache-read subset.
        // thoughtsTokenCount (thinking tokens on Gemini 2.5+) is billed at
        // the output rate alongside candidatesTokenCount.
        promptTokens: metadata.promptTokenCount || 0,
        completionTokens: (metadata.candidatesTokenCount || 0) + (metadata.thoughtsTokenCount || 0),
        reasoningTokens: metadata.thoughtsTokenCount || 0,
        cacheReadTokens: metadata.cachedContentTokenCount || 0
      } }
    };
  }
  if (obj.error) {
    yield { name: 'error', data: { code: 'EUPSTREAM', message: obj.error.message || 'gemini error' } };
  }
}

function geminiTurnParser() {
  const turn = { calls: 0 };
  return (eventName, data) => parseGeminiSSE(eventName, data, turn);
}

function* parseOllamaNDJSON(_eventName, data) {
  if (!data) return;
  let obj;
  try { obj = JSON.parse(data); } catch { yield { name: 'passthrough', data: { raw: data } }; return; }
  if (obj.message) {
    const reasoning = firstStringField(obj.message, [
      'thinking',
      'reasoning',
      'reasoning_content',
      'reasoningContent',
      'thought'
    ]);
    if (reasoning) yield { name: 'reasoning', data: { delta: reasoning } };
  }
  if (obj.message && typeof obj.message.content === 'string') {
    yield { name: 'message', data: { delta: obj.message.content } };
  }
  if (obj.done) {
    yield {
      name: 'done',
      data: {
        usage: {
          promptTokens: obj.prompt_eval_count || 0,
          completionTokens: obj.eval_count || 0
        }
      }
    };
  }
  if (obj.error) {
    yield { name: 'error', data: { code: 'EUPSTREAM', message: obj.error } };
  }
}

const builtinProviders = Object.entries(ENDPOINTS).map(([id, endpoint]) => Object.freeze({
  id, endpoint, buildRequest: BUILDERS[id], parseEvent: PARSERS[id]
}));
providers.registerSource('builtin', PRIORITIES.builtin, () => builtinProviders);

module.exports = {
  replaysThinkingBlocks,
ENDPOINTS,
listModels,
listTranscriptionModels,
listImageModels,
listLiveModels,
providerFor,
endpointFor: (model) => providerFor(model).endpoint,
createParser: (provider, cliTools) => provider === 'codex' ? codex.createParser()
  : Object.hasOwn(cli.endpoints, provider) ? cli.createParser(provider, cliTools)
  : provider === 'gemini' ? geminiTurnParser() : PARSERS[provider],
requireApiKey,
  fetchWithAuth,
  codexSession,
  BUILDERS,
  PARSERS,
  parseMiniMaxTextToolCalls,
  // Exported so scripts/test-model-lists.js can pin the Gemini catalog
  // parser.
  parseGeminiModels,
  // Curated catalogs, exported so scripts/test-model-pricing-coverage.js can
  // assert that every model id we *offer* also has a built-in price.
  ANTHROPIC_MODEL_CATALOG,
  COPILOT_MODEL_CATALOG,
  // Copilot token cache clear (OAuth refresher + tests)
  copilotCacheClear,
  // The per-request Copilot token exchange, shared with the dictation proxy
  // (src/transcribe.js credentialFor) so both products authenticate a Copilot
  // connection the same way instead of copying the exchange.
  exchangeCopilotTokenIfNeeded,
  // exposed for scripts/test-copilot-provider.js
  safeCopilotApiBase,
  // exposed for scripts/test-anthropic-request.js
  anthropicModelTraits,
  // src/ai-stream.js keeps its empty-reply reminder out of the folded
  // system prompt for Claude routed through OpenRouter.
  isOpenRouterAnthropicModel
};