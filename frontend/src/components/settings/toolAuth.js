// Per-project tool authorization helpers.
// Shared by the project settings page and the chat view's tools card.

import { h } from 'preact';
import { toolPermission } from '../../toolGroups.js';
import { fetchJson } from '../../api.js';

// The ONE per-tool authorization control (Off / Ask / Allow, or
// Off / Ask for binary tools). Every surface that shows a tool's
// permission mode renders this component — the chat tools card, the
// composer tool popup, and project settings — so no single tool can
// drift from the others. `subagent` is not special-cased anywhere:
// it is one entry in the same loop as `shell`, `file`, MCP, …
//
// Props:
//   tool        — authorization key ('shell' | 'subagent' | 'file' | …).
//                 Used for the radio group name so each row is its own
//                 group.
//   name        — aria-label / readable label; defaults to `tool`.
//   mode        — allowlist displays as Ask. Agent rows can also inherit;
//                 a mixed group has no selected radio until the user picks.
//   allowlist   — current patterns, preserved across mode changes so an
//                 ask → off → ask round-trip never loses them.
//   modes       — permitted choices, including Inherit on agent rows.
//   namePrefix  — surface-specific radio-name prefix, so two cards on one
//                 page never share a radio group.
//   onPick      — (mode, allowlist) => void. Exactly ONE write per tap.
//                 The endpoint replaces the entry outright, so a tap never
//                 needs a separate "clear" write first — and firing two
//                 un-awaited writes let the slower one (the clear) land
//                 last and snap the segment back, which is the bug this
//                 signature exists to prevent.
export function ToolAuthSeg({
  tool,
  name,
  mode,
  allowlist,
  modes = TOOL_MODE_CHOICES,
  namePrefix = 'auth',
  onPick
}) {
  const active = segMode(mode || 'ask');
  const list = Array.isArray(allowlist) ? allowlist : [];
  const label = name || tool || 'tool';
  return h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label + ' authorization' + (active === 'mixed' ? ', mixed' : '') },
    modes.map((m) =>
      h('label', { key: m.value, class: 'seg__item' + (active === m.value ? ' seg__item--on' : '') },
        h('input', {
          type: 'radio',
          name: namePrefix + '-' + String(tool || label).replace(/\s+/g, '-').toLowerCase(),
          value: m.value,
          checked: active === m.value,
          onChange: () => {
          const mode = m.value === 'ask' && list.length && modes.length > 2 ? 'allowlist' : m.value;
          if (onPick) onPick(mode, list);
          }
          }),
          h('span', { class: 'seg__pill' }, m.label)
      )
    )
  );
}

// Thin wrapper kept for the settings call sites, which pass a display
// name and a one-argument picker. It renders the shared ToolAuthSeg.
export function toolModeSegs(name, activeMode, onPick, modes) {
  return h(ToolAuthSeg, {
    tool: name,
    name,
    mode: activeMode,
    namePrefix: 'sp-group',
    modes: modes || TOOL_MODE_CHOICES,
    onPick: (mode) => onPick(mode)
  });
}

// The three standard modes shown for most tools.
export const TOOL_MODE_CHOICES = [
  { value: 'off', label: 'Off' },
  { value: 'ask', label: 'Ask' },
  { value: 'allow', label: 'Allow' }
];

// Binary mode for ask_user (only Off/Ask).
export const ASK_USER_MODE_CHOICES = [
  { value: 'off', label: 'Off' },
  { value: 'ask', label: 'Ask' }
];

// Agent permissions extend the same choices, not a separate picker.
const INHERIT = { value: 'inherit', label: 'Inherit' };
export const AGENT_TOOL_MODES = [INHERIT, ...TOOL_MODE_CHOICES];
export const AGENT_ASK_USER_MODES = [INHERIT, ...ASK_USER_MODE_CHOICES];
export const AGENT_UNDISCOVERED_MODES = [INHERIT, ...TOOL_MODE_CHOICES.filter(m => m.value === 'off')];

// Seg mode: map "allowlist" to "ask" for display.
export function segMode(mode) {
  return mode === 'allowlist' ? 'ask' : mode;
}

// Save tool authorization for one tool to the server — PROJECT scope.
// Project settings only: the chat view writes per-chat overrides through
// saveChatToolAuthorization instead.
export async function saveToolAuthorization(projectDir, tool, mode, allowlist) {
  const r = await fetchJson('/api/tools/authorization', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir, tools: { [tool]: { mode, allowlist } } })
  });
  return r.status === 200;
}

