'use strict';

// Native app tools: one ordinary function/schema/permission per operation.
// The internal area router shares the existing app-store business logic.
//
// It is the model's handle on mouaif's own data model, so the assistant can
// do what the user would otherwise tab through the UI for:
//
//   chats      — list / get / create / update (title, model, prompt,
//                thinking level, draft text) / delete / attach / search
//   attachments— put an image file from the project into a chat, either in
//                the composer draft (ready to send) or on a real user message
//   settings   — read and write app-level settings and the project's
//                `.mouaif.json`
//   projects   — list the registered projects
//
// Implements docs/features/mouaif-tool.md.
//
// Design notes:
//   - SPECS declares separate native tools with operation-specific
//     parameters. No action enum or custom selection/permission resolver.
//   - The dispatcher (`runMouaif`) is a thin router; every area lives in its
//     own `run*` function and returns the shared `{ ok, content, result }`
//     envelope. Errors are typed (`EBADINPUT`, `ENOTFOUND`, `ECONFIRM`, …)
//     so the model can read the code and self-correct.
//   - Everything calls the same internal modules the REST handlers call
//     (`chats.js`, `messages.js`, `settings.js`, `files.js`, `projects.js`),
//     so the tool can never drift from the UI's semantics — including the
//     project-dir safety check (`projects.ensureSafeRoot`) and the
//     `apiKey`-free settings responses.
//   - Destructive actions (`action: "delete"` on a chat) need
//     `confirm: true`. The tool is not a security boundary for the app
//     store; it is a convenience surface behind the same authorization gate
//     every other native tool uses.
//
// Public surface:
//   SPECS                      : separate OpenAI-compatible function specs
//   TOOL_NAMES                 : ordinary native tool names
//   runAppTool(name, args, opts)-> Promise<{ ok, content, result }>

const path = require('path');

const settings = require('../settings.js');
const projects = require('../projects.js');
const chats = require('../chats.js');
const messages = require('../messages.js');

const MAX_TITLE_CHARS = 200;
const MAX_TOPIC_CHARS = 400;
const MAX_DRAFT_CHARS = 200_000;
const MAX_ATTACHMENTS = 8;
// readMedia caps the bytes on disk; the chat store caps the base64 data URL
// (12 MB of characters). 6 MB of pixels stays under both once encoded.
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MESSAGE_PREVIEW_CHARS = 400;
const MESSAGE_FULL_DEFAULT_CHARS = 65_536;
const MESSAGE_FULL_MAX_CHARS = 200_000;
// Settings keys that grant or reshape tool permissions / auth state. A
// write to any of them always needs a user decision (see ai-stream.js),
// so a model holding `update_settings: allow` cannot widen its own reach.
// Generated from the content registry: the declarations with `approval: true`.
const PERMISSION_KEYS = Object.freeze(require('../content/registry.js').permissionKeys());

// ---- Area table ----------------------------------------------------------
// The action -> area map is data, not control flow: the schema enum below is
// generated from it and the dispatcher routes through it.
const ACTIONS = Object.freeze({
  list: 'chats',
  get: 'chats',
  create: 'chats',
  update: 'chats',
  delete: 'chats',
  search: 'chats',
  model_search: 'chats',
  start: 'chats',
  attach: 'attachments',
  list_attachments: 'attachments',
  working_folder: 'chats',
  settings_get: 'settings',
  settings_update: 'settings',
  app_create: 'apps',
  project_list: 'projects',
  artifact_list: 'artifacts',
  artifact_read: 'artifacts',
  artifact_save: 'artifacts',
  artifact_delete: 'artifacts',
  artifact_export: 'artifacts'
});

const AREAS = Object.freeze({
  chats: 'List, read, create, update, delete, and search this project\u2019s chats.',
  attachments: 'Attach an image file from the project to a chat draft or to a user message.',
  settings: 'Read and write app-level settings and the project\u2019s .mouaif.json.',
  apps: 'Create local single-file MCP Apps or prepare development drafts.',
  projects: 'List the projects registered in the app.',
  artifacts: 'List, read, save and delete the files kept with this chat.'
});

const ACTION_NAMES = Object.freeze(Object.keys(ACTIONS));

// Internal business-area groups retained for runner tests and diagnostics.
// Public native tools and visual catalog sources are defined separately.
const GROUPS = Object.freeze([
  Object.freeze({
    id: 'mouaif',
    name: 'Chats',
    description: 'list \u00b7 read \u00b7 create \u00b7 rename \u00b7 delete \u00b7 search \u00b7 attach images \u00b7 artifacts',
    areas: Object.freeze(['chats', 'attachments', 'artifacts']),
    actions: Object.freeze(
      ACTION_NAMES.filter((name) => ['chats', 'attachments', 'artifacts'].includes(ACTIONS[name]))
    )
  }),
  Object.freeze({
    id: 'mouaif-settings',
    name: 'mouaif',
    description: 'app & project settings \u00b7 local apps \u00b7 projects',
    areas: Object.freeze(['settings', 'apps', 'projects']),
    actions: Object.freeze(
    ACTION_NAMES.filter((name) => ['settings', 'apps', 'projects'].includes(ACTIONS[name]))
    )
  })
]);

