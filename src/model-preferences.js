'use strict';

const { select, valid } = require('./model-fields');
const { getDb } = require('./settings');

let initialized;
function store() {
  const db = getDb();
  if (initialized !== db) {
    db.exec(`CREATE TABLE IF NOT EXISTS model_preferences (
      provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
      project_dir TEXT NOT NULL, chat_id TEXT NOT NULL, options TEXT NOT NULL,
      PRIMARY KEY (provider_id, model_id, project_dir, chat_id)
    )`);
    initialized = db;
  }
  return db;
}

// Empty directory denotes app defaults; empty chat within a project denotes project defaults.
function read(projectDir, chatId, providerId, modelId) {
  const result = { app: {}, project: {}, chat: {} };
  if (!providerId || !modelId) return result;
  const rows = store().prepare(`SELECT project_dir, chat_id, options FROM model_preferences
    WHERE provider_id = ? AND model_id = ? AND project_dir IN ('', ?) AND chat_id IN ('', ?)`)
    .all(providerId, modelId, projectDir || '', chatId || '');
  for (const row of rows) {
    const scope = row.chat_id ? 'chat' : row.project_dir ? 'project' : 'app';
    result[scope] = JSON.parse(row.options);
  }
  return result;
}

function replace(projectDir, chatId, providerId, modelId, scope, values, fields, { unset, reset = false } = {}) {
  if (!['app', 'project', 'chat'].includes(scope) || (scope !== 'app' && !projectDir) ||
      (scope === 'chat' && !chatId)) throw new TypeError('Invalid or unavailable scope');
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new TypeError('Expected values object');
  for (const [key, value] of Object.entries(values)) {
    const field = fields.find(f => f.key === key);
    if (!field || !valid(field, value)) {
      throw new TypeError(`Invalid model preference: ${key}`);
    }
  }
  if (typeof reset !== 'boolean' || (unset !== undefined && (!Array.isArray(unset) ||
      unset.some(key => !fields.some(f => f.key === key) || Object.hasOwn(values, key))))) {
    throw new TypeError('Invalid model preference removal');
  }
  // Editors name removals explicitly: a catalog may recover between GET and
  // PUT. Legacy clients replace visible options, with {} meaning full reset.
  if (!reset && (unset !== undefined || Object.keys(values).length)) {
    const previous = read(projectDir, chatId, providerId, modelId)[scope];
    const remove = unset ?? Object.keys(select(fields, previous));
    for (const key of remove) delete previous[key];
    values = { ...previous, ...values };
  }
  const ids = [providerId, modelId, scope === 'app' ? '' : projectDir, scope === 'chat' ? chatId : ''];
  if (!Object.keys(values).length) {
    store().prepare(`DELETE FROM model_preferences WHERE provider_id = ? AND model_id = ?
      AND project_dir = ? AND chat_id = ?`).run(...ids);
  } else {
    store().prepare(`INSERT INTO model_preferences (provider_id, model_id, project_dir, chat_id, options)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET options = excluded.options`).run(...ids, JSON.stringify(values));
  }
}

// One query for the entire picker, without loading any provider catalogs.
function configured(projectDir, chatId) {
  return store().prepare(`SELECT DISTINCT provider_id AS providerId, model_id AS modelId
    FROM model_preferences WHERE project_dir IN ('', ?) AND chat_id IN ('', ?)`)
    .all(projectDir || '', chatId || '');
}

// Header and gear are legacy chat-wide fallbacks, not per-model settings.
// A named agent's reasoning replaces inherited parent reasoning; explicit
// per-model chat settings win even for agents. Empty manual means inherit.
function resolve(fields, saved, manual = {}, agent = {}) {
  const layers = {};
  for (const scope of ['app', 'project', 'chat']) layers[scope] = select(fields, saved[scope]);
  const effective = {}, sources = {};
  function apply(source, options) {
    for (const [key, value] of Object.entries(options)) {
      effective[key] = value;
      sources[key] = source;
    }
  }
  apply('app', layers.app);
  apply('project', layers.project);
  const fallback = {};
  if (manual.thinkingLevel) fallback.thinkingLevel = manual.thinkingLevel;
  if (/^\d+$/.test(manual.maxOutputTokens) && Number.isSafeInteger(+manual.maxOutputTokens) && +manual.maxOutputTokens > 0) {
    fallback.maxOutputTokens = +manual.maxOutputTokens;
  }
  apply('manual', fallback);
  apply('agent', select(fields, agent));
  // Preserve custom legacy reasoning even without a live catalog.
  if (agent?.thinkingLevel) apply('agent', { thinkingLevel: agent.thinkingLevel });
  apply('chat', layers.chat);
  return { ...layers, manual: fallback, effective, sources };
}

module.exports = { read, replace, configured, resolve };
