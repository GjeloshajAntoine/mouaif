'use strict';

// Extensions (docs/features/extensions.md, spec phase 5).
//
// An extension is ONE JSON file, `<id>.mouaif-extension.json`:
//
//   { "mouaifExtension": 1, "id": "ci-watch", "name": "CI watch", "version": "0.1.0",
//     "description": "…",
//     "server": { "ref": "<configured MCP server id or slug>" } | { inline MCP server },
//     "permissions": ["chat.read", "composer.insert", "chat.message", "storage", "model.context"],
//     "hooks": [ hook entries, as in Settings → Extensions → Hooks; kind "mcp" calls the server ],
//     "ui": [ { "id", "slot", "title", "resourceUri" | "html", … } ] }
//
// Unknown top-level keys are kept (a newer file imports into an older
// mouaif) and export writes the stored JSON back unchanged plus `exportedAt`.
//
// Where they live:
//   app      the `extension` table, imported from Settings → Extensions; off
//            until the user turns it on after the permission screen. Turning
//            it on registers an inline server (app scope); off or delete
//            removes it.
//   project  `.mouaif/extensions/<id>.mouaif-extension.json` in the repository;
//            inert until the user trusts its hash (hook_trust key `ext:<id>`,
//            the same store as project hooks). A project extension may only
//            reference a server (`server.ref`), never register one.
//   project setting  `.mouaif.json` `extensions: { "<id>": { "enabled": false } }`
//            turns an extension off in that project.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FORMAT = 1;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_FILE = 1024 * 1024;
const MAX_HTML = 512 * 1024;
const MAX_HOOKS = 50;
const MAX_UI = 20;
const MAX_AGENTS = 16;
const MAX_SKILLS = 16;
const MAX_PROMPTS = 16;
const MAX_TEXT_ITEM = 64 * 1024;
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT_DIR = path.join('.mouaif', 'extensions');
const SUFFIX = '.mouaif-extension.json';

// What each permission lets a surface do (shown on the permission screen).
const PERMISSIONS = Object.freeze({
  'chat.read': 'Read the chat’s recent messages (text only)',
  'composer.insert': 'Put text in your message box (it never sends it)',
  'chat.message': 'Send a message in the chat',
  storage: 'Keep its own small settings (64 KB)',
  'model.context': 'Add context the model sees on the next turns',
  'ui.notify': 'Show notices in the app',
  'ui.dialog': 'Ask for confirmation in the app'
});
const SLOTS = Object.freeze(['chat.dock', 'chat.sheet', 'settings.page', 'tool.renderer', 'project.card',
  'composer.action', 'message.action', 'files.action', 'git.action', 'inspector.panel', 'app.panel',
  'app.route', 'chat.list.action']);
// Slots that live in a chat (a mount needs a chat id).
const CHAT_SLOTS = Object.freeze(['chat.dock', 'chat.sheet', 'tool.renderer', 'composer.action', 'message.action', 'chat.list.action']);
// Slots a keyboard shortcut can open (a sheet or a page).
const SHORTCUT_SLOTS = Object.freeze(['chat.sheet', 'composer.action', 'app.panel', 'app.route']);
// mod (Ctrl or Cmd) and/or alt, optional shift, then one letter or digit.
const SHORTCUT_RE = /^(mod\+)?(alt\+)?(shift\+)?[a-z0-9]$/;
const COMMAND_RE = /^[a-z][a-z0-9-]{0,30}$/;
const UI_EVENTS = Object.freeze(['turn.start', 'turn.end', 'tool.after', 'model.change']);
// Path words under /api/extensions/ that are not extension ids.
const RESERVED_IDS = Object.freeze(['surfaces', 'context']);
const SERVER_KEYS = Object.freeze(['name', 'command', 'args', 'env', 'cwd', 'url', 'transport', 'headers']);

function hooksMod() { return require('./hooks.js'); }
function fail(message, status = 400) { return new (hooksMod().HookError)(message, status); }

function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function str(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw fail(field + ' is required');
    return '';
  }
  if (typeof value !== 'string') throw fail(field + ' must be a string');
  if (Buffer.byteLength(value) > max) throw fail(field + ' is longer than ' + max + ' bytes');
  return value;
}

