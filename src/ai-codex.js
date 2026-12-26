'use strict';

// Official Sign in with ChatGPT uses the public OpenAI Responses API. Keep
// this adapter independent of the retired device/private-backend OAuth module:
// only a complete v2 credential with the explicitly granted plan scope may
// reach either public endpoint.
const BASE_URL = 'https://api.openai.com/v1';
const MODELS_URL = BASE_URL + '/models';
const RESPONSES_URL = BASE_URL + '/responses';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const USAGE_URL = 'https://chatgpt.com/settings/usage';

// Canonical storage/transfer validation lives with the OAuth credential
// owner. Re-export it rather than maintaining a second, drifting definition.
// This module does not import oauth-codex.js (the retired device flow).
const credentials = require('./chatgptCredentials.js');

function authError(message, code = 'ENOAUTH') {
  return Object.assign(new Error(message), { code });
}

const parseCredential = credentials.parseCredential;

function hasPlanScope(credentialOrScope) {
  const scope = credentialOrScope && typeof credentialOrScope === 'object'
    ? credentialOrScope.scope : credentialOrScope;
  return credentials.planEnabled(scope);
}

function requirePlanCredential(input) {
  let credential;
  try { credential = parseCredential(input); }
  catch (cause) {
    // Keep the canonical validator's code and safe message. Callers can map
    // ENOAUTH/EINVALID_CREDENTIAL to reauthentication without losing detail.
    if (cause?.code === 'ENOAUTH' || cause?.code === 'EINVALID_CREDENTIAL') throw cause;
    throw authError('This ChatGPT credential is invalid or uses the retired sign-in format. Sign in with ChatGPT again.', 'EPROVIDER_DISABLED');
  }
  if (!hasPlanScope(credential)) {
    throw authError('ChatGPT plan usage was not granted. Enable ChatGPT plan usage in Settings, then sign in again.');
  }
  return credential;
}

