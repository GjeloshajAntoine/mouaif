'use strict';

// Offline contract tests for official Sign in with ChatGPT catalog/inference.
// No real credential or network is used. Runtime coverage includes the real
// provider policy, shared stream loop, multi-round tools and catalog readers.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MOUAIF_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-chatgpt-inference-'));

const codex = require('../src/ai-codex.js');
const endpoints = require('../src/ai-endpoints.js');
const credit = require('../src/providerCredit.js');
const auth = require('../src/auth.js');

const HOST_ID = 'urn:uuid:123e4567-e89b-42d3-a456-426614174000';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
function credential(overrides = {}) {
  return {
    version: 2,
    clientId: 'oaiapp_official_test',
    hostId: HOST_ID,
    account: 'me@example.com (subject; oaiapp_official_test)',
    accountId: 'validated-subject',
    accessToken: 'official-access-token',
    refreshToken: 'official-refresh-token',
    expiresAt: Date.now() + 3_600_000,
    scope: SCOPE,
    idToken: 'retained-id-token',
    email: 'me@example.com',
    ...overrides
  };
}
function model(overrides = {}) {
  return { id: 'gpt-test', provider: 'codex', auth: 'oauth', __credential: credential(), ...overrides };
}
function jsonResponse(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}
function sse(type, body = {}) {
  return 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n';
}
function normalized(parser, type, body = {}) {
  return [...parser(type, JSON.stringify({ type, ...body }))];
}
async function rejectsCode(fn, codes) {
  await assert.rejects(fn, (error) => {
    assert.ok(codes.includes(error.code), 'unexpected error: ' + error.code + ': ' + error.message);
    return true;
  });
}