function normalizeServer(raw, scope) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) throw fail('server must be an object');
  if (raw.ref !== undefined) {
    const ref = str(raw.ref, 'server.ref', 128, { required: true }).trim();
    return { ref };
  }
  if (scope === 'project') throw fail('a project extension can only reference a server (server.ref); add the server to the project’s .mcp.json');
  const name = str(raw.name, 'server.name', 80, { required: true }).trim();
  const out = { name };
  for (const key of SERVER_KEYS) {
    if (key === 'name' || raw[key] === undefined) continue;
    out[key] = raw[key];
  }
  if (out.command !== undefined && typeof out.command !== 'string') throw fail('server.command must be a string');
  if (out.url !== undefined && typeof out.url !== 'string') throw fail('server.url must be a string');
  if (out.transport === undefined && out.url && !out.command?.trim()) out.transport = 'http';
  if (out.transport === 'http' || out.transport === 'sse') {
    if (!out.url?.trim()) throw fail('server.url is required for ' + out.transport);
  } else {
    if (out.transport !== undefined && out.transport !== 'stdio') throw fail('server.transport must be stdio, http or sse');
    if (!out.command?.trim()) throw fail('server needs a command (stdio) or a url (http)');
  }
  if (out.args !== undefined && !(Array.isArray(out.args) && out.args.every((a) => typeof a === 'string'))) throw fail('server.args must be a list of strings');
  if (out.env !== undefined && !(isObject(out.env) && Object.values(out.env).every((v) => typeof v === 'string'))) throw fail('server.env must map names to strings');
  return out;
}

function normalizeUi(raw, hasServer) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fail('ui must be a list');
  if (raw.length > MAX_UI) throw fail('at most ' + MAX_UI + ' ui surfaces');
  const seen = new Set();
  return raw.map((u, i) => {
    const at = 'ui[' + i + ']';
    if (!isObject(u)) throw fail(at + ' must be an object');
    const id = str(u.id, at + '.id', 40, { required: true });
    if (!ID_RE.test(id)) throw fail(at + '.id must be lowercase letters, digits and - (max 40)');
    if (seen.has(id)) throw fail('ui id "' + id + '" is used twice');
    seen.add(id);
    if (!SLOTS.includes(u.slot)) throw fail(at + '.slot must be one of ' + SLOTS.join(', '));
    const title = str(u.title, at + '.title', 60, { required: true }).trim();
    const out = { id, slot: u.slot, title };
    const resourceUri = str(u.resourceUri, at + '.resourceUri', 512).trim();
    const html = str(u.html, at + '.html', MAX_HTML);
    if (!!resourceUri === !!html) throw fail(at + ' needs resourceUri or html (not both)');
    if (resourceUri) {
      if (!resourceUri.startsWith('ui://')) throw fail(at + '.resourceUri must be a ui:// resource');
      if (!hasServer) throw fail(at + '.resourceUri needs the extension’s server');
      out.resourceUri = resourceUri;
    } else out.html = html;
    if (u.collapsed !== undefined) {
      if (u.collapsed !== 'chip' && u.collapsed !== 'open') throw fail(at + '.collapsed must be chip or open');
      out.collapsed = u.collapsed;
    }
    if (u.events !== undefined) {
      if (!Array.isArray(u.events) || !u.events.every((e) => UI_EVENTS.includes(e))) throw fail(at + '.events must be among ' + UI_EVENTS.join(', '));
      out.events = [...new Set(u.events)];
    }
    if (u.slot === 'tool.renderer') {
      const tools = u.match && Array.isArray(u.match.tool) ? u.match.tool : null;
      if (!tools || !tools.length || !tools.every((t) => typeof t === 'string' && /^[A-Za-z0-9_*.-]{1,128}$/.test(t))) {
        throw fail(at + '.match.tool (tool names, * for any) is required for a tool.renderer');
      }
      out.match = { tool: tools };
    }
    if (u.slot === 'composer.action' && u.command !== undefined) {
      if (typeof u.command !== 'string' || !COMMAND_RE.test(u.command)) throw fail(at + '.command must be lowercase letters, digits and - (max 31), starting with a letter');
      out.command = u.command;
    } else if (u.command !== undefined) throw fail(at + '.command is only for a composer.action');
    if (u.shortcut !== undefined) {
      if (!SHORTCUT_SLOTS.includes(u.slot)) throw fail(at + '.shortcut is only for ' + SHORTCUT_SLOTS.join(', '));
      const key = typeof u.shortcut === 'string' ? u.shortcut.trim().toLowerCase() : '';
      if (!SHORTCUT_RE.test(key) || !/^(mod|alt)\+/.test(key)) throw fail(at + '.shortcut must look like mod+shift+k (mod or alt, optional shift, one letter or digit)');
      out.shortcut = key;
    }
    if (u.slot === 'message.action') {
      const role = u.match && u.match.role !== undefined ? u.match.role : 'assistant';
      if (role !== 'assistant' && role !== 'user') throw fail(at + '.match.role must be assistant or user');
      out.match = { role };
    }
    return out;
  });
}