// Shared field definitions for the business runners; never advertised as a tool.
const PARAMETERS = {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTION_NAMES,
          description: 'Which mouaif action to run. list/get/create/update/delete/search act on chats; attach/list_attachments act on a chat\u2019s images; settings_get/settings_update read or write settings; app_create shows an MCP App; project_list lists projects.'
        },
        chatId: {
          type: 'string',
          description: 'Target chat id.'
        },
        title: { type: 'string', description: 'Chat title (max 200 chars).' },
        name: { type: 'string', description: 'App name (1–100 characters; default On-the-fly app).' },
        filename: { type: 'string', description: 'Required when creating a new file with source (omit when updating an existing path): .html/.htm or browser .js/.mjs filename.' },
        source: { type: 'string', description: 'Self-contained HTML or browser JavaScript, at most 512 KiB. Combine with filename to create a new app file, or with an existing path to update that app in place and reload it in the chat. No external assets, imports, Node APIs or network. The host injects window.mouaifApp and window.mouaifAppReady; do not create another bridge. To communicate with the agent in this chat, await window.mouaifAppReady and call window.mouaifApp.sendMessage({ role: "user", content: [{ type: "text", text: "..." }] }); listen for agent messages via window.mouaifApp.addEventListener("toolresult", params => ...) or window.addEventListener("mouaif-app-message", e => ...).' },
        message: { type: 'string', description: 'Text (1–16384 bytes) to send to the MCP App mounted in this chat. The page receives it as a "toolresult" event and a "mouaif-app-message" event (see `source`).' },
        inline: { type: 'boolean', description: 'With source or path: true shows the app transparent and inline, with no border, background or title strip, at its place in the chat instead of pinned to the bottom. Give the page a transparent background so it blends in. false restores the framed card; omit to keep the current look.' },
        relink: { type: 'object', description: 'With path alone: { "linked-artifact": "artifact-to-use-instead" } changes only those artifact: links in the app and reloads it, without resending its source and without a separate approval.' },
        description: { type: 'string', description: 'One line saying what this artifact is (max 500 chars). Omit to keep the current one.' },
        request: { type: 'string', description: 'Prepare a separate unsent development chat draft (1–16000 characters); does not generate or start an app.' },
        topic: {
          type: 'string',
          description: 'Opening draft text for the new chat (max 400 chars).'
        },
        limit: {
          type: 'number',
          description: 'list/search: maximum chats to return (default 20, max 100). list_attachments: number of recent messages to scan (default 200, max 200).'
        },
        beforeSeq: {
        type: 'integer',
        minimum: 0,
        description: 'Scan messages before this sequence number. Pass nextBeforeSeq from the previous page; omit for the newest page.'
        },
        seq: {
        type: 'integer',
        minimum: 0,
        description: 'Read a single message by its seq number without preview truncation (use offset/limit to page through very long messages).'
        },
        query: { type: 'string', description: 'Text to match against chat titles, drafts, and messages.' },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many matches (default 0); pass nextOffset from the previous page.' },
        includeLive: { type: 'boolean', description: 'Include configured providers’ live catalogs (default true). False searches only saved project models.' },
        only: { type: 'string', enum: ['pinned', 'recent'], description: '"pinned" returns only the user\u2019s pinned (favorite, ★) models; "recent" returns only the models used most recently, newest first (up to 20). Omit for all models.' },
        providerId: { type: 'string', description: 'Provider connection id for the chat\u2019s model (e.g. "openai-compatible").' },
        modelId: { type: 'string', description: 'Project or live-catalog model id. A project model can infer its provider; a live model needs providerId.' },
        subagentProviderId: { type: 'string', description: 'Provider connection for the chat’s default subagent model.' },
        subagentModelId: { type: 'string', description: 'Model for subagents that do not name their own; "" clears the chat default.' },
        promptId: { type: 'string', description: 'Custom prompt id to attach to the chat ("" clears it).' },
        promptSize: {
          type: 'string',
          enum: ['very-small', 'average', 'extensive', 'chat'],
          description: 'Prompt-size profile for the chat.'
        },
        draft: { type: 'string', description: 'Replace the chat\u2019s composer draft text.' },
        includeMessages: {
          type: 'boolean',
          description: 'Also return the most recent messages (default false).'
        },
        messageLimit: { type: 'number', description: 'Number of recent messages to return (default 10, max 50).' },
        path: {
          type: 'string',
          description: 'Image path relative to the calling chat’s working folder (the project by default; e.g. "docs/features/images/shot.png"), or artifact:<name> for one of that chat’s artifacts.'
        },
        directory: { type: 'string', description: 'An existing directory, relative to the original project or absolute (e.g. ".mouaif/workspaces/<name>"), or "" (or ".") to return to the original project folder.' },
        target: {
        type: 'string',
          enum: ['draft', 'message'],
          description: '"draft" adds the image to the composer draft (default), "message" appends an image-bearing user message. Neither starts an AI turn.'
        },
        content: { type: 'string', description: 'Text of the user message when target is "message" (optional).' },
        scope: {
          type: 'string',
          enum: ['app', 'project'],
          description: 'Settings store: "app" (every project) or "project" (this project’s .mouaif.json, which overrides app).'
        },
        keys: { type: 'array', items: { type: 'string' }, description: 'Only return these setting keys.' },
        patch: { type: 'object', description: 'Setting keys to merge into the chosen scope. Top-level keys merge; an array value (models, prompts, tags, agents, …) replaces the stored array, so read it, change it and write it back whole.' },
        unset: { type: 'array', items: { type: 'string' }, description: 'Project scope only: keys to remove, so the app value applies again.' },
        confirm: { type: 'boolean', description: 'Must be true to actually delete the chat.' }
      },
      required: ['action'],
      additionalProperties: false
};