// Save tool authorization for ONE CHAT (decisions §17). The chat's Tools
// card and the composer tool popup write here: their Off/Ask/Allow
// choices belong to the chat, not to the project, and are stored on the
// chat record (app SQLite store) through the `scope: 'chat'` branch of
// the endpoint. `.mouaif.json` is never touched — a project-wide gate is
// changed in project settings, which uses saveToolAuthorization below.
// `patch` is the chat override map:
//   { native: { shell: { mode, allowlist } } }  or the legacy flat
//   { shell: { mode, allowlist } }
// A `null` entry clears that tool's override, restoring the project value.
export async function saveChatToolAuthorization(projectDir, chatId, patch) {
  const r = await fetchJson('/api/tools/authorization', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'chat', projectDir, chatId, chat: patch })
  });
  return r;
}

// Save one MCP authorization patch for ONE CHAT. `patch` is the chat's
// own MCP override map ({ shared } | { servers } | { tools }), never the
// project's `.mcp.json` authorization block. Returns the fetchJson result
// so callers can read the merged chat-scoped response.
export async function saveChatMcpAuthorization(projectDir, chatId, patch) {
  return await fetchJson('/api/tools/authorization', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'chat', projectDir, chatId, chat: { mcp: patch } })
  });
}

// Save an MCP authorization patch ({ mode?, servers?, tools? }) to the
// server. Returns the fetchJson result so callers can read the merged
// response (GET /api/tools/authorization returns the persisted maps).
export async function saveMcpAuthorization(projectDir, patch) {
  return await fetchJson('/api/tools/authorization', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir, mcp: patch })
  });
}

// Effective MCP authorization for one server (decisions §18 layering):
// a chat shared gate supersedes a project server. `shared` is the merged
// `mcp` block ({ mode, allowlist, ... }) from GET /api/tools/authorization.
export function mcpEffective(servers, slug, shared) {
  const entry = toolPermission('mcp__' + slug + '__*', {}, { ...shared, servers, tools: null });
  const overridden = !!servers && entry === servers[slug];
  return { overridden, mode: entry.mode || 'ask', allowlist: entry.allowlist || [] };
}

// One Off/Ask/Allow segmented control for MCP authorization, shared by
// the chat tools card and the settings tool tree so the two surfaces
// never drift. Project tool rows pass `composedName` for an inheritable
// override. Otherwise `slug` selects one of two server-level controls:
//   - slug set   → per-server override row. The segment shows the
//     effective mode (override or shared gate); picking a mode writes
//     `servers.<slug>`.
//   - slug null  → the shared gate itself (project or app default).
//     Picking a mode writes `{ mode, allowlist }`.
// Picking "Ask" while allowlist patterns exist persists `allowlist`
// mode so the patterns survive the round-trip.
//
// One tap = ONE save. The chat surfaces used to call `onClear()` and then
// `onSave()`, two un-awaited PUTs whose responses both overwrote the whole
// auth state; whichever landed last won, so a slow clear reverted the tap.
// The endpoint replaces the entry, so the single save is sufficient.
// `shownMode` (optional) replaces the displayed mode only: the chat trees
// pass 'off' for a server whose every tool is left out of the chat.
export function McpAuthSeg({ name, slug, servers, shared, namePrefix = 'mcp', onSave, shownMode = null, composedName }) {
  // Project tool overrides use the same four choices as an agent leaf.
  // Keep the exact tool name in the group prefix: tool names can differ by case.
  if (composedName) {
    const entry = shared?.tools?.[composedName];
    return h(ToolAuthSeg, {
      name: composedName, namePrefix: namePrefix + '-' + composedName, tool: 'mode',
      mode: entry?.mode || 'inherit', modes: AGENT_TOOL_MODES, allowlist: entry?.allowlist,
      onPick: mode => onSave({ tools: { [composedName]: mode === 'inherit' ? null : { mode } } })
    });
  }
  const eff = slug ? mcpEffective(servers, slug, shared) : { overridden: false, mode: (shared && shared.mode) || 'ask', allowlist: (shared && shared.allowlist) || [] };
  return h(ToolAuthSeg, {
    name, namePrefix, mode: shownMode || eff.mode, allowlist: eff.allowlist,
    onPick: (mode, allowlist) => {
      if (onSave) onSave(slug ? { servers: { [slug]: { mode, allowlist } } } : { mode, allowlist });
    }
  });
}

// Build a debounced allowlist saver for a tool's auto-approve patterns textarea.
export function makeAllowlistSaver(projectDir, tool, getAuth, setAuth, setStatusMsg) {
  let t = null;
  return (text) => {
    if (t) clearTimeout(t);
    setStatusMsg('…');
    t = setTimeout(async () => {
      const allowlist = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const mode = allowlist.length ? 'allowlist' : 'ask';
      setAuth({ mode, allowlist });
      const ok = await saveToolAuthorization(projectDir, tool, mode, allowlist);
      setStatusMsg(ok ? 'saved' : 'failed');
    }, 350);
  };
}