function normalizeAgents(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fail('agents must be a list');
  if (raw.length > MAX_AGENTS) throw fail('at most ' + MAX_AGENTS + ' agents');
  const seen = new Set();
  return raw.map((a, i) => {
    const at = 'agents[' + i + ']';
    if (!isObject(a)) throw fail(at + ' must be an object');
    const name = str(a.name, at + '.name', 64, { required: true }).trim();
    if (!AGENT_NAME_RE.test(name)) throw fail(at + '.name must match ' + AGENT_NAME_RE);
    if (seen.has(name)) throw fail('agent name "' + name + '" is used twice');
    seen.add(name);
    const content = str(a.content, at + '.content', MAX_TEXT_ITEM, { required: true });
    const out = { name, content };
    if (a.tools !== undefined) {
      if (!Array.isArray(a.tools) || !a.tools.every((t) => typeof t === 'string' && t.trim())) {
        throw fail(at + '.tools must be a list of tool names');
      }
      if (a.tools.length) out.tools = a.tools.map((t) => t.trim());
    }
    if (a.modelId !== undefined) out.modelId = str(a.modelId, at + '.modelId', 128).trim() || undefined;
    if (a.providerId !== undefined) out.providerId = str(a.providerId, at + '.providerId', 80).trim() || undefined;
    if (a.thinkingLevel !== undefined) out.thinkingLevel = str(a.thinkingLevel, at + '.thinkingLevel', 40).trim() || undefined;
    return out;
  });
}

function normalizeSkills(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fail('skills must be a list');
  if (raw.length > MAX_SKILLS) throw fail('at most ' + MAX_SKILLS + ' skills');
  const seen = new Set();
  return raw.map((s, i) => {
    const at = 'skills[' + i + ']';
    if (!isObject(s)) throw fail(at + ' must be an object');
    const name = str(s.name, at + '.name', 64, { required: true }).trim();
    if (!SKILL_NAME_RE.test(name)) throw fail(at + '.name must be lowercase letters, digits and hyphens');
    if (seen.has(name)) throw fail('skill name "' + name + '" is used twice');
    seen.add(name);
    const description = str(s.description, at + '.description', 500, { required: true }).trim();
    const body = str(s.body, at + '.body', MAX_TEXT_ITEM, { required: true });
    return { name, description, body };
  });
}

function normalizePrompts(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fail('prompts must be a list');
  if (raw.length > MAX_PROMPTS) throw fail('at most ' + MAX_PROMPTS + ' prompts');
  const seen = new Set();
  return raw.map((p, i) => {
    const at = 'prompts[' + i + ']';
    if (!isObject(p)) throw fail(at + ' must be an object');
    const id = str(p.id, at + '.id', 40, { required: true }).trim();
    if (!ID_RE.test(id)) throw fail(at + '.id must be lowercase letters, digits and - (max 40)');
    if (seen.has(id)) throw fail('prompt id "' + id + '" is used twice');
    seen.add(id);
    const title = str(p.title, at + '.title', 80, { required: true }).trim();
    const content = str(p.content, at + '.content', MAX_TEXT_ITEM, { required: true });
    const out = { id, title, content };
    if (p.icon !== undefined) out.icon = str(p.icon, at + '.icon', 32).trim() || undefined;
    if (p.preset !== undefined) {
      if (!isObject(p.preset)) throw fail(at + '.preset must be an object');
      out.preset = p.preset;
    }
    return out;
  });
}

