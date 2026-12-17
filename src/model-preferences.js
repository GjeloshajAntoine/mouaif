'use strict';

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

function replace(projectDir, chatId, providerId, modelId, scope, values, fields) {
  if (!['app', 'project', 'chat'].includes(scope) || (scope !== 'app' && !projectDir) ||
      (scope === 'chat' && !chatId)) throw new TypeError('Invalid or unavailable scope');
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new TypeError('Expected values object');
  for (const [key, value] of Object.entries(values)) {
    const field = fields.find(f => f.key === key);
    if (!field || typeof value !== 'string' || !field.values.includes(value)) {
      throw new TypeError(`Invalid model preference: ${key}`);
    }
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

module.exports = { read, replace };
