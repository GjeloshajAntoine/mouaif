// mouaif web — SettingsAgentsView + SettingsAgentEditView
//
// Project agents (subagent delegation personas). Project-scoped, same
// resolution order as SettingsPrompts:
//   1. The `projectDir` prop passed in from the router (deep links).
//   2. The `activeProject` signal (set when the user opened a chat or
//      visited Settings → Project).
// The list view mirrors SettingsPrompts (rows link to the edit view);
// the edit view keeps the auto-save behavior agents always had — field
// edits PATCH on a short debounce, no Save button.
import { h, Fragment } from 'preact';
import { Icon } from './Icon.jsx';
import { confirmAction } from './ActionConfirmation.jsx';
import { useState, useEffect, useRef } from 'preact/hooks';
import { createAgentAutosave } from './settings/agentAutosave.js';
import { agentQuery, agentEditorPath } from './settings/agentNavigation.js';
import { backHref, backTarget } from './settings/projectNavigation.js';
import { fetchJson, activeProject, loadApp, modelIdentity } from '../api.js';
import { back as goBack, replace, replaceUrl } from '../router.js';
import { ToolTree, buildAgentToolGroups } from './ToolTree.jsx';
import { sectionIcon } from './settingsProjectUi.js';
import { TOOL_GROUPS, isBinaryTool } from '../toolGroups.js';
import { ToolAuthSeg, AGENT_TOOL_MODES, AGENT_ASK_USER_MODES, AGENT_UNDISCOVERED_MODES } from './settings/toolAuth.js';
import { ModelPickerField } from './ModelPickerField.jsx';
import { ThinkingSelectField } from './ThinkingSelectField.jsx';
import { loadPinned, loadRecent, loadRecentFromServer, touchRecent, togglePin, liveModelUnion } from './chat/modelPicker.js';
import { NoProjectNotice } from './settings/NoProjectNotice.jsx';
import './settings/agents.css';

// Per-agent subagent limits (src/agents.js AGENT_LIMITS).
const AGENT_LIMIT_FIELDS = [
  { key: 'maxNesting', label: 'Nesting', min: 0 },
  { key: 'maxRuns', label: 'Total', min: 1 }
];

// An older pin may name a project model without its provider.
const runsOn = (agent) => (agent.providerId ? '' : 'project model / ') + modelIdentity(agent.modelId, agent.providerId);

function resolveProjectDir(view) {
  if (view && view.projectDir) return view.projectDir;
  return (activeProject.value && activeProject.value.dir) || '';
}

// The tool allowlist choices shown on an agent's editor. Native tools come
// from the app-wide group model (../toolGroups.js), so a tool that moves
// between groups is still offered here and the rows read in tree order.
const NATIVE_TOOL_CHOICES = TOOL_GROUPS.flatMap((group) => group.tools)
  .map((name) => ({ value: name, label: name }));

function toolChoicesWithMcp(servers) {
  return NATIVE_TOOL_CHOICES.concat(
    (servers || []).filter(s => s && s.id).map(s => ({
      value: 'mcp__' + (s.slug || s.id),
      label: 'MCP: ' + (s.name || s.id)
    }))
  );
}

// Apply a tool toggle to an agent allowlist, shared by the two
// editors. currentTools === undefined means "inherit everything".
// Returns { tools, send }: `tools` is the new state value
// (undefined = inherit), `send` is what to PATCH ([] = inherit,
// ['__none__'] = explicitly no tools allowed).
const AGENT_NONE_SENTINEL = '__none__';