// validate(raw, { scope }) -> ext (normalized view). The raw object is what
// is stored and exported; this view is what mouaif runs.
function validate(raw, { scope = 'app' } = {}) {
  if (!isObject(raw)) throw fail('an extension file is a JSON object');
  if (raw.mouaifExtension !== FORMAT) throw fail('not a mouaif extension (mouaifExtension must be ' + FORMAT + ')');
  if (Buffer.byteLength(JSON.stringify(raw)) > MAX_FILE) throw fail('an extension file is at most 1 MiB');
  const id = str(raw.id, 'id', 40, { required: true });
  if (!ID_RE.test(id)) throw fail('id must be lowercase letters, digits and - (max 40)');
  if (RESERVED_IDS.includes(id)) throw fail('id "' + id + '" is reserved');
  const ext = {
    id,
    name: str(raw.name, 'name', 80, { required: true }).trim(),
    version: str(raw.version, 'version', 40).trim(),
    description: str(raw.description, 'description', 500).trim()
  };
  ext.server = normalizeServer(raw.server, scope);
  const perms = raw.permissions === undefined ? [] : raw.permissions;
  if (!Array.isArray(perms) || !perms.every((p) => Object.prototype.hasOwnProperty.call(PERMISSIONS, p))) {
    throw fail('permissions must be among ' + Object.keys(PERMISSIONS).join(', '));
  }
  ext.permissions = [...new Set(perms)];
  const hooks = raw.hooks === undefined ? [] : raw.hooks;
  if (!Array.isArray(hooks)) throw fail('hooks must be a list');
  if (hooks.length > MAX_HOOKS) throw fail('at most ' + MAX_HOOKS + ' hooks');
  const seen = new Set();
  ext.hooks = hooks.map((h, i) => {
    const hook = hooksMod().normalizeHook(h, i, { inExtension: true });
    if (seen.has(hook.id)) throw fail('hook id "' + hook.id + '" is used twice');
    seen.add(hook.id);
    if (hook.handler.kind === 'mcp' && !ext.server) throw fail('hooks[' + i + '] is an mcp hook but the extension has no server');
    return hook;
  });
  ext.ui = normalizeUi(raw.ui, !!ext.server);
  ext.agents = normalizeAgents(raw.agents);
  ext.skills = normalizeSkills(raw.skills);
  ext.prompts = normalizePrompts(raw.prompts);
  return ext;
}

// ---- App store ---------------------------------------------------------------

const CREATE = `
  CREATE TABLE IF NOT EXISTS extension (
    id          TEXT PRIMARY KEY,
    manifest    TEXT NOT NULL,
    enabled     INTEGER NOT NULL,
    imported_at INTEGER NOT NULL,
    revision    TEXT NOT NULL,
    server_id   TEXT
  )
`;
let db = null;
function store() {
  if (db) return db;
  const d = require('./settings.js').getDb();
  d.transaction(() => {
    d.exec(CREATE);
    const columns = d.prepare("PRAGMA table_info('extension')").all().map((c) => c.name);
    // Legacy position was NOT NULL, so an import would fail on it.
    if (columns.includes('position')) d.exec('ALTER TABLE extension DROP COLUMN position');
    if (!columns.includes('revision')) {
      d.exec('ALTER TABLE extension ADD COLUMN revision TEXT; UPDATE extension SET revision = lower(hex(randomblob(16)))');
    }
  }).immediate();
  db = d;
  return d;
}

// First-import order: re-importing an id updates its row in place, so it keeps
// its place in the list.
function appRows() {
  try { return store().prepare('SELECT * FROM extension ORDER BY rowid').all(); }
  catch { return []; }
}

function appRow(id) {
  return store().prepare('SELECT * FROM extension WHERE id = ?').get(id) || null;
}

function parseRow(row) {
  let raw = null;
  let ext = null;
  let error = null;
  try { raw = JSON.parse(row.manifest); ext = validate(raw, { scope: 'app' }); }
  catch (e) { error = e.message; }
  return { row, raw, ext, error };
}

