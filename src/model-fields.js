'use strict';

// Only offer fields our request builders know how to serialize. Never pass
// provider-defined parameter names straight through from a catalog.
function describe(type, row) {
  if (!row) return [];
  const fields = [];
  const add = (key, label, values) => fields.push({ key, label, values });
  const thinking = row.thinking;
  if (thinking?.kind === 'levels' && Array.isArray(thinking.levels)) {
    const levels = thinking.levels.filter(v => typeof v === 'string' && /^[a-z0-9_-]{1,32}$/i.test(v));
    if (levels.length) add('thinkingLevel', 'Reasoning', levels);
  } else if (thinking?.kind === 'budget') {
    add('thinkingLevel', 'Thinking budget (tokens)', ['1024', '2048', '4096', '8192']);
  } else if (type === 'ollama') {
    add('thinkingLevel', 'Thinking', ['on']);
  }
  const supports = key => type === 'openrouter' && Object.hasOwn(row.supportedParameters || {}, key);
  if ((type === 'codex' && row.supportsVerbosity) || supports('verbosity')) {
    add('verbosity', 'Verbosity', ['low', 'medium', 'high']);
  }
  if (type === 'codex' && row.supportsSummary) {
    add('summary', 'Reasoning summary', ['auto', 'concise', 'detailed']);
  }
  if (supports('temperature')) add('temperature', 'Temperature', ['0', '0.2', '0.5', '0.7', '1']);
  return fields;
}

async function warm(providerId) {
  // Use the same credential-aware, TTL-limited cache as the picker.
  try { await require('./modelList').liveModelsFor(providerId); }
  catch { /* A missing catalog must not stop chat. */ }
}

function fields(providerId, modelId) {
  const { providerTypeOf } = require('./providerConnections');
  const { MODEL_LIST_CACHE, modelListCacheKey, credHashFor, baseUrlForProvider } = require('./server-shared');
  const key = modelListCacheKey(providerId, credHashFor(providerId), 'chat', baseUrlForProvider(providerId));
  const row = MODEL_LIST_CACHE.get(key)?.models.find(m => m.id === modelId);
  return describe(providerTypeOf(providerId), row);
}

function filter(providerId, modelId, values) {
  const result = {};
  for (const field of fields(providerId, modelId)) {
    if (field.values.includes(values?.[field.key])) result[field.key] = values[field.key];
  }
  return result;
}

module.exports = { fields, filter, warm, describe };
