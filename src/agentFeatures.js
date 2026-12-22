'use strict';

// Agent features — dynamic system context that tells the model which
// mouaif features are enabled/disabled for the current project and
// chat session. The model receives a terse summary injected into the
// upstream message array. A companion tool (`list_features`) lets the
// model query the full structured feature state at any time, which is
// especially useful in `very-small` prompt mode.
//
// Public surface:
//   buildFeatureSummary({ chat, projectDir, project, authz, mcpServers })
//     -> string (system-message content) | null
//   LIST_FEATURES_SPEC                : tool spec for the list_features tool
//   dispatchListFeatures(...)         : execute the tool call

const path = require('path');

const TOOL_NAME = 'list_features';

const LIST_FEATURES_SPEC = {
  type: 'function',
  function: {
    name: TOOL_NAME,
    description: 'Report what this chat can use right now, as JSON: each native tool and family with its effective permission (allow/ask/off), selection, allowlist and timeouts; MCP servers with status and tools; agent files, project agents, file tagging, trace and prompt-size profile.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  }
};

// artifactsNote(projectDir, chatId) -> string ('' for an empty store)
//
// Names what this chat holds, so the agent knows without a tool call. It
// travels with a user message, and only when it changed
// (src/server-handlers-chats.js): inside the system prompt, every new artifact
// invalidated the provider's prompt cache for the whole chat.
function artifactsNote(projectDir, chatId) {
  try {
    const held = chatId ? require('./artifacts.js').list(projectDir, chatId) : [];
    if (!held.length) return '';
    const names = held.slice(0, 20).map((item) => item.name).join(', ');
    return '[artifacts] ' + held.length + ' in this chat: ' + names + (held.length > 20 ? ', …' : '') + ' — use read_artifact or save_artifact';
  } catch { return ''; }
}

// buildFeatureSummary({ chat, projectDir, project, authz, mcpServers })
//
// Compose a short system message describing which features are
// available, enabled, and authorized. Returns null when no features
// are relevant (to avoid injecting an empty message).
function buildFeatureSummary(opts) {
  const { chat, projectDir, project, authz, mcpServers } = opts || {};
  const lines = [];
  const feat = [];
  const enabledTools = chat && Array.isArray(chat.tools)
    ? new Set(chat.tools.map((n) => String(n)))
    : null;
  const isToolSelected = (name) => !enabledTools || enabledTools.has(name);

  // --- Built-in tools ---
  // shell
  if (authz && authz.tools && authz.tools.shell) {
    const s = authz.tools.shell;
    if (s.mode !== 'off' && isToolSelected('shell')) {
      feat.push('[shell](off|ask|allow) → ' + s.mode + (s.mode === 'allowlist' ? ' (' + (Array.isArray(s.allowlist) ? s.allowlist.length : 0) + ' patterns)' : ''));
      // Let the model know which shell dialect runs its commands
      // (cmd.exe vs a POSIX sh) so it picks the right syntax.
      try {
        const shellMod = require('./tools/shell.js');
        if (typeof shellMod.shellDialectHint === 'function') {
          feat.push('[shell] ' + shellMod.shellDialectHint());
        }
      } catch { /* label is best-effort */ }
    }
  }
  // Subagent is now a multi-tool family, printed by summaryLines below.
  // report_progress, ask_user, the task tool and web preview no longer have
  // lines of their own: all four are Chats leaves now
  // (frontend/src/toolGroups.js), so the family line below already names them
  // — with the same row labels the user sees. `report_progress` is still
  // answered without an approval card; only its row moved.
  // file tools
  if (authz && authz.tools && authz.tools.file) {
    const s = authz.tools.file;
    let fileLeaves = ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'group_read', 'group_edit'];
    try {
      fileLeaves = [...require('./tools/files.js').FILE_TOOL_NAMES];
    } catch { /* fallback list */ }
    const activeFiles = fileLeaves.filter((name) =>
      !(authz.tools[name] && authz.tools[name].mode === 'off') && isToolSelected(name)
    );
    if (s.mode !== 'off' && activeFiles.length > 0) {
      const base = '[file tools](off|ask|allow) → ' + s.mode + (s.mode === 'allowlist' ? ' (' + (Array.isArray(s.allowlist) ? s.allowlist.length : 0) + ' patterns)' : '');
      feat.push(activeFiles.length < fileLeaves.length ? base + ' — ' + activeFiles.join(', ') : base);
    }
  }
  // Multi-tool families (Chats, mouaif), one line per family gate (the
  // groups are defined in frontend/src/toolGroups.js and mirrored to
  // frontend/build/toolGroups.json, so the summary names match the tree rows
  // a user sees). The catalog is the same one GET /api/tools/list serves.
  // The file family keeps its own line above.
  let nativeCatalog = [];
  try {
    const { listNativeTools } = require('./server-handlers-tools.js');
    nativeCatalog = listNativeTools();
  } catch { /* catalog unavailable; the group lines are skipped */ }
  for (const line of require('./toolGroups.js').summaryLines(nativeCatalog, authz && authz.tools, new Set(['file']), enabledTools)) feat.push(line);

  // `restart_app` no longer has a line of its own: it is a leaf of the
  // `mouaif` family (frontend/src/toolGroups.js), so the family line above
  // already names it — with the same row label the user sees.

// --- MCP servers ---
if (Array.isArray(mcpServers) && mcpServers.length) {

    // NOTE: the MCP line deliberately carries ONLY the configured server
    // count — never the live running/stopped status. The feature summary
    // rides inside the cached system block of Anthropic prompt caching;
    // a status flip (on-demand start, error, restart) mid-conversation
    // would change that block and invalidate the entire warm cache for
    // the rest of the chat. The model can query live status via
    // list_features / the MCP tools if it actually needs it.
    feat.push('[MCP] ' + mcpServers.length + ' configured');
  }

  // --- Agent files ---
  // Resolve whether agent files are enabled (per-chat -> project -> profile default)
  let agentFilesEnabled = false;
  try {
    const agentFiles = require('./agentFiles.js');
    agentFilesEnabled = agentFiles.resolveEnabled({ chat, projectDir });
  } catch { /* safe default */ }
  if (agentFilesEnabled) {
    feat.push('[agent files] enabled — AGENTS.md / CLAUDE.md / .github/copilot-instructions.md');
  }

  // --- Project agents (subagent delegation targets) ---
  try {
    const agents = require('./agents.js');
    const list = agents.list(projectDir);
    const launch = require('./toolGroups.js').summaryLine('subagent', nativeCatalog, authz && authz.tools, ['subagent']);
    if (list.length && launch && isToolSelected('subagent')) {
      feat.push('[agents] ' + list.length + ' available — subagent delegation targets');
    }
  } catch { /* safe default */ }

  // --- File tagging ---
  // Tagged files are always injected when the project has tag entries.
  // We check if any tags are configured.
  let tagsExist = false;
  try {
    const tags = require('./tags.js');
    const tagList = tags.getTags(projectDir);
    tagsExist = tagList && typeof tagList === 'object' && Object.keys(tagList).length > 0;
  } catch { /* safe default */ }
  if (tagsExist) {
    feat.push('[file tagging] active — tags found in project');
  }

  // --- Trace ---
  const traceOn = chat && chat.trace === true;
  if (traceOn) {
    feat.push('[trace] on — events written to .mouaif/traces/');
  }

  // --- Prompt profile ---
  let profileId = 'average';
  try {
    const promptProfiles = require('./promptProfiles.js');
    const profile = promptProfiles.resolveProfile({ chat, projectDir });
    if (profile && profile.id) profileId = profile.id;
  } catch { /* safe default */ }
  feat.push('[prompt profile] ' + profileId);

  if (!feat.length) return null;

  lines.push('This mouaif project has these features:');
  lines.push('');
  for (const f of feat) lines.push('- ' + f);
  const listFeaturesMode = authz && authz.tools && authz.tools.list_features && authz.tools.list_features.mode;
  const mouaifMode = authz && authz.tools && authz.tools.mouaif && authz.tools.mouaif.mode;
  if (listFeaturesMode !== 'off' && mouaifMode !== 'off' && isToolSelected('list_features')) {
    lines.push('');
    lines.push('You also have a `list_features` tool available — call it to get the complete structured feature state with every detail.');
  }

  return lines.join('\n');
}