async function main() {
  const original = {
    fetch: global.fetch,
    tokenForModel: auth.tokenForModel,
    resolveAccount: auth.resolveAccount,
    getRefresher: auth.getRefresher,
    setToken: auth.setToken,
    getToken: auth.getToken
  };
  let fetchCalls = [];
  global.fetch = async (...args) => { fetchCalls.push(args); throw new Error('unexpected network'); };

  try {
    // Canonical credential validation and the explicit plan grant.
    assert.equal(codex.parseCredential, require('../src/chatgptCredentials.js').parseCredential);
    assert.equal(codex.requirePlanCredential(credential()).accessToken, 'official-access-token');
    assert.equal(codex.requirePlanCredential(JSON.stringify(credential({ refreshToken: null }))).refreshToken, null);
    assert.equal(codex.hasPlanScope('openid chatgpt.tokens.use.direct email'), true);
    assert.equal(codex.hasPlanScope('openid chatgpt.tokens.use.directive'), false);
    assert.equal(codex.hasPlanScope('openid'), false);

    const rejected = [
      null,
      'not json',
      'legacy-access-token',
      { accessToken: 'legacy', refreshToken: 'legacy' },
      credential({ version: 1 }),
      credential({ signedOut: true }),
      credential({ clientId: 'dynamic_agent_client' }),
      credential({ hostId: 'not-a-host-id' }),
      credential({ accessToken: '' }),
      credential({ refreshToken: '' }),
      credential({ expiresAt: 0 }),
      credential({ scope: 'openid profile email' }),
      credential({ scope: 'chatgpt.tokens.use.directive' }),
      credential({ idToken: 42 }),
      credential({ email: 'x'.repeat(321) })
    ];
    for (const value of rejected) {
      await rejectsCode(() => codex.endpoint.listModels(value, undefined, 'https://attacker.invalid', async () => {
        throw new Error('must not fetch');
      }), ['ENOAUTH', 'EINVALID_CREDENTIAL', 'EPROVIDER_DISABLED']);
      assert.throws(() => codex.buildRequest(model({ __credential: value }), [], true), (error) =>
        ['ENOAUTH', 'EINVALID_CREDENTIAL', 'EPROVIDER_DISABLED'].includes(error.code));
    }
    assert.equal(fetchCalls.length, 0, 'legacy, malformed, signed-out and scope-declined credentials never reach fetch');

    // Catalog: exact public URL, bearer-only headers, strict visibility and order.
    fetchCalls = [];
    global.fetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return jsonResponse({ models: [
        { slug: 'z-first', display_name: 'Z first', visibility: 'list', context_window: 1000,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], input_modalities: ['text', 'image'] },
        { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' },
        { slug: 'missing-visibility', display_name: 'Missing', visibility: undefined },
        { slug: 'a-second', display_name: 'A second', visibility: 'list' },
        { slug: '', display_name: 'No slug', visibility: 'list' }
      ] });
    };
    const catalog = await endpoints.listModels('codex', credential(), undefined,
      'https://chatgpt.com/backend-api/codex');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/models');
    assert.equal(new URL(fetchCalls[0].url).search, '');
    assert.equal(fetchCalls[0].init.method, 'GET');
    assert.equal(fetchCalls[0].init.redirect, 'error');
    assert.deepEqual(fetchCalls[0].init.headers, {
      Authorization: 'Bearer official-access-token', Accept: 'application/json'
    });
    assert.deepEqual(catalog.map((m) => m.id), ['z-first', 'a-second'], 'server order is preserved');
    assert.equal(catalog[0].label, 'Z first');
    assert.equal(catalog[0].contextWindow, 1000);
    assert.deepEqual(catalog[0].thinking.levels, ['low', 'high']);
    assert.deepEqual(catalog[0].inputModalities, ['text', 'image']);
    assert.equal(JSON.stringify(fetchCalls).includes('client_version'), false);
    assert.equal(JSON.stringify(fetchCalls).includes('ChatGPT-Account-Id'), false);
    assert.equal(JSON.stringify(fetchCalls).includes('backend-api'), false);

    // Catalog transport, HTTP and JSON errors retain useful typed metadata.
    global.fetch = async () => { throw new Error('offline'); };
    await rejectsCode(() => codex.endpoint.listModels(credential()), ['EUNREACHABLE']);
    global.fetch = async () => jsonResponse({ detail: 'region restricted' }, 403, { 'x-request-id': 'req-catalog' });
    await assert.rejects(() => codex.endpoint.listModels(credential()), (error) => {
      assert.equal(error.code, 'EUPSTREAM');
      assert.equal(error.status, 403);
      assert.equal(error.requestId, 'req-catalog');
      assert.equal(error.beforeStream, true);
      assert.match(error.message, /region restricted/);
      return true;
    });
    global.fetch = async () => jsonResponse('{bad json', 200);
    await rejectsCode(() => codex.endpoint.listModels(credential()), ['EUPSTREAM']);

    // Request body: public Responses fields and native tool/history conversion.
    const specs = [{ type: 'function', function: {
      name: 'list_features', description: 'List features', parameters: { type: 'object', properties: {} }
    } }];
    const request = codex.buildRequest(model({
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      supportsSummary: true, supportsVerbosity: true,
      thinkingLevel: 'high', summary: 'auto', verbosity: 'medium', maxOutputTokens: '123',
      temperature: 0.2, serviceTier: 'pro', headers: { originator: 'private' }
    }), [
      { role: 'system', content: 'Be helpful.' },
      { role: 'developer', content: 'Keep it short.' },
      { role: 'user', content: [
        { type: 'text', text: 'Look' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'low' } }
      ] },
      { role: 'assistant', content: 'Checking', tool_calls: [
        { id: 'call-1', function: { name: 'list_features', arguments: '{}' } }
      ] },
      { role: 'tool', tool_call_id: 'call-1', content: 'ok' }
    ], true, specs, { promptCacheKey: 'chat-stable' });
    assert.equal(request.url, 'https://api.openai.com/v1/responses');
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.headers, {
      Authorization: 'Bearer official-access-token',
      Accept: 'text/event-stream',
      'Content-Type': 'application/json'
    });
    assert.equal(request.body.model, 'gpt-test');
    assert.equal(request.body.store, false);
    assert.equal(request.body.stream, true);
    // GPT-6.2+ bills top-level instructions uncached on every request.
    assert.equal(request.body.instructions, undefined);
    assert.deepEqual(request.body.input[0], { role: 'developer', content: [{ type: 'input_text', text: 'Be helpful.\n\nKeep it short.' }] });
    assert.equal(request.body.input[1].content[0].type, 'input_text');
    assert.equal(request.body.input[1].content[1].type, 'input_image');
    assert.equal(request.body.input[2].content[0].type, 'output_text');
    assert.deepEqual(request.body.input[3], {
      type: 'function_call', call_id: 'call-1', name: 'list_features', arguments: '{}'
    });
    assert.deepEqual(request.body.input[4], { type: 'function_call_output', call_id: 'call-1', output: 'ok' });
    assert.equal(request.body.tools[0].name, 'list_features');
    assert.equal(request.body.tools[0].function, undefined);
    assert.equal(request.body.tool_choice, 'auto');
    assert.equal(request.body.parallel_tool_calls, true);
    assert.deepEqual(request.body.reasoning, { summary: 'auto', effort: 'high' });
    assert.deepEqual(request.body.text, { verbosity: 'medium' });
    for (const flags of [{}, { supports_reasoning_summary_parameter: false, supports_reasoning_summaries: true },
    { supports_reasoning_summary_parameter: true, supports_reasoning_summaries: false }]) {
    const [row] = codex.parseCatalog({ models: [{ slug: 'gpt-test', visibility: 'list', ...flags }] });
    for (const summary of [undefined, 'detailed']) {
      const { body } = codex.buildRequest(model({ ...row, thinkingLevel: 'high', summary }), [], true);
      assert.deepEqual(body.reasoning, { effort: 'high' });
    }
    }
    assert.equal(request.body.prompt_cache_key, 'chat-stable');
    for (const forbidden of ['max_output_tokens', 'max_tokens', 'temperature', 'stream_options',
      'prompt_cache_retention', 'prompt_cache_options', 'service_tier', 'client_version', 'originator', 'prompt']) {
      assert.equal(Object.hasOwn(request.body, forbidden), false, 'forbidden body field: ' + forbidden);
    }
    assert.equal(JSON.stringify(request).includes('backend-api'), false);
    assert.equal(JSON.stringify(request.headers).includes('originator'), false);

    // Minimal documented request has no invented optional fields.
    const minimal = codex.buildRequest(model(), [{ role: 'user', content: 'Say exactly: Hello, world!' }], false);
    assert.deepEqual(Object.keys(minimal.body).sort(), ['input', 'model', 'store', 'stream']);
    assert.equal(minimal.body.store, false);
    assert.equal(minimal.body.stream, true, 'stream is forced even if a caller passes false');

    // fetchWithAuth pins URLs and strips private/hop-by-hop headers.
    fetchCalls = [];
    global.fetch = async (url, init) => { fetchCalls.push({ url, init }); return jsonResponse({ models: [] }); };
    const pinned = model();
    await endpoints.fetchWithAuth(pinned, codex.MODELS_URL, { headers: {
      Authorization: 'Bearer attacker', 'ChatGPT-Account-Id': 'private-account', originator: 'private',
      client_version: '0.200.0', 'x-codex-primary-used-percent': '50', cookie: 'private',
      host: 'attacker.invalid', 'content-length': '999', 'x-custom': 'kept'
    } });
    assert.equal(fetchCalls[0].url, codex.MODELS_URL);
    assert.equal(fetchCalls[0].init.method, 'GET');
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer official-access-token');
    assert.equal(fetchCalls[0].init.headers['x-custom'], undefined, 'arbitrary headers are not forwarded');
    for (const name of ['ChatGPT-Account-Id', 'originator', 'client_version', 'x-codex-primary-used-percent',
      'cookie', 'host', 'content-length']) {
      assert.equal(Object.keys(fetchCalls[0].init.headers).some((key) => key.toLowerCase() === name.toLowerCase()), false, name);
    }
    await rejectsCode(() => endpoints.fetchWithAuth(pinned, 'https://chatgpt.com/backend-api/codex/responses', {
      headers: { Authorization: 'Bearer official-access-token' }
    }), ['EPROVIDER_DISABLED']);
    await rejectsCode(() => endpoints.fetchWithAuth(pinned, 'https://attacker.invalid/v1/responses', {}), ['EPROVIDER_DISABLED']);
    await rejectsCode(() => endpoints.fetchWithAuth(pinned, codex.MODELS_URL, { method: 'POST' }), ['EPROVIDER_DISABLED']);
    await rejectsCode(() => endpoints.fetchWithAuth(pinned, codex.RESPONSES_URL, { method: 'GET' }), ['EPROVIDER_DISABLED']);
    assert.equal(fetchCalls.length, 1, 'disallowed URLs and methods never reach fetch');

    // Responses normalization: text, reasoning, authoritative tool item, usage.
    assert.equal(normalized(codex.parseEvent, 'response.output_text.delta', { delta: 'Hi' })[0].data.delta, 'Hi');
    assert.equal(normalized(codex.parseEvent, 'response.refusal.delta', { delta: 'No' })[0].name, 'message');
    assert.equal(normalized(codex.parseEvent, 'response.reasoning_summary_text.delta', { delta: 'Think' })[0].name, 'reasoning');
    assert.equal(normalized(codex.parseEvent, 'response.reasoning_text.delta', { delta: 'Think' })[0].name, 'reasoning');
    assert.equal(normalized(codex.parseEvent, 'response.function_call_arguments.delta', { delta: '{}' }).length, 0);
    const tool = normalized(codex.parseEvent, 'response.output_item.done', { output_index: 2,
      item: { type: 'function_call', call_id: 'call', name: 'fn', arguments: '{"x":1}' } })[0];
    assert.equal(tool.name, 'tool_call_delta');
    assert.equal(tool.data.index, 2);
    assert.equal(tool.data.id, 'call');
    assert.equal(tool.data.function.arguments, '{"x":1}');
    const done = normalized(codex.parseEvent, 'response.completed', { response: { usage: {
      input_tokens: 10, output_tokens: 3,
      input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 2 }
    } } })[0];
    assert.equal(done.name, 'done');
    assert.deepEqual(done.data.usage, { promptTokens: 10, completionTokens: 3, cacheReadTokens: 7, cacheCreationTokens: undefined, reasoningTokens: 2 });
    assert.equal(done.terminal, 'completed');
    assert.equal(normalized(codex.parseEvent, 'response.output_text.delta', { delta: 'x' })[0].terminal, undefined);
    assert.equal([...codex.parseEvent('', '{bad json')][0].data.code, 'EPARSE');

    // Every documented structured error retains code/status/param/request ID.
    const errors = [
      ['subscription_sharing_user_not_eligible', 403],
      ['subscription_sharing_usage_limit_exceeded', 429],
      ['subscription_sharing_usage_unavailable', 503],
      ['subscription_sharing_unsupported_capability', 400],
      ['subscription_sharing_route_not_supported', 403],
      ['subscription_sharing_invalid_user', 401],
      ['chatpass_v2_scope_not_authorized', 403],
      ['chatpass_v2_invalid_authorization_context', 403],
      ['subscription_sharing_user_unavailable', 503]
    ];
    for (const [providerCode, status] of errors) {
      const event = normalized(codex.parseEvent, 'response.failed', { response: {
        id: 'resp-request', status: 'failed', error: { code: providerCode, message: 'Provider detail', param: 'tools[0]' }
      } })[0];
      assert.equal(event.name, 'error');
      assert.equal(event.data.code, 'EUPSTREAM');
      assert.equal(event.data.providerCode, providerCode);
      assert.equal(event.data.upstreamCode, providerCode);
      assert.equal(event.data.status, status);
      assert.equal(event.data.upstreamStatus, status);
      assert.equal(event.data.param, 'tools[0]');
      assert.equal(event.data.requestId, 'resp-request');
      assert.equal(event.data.retryable, ['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'].includes(providerCode));
      assert.match(event.data.message, new RegExp(providerCode));
      if (providerCode === 'subscription_sharing_usage_limit_exceeded') {
        assert.match(event.data.message, /https:\/\/chatgpt\.com\/settings\/usage/);
      }
      if (providerCode === 'subscription_sharing_unsupported_capability') {
        assert.equal(event.data.retryable, false, 'identical unsupported body must not be retried');
      }
    }
    const incomplete = normalized(codex.parseEvent, 'response.incomplete', { response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }
    } })[0];
    assert.equal(incomplete.name, 'error');
    assert.equal(incomplete.data.code, 'EINCOMPLETE');
    assert.match(incomplete.data.message, /max_output_tokens/);
    const explicit = normalized(codex.parseEvent, 'error', {
      code: 'subscription_sharing_usage_limit_exceeded', message: 'Limit', param: 'input'
    })[0];
    assert.equal(explicit.data.providerCode, 'subscription_sharing_usage_limit_exceeded');
    assert.equal(explicit.data.status, 429);

    // Per-turn parser hook: only response.completed is success; EOF is typed.
    const eofParser = endpoints.createParser('codex');
    normalized(eofParser, 'response.output_text.delta', { delta: 'partial' });
    assert.equal(eofParser.terminal(), null);
    assert.deepEqual(eofParser.finish(), {
      code: 'EINCOMPLETE_STREAM', message: 'ChatGPT stream ended before response.completed.',
      retryable: true, beforeStream: false
    });
    const completeParser = endpoints.createParser('codex');
    normalized(completeParser, 'response.completed', { response: { usage: {} } });
    assert.equal(completeParser.terminal(), 'completed');
    assert.equal(completeParser.finish(), null);
    const failedParser = endpoints.createParser('codex');
    normalized(failedParser, 'response.failed', { response: { error: { code: 'subscription_sharing_invalid_user' } } });
    assert.equal(failedParser.terminal(), 'response.failed');
    assert.equal(failedParser.finish().code, 'EINCOMPLETE_STREAM', 'EOF hook fails closed if the loop did not forward the terminal error');
    assert.equal(failedParser.finish().retryable, false);
    const independentParser = endpoints.createParser('codex');
    assert.equal(independentParser.terminal(), null, 'parser state is not shared between turns');

    // HTTP structured errors preserve body, status, code, param and request ID.
    const httpError = await codex.responseError(jsonResponse({ error: {
      code: 'subscription_sharing_unsupported_capability', message: 'Bad tool', param: 'tools[0]'
    } }, 400, { 'x-request-id': 'req-http' }), 'fallback');
    assert.equal(httpError.status, 400);
    assert.equal(httpError.providerCode, 'subscription_sharing_unsupported_capability');
    assert.equal(httpError.param, 'tools[0]');
    assert.equal(httpError.requestId, 'req-http');
    assert.equal(httpError.retryable, false);
    assert.equal(httpError.beforeStream, true);
    assert.deepEqual(httpError.upstreamBody.error, {
      code: 'subscription_sharing_unsupported_capability', message: 'Bad tool', param: 'tools[0]'
    });

    // requireApiKey consumes only the parent-resolved token, validates v2 and
    // honors the OAuth member's persisted full-record refresh result.
    auth.resolveAccount = () => credential().account;
    auth.tokenForModel = () => JSON.stringify(credential({ expiresAt: Date.now() - 1000 }));
    let refreshArgs;
    let genericWrites = 0;
    auth.getRefresher = () => async (args) => {
      refreshArgs = args;
      const next = credential({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh', expiresAt: Date.now() + 3_600_000 });
      return { ...next, credential: next, persisted: true };
    };
    auth.setToken = async () => { genericWrites++; throw new Error('generic second write must not happen'); };
    const refreshedModel = model({ __credential: undefined });
    await endpoints.requireApiKey(refreshedModel, endpoints.ENDPOINTS.codex);
    assert.equal(refreshArgs.credential.clientId, credential().clientId);
    assert.equal(refreshArgs.credential.hostId, HOST_ID);
    assert.equal(refreshArgs.credential.accountId, 'validated-subject');
    assert.equal(refreshedModel.__accessToken, 'rotated-access');
    assert.equal(refreshedModel.__credential.accessToken, 'rotated-access');
    assert.equal(refreshedModel.__credential.refreshToken, 'rotated-refresh');
    assert.equal(refreshedModel.__credential.idToken, 'retained-id-token');
    assert.equal(refreshedModel.__credential.email, 'me@example.com');
    assert.equal(genericWrites, 0);

    // A 401 can retry once only when the token actually rotated.
    fetchCalls = [];
    global.fetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return fetchCalls.length === 1
        ? jsonResponse({ error: { code: 'subscription_sharing_invalid_user', message: 'expired' } }, 401)
        : new Response(sse('response.completed', { response: { usage: {} } }), { status: 200 });
    };
    auth.tokenForModel = () => JSON.stringify(credential({ accessToken: 'expired-access' }));
    auth.getRefresher = () => async () => {
      const next = credential({ accessToken: 'fresh-access' });
      return { ...next, credential: next, persisted: true };
    };
    const retryModel = model({ __credential: credential({ accessToken: 'expired-access' }) });
    const retryResponse = await endpoints.fetchWithAuth(retryModel, codex.RESPONSES_URL, { method: 'POST', headers: {}, body: '{}' });
    assert.equal(retryResponse.status, 200);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[1].init.method, 'POST');
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer expired-access');
    assert.equal(fetchCalls[1].init.headers.Authorization, 'Bearer fresh-access');
    assert.equal(retryModel.__accessToken, 'fresh-access');

    // Legacy/scope-declined rows fail before refresh or fetch through the
    // shared resolver as well (parent policy may reject even earlier).
    for (const blob of [JSON.stringify({ accessToken: 'legacy', refreshToken: 'legacy' }),
      JSON.stringify(credential({ scope: 'openid email' }))]) {
      let refreshes = 0;
      auth.tokenForModel = () => blob;
      auth.getRefresher = () => async () => { refreshes++; throw new Error('must not refresh'); };
      fetchCalls = [];
      await rejectsCode(() => endpoints.requireApiKey(model({ __credential: undefined }), endpoints.ENDPOINTS.codex),
        ['ENOAUTH', 'EINVALID_CREDENTIAL', 'EPROVIDER_DISABLED']);
      assert.equal(refreshes, 0);
      assert.equal(fetchCalls.length, 0);
    }

    // Live catalog session/cache: account and token rotation cannot share a
    // catalog, a cache hit avoids fetch, and a saved private base URL is ignored.
    {
    const settings = require('../src/settings.js');
    const shared = require('../src/server-shared.js');
    const modelList = require('../src/modelList.js');
    shared.MODEL_LIST_CACHE.clear();
    let current = credential();
    auth.resolveAccount = () => current.account;
    auth.tokenForModel = () => JSON.stringify(current);
    auth.getRefresher = () => null;
    const connection = (value) => ({
      id: 'codex', type: 'codex', auth: 'oauth', oauthAccount: value.account,
      baseUrl: 'https://chatgpt.com/backend-api/codex'
    });
    settings.setApp({ providers: [connection(current)] });
    let catalogCalls = 0;
    global.fetch = async (url, init) => {
      catalogCalls++;
      assert.equal(url, codex.MODELS_URL);
      assert.equal(init.method, 'GET');
      return jsonResponse({ models: [{ slug: current.accountId, display_name: current.accountId, visibility: 'list' }] });
    };
    const first = await modelList.liveModelsFor('codex');
    assert.equal(first.cached, false);
    assert.equal(first.models[0].id, 'validated-subject');
    const second = await modelList.liveModelsFor('codex');
    assert.equal(second.cached, true);
    assert.equal(catalogCalls, 1, 'same account/token uses the catalog cache');

    current = credential({ accountId: 'other-subject', account: 'other@example.com (other; oaiapp_official_test)',
      accessToken: 'other-access' });
    settings.setApp({ providers: [connection(current)] });
    const other = await modelList.liveModelsFor('codex');
    assert.equal(other.cached, false);
    assert.equal(other.models[0].id, 'other-subject');
    assert.equal(catalogCalls, 2, 'another account cannot reuse the first catalog');

    current = credential({ accessToken: 'rotated-catalog-access' });
    settings.setApp({ providers: [connection(current)] });
    const rotated = await modelList.liveModelsFor('codex');
    assert.equal(rotated.cached, false);
    assert.equal(catalogCalls, 3, 'token rotation cannot reuse the previous token catalog');
    const fields = require('../src/model-fields.js').fields('codex', 'validated-subject');
    assert.deepEqual(fields.map(f => f.key), ['parallelToolCalls'], 'plain row only exposes the public tools toggle');
    current = credential({ accessToken: 'reader-rotation' });
    settings.setApp({ providers: [connection(current)] });
    const originalTokenForModel = auth.tokenForModel;
    const originalResolveAccount = auth.resolveAccount;
    const originalSetToken = auth.setToken;
    auth.setToken = original.setToken;
    await auth.setToken('codex', current.account, JSON.stringify(current));
    auth.tokenForModel = originalTokenForModel;
    auth.resolveAccount = originalResolveAccount;
    await modelList.liveModelsFor('codex');
    auth.setToken = originalSetToken;
    assert.equal(shared.MODEL_LIST_CACHE.has(shared.modelCacheKeyFor('codex', 'chat')), true,
    'field/pricing readers use the same rotated identity as the catalog writer');
    const { buildUpstreamRequest } = require('../src/ai-stream');
    const live = model({ thinkingLevel: 'high', verbosity: 'low' });
    shared.seedModelListCache('codex', [{ id: live.id, supportsSummary: true, supportsVerbosity: true }]);
    const supported = buildUpstreamRequest(live, [], []).body;
    assert.deepEqual(supported.reasoning, { effort: 'high', summary: 'auto' });
    assert.deepEqual(supported.text, { verbosity: 'low' });
    shared.seedModelListCache('codex', [{ id: live.id }]);
    const unsupported = buildUpstreamRequest(live, [], []).body;
    assert.deepEqual(unsupported.reasoning, { effort: 'high' });
    assert.equal(unsupported.text, undefined);
    auth.tokenForModel = () => JSON.stringify(current);
    auth.resolveAccount = () => current.account;
    shared.MODEL_LIST_CACHE.clear();
    }

    // Runtime integration: the shared stream loop enforces response.completed,
    // not merely the parser helper. No tool loop or real network is needed.
    {
    const { streamChat } = require('../src/ai-stream.js');
    auth.resolveAccount = () => credential().account;
    auth.tokenForModel = () => JSON.stringify(credential());
    auth.getRefresher = () => null;
    const runtimeModel = { id: 'gpt-test', provider: 'codex', auth: 'oauth', oauthAccount: credential().account };
    let attempts = 0;
    global.fetch = async () => {
    attempts++;
    return jsonResponse({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'Plan limit', param: 'model' },
      internal: 'not-for-transcript' }, 429, { 'x-request-id': 'req-limit' });
    };
    const limited = await streamChat({ model: { ...runtimeModel }, messages: [{ role: 'user', content: 'Hi' }],
    noTools: true, nestedSubagent: true, onEvent: () => {} });
    assert.equal(limited.ok, false);
    assert.equal(attempts, 1, 'a plan limit is not a transient 429');
    const serialized = JSON.parse(JSON.stringify(limited.error));
    assert.equal(serialized.status, 429);
    assert.equal(serialized.providerCode, 'subscription_sharing_usage_limit_exceeded');
    assert.equal(serialized.requestId, 'req-limit');
    assert.equal(serialized.param, 'model');
    assert.equal(serialized.retryable, false);
    assert.ok(serialized.message.includes(codex.USAGE_URL));
    assert.ok(!JSON.stringify(serialized).includes('not-for-transcript'));
    global.fetch = async () => new Response(sse('response.output_text.delta', { delta: 'partial' }), { status: 200 });
    const truncated = await streamChat({ model: { ...runtimeModel }, messages: [{ role: 'user', content: 'Hi' }], noTools: true, onEvent: () => {} });
    assert.equal(truncated.ok, false);
    assert.equal(truncated.error.code, 'EINCOMPLETE_STREAM');
    global.fetch = async () => new Response(sse('response.output_text.delta', { delta: 'done' })
      + sse('response.completed', { response: { usage: { input_tokens: 3, output_tokens: 1 } } }), { status: 200 });
    const completed = await streamChat({ model: { ...runtimeModel }, messages: [{ role: 'user', content: 'Hi' }], noTools: true, onEvent: () => {} });
    assert.equal(completed.ok, true, JSON.stringify(completed.error));
    }

    // Discovery only reshapes authorized functions and never changes their names.
    {
    const { streamChat } = require('../src/ai-stream');
    const names = ['read_file', 'list_files', 'search_files', 'shell', 'list_features', 'get_chat',
    'list_chats', 'get_settings', 'list_projects', 'task', 'group_read', 'ask_user'];
    const specs = [...names, 'mcp__calendar__events'].map(name => ({ type: 'function', function: { name } }));
    const history = [{ role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'mcp__calendar__events', arguments: '{}' } }] }];
    const body = codex.buildRequest(model({ thinkingLevel: 'persistent' }), history, true, specs).body;
    assert.equal(body.input[0].namespace, 'mcp_calendar');
    assert.equal(body.reasoning?.effort, undefined);
    assert.equal(body.tools.find(t => t.name === 'mcp_calendar').tools[0].defer_loading, true);
    assert.ok(body.tools.some(t => t.name === 'read_file' && !t.defer_loading));
    const flat = await require('../src/codex-discovery').flattenRejected(body, new Response('unsupported namespace', { status: 400 }));
    assert.equal(flat.input[0].namespace, undefined);
    assert.deepEqual(flat.tools.map(t => t.name).sort(), specs.map(s => s.function.name).sort());
    assert.equal(await require('../src/codex-discovery').flattenRejected(body, new Response('bad effort', { status: 400 })), null);
    const tiny = codex.buildRequest(model(), [], true, [...specs, { type: 'function', function: { name: 'discover_tool' } }]);
    assert.ok(tiny.body.tools.every(t => t.type === 'function'));
    const [row] = codex.parseCatalog({ models: [{ slug: 'fixture', visibility: 'list',
    supported_reasoning_levels: ['max', 'ultra', 'persistent'].map(effort => ({ effort })) }] });
    assert.deepEqual(row.thinking.levels, ['max']);
    assert.deepEqual(row.catalogHints.excludedEfforts, ['ultra', 'persistent']);
    const sent = [];
    global.fetch = async (_, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return jsonResponse({ detail: 'Unsupported tool type: tool_search' }, 400);
    return new Response(sse('response.completed', { response: { usage: {} } }));
    };
    const result = await streamChat({ model: { id: 'gpt-test', provider: 'codex', auth: 'oauth', oauthAccount: credential().account },
    messages: [{ role: 'user', content: 'Hello' }], enabledTools: names, onEvent: () => {} });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(sent.length, 2);
    assert.ok(sent[0].tools.some(t => t.type === 'tool_search'));
    // Root chats always retain activate_skill in addition to the allowlist.
    assert.ok(sent[1].tools.every(t => t.type === 'function' && !t.defer_loading &&
    (names.includes(t.name) || t.name === 'activate_skill')));
    }

    // A completed tool round must not leak terminal state into the next one.
    {
    const { streamChat } = require('../src/ai-stream.js');
    auth.resolveAccount = () => credential().account;
    auth.tokenForModel = () => JSON.stringify(credential());
    auth.getRefresher = () => null;
    const runtimeModel = { id: 'gpt-test', provider: 'codex', auth: 'oauth', oauthAccount: credential().account };
    let round = 0;
    global.fetch = async () => {
      round++;
      if (round === 1) return new Response(sse('response.output_item.done', { output_index: 0,
      item: { type: 'function_call', call_id: 'call-1', name: 'list_features', arguments: '{}' } })
      + sse('response.completed', { response: { usage: {} } }), { status: 200 });
      return new Response(sse('response.output_text.delta', { delta: 'truncated second round' }), { status: 200 });
    };
    const result = await streamChat({ model: { ...runtimeModel }, messages: [{ role: 'user', content: 'Hi' }],
      enabledTools: ['list_features'], onEvent: () => {} });
    assert.equal(round, 2);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'EINCOMPLETE_STREAM', 'second-round EOF cannot inherit first-round completion');
    }

    // The shared JSON reader keeps its previous uncapped/default behavior for
    // existing large chat and dictation payloads; only new routes opt in.
    {
    const { readJsonBody } = require('../src/server-shared.js');
    const { Readable } = require('node:stream');
    const large = JSON.stringify({ dataUrl: 'data:image/png;base64,' + 'A'.repeat(2 * 1024 * 1024) });
    const parsed = await readJsonBody(Readable.from([large]));
    assert.equal(parsed.dataUrl.length > 1024 * 1024, true, 'existing >1 MiB JSON payload is not rejected by a new global cap');
    const array = await readJsonBody(Readable.from(['[1,2,3]']));
    assert.deepEqual(array, [1, 2, 3], 'existing JSON array contract is preserved');
    await assert.rejects(readJsonBody(Readable.from([large]), { maxBytes: 1024 }), (error) => error.status === 413);
    }

    // The plan-window balance route reads a preserved legacy web session only.
    // The official Sign in with ChatGPT token is rejected there, so the lookup
    // without a legacy session makes no request, and the retired five-hour
    // header sampling helper stays gone.
    assert.equal(credit.supportsBalance('codex'), true);
    let quotaCalls = 0;
    const quota = await credit.lookupBalance({ provider: 'codex', cred: 'official-tok',
      baseUrl: 'https://chatgpt.com/backend-api/codex', fetchImpl: async () => { quotaCalls++; return jsonResponse({}); } });
    assert.equal(quota.ok, false);
    assert.equal(quota.code, 'ENOAUTH');
    assert.equal(quotaCalls, 0);
    assert.equal(Object.hasOwn(credit, 'balanceFromCodexUsage'), true);
    assert.equal(Object.hasOwn(credit, 'rememberCodexSession'), false);
    assert.equal(credit.CODEX_USAGE_PATH, '/backend-api/wham/usage');

    // Static regression check: retired transport identifiers are not present
    // in executable owned inference code (comments may explain the removal).
    for (const file of ['src/ai-codex.js', 'src/ai-endpoints.js', 'src/modelList.js']) {
      const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
        .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
      assert.equal(source.includes('clientVersionFor'), false, file);
      assert.equal(source.includes('__chatgptAccountId'), false, file);
      assert.equal(source.includes('accountIdFor'), false, file);
      assert.equal(source.includes('rememberCodexSession'), false, file);
      assert.equal(source.includes('/backend-api/wham/usage\''), false, file);
    }
    // The plan-window read belongs to providerCredit.js on purpose; the
    // official inference adapter still never calls a private backend.
    {
      const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'providerCredit.js'), 'utf8')
        .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
      assert.equal(source.includes('clientVersionFor'), false, 'providerCredit.js');
      assert.equal(source.includes('__chatgptAccountId'), false, 'providerCredit.js');
      assert.equal(source.includes('accountIdFor'), false, 'providerCredit.js');
      assert.equal(source.includes('rememberCodexSession'), false, 'providerCredit.js');
    }

    console.log('PASS official ChatGPT inference: credential/scope gates, public catalog/request, headers/body, streaming/tools/errors/EOF, refresh and private-quota rejection');
  } finally {
    global.fetch = original.fetch;
    auth.tokenForModel = original.tokenForModel;
    auth.resolveAccount = original.resolveAccount;
    auth.getRefresher = original.getRefresher;
    auth.setToken = original.setToken;
    auth.getToken = original.getToken;
    require('../src/settings.js').close();
    fs.rmSync(process.env.MOUAIF_HOME, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