const { DEFINITIONS, TOOL_NAMES } = require('./appToolNames.js');
const SPECS = Object.freeze(Object.fromEntries(TOOL_NAMES.map((name) => {
  const definition = DEFINITIONS[name];
  const properties = Object.fromEntries(definition.keys.map((key) => [key, PARAMETERS.properties[key]]));
  if (properties.limit) properties.limit = { type: 'integer', minimum: 1,
    maximum: name === 'list_chat_attachments' ? 200 : 100,
    description: name === 'list_chat_attachments' ? 'Number of messages to scan (default 200, max 200).' : 'Maximum chats to return (default 20, max 100).' };
  if (properties.chatId) properties.chatId = { type: 'string', description: 'Chat id' + (definition.required?.includes('chatId') ? ' (required).' : ' (defaults to the current chat).') };
  if (name === 'search_models') {
    properties.query = { type: 'string', description: 'Case-insensitive text to match model ids and labels. Omit to list models.' };
    properties.limit = { ...properties.limit, description: 'Maximum models to return (default 20, max 100).' };
    properties.providerId = { type: 'string', description: 'Restrict results to this provider connection id; omit to search all configured providers.' };
  }
  if (name === 'create_mcp_app') {
    properties.path = { type: 'string', description: 'Existing HTML/browser-JS path relative to the original project folder, not the chat working folder, or artifact:<name> for one of this chat’s artifacts. Pass path alone to open/reload an existing app file, path + source to update it in place, or path + relink to change only its data links. Must resolve inside the project.' };
    properties.source = { ...properties.source, description: properties.source.description + ' To keep data out of the source, save it with save_artifact and link it via HTML (<script type="application/json" id="data" src="artifact:sales.json"></script>, <img src="artifact:logo.png">), CSS (url(artifact:bg.webp)), or a whole quoted JS string (img.src = \'artifact:logo.png\' — must be a complete string literal, not concatenated). Links are inlined statically when the app opens, and a mounted app reloads when a linked artifact changes.' };
  }
  if (name === 'read_artifact' || name === 'save_artifact' || name === 'delete_artifact' || name === 'export_artifact') {
    properties.name = { type: 'string', description: 'Artifact file name with its extension, e.g. "sales.json": letters, digits, ".", "_" and "-", no folders.' };
  }
  if (name === 'get_chat') {
    properties.offset = { type: 'integer', minimum: 0, description: 'With seq: character offset to start from (default 0); pass nextOffset from the previous read.' };
    properties.limit = { type: 'integer', minimum: 1, maximum: MESSAGE_FULL_MAX_CHARS, description: 'With seq: maximum characters to return (default ' + MESSAGE_FULL_DEFAULT_CHARS + ', max ' + MESSAGE_FULL_MAX_CHARS + ').' };
  }
  if (name === 'read_artifact') {
    properties.offset = { type: 'integer', minimum: 0, description: 'Character to start from (default 0); pass nextOffset from the previous read.' };
    properties.limit = { type: 'integer', minimum: 1, maximum: 200000, description: 'Characters to return (default 65536, max 200000).' };
  }
  if (name === 'save_artifact') {
    properties.content = { type: 'string', description: 'The artifact’s full text. Saving an existing name replaces it, and any app linking it reloads. Use path instead for a binary or very large file.' };
    properties.path = { type: 'string', description: 'Copy this file from the chat’s working folder instead of passing content.' };
  }
  if (name === 'export_artifact') {
    properties.path = { type: 'string', description: 'Where to write the copy, relative to the chat\u2019s working folder. Must not exist yet.' };
  }
  if (name === 'update_chat') properties.modelId = { ...properties.modelId, description: properties.modelId.description + ' "" clears the model choice.' };
  if (name === 'create_chat') properties.draft = { type: 'string', description: 'Opening composer draft for the new chat (max ' + MAX_TOPIC_CHARS + ' chars); not sent.' };
  if (name === 'start_chat') properties.content = { type: 'string', description: 'Prompt to send to the selected chat (required, max 200000 chars). Starts an AI turn, not a draft.' };
  return [name, { type: 'function', function: { name, description: definition.description,
    parameters: { type: 'object', properties, required: definition.required || [], additionalProperties: false }
  } }];
})));

async function runAppTool(name, args, opts) {
  if (!Object.prototype.hasOwnProperty.call(SPECS, name)) return fail('EUNKNOWN_TOOL', 'Unknown app tool: ' + name);
  const spec = SPECS[name];
  try { validateArgs(args, spec.function.parameters); }
  catch (e) { return fail(e.code || 'EBADINPUT', e.message); }
  return runMouaif({ ...args, action: DEFINITIONS[name].action }, opts);
}

// ---- Small helpers -------------------------------------------------------

function typedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function trimString(value, max) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  return s.length <= max ? s : s.slice(0, max);
}

// Resolve the project dir the call runs against. The HTTP layer derives it
// from `?projectDir=`; a model call uses the chat's own project. The result
// always goes through the same safety check the REST handlers use, so a
// forged projectDir cannot reach outside the user's home.
function resolveProjectDir(opts) {
  const raw = (opts && typeof opts.projectDir === 'string') ? opts.projectDir.trim() : '';
  if (!raw) throw typedError('EBADINPUT', 'no project directory: call this tool from a project');
  if (!path.isAbsolute(raw)) throw typedError('EBADINPUT', 'projectDir must be an absolute path');
  return projects.ensureSafeRoot(raw);
}

function clampLimit(value, fallback, max) {
  const n = Number.isFinite(value) ? Math.round(value) : fallback;
  if (n <= 0) return fallback;
  return Math.min(max, n);
}

function ok(result, content) {
  return {
    ok: true,
    content: content !== undefined ? content : JSON.stringify(result, null, 2),
    result
  };
}

function fail(code, message, extra) {
  const result = { ok: false, code, message };
  if (extra && typeof extra === 'object') Object.assign(result, extra);
  return { ok: false, content: JSON.stringify(result), result };
}

// A short, model-facing view of a chat. The stored record carries a pinned
// prompt snapshot and the whole draft; neither belongs in a list result.
function chatSummary(chat) {
  if (!chat) return null;
  const out = {
    id: chat.id,
    title: chat.title,
    createdAt: chat.createdAt,
    lastOpenedAt: chat.lastOpenedAt || null,
    providerId: chat.providerId || null,
    modelId: chat.modelId || null,
    subagentProviderId: chat.subagentProviderId || null,
    subagentModelId: chat.subagentModelId || null,
    workingDir: chat.workingDir || null,
    promptSize: chat.promptSize || null,
    promptId: chat.promptId || null,
    trace: chat.trace === true
  };
  const draft = chat.draft || chat.draftSnippet;
  if (draft) out.draftSnippet = String(draft).replace(/\s+/g, ' ').slice(0, 200);
  if (chat.matchField) out.matchField = chat.matchField;
  if (chat.snippet) out.snippet = String(chat.snippet).slice(0, 240);
  // List rows are summaries: they carry `draftSnippet` / `hasDraftImage`
  // instead of the full draft and its attachment array.
  if (chat.hasDraftImage === true) out.draftAttachments = 1;
  if (Array.isArray(chat.draftAttachments) && chat.draftAttachments.length) {
    out.draftAttachments = chat.draftAttachments.length;
  }
  return out;
}

// Resolve a chat id argument, falling back to the running chat. Used by the
// attachment actions, where "this chat" is the obvious default.
function resolveChatId(args, opts) {
  const explicit = trimString(args && args.chatId, 128);
  if (explicit) return explicit;
  const current = opts && typeof opts.chatId === 'string' ? opts.chatId.trim() : '';
  if (current) return current;
  throw typedError('EBADINPUT', 'chatId is required (no current chat to default to)');
}

// Resolve the chat `change_working_folder` acts on. An explicit `chatId`
// argument is honoured (the same rule `get_chat` and `attach_chat_image`
// follow), and otherwise the calling chat is used. A delegated run has no
// chat record of its own, so it passes its own chat id explicitly: the run id
// is process state, and the caller that knows it is the run itself.
function resolveWorkingFolderChatId(args, opts) {
  const explicit = trimString(args && args.chatId, 128);
  if (explicit) return explicit;
  const current = opts && typeof opts.chatId === 'string' ? opts.chatId.trim() : '';
  if (current) return current;
  throw typedError('EBADINPUT', 'chatId is required (no current chat to default to)');
}

