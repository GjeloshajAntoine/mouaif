'use strict';

// Offline wire contracts. Exercise the adapters directly, without the preference
// store, provider credentials on disk, a running server or a live catalog.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { BUILDERS, listModels } = require('../src/ai-endpoints.js');
const codex = require('../src/ai-codex.js');

const messages = [{ role: 'user', content: 'Hello' }];
const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
const sampling = { temperature: 0, top_p: 0.85, frequency_penalty: -0.25, presence_penalty: 0.5, seed: 0 };
const extraSampling = { top_k: 24, min_p: 0.05, repetition_penalty: 1.1 };
const claude = 'claude-sonnet-4-5';

function build(provider, options, id = 'test-model') {
  return BUILDERS[provider]({ provider, id, __credential: 'fixture', ...options }, messages, true, tools).body;
}

function contains(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key);
}

function omits(actual, keys) {
  for (const key of keys) assert.ok(!Object.hasOwn(actual, key), `unexpected ${key}`);
}

for (const provider of ['openai-compatible', 'azure', 'mistral', 'groq', 'deepseek']) {
  test(`${provider}: zero temperature and numeric output cap`, () => {
    const body = build(provider, { temperature: 0, maxOutputTokens: 321 });
    const legacy = provider === 'mistral' || provider === 'deepseek';
    contains(body, { temperature: 0, [legacy ? 'max_tokens' : 'max_completion_tokens']: 321 });
    omits(body, ['maxOutputTokens', legacy ? 'max_completion_tokens' : 'max_tokens']);
  });
}

test('OpenAI-compatible: sampling and explicit false use Chat Completions keys', () => {
  const body = build('openai-compatible', { ...sampling, parallelToolCalls: false, thinkingLevel: 'high' });
  contains(body, { ...sampling, parallel_tool_calls: false, reasoning_effort: 'high' });
  omits(body, ['parallelToolCalls', 'thinkingLevel']);
});

test('Chat Completions: omit parallel_tool_calls when no tools will be attached', () => {
  for (const provider of ['openai-compatible', 'openrouter', 'azure', 'mistral', 'groq']) {
    for (const parallelToolCalls of [true, false]) {
      const model = { provider, id: 'test-model', __credential: 'fixture', parallelToolCalls };
      for (const specs of [undefined, []]) {
        omits(BUILDERS[provider](model, messages, true, specs).body, ['parallel_tool_calls']);
      }
    }
  }
  omits(build('openrouter', { outputModalities: ['image'], parallelToolCalls: true }), ['parallel_tool_calls']);
});

async function routerCatalog(t, data) {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data }));
  return listModels('openrouter', null);
}

for (const shape of ['array', 'object']) {
  test(`OpenRouter: ${shape} supported_parameters identifies budgets, efforts and no reasoning`, async (t) => {
    const params = (name) => shape === 'array' ? [name] : { [name]: {} };
    const rows = await routerCatalog(t, [
      { id: `anthropic/${claude}`, supported_parameters: params('reasoning') },
      { id: 'openai/test', supported_parameters: params('reasoning_effort') },
      { id: 'other/test', supported_parameters: params('temperature') }
    ]);
    const byId = Object.fromEntries(rows.map(row => [row.id, row]));
    assert.equal(byId[`anthropic/${claude}`].thinking?.kind, 'budget');
    assert.equal(byId['openai/test'].thinking?.kind, 'levels');
    assert.ok(!byId['other/test'].thinking);
    assert.deepEqual(byId['other/test'].supportedParameters, { temperature: {} });
  });
}

test('OpenRouter: retain model metadata and numeric defaults', async (t) => {
  const [row] = await routerCatalog(t, [{
    id: 'org/model', description: 'Example', context_length: 128000,
    knowledge_cutoff: '2025-01-01', expiration_date: '2028-01-01', default_parameters: { temperature: 0 }
  }]);
  contains(row, { description: 'Example', contextWindow: 128000, knowledgeCutoff: '2025-01-01',
    expirationDate: '2028-01-01', defaultParameters: { temperature: 0 } });
});

test('OpenRouter: advertised sampling, verbosity, tool toggle and output cap', () => {
  const expected = { ...sampling, ...extraSampling, verbosity: 'low', parallel_tool_calls: false };
  const supportedParameters = Object.fromEntries([...Object.keys(expected), 'max_completion_tokens'].map(k => [k, {}]));
  const body = build('openrouter', { supportedParameters, ...sampling, ...extraSampling,
    verbosity: 'low', parallelToolCalls: false, maxOutputTokens: 512 }, 'org/model');
  contains(body, { ...expected, max_completion_tokens: 512 });
  omits(body, ['supportedParameters', 'parallelToolCalls', 'maxOutputTokens']);
});

