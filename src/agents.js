'use strict';

// Project agents — named personas stored in <projectDir>/.mouaif.json
// under `agents`. An agent is used exclusively as a delegation target
// for the native `subagent` tool: when the model calls
// subagent({ task, agent: "<name>" }), the nested call's system
// message is the agent's instructions, optionally restricted to the
// agent's tool allowlist.
//
// Each agent = { name, content, tools?, toolModes?, modelId?, providerId?, thinkingLevel?,
//                maxNesting?, maxRuns?, createdAt, updatedAt }
//   maxRuns: optional limit on the subagents this agent starts, at every
//            level below it: runs in total (≥ 1). Absent = only its ancestors'.
//   maxNesting: optional integer ≥ 0, how many levels of subagents this agent
//            may start below itself (0 = it cannot delegate). Absent = the
//            launching parent's budget (subagentLimits.maxDepth at the root).
//   name:    user-defined, unique per project, immutable. Matches
//            NAME_RE. This is the value the subagent `agent` argument
//            is matched against.
//   content: the persona instructions. Injected as the nested call's
//            system message. Capped at MAX_BYTES on write.
//   tools:   optional array of tool names the nested call may use.
//            Absent/empty = inherit the parent's full tool surface.
//   modelId: optional model id the nested call runs on. It may be a
//            project model or a live-catalog model when providerId is set.
//            Absent/empty = chat subagent default, then resolved project
//            subagent default, then the chat's model and provider.
//   providerId: provider connection for the pinned model. Required for a
//            live-catalog model; inferred for legacy project-model pins.
//   thinkingLevel: optional reasoning-effort override for the nested
//            call (same values as the chat's thinking dropdown).
//            Absent/empty = inherit the chat's thinking level.
//
// Agents are NOT chat personas — a chat-level persona is what custom
// prompts are for. Nothing in the stream path, chat record, or project
// record references an agent.
//
// Storage migration: the legacy `agentPresets` key (entries carried
// extra fields like title/modelId/promptSize) is read as a fallback
// for one release; only { id->name, content, tools } survive.

const settings = require('./settings.js');
const collection = require('./content/collection.js');
const registry = require('./registry/index.js');

const MAX_BYTES = 64 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Default subagent — the persona used when `subagent` is called without an
// `agent` argument. Stored in .mouaif.json under `defaultAgent` with the
// same optional fields as a named agent minus the name. `DEFAULT_NAME` can
// never collide with a user agent: NAME_RE rejects a leading underscore.
const DEFAULT_NAME = '_default';
const DEFAULT_CONTENT = 'You are a focused subagent. Answer only the delegated task. Be concise. You may use the available project tools and MCP tools when they help; authorization prompts are handled by the parent chat.';

function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

function capContent(content) {
  let text = typeof content === 'string' ? content : '';
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
    // Trim to the byte cap on a char boundary, then note the cut.
    let buf = Buffer.from(text, 'utf8').subarray(0, MAX_BYTES);
    text = buf.toString('utf8');
    text += '\n\n[... truncated at ' + MAX_BYTES + ' bytes ...]';
  }
  return text;
}