function requireChat(projectDir, chatId) {
  const chat = chats.getChat(projectDir, chatId);
  if (!chat) throw typedError('ENOTFOUND', 'chat not found: ' + chatId);
  return chat;
}

// Use the REST model resolver for both persisted models and live catalog
// selections. Return identity only: hydrated credentials must never reach
// a tool response or a stored chat record.
function modelSelection(projectDir, providerId, modelId) {
  try {
    const model = require('../server-shared.js').resolveModel(modelId, projectDir, providerId);
    return { providerId: require('../providerConnections.js').connectionIdOf(model), modelId: model.id };
  } catch (e) {
    throw typedError('EBADINPUT', e.message || String(e));
  }
}

// ---- chats area ----------------------------------------------------------

async function runChats(args, opts) {
  const projectDir = resolveProjectDir(opts);
  const action = args.action;

  if (action === 'list') {
    const limit = clampLimit(args.limit, 20, 100);
    const list = chats.listChats(projectDir, { limit, offset: 0 });
    return ok({
      ok: true,
      projectDir,
      total: chats.countChats(projectDir),
      returned: list.length,
      chats: list.map(chatSummary)
    });
  }

  if (action === 'model_search') {
    const query = trimString(args.query, 500).toLowerCase();
    const providerId = trimString(args.providerId, 128);
    const { ai } = require('../server-shared.js');
    const { connectionType, listConnections, providerTypeOf } = require('../providerConnections.js');
    if (providerId && !ai.ENDPOINTS[providerTypeOf(providerId)]) throw typedError('EBADINPUT', 'unknown provider: ' + providerId);
    const saved = settings.getResolved(projectDir).models || [];
    const providers = listConnections().filter((p) => ai.ENDPOINTS[connectionType(p)] && (!providerId || p.id === providerId)).map((p) => p.id);
    const only = args.only === 'pinned' || args.only === 'recent' ? args.only : '';
    const live = args.includeLive === false ? { list: [], failures: [] }
      : await require('../modelList.js').liveModelsForMany([...new Set(providers)]);
    // The picker's bookmarks (app-wide): ★ pins and the recently used list.
    const identity = (provider, id) => JSON.stringify([provider, id]);
    const pinnedAt = new Map(settings.getPinnedModels().map((m) => [identity(m.provider, m.id), m.ts]));
    const usedAt = new Map(settings.getRecentModels().map((m) => [identity(m.provider, m.id), m.ts]));
    // A bookmark stays findable while its provider's catalog is down or not
    // fetched, as in the picker — but only for a provider still configured.
    const configured = new Set(providers);
    const bookmarks = [...pinnedAt.keys(), ...usedAt.keys()].map((key) => {
      const [provider, id] = JSON.parse(key);
      return configured.has(provider) ? { provider, id } : null;
    });
    const rows = new Map();
    // Project choices win duplicate identities; only public identity fields
    // are returned, never hydrated provider connections or credentials.
    for (const [source, models] of [['project', saved], ['live', live.list], ['bookmark', bookmarks]]) {
      for (const m of models) {
        if (!m || !m.id || !m.provider || (providerId && m.provider !== providerId)) continue;
        const key = identity(m.provider, m.id);
        if (rows.has(key)) continue;
        const row = { providerId: m.provider, modelId: m.id, label: m.label || m.name || m.id, source };
        if (pinnedAt.has(key)) row.pinned = true;
        if (usedAt.has(key)) row.lastUsed = usedAt.get(key);
        rows.set(key, row);
      }
    }
    const matches = [...rows.values()]
      .filter((m) => (only !== 'pinned' || m.pinned) && (only !== 'recent' || m.lastUsed))
      .filter((m) => !query || [m.modelId, m.label].some((text) => String(text).toLowerCase().includes(query)))
      .sort((a, b) => (only === 'recent' ? b.lastUsed - a.lastUsed : 0)
        || a.providerId.localeCompare(b.providerId) || a.modelId.localeCompare(b.modelId));
    const offset = args.offset || 0;
    const limit = clampLimit(args.limit, 20, 100);
    const models = matches.slice(offset, offset + limit);
    return ok({ ok: true, query, ...(only ? { only } : {}), total: matches.length, returned: models.length, models,
      nextOffset: offset + models.length < matches.length ? offset + models.length : null,
      failures: live.failures });
  }

  if (action === 'start') {
    const chatId = trimString(args.chatId, 128);
    if (!chatId) throw typedError('EBADINPUT', 'chatId is required for action "start"');
    const chat = requireChat(projectDir, chatId);
    if (!args.content || !args.content.trim() || args.content.length > MAX_DRAFT_CHARS) {
      throw typedError('EBADINPUT', 'content must be non-empty and at most ' + MAX_DRAFT_CHARS + ' chars');
    }
    if (!chat.modelId) throw typedError('EBADINPUT', 'select a model with update_chat before starting this chat');
    const started = await require('../server-handlers-chats.js').startChatTurn({ projectDir, chatId,
      modelId: chat.modelId, providerId: chat.providerId || '', content: args.content }, opts && opts.lifecycle);
    if (!started.ok) return fail(started.code || 'EMOUAIF', started.error || 'Could not start chat');
    return ok({ ok: true, started: true, projectDir, chat: chatSummary(chats.getChat(projectDir, chatId)),
      url: '#/chat/' + encodeURIComponent(chatId) });
  }

  if (action === 'search') {
    const query = trimString(args.query, 500);
    if (!query) throw typedError('EBADINPUT', 'query is required for action "search"');
    const limit = clampLimit(args.limit, 20, 100);
    const list = chats.searchChats(projectDir, query, { limit });
    return ok({
      ok: true,
      projectDir,
      query,
      returned: Array.isArray(list) ? list.length : 0,
      chats: (Array.isArray(list) ? list : []).map(chatSummary)
    });
  }

  if (action === 'get') {
    const chatId = trimString(args.chatId, 128) || (opts && opts.chatId);
    if (!chatId) throw typedError('EBADINPUT', 'chatId is required for action "get"');
    const chat = requireChat(projectDir, chatId);
    const detail = chatSummary(chat);
    detail.promptSnapshot = chat.promptSnapshot ? {
      id: chat.promptSnapshot.id || null,
      title: chat.promptSnapshot.title || null
    } : null;
    detail.draft = chat.draft || '';
    detail.draftAttachments = Array.isArray(chat.draftAttachments) ? chat.draftAttachments.length : 0;
    detail.totalCost = chat.totalCost || null;
    let out = ok({ ok: true, chat: detail });
    if (Number.isSafeInteger(args.seq)) {
    const m = messages.getMessageBySeq(projectDir, chatId, args.seq);
    if (!m) throw typedError('ENOTFOUND', 'message not found: seq ' + args.seq);
    const full = typeof m.content === 'string' ? m.content : '';
    const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const limit = clampLimit(args.limit, MESSAGE_FULL_DEFAULT_CHARS, MESSAGE_FULL_MAX_CHARS);
    const content = full.slice(offset, offset + limit);
    const nextOffset = offset + content.length < full.length ? offset + content.length : null;
    detail.message = {
      seq: m.seq,
      role: m.role,
      ts: m.ts,
      name: m.name || undefined,
      phase: m.phase || undefined,
      ...(Array.isArray(m.attachments) && m.attachments.length ? { attachments: m.attachments.length } : {}),
      content,
      totalChars: full.length,
      offset,
      nextOffset
    };
    out = ok({ ok: true, chat: detail });
    } else if (args.includeMessages) {
    const limit = clampLimit(args.messageLimit, 10, 50);
    const rows = messages.listMessagesWindow(projectDir, chatId, { limit: limit + 1, beforeSeq: args.beforeSeq }) || [];
    const page = rows.length > limit ? rows.slice(1) : rows;
    detail.nextBeforeSeq = rows.length > limit ? page[0].seq : null;
    detail.messages = page.map((m) => {
      const full = typeof m.content === 'string' ? m.content : '';
      const truncated = full.length > MESSAGE_PREVIEW_CHARS;
      return {
      ...(Number.isSafeInteger(m.seq) ? { seq: m.seq } : {}),
      role: m.role,
      ts: m.ts,
      name: m.name || undefined,
      phase: m.phase || undefined,
      ...(Array.isArray(m.attachments) && m.attachments.length ? { attachments: m.attachments.length } : {}),
      content: truncated ? full.slice(0, MESSAGE_PREVIEW_CHARS) : full,
      ...(truncated ? { truncated: true, totalChars: full.length } : {})
      };
    });
    out = ok({ ok: true, chat: detail });
    }
    return out;
  }

  if (action === 'working_folder') {
    const chatId = resolveWorkingFolderChatId(args, opts);
    // A delegated run is not a chat record: its folder is process state for
    // the live run, so it switches there instead of writing chat metadata.
    if (opts && opts.workspaceChatId) {
    const run = require('../chatWorkingFolder.js').changeRun(projectDir, opts.workspaceChatId, args.directory, opts.signal, opts.workingFolderDestination);
      return ok({ ok: true, projectDir, ...run, updated: [], chat: null });
    }
    requireChat(projectDir, chatId);
    const { chat, ...workspace } = require('../chatWorkingFolder.js').change(projectDir, chatId, args.directory, opts && opts.signal, opts && opts.workingFolderDestination);
    return ok({ ok: true, projectDir, ...workspace, updated: ['workingDir'], chat: chatSummary(chat) });
  }

  if (action === 'create') {
    const title = trimString(args.title, MAX_TITLE_CHARS);
    // `topic` is the field's older name; the create_chat tool advertises `draft`.
    const topic = trimString(args.draft !== undefined ? args.draft : args.topic, MAX_TOPIC_CHARS);
    const providerId = trimString(args.providerId, 128);
    const modelId = trimString(args.modelId, 256);
    // Validate before creating: a rejected selection must not leave a
    // blank chat behind. Persist the inferred provider for project models.
    if (providerId && !modelId) throw typedError('EBADINPUT', 'providerId needs a modelId for action "create"');
    const patch = modelId ? modelSelection(projectDir, providerId, modelId) : {};
    if (topic) patch.draft = topic;
    let chat = chats.createChat(projectDir, { title: title || undefined });
    if (Object.keys(patch).length) chat = chats.updateChat(projectDir, chat.id, patch) || chat;
    return ok({
      ok: true,
      projectDir,
      chat: chatSummary(chat),
      url: '#/chat/' + encodeURIComponent(chat.id)
    });
  }

  if (action === 'update') {
    const chatId = trimString(args.chatId, 128);
    if (!chatId) throw typedError('EBADINPUT', 'chatId is required for action "update"');
    const current = requireChat(projectDir, chatId);
    const patch = {};
    if (typeof args.title === 'string') patch.title = trimString(args.title, MAX_TITLE_CHARS) || 'New chat';
    if (typeof args.draft === 'string') patch.draft = args.draft.slice(0, MAX_DRAFT_CHARS);
    if (typeof args.promptSize === 'string') {
      if (!require('../promptProfiles.js').isValidProfile(args.promptSize)) {
        throw typedError('EBADINPUT', 'unknown promptSize: ' + args.promptSize);
      }
      patch.promptSize = args.promptSize;
    }
    if (typeof args.promptId === 'string') {
    patch.promptId = trimString(args.promptId, 128) || null;
    if (patch.promptId && !require('../prompts.js').getPrompt(projectDir, patch.promptId)) {
      throw typedError('EBADINPUT', 'unknown promptId: ' + patch.promptId);
    }
    }
    if (typeof args.modelId === 'string' || typeof args.providerId === 'string') {
    const modelId = typeof args.modelId === 'string' ? trimString(args.modelId, 256) : current.modelId;
    const providerId = typeof args.providerId === 'string' ? trimString(args.providerId, 128)
    : (modelId && modelId === current.modelId ? current.providerId || '' : '');
    if (!modelId) {
      if (providerId) throw typedError('EBADINPUT', 'providerId needs a modelId');
      patch.modelId = null;
      patch.providerId = null;
    } else {
      Object.assign(patch, modelSelection(projectDir, providerId, modelId));
    }
    }
    for (const key of ['subagentProviderId', 'subagentModelId']) {
    if (typeof args[key] === 'string') patch[key] = trimString(args[key], 256);
    }
    if (!Object.keys(patch).length) {
    throw typedError('EBADINPUT', 'nothing to update: pass title, draft, promptId, promptSize, providerId, modelId, or subagentModelId');
    }
    const updated = chats.updateChat(projectDir, chatId, patch);
    if (!updated) throw typedError('ENOTFOUND', 'chat not found: ' + chatId);
    return ok({ ok: true, updated: Object.keys(patch), chat: chatSummary(updated) });
  }

  if (action === 'delete') {
    const chatId = trimString(args.chatId, 128);
    if (!chatId) throw typedError('EBADINPUT', 'chatId is required for action "delete"');
    const chat = requireChat(projectDir, chatId);
    if (args.confirm !== true) {
      return fail('ECONFIRM',
        'deleting a chat destroys its transcript and cannot be undone — call again with confirm: true to delete "' + chat.title + '"',
        { chatId, title: chat.title, messageCount: messages.getMessageCount(projectDir, chatId) });
    }
    // The running turn keeps appending tool rows to its own chat; deleting
    // it mid-turn leaves orphan messages behind a chat that no longer exists.
    if (opts && typeof opts.chatId === 'string' && opts.chatId.trim() === chatId) {
      throw typedError('EBADINPUT', 'cannot delete the chat this turn is running in — delete it from the chat list');
    }
    chats.deleteChat(projectDir, chatId);
    // Same cleanup as DELETE /api/chats/:id.
    try { require('./task.js').clearChat(chatId); } catch { /* non-fatal */ }
    return ok({ ok: true, deleted: chatId, title: chat.title });
  }

  throw typedError('EBADINPUT', 'unknown chat action: ' + action);
}