// The permission screen: what turning the extension on allows, in words.
function summary(ext) {
  return {
    permissions: ext.permissions.map((p) => ({ id: p, text: PERMISSIONS[p] })),
    server: ext.server ? (ext.server.ref ? { ref: ext.server.ref } : {
      registers: ext.server.name,
      command: ext.server.command || null,
      url: ext.server.url || null,
      args: ext.server.args || [],
      envKeys: Object.keys(ext.server.env || {}).sort(),
      cwd: ext.server.cwd || null,
      transport: ext.server.transport || null,
      headerKeys: Object.keys(ext.server.headers || {}).sort()
    }) : null,
    hooks: ext.hooks,
    // A renderer's tool patterns: it sees those calls' arguments and results.
    ui: ext.ui.map((u) => Object.assign({ id: u.id, slot: u.slot, title: u.title, source: u.resourceUri || 'inline html' },
      u.match && u.match.tool ? { tools: u.match.tool.slice() } : {},
      u.match && u.match.role ? { role: u.match.role } : {},
      u.command ? { command: u.command } : {},
      u.shortcut ? { shortcut: u.shortcut } : {})),
    agents: ext.agents.map((a) => ({ name: a.name, tools: a.tools || null })),
    skills: ext.skills.map((s) => ({ name: s.name, description: s.description })),
    prompts: ext.prompts.map((p) => ({ id: p.id, title: p.title }))
  };
}

// importApp(raw) -> { extension, summary } — stored OFF: the user turns it on
// after reading the permission screen. Re-importing an id replaces it and
// turns it off again (its new content needs a new look).
function importApp(raw) {
  clearCache();
  const ext = validate(raw, { scope: 'app' });
  const existing = appRow(ext.id);
  if (existing) unregisterServer(existing);
  // A fresh revision even for identical files or two imports in one millisecond.
  store().prepare(`INSERT INTO extension (id, manifest, enabled, imported_at, revision, server_id)
    VALUES (?, ?, 0, ?, lower(hex(randomblob(16))), NULL)
    ON CONFLICT(id) DO UPDATE SET manifest = excluded.manifest, enabled = 0, imported_at = excluded.imported_at,
      revision = excluded.revision, server_id = NULL`)
    .run(ext.id, JSON.stringify(raw), Date.now());
  return { extension: viewApp(appRow(ext.id)), summary: summary(ext), replaced: !!existing };
}

function registerServer(row, ext) {
  if (!ext.server || ext.server.ref || row.server_id) return row.server_id || null;
  const mcp = require('./mcp.js');
  const entry = mcp.addServer(null, Object.assign({}, ext.server, { scope: mcp.APP_SCOPE }));
  store().prepare('UPDATE extension SET server_id = ? WHERE id = ?').run(entry.id, row.id);
  return entry.id;
}

function unregisterServer(row) {
  if (!row || !row.server_id) return;
  try { require('./mcp.js').removeServer(null, row.server_id); } catch { /* already gone */ }
  try { store().prepare('UPDATE extension SET server_id = NULL WHERE id = ?').run(row.id); } catch { /* row gone */ }
}

// Trusted in-process callers can still manage an id directly. The REST
// handler always supplies a revision for decisions made on the review screen.
function reviewedRow(id, revision) {
  const row = appRow(id);
  if (row && revision !== undefined && (!revision || revision !== row.revision)) {
    throw fail('This extension changed since you reviewed it. Check its latest Details before deciding again.', 409);
  }
  return row;
}