// Per-agent subagent limits and their minimums (no maximum). maxNesting:
// levels below the agent (0 = it cannot delegate).
const AGENT_LIMITS = Object.freeze({
  maxNesting: Object.freeze({ min: 0 }),
  maxRuns: Object.freeze({ min: 1 })
});
const LIMIT_KEYS = Object.keys(AGENT_LIMITS);
function limitOf(key, v) {
  const r = AGENT_LIMITS[key];
  return Number.isInteger(v) && v >= r.min ? v : undefined;
}
// checkLimits(patch) throws EBADINPUT for a limit that is set (not null/'')
// and out of range, so a write never silently drops it.
function checkLimits(patch) {
  for (const key of LIMIT_KEYS) {
    if (!patch || !Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const v = patch[key];
    if (v === null || v === '' || v === undefined || limitOf(key, v) !== undefined) continue;
    const error = new Error(key + ' must be a whole number of at least ' + AGENT_LIMITS[key].min);
    error.code = 'EBADINPUT';
    throw error;
  }
}
// limitsPatch(current, patch) -> the three limits after `patch` (null/'' clears).
function limitsPatch(current, patch) {
  const out = {};
  for (const key of LIMIT_KEYS) {
    out[key] = patch && Object.prototype.hasOwnProperty.call(patch, key) ? limitOf(key, patch[key]) : current[key];
  }
  return out;
}

// A sparse map, replaced as a unit. Unset entries follow the parent. Only
// project agents can supply overrides, never an extension or a launch argument.
function toolModesOf(value, strict = false) {
  if (value == null) return undefined;
  const modes = {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    if (strict) throw Object.assign(new Error('toolModes must be an object'), { code: 'EBADINPUT' });
    return undefined;
  }
  for (const [tool, mode] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(tool) || !['off', 'ask', 'allow', 'inherit'].includes(mode)
      || (tool === 'ask_user' && mode === 'allow')) {
      if (strict) throw Object.assign(new Error('Invalid tool mode for ' + tool), { code: 'EBADINPUT' });
      continue;
    }
    if (mode !== 'inherit') modes[tool] = mode;
  }
  return Object.keys(modes).length ? modes : undefined;
}

// Only these additional per-agent fields have a requestPreferences reader.
// Validate the envelope here and re-check model capabilities at dispatch.
const optionKeys = ['temperature', 'verbosity', 'summary'];
function agentOptions(raw, strict = false) {
  const { verbosity, summaries, valid } = require('./model-fields');
  const result = {};
  for (const field of [
    { key: 'temperature', type: 'number', min: 0, max: 2, step: 0.01 },
    { key: 'verbosity', type: 'enum', values: verbosity },
    { key: 'summary', type: 'enum', values: summaries }
  ]) {
    const value = raw[field.key];
    if (value == null || value === '') continue;
    if (valid(field, value)) result[field.key] = value;
    else if (strict) throw Object.assign(new Error('Invalid agent ' + field.key), { code: 'EBADINPUT' });
  }
  return result;
}

function normalizeAgent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  // Accept legacy { id, title, content, tools } entries: id becomes
  // the name, everything else is dropped.
  const name = typeof raw.name === 'string' && raw.name ? raw.name
    : (typeof raw.id === 'string' && raw.id ? raw.id : null);
  if (!name || !isValidName(name)) return null;
  const tools = Array.isArray(raw.tools)
    ? raw.tools.map(String).map((s) => s.trim()).filter(Boolean)
    : undefined;
  const modelId = typeof raw.modelId === 'string' && raw.modelId.trim() ? raw.modelId.trim() : undefined;
  const providerId = typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : undefined;
  const thinkingLevel = typeof raw.thinkingLevel === 'string' && raw.thinkingLevel.trim() ? raw.thinkingLevel.trim() : undefined;
  return {
    name,
    content: capContent(raw.content),
    tools: tools && tools.length ? tools : undefined,
    toolModes: toolModesOf(raw.toolModes),
    modelId,
    providerId,
    thinkingLevel,
    ...agentOptions(raw),
    ...limitsPatch({}, raw),
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || raw.createdAt || new Date().toISOString()
  };
}

// Resolve an agent's project or live-catalog model pin. A provider-qualified
// pin can be hydrated from its app-level connection even when the model is
// not duplicated in project settings; legacy unqualified pins stay strict.
function resolveModel(projectDir, agent) {
  const modelId = agent && typeof agent.modelId === 'string' ? agent.modelId.trim() : '';
  if (!modelId) return null;
  const providerId = agent && typeof agent.providerId === 'string' ? agent.providerId.trim() : '';
  const resolved = settings.getResolved(projectDir || null);
  const models = Array.isArray(resolved.models) ? resolved.models : [];
  const m = models.find((x) => x && x.id === modelId && (!providerId || x.provider === providerId));
  if (m) return m;
  // A provider-qualified pin may come from the live catalog rather than
  // the project's saved models. The dispatcher hydrates this identity
  // record with the app-level provider connection.
  if (providerId) return { id: modelId, provider: providerId };
  const error = new Error('Agent "' + (agent.name || '?') + '" references unknown model "' + modelId + '"');
  error.code = 'EUNKNOWN_MODEL';
  throw error;
}