// ---- attachments area ----------------------------------------------------

// The chat store validates attachments with the same rules the composer
// uses. Normalizing here means an oversized image is reported as a tool
// error instead of being silently dropped by the merge write.
function checkedAttachment(attachment, label) {
  const normalized = messages.normalizeAttachments([attachment]);
  if (!normalized.length) {
    throw typedError('ETOOLARGE',
      'image rejected by the chat attachment rules (max ' + MAX_ATTACHMENTS +
      ' images, ' + Math.round(MAX_IMAGE_BYTES / (1024 * 1024)) + ' MB each): ' + label);
  }
  return normalized[0];
}

async function loadImageAttachment(projectDir, relPath) {
  const files = require('../files.js');
  const media = await files.readMedia(projectDir, relPath, { maxBytes: MAX_IMAGE_BYTES });
  const attachment = checkedAttachment({
    type: 'image',
    mimeType: media.mime,
    dataUrl: media.dataUrl,
    name: path.basename(relPath)
  }, relPath);
  return { attachment, bytes: media.size, relPath: media.relPath, mime: media.mime };
}

// An image kept with the calling chat, wherever the project stores it.
function loadArtifactAttachment(projectDir, chatId, link) {
  const files = require('../files.js');
  const { artifact, bytes } = require('../artifacts.js').readBytes(projectDir, chatId, link);
  const ext = path.extname(artifact.name).toLowerCase();
  if (!files.isImageExt(ext)) throw typedError('ENOTIMAGE', artifact.name + ' is not an image, so it can\u2019t be attached');
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw typedError('ETOOLARGE', artifact.name + ' is larger than the ' + Math.round(MAX_IMAGE_BYTES / (1024 * 1024)) + ' MB limit for an attached image');
  }
  const mime = files.mimeForExt(ext);
  const attachment = checkedAttachment({
    type: 'image',
    mimeType: mime,
    dataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64'),
    name: artifact.name
  }, artifact.link);
  return { attachment, bytes: bytes.length, relPath: artifact.link, mime };
}

