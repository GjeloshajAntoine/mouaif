'use strict';

// Verify cached-input usage normalization for providers that include cached
// tokens inside their total prompt count.
const { PARSERS } = require('../src/ai.js');

let failed = 0;
let passed = 0;
function check(name, condition, detail) {
  if (condition) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  -- ' + detail : '')); }
}

function events(parser, data) {
  return Array.from(parser('message', JSON.stringify(data)));
}

{
  const parsed = events(PARSERS['openai-compatible'], {
    choices: [],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 800 }
    }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('OpenAI: prompt total preserved', usage.promptTokens === 1000, JSON.stringify(usage));
  check('OpenAI: cached prompt subset normalized', usage.cacheReadTokens === 800, JSON.stringify(usage));
}

{
  const parsed = events(PARSERS.deepseek, {
    choices: [],
    usage: {
      prompt_tokens: 2000,
      completion_tokens: 150,
      prompt_cache_hit_tokens: 1800,
      prompt_cache_miss_tokens: 200
    }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('DeepSeek: prompt total preserved', usage.promptTokens === 2000, JSON.stringify(usage));
  check('DeepSeek: prompt_cache_hit_tokens normalized', usage.cacheReadTokens === 1800, JSON.stringify(usage));
}
{
  const parsed = events(PARSERS.openrouter, {
    choices: [],
    usage: {
      promptTokens: 900,
      completionTokens: 40,
      promptTokensDetails: { cachedTokens: 700 }
    }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('OpenRouter: camelCase cached subset normalized', usage.cacheReadTokens === 700, JSON.stringify(usage));
}

{
  const parsed = events(PARSERS.gemini, {
    candidates: [],
    usageMetadata: {
      promptTokenCount: 1200,
      candidatesTokenCount: 60,
      thoughtsTokenCount: 140,
      cachedContentTokenCount: 1000
    }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('Gemini: prompt total preserved', usage.promptTokens === 1200, JSON.stringify(usage));
  check('Gemini: thoughtsTokenCount added to completionTokens (60 + 140 = 200)', usage.completionTokens === 200, JSON.stringify(usage));
  check('Gemini: cached content subset normalized', usage.cacheReadTokens === 1000, JSON.stringify(usage));
}

{
  // OpenRouter forwarding Claude with the injected cache_control markers
  // reports the write next to the read, both inside prompt_tokens.
  const parsed = events(PARSERS.openrouter, {
    choices: [],
    usage: {
      prompt_tokens: 5000,
      completion_tokens: 80,
      prompt_tokens_details: { cached_tokens: 3000, cache_write_tokens: 1500 }
    }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('OpenRouter: cache_write_tokens normalized to cacheCreationTokens', usage.cacheCreationTokens === 1500, JSON.stringify(usage));
  check('OpenRouter: cache read kept beside the write', usage.cacheReadTokens === 3000, JSON.stringify(usage));
}

{
  // A LiteLLM-style gateway passes Anthropic's own field through.
  const parsed = events(PARSERS['openai-compatible'], {
    choices: [],
    usage: { prompt_tokens: 4000, completion_tokens: 20, cache_creation_input_tokens: 2500 }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('Gateway: cache_creation_input_tokens normalized', usage.cacheCreationTokens === 2500, JSON.stringify(usage));
}

{
  const parsed = events(PARSERS['openai-compatible'], {
    choices: [],
    usage: { prompt_tokens: 100, completion_tokens: 5 }
  });
  const usage = parsed.find((event) => event.name === 'done').data.usage;
  check('OpenAI: no cache count reported stays unknown', usage.cacheCreationTokens === undefined && usage.cacheReadTokens === undefined, JSON.stringify(usage));
}

console.log('--- ' + passed + ' passed, ' + failed + ' failed ---');
process.exit(failed ? 1 : 0);