function setAppEnabled(id, enabled, revision) {
  clearCache();
  const row = reviewedRow(id, revision);
  if (!row) return null;
  const { ext, error } = parseRow(row);
  if (enabled && !ext) throw fail('this extension no longer validates: ' + error, 409);
  if (enabled) registerServer(row, ext);
  else unregisterServer(row);
  store().prepare('UPDATE extension SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  return viewApp(appRow(id));
}

function removeApp(id, revision) {
  clearCache();
  const row = reviewedRow(id, revision);
  if (!row) return false;
  unregisterServer(row);
  store().prepare('DELETE FROM extension WHERE id = ?').run(id);
  // Its mouaif/settings.* values go with it (a project extension's are its own).
  try {
    const hostTools = require('./extension-host-tools.js');
    hostTools.removeExtensionStore(hostTools.storeOwner({ scope: 'app', extensionId: id }));
  } catch { /* store down */ }
  return true;
}

function exportApp(id) {
  const row = appRow(id);
  if (!row) return null;
  return Object.assign(JSON.parse(row.manifest), { exportedAt: new Date().toISOString() });
}

function viewApp(row, projectDir) {
  const { raw, ext, error } = parseRow(row);
  const off = projectDir ? projectOff(projectDir) : new Set();
  const view = {
    id: row.id, scope: 'app', enabled: row.enabled === 1, importedAt: row.imported_at, revision: row.revision,
    name: ext ? ext.name : (raw && raw.name) || row.id
  };
  if (ext) Object.assign(view, { version: ext.version, description: ext.description, summary: summary(ext) });
  if (error) view.error = error;
  if (projectDir) {
    view.offInProject = off.has(row.id);
    view.active = view.enabled && !view.offInProject && !error;
  }
  return view;
}

// ---- Project files -------------------------------------------------------------

function projectOff(projectDir) {
  try {
    const map = require('./settings.js').getProject(projectDir).extensions;
    if (!isObject(map)) return new Set();
    return new Set(Object.entries(map).filter(([, v]) => isObject(v) && v.enabled === false).map(([k]) => k));
  } catch { return new Set(); }
}

// setProjectOff(projectDir, id, off) — the per-project switch, in the
// project's settings (`extensions: { id: { enabled: false } }`).
function setProjectOff(projectDir, id, off) {
  clearCache();
  const settings = require('./settings.js');
  const current = settings.getProject(projectDir).extensions;
  const next = Object.assign({}, isObject(current) ? current : {});
  if (off) next[id] = { enabled: false };
  else delete next[id];
  settings.setProject(projectDir, { extensions: next });
  require('./app-events.js').projectChanged(projectDir, 'extensions');
}

// projectFiles(projectDir) -> [{ id, file, raw?, ext?, error?, hash, trusted, changed }]
function projectFiles(projectDir) {
  if (!projectDir) return [];
  const dir = path.join(projectDir, PROJECT_DIR);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(SUFFIX)).sort(); } catch { return []; }
  const projectHooks = require('./projectHooks.js');
  const out = [];
  for (const name of names.slice(0, 50)) {
    const file = path.join(PROJECT_DIR, name);
    const item = { id: name.slice(0, -SUFFIX.length), file };
    let text = '';
    try {
      const stat = fs.statSync(path.join(projectDir, file));
      if (stat.size > MAX_FILE) throw new Error('larger than 1 MiB');
      text = fs.readFileSync(path.join(projectDir, file), 'utf8');
      item.raw = JSON.parse(text);
      item.ext = validate(item.raw, { scope: 'project' });
      if (item.ext.id !== item.id) throw new Error('its id "' + item.ext.id + '" does not match the file name');
    } catch (e) { item.error = e.message; delete item.ext; }
    // The hash covers the file and every project script its command hooks run.
    const h = crypto.createHash('sha256');
    h.update('extension\n' + (item.raw ? projectHooks.canonical(item.raw) : text) + '\n');
    const files = [];
    for (const hook of (item.ext ? item.ext.hooks : [])) {
      for (const rel of projectHooks.hookFiles(projectDir, hook)) if (!files.includes(rel)) files.push(rel);
    }
    for (const rel of files) {
      try { h.update('file ' + rel + '\n'); h.update(fs.readFileSync(path.join(projectDir, rel))); h.update('\n'); }
      catch { h.update('missing ' + rel + '\n'); }
    }
    item.files = files;
    item.hash = h.digest('hex');
    const trusted = projectHooks.trustedHash(projectDir, 'ext:' + item.id);
    item.trusted = !!trusted && trusted === item.hash && !item.error;
    item.changed = !!trusted && trusted !== item.hash;
    out.push(item);
  }
  return out;
}

function trustProject(projectDir, id, hash) {
  clearCache();
  const item = projectFiles(projectDir).find((x) => x.id === id);
  if (!item) throw fail('this project has no extension "' + id + '"', 404);
  if (item.error) throw fail('this extension does not validate: ' + item.error, 409);
  if (item.hash !== hash) throw fail('the extension changed since you reviewed it; review it again', 409);
  require('./projectHooks.js').setTrust(projectDir, hash, 'ext:' + id);
  return viewProject(projectFiles(projectDir).find((x) => x.id === id), projectDir);
}

function revokeProject(projectDir, id) {
  clearCache();
  require('./projectHooks.js').revoke(projectDir, 'ext:' + id);
}