async function runAttachments(args, opts) {
  const projectDir = resolveProjectDir(opts);
  const chatId = resolveChatId(args, opts);
  const chat = requireChat(projectDir, chatId);
  const action = args.action;

  if (action === 'list_attachments') {
    const { imageMetadata, draftImageRef, listGeneratedImages } = require('../chatImages.js');
    const limit = clampLimit(args.limit, 200, 200);
    // Read one extra row to distinguish a complete inventory from a page
    // with older messages. The seq cursor remains stable across appends.
    const rows = messages.listMessagesWindow(projectDir, chatId, { limit: limit + 1, beforeSeq: args.beforeSeq }) || [];
    const page = rows.length > limit ? rows.slice(1) : rows;
    const nextBeforeSeq = rows.length > limit ? page[0].seq : null;
    const attached = [];
    const generated = [];
    for (const m of page) {
    // Images a subagent returned live on its tool-result row. Listing
    // them lets the parent pass earlier artwork back for an edit.
    for (const g of listGeneratedImages(m)) generated.push({ messageTs: m.ts, messageSeq: m.seq, ...g });
    if (!m || !Array.isArray(m.attachments) || !m.attachments.length) continue;
      for (const [index, a] of m.attachments.entries()) {
      attached.push({ messageTs: m.ts, messageSeq: m.seq,
      ...imageMetadata(a, 'message:' + m.seq + ':' + index) });
      }
    }
    return ok({
      ok: true,
      chatId,
      drafts: (Array.isArray(chat.draftAttachments) ? chat.draftAttachments : [])
        .map((a) => imageMetadata(a, draftImageRef(a))),
      messages: attached,
      generated,
      nextBeforeSeq
    });
  }

  const relPath = trimString(args.path, 4096);
  if (!relPath) throw typedError('EBADINPUT', 'path is required for action "attach"');
  const callingChat = (opts && opts.chatId) || chatId;
  const loaded = relPath.startsWith('artifact:')
    ? loadArtifactAttachment(projectDir, callingChat, relPath)
    : await loadImageAttachment(require('../chatWorkingFolder.js').resolveForCall(projectDir, callingChat, opts && opts.workspaceChatId), relPath);
  // Loading bytes yields to concurrent calls and composer saves. Re-read
  // after that await; keep validation, merge, and write synchronous.
  const latest = requireChat(projectDir, chatId);

  if (args.target === 'message') {
    const content = typeof args.content === 'string' ? args.content.slice(0, MAX_DRAFT_CHARS) : '';
    const message = messages.appendMessage(projectDir, chatId, {
      role: 'user',
      content,
      attachments: [loaded.attachment],
      clientId: messages.newClientId('u')
    });
    return ok({
      ok: true,
      chatId,
      target: 'message',
      attached: { name: loaded.attachment.name, mimeType: loaded.mime, bytes: loaded.bytes, relPath: loaded.relPath },
      messageTs: message && message.ts
    });
  }

  const existing = Array.isArray(latest.draftAttachments) ? latest.draftAttachments : [];
  if (existing.length >= MAX_ATTACHMENTS) {
    throw typedError('ETOOLARGE', 'the chat draft already holds ' + MAX_ATTACHMENTS + ' images');
  }
  const next = messages.normalizeAttachments(existing.concat([loaded.attachment]));
  if (next.length === existing.length) {
    throw typedError('ETOOLARGE', 'the image did not fit the chat draft attachment rules');
  }
  const updated = chats.updateChat(projectDir, chatId, { draftAttachments: next });
  return ok({
    ok: true,
    chatId,
    target: 'draft',
    attached: { name: loaded.attachment.name, mimeType: loaded.mime, bytes: loaded.bytes, relPath: loaded.relPath },
    draftAttachments: next.length,
    message: 'The image is in the composer draft. The user sends it; the tool does not start a turn.'
  });
}