// dispatchListFeatures(args, opts)
//
// Handler for the `list_features` tool call. Returns the full structured
// feature state as a JSON object so the model can inspect details.
async function dispatchListFeatures(args, opts) {
  const chatId = opts && opts.chatId;
  const projectDir = opts && opts.projectDir;
  // Load the chat record to inspect trace, agentFiles, promptSize, etc.
  let chat = opts && opts.chat;
  if (!chat && projectDir && chatId) {
    try {
      const chats = require('./chats.js');
      chat = chats.getChat(projectDir, chatId);
    } catch { /* safe default */ }
  }
  const result = { ok: true, content: '', result: null };

  const state = {};
  const enabledTools = chat && Array.isArray(chat.tools)
    ? new Set(chat.tools.map((n) => String(n)))
    : null;
  if (enabledTools) state.enabledTools = Array.from(enabledTools);

  // Built-in tool authorization
  try {
    const authz = require('./tools/authorization.js');
    const authState = authz.getAuthorization(projectDir, chatId);
    const tools = (authState && authState.tools) || {};
    state.tools = {};
    // Every gate plus every family leaf (file operations, chat and app
    // functions), so a per-leaf override is visible next to its gate.
    for (const name of [...authz.NATIVE_TOOLS, ...authz.FAMILY_TOOLS]) {
      const cfg = tools[name] || { mode: 'ask' };
      const isFamilyKey = authz.TOOL_FAMILIES && Object.prototype.hasOwnProperty.call(authz.TOOL_FAMILIES, name);
      const selected = !enabledTools || (isFamilyKey
        ? authz.TOOL_FAMILIES[name].some((leaf) => enabledTools.has(leaf))
        : enabledTools.has(name));
      state.tools[name] = {
        mode: cfg.mode || 'ask',
        selected,
        allowlist: cfg.allowlist || [],
        defaultTimeoutMs: cfg.defaultTimeoutMs,
        maxTimeoutMs: cfg.maxTimeoutMs
      };
    }
    // Surface the interpreter the shell tool runs under, so the model
    // can pick the right syntax from the structured state too.
    try {
      const shellMod = require('./tools/shell.js');
      const hint = typeof shellMod.shellDialectHint === 'function' ? shellMod.shellDialectHint() : '';
      if (hint) {
        state.tools.shell = Object.assign({}, state.tools.shell, {
          dialect: hint,
          exe: process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/sh')
        });
      }
    } catch { /* shell module unavailable; keep auth state only */ }
  } catch (e) {
    state.tools = { _error: e.message };
  }

  // MCP servers
  try {
    const mcpMod = require('./mcp.js');
    const serverList = typeof mcpMod.listServers === 'function' ? mcpMod.listServers(projectDir) : [];
    if (Array.isArray(serverList)) {
      state.mcp = [];
      for (const s of serverList) {
        const entry = { name: s.name, slug: s.slug, status: s.status, tools: s.tools || [] };
        if (s.authorization) entry.authorization = s.authorization;
        state.mcp.push(entry);
      }
    }
  } catch (e) {
    state.mcp = { _error: e.message };
  }

  // Agent files
  try {
    const agentFiles = require('./agentFiles.js');
    state.agentFiles = {
      enabled: agentFiles.resolveEnabled({ chat, projectDir }),
      fileNames: agentFiles.resolveFileNames({ chat, projectDir }),
      discovered: agentFiles.discover(projectDir).map(f => ({ name: f.name, size: f.size }))
    };
  } catch (e) {
    state.agentFiles = { _error: e.message };
  }

  // Project agents (subagent delegation targets)
  try {
    const agents = require('./agents.js');
    state.agents = {
      discovered: agents.list(projectDir).map(a => ({ name: a.name }))
    };
  } catch (e) {
    state.agents = { _error: e.message };
  }

  // File tagging
  try {
    const tags = require('./tags.js');
    const tagList = tags.getTags(projectDir);
    state.fileTagging = {
      active: tagList && typeof tagList === 'object' && Object.keys(tagList).length > 0,
      count: tagList && typeof tagList === 'object' ? Object.keys(tagList).length : 0
    };
  } catch (e) {
    state.fileTagging = { _error: e.message };
  }

  // Trace
  state.trace = chat && chat.trace === true;

  // Prompt profile
  try {
    const promptProfiles = require('./promptProfiles.js');
    const profile = promptProfiles.resolveProfile({ chat, projectDir });
    state.promptProfile = profile ? { id: profile.id, label: profile.label } : null;
  } catch (e) {
    state.promptProfile = null;
  }

  result.content = JSON.stringify(state, null, 2);
  result.result = state;
  return result;
}

module.exports = {
  TOOL_NAME,
  LIST_FEATURES_SPEC,
  buildFeatureSummary,
  artifactsNote,
  dispatchListFeatures
};