// Resolve only the winning identity: a stale lower-priority pin must not
// prevent an explicit approval choice. Named agents never inherit defaultAgent.
// Order: approval override → `requested` (providerId/modelId the calling
// model passed in the subagent call) → agent pin → chat default → project
// default → the launching call's model.
function resolveSubagentModel({ projectDir, agent, chat, project, override, requested, model }) {
  const identity = (value, source) => {
    if (!value || !value.modelId) return null;
    if (!value.providerId) {
      const error = new Error(source + ' must set providerId and modelId');
      error.code = 'EBADINPUT';
      throw error;
    }
    return { model: resolveModel(projectDir, value), source };
  };
  if (override) {
    if (!override.modelId || !override.providerId) {
      const error = new Error('Model override must set providerId and modelId');
      error.code = 'EBADINPUT';
      throw error;
    }
    return identity(override, 'approval');
  }
  if (requested && (requested.modelId || requested.providerId)) {
    if (!requested.modelId || !requested.providerId) {
      const error = new Error('subagent call must set both providerId and modelId (use search_models to find them)');
      error.code = 'EBADINPUT';
      throw error;
    }
    return identity(requested, 'call');
  }
  if (agent && agent.modelId) return { model: resolveModel(projectDir, agent), source: 'agent' };
  for (const [value, source] of [[chat, 'chat default'], [project, 'project default']]) {
    const resolved = identity(value && { modelId: value.subagentModelId, providerId: value.subagentProviderId }, source);
    if (resolved) return resolved;
  }
  return { model, source: 'chat model' };
}

// subagentModelForCall(projectDir, chatId, agentName, model, override, { nested, requested })
//
// `model` is the model of the call that launches the subagent. `requested` is
// the { providerId, modelId } the calling model put in the subagent call, if
// any. `nested` marks a launch made by a subagent (recursive delegation): with
// no approval override, no requested model and no named agent it runs on the
// launching parent's model
// (source 'parent model'), so the default subagent's pin and the chat/project
// subagent defaults, which the user set for the root's delegations, cannot
// switch models further down the tree. A named agent's pin still resolves
// here, as does a requested model; the caller refuses either when it differs
// from the parent's model.
function subagentModelForCall(projectDir, chatId, agentName, model, override, { nested = false, requested = null } = {}) {
  const agent = agentName ? get(projectDir, agentName) : getDefault(projectDir);
  if (agentName && !agent) {
    const error = new Error('Unknown agent "' + agentName + '"');
    error.code = 'EUNKNOWN_AGENT';
    throw error;
  }
  const asked = requested && (requested.modelId || requested.providerId) ? requested : null;
  if (nested && !override && !agentName && !asked) return { model, source: 'parent model' };
  return resolveSubagentModel({ projectDir, agent,
    chat: chatId ? require('./chats.js').getChat(projectDir, chatId) : null,
    project: settings.getResolved(projectDir || null), override, requested: asked, model });
}

function readRawList(project) {
  if (!project || typeof project !== 'object') return [];
  if (Array.isArray(project.agents)) return project.agents;
  // One-release fallback for the legacy key.
  if (Array.isArray(project.agentPresets)) return project.agentPresets.map((a) => ({ ...a, toolModes: undefined }));
  return [];
}

function listProjectAgents(projectDir) {
  if (!projectDir) return [];
  const project = settings.getProject(projectDir);
  return readRawList(project).map(normalizeAgent).filter(Boolean);
}

registry.agents.registerSource('extensions', registry.PRIORITIES.extension, ({ projectDir } = {}) => {
  try {
    return require('./extensions.js').runtimeAgents(projectDir).map((a) => {
      const normalized = normalizeAgent({ ...a, toolModes: undefined });
      return normalized ? Object.assign(normalized, { extension: a.extension, scope: 'extension' }) : null;
    }).filter(Boolean);
  } catch { return []; }
});