// ---- settings area -------------------------------------------------------

// Settings responses go through the same projections the HTTP layer uses, so
// an app-level `apiKey` never reaches the model transcript: `providers` are
// mapped to `connectionForClient` and `models` to `modelForClient`.
function forClient(value, scope = 'app') {
  // Required lazily: server-shared pulls in the whole HTTP handler graph and
  // this module is loaded from the stream loop on every request.
  const shared = require('../server-shared.js');
  return scope === 'project' ? shared.projectForClient(value) : shared.settingsForClient(value);
}

function selectKeys(value, keys) {
  if (!Array.isArray(keys) || !keys.length) return value;
  const out = {};
  for (const key of keys) {
    const name = trimString(key, 128);
    if (!name) continue;
    if (Object.prototype.hasOwnProperty.call(value, name)) out[name] = value[name];
  }
  return out;
}

// permissionKeysTouched(args) -> string[]  PERMISSION_KEYS that an
// update_settings call would write or remove.
function permissionKeysTouched(args) {
  if (!args || typeof args !== 'object') return [];
  const keys = new Set();
  if (args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch)) {
    for (const key of Object.keys(args.patch)) keys.add(key);
  }
  if (Array.isArray(args.unset)) {
    for (const key of args.unset) if (typeof key === 'string') keys.add(key.trim());
  }
  return PERMISSION_KEYS.filter((key) => keys.has(key));
}

function runSettings(args, opts) {
  const projectDir = resolveProjectDir(opts);
  const action = args.action;

  if (action === 'settings_get') {
    const scope = trimString(args.scope, 16) || 'app';
    if (scope === 'project') {
      const value = selectKeys(forClient(settings.getProject(projectDir), 'project'), args.keys);
      return ok({ ok: true, scope: 'project', projectDir, settings: value });
    }
    if (scope !== 'app') throw typedError('EBADINPUT', 'scope must be "app" or "project"');
    const value = selectKeys(forClient(settings.getApp()), args.keys);
    return ok({ ok: true, scope: 'app', settings: value });
  }

  const scope = trimString(args.scope, 16) || 'project';
  if (scope !== 'app' && scope !== 'project') {
    throw typedError('EBADINPUT', 'scope must be "app" or "project"');
  }
  const patch = args.patch ? { ...args.patch } : null;
  const unset = Array.isArray(args.unset) ? args.unset.map((k) => trimString(k, 128)).filter(Boolean) : [];
  if ((!patch || !Object.keys(patch).length) && !unset.length) {
    throw typedError('EBADINPUT', 'settings_update needs a non-empty patch object (and/or an unset list for project scope)');
  }
  if (scope === 'app' && unset.length) throw typedError('EBADINPUT', 'unset is only supported for project scope');
  // The content write path applies the model's rules (src/content/policy.js):
  // only client-visible app keys, no apiKey, hooks only through hook_create,
  // a stored key dropped when its provider's baseUrl changes.
  let r;
  try {
    r = require('../content/service.js').applyPatch({
      scope,
      projectDir: scope === 'project' ? projectDir : undefined,
      patch,
      unset,
      actor: 'tool',
      remote: !!require('../share-gate.js').currentCaller()
    });
  } catch (e) {
    throw typedError(e.code === 'ESHARE_ROUTE' ? 'EBADINPUT' : (e.code || 'EBADINPUT'), e.message);
  }
  if (scope === 'app') {
    return ok({ ok: true, scope: 'app', updated: Object.keys(patch), settings: forClient(r.document), changes: r.changes });
  }
  return ok({
    ok: true,
    scope: 'project',
    projectDir,
    updated: patch ? Object.keys(patch) : [],
    removed: unset,
    settings: forClient(r.document, 'project'),
    changes: r.changes
  });
}

// ---- projects area -------------------------------------------------------

function runProjects(args, opts) {
  resolveProjectDir(opts);
  const list = projects.listProjects();
  return ok({
    ok: true,
    returned: list.length,
    projects: list.map((p) => ({
      id: p.id,
      name: p.name || null,
      path: p.path,
      totalCost: p.totalCost || null
    }))
  });
}

async function runApps(args, opts) {
  const declaredDir = resolveProjectDir(opts);
  const projectDir = require('../instant-mcp-apps.js').projectRoot(declaredDir);
  if (opts.signal?.aborted) throw typedError('EABORTED', 'App creation cancelled');
  const result = { ok: true, ...require('../instant-mcp-apps.js').createApp(projectDir, args, { chatId: opts.chatId, projectDir: declaredDir }) };
  if (result.chatId || result.mode === 'message') return ok(result);
  result.content = [{ type: 'text', text: result.name + (result.updated ? ' was updated in this chat.' : ' is ready in this chat.') }];
  return ok(result);
}

// ---- artifacts area ------------------------------------------------------

// Where a chat's file tool would put `relPath`, refusing a way out of the folder.
function workingFile(projectDir, chatId, relPath, opts) {
  const tags = require('../tags.js');
  const workingDir = require('../chatWorkingFolder.js').resolveForCall(projectDir, chatId, opts && opts.workspaceChatId);
  return tags.toAbsInside(workingDir, tags.toRelPath(workingDir, relPath));
}

