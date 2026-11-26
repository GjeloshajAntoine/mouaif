// mouaif web — SettingsProjectView
//
// Per-project settings, mobile-first. The project is known on arrival
// (from its card or the Settings → Active project link via ?projectDir),
// so there is no directory picker here. The primary UI is structured
// controls (prompt size, shell tool, custom prompts); the raw
// .mouaif.json editor and the resolved (effective) object live in a
// collapsed "Advanced" section for power users who want to hand-edit the
// file (decisions §1 — the project file is meant to be editable by hand).
import { h, Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { fetchJson, setActiveProject, activeProject, projectsReload, getProjectStorage, setProjectStorage, requestWebpreview } from '../api.js';
import { nav, back } from '../router.js';
import { ToolTree, shortDesc, buildToolGroups } from './ToolTree.jsx';
import { ToolViewEditor } from './settings/ToolViewEditor.jsx';
import { normalizeToolView, toolViewSummary } from '../toolView.js';
import { TOOL_GROUPS, GROUP_BY_ID, isBinaryTool, isFamilyLeaf, toolGroupId } from '../toolGroups.js';
import { sectionIcon, toolModeSegs } from './settingsProjectUi.js';
import { shellReviewFromResolved } from './chat/shellReview.js';
import { McpAuthSeg, ToolAuthSeg, segMode, TOOL_MODE_CHOICES, ASK_USER_MODE_CHOICES } from './settings/toolAuth.js';
import { AgentFilePicker } from './AgentFilePicker.jsx';
import { AgentFileList, DEFAULT_AGENT_FILE_NAMES } from './settings/AgentFileList.jsx';

import { agentEditorPath } from './settings/agentNavigation.js';
import { backHref, backTarget, settingsLink } from './settings/projectNavigation.js';
// Web-preview components were previously chat-only. The dedicated
// "Web preview" page in project settings reuses the same capture
// endpoint and full-screen viewer so the two surfaces behave identically.
import { WebpreviewModal } from './chat/WebpreviewModal.jsx';
import { PreviewUrlPrompt } from './chat/PreviewUrlPrompt.jsx';

// ---- Preview link list helpers ----
function hostOf(url) { try { return new URL(url).host || url; } catch { return url; } }
function shortUrl(url) { try { const u = new URL(url); return (u.host + u.pathname + u.search).replace(/\/$/, '') || url; } catch { return url; } }
function initialOf(link) { const t = (link.title || hostOf(link.url) || '?').replace(/^www\./, ''); return (t.match(/[\p{L}\p{N}]/u) || ['?'])[0].toUpperCase(); }
function hueOf(s) { let x = 0; for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) % 360; return x; }
function parseVp(id) {
  const presets = { phone: [375, 667], 'phone+': [414, 896], tablet: [768, 1024], laptop: [1280, 800] };
  if (presets[id]) return { w: presets[id][0], h: presets[id][1] };
  const m = /^(\d+)x(\d+)$/.exec(id || ''); return m ? { w: +m[1], h: +m[2] } : { w: 375, h: 667 };
}
function timeAgo(iso) {
  const t = Date.parse(iso); if (!t) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'now'; if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h'; if (s < 604800) return Math.floor(s / 86400) + 'd';
  return new Date(t).toLocaleDateString();
}

