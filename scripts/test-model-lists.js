'use strict';

// Smoke test for the per-provider model list adapters in src/ai.js.
// Verifies the public surface (listModels, parseOpenAIShapedModels,
// parseGeminiModels, parseOllamaModels, parseCuratedModels, the
// curated Copilot catalog) and the OpenAI-shaped / Gemini / Ollama
// response parsers — without hitting the network. The live
// /api/ai/models/live route is exercised in scripts/test-model-lists-live.js.

const ai = require('../src/ai.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')); }
}

function withStubbedFetch(impl, fn) {
  const orig = global.fetch;
  global.fetch = impl;
  return Promise.resolve()
    .then(() => fn())
    .finally(() => { global.fetch = orig; });
}

function resetStubbed() {
  // Module-scope stubs the test fixtures rely on. Reset between cases
  // so a value captured by an earlier fetch impl does not leak into
  // the next one (e.g. an Authorization header from the cred-bearing
  // case appearing in the no-cred case).
  lastUrl = null;
  lastHeaders = null;
}

async function main() {
  // 1) Module surface.
  check('exports listModels',   typeof ai.listModels === 'function');
  check('exports ENDPOINTS',    typeof ai.ENDPOINTS === 'object');
  for (const p of ['openai-compatible', 'anthropic', 'gemini', 'ollama', 'github-copilot', 'openrouter', 'azure', 'mistral', 'groq', 'deepseek']) {
    check('ENDPOINTS has ' + p, !!ai.ENDPOINTS[p]);
    check('ENDPOINTS[' + p + '] has listModels', typeof ai.ENDPOINTS[p].listModels === 'function');
  }

  // 2) Copilot: curated catalog (no fetch).
  const copilot = await ai.listModels('github-copilot', null);
  check('copilot: returns array', Array.isArray(copilot));
  check('copilot: non-empty', copilot.length > 0);
  check('copilot: gpt-4o present', copilot.some((m) => m.id === 'gpt-4o'));
  check('copilot: gpt-5 present',  copilot.some((m) => m.id === 'gpt-5'));
  check('copilot: all entries have id+label',
    copilot.every((m) => typeof m.id === 'string' && m.id && typeof m.label === 'string' && m.label));
  check('copilot: all entries have contextWindow',
    copilot.every((m) => typeof m.contextWindow === 'number' && m.contextWindow > 0));
  check('copilot: dedupes by id',
    new Set(copilot.map((m) => m.id)).size === copilot.length);
  check('copilot: sorted by id',
    copilot.every((m, i, a) => i === 0 || a[i - 1].id.localeCompare(m.id) <= 0));

  // 3) OpenAI-shaped parser: known shape.
  const oaShape = {
    data: [
      { id: 'gpt-4o', context_window: 128000 },
      { id: 'gpt-5', context_window: 400000 },
      { /* no id — should be dropped */ }
    ]
  };
  let lastUrl = null;
  let lastHeaders = null;
  await withStubbedFetch(async (url, opts) => {
    lastUrl = url; lastHeaders = opts && opts.headers;
    return { ok: true, status: 200, statusText: 'OK', json: async () => oaShape };
  }, async () => {
    const out = await ai.listModels('openai-compatible', 'sk-test-1234');
    check('openai-compatible: ends with /models', /\/models$/.test(lastUrl),
      'lastUrl=' + lastUrl);
    check('openai-compatible: sends Bearer header',
      lastHeaders && lastHeaders.Authorization === 'Bearer sk-test-1234');
    check('openai-compatible: drops entries with no id',
      out.length === 2 && out.every((m) => m.id));
    check('openai-compatible: keeps context_window',
      out.find((m) => m.id === 'gpt-4o').contextWindow === 128000);
  });

  // 4) OpenAI-shaped: no cred -> no Authorization header (open catalog).
  await withStubbedFetch(async (url, opts) => {
    lastUrl = url; lastHeaders = opts && opts.headers;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: [{ id: 'public-model' }] }) };
  }, async () => {
    const out = await ai.listModels('openai-compatible', null);
    check('openai-compatible(no cred): no Authorization header',
      !lastHeaders || !lastHeaders.Authorization);
    check('openai-compatible(no cred): returns public models',
      out.length === 1 && out[0].id === 'public-model');
  });

  // 5) OpenAI-shaped: error path -> EUPSTREAM.
  await withStubbedFetch(async () => ({
    ok: false, status: 401, statusText: 'Unauthorized',
    json: async () => ({ error: { message: 'bad key' } })
  }), async () => {
    let caught = null;
    try { await ai.listModels('openai-compatible', 'bad'); }
    catch (e) { caught = e; }
    check('openai-compatible: 401 -> throws',
      caught && caught.code === 'EUPSTREAM' && caught.status === 401);
  });

  // 6) OpenRouter parser: same OpenAI-shaped contract.
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({
      data: [
        { id: 'openai/gpt-5' },
        { id: 'anthropic/claude-sonnet-5',
          pricing: { prompt: '0.000004', completion: '0.000016', image: '0.000008',
                     input_cache_read: '0.0000008', input_cache_write: '0.000005' } }
      ]
    }) };
  }, async () => {
    const out = await ai.listModels('openrouter', null);
    check('openrouter: /api/v1/models URL', /\/api\/v1\/models$/.test(lastUrl));
    check('openrouter: 2 entries', out.length === 2);
    check('openrouter: anthropic/claude-sonnet-5 present',
      out.some((m) => m.id === 'anthropic/claude-sonnet-5'));
    check('openrouter: pricing + cache factors pulled from the API',
      out.some((m) => m.id === 'anthropic/claude-sonnet-5'
        && m.pricing && Math.abs(m.pricing.inputPer1K - 0.004) < 1e-12
        && Math.abs(m.pricing.cacheReadFactor - 0.2) < 1e-12),
      JSON.stringify(out));
  });

  // 6b) The context window is read under whichever name the provider uses.
  //     Only `context_window` used to be read, so OpenRouter (which reports
  //     `context_length` on all 465 of its chat rows and `context_window` on
  //     none) and Mistral (`max_context_length`) lost the window entirely and
  //     the chat header's Context pill fell back to a bare `context 14.8K` with
  //     no `/200K (7%)` fraction.
  {
    const payloads = [
      ['openrouter', { data: [{ id: 'anthropic/claude-sonnet-5.5', context_length: 1000000 }] }, 1000000],
      ['openrouter', { data: [{ id: 'x', top_provider: { context_length: 131072 } }] }, 131072],
      ['mistral', { data: [{ id: 'mistral-large-latest', max_context_length: 131072 }] }, 131072],
      ['groq', { data: [{ id: 'llama-3.3-70b-versatile', context_window: 131072 }] }, 131072],
      ['openai-compatible', { data: [{ id: 'gpt-4o', context_window: 128000 }] }, 128000]
    ];
    for (const [provider, body, expected] of payloads) {
      await withStubbedFetch(async () => ({ ok: true, status: 200, json: async () => body }), async () => {
        const out = await ai.listModels(provider, 'k');
        check(provider + ': context window read as ' + expected,
          out[0] && out[0].contextWindow === expected,
          provider + ' -> ' + JSON.stringify(out[0] && out[0].contextWindow));
      });
    }
    // A provider that reports no window still yields undefined (no guess), and
    // a zero/garbage value is ignored rather than shown as a real budget.
    await withStubbedFetch(async () => ({
      ok: true, status: 200, json: async () => ({ data: [{ id: 'a' }, { id: 'b', context_length: 0 }, { id: 'c', context_length: 'nonsense' }] })
    }), async () => {
      const out = await ai.listModels('deepseek', 'k');
      check('a provider with no reported window stays undefined',
        out.every((m) => m.contextWindow === undefined), JSON.stringify(out));
    });
  }

  // 7) Gemini parser: { models: [{ name, displayName, inputTokenLimit, supportedGenerationMethods }] }
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({
      models: [
        { name: 'models/gemini-2.5-pro',   displayName: 'Gemini 2.5 Pro',  inputTokenLimit: 1048576,
          supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/text-embedding-004', displayName: 'Text Embedding',
          supportedGenerationMethods: ['embedContent', 'countTokens'] },
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', inputTokenLimit: 1048576,
          supportedGenerationMethods: ['generateContent'] }
      ]
    }) };
  }, async () => {
    const out = await ai.listModels('gemini', null);
    check('gemini: drops "models/" prefix',
      out.every((m) => !m.id.startsWith('models/')));
    check('gemini: drops embed-only models',
      !out.some((m) => m.id === 'text-embedding-004'));
    check('gemini: keeps gemini-2.5-pro + flash', out.length === 2);
    check('gemini: contextWindow from inputTokenLimit',
      out.find((m) => m.id === 'gemini-2.5-pro').contextWindow === 1048576);
  });

  // 8) Gemini credentials stay out of request URLs for all three slices.
  await withStubbedFetch(async (url, opts) => {
    lastUrl = url;
    lastHeaders = opts.headers;
    check('gemini: refuses redirects', opts.redirect === 'error');
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ models: [] }) };
  }, async () => {
    for (const list of ['listModels', 'listImageModels', 'listLiveModels']) {
      lastUrl = lastHeaders = null;
      await ai[list]('gemini', 'AIza-test');
      check('gemini: ' + list + ' uses header only', lastHeaders['x-goog-api-key'] === 'AIza-test'
        && !lastUrl.includes('AIza-test') && !new URL(lastUrl).searchParams.has('key'));
      await ai[list]('gemini', null);
      check('gemini: ' + list + ' omits missing key', !('x-goog-api-key' in lastHeaders));
    }
  });

  // 8b) Gemini honors the connection's base URL, and does not double the path
  //     when the saved URL carries a trailing slash or an existing /v1beta.
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ models: [] }) };
  }, async () => {
    await ai.listModels('gemini', 'k', undefined, 'https://gemini-proxy.internal/');
    check('gemini: configured base URL used, trailing slash collapsed',
      lastUrl === 'https://gemini-proxy.internal/v1beta/models?pageSize=200',
      'url=' + lastUrl);
    await ai.listImageModels('gemini', 'k', undefined, 'https://gemini-proxy.internal/');
    check('gemini image slice: same configured base URL',
      lastUrl === 'https://gemini-proxy.internal/v1beta/models?pageSize=200',
      'url=' + lastUrl);
  });

  // 8c) The Gemini *builder* reads the same base URL as the catalogue, so chat
  //     and list cannot disagree about the host. The builder hard-coded the
  //     public API root while the Anthropic and Ollama builders honored
  //     model.baseUrl, which made a configured Gemini proxy list one host's
  //     models and chat against another's.
  {
    const proxied = ai.BUILDERS.gemini({
      id: 'gemini-2.5-flash', provider: 'gemini', apiKey: 'k',
      baseUrl: 'https://gemini-proxy.internal'
    }, [{ role: 'user', content: 'hi' }], true);
    check('gemini builder: configured base URL used',
      proxied.url === 'https://gemini-proxy.internal/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      'url=' + proxied.url);
    const defaults = ai.BUILDERS.gemini({ id: 'gemini-2.5-flash', provider: 'gemini', apiKey: 'k' },
      [{ role: 'user', content: 'hi' }], true);
    check('gemini builder: public API root when no base URL is set',
      defaults.url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      'url=' + defaults.url);
    const imagen = ai.BUILDERS.gemini({
      id: 'imagen-4', provider: 'gemini', apiKey: 'k', baseUrl: 'https://gemini-proxy.internal'
    }, [{ role: 'user', content: 'draw' }], false);
    check('gemini builder: Imagen predict uses the configured base URL',
      imagen.url === 'https://gemini-proxy.internal/v1beta/models/imagen-4:predict',
      'url=' + imagen.url);
  }

  // 9) Ollama: { models: [{ name, ... }] } from /api/tags.
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({
      models: [
        { name: 'llama3.1:8b',  size: 5000000000 },
        { name: 'qwen2.5:7b',   size: 5000000000 },
        { /* no name — should be dropped */ }
      ]
    }) };
  }, async () => {
    const out = await ai.listModels('ollama', null);
    check('ollama: /api/tags URL', /\/api\/tags$/.test(lastUrl));
    check('ollama: drops entries with no name',
      out.length === 2 && out.every((m) => m.id));
    check('ollama: label === id', out.every((m) => m.label === m.id));
  });

  // 9b) Ollama honors the connection's base URL. buildOllamaRequest already
  //     sends chat to model.baseUrl; hard-coding the loopback default here made
  //     the picker list localhost's catalog for a remote connection.
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ models: [] }) };
  }, async () => {
    await ai.listModels('ollama', null, undefined, 'http://10.0.0.9:11434/');
    check('ollama: configured base URL used, trailing slash collapsed',
      lastUrl === 'http://10.0.0.9:11434/api/tags', 'url=' + lastUrl);
  });

  // 10) listModels on an unknown provider -> ENO_LIST.
  let caught = null;
  try { await ai.listModels('not-a-provider', null); }
  catch (e) { caught = e; }
  check('listModels(unknown): ENO_LIST',
    caught && caught.code === 'ENO_LIST');

  // 11) listModels output: always { id, label } shape.
  const sample = await ai.listModels('github-copilot', null);
  check('listModels: every entry has id+label',
    sample.every((m) => typeof m.id === 'string' && m.id && typeof m.label === 'string' && m.label));
  check('listModels: no empty ids',
    !sample.some((m) => !m.id || m.id.trim() === ''));

  // 12) OpenAI-compatible: 401 + no cred -> ENO_APIKEY (so the HTTP
  //     layer can return 400 "add an API key" instead of a generic
  //     502 "upstream misbehaved"). The case the chat UI hits when
  //     the user has not configured a key yet.
  await withStubbedFetch(async () => ({
    ok: false, status: 401, statusText: 'Unauthorized',
    json: async () => ({})
  }), async () => {
    let caught = null;
    try { await ai.listModels('openai-compatible', null); }
    catch (e) { caught = e; }
    check('openai-compatible (no cred, 401): ENO_APIKEY',
      caught && caught.code === 'ENO_APIKEY', 'caught=' + (caught && caught.code));
    check('openai-compatible (no cred, 401): provider echoed',
      caught && caught.provider === 'openai-compatible');
  });

  // 13) OpenAI-compatible: 401 WITH cred -> still EUPSTREAM (the
  //     key is bad; the user already has one, the upstream rejected
  //     it). The chat UI surfaces "returned 401" so the user can
  //     re-check the key.
  await withStubbedFetch(async () => ({
    ok: false, status: 401, statusText: 'Unauthorized',
    json: async () => ({})
  }), async () => {
    let caught = null;
    try { await ai.listModels('openai-compatible', 'sk-stale'); }
    catch (e) { caught = e; }
    check('openai-compatible (with cred, 401): EUPSTREAM + status 401',
      caught && caught.code === 'EUPSTREAM' && caught.status === 401,
      'caught=' + JSON.stringify(caught));
  });

  // 14) Gemini: 403 + no cred -> ENO_APIKEY (the public list used
  //     to be open, now requires a key).
  await withStubbedFetch(async () => ({
    ok: false, status: 403, statusText: 'Forbidden',
    json: async () => ({})
  }), async () => {
    let caught = null;
    try { await ai.listModels('gemini', null); }
    catch (e) { caught = e; }
    check('gemini (no cred, 403): ENO_APIKEY',
      caught && caught.code === 'ENO_APIKEY', 'caught=' + (caught && caught.code));
  });

  // 15) Ollama: fetch() throws -> EUNREACHABLE. Node 18+ collapses
  //     ECONNREFUSED / ENOTFOUND into a generic TypeError("fetch
  //     failed"); the adapter must surface that as a typed code so
  //     the HTTP layer returns 503, not 502.
  await withStubbedFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
    let caught = null;
    try { await ai.listModels('ollama', null); }
    catch (e) { caught = e; }
    check('ollama: fetch throws -> EUNREACHABLE',
      caught && caught.code === 'EUNREACHABLE', 'caught=' + (caught && caught.code));
    check('ollama: provider echoed on EUNREACHABLE',
      caught && caught.provider === 'ollama');
  });

  // 16) OpenAI-compatible: fetch() throws -> EUNREACHABLE too.
  await withStubbedFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
    let caught = null;
    try { await ai.listModels('openai-compatible', 'sk-x'); }
    catch (e) { caught = e; }
    check('openai-compatible: fetch throws -> EUNREACHABLE',
      caught && caught.code === 'EUNREACHABLE', 'caught=' + (caught && caught.code));
  });

  // 17) OpenRouter: fetch() throws -> EUNREACHABLE.
  await withStubbedFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
    let caught = null;
    try { await ai.listModels('openrouter', 'sk-x'); }
    catch (e) { caught = e; }
    check('openrouter: fetch throws -> EUNREACHABLE',
      caught && caught.code === 'EUNREACHABLE', 'caught=' + (caught && caught.code));
  });

  // 18) OpenAI/OpenRouter streaming requests explicitly ask for final usage.
  const openaiReq = ai.BUILDERS['openai-compatible']({
    id: 'gpt-4o-mini', provider: 'openai-compatible', apiKey: 'sk-test'
  }, [{ role: 'user', content: 'hi' }], true);
  check('openai-compatible: stream_options.include_usage is set',
    openaiReq.body && openaiReq.body.stream_options && openaiReq.body.stream_options.include_usage === true);
  const openrouterReq = ai.BUILDERS.openrouter({
    id: 'openai/gpt-5-mini', provider: 'openrouter', apiKey: 'sk-or-test'
  }, [{ role: 'user', content: 'hi' }], true);
  check('openrouter: stream_options.include_usage is set',
    openrouterReq.body && openrouterReq.body.stream_options && openrouterReq.body.stream_options.include_usage === true);
  check('openrouter: usage.include is set for billed cost',
    openrouterReq.body && openrouterReq.body.usage && openrouterReq.body.usage.include === true);

  // 19) Azure: OpenAI-shaped builder, api-key header, api-version on the
  //     deployment URL. Azure is the odd one: the base URL already
  //     includes /openai/deployments/<deploy>, so joinUrl must not
  //     collide, and the api-version must be appended AFTER the joined
  //     /chat/completions path.
  const azureReq = ai.BUILDERS.azure({
    id: 'gpt4-deploy', provider: 'azure', apiKey: 'az-key',
    baseUrl: 'https://myres.openai.azure.com/openai/deployments/gpt4-deploy'
  }, [{ role: 'user', content: 'hi' }], true);
  check('azure: api-key header used, no Authorization Bearer',
    azureReq.headers['api-key'] === 'az-key' && !azureReq.headers.Authorization,
    JSON.stringify(azureReq.headers));
  check('azure: api-version appended after /chat/completions',
    /\/chat\/completions\?api-version=2024-10-21$/.test(azureReq.url),
    'url=' + azureReq.url);
  check('azure: stream_options.include_usage is set',
    azureReq.body && azureReq.body.stream_options && azureReq.body.stream_options.include_usage === true);
  const azureNoKey = ai.BUILDERS.azure({
    id: 'd', provider: 'azure', apiKey: undefined,
    baseUrl: 'https://x.openai.azure.com/openai/deployments/d'
  }, [{ role: 'user', content: 'hi' }], false);
  check('azure: api-version default applied without model.apiVersion',
    /api-version=2024-10-21/.test(azureNoKey.url), 'url=' + azureNoKey.url);

  // 20) Azure listModels: queries the *resource* catalog with api-key. Azure's
  //     connection base URL is the deployment URL, so the adapter must derive
  //     the resource origin and append /openai/models; joining ENDPOINTS.azure's
  //     (empty) base URL produced a relative path fetch() rejects outright.
  await withStubbedFetch(async (url, opts) => {
    lastUrl = url; lastHeaders = opts && opts.headers;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({
      data: [{ id: 'gpt-4o', context_window: 128000 }]
    }) };
  }, async () => {
    const out = await ai.listModels('azure', 'az-key', undefined,
      'https://myres.openai.azure.com/openai/deployments/gpt4-deploy');
    check('azure listModels: resource-root /openai/models URL with api-version',
      lastUrl === 'https://myres.openai.azure.com/openai/models?api-version=2024-10-21',
      'url=' + lastUrl);
    check('azure listModels: api-key header',
      lastHeaders && lastHeaders['api-key'] === 'az-key' && !lastHeaders.Authorization);
    check('azure listModels: parses OpenAI-shaped models',
      out.length === 1 && out[0].id === 'gpt-4o');
  });

  // 20b) Azure listModels without a base URL: Azure has no public default
  //      resource, so this is a typed EBADINPUT (actionable) rather than a
  //      relative URL that fails as a bare TypeError inside fetch().
  {
    let caught = null;
    try { await ai.listModels('azure', 'az-key'); }
    catch (e) { caught = e; }
    check('azure listModels: no base URL -> EBADINPUT',
      caught && caught.code === 'EBADINPUT', 'caught=' + (caught && caught.code));
  }

  // 21) Mistral / Groq / DeepSeek: OpenAI-shaped listModels adapters.
  for (const p of ['mistral', 'groq', 'deepseek']) {
    await withStubbedFetch(async (url, opts) => {
      lastUrl = url; lastHeaders = opts && opts.headers;
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({
        data: [{ id: 'test-model' }]
      }) };
    }, async () => {
      const out = await ai.listModels(p, 'key-' + p);
      check(p + ' listModels: /models URL', /\/models$/.test(lastUrl), 'url=' + lastUrl);
      check(p + ' listModels: Bearer header',
        lastHeaders && lastHeaders.Authorization === 'Bearer key-' + p);
      check(p + ' listModels: parses OpenAI-shaped models',
        out.length === 1 && out[0].id === 'test-model');
    });
    const req = ai.BUILDERS[p]({ id: 'm1', provider: p, apiKey: 'k' }, [{ role: 'user', content: 'hi' }], true);
    check(p + ': Bearer header in builder',
      req.headers && req.headers.Authorization === 'Bearer k');
    check(p + ': stream_options.include_usage is set',
      req.body && req.body.stream_options && req.body.stream_options.include_usage === true);
  }

  // 21b) Mistral honors the connection's base URL. The chat builder already
  //      routes to model.baseUrl; the hard-coded catalog URL offered
  //      api.mistral.ai's models to a connection pointed at a gateway, proxy,
  //      or regional host — a list that disagreed with where chat went.
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: [] }) };
  }, async () => {
    await ai.listModels('mistral', 'key-mistral', undefined, 'https://gateway.corp.example/v1');
    check('mistral listModels: configured base URL used',
      lastUrl === 'https://gateway.corp.example/v1/models', 'url=' + lastUrl);
    await ai.listModels('mistral', 'key-mistral', undefined, 'https://gateway.corp.example/v1/');
    check('mistral listModels: trailing slash collapsed',
      lastUrl === 'https://gateway.corp.example/v1/models', 'url=' + lastUrl);
    await ai.listModels('mistral', 'key-mistral');
    check('mistral listModels: public endpoint when no base URL is set',
      lastUrl === 'https://api.mistral.ai/v1/models', 'url=' + lastUrl);
  });

  // 21b-2) Mistral lists every product in one catalog. Only chat rows belong
  //        in the chat picker; dictation gets the speech-to-text ones.
  const mistralRows = [
    { id: 'mistral-large-4', capabilities: { completion_chat: true }, reasoning_efforts: ['low', 'medium', 'high'] },
    { id: 'codestral-2508', capabilities: { completion_chat: true }, reasoning_efforts: null },
    { id: 'mistral-embed', capabilities: { completion_chat: false } },
    { id: 'voxtral-mini-transcribe-3', capabilities: { completion_chat: false, audio_transcription: true } }
  ];
  await withStubbedFetch(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ data: mistralRows }) }), async () => {
    const chat = await ai.listModels('mistral', 'k');
    check('mistral: only chat models are listed', chat.map((m) => m.id).join() === 'codestral-2508,mistral-large-4', JSON.stringify(chat));
    check('mistral: reported reasoning levels are offered', chat[1].thinking?.levels.join() === 'low,medium,high' && !chat[0].thinking);
    const speech = await ai.listTranscriptionModels('mistral', 'k');
    check('mistral: dictation lists the speech-to-text models',
      speech.length === 1 && speech[0].id === 'voxtral-mini-transcribe-3' && speech[0].outputModalities[0] === 'transcription', JSON.stringify(speech));
  });
  await withStubbedFetch(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ data: [{ id: 'voxtral-x' }] }) }), async () => {
    check('mistral gateway without capabilities keeps its rows',
      (await ai.listModels('mistral', 'k')).length === 1 && (await ai.listTranscriptionModels('mistral', 'k')).length === 1);
  });

  // Names: an alias that hides its version says which model it is now.
  const named = [
    { id: 'mistral-large-latest', name: 'mistral-large-4', aliases: ['mistral-large-4'] },
    { id: 'mistral-large-4', name: 'mistral-large-4', aliases: ['mistral-large-latest'] },
    { id: 'mistral-medium-latest', name: 'mistral-medium-latest', aliases: ['mistral-medium', 'mistral-medium-3-5'] },
    { id: 'mistral-medium-3-5', name: 'mistral-medium-latest', aliases: ['mistral-medium-latest'] },
    { id: 'voxtral-small-2507', name: 'Voxtral Small Transcribe', aliases: [] }
  ];
  await withStubbedFetch(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ data: named }) }), async () => {
    const labels = Object.fromEntries((await ai.listModels('mistral', 'k')).map((m) => [m.id, m.label]));
    check('mistral: names show the version behind an alias', JSON.stringify(named.map((m) => labels[m.id])) === JSON.stringify([
      'mistral-large-latest (mistral-large-4)', 'mistral-large-4', 'mistral-medium-latest (mistral-medium-3-5)', 'mistral-medium-3-5', 'Voxtral Small Transcribe'
    ]), JSON.stringify(labels));
    check('openrouter: the provider\'s own name is used', (await ai.listModels('openrouter', null)).some((m) => m.label === 'Voxtral Small Transcribe'));
  });

  // 21b-3) A Mistral reasoning model streams content as parts, and one chunk
  //        can close the thinking and open the answer.
  {
    const content = [{ type: 'thinking', thinking: [{ type: 'text', text: 'so 391' }] }, { type: 'text', text: '3' }];
    for (const key of ['delta', 'message']) {
      const events = [...ai.PARSERS.mistral('message', JSON.stringify({ choices: [{ [key]: { content } }] }))]
        .filter((e) => ['reasoning', 'message'].includes(e.name)).map((e) => e.name + ':' + e.data.delta);
      check('mistral ' + key + ': thinking and answer parts both arrive', events.join('|') === 'reasoning:so 391|message:3', events.join('|'));
    }
  }

  // 21c) The same rule for the others: asking the public service sent it the
  //      key of a private gateway.
  await withStubbedFetch(async (url) => {
    lastUrl = url;
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: [] }) };
  }, async () => {
    const gateway = 'https://gateway.corp.example/v1/';
    for (const p of ['groq', 'deepseek', 'openrouter']) {
      await ai.listModels(p, 'k', undefined, gateway);
      check(p + ' listModels: configured base URL used', lastUrl === gateway + 'models', 'url=' + lastUrl);
    }
    await ai.listTranscriptionModels('openrouter', 'k', undefined, gateway);
    check('openrouter transcription list: configured base URL used', lastUrl === gateway + 'models?output_modalities=transcription', 'url=' + lastUrl);
    await ai.listImageModels('openrouter', 'k', undefined, gateway);
    check('openrouter image list: configured base URL used', lastUrl === gateway + 'images/models', 'url=' + lastUrl);
  });

  // 22) New providers: missing cred + 401 -> ENO_APIKEY. Azure is asked with
  //     the deployment URL a real connection carries (it has no public default
  //     resource, so an empty base URL is a separate, earlier EBADINPUT).
  const AZURE_DEPLOY = 'https://myres.openai.azure.com/openai/deployments/gpt4-deploy';
  for (const p of ['azure', 'mistral', 'groq', 'deepseek']) {
    await withStubbedFetch(async () => ({
      ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({})
    }), async () => {
      let caught = null;
      try { await ai.listModels(p, null, undefined, p === 'azure' ? AZURE_DEPLOY : undefined); }
      catch (e) { caught = e; }
      check(p + ' (no cred, 401): ENO_APIKEY',
        caught && caught.code === 'ENO_APIKEY', 'caught=' + (caught && caught.code));
    });
  }

  // 23) New providers: fetch() throws -> EUNREACHABLE.
  for (const p of ['azure', 'mistral', 'groq', 'deepseek']) {
    await withStubbedFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
      let caught = null;
      try { await ai.listModels(p, 'k', undefined, p === 'azure' ? AZURE_DEPLOY : undefined); }
      catch (e) { caught = e; }
      check(p + ': fetch throws -> EUNREACHABLE',
        caught && caught.code === 'EUNREACHABLE', 'caught=' + (caught && caught.code));
    });
  }

  // Summary.
  console.log('---');
  console.log('passed: ' + passed);
  console.log('failed: ' + failed);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