// The bytes of a file in the chat's working folder. Text keeps the project's
// hidden-line redaction, so copying a file cannot reveal what reading it hides.
function importedBytes(projectDir, chatId, relPath, opts) {
  const fs = require('fs');
  const tags = require('../tags.js');
  const hide = require('../hideFileContent.js');
  const artifacts = require('../artifacts.js');
  const file = workingFile(projectDir, chatId, relPath, opts);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw typedError('EBADINPUT', 'path must be a file: ' + relPath);
  if (stat.size > artifacts.MAX_ARTIFACT_BYTES) throw typedError('ETOOLARGE', 'An artifact can be at most 16 MiB: ' + relPath);
  const bytes = fs.readFileSync(file);
  if (!tags.isTextBuffer(bytes.subarray(0, 8192))) return bytes;
  const projectRelative = path.relative(projectDir, file).split(path.sep).join('/');
  return Buffer.from(hide.redactText(projectDir, projectRelative, bytes.toString('utf8')).text, 'utf8');
}

function runArtifacts(args, opts) {
  const projectDir = resolveProjectDir(opts);
  const chatId = resolveChatId({}, opts);
  requireChat(projectDir, chatId);
  const artifacts = require('../artifacts.js');
  const action = args.action;
  if (action === 'artifact_list') {
    const list = artifacts.list(projectDir, chatId);
    return ok({ ok: true, chatId, returned: list.length, artifacts: list });
  }
  if (action === 'artifact_read') {
    const current = artifacts.get(projectDir, chatId, args.name);
    if (current.kind === 'image') {
      const files = require('./files.js');
      files.assertImageFits(current.size, opts && opts.appSettings);
      const image = files.imageResult(current.link, artifacts.readBytes(projectDir, chatId, current.name).bytes, current.mimeType);
      return ok({ ok: true, artifact: current, ...image }, JSON.stringify({ ok: true, artifact: current, note: image.note }, null, 2));
    }
    const read = artifacts.readText(projectDir, chatId, args.name, { offset: args.offset, limit: args.limit });
    return ok({ ok: true, artifact: read.artifact, text: read.text, totalChars: read.totalChars, nextOffset: read.nextOffset });
  }
  if (action === 'artifact_delete') {
    return ok({ ok: true, chatId, removedArtifact: artifacts.remove(projectDir, chatId, args.name) });
  }
  if (action === 'artifact_export') {
    const fs = require('fs');
    const relPath = trimString(args.path, 4096);
    if (!relPath) throw typedError('EBADINPUT', 'path is required');
    const { artifact, bytes } = artifacts.readBytes(projectDir, chatId, args.name);
    const file = workingFile(projectDir, chatId, relPath, opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // `wx`: a copy never replaces a file that is already there.
    try { fs.writeFileSync(file, bytes, { flag: 'wx' }); }
    catch (e) {
      if (e.code === 'EEXIST') throw typedError('EEXIST', 'A file already exists at ' + relPath + '; choose another path');
      throw e;
    }
    return ok({ ok: true, chatId, artifact, path: relPath, absolutePath: file, bytes: bytes.length });
  }
  const hasContent = typeof args.content === 'string';
  const hasPath = typeof args.path === 'string' && !!args.path.trim();
  if (hasContent === hasPath) throw typedError('EBADINPUT', 'Provide exactly one of content or path');
  const data = hasPath ? importedBytes(projectDir, chatId, args.path.trim(), opts) : args.content;
  const saved = artifacts.save(projectDir, chatId, args.name, data, { description: args.description, createdBy: 'agent' });
  return ok({ ok: true, chatId, created: saved.created, artifact: saved.artifact });
}

// ---- Dispatcher ----------------------------------------------------------

const HANDLERS = {
  chats: runChats,
  attachments: runAttachments,
  settings: (args, opts) => runSettings(args, opts),
  apps: runApps,
  projects: runProjects,
  artifacts: runArtifacts
};

// Providers do not all enforce JSON schemas. Validate the published shape
// here too, before any action can mutate app state.
function validateArgs(args, parameters = PARAMETERS) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw typedError('EBADINPUT', 'arguments must be an object');
  }
  const properties = parameters.properties;
  for (const key of parameters.required || []) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) throw typedError('EBADINPUT', key + ' is required');
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) throw typedError('EBADINPUT', 'unknown argument: ' + key);
    const schema = properties[key];
    // A `type` may be a list (e.g. ['string','boolean','null']), the JSON
    // Schema union the `directory` argument uses.
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = (type) => type === 'array' ? Array.isArray(value) && value.every((item) => typeof item === schema.items.type)
    : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : type === 'integer' ? Number.isSafeInteger(value)
    : type === 'null' ? value === null
    : typeof value === type && (type !== 'number' || Number.isFinite(value));
    const valid = types.some(matches);
    if (!valid) throw typedError('EBADINPUT', key + ' must be of type ' + types.join(' or '));
    if (schema.minimum !== undefined && value < schema.minimum) throw typedError('EBADINPUT', key + ' must be at least ' + schema.minimum);
    if (schema.maximum !== undefined && value > schema.maximum) throw typedError('EBADINPUT', key + ' must be at most ' + schema.maximum);
    if (schema.enum && !schema.enum.includes(value)) throw typedError('EBADINPUT', 'unknown ' + key + ': ' + value);
  }
}

async function runMouaif(args, opts) {
  try { validateArgs(args); }
  catch (e) { return fail(e.code || 'EBADINPUT', e.message); }
  const action = args.action;
  if (!action) return fail('EBADINPUT', 'action is required');
  const area = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  if (!area) {
    return fail('EBADINPUT', 'unknown action "' + action + '" — one of: ' + ACTION_NAMES.join(', '));
  }
  const handler = HANDLERS[area];
  if (!handler) return fail('EUNKNOWN_TOOL', 'no handler for area ' + area);
  try {
    resolveProjectDir(opts);
    return await handler(args, opts);
  } catch (e) {
    const code = (e && e.code) || 'EMOUAIF';
    const result = { ok: false, code, message: (e && e.message) || String(e) };
    if (e && e.path) result.path = e.path;
    return { ok: false, content: JSON.stringify(result), result };
  }
}

module.exports = {
  ACTIONS,
  AREAS,
  GROUPS,
  ACTION_NAMES,
  SPECS,
  TOOL_NAMES,
  PERMISSION_KEYS,
  permissionKeysTouched,
  runAppTool,
  runMouaif
};