export function SettingsProjectView({ projectDir: initialDir, chatId: initialChatId, from = '', page = 'main' } = {}) {
  const [globalStatus, setGlobalStatus] = useState({ text: '', state: '' });
  const authorizationWrites = useRef(Promise.resolve());
  const [projectPath, setProjectPath] = useState('…');

  // Structured controls
  const [promptSize, setPromptSize] = useState('');
  const [promptSizeStatusMsg, setPromptSizeStatusMsg] = useState('Following the app default until you change it here');
  // Tool output profile. Two selects map directly to the backend
  // { size, structure } combo. Values are seeded during load() from the
  // resolved settings so the File tool options page has defaults even when
  // the project never set a toolOutput key.
  const [outputSize, setOutputSize] = useState('average');
  const [outputStructure, setOutputStructure] = useState('tree');
  const [outputStatusMsg, setOutputStatusMsg] = useState('');

  // Backend-supported tool output dimensions. Keep these in sync with
  // src/toolFeedback.js so hand-edited .mouaif.json values stay visible in
  // the UI instead of being collapsed into a lossy preset.
  const OUTPUT_SIZES = {
    'very-small': { label: 'Very small — quarter cap' },
    average: { label: 'Average — standard cap (default)' },
    full: { label: 'Full — 4× cap' },
    extensive: { label: 'Extensive — never truncate' }
  };
  // Layout formats for native file-tool results. `tree` is the default
  // (an indented hierarchy, every shared path prefix printed once); `json`
  // sends the raw structured result. Legacy values (`grouped`, `full`,
  // `concise`) normalize to `tree` so the select always shows one.
  const OUTPUT_STRUCTURES = {
    json: { label: 'Full JSON — raw structured result' },
    tree: { label: 'Hierarchical — indented tree' }
  };
  function normalizeOutputSize(size) {
    return Object.prototype.hasOwnProperty.call(OUTPUT_SIZES, size) ? size : 'average';
  }
  function normalizeOutputStructure(structure) {
    return Object.prototype.hasOwnProperty.call(OUTPUT_STRUCTURES, structure) ? structure : 'tree';
  }

  const [traceCardVisible, setTraceCardVisible] = useState(!!(initialChatId && initialChatId.trim()));
  const [chatTraceOn, setChatTraceOn] = useState(false);
  const [chatTraceStatusMsg, setChatTraceStatusMsg] = useState('');
  const [canExportTrace, setCanExportTrace] = useState(false);
  const [exportTraceStatusMsg, setExportTraceStatusMsg] = useState('');

  // Tool permissions live in one map keyed by authorization key (`shell`,
  // `file`, `chats`, `read_file`, `list_chats`, …) so the segmented Off/Ask/Allow
  // control re-renders when the user taps a segment. The keys and the groups
  // they belong to come from the app-wide model (../toolGroups.js) — this
  // page no longer keeps one state pair per tool, so moving a tool between
  // groups cannot leave a stale, per-tool duplicate behind.
  const [toolAuth, setToolAuth] = useState({});
  // One status line per control, keyed the same way (`file` covers the file
  // family and every leaf under it). '' means "no message".
  const [toolStatus, setToolStatus] = useState({});
  function setToolMsg(key, text) {
    setToolStatus((current) => Object.assign({}, current, { [key]: text }));
  }
const [toolsCatalog, setToolsCatalog] = useState([]);
  // Simplified chat view (docs/features/simplified-tool-view.md): the
  // project's own categories for the chat's Tools list.
  const [toolView, setToolView] = useState(() => normalizeToolView(null));
  const [toolViewStatusMsg, setToolViewStatusMsg] = useState('');
  async function saveToolView(next) {
    const prev = toolView;
    const value = normalizeToolView(next);
    setToolView(value);
    if (!(await patchProject({ toolView: value }, setToolViewStatusMsg, 'saved'))) setToolView(prev);
  }
// Web preview page state — the dedicated "Web preview" sub-page captures
// a URL and shows the result in the same full-screen viewer the chat uses.
const [previewUrl, setPreviewUrl] = useState('');
const [previewPromptOpen, setPreviewPromptOpen] = useState(false);
const [previewPayload, setPreviewPayload] = useState(null);
const [previewViewOpen, setPreviewViewOpen] = useState(false);
const [previewStatusMsg, setPreviewStatusMsg] = useState('');
// The capture endpoint is scoped to a chat (the authorization session and
// trace are keyed by projectDir + chatId). The preview page picks the most
// recent chat for the project on first use so it can capture without asking
// the user to pick a chat.
const [previewChatId, setPreviewChatId] = useState((initialChatId || '').trim());
// Links the agent (or this page) previewed, newest first; stored in the
// project setting `previewLinks` by src/previewLinks.js.
const [previewLinks, setPreviewLinks] = useState([]);
const [addLinkOpen, setAddLinkOpen] = useState(false);

  // MCP authorization
  const [mcpAuth, setMcpAuth] = useState({ mode: 'ask', allowlist: [], servers: {}, tools: {} });
  const [mcpAuthStatusMsg, setMcpAuthStatusMsg] = useState('');
  const [mcpServers, setMcpServers] = useState([]);

  const [agentFilesOn, setAgentFilesOn] = useState(false);
  const [agentFileNames, setAgentFileNames] = useState([]);
  // The textarea's own text, so typing keeps blank lines and spaces until saved.
  const [agentFileNamesText, setAgentFileNamesText] = useState('');
  // Files picked or unchecked this visit, kept as rows so they can be re-checked.
  const [agentFileExtras, setAgentFileExtras] = useState([]);
  const [agentFilesStatusMsg, setAgentFilesStatusMsg] = useState('');

  // Agent file picker overlay
const [agentFilePickerOpen, setAgentFilePickerOpen] = useState(false);

const [skillsOn, setSkillsOn] = useState(true);
  const [skillsStatusMsg, setSkillsStatusMsg] = useState('');

  const [promptsSummaryMsg, setPromptsSummaryMsg] = useState('—');
  // Shell review's current choice, as the link row's detail. Read from the
  // resolved settings (the same value the page shows) so the row and the page
  // cannot disagree; the page itself is the only place it is edited.
  const [shellReviewSummary, setShellReviewSummary] = useState('');
  const [mcpSummaryMsg, setMcpSummaryMsg] = useState('—');

  // Agents
  const [agentPresets, setAgentPresets] = useState([]);

  // Advanced (raw JSON + resolved)
  const [editorText, setEditorText] = useState('{}');
  const [saveDisabled, setSaveDisabled] = useState(true);
  const [revertDisabled, setRevertDisabled] = useState(true);
  const [editorStatusMsg, setEditorStatusMsg] = useState('');
  const [resolvedOutText, setResolvedOutText] = useState('');
  const [dbBacked, setDbBacked] = useState(false);
  const [storageStatusMsg, setStorageStatusMsg] = useState('');

  const [currentProject, setCurrentProject] = useState({});
  // The editor owns its rules now; the parent summary uses the loaded project.
  const hiddenFileCount = Array.isArray(currentProject.hideFileContent) ? currentProject.hideFileContent.length : 0;
  const [loadedDir, setLoadedDir] = useState('');
const [loadedChatId] = useState((initialChatId || '').trim());
function dir() { return loadedDir; }
function chatId() { return loadedChatId; }
// Navigation context for this page's own outgoing links and for the Back
// arrow. `projectDir` is the loaded dir once load() has run (the seed is
// used before that), so a link is never built from an empty path.
function navContext() {
  const d = dir() || initialDir || '';
  return { projectDir: d, chatId: chatId(), from };
}
// Query-string fragment for navigating back to a project-scoped route.
// Preserves the `from` context (where project settings were opened from)
// and the `chatId` (the chat the drill-down started in) so a round-trip
// through a sub-page keeps the correct back target.
function projectBackQS(targetFrom) {
const d = dir() || initialDir || '';
const base = 'projectDir=' + encodeURIComponent(d);
const ctxFrom = (targetFrom === undefined ? from : targetFrom);
const withChat = chatId() ? base + '&chatId=' + encodeURIComponent(chatId()) : base;
return withChat + (ctxFrom ? '&from=' + encodeURIComponent(ctxFrom) : '');
}

  async function load(seedDir) {
    const d = (seedDir || '').trim();
    if (!d) { setGlobalStatus({ text: 'no project selected', state: 'error' }); return; }
    setLoadedDir(d);
    setGlobalStatus({ text: 'loading…', state: 'busy' });
    const [projRes, resolvedRes] = await Promise.all([
      fetchJson('/api/settings/project?projectDir=' + encodeURIComponent(d)),
      fetchJson('/api/settings/resolved?projectDir=' + encodeURIComponent(d))
    ]);
    if (projRes.status !== 200) {
      setGlobalStatus({ text: 'project: HTTP ' + projRes.status + (projRes.body && projRes.body.error ? ' ' + projRes.body.error : ''), state: 'error' });
      return;
    }
    const cp = projRes.body.project || {};
    setCurrentProject(cp);
    setActiveProject(d, '');
    setProjectPath(projRes.body.path || d);
    setDbBacked(projRes.body.dbBacked === true);

    setPromptSize((cp.promptSize && String(cp.promptSize)) || '');
    setPromptSizeStatusMsg('');
    setToolView(normalizeToolView(cp.toolView));
    setPreviewLinks(Array.isArray(cp.previewLinks) ? cp.previewLinks.filter(l => l && typeof l.url === 'string') : []);
    setToolViewStatusMsg('');

    const resolved = (resolvedRes.status === 200 && resolvedRes.body && resolvedRes.body.resolved) || {};
    // The link row's detail: name the consequence, not the fields.
    try {
    const sr = shellReviewFromResolved(resolved);
    setShellReviewSummary(sr.mode === 'off'
      ? 'off'
      : (sr.mode === 'always'
      ? (sr.autoAllow !== false ? 'auto-allow on ask' : 'always')
      : 'on demand'));
    } catch { setShellReviewSummary(''); }
    const to = (resolved && resolved.toolOutput && typeof resolved.toolOutput === 'object') ? resolved.toolOutput : {};
    setOutputSize(normalizeOutputSize(to && to.size));
    setOutputStructure(normalizeOutputStructure(to && to.structure));
    setOutputStatusMsg('');

    setTraceCardVisible(!!chatId());
    setChatTraceStatusMsg('');
    setExportTraceStatusMsg('');
    if (chatId()) {
      try {
        const cr = await fetchJson('/api/chats/' + encodeURIComponent(chatId()) + '?projectDir=' + encodeURIComponent(d));
        if (cr.status === 200 && cr.body && cr.body.chat) {
          const on = cr.body.chat.trace === true;
          setChatTraceOn(on);
          setChatTraceStatusMsg(on ? 'trace on' : 'trace off');
          setCanExportTrace(true);
        } else {
          setChatTraceStatusMsg('chat not found');
          setCanExportTrace(false);
        }
      } catch {
        setChatTraceStatusMsg('failed to load chat');
        setCanExportTrace(false);
      }
    } else {
      setChatTraceStatusMsg('Open from a chat to edit trace.');
    }

    setToolStatus({});

    try {
      const authz = await fetchJson('/api/tools/authorization?projectDir=' + encodeURIComponent(d));
      // Every tool this page can render, keyed the way the tree asks for it:
      // `file` is the family gate and each file operation is its own leaf, so
      // a leaf `off` override stays visible next to the family mode.
      const tools = (authz.status === 200 && authz.body && authz.body.tools) || {};
      const next = {};
      for (const group of TOOL_GROUPS) {
        if (!group.authKey) continue;
        const cfg = tools[group.authKey] || {};
        next[group.authKey] = { mode: cfg.mode || 'ask', allowlist: Array.isArray(cfg.allowlist) ? cfg.allowlist : [] };
        for (const name of group.tools) {
          if (name === group.authKey) continue;
          next[name] = tools[name] || null;
        }
      }
      setToolAuth(next);

      const mcp = authz.status === 200 && authz.body && authz.body.mcp;
      setMcpAuth({
        mode: (mcp && mcp.mode) || 'ask',
        allowlist: mcp && Array.isArray(mcp.allowlist) ? mcp.allowlist : [],
        servers: (mcp && mcp.servers && typeof mcp.servers === 'object') ? mcp.servers : {},
        tools: (mcp && mcp.tools && typeof mcp.tools === 'object') ? mcp.tools : {}
      });
      setMcpAuthStatusMsg('');
    } catch { /* keep ask + empty allowlist */ }

    try {
      const toolsRes = await fetchJson('/api/tools/list?projectDir=' + encodeURIComponent(d));
      if (toolsRes.status === 200 && Array.isArray(toolsRes.body.tools)) {
        setToolsCatalog(toolsRes.body.tools);
      }
    } catch { /* keep empty catalog */ }

    setAgentFilesStatusMsg('');

    try {
      const mr = await fetchJson('/api/mcp/servers?projectDir=' + encodeURIComponent(d));
      if (mr.status === 200) {
        const n = (mr.body.servers || []).length;
        setMcpSummaryMsg(n ? (n + (n === 1 ? ' server' : ' servers')) : 'no servers yet');
        if (Array.isArray(mr.body.servers)) setMcpServers(mr.body.servers);
      } else { setMcpSummaryMsg('—'); }
    } catch { setMcpSummaryMsg('—'); }

    try {
      const pr = await fetchJson('/api/prompts?projectDir=' + encodeURIComponent(d));
      if (pr.status === 200) {
        const n = (pr.body.prompts || []).length;
        setPromptsSummaryMsg(n ? (n + (n === 1 ? ' prompt' : ' prompts')) : 'no prompts yet');
      } else { setPromptsSummaryMsg('—'); }
    } catch { setPromptsSummaryMsg('—'); }

    try {
      const ar = await fetchJson('/api/agents?projectDir=' + encodeURIComponent(d));
      if (ar.status === 200) setAgentPresets(Array.isArray(ar.body.agents) ? ar.body.agents : []);
    } catch { /* keep empty list */ }

    setAgentFilesOn(cp.agentFiles !== false);
  setAgentFileNames(Array.isArray(cp.agentFileNames) ? cp.agentFileNames.map(String).filter(Boolean) : []);
  setAgentFileNamesText(Array.isArray(cp.agentFileNames) ? cp.agentFileNames.map(String).filter(Boolean).join('\n') : '');
  setAgentFileExtras([]);
  setSkillsOn(cp.skills !== false);

    setEditorText(JSON.stringify(cp, null, 2));
    setSaveDisabled(false);
    setRevertDisabled(false);
    if (resolvedRes.status === 200) {
      const redacted = JSON.parse(JSON.stringify(resolvedRes.body.resolved || {}));
      if (Array.isArray(redacted.providers)) {
        redacted.providers = redacted.providers.map((p) => {
          if (!p || typeof p !== 'object') return p;
          if (typeof p.apiKey === 'string') p.apiKey = p.apiKey ? '•••' : '';
          return p;
        });
      }
      setResolvedOutText(JSON.stringify(redacted, null, 2));
    }
    setGlobalStatus({ text: 'loaded', state: 'success' });
  }

  async function patchProject(patch, setStatusMsg, okMsg) {
    const d = dir();
    if (!d) { if (setStatusMsg) setStatusMsg('no project'); return false; }
    if (setStatusMsg) setStatusMsg('saving…');
    const r = await fetchJson('/api/settings/project', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ projectDir: d }, patch))
    });
    if (r.status !== 200) {
      if (setStatusMsg) setStatusMsg('HTTP ' + r.status);
      return false;
    }
    const nextProj = r.body.project || Object.assign({}, currentProject, patch);
    setCurrentProject(nextProj);
    setEditorText(JSON.stringify(nextProj, null, 2));
    if (setStatusMsg) setStatusMsg(okMsg || 'saved');
    return true;
  }

  async function onPromptSize(e) {
    const v = e && e.target ? e.target.value : '';
    setPromptSize(v);
    if (v) {
      await patchProject({ promptSize: v }, setPromptSizeStatusMsg, 'set to ' + v);
      return;
    }
    const d = dir();
    setPromptSizeStatusMsg('saving…');
    const r = await fetchJson('/api/settings/project', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: d, unset: ['promptSize'] })
    });
    if (r.status === 200) {
      const nextProj = r.body.project || {};
      setCurrentProject(nextProj);
      setEditorText(JSON.stringify(nextProj, null, 2));
      setPromptSizeStatusMsg('following the app default');
    } else {
      setPromptSizeStatusMsg('HTTP ' + r.status);
    }
  }

  async function saveToolOutput(size, structure) {
    const nextSize = normalizeOutputSize(size);
    const nextStructure = normalizeOutputStructure(structure);
    try {
      if (await patchProject({ toolOutput: { size: nextSize, structure: nextStructure } }, setOutputStatusMsg, 'saved')) {
        setOutputSize(nextSize);
        setOutputStructure(nextStructure);
      }
    } catch (err) {
      setOutputStatusMsg('save failed: ' + (err.message || String(err)));
    }
  }
  function onOutputSize(e) {
    return saveToolOutput(e && e.target ? e.target.value : outputSize, outputStructure);
  }
  function onOutputStructure(e) {
    return saveToolOutput(outputSize, e && e.target ? e.target.value : outputStructure);
  }

  async function onChatTraceChange(e) {
    if (!chatId()) return;
    const want = !!e.target.checked;
    setChatTraceOn(want);
    setChatTraceStatusMsg('saving…');
    const r = await fetchJson('/api/chats/' + encodeURIComponent(chatId()), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: dir(), trace: want })
    });
    if (r.status === 200) {
      const on = r.body && r.body.chat && r.body.chat.trace === true;
      setChatTraceOn(on);
      setChatTraceStatusMsg(on ? 'trace on' : 'trace off');
    } else {
      setChatTraceStatusMsg('HTTP ' + r.status);
      setChatTraceOn(!want);
    }
  }

  async function exportTrace() {
    if (!chatId()) return;
    setExportTraceStatusMsg('exporting trace…');
    const r = await fetchJson('/api/chats/' + encodeURIComponent(chatId()) + '/trace/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: dir() })
    });
    setExportTraceStatusMsg(r.status === 200 ? ('exported: ' + r.body.path) : ('export failed: HTTP ' + r.status));
  }


  async function deleteChat() {
    if (!chatId()) return;
    if (!confirm('Delete this chat? Its messages will be removed; any exported trace file will be kept.')) return;
    setChatTraceStatusMsg('deleting chat…');
    const r = await fetchJson('/api/chats/' + encodeURIComponent(chatId()) + '?projectDir=' + encodeURIComponent(dir()), { method: 'DELETE' });
    if (r.status === 200) {
      projectsReload.value++;
      back('projects');
    } else {
      setChatTraceStatusMsg('delete failed: HTTP ' + r.status);
    }
  }

  // Merge the authorization the server echoed after a write into the state
  // map. Only the keys the response actually carried are touched, so a save
  // of one control never resets its neighbours.
  function applyAuthorization({ tools, mcp } = {}) {
    if (tools) {
      const patch = {};
      for (const group of TOOL_GROUPS) {
        if (!group.authKey) continue;
        if (tools[group.authKey]) patch[group.authKey] = tools[group.authKey];
        for (const name of group.tools) {
          if (name !== group.authKey && tools[name]) patch[name] = tools[name];
        }
      }
      if (Object.keys(patch).length) setToolAuth((prev) => Object.assign({}, prev, patch));
    }
    if (mcp) setMcpAuth(mcp);
  }

  function saveAuthorization(patch, setStatusMsg) {
    const d = dir();
    setStatusMsg('saving…');
    // Confirm writes in tap order. Failed requests leave the last saved
    // controls intact; late responses cannot undo a newer successful tap.
    const write = authorizationWrites.current.then(async () => {
      try {
        const r = await fetchJson('/api/tools/authorization', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectDir: d, ...patch })
        });
        if (r.status !== 200) { setStatusMsg('HTTP ' + r.status); return false; }
        applyAuthorization(r.body);
        setStatusMsg('saved');
        return true;
      } catch (err) {
        setStatusMsg('save failed: ' + (err.message || String(err)));
        return false;
      }
    });
    authorizationWrites.current = write;
    return write;
  }

  // One write path for every native control on this page. `key` is the
  // authorization key the control edits (`shell`, `file`, `chats`,
  // `read_file`, `list_chats`, …) and also the status line the result lands on, so a
  // control never reports on a neighbour.
  function saveToolAuthorization(key, mode, allowlist, msgKey = key) {
    return saveAuthorization({ tools: { [key]: { mode, allowlist } } }, (text) => setToolMsg(msgKey, text));
  }

  // A family row's segment (and its group checkbox) edits the family gate and
  // every leaf that has no explicit override of its own, so the row settles on
  // the chosen mode instead of leaving a stale leaf behind.
  function pickFamilyGroupMode(groupId, newMode, msgKey = groupId) {
    const group = GROUP_BY_ID[groupId];
    if (!group || !group.authKey) return Promise.resolve(false);
    const family = toolAuth[group.authKey] || {};
    const allowlist = newMode === 'allow' ? [] : (family.allowlist || []);
    const names = [group.authKey].concat(group.tools.filter((name) => name !== group.authKey));
    // A binary leaf (ask_user) only knows Off / Ask: a family `allow` writes it
    // `ask`, which is the strongest thing it can honor. The server clamps the
    // same way, so an unclamped write would just leave a dead `allow` behind.
    const tools = Object.fromEntries(names.map((name) => [
      name,
      { mode: (newMode === 'allow' && isBinaryTool(name)) ? 'ask' : newMode, allowlist }
    ]));
    return saveAuthorization({ tools }, (text) => setToolMsg(msgKey, text));
  }

  // One leaf of a multi-tool family (a file operation, a chat or app
  // function) carries its own override next to the family gate. When the
  // family gate itself is Off and the user checks a leaf on, restore the
  // family gate to Ask and explicitly set any sibling leaves without an
  // override to Off so only the checked leaf turns on.
  function pickLeafMode(name, mode, allowlist) {
    const groupId = toolGroupId(name);
    const group = groupId ? GROUP_BY_ID[groupId] : null;
    const list = mode === 'allow' ? [] : (allowlist || (toolAuth[name] || {}).allowlist || []);
    if (mode !== 'off' && group && group.authKey) {
      const family = toolAuth[group.authKey] || {};
      if (family.mode === 'off') {
        const tools = {
          [group.authKey]: { mode: 'ask', allowlist: family.allowlist || [] },
          [name]: { mode: (mode === 'allow' && isBinaryTool(name)) ? 'ask' : mode, allowlist: list }
        };
        for (const sibling of group.tools) {
          if (sibling === name || sibling === group.authKey) continue;
          const sibAuth = toolAuth[sibling];
          if (!sibAuth || sibAuth.mode === 'off') {
            tools[sibling] = { mode: 'off', allowlist: (sibAuth && sibAuth.allowlist) || [] };
          }
        }
        return saveAuthorization({ tools }, (text) => setToolMsg(groupId, text));
      }
      }
      return saveToolAuthorization(name, mode, list, groupId || name);
  }