test('OpenRouter: max_tokens capability enables completion cap', () => {
  const body = build('openrouter', { supportedParameters: { max_tokens: {} }, maxOutputTokens: 512 });
  assert.equal(body.max_completion_tokens, 512);
  omits(body, ['max_tokens']);
});

test('OpenRouter: unsupported options and arbitrary advertised keys stay out', () => {
  const body = build('openrouter', { supportedParameters: { top_p: {}, arbitrary: {} },
    temperature: 0.7, top_p: 0.8, ...extraSampling, verbosity: 'high', parallelToolCalls: true, arbitrary: 1 });
  assert.equal(body.top_p, 0.8);
  omits(body, ['temperature', ...Object.keys(extraSampling), 'verbosity', 'parallel_tool_calls', 'arbitrary']);
});

test('OpenRouter Claude: budget strings become numeric reasoning.max_tokens, never effort', () => {
  for (const thinkingLevel of ['1024', '2048', '4096', '8192', '16384', '32768', '12345']) {
    const body = build('openrouter', { thinkingLevel, supportedParameters: { reasoning: {} } }, `anthropic/${claude}`);
    assert.equal(body.reasoning?.max_tokens, Number(thinkingLevel));
    omits(body, ['reasoning_effort']);
  }
});

test('OpenRouter Claude: disabled reasoning is distinct from provider default', () => {
  const request = thinkingLevel => build('openrouter', { thinkingLevel, supportedParameters: { reasoning: {} } }, `anthropic/${claude}`);
  omits(request(''), ['reasoning', 'reasoning_effort']);
  const off = request('off');
  omits(off, ['reasoning_effort']);
  assert.equal(off.reasoning?.enabled, false);
});

test('Anthropic: off allows sampling and an explicit max_tokens', () => {
  const body = build('anthropic', { thinkingLevel: 'off', temperature: 0, top_p: 0.8, top_k: 20, maxOutputTokens: 2048 }, claude);
  contains(body, { thinking: { type: 'disabled' }, temperature: 0, top_k: 20, max_tokens: 2048 });
  omits(body, ['top_p']);
  assert.equal(build('anthropic', { thinkingLevel: 'off', top_p: 0.8 }, claude).top_p, 0.8);
  omits(build('anthropic', { thinkingLevel: '' }, claude), ['thinking']);
});

test('Anthropic: enabled budget leaves answer room and suppresses temperature', () => {
  const body = build('anthropic', { thinkingLevel: '12345', temperature: 0.2 }, claude);
  contains(body.thinking, { type: 'enabled', budget_tokens: 12345 });
  assert.ok(body.max_tokens > 12345);
  omits(body, ['temperature']);
});

test('Gemini: generationConfig merges sampling, cap and thinking budget', () => {
  const body = build('gemini', { ...sampling, top_k: 24, thinkingLevel: '4096', maxOutputTokens: 8192 }, 'gemini-2.5-flash');
  contains(body.generationConfig, { temperature: 0, topP: 0.85, topK: 24, seed: 0, frequencyPenalty: -0.25,
    presencePenalty: 0.5, maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 4096, includeThoughts: true } });
  omits(body, [...Object.keys(sampling), 'top_k', 'maxOutputTokens']);
});

test('Ollama: options map cap and repetition penalty to native names', () => {
  const body = build('ollama', { temperature: 0, top_p: 0.85, seed: 0, ...extraSampling, maxOutputTokens: 123 });
  contains(body.options, { temperature: 0, top_p: 0.85, seed: 0, top_k: 24, min_p: 0.05, repeat_penalty: 1.1, num_predict: 123 });
  omits(body.options, ['repetition_penalty', 'maxOutputTokens']);
});

test('Ollama: on, off and inherited thinking are distinct', () => {
  assert.equal(build('ollama', { thinkingLevel: 'on' }).think, true);
  assert.equal(build('ollama', { thinkingLevel: 'off' }).think, false);
  omits(build('ollama', { thinkingLevel: '' }), ['think']);
});

const catalogModel = {
  slug: 'gpt-test', visibility: 'list', description: 'Example', context_window: 128000, max_context_window: 256000,
  default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
  supports_search_tool: true, support_verbosity: true, supports_reasoning_summary_parameter: true,
  supports_reasoning_summaries: true
};

test('Codex: only listed models, preserving order and capability metadata', () => {
  const rows = codex.parseCatalog({ models: [catalogModel, { slug: 'hidden', visibility: 'hide' },
    { slug: 'unknown' }, { slug: 'another', visibility: 'list', supports_reasoning_summaries: true }] });
  assert.deepEqual(rows.map(row => row.id), ['gpt-test', 'another']);
  assert.ok(!rows[1].supportsSummary);
  contains(rows[0], { description: 'Example', contextWindow: 128000, maxContextWindow: 256000,
    defaultReasoningLevel: 'medium', supportsSearchTool: true, supportsVerbosity: true, supportsSummary: true,
    thinking: { kind: 'levels', levels: ['medium', 'high'] } });
});

