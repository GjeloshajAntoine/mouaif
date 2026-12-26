'use strict';

// Catalogs can narrow this list, never introduce new request keys.
const compatible = ['openai-compatible', 'azure', 'mistral', 'groq', 'deepseek', 'github-copilot'];
const budgets = ['1024', '2048', '4096', '8192', '16384', '32768'];
const verbosity = ['low', 'medium', 'high'];
const summaries = ['none', 'auto', 'concise', 'detailed'];

function describe(type, row = {}) {
  row ??= {};
  const router = type === 'openrouter';
  const openai = compatible.includes(type);
  const claude = type === 'anthropic';
  const gemini = type === 'gemini';
  const ollama = type === 'ollama';
  const codex = type === 'codex';
  if (!(openai || router || claude || gemini || ollama || codex)) return require('./ai-cli').fieldsFor(type);
  const params = row.supportedParameters;
  const supports = key => Array.isArray(params) ? params.includes(key)
    : Object.hasOwn(params || {}, key) && params[key] !== false;
  const allowed = key => (router || (openai && params)) ? supports(key) : true;
  const fields = [];
  const choice = (key, label, values, extra) => fields.push({ key, label, type: 'enum', values, ...extra });
  function number(key, label, min, max, step = 0.01) {
    if (allowed(key)) fields.push({ key, label, type: step === 1 ? 'integer' : 'number', min, max, step });
  }
  const traits = claude && row.id && require('./ai-endpoints').anthropicModelTraits(row.id);
  let thinking = row.thinking;
  if (!thinking && traits?.thinking === 'budget') thinking = { kind: 'budget' };
  if (!thinking && traits?.thinking === 'adaptive') thinking = { kind: 'levels', levels: traits.efforts };
  const disable = (claude && traits?.canDisable !== false) || (router && !row.reasoningMandatory) || (gemini && /^gemini-2\.5-flash/.test(row.id));
  if (ollama) choice('thinkingLevel', 'Thinking', ['on', 'off']);
  else if (thinking?.kind === 'levels' && Array.isArray(thinking.levels)) {
    const levels = thinking.levels.filter(v => typeof v === 'string' && /^[a-z_-]{1,32}$/i.test(v) &&
      !(row.reasoningMandatory && ['off', 'none'].includes(v)));
    if (disable && !levels.includes('off')) levels.unshift('off');
    if (levels.length) choice('thinkingLevel', 'Reasoning', levels);
  } else if (thinking?.kind === 'budget' && (claude || router || gemini)) {
    const min = gemini ? (/2\.5-pro/.test(row.id) ? 128 : 1) : 1024;
    const max = traits ? traits.maxOutput - 4096 : gemini ? (/2\.5-flash/.test(row.id) ? 24576 : 32768) : 128000;
    choice('thinkingLevel', 'Thinking budget (tokens)', [
      ...(disable ? ['off'] : []), ...budgets.filter(v => Number(v) <= max)
    ], { custom: true, min, max, step: 1 });
  }
  if ((codex && row.supportsVerbosity) || (router && supports('verbosity'))) choice('verbosity', 'Verbosity', verbosity);
  if (codex && row.supportsSummary) choice('summary', 'Reasoning summary', summaries);
  if (codex && (row.supportsPriority || row.supportsUltrafast)) {
    choice('fastMode', 'Speed (faster uses more)', ['standard', ...(row.supportsPriority ? ['fast'] : []),
      ...(row.supportsUltrafast ? ['ultrafast'] : [])]);
  }
  if (codex && row.supportsOriginal) choice('imageDetail', 'Image detail', ['auto', 'original']);
  if (codex && row.supportsSearchTool) fields.push({ key: 'nativeWebSearch', label: 'Native web search', type: 'boolean' });
  if (codex || ((openai || router) && allowed('parallel_tool_calls') && (type !== 'deepseek' || supports('parallel_tool_calls')))) {
    fields.push({ key: 'parallelToolCalls', label: 'Parallel tool calls', type: 'boolean' });
  }
  if (codex && Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 &&
      Number.isSafeInteger(row.maxContextWindow) && row.maxContextWindow > row.contextWindow) {
    choice('contextWindow', 'Context window', [String(row.contextWindow), String(row.maxContextWindow)]);
  }
  if (codex) return fields;
  if (allowed('max_tokens') || allowed('max_completion_tokens')) {
    fields.push({ key: 'maxOutputTokens', label: 'Max output tokens', type: 'integer', min: 1,
      max: traits?.maxOutput || 2147483647, step: 1 });
  }
  // Claude 4.7 and later reject every sampling parameter.
  const sampling = !traits || traits.sampling;
  if (sampling) number('temperature', 'Temperature', 0, claude || type === 'mistral' ? 1 : 2);
  if (sampling) number('top_p', 'Top P', 0, 1);
  if (!openai && sampling) number('top_k', 'Top K', 0, 2147483647, 1);
  if (openai || router || gemini) {
    number('frequency_penalty', 'Frequency penalty', -2, 2);
    number('presence_penalty', 'Presence penalty', -2, 2);
  }
  if (router || ollama) {
    number('repetition_penalty', 'Repetition penalty', 0.01, 2);
    number('min_p', 'Min P', 0, 1);
  }
  if (!claude && (type !== 'deepseek' || supports('seed'))) number('seed', 'Seed', 0, 2147483647, 1);
  if (allowed('stop')) fields.push({ key: 'stop', label: 'Stop sequences', type: 'list', maxItems: 4, maxLength: 128 });
  return fields;
}