// Only authentication and content negotiation headers belong on this flow.
// In particular, never derive or forward account/originator/private headers.
function headersFor(credential, extra) {
  const { accessToken } = requirePlanCredential(credential);
  const headers = { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' };
  // Official documentation specifies bearer authorization and JSON/SSE
  // content negotiation. Do not forward arbitrary caller/private headers.
  for (const [name, value] of Object.entries(extra || {})) {
    if (/^(content-type|accept)$/i.test(name)) headers[name] = value;
  }
  return headers;
}

function requestIdFrom(res) {
  const headers = res && res.headers;
  if (!headers || typeof headers.get !== 'function') return null;
  return headers.get('x-request-id') || headers.get('request-id') || null;
}

const ERROR_STATUS = Object.freeze({
  subscription_sharing_user_not_eligible: 403,
  subscription_sharing_usage_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_unsupported_capability: 400,
  subscription_sharing_route_not_supported: 403,
  subscription_sharing_invalid_user: 401,
  chatpass_v2_scope_not_authorized: 403,
  chatpass_v2_invalid_authorization_context: 403,
  subscription_sharing_user_unavailable: 503
});
const RETRYABLE_SHARING_ERRORS = new Set([
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable'
]);

// Keep the app-level category stable for the existing SSE UI while retaining
// the provider's exact code, param, HTTP status and request ID for recovery.
function upstreamError({ error, response, status, requestId, fallback } = {}) {
  const providerError = error || response?.error || null;
  const providerCode = typeof response?.error?.code === 'string' ? response.error.code
    : typeof error?.code === 'string' && /^(subscription_sharing_|chatpass_v2_)/.test(error.code) ? error.code
      : typeof providerError?.code === 'string' ? providerError.code : null;
  const actualStatus = Number.isInteger(status) ? status
    : Number.isInteger(response?.status) && response.status >= 100 ? response.status
      : providerCode && ERROR_STATUS[providerCode] ? ERROR_STATUS[providerCode] : null;
  const detail = response?.error?.message || providerError?.message
    || (typeof error?.message === 'string' ? error.message : null)
    || (typeof error?.detail === 'string' ? error.detail : null)
    || fallback || 'ChatGPT response failed.';
  const message = providerCode ? providerCode + ': ' + detail : detail;
  const data = {
    code: 'EUPSTREAM',
    message: message + (providerCode === 'subscription_sharing_usage_limit_exceeded' ? ' Check ChatGPT usage: ' + USAGE_URL : ''),
    ...(actualStatus != null ? { status: actualStatus, upstreamStatus: actualStatus } : {}),
    ...(providerCode ? { providerCode, upstreamCode: providerCode } : {}),
    ...((response?.error?.param ?? providerError?.param) != null
    ? { param: response?.error?.param ?? providerError?.param, upstreamParam: response?.error?.param ?? providerError?.param } : {}),
    ...(requestId || response?.id ? { requestId: requestId || response.id } : {}),
    retryable: providerCode ? RETRYABLE_SHARING_ERRORS.has(providerCode) : actualStatus != null && actualStatus >= 500,
    beforeStream: false
  };
  return data;
}

async function responseError(res, fallback) {
  const requestId = requestIdFrom(res);
  let body = null;
  let text = '';
  try { text = await res.text(); } catch { /* retain the HTTP error */ }
  try { body = text ? JSON.parse(text) : null; }
  catch { body = null; }
  const detail = body?.error || body?.response?.error || (body?.detail ? { message: body.detail } : null);
  const data = upstreamError({
    error: detail || (text ? { message: text.slice(0, 2000) } : null),
    status: res.status,
    requestId,
    fallback
  });
  data.beforeStream = true;
  if (text) data.detail = text.slice(0, 2000);
  if (body && typeof body === 'object') data.upstreamBody = body;
  return Object.assign(new Error(data.message), data);
}

const endpoint = {
  baseUrl: BASE_URL,
  chatPath: '/responses',
  oauthOnly: true,
  authHeader: headersFor,
  async listModels(cred, signal, _baseUrl, fetchImpl = fetch) {
    require('./providerPolicy.js').checkProvider('codex', 'oauth');
    // `cred` may be a v2 object/blob from the shared session. A bare legacy
    // access token is intentionally not accepted as an official credential.
    const credential = requirePlanCredential(cred?.__credential || cred);
    let res;
    try {
      res = await fetchImpl(MODELS_URL, {
      method: 'GET', headers: headersFor(credential), signal, redirect: 'error'
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw Object.assign(new Error('Cannot reach the ChatGPT model catalog.'), { code: 'EUNREACHABLE', cause: e });
    }
    if (!res.ok) throw await responseError(res, 'ChatGPT model list failed (HTTP ' + res.status + ').');
    let json;
    try { json = await res.json(); }
    catch (e) { throw Object.assign(new Error('ChatGPT model catalog returned invalid JSON.'), { code: 'EUPSTREAM', status: res.status, cause: e }); }
    // The official contract is visibility == "list", not merely != "hide".
    // endpoint.listModels preserves server order; the generic facade may sort
    // for its historical normalized view, so expose the ordered parser too.
    return parseCatalog(json);
  },
  // Used by the public facade for this account-specific catalog, whose
  // server ordering is part of the official contract.
  preserveOrder: true
};

// The public subscription endpoint validates a narrower set than the client catalog.
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function parseCatalog(json) {
  const rows = (Array.isArray(json?.models) ? json.models : [])
    .filter((m) => m && typeof m.slug === 'string' && m.slug && m.visibility === 'list');
  return rows.map((m) => ({
    id: m.slug,
    label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
    ...(typeof m.description === 'string' && m.description ? { description: m.description.slice(0, 4096) } : {}),
    ...(efforts.has(m.default_reasoning_level) ? { defaultReasoningLevel: m.default_reasoning_level } : {}),
    ...(typeof m.supports_search_tool === 'boolean' ? { supportsSearchTool: m.supports_search_tool } : {}),
    ...(Number.isSafeInteger(Number(m.max_context_window)) && Number(m.max_context_window) > 0
      ? { maxContextWindow: Number(m.max_context_window) } : {}),
    ...(m.support_verbosity === true ? { supportsVerbosity: true } : {}),
    ...(Array.isArray(m.service_tiers) && m.service_tiers.some(t => t?.id === 'priority') ? { supportsPriority: true } : {}),
    supportsUltrafast: Array.isArray(m.service_tiers) && m.service_tiers.some(t => t?.id === 'ultrafast'),
    supportsOriginal: m.supports_image_detail_original === true,
    // Display-only catalog hints. Never forward provider instructions or arbitrary flags.
    catalogHints: {
    excludedEfforts: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map(r => r?.effort)
      .filter(v => typeof v === 'string' && /^[a-z_-]{1,32}$/i.test(v) && !efforts.has(v)) : [],
      ...(typeof m.supports_reasoning_effort_updates === 'boolean' ? { effortUpdates: m.supports_reasoning_effort_updates } : {}),
      ...(typeof m.supports_parallel_tool_calls === 'boolean' ? { parallelTools: m.supports_parallel_tool_calls } : {}),
      ...(typeof m.upgrade?.model === 'string' ? { upgrade: m.upgrade.model.slice(0, 128) } : {}),
      ...(Array.isArray(m.available_in_plans) ? { plans: m.available_in_plans.filter(v => typeof v === 'string').slice(0, 20).map(v => v.slice(0, 48)) } : {})
    },
    defaultParameters: {
    ...(['low', 'medium', 'high'].includes(m.default_verbosity) ? { verbosity: m.default_verbosity } : {}),
    ...(['none', 'auto', 'concise', 'detailed'].includes(m.default_reasoning_summary)
      ? { summary: m.default_reasoning_summary } : {})
    },
    ...(m.supports_reasoning_summary_parameter === true && m.supports_reasoning_summaries === true
      ? { supportsSummary: true } : {}),
    ...(Number(m.context_window) > 0 ? { contextWindow: Number(m.context_window) } : {}),
    inputModalities: Array.isArray(m.input_modalities) ? m.input_modalities : ['text'],
    outputModalities: ['text'],
    thinking: Array.isArray(m.supported_reasoning_levels) && m.supported_reasoning_levels.length
      ? { kind: 'levels', levels: m.supported_reasoning_levels.map((r) => r?.effort).filter(v => efforts.has(v)) } : null
  }));
}

function textOf(content) {
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter((p) => p && p.type === 'text').map((p) => p.text || '').join('\n') : '';
}

function buildRequest(model, messages, _stream, specs, requestOpts) {
  require('./providerPolicy.js').checkProvider('codex', model?.auth);
  if (model?.provider && model.provider !== 'codex') {
    throw authError('ChatGPT credentials can only be used by the ChatGPT provider.');
  }
  const credential = requirePlanCredential(model?.__credential);
  let input = [];
  const instructions = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      instructions.push(textOf(message.content));
      continue;
    }
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: textOf(message.content) });
      continue;
    }
    const assistant = message.role === 'assistant';
    const content = typeof message.content === 'string'
      ? (message.content ? [{ type: assistant ? 'output_text' : 'input_text', text: message.content }] : [])
      : (Array.isArray(message.content) ? message.content.flatMap((p) => {
        if (p?.type === 'text') return [{ type: assistant ? 'output_text' : 'input_text', text: p.text || '' }];
        if (!assistant && p?.type === 'input_text') return [{ type: 'input_text', text: p.text || '' }];
        if (p?.type === 'input_audio') {
          const audio = require('./chatAudio');
          if (assistant || model.supportsAudio !== true) throw Object.assign(new Error(audio.unsupported), { code: 'EUNSUPPORTED_AUDIO' });
          const { data, format } = p.input_audio || {};
          if (!audio.validAudio(data, format)) throw Object.assign(new Error('Invalid WAV or MP3 audio.'), { code: 'EBADINPUT' });
          return [{ type: 'input_audio', input_audio: { data, format } }];
        }
        if (!assistant && p?.type === 'image_url' && p.image_url?.url) return [{ type: 'input_image', image_url: p.image_url.url,
          ...(p.image_url.detail ? { detail: p.image_url.detail } : model.supportsOriginal && model.imageDetail === 'original' ? { detail: 'original' } : {}) }];
        return [];
      }) : []);
    if (content.length) input.push({ role: message.role, content });
    for (const call of message.tool_calls || []) {
      input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }
  // These are native public Responses fields. Do not add private Codex
  // options or Chat-Completions-only sampling/output fields to this flow.
  // The system text is the first developer message, not `instructions`: from
  // GPT-6.2 on, OpenAI appends `instructions` after the input and bills them
  // uncached on every request.
  const instructionText = instructions.filter(Boolean).join('\n\n');
  if (instructionText) input = [{ role: 'developer', content: [{ type: 'input_text', text: instructionText }] }, ...input];
  const body = { model: model.id, input, stream: true, store: false };
  if (Array.isArray(specs) && specs.length) {
    const tools = specs.filter((s) => s.type === 'function' && s.function).map((s) => ({
      type: 'function', name: s.function.name,
      ...(s.function.description != null ? { description: s.function.description } : {}),
      ...(s.function.parameters != null ? { parameters: s.function.parameters } : {}),
      strict: false
    }));
    if (tools.length) {
      body.tools = tools;
      if (!requestOpts?.flatTools) require('./codex-discovery').arrange(body);
      body.tool_choice = 'auto';
      body.parallel_tool_calls = model.parallelToolCalls !== false;
    }
  }
  if (model.supportsPriority === true && (model.fastMode === true || model.fastMode === 'fast')) body.service_tier = 'priority';
  if (model.supportsUltrafast === true && model.fastMode === 'ultrafast') body.service_tier = 'ultrafast';
  if (model.supportsSearchTool === true && model.nativeWebSearch === true) {
    (body.tools ??= []).push({ type: 'web_search' });
  }
  if (model.supportsVerbosity === true && ['low', 'medium', 'high'].includes(model.verbosity)) {
    body.text = { verbosity: model.verbosity };
  }
  const effort = String(model.thinkingLevel || '').trim();
  const reasoning = {};
  if (effort === 'off') reasoning.effort = 'none';
  else if (efforts.has(effort)) reasoning.effort = effort;
  // Responses disables summaries by omission, not a literal "none".
  if (model.supportsSummary === true && model.summary !== 'none') {
    if (['auto', 'concise', 'detailed'].includes(model.summary)) reasoning.summary = model.summary;
    else if (!model.defaultParameters?.summary && reasoning.effort && reasoning.effort !== 'none') reasoning.summary = 'auto';
  }
  if (Object.keys(reasoning).length) body.reasoning = reasoning;
  // prompt_cache_key is a public Responses field and preserves the existing
  // session-affinity behavior without overriding cache retention.
  if (requestOpts?.promptCacheKey) {
    body.prompt_cache_key = String(requestOpts.promptCacheKey);
    // Ask why a prefix was not reused. It changes nothing about caching.
    const previous = lastResponses.get(diagnosticsKey(body));
    if (previous && diagnosticsSupported && supportsDiagnostics(model.id)) {
      body.prompt_cache_options = { comparison_response_id: previous };
    }
  }
  return {
    url: RESPONSES_URL,
    method: 'POST',
    headers: headersFor(credential, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
    body
  };
}