function toggleToolInList(currentTools, toolId, checked, allChoices, groups = []) {
  const all = allChoices.map((c) => c.value);
  const current = currentTools !== undefined
    ? currentTools.filter((t) => t !== AGENT_NONE_SENTINEL)
    : null;
  let next = current == null ? all.slice() : current.slice();
  // When toggling an individual MCP tool (`mcp__<slug>__<tool>`), expand
  // a server-wide slug (`mcp__<slug>`) into its concrete child tool ids first,
  // and collapse back to the server slug once every child is checked.
  if (toolId.startsWith('mcp__') && toolId.indexOf('__', 5) > 0) {
    const serverKey = 'mcp__' + toolId.slice(5).split('__')[0];
    const mcpGroup = Array.isArray(groups) ? groups.find((g) => g && g.id === serverKey) : null;
    const childIds = mcpGroup && Array.isArray(mcpGroup.tools)
      ? mcpGroup.tools.map((t) => t && t.id).filter((id) => id && id !== serverKey)
      : [];
    if (next.includes(serverKey) && childIds.length) {
      next = next.filter((t) => t !== serverKey).concat(childIds);
    }
    next = checked ? next.concat(toolId) : next.filter((t) => t !== toolId);
    next = Array.from(new Set(next));
    if (childIds.length && childIds.every((id) => next.includes(id))) {
      next = next.filter((t) => !childIds.includes(t)).concat(serverKey);
    }
  } else {
    next = checked ? next.concat(toolId) : next.filter((t) => t !== toolId);
  }
  // De-dupe, and collapse back to "inherit" when everything is on.
  // An empty selection stays explicit (`tools: []` in state, sent as
  // `['__none__']` so the backend does not collapse it to inherit-all).
  next = Array.from(new Set(next));
  const full = next.length === all.length && all.every((tool) => next.includes(tool));
  if (full) return { tools: undefined, send: [] };
  if (!next.length) return { tools: [], send: [AGENT_NONE_SENTINEL] };
  return { tools: next, send: next };
}

// Toggle every tool in a ToolTree group at once.
function toggleGroupInList(currentTools, group, checked, allChoices) {
  // MCP server groups are represented by their server slug in an agent
  // allowlist; selecting it grants every discovered tool, including tools
  // added by the server later. Clear any individual tool overrides for
  // that server so unchecking or checking the server group is clean.
  if (group.id.startsWith('mcp__')) {
    const prefix = group.id + '__';
    const base = currentTools !== undefined
      ? currentTools.filter((t) => !t.startsWith(prefix))
      : undefined;
    const r = toggleToolInList(base, group.id, checked, allChoices);
    if (r.tools === undefined) return r;
    const cleaned = r.tools.filter((t) => !t.startsWith(prefix));
    const all = allChoices.map((c) => c.value);
    const full = cleaned.length === all.length && all.every((tool) => cleaned.includes(tool));
    if (full) return { tools: undefined, send: [] };
    if (!cleaned.length) return { tools: [], send: [AGENT_NONE_SENTINEL] };
    return { tools: cleaned, send: cleaned };
  }
  let tools = currentTools;
  let send = [];
  for (const tool of group.tools) {
    const r = toggleToolInList(tools, tool.id, checked, allChoices);
    tools = r.tools;
    send = r.send;
  }
  return { tools, send };
}

export { toggleToolInList, toggleGroupInList };

// Keep existing allowlists intact when changing approval policy. MCP group
// Ask/Allow applies to known tools only, never silently to future tools.
function changeAgentMode(agent, group, leaf, mode, choices, groups) {
  const targets = leaf ? [leaf] : group.tools;
  const toolModes = { ...agent.toolModes };
  const enabled = mode !== 'off';
  // Do not turn an unrestricted agent into a snapshot of the loaded
  // catalog just because one tool is off (MCP discovery may be pending).
  const serverGroup = !leaf && group.id.startsWith('mcp__');
  if (serverGroup) {
    // Also reset any stale overrides for currently undiscovered tools.
    for (const id of Object.keys(toolModes)) {
      if (id.startsWith(group.id + '__')) delete toolModes[id];
    }
  }
  const changeSelection = (agent.tools !== undefined || serverGroup)
    && targets.some(t => (t.selected ?? t.checked) !== enabled);
  const selection = !changeSelection ? null : leaf
    ? toggleToolInList(agent.tools, leaf.id, enabled, choices, groups)
    : toggleGroupInList(agent.tools, group, enabled, choices);
  for (const { id } of targets) {
    if (mode === 'inherit' || (mode === 'off' && (agent.tools !== undefined || serverGroup))) delete toolModes[id];
    else toolModes[id] = isBinaryTool(id) && mode === 'allow' ? 'ask' : mode;
  }
  return selection ? { tools: selection.send, toolModes } : { toolModes };
}