function valid(field, value) {
  switch (field.type) {
    case 'boolean': return typeof value === 'boolean';
    case 'integer':
    case 'number': {
      if (!Number.isFinite(value) || value < field.min || value > field.max) return false;
      if (field.type === 'integer' && !Number.isSafeInteger(value)) return false;
      const steps = (value - field.min) / field.step;
      return Math.abs(steps - Math.round(steps)) < 1e-9;
    }
    case 'list': return Array.isArray(value) && value.length > 0 && value.length <= field.maxItems &&
      value.every(s => typeof s === 'string' && s.length > 0 && s.length <= field.maxLength);
    case undefined: // previous enum descriptors
    case 'enum': return typeof value === 'string' && (field.values.includes(value) ||
      !!field.custom && /^[1-9]\d{0,8}$/.test(value) && Number(value) >= field.min && Number(value) <= field.max);
    default: return false;
  }
}

async function warm(providerId) {
  try { await require('./modelList').liveModelsFor(providerId); }
  catch { /* Missing catalog must not stop chat. */ }
}

function cachedModel(providerId, modelId) {
  const { MODEL_LIST_CACHE, modelCacheKeyFor } = require('./server-shared');
  const key = modelCacheKeyFor(providerId, 'chat');
  return MODEL_LIST_CACHE.get(key)?.models.find(m => m.id === modelId);
}

function capabilities(providerId, modelId) {
  const { providerTypeOf } = require('./providerConnections');
  const row = cachedModel(providerId, modelId);
  const meta = { catalogLoaded: !!row };
  if (row?.catalogHints) meta.catalogHints = { ...row.catalogHints, inputs: row.inputModalities };
  for (const name of ['label', 'description', 'contextWindow', 'maxContextWindow', 'pricing', 'knowledgeCutoff',
    'expirationDate', 'defaultReasoningLevel', 'defaultParameters', 'supportsSearchTool']) {
    if (row?.[name] != null) meta[name] = row[name];
  }
  return { fields: describe(providerTypeOf(providerId), row || { id: modelId }), meta };
}

function fields(providerId, modelId) {
  return capabilities(providerId, modelId).fields;
}

function select(descriptors, values) {
  const result = {};
  for (const field of descriptors) {
    let value = values?.[field.key];
    // Codex used a boolean; CLI providers still do.
    if (field.key === 'fastMode' && field.type === 'enum' && typeof value === 'boolean') value = value ? 'fast' : 'standard';
    // Old temperature selects stored a string. Never coerce new writes.
    if (field.key === 'temperature' && typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) value = Number(value);
    if (valid(field, value)) result[field.key] = value;
  }
  return result;
}

function filter(providerId, modelId, values) {
  return select(fields(providerId, modelId), values);
}

// Read only the connection's cached flags, even for manual/approval-only
// requests. Do not fetch a catalog or copy transport fields from the row.
function withRequestCapabilities(model) {
  if (model.provider !== 'codex' && model.provider !== 'openrouter') return model;
  const { connectionIdOf } = require('./providerConnections');
  const row = cachedModel(connectionIdOf(model), model.id);
  if (!row) return model;
  if (model.provider === 'openrouter') {
    return row.reasoningMandatory ? { ...model, reasoningMandatory: true } : model;
  }
  return { ...model, supportsSummary: row.supportsSummary === true, supportsVerbosity: row.supportsVerbosity === true,
    supportsUltrafast: row.supportsUltrafast === true, supportsOriginal: row.supportsOriginal === true,
    supportsAudio: row.inputModalities?.includes('audio') === true,
    supportsPriority: row.supportsPriority === true, supportsSearchTool: row.supportsSearchTool === true,
    defaultParameters: row.defaultParameters };
}

module.exports = { fields, filter, warm, describe, valid, capabilities, select, verbosity, summaries, withRequestCapabilities };