registry.agents.registerSource('project', registry.PRIORITIES.project, ({ projectDir } = {}) => listProjectAgents(projectDir));

function list(projectDir) {
  if (!projectDir) return [];
  return registry.agents.list({ projectDir });
}

function get(projectDir, name) {
  if (!isValidName(name)) return null;
  return list(projectDir).find((a) => a.name === name) || null;
}

// One write through the shared collection code, which also drops the legacy
// key once the new one is written.
function writeList(projectDir, agents) {
  return collection.replace('agents', 'project', projectDir, agents, { unset: ['agentPresets'] });
}

function create(projectDir, opts) {
  checkLimits(opts);
  const name = opts && typeof opts.name === 'string' ? opts.name.trim() : '';
  if (!isValidName(name)) {
    const error = new Error('Agent name is required and must match ' + NAME_RE);
    error.code = 'EBADINPUT';
    throw error;
  }
  const content = opts && typeof opts.content === 'string' ? opts.content : '';
  const agents = listProjectAgents(projectDir);
  if (agents.some((a) => a.name === name)) {
    const error = new Error('Agent "' + name + '" already exists');
    error.code = 'EBADINPUT';
    throw error;
  }
  const now = new Date().toISOString();
  const agent = normalizeAgent({
    name,
    content,
    tools: Array.isArray(opts.tools) ? opts.tools : undefined,
    toolModes: toolModesOf(opts.toolModes, true),
    modelId: typeof opts.modelId === 'string' ? opts.modelId : undefined,
    providerId: typeof opts.providerId === 'string' ? opts.providerId : undefined,
    thinkingLevel: typeof opts.thinkingLevel === 'string' ? opts.thinkingLevel : undefined,
    ...agentOptions(opts, true),
    ...limitsPatch({}, opts),
    createdAt: now,
    updatedAt: now
  });
  agents.push(agent);
  writeList(projectDir, agents);
  return agent;
}

function update(projectDir, name, patch) {
  checkLimits(patch);
  if (!isValidName(name)) return null;
  const agents = listProjectAgents(projectDir);
  const idx = agents.findIndex((a) => a.name === name);
  if (idx < 0) return null;
  const current = agents[idx];
  // Name is now mutable. Validate and check duplicates (excluding self).
  let newName = current.name;
  if (Object.prototype.hasOwnProperty.call(patch || {}, 'name')) {
    const candidate = typeof patch.name === 'string' ? patch.name.trim() : '';
    if (!candidate) {
      const error = new Error('Agent name must match ' + NAME_RE);
      error.code = 'EBADINPUT';
      throw error;
    }
    if (!isValidName(candidate)) {
      const error = new Error('Agent name must match ' + NAME_RE);
      error.code = 'EBADINPUT';
      throw error;
    }
    if (candidate !== current.name && agents.some((a) => a.name === candidate)) {
      const error = new Error('Agent "' + candidate + '" already exists');
      error.code = 'EBADINPUT';
      throw error;
    }
    newName = candidate;
  }
  const merged = {
    name: newName,
    content: Object.prototype.hasOwnProperty.call(patch || {}, 'content')
      ? capContent(patch.content)
      : current.content,
    tools: Object.prototype.hasOwnProperty.call(patch || {}, 'tools')
      ? (Array.isArray(patch.tools)
          ? patch.tools.map(String).map((s) => s.trim()).filter(Boolean)
          : undefined)
      : current.tools,
    toolModes: Object.prototype.hasOwnProperty.call(patch || {}, 'toolModes')
    ? toolModesOf(patch.toolModes, true) : current.toolModes,
    modelId: Object.prototype.hasOwnProperty.call(patch || {}, 'modelId')
      ? (typeof patch.modelId === 'string' && patch.modelId.trim() ? patch.modelId.trim() : undefined)
      : current.modelId,
    providerId: Object.prototype.hasOwnProperty.call(patch || {}, 'providerId')
      ? (typeof patch.providerId === 'string' && patch.providerId.trim() ? patch.providerId.trim() : undefined)
      : (Object.prototype.hasOwnProperty.call(patch || {}, 'modelId') && !patch.modelId ? undefined : current.providerId),
    thinkingLevel: Object.prototype.hasOwnProperty.call(patch || {}, 'thinkingLevel')
      ? (typeof patch.thinkingLevel === 'string' && patch.thinkingLevel.trim() ? patch.thinkingLevel.trim() : undefined)
      : current.thinkingLevel,
    ...agentOptions({ ...current, ...patch }, true),
    ...limitsPatch(current, patch),
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString()
  };
  if (merged.tools && !merged.tools.length) merged.tools = undefined;
  agents[idx] = merged;
  writeList(projectDir, agents);
  return merged;
}