// Reserved route/API id of the default subagent config (src/agents.js).
const DEFAULT_AGENT_NAME = '_default';

export function SettingsAgentsView(props) {
  const projectDir = resolveProjectDir(props);
  const context = { ...props, projectDir };
  const [agents, setAgents] = useState([]);
  const [defaultAgent, setDefaultAgent] = useState(null);
  const [statusMsg, setStatusMsg] = useState({ text: '', kind: '' });

  async function load() {
    if (!projectDir) {
      setAgents([]);
      setStatusMsg({ text: 'open a chat to pick a project first', kind: 'error' });
      return;
    }
    setStatusMsg({ text: 'loading…', kind: 'busy' });
    let r;
    try { r = await fetchJson('/api/agents?projectDir=' + encodeURIComponent(projectDir)); }
    catch (err) { setStatusMsg({ text: 'network error', kind: 'error' }); return; }
    if (r.status !== 200) { setStatusMsg({ text: 'HTTP ' + r.status, kind: 'error' }); return; }
    const list = r.body.agents || [];
    // Connection names come from the app settings.
    await loadApp().catch(() => {});
    setAgents(list);
    try {
      const dr = await fetchJson('/api/agents/_default?projectDir=' + encodeURIComponent(projectDir));
      if (dr.status === 200) setDefaultAgent(dr.body.agent);
    } catch { /* named agents remain available */ }
    setStatusMsg({ text: list.length + (list.length === 1 ? ' agent' : ' agents'), kind: 'success' });
  }

  useEffect(() => { load(); }, [projectDir]);

  if (!projectDir) return h(NoProjectNotice, { title: 'Agents' });

  // The list has no `back` object of its own — the editor below declares
  // one — so it resolves the shared chain inline.
  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: backHref(context), class: 'view-back', 'aria-label': backTarget(context).label }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'Agents'),
      h('a', { href: '#/settings/agents/new?' + agentQuery(context), class: 'page-bar__add page-bar__add--label tap-target' }, '+ Add agent')
    ),
    h('section', null,
      h('p', { class: 'hint hint--compact' }, 'Subagent delegation personas, saved in the project\'s .mouaif.json. The subagent tool and @-mentions can delegate to them.'),
      h('p', { class: 'hint hint--compact' }, h('code', null, projectDir)),
      h('ul', { class: 'prompts__list', 'aria-label': 'Default subagent' },
        h('li', { class: 'prompt-row' },
          h('a', { class: 'prompt-row__main', href: '#/' + agentEditorPath(DEFAULT_AGENT_NAME, context) },
            h('div', { class: 'prompt-row__title' }, 'Default subagent'),
            h('div', { class: 'prompt-row__meta' }, 'Used when the subagent tool is called without an agent'),
            h('div', { class: 'prompt-row__meta' }, defaultAgent && defaultAgent.modelId
            ? 'Runs on: ' + runsOn(defaultAgent)
            : 'Uses the chat model'),
            h('div', { class: 'prompt-row__chev' }, '›')
          )
        )
      ),
      h('ul', { class: 'prompts__list', 'aria-label': 'Agents' },
        agents.length === 0 ? h('li', { class: 'prompts__empty' }, 'No agents yet. Tap "Add agent" to create your first one.') : agents.map(a => {
          const bits = [];
          if (a.toolModes) bits.push('custom permissions');
          else if (a.tools?.includes(AGENT_NONE_SENTINEL)) bits.push('no tools');
          else bits.push(a.tools?.length ? a.tools.length + (a.tools.length === 1 ? ' tool' : ' tools') : 'inherited tools');
          bits.push(a.modelId ? 'Runs on: ' + runsOn(a)
          : 'Uses the chat model');
          const snippet = (a.content || '').trim().replace(/\s+/g, ' ');
          if (snippet) bits.push(snippet.length > 48 ? snippet.slice(0, 48) + '…' : snippet);
          return h('li', { key: a.name, class: 'prompt-row' },
            h('a', { class: 'prompt-row__main', href: '#/' + agentEditorPath(a.name, context) },
              h('div', { class: 'prompt-row__title' }, a.name),
              h('div', { class: 'prompt-row__meta' }, bits.join(' · ')),
              h('div', { class: 'prompt-row__chev' }, '›')
            )
          );
        })
      ),
      h('div', { class: 'status list-status' + (statusMsg.kind && statusMsg.kind !== 'success' ? ' status--' + statusMsg.kind : ''), 'aria-live': 'polite' }, statusMsg.kind === 'success' ? '' : statusMsg.text)
    )
  );
}