// ---- Prompt-cache diagnostics ------------------------------------------
// OpenAI compares a request with an earlier response of the same chat and says
// what stopped the prefix from being reused. The previous response id is kept
// in memory only: after a restart one comparison is skipped.
const MAX_LAST_RESPONSES = 500;
const lastResponses = new Map();
let diagnosticsSupported = true;

const diagnosticsKey = (body) => body.prompt_cache_key + '\n' + body.model;

// GPT-5.6 and later.
function supportsDiagnostics(id) {
  const m = /^gpt-(\d+)(?:\.(\d+))?/.exec(String(id || ''));
  return !!m && (Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2] || 0) >= 6));
}

function rememberResponse(body, responseId) {
  if (!body || !body.prompt_cache_key || typeof responseId !== 'string' || !responseId) return;
  const key = diagnosticsKey(body);
  lastResponses.delete(key);
  lastResponses.set(key, responseId);
  if (lastResponses.size > MAX_LAST_RESPONSES) lastResponses.delete(lastResponses.keys().next().value);
}

function diagnosticsFrom(d) {
  if (!d || typeof d !== 'object' || typeof d.type !== 'string') return null;
  const out = { type: d.type.slice(0, 60) };
  if (typeof d.reason === 'string') out.reason = d.reason.slice(0, 60);
  if (Number.isFinite(d.cache_missed_tokens)) out.missedTokens = d.cache_missed_tokens;
  return out;
}