// ---- Web preview page handlers ----------------------------------------
// The webpreview capture endpoint is scoped to a chat (authorization and
// trace are keyed by projectDir + chatId). Resolve a chatId once so the
// dedicated page can capture without the user first opening a chat. It
// prefers the chat the page was opened from, then the most recently
// opened chat for the project.
async function resolvePreviewChat(seedId) {
const d = dir();
if (!d) return '';
if (seedId && seedId.trim()) return seedId.trim();
try {
const r = await fetchJson('/api/chats?projectDir=' + encodeURIComponent(d) + '&limit=1');
if (r.status === 200 && Array.isArray(r.body.chats) && r.body.chats.length) {
const id = r.body.chats[0].id;
if (id) setPreviewChatId(id);
return id || '';
}
} catch { /* leave the current seed */ }
return previewChatId || '';
}
// Capture a URL into the preview payload. Goes through the same
// /api/tools/webpreview endpoint the chat viewer re-captures on, so the
// project's webpreview authorization gate is honored. In Ask mode the
// endpoint returns 409 EAUTH_REQUIRED; we surface a hint instead of
// mounting the chat's authorization card (there is no transcript here).
async function capturePreview(url, viewport) {
const d = dir();
const cid = await resolvePreviewChat(previewChatId);
if (!d || !cid) { setPreviewStatusMsg('No chat available for this project.'); return null; }
setPreviewStatusMsg('Capturing preview…');
try {
const out = await requestWebpreview({ projectDir: d, chatId: cid, url, viewport: viewport || undefined });
if (out && out.ok && out.result && out.result.thumbnail) {
setPreviewPayload(out.result);
setPreviewViewOpen(true);
setPreviewStatusMsg('');
} else if (out) {
setPreviewStatusMsg((out.result && out.result.error) || out.error || 'capture failed');
} else {
setPreviewStatusMsg('capture failed');
}
return out;
} catch (e) {
if (e && e.code === 'EAUTH_REQUIRED') {
setPreviewStatusMsg('Web preview is Ask-gated — approve it in the chat to capture.');
} else {
setPreviewStatusMsg('Preview failed: ' + ((e && e.message) || String(e)));
}
return null;
}
}
function onPreviewSubmit(url) {
setPreviewUrl(url);
setPreviewPromptOpen(false);
return capturePreview(url);
}
function onPreviewRecapture(viewport) {
const url = previewUrl || (previewPayload && previewPayload.url);
if (!url) return Promise.resolve(null);
return capturePreview(url, viewport);
}
// Open a saved link: a live link frames the page with no capture, a
// screenshot link re-captures at its saved size.
function openPreviewLink(link) {
setPreviewUrl(link.url);
if (link.mode === 'live') {
const vp = parseVp(link.viewport);
setPreviewPayload({ ok: true, mode: 'live', url: link.url, title: link.title || hostOf(link.url), width: vp.w, height: vp.h, viewport: { id: link.viewport || 'phone', width: vp.w, height: vp.h }, capturedAt: new Date().toISOString() });
setPreviewViewOpen(true);
return;
}
capturePreview(link.url, link.viewport);
}
// The user adds a link by hand: saved to the list, nothing captured.
async function addPreviewLink(url) {
setAddLinkOpen(false);
const prev = previewLinks;
const host = hostOf(url);
const next = [{ url, title: host, mode: 'screenshot', viewport: 'phone', addedAt: new Date().toISOString() }, ...prev.filter(l => l.url !== url)].slice(0, 50);
setPreviewLinks(next);
if (!(await patchProject({ previewLinks: next }, setPreviewStatusMsg, 'Link added'))) setPreviewLinks(prev);
}
async function removePreviewLink(url) {
const prev = previewLinks;
const next = prev.filter(l => l.url !== url);
setPreviewLinks(next);
if (!(await patchProject({ previewLinks: next }, setPreviewStatusMsg, 'Link removed'))) setPreviewLinks(prev);
}
function openPreviewPrompt() {
setPreviewPromptOpen(true);
}
  function saveMcpAuthorization(patch) {
    return saveAuthorization({ mcp: patch }, setMcpAuthStatusMsg);
  }

  function pickServerAuthMode(slug, newMode) {
    const entry = mcpAuth.servers && mcpAuth.servers[slug];
    return saveMcpAuthorization({ servers: { [slug]: {
      mode: newMode,
      allowlist: newMode === 'allow' ? [] : (entry && Array.isArray(entry.allowlist) ? entry.allowlist : [])
    } } });
  }

  function clearServerAuthMode(slug) {
    return saveMcpAuthorization({ servers: { [slug]: null } });
  }

  function toggleMcpServerAuth(slug, checked) {
    if (!checked) return pickServerAuthMode(slug, 'off');
    const prefix = 'mcp__' + slug + '__';
    const tools = {};
    for (const [name, entry] of Object.entries((mcpAuth && mcpAuth.tools) || {})) {
      if (name.startsWith(prefix) && entry && entry.mode === 'off') tools[name] = null;
    }
    const sharedMode = (mcpAuth && mcpAuth.mode) || 'ask';
    const serverEntry = mcpAuth && mcpAuth.servers && mcpAuth.servers[slug];
    const allowlist = serverEntry && Array.isArray(serverEntry.allowlist) ? serverEntry.allowlist : [];
    const patch = {};
    // Only touch the server override if the server is currently Off; if the
    // server is already Ask or Allow (e.g. indeterminate because some child
    // tools are Off), preserve the server's mode and only clear the Off leaves.
    const effMode = (serverEntry && serverEntry.mode) ? serverEntry.mode : sharedMode;
    if (effMode === 'off') {
      patch.servers = { [slug]: sharedMode === 'off' ? { mode: 'ask', allowlist } : null };
    }
    if (Object.keys(tools).length) patch.tools = tools;
    if (!Object.keys(patch).length) return Promise.resolve(true);
    return saveMcpAuthorization(patch);
  }

  function pickMcpToolMode(toolName, mode, allowlist = []) {
    if (mode === 'off') {
      return saveMcpAuthorization({ tools: { [toolName]: { mode: 'off', allowlist } } });
    }
    const slug = toolName.startsWith('mcp__') ? toolName.slice(5).split('__')[0] : '';
    const serverEntry = slug && mcpAuth.servers && mcpAuth.servers[slug];
    const sharedMode = (mcpAuth && mcpAuth.mode) || 'ask';
    const effMode = (serverEntry && serverEntry.mode) ? serverEntry.mode : sharedMode;
    const patch = { tools: { [toolName]: { mode, allowlist: mode === 'allow' ? [] : allowlist } } };
    if (slug && effMode === 'off') {
      const prefix = 'mcp__' + slug + '__';
      const server = (mcpServers || []).find((s) => s && (s.slug || s.id) === slug);
      let serverTools = (toolsCatalog || []).filter((t) => t && t.kind === 'mcp' && t.source === slug).map((t) => t.name);
      if (!serverTools.length && server && Array.isArray(server.tools)) {
        serverTools = server.tools.map((t) => {
          const rawName = typeof t === 'string' ? t : (t && t.name);
          if (!rawName) return null;
          const composed = t && typeof t === 'object' && t.composedName;
          return composed || (rawName.startsWith(prefix) ? rawName : prefix + rawName);
        }).filter(Boolean);
      }
      for (const sibling of serverTools) {
        if (sibling === toolName) continue;
        const sibEntry = mcpAuth.tools && mcpAuth.tools[sibling];
        if (!sibEntry || !sibEntry.mode || sibEntry.mode === 'off') {
          patch.tools[sibling] = { mode: 'off', allowlist: [] };
        }
      }
      if (serverEntry && serverEntry.mode === 'off' && sharedMode !== 'off') {
        patch.servers = { [slug]: null };
      } else {
        patch.servers = { [slug]: { mode: 'ask', allowlist: [] } };
      }
    }
    return saveMcpAuthorization(patch);
  }

  function toggleMcpToolAuth(toolName, checked) {
    if (!checked) {
      return saveMcpAuthorization({ tools: { [toolName]: { mode: 'off', allowlist: [] } } });
    }
    const slug = toolName.startsWith('mcp__') ? toolName.slice(5).split('__')[0] : '';
    const serverEntry = slug && mcpAuth.servers && mcpAuth.servers[slug];
    const sharedMode = (mcpAuth && mcpAuth.mode) || 'ask';
    const effMode = (serverEntry && serverEntry.mode) ? serverEntry.mode : sharedMode;
    const patch = { tools: { [toolName]: null } };
    if (slug && effMode === 'off') {
      const prefix = 'mcp__' + slug + '__';
      const server = (mcpServers || []).find((s) => s && (s.slug || s.id) === slug);
      let serverTools = (toolsCatalog || []).filter((t) => t && t.kind === 'mcp' && t.source === slug).map((t) => t.name);
      if (!serverTools.length && server && Array.isArray(server.tools)) {
        serverTools = server.tools.map((t) => {
          const rawName = typeof t === 'string' ? t : (t && t.name);
          if (!rawName) return null;
          const composed = t && typeof t === 'object' && t.composedName;
          return composed || (rawName.startsWith(prefix) ? rawName : prefix + rawName);
        }).filter(Boolean);
      }
      for (const sibling of serverTools) {
        if (sibling === toolName) continue;
        const sibEntry = mcpAuth.tools && mcpAuth.tools[sibling];
        if (!sibEntry || !sibEntry.mode || sibEntry.mode === 'off') {
          patch.tools[sibling] = { mode: 'off', allowlist: [] };
        }
      }
      if (serverEntry && serverEntry.mode === 'off' && sharedMode !== 'off') {
        patch.servers = { [slug]: null };
      } else {
        patch.servers = { [slug]: { mode: 'ask', allowlist: [] } };
      }
    }
    return saveMcpAuthorization(patch);
  }

  async function saveAgentFiles(enabled, names) {
    setAgentFilesStatusMsg('saving…');
    const patch = { agentFiles: enabled };
    if (names.length) patch.agentFileNames = names;
    else patch.unset = ['agentFileNames'];
    const r = await fetchJson('/api/settings/project', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ projectDir: dir() }, patch))
    });
    if (r.status === 200) {
      const nextProj = r.body.project || Object.assign({}, currentProject, patch);
      setCurrentProject(nextProj);
      setEditorText(JSON.stringify(nextProj, null, 2));
      setAgentFilesStatusMsg('saved');
    } else {
      setAgentFilesStatusMsg('HTTP ' + r.status);
    }
  }
  function onAgentFilesToggle(e) {
    const checked = e.target.checked;
    setAgentFilesOn(checked);
    saveAgentFiles(checked, agentFileNames);
  }

  function onAgentFileNamesChange(names) {
    // Keep every name that was on screen as a row, so an unchecked file
    // can be checked again before the page is left.
    const shown = (agentFileNames.length ? agentFileNames : DEFAULT_AGENT_FILE_NAMES).concat(agentFileExtras);
    const on = names.length ? names : DEFAULT_AGENT_FILE_NAMES;
    setAgentFileExtras(shown.filter((n, i) => !on.includes(n) && shown.indexOf(n) === i));
    setAgentFileNames(names);
    setAgentFileNamesText(names.join('\n'));
    saveAgentFiles(agentFilesOn, names);
  }

  const [debouncer] = useState(() => {
    let t = null;
    return (fn) => {
      if (t) clearTimeout(t);
      t = setTimeout(fn, 350);
    };
  });
  function onAgentFileNamesInput(e) {
    const v = e.target.value;
    const names = v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    setAgentFileNamesText(v);
    setAgentFileNames(names);
    setAgentFilesStatusMsg('…');
    debouncer(() => saveAgentFiles(agentFilesOn, names));
  }

  function onAgentFilePicked(relPath) {
    setAgentFilePickerOpen(false);
    if (!relPath) return;
    const current = agentFileNames.length ? agentFileNames : DEFAULT_AGENT_FILE_NAMES;
    if (current.includes(relPath)) return;
    onAgentFileNamesChange(current.concat(relPath));
  }

  async function saveRaw() {
    const d = dir();
    if (!d) { setEditorStatusMsg('no project'); return; }
    if (dbBacked) { setEditorStatusMsg('DB-backed — settings save automatically'); return; }
    let parsed;
    try { parsed = JSON.parse(editorText || '{}'); }
    catch (e) { setEditorStatusMsg('invalid JSON: ' + e.message); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setEditorStatusMsg('must be a JSON object');
      return;
    }
    const unset = Object.keys(currentProject).filter((key) => !Object.prototype.hasOwnProperty.call(parsed, key));
    setSaveDisabled(true);
    try {
    const r = await fetchJson('/api/settings/project', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      // The endpoint merges patches; removed editor keys need its explicit
      // unset list. Request scope must never come from the edited JSON.
      body: JSON.stringify({ ...parsed, projectDir: d, unset })
    });
    if (r.status !== 200) { setEditorStatusMsg('HTTP ' + r.status); return; }
    await load(d);
    setEditorStatusMsg('saved');
    } catch (err) {
    setEditorStatusMsg('save failed: ' + (err.message || String(err)));
    } finally {
    setSaveDisabled(false);
    }
  }

  function revertRaw() {
    setEditorText(JSON.stringify(currentProject, null, 2));
    setEditorStatusMsg('reverted');
  }
  async function onStorageToggle(e) {
    const want = !!e.target.checked;
    const d = dir();
    if (!d) { setStorageStatusMsg('no project'); return; }
    setStorageStatusMsg('saving…');
    try {
      const res = await setProjectStorage(d, want);
      setDbBacked(res.dbBacked);
      setProjectPath(res.path || d);
      setCurrentProject(res.project);
      setEditorText(JSON.stringify(res.project, null, 2));
      setStorageStatusMsg(res.dbBacked ? 'stored in app DB' : 'stored in .mouaif.json');
    } catch (err) {
      setStorageStatusMsg('save failed: ' + (err && err.message ? err.message : err));
    }
  }

  useEffect(() => {
    const seed = (initialDir && initialDir.trim())
      || (activeProject.value && activeProject.value.dir)
      || '';
    if (seed) load(seed).catch((err) => setGlobalStatus({ text: 'load failed: ' + err.message, state: 'error' }));
    else setGlobalStatus({ text: 'open this from a project card', state: 'error' });
  }, [initialDir]);

  function buildSettingsToolGroups(catalog) {
    const groups = [];
    const isOn = (mode) => mode !== 'off';
    const leaf = (t, extra) => Object.assign({
      id: t.name,
      name: t.name,
      description: shortDesc(t.description),
      title: t.description || ''
    }, extra || {});

    groups.push({
    id: 'skills',
    name: 'Skills',
    description: 'Inject matching project skills into chats',
    title: 'Agent Skills stored in .agents/skills/*/SKILL.md. Off locks them out of every chat; on lets each chat opt out, skill by skill.',
    checked: skillsOn,
    tools: [{
      id: 'skills',
      name: 'Skills',
      description: 'Inject matching project skills into chats',
      checked: skillsOn
    }],
    extra: skillsStatusMsg ? h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, skillsStatusMsg) : null
    });

    // One row per group in the app-wide model (../toolGroups.js). The row and
    // its children are driven entirely by that model, so this page never
    // enumerates the tools itself: a tool that moves between groups shows up
    // here (and in the chat tree) with no change to this file.
    for (const group of TOOL_GROUPS) {
    const members = (catalog || []).filter((t) => t && group.tools.includes(t.name));
    if (!members.length) continue;
    const key = group.authKey;
    const family = toolAuth[key] || { mode: 'ask', allowlist: [] };
    const label = group.name;
    const binary = isBinaryTool(group.id);
    const childTools = members.map((tool) => {
    // A leaf carries its own override until the family mode moves it;
    // a leaf without one reads the family mode, so the row and its
    // children always agree on screen. A family-level `off` disables
    // every leaf, matching effectiveConfig on the server.
    const leafAuth = toolAuth[tool.name];
    // A binary leaf (`ask_user`) narrows to Off / Ask on its own row
    // even when its family row carries the full three-way segment:
    // a family `allow` shows as Ask, the strongest mode it honors.
    const leafBinary = isBinaryTool(tool.name);
    const inherited = family.mode;
    const rawMode = inherited === 'off'
      ? 'off'
      : ((leafAuth && leafAuth.mode) || inherited);
    const mode = leafBinary && rawMode === 'allow' ? 'ask' : rawMode;
    return leaf(tool, {
    checked: isOn(mode),
    control: h(ToolAuthSeg, {
    tool: tool.name, mode, allowlist: (leafAuth && leafAuth.allowlist) || family.allowlist,
    namePrefix: 'sp', modes: leafBinary ? ASK_USER_MODE_CHOICES : TOOL_MODE_CHOICES,
    onPick: (next, list) => (group.tools.length > 1
    ? pickLeafMode(tool.name, next, list)
    : saveToolAuthorization(tool.name, next, list, group.id))
    })
    });
    });
    groups.push({
      id: group.id,
      name: group.name,
      // A single tool shows its own description; a multi-tool family
      // names what it covers (same rule as the chat tree).
      description: shortDesc(members.length === 1 ? members[0].description : (group.description || '')),
      title: (members.length === 1 ? members[0].description : group.description) || '',
      checked: childTools.length ? childTools.every((t) => t.checked) : isOn(family.mode),
      control: toolModeSegs(label, segMode(family.mode), (mode) => pickFamilyGroupMode(group.id, mode), [
      { value: 'off', label: 'Off' },
      { value: 'ask', label: 'Ask' },
      ...(binary ? [] : [{ value: 'allow', label: 'Allow' }])
      ]),
      tools: childTools,
      extra: toolStatus[group.id] ? h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, toolStatus[group.id]) : null
    });
    }

    const servers = (mcpServers || []).filter((s) => s && s.id);
    if (servers.length) {
    for (const server of servers) {
      const slug = server.slug || server.id;
      const prefix = 'mcp__' + slug + '__';
      const entry = mcpAuth.servers && mcpAuth.servers[slug];
      const overridden = !!(entry && entry.mode);
      const effMode = overridden ? entry.mode : (mcpAuth.mode || 'ask');
      let serverTools = (toolsCatalog || []).filter((t) => t && t.kind === 'mcp' && t.source === slug);
      // Stopped servers contribute no live catalog entries — fall
      // back to the cached tool list on the server record so the
      // group never loses its child checkboxes in project settings.
      if (!serverTools.length && Array.isArray(server.tools)) {
      serverTools = server.tools.map((t) => {
        const rawName = typeof t === 'string' ? t : (t && t.name);
        if (!rawName) return null;
        const composed = t && typeof t === 'object' && t.composedName;
        return {
        name: composed || (rawName.startsWith(prefix) ? rawName : prefix + rawName),
        kind: 'mcp',
        source: slug,
        description: (t && t.description) || ''
        };
      }).filter(Boolean);
      }
      const toolCount = serverTools.length;
      const mcpChildTools = serverTools.map((tool) => {
      const toolEntry = mcpAuth.tools && mcpAuth.tools[tool.name];
      const mode = (effMode === 'off') ? 'off' : (toolEntry && toolEntry.mode ? toolEntry.mode : effMode);
      const allowlist = (toolEntry && Array.isArray(toolEntry.allowlist))
      ? toolEntry.allowlist
      : ((entry && Array.isArray(entry.allowlist)) ? entry.allowlist : (Array.isArray(mcpAuth.allowlist) ? mcpAuth.allowlist : []));
      const displayName = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
      return leaf(tool, {
      name: displayName,
      checked: mode !== 'off',
      control: h(ToolAuthSeg, {
        tool: tool.name,
        name: displayName,
        mode,
        allowlist,
        namePrefix: 'sp-mcp-' + slug + '-leaf',
        modes: TOOL_MODE_CHOICES,
        onPick: (next, list) => pickMcpToolMode(tool.name, next, list)
      })
      });
      });
      groups.push({
      // Key the group by the *slug* (canonical override key), not the
      // id. The checkbox toggle below (`toggleMcpServerAuth(groupId
      // .slice(4))`) writes the per-server override under this key, and
      // McpAuthSeg + effMode read it back from the same slug. Using the
      // id here (a hyphenated display id like `chrome-debug`) writes the
      // override under a different key than the underscore slug the rest
      // of the tree reads (`chrome_debug`), so a toggled-off checkbox
      // never reflected its off state.
      id: 'mcp-' + slug,
      name: server.name || server.id,
      description: (server.status || 'stopped') + (toolCount ? ' · ' + toolCount + (toolCount === 1 ? ' tool' : ' tools') : '')
        + (overridden ? ' · override: ' + segMode(effMode) : ' · default (' + segMode(effMode) + ')'),
      checked: effMode !== 'off' && (!mcpChildTools.length || mcpChildTools.every((t) => t.checked)),
      // MCP lifecycle state for the reload control (same fields the
      // chat tools card threads): a stopped-but-enabled server shows
      // the start button; a disabled (off) one never does.
      status: server.status || 'stopped',
      enabled: effMode !== 'off',
      serverId: server.id,
      control: h(McpAuthSeg, {
        name: server.name || server.id,
        slug,
        servers: mcpAuth.servers,
        shared: mcpAuth,
        namePrefix: 'sp-mcp',
        onSave: (patch) => {
        if (!patch || !patch.servers) return;
        const key = Object.keys(patch.servers)[0];
        const val = patch.servers[key];
        if (val == null) clearServerAuthMode(key);
        else saveMcpAuthorization({ servers: { [key]: val } });
        }
      }),
      tools: mcpChildTools,
      extra: mcpAuthStatusMsg ? h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, mcpAuthStatusMsg) : null
      });
    }
    }

    return groups;
  }

  async function onReloadMcpServer(group) {
    const d = dir();
    const id = group && group.serverId;
    if (!d || !id) return;
    group.reloadBusy = true;
    setGlobalStatus({ text: 'starting server…', state: 'busy' });
    let ok = false;
    let reason = '';
    try {
    const r = await fetchJson('/api/mcp/servers/' + encodeURIComponent(id) + '/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: d })
    });
    ok = r.status === 200;
    if (!ok && r.body && r.body.error) reason = r.body.error;
    } catch { /* ok stays false */ }
    group.reloadBusy = false;
    setGlobalStatus(ok
    ? { text: 'server started', state: 'ok' }
    : { text: reason || 'start failed — check Server command/URL', state: 'error' });
    load(d);
  }
  async function toggleSettingsGroup(groupId, checked) {
    const mode = checked ? 'ask' : 'off';
    if (groupId === 'skills') {
      const prev = skillsOn;
      setSkillsOn(checked);
      const ok = await patchProject({ skills: checked }, setSkillsStatusMsg, 'saved');
      if (!ok) setSkillsOn(prev);
    }
    // Every native group row is a shortcut for Off <-> Ask on its own gate
    // (single tools and multi-tool families alike).
    else if (GROUP_BY_ID[groupId] && GROUP_BY_ID[groupId].gated === false) { /* no gate to flip */ }
    else if (GROUP_BY_ID[groupId]) return pickFamilyGroupMode(groupId, mode);
    else if (groupId.startsWith('mcp-')) return toggleMcpServerAuth(groupId.slice(4), checked);
  }

  // What the model receives for a representative file-tool result under the