function responses(options, input = messages) {
  const [model] = codex.parseCatalog({ models: [catalogModel] });
  const credential = { version: 2, clientId: 'oaiapp_official_test', hostId: 'urn:uuid:123e4567-e89b-42d3-a456-426614174000',
    account: 'fixture@example.com', accountId: 'fixture', accessToken: 'fixture', refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 3600000, scope: `openid profile email offline_access resource.invoke ${codex.PLAN_SCOPE}` };
  return codex.buildRequest({ ...model, provider: 'codex', auth: 'oauth', __credential: credential, ...options }, input, true, tools);
}

test('Codex: speed and original image detail follow explicit catalog flags', () => {
  const fields = require('../src/model-fields');
  const [row] = codex.parseCatalog({ models: [{ ...catalogModel, supports_image_detail_original: true,
    service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }, { id: 'other' }], base_instructions: 'private' }] });
  assert.ok(!JSON.stringify(row).includes('private'));
  const descriptors = fields.describe('codex', row);
  assert.deepEqual(descriptors.find(f => f.key === 'fastMode').values, ['standard', 'fast', 'ultrafast']);
  assert.deepEqual(fields.select(descriptors, { fastMode: false }), { fastMode: 'standard' });
  const input = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }];
  const options = { fastMode: 'ultrafast', imageDetail: 'original' };
  const enabled = responses({ ...row, ...options }, input).body;
  assert.equal(enabled.service_tier, 'ultrafast');
  assert.equal(enabled.input[0].content[0].detail, 'original');
  const disabled = responses(options, input).body;
  assert.equal(disabled.service_tier, undefined);
  assert.equal(disabled.input[0].content[0].detail, undefined);
  assert.equal(responses({ ...row, fastMode: 'fast' }).body.service_tier, 'priority');
  assert.equal(responses({ ...row, fastMode: 'standard' }).body.service_tier, undefined);
});

test('Codex: catalog gates priority and hosted search and preserves summary defaults', () => {
  const [row] = codex.parseCatalog({ models: [{ ...catalogModel, service_tiers: [{ id: 'priority' }],
    default_verbosity: 'low', default_reasoning_summary: 'none' }] });
  assert.deepEqual(row.defaultParameters, { verbosity: 'low', summary: 'none' });
  const fields = require('../src/model-fields');
  const options = { fastMode: true, nativeWebSearch: true };
  assert.deepEqual(fields.select(fields.describe('codex', row), options), { ...options, fastMode: 'fast' });
  assert.deepEqual(fields.select(fields.describe('codex', {}), options), {});
  const { body } = responses({ ...row, ...options, thinkingLevel: 'high' });
  assert.equal(body.service_tier, 'priority');
  assert.deepEqual(body.tools.map(t => t.type), ['function', 'web_search']);
  assert.deepEqual(body.reasoning, { effort: 'high' });
  for (const disabled of [{ ...options, supportsSearchTool: false }, { ...row, fastMode: false, nativeWebSearch: false }]) {
    const request = responses(disabled).body;
    assert.equal(request.service_tier, undefined);
    assert.deepEqual(request.tools.map(t => t.type), ['function']);
  }
});

test('Codex: parallel tools default to true but accept explicit false', () => {
  assert.equal(responses({}).body.parallel_tool_calls, true);
  assert.equal(responses({ parallelToolCalls: false }).body.parallel_tool_calls, false);
});

test('Codex: summary and verbosity use public Responses fields only', () => {
  for (const summary of ['none', 'auto', 'concise', 'detailed']) {
    const { url, headers, body } = responses({ thinkingLevel: 'high', summary, verbosity: 'low',
      ...sampling, ...extraSampling, maxOutputTokens: 512, service_tier: 'priority', arbitrary: true });
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.deepEqual(Object.keys(headers).map(k => k.toLowerCase()).sort(), ['accept', 'authorization', 'content-type']);
    const reasoning = summary === 'none' ? { effort: 'high' } : { effort: 'high', summary };
    contains(body, { reasoning, text: { verbosity: 'low' }, stream: true, store: false });
    assert.deepEqual(Object.keys(body).sort(), ['input', 'model', 'parallel_tool_calls', 'reasoning', 'store', 'stream', 'text', 'tool_choice', 'tools']);
    assert.deepEqual(body.tools.map(tool => tool.type), ['function']);
  }
});