export function SettingsAgentEditView(props) {
  // `edit=1` disambiguates an existing agent literally named "new".
  const isNew = props.isNew ?? (props.id === 'new');
  const agentName = isNew ? '' : (props.id || '');
  // `_default` is the default subagent (used when `subagent` is called
  // without `agent`): same editor, but no name, no delete.
  const isDefault = !isNew && agentName === DEFAULT_AGENT_NAME;
  const projectDir = resolveProjectDir(props);
  const context = { ...props, projectDir };
  // One Back chain for the whole project drill-down: the chat it started
  // in, then project settings (the editor's immediate caller when it was
  // opened from the Agents row), then the list, then Settings.
  const back = backTarget(context);
  const mounted = useRef(false);
  const leaving = useRef(false);
  const mutationBusy = useRef(false);
  const [projectModels, setProjectModels] = useState([]);
  const [modelProviders, setModelProviders] = useState([]);
  const savedModels = useRef([]);
  // Pinned / Recent bookmarks are app-wide, the same lists the chat's
  // model picker shows.
  const bookmarks = useRef({ recentModels: [] });
  const [pinned, setPinned] = useState(() => loadPinned());
  const [recent, setRecent] = useState(() => loadRecent(bookmarks.current));
  const [mcpServers, setMcpServers] = useState([]);
  // Tool catalog from GET /api/tools/list — supplies each native tool's
  // description so the Tools tree matches the chat view.
  const [toolsCatalog, setToolsCatalog] = useState([]);
  // Tool selection and approval changes are saved in one patch.
  const [agent, setAgent] = useState(null);
  const [statusMsg, setStatusMsg] = useState({ text: '', kind: '' });
  const [isDeleting, setIsDeleting] = useState(false);
  const [isCreating, setIsCreating] = useState(false);

    // Catalog requests must not block the name/instructions form.
  useEffect(() => {
    let cancelled = false;
    async function loadAgent() {
      setAgent(null);
      if (!projectDir) return;
      if (isNew) { setAgent({ name: '', content: '' }); return; }
      setStatusMsg({ text: 'loading…', kind: 'busy' });
      try {
        const r = await fetchJson('/api/agents/' + encodeURIComponent(agentName) + '?projectDir=' + encodeURIComponent(projectDir));
        if (cancelled) return;
        if (r.status !== 200) throw new Error('HTTP ' + r.status);
        setAgent(r.body.agent);
        setStatusMsg({ text: '', kind: '' });
      } catch (error) {
        if (!cancelled) setStatusMsg({ text: error.message || 'network error', kind: 'error' });
      }
    }
    loadAgent();
    return () => { cancelled = true; };
  }, [projectDir, agentName, isNew]);

  useEffect(() => {
    let cancelled = false;
    async function loadCatalogs() {
      if (!projectDir) return;
      try {
        const [mr, pr, sr, tr] = await Promise.all([
        fetchJson('/api/ai/models?projectDir=' + encodeURIComponent(projectDir)),
        fetchJson('/api/ai/models/providers'),
        fetchJson('/api/mcp/servers?projectDir=' + encodeURIComponent(projectDir)),
        fetchJson('/api/tools/list?projectDir=' + encodeURIComponent(projectDir))
        ]);
        const saved = mr.status === 200 && Array.isArray(mr.body.models) ? mr.body.models : [];
        const providers = pr.status === 200 && Array.isArray(pr.body.providers)
        ? pr.body.providers.map((p) => p && p.id).filter(Boolean)
        : [];
        if (cancelled) return;
        setProjectModels(saved);
        setModelProviders(providers);
        if (sr.status === 200 && Array.isArray(sr.body.servers)) setMcpServers(sr.body.servers);
        // The tool catalog carries each native tool's description, so the
        // agent editor's tool rows read the same as the chat tools card
        // and the project Tools section.
        if (tr.status === 200 && Array.isArray(tr.body.tools)) setToolsCatalog(tr.body.tools);
        savedModels.current = saved;
        const union = await liveModelUnion(saved, providers);
        if (!cancelled) setProjectModels(union);
      } catch { /* the form remains usable without catalog data */ }
    }
    loadCatalogs();
    return () => { cancelled = true; };
  }, [projectDir]);

  const [autosave] = useState(() => createAgentAutosave({
    name: agentName,
    save: async (name, patch) => {
      const r = await fetchJson('/api/agents/' + encodeURIComponent(name), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir, ...patch })
      });
      if (r.status !== 200) throw new Error((r.body && r.body.error) || ('HTTP ' + r.status));
      return r.body.agent;
    },
    onStatus: (status) => { if (mounted.current) setStatusMsg(status); },
    onSaved: (saved) => {
      if (!mounted.current) return;
      setAgent(saved);
      // Replace the URL without remounting the form or adding rename entries
      // to browser history. Future queued saves use the server's current name.
      if (!leaving.current) {
        replaceUrl(agentEditorPath(saved.name, context));
      }
    }
  }));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A route change must not cancel the last keystrokes. Don't retry errors
      // silently on unmount; the visible Back action waits and offers Retry.
      if (!isNew && !autosave.failed) autosave.flush();
    };
  }, [autosave, isNew]);
  function saveSoon(patch) { if (!isNew) autosave.enqueue(patch); }
  function saveNow(patch) { if (!isNew) autosave.enqueue(patch, true); }
  async function onBack(event) {
    if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (mutationBusy.current) return;
    leaving.current = true;
    if (!isNew && !await autosave.flush()) { leaving.current = false; return; }
    if (mounted.current) goBack(back.path);
  }

  function onNameInput(value) {
    setAgent(a => Object.assign({}, a, { name: value }));
    saveSoon({ name: value });
  }

  function onContentInput(value) {
    setAgent(a => Object.assign({}, a, { content: value }));
    saveSoon({ content: value });
  }

  function onModelChange(sel) {
    const modelId = (sel && sel.modelId) || '';
    const providerId = (sel && sel.providerId) || '';
    // A real pick goes to Recent, as it does in the chat's picker.
    if (modelId && providerId) {
      touchRecent(bookmarks.current, providerId, modelId);
      setRecent(loadRecent(bookmarks.current));
    }
    setAgent(a => Object.assign({}, a, {
      modelId: modelId || undefined,
      providerId: providerId || undefined
    }));
    saveNow({ modelId, providerId });
  }
  function onThinkingLevelChange(value) {
    setAgent(a => Object.assign({}, a, { thinkingLevel: value || undefined }));
    saveNow({ thinkingLevel: value || '' });
  }

  // Subagent limits of this agent: empty = only its ancestors' limits apply.
  const limitText = (a) => {
    const out = {};
    for (const f of AGENT_LIMIT_FIELDS) out[f.key] = a && a[f.key] != null ? String(a[f.key]) : '';
    return out;
  };
  const limitsStored = limitText(agent);
  const limitsKey = AGENT_LIMIT_FIELDS.map((f) => limitsStored[f.key]).join('|');
  const [limitsInput, setLimitsInput] = useState(limitsStored);
  const [limitsError, setLimitsError] = useState('');
  useEffect(() => { setLimitsInput(limitText(agent)); setLimitsError(''); }, [limitsKey]);
  function onLimitCommit(f) {
    const raw = String(limitsInput[f.key] || '').trim();
    if (raw === limitsStored[f.key]) { setLimitsError(''); return; }
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (raw && !(n >= f.min)) { setLimitsError(f.label + ' must be a whole number of at least ' + f.min); return; }
    setLimitsError('');
    const value = raw ? n : undefined;
    setAgent(a => Object.assign({}, a, { [f.key]: value }));
    saveNow({ [f.key]: value === undefined ? null : value });
  }

  function onMode(group, leaf, mode) {
    const patch = changeAgentMode(agent, group, leaf, mode, toolChoices, agentToolGroups);
    setAgent(a => ({ ...a, ...patch, tools: patch.tools?.length === 0 ? undefined : patch.tools || a.tools }));
    saveNow(patch);
  }

  async function create() {
    if (mutationBusy.current) return;
    if (!projectDir) { setStatusMsg({ text: 'no project selected', kind: 'error' }); return; }
    const name = (agent && agent.name || '').trim();
    if (!name) { setStatusMsg({ text: 'name is required', kind: 'error' }); return; }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      setStatusMsg({ text: 'letters, digits, . _ - only; must start with a letter or digit', kind: 'error' });
      return;
    }
    mutationBusy.current = true;
    setIsCreating(true);
    setStatusMsg({ text: 'creating…', kind: 'busy' });
    let r;
    try {
      r = await fetchJson('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
      projectDir,
      ...agent,
      tools: Array.isArray(agent.tools) && !agent.tools.length ? [AGENT_NONE_SENTINEL] : agent.tools,
      name,
      content: agent.content || ''
      })
      });
    } catch (err) { setStatusMsg({ text: 'network error', kind: 'error' }); return; }
    finally { mutationBusy.current = false; setIsCreating(false); }
    if (!mounted.current) return;
    if (r.status !== 201) {
      setStatusMsg({ text: (r.body && r.body.error) || ('HTTP ' + r.status), kind: 'error' });
      return;
    }
    // Replace the creation page so browser Back doesn't reopen a blank form.
    replace(agentEditorPath(r.body.agent.name, context));
  }

  async function deleteAgent() {
    if (!agentName || mutationBusy.current) return;
    if (!await confirmAction('Delete agent', 'Delete agent "' + autosave.name + '"?')) return;
    mutationBusy.current = true;
    setIsDeleting(true);
    try {
      if (!await autosave.flush()) return;
      setStatusMsg({ text: 'deleting…', kind: 'busy' });
      const r = await fetchJson('/api/agents/' + encodeURIComponent(autosave.name) + '?projectDir=' + encodeURIComponent(projectDir), { method: 'DELETE' });
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      if (mounted.current) goBack(back.path);
    } catch (error) { setStatusMsg({ text: error.message || 'network error', kind: 'error' }); }
    finally { mutationBusy.current = false; setIsDeleting(false); }
  }

  if (!projectDir) return h(NoProjectNotice, { title: isNew ? 'Add agent' : 'Edit agent', backHref: backHref(context), backLabel: back.label });

  if (!agent) {
    return h(Fragment, null,
      h('div', { class: 'view-head' },
        h('a', { href: backHref(context), onClick: onBack, class: 'view-back', 'aria-label': back.label }, h(Icon, { name: 'back', size: 20 })),
        h('h2', { class: 'view-title' }, isNew ? 'Add agent' : (isDefault ? 'Default subagent' : 'Edit agent'))
      ),
      h('section', null, h('span', { class: 'status' + (statusMsg.kind ? ' status--' + statusMsg.kind : ''), 'aria-live': 'polite' }, statusMsg.text || 'loading…'))
    );
  }

  const restricted = agent.tools !== undefined;
  const toolChoices = toolChoicesWithMcp(mcpServers);
  const agentToolGroups = buildAgentToolGroups({
    choices: toolChoices, restricted, selected: v => agent.tools.includes(v),
    mcpServers, catalog: toolsCatalog
  });
  for (const group of agentToolGroups) {
    const values = group.tools.map(tool => {
      const mode = tool.checked ? agent.toolModes?.[tool.id] || 'inherit' : 'off';
      tool.selected = tool.checked;
      tool.checked = mode !== 'off';
      tool.control = h(ToolAuthSeg, {
      tool: tool.id, name: tool.name, namePrefix: 'agent-leaf', mode,
      modes: isBinaryTool(tool.id) ? AGENT_ASK_USER_MODES : AGENT_TOOL_MODES,
      onPick: value => onMode(group, tool, value)
      });
      return mode;
    });
    group.mixed = values.some(mode => mode !== values[0]);
    const placeholder = group.id.startsWith('mcp__') && group.tools[0].id === group.id;
    group.control = h(ToolAuthSeg, {
    tool: group.id, name: group.name, namePrefix: 'agent-group',
    mode: group.mixed ? 'mixed' : values[0],
    modes: placeholder ? AGENT_UNDISCOVERED_MODES : AGENT_TOOL_MODES,
    onPick: value => onMode(group, null, value)
    });
  }

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: backHref(context), onClick: onBack, class: 'view-back', 'aria-label': back.label }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, isNew ? 'Add agent' : (isDefault ? 'Default subagent' : agent.name))
    ),
    h('section', { class: 'agent-editor' },
      h('p', { class: 'hint hint--compact' }, h('code', null, projectDir)),
      isDefault && h('p', { class: 'hint hint--compact' }, 'Used when the subagent tool (or the model) delegates without naming an agent. Every field is optional; an empty model uses the chat model.'),
      h('fieldset', { class: 'agent-editor__fields', disabled: isCreating || isDeleting },
        !isDefault && h('div', { class: 'row' },
          h('label', { class: 'label', for: 'sae-name' }, 'Name'),
          h('input', {
            class: 'input', id: 'sae-name', type: 'text',
            value: agent.name || '', placeholder: 'reviewer', maxLength: 64, autoCapitalize: 'none', spellcheck: false,
            onInput: e => onNameInput(e.target.value)
          }),
          h('p', { class: 'hint hint--compact' }, 'Letters, digits, . _ - only; must start with a letter or digit.')
        ),
        h('div', { class: 'row' },
          h('label', { class: 'label', for: 'sae-content' }, 'Instructions'),
          h('textarea', {
            class: 'input prompts__textarea', id: 'sae-content', rows: 6,
            value: agent.content || '',
            onInput: e => onContentInput(e.target.value),
            placeholder: isDefault ? (agent.builtinContent || '') : 'You are an assistant who…'
          }),
          !isNew && h('p', { class: 'hint hint--compact' }, isDefault
            ? 'Leave empty to use the built-in instructions shown above. Saved automatically as you type.'
            : 'Saved automatically as you type.')
        ),
        h('div', { class: 'row' },
          h('span', { class: 'label' }, 'Model'),
          // Same controls as the chat bar: the compact model picker (with
          // Pinned, Recent, pin stars and refresh) and the thinking select
          // on one line.
          h('div', { class: 'model-row' },
            h(ModelPickerField, {
              models: projectModels,
              preferenceContext: { projectDir },
              value: agent.modelId
                ? {
                  providerId: agent.providerId || (projectModels.find(m => m.id === agent.modelId) || {}).provider || '',
                  modelId: agent.modelId
                }
                : null,
              variant: 'chat',
              extraProviders: modelProviders,
              allowNativeIds: true,
              pinned,
              recent,
              onTogglePin: (m) => {
                togglePin(m.provider, m.id);
                setPinned(loadPinned());
                setRecent(loadRecent(bookmarks.current));
              },
              onOpen: () => {
                loadRecentFromServer(bookmarks.current).then((fresh) => {
                  if (fresh) { setRecent(loadRecent(bookmarks.current)); setPinned(loadPinned()); }
                });
              },
              refresh: async () => {
                setProjectModels(await liveModelUnion(savedModels.current, modelProviders, true));
              },
              refreshEmpty: 'Refresh models',
              allowClear: true,
              clearLabel: 'Same as the chat model',
              disabled: isCreating || isDeleting,
              ariaLabel: 'Model for this agent',
              onChange: onModelChange
            }),
            h(ThinkingSelectField, {
              class: 'chat-view__thinking-select',
              value: agent.thinkingLevel || '',
              descriptor: (projectModels.find(m => m.id === agent.modelId && (!agent.providerId || m.provider === agent.providerId)) || {}).thinking,
              inheritLabel: 'Chat thinking',
              disabled: isCreating || isDeleting,
              ariaLabel: 'Thinking level for this agent',
              onChange: onThinkingLevelChange
            })
          ),
          h('p', { class: 'hint hint--compact' }, 'Empty uses the chat’s model and thinking. Model options change project or app defaults, not just this agent. Approval picks apply to one run only.')
        ),
        h('div', { class: 'row' },
          h('span', { class: 'label' }, 'Subagent limits'),
          h('div', { class: 'agent-limits__grid' },
            AGENT_LIMIT_FIELDS.map((f) => h('div', { key: f.key, class: 'agent-limits__field' },
              h('label', { class: 'agent-limits__label', for: 'agent-limit-' + f.key }, f.label),
              h('input', {
                id: 'agent-limit-' + f.key,
                class: 'input',
                type: 'number',
                inputMode: 'numeric',
                step: 1,
                value: limitsInput[f.key],
                disabled: isCreating || isDeleting,
                onInput: (e) => { const v = e.currentTarget.value; setLimitsInput((p) => ({ ...p, [f.key]: v })); },
                onBlur: () => onLimitCommit(f)
              })
            ))
          ),
          limitsError ? h('p', { class: 'hint hint--compact status--error', role: 'alert' }, limitsError) : null
        ),
        h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
        sectionIcon('tools'), h('span', null, 'Tools'),
        h('details', { class: 'settings-project__info' },
        h('summary', { 'aria-label': 'About tool permissions' }, '?'),
        h('div', { class: 'settings-project__info-body' },
          h('p', null, 'Inherit follows the parent. Off removes a tool. Ask and Allow override ordinary approvals for this agent.'),
          h('p', null, 'Expand a Mixed group to see individual settings. Disabled tools stay off and required prompts still appear.')
        )
        )
        ),
        h('div', { class: 'settings-project__tools-tree' },
        h(ToolTree, { groups: agentToolGroups, collapsedByDefault: true, hideControlledCheckboxes: true })
        )
        ),
        h('div', { class: 'row row--actions' },
          isNew && h('button', { class: 'btn btn--primary', type: 'button', onClick: create, disabled: isCreating }, 'Create'),
          !isNew && !isDefault && h('button', { class: 'btn btn--danger', type: 'button', onClick: deleteAgent, disabled: isDeleting }, 'Delete'),
          !isNew && statusMsg.kind === 'error' && h('button', { class: 'btn', type: 'button', onClick: () => autosave.flush() }, 'Retry save'),
          h('span', { class: 'status' + (statusMsg.kind ? ' status--' + statusMsg.kind : ''), 'aria-live': 'polite' }, statusMsg.text)
        )
      )
    )
  );
}