function viewProject(item, projectDir) {
  const off = projectOff(projectDir);
  const view = { id: item.id, scope: 'project', file: item.file, hash: item.hash, trusted: item.trusted, changed: item.changed,
    name: item.ext ? item.ext.name : (item.raw && item.raw.name) || item.id, offInProject: off.has(item.id) };
  if (item.ext) Object.assign(view, { version: item.ext.version, description: item.ext.description, summary: summary(item.ext), files: item.files });
  if (item.error) view.error = item.error;
  view.active = view.trusted && !view.offInProject;
  return view;
}

// list(projectDir) -> every extension visible here: app ones (with the
// project switch) then the project's files (with their trust state).
function list(projectDir) {
  const app = appRows().map((row) => viewApp(row, projectDir));
  const project = projectDir ? projectFiles(projectDir).map((item) => viewProject(item, projectDir)) : [];
  return { app, project };
}

// ---- What runs -------------------------------------------------------------------

function serverSlug(projectDir, ext, row) {
  if (!ext.server) return null;
  const wanted = ext.server.ref || (row && row.server_id);
  if (!wanted) return null;
  try {
    const found = require('./mcp.js').listServers(projectDir || null).find((s) => s.id === wanted || s.slug === wanted);
    return found ? found.slug : (ext.server.ref || null);
  } catch { return ext.server.ref || null; }
}

// active(projectDir) -> [{ ext, scope, revision, serverSlug }] — enabled app extensions
// not switched off here, then trusted project extensions not switched off.
// A trusted project extension takes the place of an app extension with the
// same id. An untrusted, changed or broken file does not, so dropping a file
// in a repository cannot switch off one of your extensions.
function active(projectDir, project = projectFiles(projectDir)) {
  const off = projectDir ? projectOff(projectDir) : new Set();
  const out = [];
  const projectIds = new Set(project.filter((x) => x.trusted && x.ext).map((x) => x.id));
  for (const row of appRows()) {
    if (row.enabled !== 1 || off.has(row.id) || projectIds.has(row.id)) continue;
    const { ext } = parseRow(row);
    if (ext) out.push({ ext, scope: 'app', revision: row.revision, serverSlug: serverSlug(projectDir, ext, row) });
  }
  for (const item of project) {
    if (!item.trusted || !item.ext || off.has(item.id)) continue;
    out.push({ ext: item.ext, scope: 'project', revision: item.hash, serverSlug: serverSlug(projectDir, item.ext, null) });
  }
  return out;
}

// Small per-project cache: hooks run on every tool call. It only spares the app
// side (rows, project switches, server slugs). Project files and their trust are
// read on every lookup, because a tool call can edit a script and trigger it at
// once; a project with no extensions pays one failed readdir.
const cache = new Map();
const CACHE_MS = 2000;