// selected { size, structure } pair. This mirrors src/toolFeedback.js for
// ASCII text: structure first, then the byte cap, then 75/25 head-tail
// truncation with the standard marker.
function exampleFor(size, structure) {
const SIZE_MULTIPLIER = { 'very-small': 0.25, average: 1, full: 4, extensive: Infinity };
const BASE_MAX_BYTES = 64 * 1024;
const MIN_MAX_BYTES = 4 * 1024;
const utf8Len = (s) => new TextEncoder().encode(s).length;
// A representative `list_files` result from a monorepo-shaped project: one
// `# Listing`/`# Count` header, then the files as an indented tree with
// every shared path prefix printed once — no JSON envelope. Rather than
// spelling every directory out, the tree is a small cross-product of a
// few hand-picked roots, domain prefixes, module stems and variants, so a
// handful of lines expands into hundreds of directories and comfortably
// exceeds every finite size cap.
const dirRows = [];
function addDir(dir, names) {
dirRows.push('# ' + dir);
for (const name of names) dirRows.push('  ' + name);
}
// Hand-written spine: the top of the listing reads like a real project.
addDir('bin/', ['mouaif.js', 'mouaif-mcp.js']);
addDir('src/', ['index.js', 'cli.js', 'server.js', 'ai.js', 'settings.js', 'toolFeedback.js']);
addDir('frontend/src/', ['main.jsx', 'api.js', 'router.js', 'virtual-list.js']);
addDir('frontend/src/styles/', ['index.css', 'chat.css', 'inspector.css']);
addDir('docs/features/', ['file-tools.md', 'shell-tool.md', 'tool-output.md', 'trace.md']);
// The bulk of the sample is one nested loop — module stems × domain
// prefixes × variants × sub-concerns. Each resulting directory holds the
// same unit of files, so the combinations grow multiplicatively while the
// source stays tiny: ~14 stems × 4 prefixes × 4 variants × 4 concerns is
// ~900 directories / ~5.4k files, comfortably past every finite size cap.
const moduleStems = ['auth', 'chat', 'billing', 'search', 'push', 'settings', 'telemetry', 'caching', 'uploads', 'sync', 'onboarding', 'metrics', 'threads', 'webhooks'];
const domainPrefixes = ['src/features/', 'src/components/', 'src/routes/', 'tests/unit/'];
const variants = ['', '-core', '-ui', '-shared'];
const concerns = ['', 'data', 'logic', 'view'];
const unitFiles = ['index.js', 'actions.js', 'reducer.js', 'types.ts', 'hooks.js', 'schema.ts'];
for (const prefix of domainPrefixes) {
for (const stem of moduleStems) {
for (const variant of variants) {
for (const concern of concerns) {
addDir(prefix + stem + variant + (concern ? '/' + concern : '') + '/', unitFiles);
}
}
}
}
// Rebuild a flat entry list from the sample so we can re-render it in
// either layout (this mirrors src/tools/files.js).
const entries = [];
let curDir = '';
for (const row of dirRows) {
  if (row.startsWith('# ')) curDir = row.slice(2);
  else entries.push({ path: curDir + row.trim() });
}
const fileCount = entries.length;
const header = '# Listing: **/*.{js,jsx,ts,tsx,md,css}\n# Count: ' + fileCount + '\n# Skipped: 12';
const struct = normalizeOutputStructure(structure);

let body;
if (struct === 'json') {
  body = JSON.stringify({ entries, skipped: 12, truncated: false, cap: 5000, pattern: '**/*.{js,jsx,ts,tsx,md,css}' });
} else {
  // tree (default) — indented hierarchy, shared path prefixes printed once.
  const treeLines = [];
  let prev = [];
  for (const e of entries) {
    const parts = e.path.split('/');
    const name = parts[parts.length - 1];
    const dirs = parts.slice(0, -1);
    let shared = 0;
    while (shared < dirs.length && shared < prev.length && dirs[shared] === prev[shared]) shared++;
    for (let i = shared; i < dirs.length; i++) treeLines.push('  '.repeat(i) + dirs[i] + '/');
    treeLines.push('  '.repeat(dirs.length) + name);
    prev = dirs;
  }
  body = header + '\n\n' + treeLines.join('\n');
}

// size: byte-budget cap against the base 64 KiB. `extensive` never caps.
    const mult = SIZE_MULTIPLIER[normalizeOutputSize(size)];
    if (mult === Infinity) return body;
    const cap = Math.max(MIN_MAX_BYTES, Math.floor(BASE_MAX_BYTES * mult));
    const bytes = utf8Len(body);
    if (bytes <= cap) return body;

    // head/tail truncation with the standard marker (75% head, 25% tail).
    const marker = '\n\n...[tool feedback truncated; original ' + bytes + ' bytes]...\n\n';
    const payload = Math.max(0, cap - utf8Len(marker));
    const headBudget = Math.floor(payload * 0.75);
    const tailBudget = payload - headBudget;
    return body.slice(0, headBudget) + marker + body.slice(body.length - tailBudget);
  }

  if (page === 'output') return h(Fragment, null,
h('div', { class: 'view-head' },
h('a', { href: settingsLink('settings/project', navContext()), class: 'view-back', 'aria-label': 'Back to project settings' }, '←'),
h('h2', { class: 'view-title' }, 'File tool options')
),
    h('section', { class: 'settings-project' },
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
          sectionIcon('tools'),
          h('span', null, 'Tool output')
        ),
              h('p', { class: 'hint hint--compact' }, 'How each tool result is structured before it reaches the model. Applies to file tools and all native/MCP tool output.')
),
h('ul', { class: 'group__list' },
h('li', { class: 'settings-project__item' },
h('div', { class: 'settings-project__item-main' },
h('label', { class: 'settings-project__item-title', for: 'sp-output-size' }, 'Output size'),
h('div', { class: 'settings-project__item-note' }, 'How much native and MCP tool output reaches the model before truncation.')
),
h('select', { class: 'input settings-project__select', id: 'sp-output-size', value: normalizeOutputSize(outputSize), onChange: onOutputSize, disabled: outputStatusMsg === 'saving…' },
  Object.entries(OUTPUT_SIZES).map(([value, meta]) => h('option', { value }, meta.label))
)
),
h('li', { class: 'settings-project__item' },
h('div', { class: 'settings-project__item-main' },
h('label', { class: 'settings-project__item-title', for: 'sp-output-structure' }, 'Layout'),
h('div', { class: 'settings-project__item-note' }, 'How file-listing results (list_files, search_files) are shaped for the model.'),
h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, outputStatusMsg)
),
          h('select', { class: 'input settings-project__select', id: 'sp-output-structure', value: normalizeOutputStructure(outputStructure), onChange: onOutputStructure, disabled: outputStatusMsg === 'saving…' },
            Object.entries(OUTPUT_STRUCTURES).map(([value, meta]) => h('option', { value }, meta.label))
          )
        )
      ),
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title' }, 'Stored value'),
        h('p', { class: 'hint hint--compact' }, 'This is the exact ', h('code', null, 'toolOutput'), ' object written to ', h('code', null, '.mouaif.json'), ' when you change the profile.'),
        h('pre', { class: 'settings__out' }, JSON.stringify({ toolOutput: { size: outputSize, structure: outputStructure } }, null, 2))
      ),
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title' }, 'Example'),
        h('p', { class: 'hint hint--compact' }, 'What the model would receive for a sample ', h('code', null, 'list_files'), ' result from a realistic monorepo tree, rendered in the selected layout. The sample is sized so the finite size caps show the truncation marker:'),
        h('pre', { class: 'settings__out' }, exampleFor(outputSize, outputStructure))
)
)
);
  if (page === 'preview') return h(Fragment, null,
h('div', { class: 'view-head' },
h('a', {
href: settingsLink('settings/project', navContext()),
class: 'view-back',
'aria-label': 'Back to project settings'
}, '←'),
h('h2', { class: 'view-title' }, 'Web preview')
),
  h('section', { class: 'settings-project' },
  h('div', { class: 'group settings-project__section' },
  h('div', { class: 'group__title settings-project__section-title' },
  sectionIcon('tools'),
  h('span', null, 'Capture'),
  h('details', { class: 'settings-project__info' },
  h('summary', { 'aria-label': 'About web preview capture' }, '?'),
  h('div', { class: 'settings-project__info-body' },
  h('p', null, 'Capture a screenshot of a web URL in the Inspector debug Chrome and open it in the full-screen viewer. The same screenshot the AI can refresh with the ', h('code', null, 'webpreview'), ' tool.'),
  h('p', null, 'This page respects the project’s ', h('code', null, 'webpreview'), ' authorization gate: in Ask mode the capture is hinted to approve it in the chat.')
  )
  )
  ),
  h('ul', { class: 'group__list' },
  h('li', { class: 'settings-project__item settings-project__item--col' },
  h('div', { class: 'settings-project__item-row' },
  h('div', { class: 'settings-project__item-main' },
  h('label', { class: 'settings-project__item-title', for: 'sp-preview-url' }, 'URL'),
  h('div', { class: 'settings-project__item-note' }, 'An http(s) web page to capture.'),
  h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, previewStatusMsg)
  ),
  h('button', {
  class: 'btn btn--primary settings-project__preview-capture',
  type: 'button',
  onClick: openPreviewPrompt,
  'aria-label': 'Capture a web preview'
  }, 'Capture…')
  ),
  previewPayload
  ? h('div', { class: 'settings-project__preview-shots' },
  h('button', {
  class: 'settings-project__preview-thumb',
  type: 'button',
  onClick: () => setPreviewViewOpen(true),
  'aria-label': 'Open full preview of ' + (previewPayload.title || previewPayload.url || 'the captured page')
  },
  h('img', { src: previewPayload.thumbnail, alt: 'Preview of ' + (previewPayload.title || previewPayload.url || 'the captured page'), draggable: 'false', decoding: 'async' })
  )
  )
  : null
  )
  )
  ),
  h('div', { class: 'group settings-project__section' },
  h('div', { class: 'group__title settings-project__section-title' },
  sectionIcon('tools'),
  h('span', null, 'Links'),
  previewLinks.length ? h('span', { class: 'plinks__count' }, String(previewLinks.length)) : null,
  h('button', { class: 'plinks__add', type: 'button', onClick: () => setAddLinkOpen(true), 'aria-label': 'Add a link' }, '+ Add')
  ),
  previewLinks.length
  ? h('ul', { class: 'plinks', 'aria-label': 'Previewed links' },
  previewLinks.map(link => h('li', { class: 'plinks__item', key: link.url },
  h('button', { class: 'plinks__open', type: 'button', onClick: () => openPreviewLink(link), 'aria-label': 'Open preview of ' + (link.title || link.url) },
  h('span', { class: 'plinks__tile', style: { '--plink-hue': String(hueOf(hostOf(link.url))) }, 'aria-hidden': 'true' }, initialOf(link)),
  h('span', { class: 'plinks__text' },
  h('span', { class: 'plinks__title' }, link.title || hostOf(link.url)),
  h('span', { class: 'plinks__url' }, shortUrl(link.url))
  ),
  h('span', { class: 'plinks__meta' },
  h('span', { class: 'plinks__badge' + (link.mode === 'live' ? ' plinks__badge--live' : '') }, link.mode === 'live' ? 'Live' : 'Shot'),
  link.addedAt ? h('span', { class: 'plinks__time' }, timeAgo(link.addedAt)) : null
  )
  ),
  h('button', { class: 'plinks__remove', type: 'button', onClick: () => removePreviewLink(link.url), 'aria-label': 'Remove ' + (link.title || link.url) }, '×')
  ))
  )
  : h('div', { class: 'plinks__empty' },
  h('span', { class: 'plinks__empty-icon', 'aria-hidden': 'true' }, '◎'),
  h('p', null, 'No links yet. Tap ', h('strong', null, '+ Add'), ', or ask the agent to save one.')
  )
  ),
  ),
  addLinkOpen
  ? h(PreviewUrlPrompt, { title: 'Add a link', subtitle: 'Saved to this project’s list', submitLabel: 'Add', hint: 'Nothing is captured now; tap the link later to preview it.', onSubmit: addPreviewLink, onClose: () => setAddLinkOpen(false) })
  : null,
  previewPromptOpen
  ? h(PreviewUrlPrompt, {
  onSubmit: onPreviewSubmit,
  onClose: () => setPreviewPromptOpen(false)
  })
  : null,
  previewViewOpen && previewPayload
  ? h(WebpreviewModal, {
  preview: previewPayload,
  onClose: () => setPreviewViewOpen(false),
  onRecapture: onPreviewRecapture
})
: null
)
;
if (page === 'toolView') return h(Fragment, null,
  h('div', { class: 'view-head' },
    h('a', { href: settingsLink('settings/project', navContext()), class: 'view-back', 'aria-label': 'Back to project settings' }, '←'),
    h('h2', { class: 'view-title' }, 'Chat tool list')
  ),
  h('section', { class: 'settings-project' },
    h(ToolViewEditor, {
      view: toolView,
      groups: buildToolGroups(toolsCatalog, mcpServers, null),
      loading: !toolsCatalog.length,
      status: toolViewStatusMsg,
      onChange: saveToolView
    })
  )
);
if (page === 'agentFiles') return h(Fragment, null,
  h('div', { class: 'view-head' },
    h('a', { href: settingsLink('settings/project', navContext()), class: 'view-back', 'aria-label': 'Back to project settings' }, '←'),
    h('h2', { class: 'view-title' }, 'Agent files')
  ),
  h('section', { class: 'settings-project' },
    h('div', { class: 'group settings-project__section' },
      h('div', { class: 'group__title settings-project__section-title' },
        sectionIcon('files'),
        h('span', null, 'Agent files'),
        h('details', { class: 'settings-project__info' },
          h('summary', { 'aria-label': 'About agent files' }, '?'),
          h('div', { class: 'settings-project__info-body' },
            h('p', null, 'Agent files are markdown files at the project root that get injected into the model’s context at the start of every chat. Use them for project conventions, architecture notes, or standing instructions. Turning this off locks them off for every chat; when it is on, a chat can still opt out individually.')
          )
        )
      ),
      h('ul', { class: 'group__list' },
        h('li', { class: 'settings-project__item settings-project__item--col' },
          h('div', { class: 'settings-project__item-row' },
            h('div', { class: 'settings-project__item-main' },
              h('label', { class: 'settings-project__item-title', for: 'sp-agent-files' }, 'Inject agent files into chats'),
              h('div', { class: 'settings-project__item-note' },
                'Project-wide gate for instruction files at the project root (e.g. AGENTS.md, CLAUDE.md). Off locks them out of every chat; on lets each chat opt out. ',
                h('span', { class: 'settings-project__item-status', 'aria-live': 'polite' }, agentFilesStatusMsg)
              )
            ),
            h('label', { class: 'switch' },
              h('input', {
                id: 'sp-agent-files',
                type: 'checkbox',
                role: 'switch',
                checked: agentFilesOn,
                'aria-checked': agentFilesOn ? 'true' : 'false',
                onChange: onAgentFilesToggle
              }),
              h('span', { class: 'switch__track', 'aria-hidden': 'true' }, h('span', { class: 'switch__thumb' }))
            )
          )
        ),
        h('li', { class: 'settings-project__item settings-project__item--col' },
          h('div', { class: 'settings-project__item-main' },
            h('label', { class: 'settings-project__item-title', for: 'sp-agent-file-names' }, 'File names to look for'),
            h('div', { class: 'settings-project__item-note' },
              'One file name or pattern per line, relative to the project root: docs/*.md matches the markdown files in docs, **/AGENTS.md every AGENTS.md. Leave empty to use the defaults (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md). The list below shows the same lines and what they find: uncheck one to remove its line, check it to add it back.'
            )
          ),
          h('div', { class: 'settings-project__afn-row' },
            h('textarea', {
              class: 'input settings-project__mono settings-project__afn-text',
              id: 'sp-agent-file-names',
              rows: 3,
              spellcheck: false,
              placeholder: 'AGENTS.md\nCLAUDE.md\n.github/copilot-instructions.md',
              value: agentFileNamesText,
              onInput: onAgentFileNamesInput
            }),
            h('button', {
              class: 'btn btn--ghost settings-project__afn-pick',
              type: 'button',
              onClick: () => setAgentFilePickerOpen(true)
            }, 'Pick file…')
          ),
          h(AgentFileList, {
            projectDir: dir(),
            names: agentFileNames,
            extraNames: agentFileExtras,
            onChange: onAgentFileNamesChange
          })
        )
      )
    ),
    agentFilePickerOpen && h(AgentFilePicker, {
      projectDir: dir(),
      onPick: onAgentFilePicked,
      onClose: () => setAgentFilePickerOpen(false)
    })
  )
);
if (page === 'technical') return h(Fragment, null,
h('div', { class: 'view-head' },
h('a', { href: settingsLink('settings/project', navContext()), class: 'view-back', 'aria-label': 'Back to project settings' }, '←'),
h('h2', { class: 'view-title' }, 'Technical details')
),
    h('section', { class: 'settings-project' },
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
          sectionIcon('files'),
          h('span', null, 'Project settings storage'),
          h('details', { class: 'settings-project__info' },
            h('summary', { 'aria-label': 'About project settings storage' }, '?'),
            h('div', { class: 'settings-project__info-body' },
              h('p', null, 'Keep this project’s settings in the app database instead of writing a ', h('code', null, '.mouaif.json'), ' file. The project folder stays untouched, so nothing shows up in git.'),
              h('p', null, 'Chat artifacts follow this choice: they move to the app database, or back to ', h('code', null, '.mouaif/artifacts/'), ' in the project.')
            )
          )
        ),
        h('ul', { class: 'group__list' },
          h('li', { class: 'settings-project__item settings-project__item--col' },
            h('div', { class: 'settings-project__item-row' },
              h('div', { class: 'settings-project__item-main' },
                h('label', { class: 'settings-project__item-title', for: 'sp-db-backed' }, 'Store settings in app DB'),
                h('div', { class: 'settings-project__item-note' }, dbBacked ? 'Settings live in the app SQLite store. No .mouaif.json is written to the project.' : 'Settings live in .mouaif.json and can be committed with the project.'),
                h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, storageStatusMsg)
              ),
              h('label', { class: 'switch' },
                h('input', { id: 'sp-db-backed', type: 'checkbox', role: 'switch', checked: dbBacked, 'aria-checked': dbBacked ? 'true' : 'false', onChange: onStorageToggle }),
                h('span', { class: 'switch__track', 'aria-hidden': 'true' }, h('span', { class: 'switch__thumb' }))
              )
            )
          )
        )
      ),
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title' }, 'Raw project file'),
        h('p', { class: 'hint hint--compact' }, dbBacked ? 'This project is DB-backed — the raw JSON below is shown read-only for reference.' : 'Hand-edit ', h('code', null, '.mouaif.json'), '. The main settings page writes the same file.'),
        h('textarea', {
          class: 'input settings-project__code',
          id: 'sp-project-editor',
          rows: 10,
          spellcheck: false,
          value: editorText,
          onInput: (e) => setEditorText(e.target.value),
          readOnly: dbBacked
        }),
        h('div', { class: 'row row--actions' },
          h('button', { class: 'btn btn--primary', type: 'button', onClick: saveRaw, disabled: saveDisabled || dbBacked }, 'Save file'),
          h('button', { class: 'btn', type: 'button', onClick: revertRaw, disabled: revertDisabled }, 'Revert'),
          h('span', { class: 'status', 'aria-live': 'polite' }, editorStatusMsg)
        )
      ),
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title' }, 'Resolved settings'),
        h('p', { class: 'hint hint--compact' }, 'Defaults → app → project. Provider keys are redacted.'),
        h('pre', { class: 'settings__out' }, resolvedOutText)
      ),
  h('div', { class: 'group settings-project__section', hidden: !traceCardVisible },
    h('div', { class: 'group__title settings-project__section-title' },
      sectionIcon('chat'),
      h('span', null, 'Current chat'),
      h('details', { class: 'settings-project__info' },
        h('summary', { 'aria-label': 'About tracing' }, '?'),
        h('div', { class: 'settings-project__info-body' },
          h('p', null, 'Tracing appends this chat’s events to ', h('code', null, '.mouaif/traces/<chatId>.ndjson'), ' in the project so you can commit it alongside your code. “Export trace” writes the file once, on demand.')
        )
      )
    ),
    h('ul', { class: 'group__list' },
      h('li', { class: 'settings-project__item settings-project__item--col' },
        h('div', { class: 'settings-project__item-row' },
          h('div', { class: 'settings-project__item-main' },
            h('label', { class: 'settings-project__item-title', for: 'sp-chat-trace' }, 'Trace this chat'),
            h('div', { class: 'settings-project__item-note' }, 'Append this chat’s events to a trace file in the project.'),
            h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, chatTraceStatusMsg)
          ),
          h('label', { class: 'switch' },
            h('input', { id: 'sp-chat-trace', type: 'checkbox', role: 'switch', checked: chatTraceOn, 'aria-checked': chatTraceOn ? 'true' : 'false', onChange: onChatTraceChange }),
            h('span', { class: 'switch__track', 'aria-hidden': 'true' }, h('span', { class: 'switch__thumb' }))
          )
        ),
        h('div', { class: 'settings-project__item-actions' },
          h('span', { class: 'settings-project__item-status', 'aria-live': 'polite' }, exportTraceStatusMsg),
          h('button', { class: 'btn', type: 'button', onClick: exportTrace, disabled: !canExportTrace }, 'Export trace'),
          h('button', { class: 'btn btn--danger btn--small', type: 'button', onClick: deleteChat }, 'Delete chat')
        )
      )
    )
  )
  )
  );

  // This page is step 2 of the Back chain (project settings), so without a
  // chat its own Back skips to where it was entered from instead of itself.
  const mainBack = chatId() ? navContext() : { from };
  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', {