// withoutDiagnostics(body, response) -> body to resend, or null. A plan route
// that rejects the option must not fail the chat: drop it for this process.
async function withoutDiagnostics(body, response) {
  if (!body || !body.prompt_cache_options || response.status !== 400) return null;
  let text = '';
  try { text = await response.clone().text(); } catch { return null; }
  if (!/prompt_cache_options|comparison_response_id|unsupported_capability/.test(text)) return null;
  diagnosticsSupported = false;
  const { prompt_cache_options, ...rest } = body;
  return rest;
}

function* parseEvent(eventName, data) {
  if (!data || data.trim() === '[DONE]') return;
  let obj;
  try { obj = JSON.parse(data); }
  catch { yield { name: 'error', data: { code: 'EPARSE', message: 'Invalid ChatGPT stream event.', retryable: false } }; return; }
  const type = obj.type || eventName;
  if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
    yield { name: 'message', data: { delta: obj.delta || '' } };
  } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
    yield { name: 'reasoning', data: { delta: obj.delta || '' } };
  } else if (type === 'response.output_item.done' && obj.item?.type === 'function_call') {
    // The completed item is authoritative. Emitting once avoids duplicate
    // arguments from both argument deltas and the final output item.
    yield { name: 'tool_call_delta', data: { index: Number.isInteger(obj.output_index) ? obj.output_index : 0,
      id: obj.item.call_id, function: { name: obj.item.name, arguments: obj.item.arguments || '{}' } } };
  } else if (type === 'response.completed') {
    const usage = obj.response?.usage || {};
    const cacheDiagnostics = diagnosticsFrom(obj.response?.prompt_cache_diagnostics);
    // The cache counts stay undefined when the response leaves them out:
    // "not reported" is not zero.
    yield { name: 'done', data: { usage: { promptTokens: usage.input_tokens || 0,
      completionTokens: usage.output_tokens || 0, cacheReadTokens: usage.input_tokens_details?.cached_tokens,
      cacheCreationTokens: usage.input_tokens_details?.cache_write_tokens,
      reasoningTokens: usage.output_tokens_details?.reasoning_tokens || 0,
      ...(cacheDiagnostics ? { cacheDiagnostics } : {}) }, responseId: obj.response?.id }, terminal: 'completed' };
  } else if (type === 'error' || type === 'response.failed' || type === 'response.incomplete' || obj.error) {
    const error = upstreamError({ error: obj.error || (type === 'error' ? obj : null), response: obj.response, requestId: obj.request_id,
    fallback: type === 'response.incomplete' ? 'ChatGPT response ended incomplete.' : 'ChatGPT response failed.' });
    if (type === 'response.incomplete') {
      error.message = 'ChatGPT response ended incomplete'
        + (obj.response?.incomplete_details?.reason ? ': ' + obj.response.incomplete_details.reason : '.')
        + (error.providerCode ? ' (' + error.providerCode + ')' : '');
      error.code = 'EINCOMPLETE';
    }
    yield { name: 'error', data: error, terminal: type };
  }
}