// runtimeHooks(projectDir) -> { app: [hook], project: [hook] } with ids
// `<extension>/<hook>`, `extension` set, and mcp hooks bound to the server.
function runtimeHooks(projectDir) {
  const key = projectDir || '';
  const project = projectFiles(projectDir);
  const state = project.map((x) => x.id + ':' + x.hash + ':' + x.trusted).join('|');
  const hit = cache.get(key);
  if (hit && hit.state === state && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = { app: [], project: [] };
  for (const { ext, scope, serverSlug: slug } of active(projectDir, project)) {
    for (const hook of ext.hooks) {
      const h = Object.assign({}, hook, { id: ext.id + '/' + hook.id, extension: ext.id });
      if (scope === 'project') h.scope = 'project';
      if (h.handler.kind === 'mcp') h.handler = Object.assign({}, h.handler, { server: slug || '' });
      value[scope].push(h);
    }
  }
  cache.set(key, { at: Date.now(), state, value });
  return value;
}

function clearCache() { cache.clear(); }

// surface(projectDir, extensionId, surfaceId) -> { ext, scope, revision, serverSlug, ui } | null
// Only an ACTIVE extension's surface resolves (phase 6 mounts use this).
function surface(projectDir, extensionId, surfaceId) {
  const found = active(projectDir).find((a) => a.ext.id === extensionId);
  if (!found) return null;
  const ui = found.ext.ui.find((u) => u.id === surfaceId);
  return ui ? Object.assign({}, found, { ui }) : null;
}

// surfaces(projectDir, slot?) -> what the UI may mount here: one entry per
// active extension's surface (no HTML or URIs: mounts resolve those server-side).
function surfaces(projectDir, slot) {
  const out = [];
  const commands = new Map((!slot || slot === 'composer.action' ? registry.commands.list({ projectDir }) : []).map((c) => [c.command, c]));
  const shortcuts = new Map();
  for (const { ext, scope } of active(projectDir)) {
    for (const ui of ext.ui) {
      if (slot && ui.slot !== slot) continue;
      const item = { extensionId: ext.id, extensionName: ext.name, surfaceId: ui.id, slot: ui.slot, title: ui.title,
        scope, permissions: ext.permissions.slice() };
      if (ui.collapsed) item.collapsed = ui.collapsed;
      if (ui.events) item.events = ui.events.slice();
      if (ui.match) item.match = ui.match;
      if (ui.command) {
        const owner = commands.get(ui.command);
        if (owner?.extension === ext.id && owner.surfaceId === ui.id && owner.scope === scope) item.command = ui.command;
        else if (owner) item.commandTaken = owner.extension || 'built-in';
      }
      if (ui.shortcut) {
        // One shortcut per project too: the first active extension keeps it.
        if (shortcuts.has(ui.shortcut)) item.shortcutTaken = shortcuts.get(ui.shortcut);
        else { shortcuts.set(ui.shortcut, ext.id); item.shortcut = ui.shortcut; }
      }
      out.push(item);
    }
  }
  return out;
}

function runtimeAgents(projectDir) {
  const out = [];
  for (const { ext, scope } of active(projectDir)) {
    for (const a of ext.agents || []) {
      out.push(Object.assign({}, a, { scope: 'extension', extension: ext.id, extensionScope: scope }));
    }
  }
  return out;
}

function runtimeSkills(projectDir) {
  const out = [];
  for (const { ext, scope } of active(projectDir)) {
    for (const s of ext.skills || []) {
      out.push({
        name: s.name,
        description: s.description,
        body: s.body,
        root: projectDir || '',
        absPath: '',
        scope: 'extension',
        extension: ext.id,
        extensionScope: scope
      });
    }
  }
  return out;
}

function runtimePrompts(projectDir) {
  const out = [];
  for (const { ext, scope } of active(projectDir)) {
    for (const p of ext.prompts || []) {
      out.push(Object.assign({}, p, {
        id: ext.id + '/' + p.id,
        role: 'system',
        scope: 'extension',
        extension: ext.id,
        extensionScope: scope
      }));
    }
  }
  return out;
}

function runtimeCommands(projectDir) {
  const out = [];
  const seen = new Set();
  for (const { ext, scope } of active(projectDir)) {
    for (const ui of ext.ui || []) {
      if (ui.slot !== 'composer.action' || !ui.command || seen.has(ui.command)) continue;
      seen.add(ui.command);
      out.push({
        command: ui.command,
        title: ui.title,
        kind: 'extension-ui',
        extension: ext.id,
        surfaceId: ui.id,
        scope
      });
    }
  }
  return out;
}

// App extensions show in every project's chats: a change tells open pages.
function notifyingApp(fn) {
  return function appWrite(...args) {
    // Keep the revision check, server registration and row mutation together
    // even if another worker imports a replacement in the same store.
    const out = store().transaction(fn).immediate(...args);
    require('./app-events.js').appChanged('extensions');
    return out;
  };
}

const registry = require('./registry/index.js');
registry.commands.registerSource('extensions', registry.PRIORITIES.extension, ({ projectDir } = {}) => runtimeCommands(projectDir));
// Built-in composer commands always win; their execution path is unchanged.
registry.commands.registerSource('reserved-builtins', registry.PRIORITIES.project + 1, () => [
  { command: 'shell', kind: 'builtin' }
]);

module.exports = {
  surfaces,
  runtimeAgents, runtimeSkills, runtimePrompts, runtimeCommands,
  FORMAT, PERMISSIONS, SLOTS, CHAT_SLOTS, SHORTCUT_SLOTS, UI_EVENTS, SUFFIX, PROJECT_DIR,
  validate, summary,
  importApp: notifyingApp(importApp),
  setAppEnabled: notifyingApp(setAppEnabled),
  removeApp: notifyingApp(removeApp),
  exportApp, setProjectOff,
  projectFiles, trustProject, revokeProject, list, active, runtimeHooks, surface, clearCache
};