// Default subagent config. `content` is '' when the built-in persona is
// used; `effectiveContent` is what the nested call actually receives.
function getDefault(projectDir) {
  const project = projectDir ? settings.getProject(projectDir) : null;
  const raw = project && project.defaultAgent && typeof project.defaultAgent === 'object' ? project.defaultAgent : {};
  const normalized = normalizeAgent(Object.assign({}, raw, { name: 'default' }));
  const content = normalized.content.trim() ? normalized.content : '';
  return {
    name: DEFAULT_NAME,
    isDefault: true,
    content,
    effectiveContent: content || DEFAULT_CONTENT,
    builtinContent: DEFAULT_CONTENT,
    tools: normalized.tools,
    toolModes: normalized.toolModes,
    modelId: normalized.modelId,
    providerId: normalized.providerId,
    thinkingLevel: normalized.thinkingLevel,
    ...agentOptions(normalized),
    maxNesting: normalized.maxNesting,
    maxRuns: normalized.maxRuns,
    updatedAt: raw.updatedAt || undefined
  };
}

function updateDefault(projectDir, patch) {
  checkLimits(patch);
  const current = getDefault(projectDir);
  const has = (k) => Object.prototype.hasOwnProperty.call(patch || {}, k);
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const next = {
    content: has('content') ? capContent(patch.content) : current.content,
    tools: has('tools')
      ? (Array.isArray(patch.tools) ? patch.tools.map(String).map((s) => s.trim()).filter(Boolean) : undefined)
      : current.tools,
    toolModes: has('toolModes') ? toolModesOf(patch.toolModes, true) : current.toolModes,
    modelId: has('modelId') ? str(patch.modelId) : current.modelId,
    providerId: has('providerId') ? str(patch.providerId)
      : (has('modelId') && !patch.modelId ? undefined : current.providerId),
    thinkingLevel: has('thinkingLevel') ? str(patch.thinkingLevel) : current.thinkingLevel,
    ...agentOptions({ ...current, ...patch }, true),
    ...limitsPatch(current, patch)
  };
  if (next.tools && !next.tools.length) next.tools = undefined;
  const stored = { updatedAt: new Date().toISOString() };
  if (next.content && next.content.trim()) stored.content = next.content;
  for (const k of ['tools', 'toolModes', 'modelId', 'providerId', 'thinkingLevel', ...optionKeys, ...LIMIT_KEYS]) {
    if (next[k] !== undefined) stored[k] = next[k];
  }
  // Everything back to built-in: drop the key so .mouaif.json stays clean.
  if (Object.keys(stored).length === 1) settings.unsetProjectKeys(projectDir, ['defaultAgent']);
  else settings.setProject(projectDir, { defaultAgent: stored });
  return getDefault(projectDir);
}

function remove(projectDir, name) {
  if (!isValidName(name)) return false;
  const agents = listProjectAgents(projectDir);
  const idx = agents.findIndex((a) => a.name === name);
  if (idx < 0) return false;
  agents.splice(idx, 1);
  writeList(projectDir, agents);
  return true;
}

module.exports = {
  MAX_BYTES,
  AGENT_LIMITS,
  NAME_RE,
  DEFAULT_NAME,
  DEFAULT_CONTENT,
  getDefault,
  updateDefault,
  isValidName,
  list,
  get,
  create,
  update,
  remove,
  resolveModel,
  resolveSubagentModel,
  subagentModelForCall
};