href: backHref(mainBack),
class: 'view-back',
'aria-label': backTarget(mainBack).label
}, '←'),
      h('h2', { class: 'view-title' }, 'Project settings')
    ),
    h('section', { class: 'settings-project' },
      h('div', { class: 'settings-project__intro' },
        h('div', { class: 'settings-project__intro-top' },
          h('p', { class: 'settings-project__path' }, h('code', { title: projectPath }, h('bdi', { dir: 'ltr' }, projectPath))),
          h('span', { class: 'status', 'aria-live': 'polite', 'data-state': globalStatus.state || undefined }, globalStatus.text)
        ),
        h('p', { class: 'settings-project__lede' }, 'Only for this project — everything saves automatically.')
      ),
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
          sectionIcon('general'),
          h('span', null, 'General'),
          h('details', { class: 'settings-project__info' },
            h('summary', { 'aria-label': 'About these settings' }, '?'),
            h('div', { class: 'settings-project__info-body' },
              h('p', null, 'Settings here live in ', h('code', null, '.mouaif.json'), ' and override the app-level defaults for this folder only. Leave a control untouched to inherit the app default.')
            )
          )
        ),
        h('ul', { class: 'group__list' },
        h('li', { class: 'settings-project__item' },
        h('div', { class: 'settings-project__item-main' },
        h('label', { class: 'settings-project__item-title', for: 'sp-prompt-size' }, 'Prompt style'),
              h('div', { class: 'settings-project__item-note' }, 'How much tool and instruction detail chats receive.'),
              h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, promptSizeStatusMsg)
            ),
            h('select', { class: 'input settings-project__select', id: 'sp-prompt-size', value: promptSize, onChange: onPromptSize },
              h('option', { value: '' }, 'Inherit app default'),
              h('option', { value: 'very-small' }, 'Very small — tool names only, no schemas'),
              h('option', { value: 'average' }, 'Average — full tools, recommended'),
              h('option', { value: 'extensive' }, 'Extensive — full tools + best-practice guidance'),
              h('option', { value: 'chat' }, 'Chat — empty prompt')
            )
          ),
          h('li', null,
          h('a', {
          class: 'group__row settings-project__link-row',
          'aria-label': 'Custom prompts',
        href: settingsLink('settings/prompts', navContext())
        },
              h('span', { class: 'group__row-body' },
                h('span', { class: 'group__row-label' }, 'Custom prompts'),
                h('span', { class: 'settings-project__link-sub' }, 'Reusable system and role prompts')
              ),
              h('span', { class: 'group__row-detail' }, promptsSummaryMsg),
              h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
            )
          )
        )
      ),

      h('div', { class: 'group settings-project__section' },
  h('div', { class: 'group__title settings-project__section-title' },
    sectionIcon('tools'),
          h('span', null, 'Tools'),
          h('details', { class: 'settings-project__info' },
            h('summary', { 'aria-label': 'About tool permissions' }, '?'),
            h('div', { class: 'settings-project__info-body' },
              h('p', null, 'Each tool has three modes:'),
              h('ul', null,
                h('li', null, h('strong', null, 'Off'), ' — hidden from the model, zero prompt tokens.'),
                h('li', null, h('strong', null, 'Ask'), ' — you approve every call (the default).'),
                h('li', null, h('strong', null, 'Allow'), ' — calls run without asking.')
              ),
              h('p', null, 'The checkbox next to a group is a quick Off ↔ Ask toggle. Allowlists (regex patterns that skip the prompt) are still honored if set in the project file, but are edited from the raw JSON in Technical details.')
            )
          )
        ),
        h('div', { class: 'settings-project__tools-tree' },
          toolsCatalog.length
            ? h(ToolTree, {
                groups: buildSettingsToolGroups(toolsCatalog),
                onToggleGroup: toggleSettingsGroup,
                onToggleTool: (groupId, toolId, checked) => {
                if (groupId.startsWith('mcp-')) toggleMcpToolAuth(toolId, checked);
                else if (isFamilyLeaf(toolId)) pickLeafMode(toolId, checked ? 'ask' : 'off');
                // Every other native group is a family: its one leaf and the
                // group row share a gate, so the checkbox flips the family.
                else toggleSettingsGroup(groupId, checked);
                },
                // Groups with more than one nested tool start collapsed,
                // matching the chat tree. The ToolTree holds its own
                // collapse state, so a group the user expands stays open
                // across SettingsProject re-renders (checkbox / segment
                // changes only re-render this tree in place).
                collapsedByDefault: true,
                onReloadServer: onReloadMcpServer
              })
            : h('div', { class: 'settings-project__item-note' }, 'Loading tools…')
        ),
        h('a', {
        class: 'group__row settings-project__link-row settings-project__options-link',
        'aria-label': 'Chat tool list',
        href: settingsLink('settings/project/tool-view', navContext())
        },
        h('span', { class: 'group__row-body' },
        h('span', { class: 'group__row-label' }, 'Chat tool list'),
        h('span', { class: 'settings-project__link-sub' }, 'Group the chat’s Tools list into your own short categories')
        ),
        h('span', { class: 'group__row-detail' }, toolViewSummary(toolView)),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        ),
        h('a', {
        class: 'group__row settings-project__link-row settings-project__options-link',
        'aria-label': 'Tool wording',
        href: settingsLink('settings/project/tool-overrides', navContext())
        },
        h('span', { class: 'group__row-body' },
        h('span', { class: 'group__row-label' }, 'Tool wording'),
        h('span', { class: 'settings-project__link-sub' }, 'Wording sets for tool descriptions and field names: create, compare, import, choose one for chats')
        ),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        ),
        h('a', {
        class: 'group__row settings-project__link-row settings-project__options-link',
        'aria-label': 'File tool options',
        href: settingsLink('settings/project/output', navContext())
        },
        h('span', { class: 'group__row-body' },
        h('span', { class: 'group__row-label' }, 'File tool options'),
        h('span', { class: 'settings-project__link-sub' }, 'Output size, structure, and the JSON value')
        ),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        ),
        h('a', {
        class: 'group__row settings-project__link-row settings-project__options-link',
        'aria-label': 'Shell review',
        href: settingsLink('settings/project/shell-review', navContext())
        },
        h('span', { class: 'group__row-body' },
        h('span', { class: 'group__row-label' }, 'Shell review'),
        h('span', { class: 'settings-project__link-sub' }, 'Prompt and auto-allow when CLI is set to Ask')
        ),
        h('span', { class: 'group__row-detail' }, shellReviewSummary),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        ),
        h('a', {
        class: 'group__row settings-project__link-row settings-project__options-link',
        'aria-label': 'Agent files',
        href: settingsLink('settings/project/agent-files', navContext())
        },
        h('span', { class: 'group__row-body' },
        h('span', { class: 'group__row-label' }, 'Agent files'),
        h('span', { class: 'settings-project__link-sub' }, 'Instruction files injected into chats')
        ),
        h('span', { class: 'group__row-detail' }, agentFilesOn ? 'on' : 'off'),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        )
        ),

        h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
        sectionIcon('agents'),
          h('span', null, 'Agents'),
          h('details', { class: 'settings-project__info' },
            h('summary', { 'aria-label': 'About agents' }, '?'),
            h('div', { class: 'settings-project__info-body' },
              h('p', null, 'Agents are reusable sub-personas the main chat can delegate to. Each has its own name, instructions, an optional model (empty = the chat model), and an optional tool allowlist (no allowlist = all tools). Tap an agent to edit it; edits save automatically. Default subagent configures the persona, model, thinking, and tools used when the subagent tool is called without naming an agent.')
            )
          )
        ),
        h('div', { class: 'settings-project__agents' },
          h('ul', { class: 'settings-project__agents-list' },
            h('li', null,
              h('a', {
                class: 'group__row settings-project__agent-link',
                // `_default` = the default subagent config (src/agents.js).
                href: '#/' + agentEditorPath('_default', { projectDir: dir(), from, chatId: chatId(), returnTo: 'project' }),
                'aria-label': 'Configure default subagent'
              },
                h('span', { class: 'group__row-label' }, 'Default subagent'),
                h('span', { class: 'group__row-detail' }, 'fallback'),
                h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
              )
            )
          ),
          agentPresets.length > 0 && h('ul', { class: 'settings-project__agents-list' },
            agentPresets.map(a => h('li', { key: a.name },
              h('a', {
                class: 'group__row settings-project__agent-link',
                href: '#/' + agentEditorPath(a.name, { projectDir: dir(), from, chatId: chatId(), returnTo: 'project' }),
                'aria-label': 'Configure ' + a.name
              },
                h('span', { class: 'group__row-label' }, a.name),
                h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
              )
            ))
          ),
          h('a', {
            class: 'btn btn--primary settings-project__add-agent',
            href: settingsLink('settings/agents/new', navContext(), { returnTo: 'project' })
          }, '+ Add agent')
        )
      ),

      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
          sectionIcon('more'),
          h('span', null, 'More settings')
        ),
        h('ul', { class: 'group__list' },
          h('li', null,
h('a', {
class: 'group__row settings-project__link-row',
'aria-label': 'Web preview',
href: settingsLink('settings/project/preview', navContext())
},
h('span', { class: 'group__row-body' },
h('span', { class: 'group__row-label' }, 'Web preview'),
h('span', { class: 'settings-project__link-sub' }, 'Capture and view a web page')
),
h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
)
),
h('li', null,
h('a', {
class: 'group__row settings-project__link-row',
'aria-label': 'Hide file content',
href: settingsLink('settings/project/hide', navContext())
},
h('span', { class: 'group__row-body' },
h('span', { class: 'group__row-label' }, 'Hide file content'),
h('span', { class: 'settings-project__link-sub' }, 'Redact code from the agent file tools')
),
h('span', { class: 'group__row-detail' }, hiddenFileCount ? hiddenFileCount + ' file' + (hiddenFileCount === 1 ? '' : 's') : ''),
h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
)
),
h('li', null,
h('a', {
class: 'group__row settings-project__link-row',
'aria-label': 'MCP servers',
href: settingsLink('settings/mcp', navContext(), { scope: 'project' })
},
              h('span', { class: 'group__row-body' },
                h('span', { class: 'group__row-label' }, 'MCP servers'),
                h('span', { class: 'settings-project__link-sub' }, 'Connect external tool servers')
              ),
              h('span', { class: 'group__row-detail' }, mcpSummaryMsg),
              h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
            )
          ),
          h('li', null,
            h('a', {
class: 'group__row settings-project__link-row',
'aria-label': 'Custom actions',
href: settingsLink('settings/actions', navContext(), { scope: 'project' })
},
              h('span', { class: 'group__row-body' },
                h('span', { class: 'group__row-label' }, 'Custom actions'),
                h('span', { class: 'settings-project__link-sub' }, 'CLI and MCP shortcuts for the composer')
              ),
              h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
            )
          ),
          h('li', null,
            h('a', {
class: 'group__row settings-project__link-row',
href: settingsLink('settings/project/technical', navContext())
},
              h('span', { class: 'group__row-body' },
                h('span', { class: 'group__row-label' }, 'Technical details'),
                h('span', { class: 'settings-project__link-sub' }, 'Raw project file and resolved settings')
              ),
              h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
            )
          )
        )
      )
    )
  );
}