// Parser instances carry terminal state for the shared stream loop. The loop
// can ask finish() after EOF; no provider adapter global state is shared
// between concurrent chats. parseEvent remains exported for compatibility and
// direct normalization tests.
function createParser() {
  let terminal = null;
  function* parse(eventName, data) {
    for (const event of parseEvent(eventName, data)) {
      if (event.terminal) terminal = event.terminal;
      yield event;
    }
  }
  parse.finish = () => {
    if (terminal === 'completed') return null;
    // Fail closed even if the shared loop did not forward a terminal error.
    // The loop should prefer its already-captured structured error when one
    // exists; this is the fallback for EOF/interrupted streams.
    return {
      code: terminal === 'response.incomplete' ? 'EINCOMPLETE' : 'EINCOMPLETE_STREAM',
      message: terminal
        ? 'ChatGPT stream ended with ' + terminal + ' before response.completed.'
        : 'ChatGPT stream ended before response.completed.',
      retryable: terminal ? false : true,
      beforeStream: false
    };
  };
  parse.terminal = () => terminal;
  return parse;
}

module.exports = {
  BASE_URL,
  MODELS_URL,
  RESPONSES_URL,
  PLAN_SCOPE,
  USAGE_URL,
  ERROR_STATUS,
  RETRYABLE_SHARING_ERRORS,
  endpoint,
  buildRequest,
  parseEvent,
  createParser,
  rememberResponse,
  withoutDiagnostics,
  parseCatalog,
  parseCredential,
  hasPlanScope,
  requirePlanCredential,
  headersFor,
  upstreamError,
  responseError
};
