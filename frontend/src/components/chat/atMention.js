// mouaif web — @-mention autocomplete for the composer
//
// Detects when the user types @ in the textarea and shows a popup
// overlay with matching items: project files, agents, project actions,
// native tools, MCP tools, and the active model.
//
// The popup appears above the textarea and stays visible until the
// user dismisses it with Escape, taps outside, or completes a
// selection with Enter/Tab.

import { fetchJson, modelLabel, providerLabel, shareUrl } from '../../api.js';
import { parseDirectRestartInvocation } from './tools.js';

// ---- Categories ---------------------------------------------------------

const CATEGORY = { FILES: 'files', ARTIFACTS: 'artifacts', AGENTS: 'agents', ACTIONS: 'actions', CLI: 'cli', TOOLS: 'tools', MCP: 'mcp', MODEL: 'model' };
const ICON_MAP = { file: '📄', artifact: '📦', agent: '🧑‍🔧', action: '⚡', tool: '🛠️', mcp: '🔌', model: '🤖', terminal: '🖥️' };
// The CLI category holds the user's own terminal (the Cli sheet) and nothing
// else: cli_read / cli_send are ordinary native tools and stay in Tools with
// the rest of the catalog (src/tools/cliSession.js).
const MAX_FILE_RESULTS = 200;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
// At rest (empty query), show only this many items per category so the
// Files section doesn't push Agents/Actions/Tools/MCP/Model out of view. Typing a
// query drops the per-category cap entirely.
const REST_PER_CATEGORY = 4;

// ---- Module-level state -------------------------------------------------

let uiState = null;
let popup = null;
let textarea = null;
let items = [];
// JSON of `items` as last published, so the 5 s background refresh can tell
// an unchanged list apart and skip re-rendering the chat that subscribes to it.
let itemsSignature = null;
let filtered = [];
const itemListeners = new Set();
function notifyItemListeners() {
  for (const fn of itemListeners) {
    try { fn(items); } catch { /* ignore */ }
  }
}
let query = '';
let range = null;
let selectedIdx = 0;
let visible = false;
let scanCache = null;
let projectCacheKey = '';
let scanAt = 0;
// Minimum age of the file scan before a fresh `@` triggers a rescan.
const SCAN_TTL_MS = 10000;
// Category filter bar. null = mixed "All" view; otherwise one of the
// CATEGORY values. Only applies while the user hasn't typed a query.
let activeFilter = null;
const FILTER_ORDER = [
  { key: CATEGORY.FILES, label: 'Files' },
  { key: CATEGORY.ARTIFACTS, label: 'Artifacts' },
  { key: CATEGORY.AGENTS, label: 'Agents' },
  { key: CATEGORY.ACTIONS, label: 'Actions' },
  { key: CATEGORY.CLI, label: 'CLI' },
  { key: CATEGORY.TOOLS, label: 'Tools' },
  { key: CATEGORY.MCP, label: 'MCP' },
  { key: CATEGORY.MODEL, label: 'Model' },
];

// After selecting a tool from the popup, we keep an "arg bar" visible
// below the textarea showing remaining optional parameters the user can
// tap to append. The bar lives in a dedicated DOM node that the caller
// provides via mountAtMention's 4th argument.
let argBar = null;          // DOM element for the arg chips
let activeToolParams = null; // { properties, required } from the selected tool
let activeToolArgs = [];    // arg names already filled by the user

// Resolve the registered project id from a projectDir.
// Tags API uses the short id, not the absolute path.
let projectIdCache = null;
let projectDirForId = '';

export async function resolveProjectId(projectDir) {
  if (!projectDir) return null;
  if (projectDir === projectDirForId && projectIdCache) return projectIdCache;
  try {
    const r = await fetchJson('/api/projects/registered');
    if (r.status === 200 && Array.isArray(r.body && r.body.projects)) {
      for (const p of r.body.projects) {
        if (p && p.path === projectDir && p.id) {
          projectIdCache = p.id;
          projectDirForId = projectDir;
          return p.id;
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

// ---- Live CLI sessions ------------------------------------------------
// The CLI category shows this project's open terminals. The lookup is a
// network round-trip, and `buildItems` must never wait for it: it publishes
// the whole @ list at once, so one slow request would blank every category —
// and the CLI chip in particular. The sessions are therefore cached per
// project and refreshed in the background; the row itself is built from
// whatever is known right now (see terminalMentionItems below).
let cliSessionsCache = null; // { projectDir, at, sessions, jobs, signature }
const CLI_SESSIONS_TTL_MS = 5000;

// cachedCliSessions(projectDir) → the last known live set for this project,
// or null when there is none at all.
//
// A *stale* entry is still returned, along with how old it is. Returning
// null for a stale entry is what made the CLI row permanently wrong: the
// build then had no data, so it pushed the "No terminal open" row, the
// background refresh found the same sessions as before, reported "not
// changed", and never republished — leaving a terminal that was open
// described as closed until something else rebuilt the list.
function cachedCliSessions(projectDir) {
if (!cliSessionsCache || cliSessionsCache.projectDir !== projectDir) return null;
return {
  sessions: cliSessionsCache.sessions,
  jobs: cliSessionsCache.jobs,
  fresh: Date.now() - cliSessionsCache.at <= CLI_SESSIONS_TTL_MS
};
}

// refreshCliSessions(projectDir) → Promise<boolean>, true when the live set
// changed (so the caller republishes the list). Never throws.
//
// "Terminal" means what the Cli sheet shows, not just the interactive shell:
// the sheet's header switcher also lists background commands started by
// `shell` / `group_cli` with `async: true`, and the File menu's Cli badge
// counts both (docs/features/background-terminal.md). Reading only
// /cli/sessions made a terminal the user was watching as a background job
// report "No terminal open".
async function refreshCliSessions(projectDir) {
const dir = '?projectDir=' + encodeURIComponent(projectDir);
// Each request is awaited on its own. Promise.all would discard the
// sessions when only the jobs call failed (or the other way round), and
// the row would then claim no terminal was open even though the Cli
// sheet — which reads the same route — showed one.
async function read(url, pick) {
  try {
  const r = await fetchJson(shareUrl(url, undefined, projectDir));
  return r.status === 200 && Array.isArray(r.body && r.body[pick])
    ? r.body[pick].filter((x) => x && (pick === 'sessions' ? x.running : x.state === 'running'))
    : [];
  } catch { return []; }
}
const [sessions, jobs] = await Promise.all([
  read('/api/tools/cli/sessions' + dir, 'sessions'),
  read('/api/tools/cli/jobs' + dir, 'jobs')
]);
const signature = sessions.map((s) => String(s.id) + ':' + String(s.shell || '')).join('|')
  + '#' + jobs.map((j) => String(j.jobId) + ':' + String(j.label || j.cmd || '')).join('|');
const changed = !cliSessionsCache || cliSessionsCache.projectDir !== projectDir
  || cliSessionsCache.signature !== signature;
cliSessionsCache = { projectDir, at: Date.now(), sessions, jobs, signature };
return changed;
}

// ---- Build the item list ------------------------------------------------

function filePathParts(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const separator = normalized.lastIndexOf('/');
  return {
    name: separator >= 0 ? normalized.slice(separator + 1) : normalized,
    folder: separator >= 0 ? normalized.slice(0, separator) : 'Project root'
  };
}

// Keep the ranking within each result type, but files always occupy the
// first positions. This is applied after matching/capping so a highly
// relevant tool, action, agent, or model cannot jump ahead of a file.
export function prioritizeAtMentionFiles(candidateItems) {
  const fileItems = [];
  const otherItems = [];
  for (const item of candidateItems) {
    (item.category === CATEGORY.FILES ? fileItems : otherItems).push(item);
  }
  return fileItems.concat(otherItems);
}

// ---- Ranking -------------------------------------------------------------
//
// scoreAtMentionItem(item, q) → { score, hits } | null
//
// Ranks a candidate against a lower-cased query. Tiers, best first:
// exact name, name prefix, name word-start, name substring, path prefix,
// path substring, other search text (tags, descriptions), then a fuzzy
// subsequence of the name or path (`atmjs` → `atMention.js`). `hits` are the
// label character indexes to highlight. No match returns null.
const WORD_BREAK = /[\s/_.\-:]/;

function subsequence(text, q) {
  const hits = [];
  let from = 0;
  let gaps = 0;
  for (const ch of q) {
    const at = text.indexOf(ch, from);
    if (at < 0) return null;
    if (hits.length && at !== from) gaps += at - from;
    hits.push(at);
    from = at + 1;
  }
  return { hits, gaps };
}

function rangeHits(start, length) {
  const hits = [];
  for (let i = 0; i < length; i++) hits.push(start + i);
  return hits;
}

export function scoreAtMentionItem(item, q) {
  if (!item || !q) return null;
  const label = String(item.label || '').toLowerCase();
  const path = String(item.insert || '').toLowerCase();
  if (label === q || path === q) return { score: 1000, hits: rangeHits(0, label === q ? q.length : 0) };
  if (label.startsWith(q)) return { score: 900 - label.length, hits: rangeHits(0, q.length) };
  const at = label.indexOf(q);
  if (at > 0) {
    const wordStart = WORD_BREAK.test(label[at - 1]) || (item.label[at] !== label[at]);
    return { score: (wordStart ? 800 : 700) - label.length, hits: rangeHits(at, q.length) };
  }
  if (path.startsWith(q)) return { score: 600 - path.length / 10, hits: [] };
  if (path.indexOf(q) >= 0) return { score: 500 - path.length / 10, hits: [] };
  if (String(item.searchText || '').indexOf(q) >= 0) return { score: 400, hits: [] };
  const inLabel = subsequence(label, q);
  if (inLabel) return { score: 300 - inLabel.gaps * 2 - label.length / 10, hits: inLabel.hits, fuzzy: true };
  const inPath = subsequence(path, q);
  if (inPath) return { score: 200 - inPath.gaps - path.length / 10, hits: [], fuzzy: true };
  return null;
}

// Filter + sort by score. Ties keep the catalog order (stable sort), so the
// existing category/alphabetical ordering still breaks ties.
export function rankAtMentionItems(candidates, q) {
  const scored = [];
  for (let i = 0; i < candidates.length; i++) {
    const m = scoreAtMentionItem(candidates[i], q);
    if (m) scored.push({ item: candidates[i], score: m.score, hits: m.hits, fuzzy: !!m.fuzzy, i });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.i - b.i));
  return scored.map(s => ((s.hits.length || s.fuzzy)
    ? Object.assign({}, s.item, { hits: s.hits, fuzzy: s.fuzzy })
    : s.item));
}

async function buildItems(projectDir, opts) {
  if (!projectDir) return [];
  const out = [];

  // Resolve project id for tags/scan endpoints
  const projId = await resolveProjectId(projectDir);

  // 1. Tagged files (only if we have a registered project id)
  let tagMap = {};
  if (projId) {
    try {
      const r = await fetchJson('/api/projects/' + encodeURIComponent(projId) + '/tags');
      if (r.status === 200 && r.body && r.body.tags) {
        tagMap = r.body.tags;
      }
    } catch { /* ignore */ }
  }

  // 2. Recursive file scan via tags/scan (needs project id). The scan is a
  // disk walk, so it is not repeated on the 5 s background refresh; it runs
  // for a new project, or when a fresh `@` asks for it (opts.rescan) and the
  // last scan is older than SCAN_TTL_MS. Files created after the chat opened
  // therefore show up the next time the user types `@`.
  const cacheKey = projectDir + '|' + (projId || '');
  const scanExpired = !!(opts && opts.rescan) && Date.now() - scanAt >= SCAN_TTL_MS;
  if (cacheKey !== projectCacheKey || scanExpired) {
    if (cacheKey !== projectCacheKey) scanCache = null;
    projectCacheKey = cacheKey;
    scanAt = Date.now();
    if (projId) {
      try {
        const r = await fetchJson('/api/projects/' + encodeURIComponent(projId) + '/tags/scan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        if (r.status === 200 && Array.isArray(r.body && r.body.files)) {
          scanCache = r.body.files;
        }
      } catch { /* ignore */ }
    }
  }
  const scanned = scanCache || [];
  const sizeByPath = new Map();
  for (const f of scanned) {
    if (f && f.path && typeof f.size === 'number') sizeByPath.set(f.path, f.size);
  }
  for (const relPath of Object.keys(tagMap).sort()) {
    const entry = tagMap[relPath] || {};
    const pathParts = filePathParts(relPath);
    out.push({
      id: 'file:' + relPath,
      label: pathParts.name,
      subtitle: pathParts.folder,
      category: CATEGORY.FILES, icon: 'file',
      insert: relPath,
      size: sizeByPath.has(relPath) ? sizeByPath.get(relPath) : null,
      excerpt: entry.excerpt || null,
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      searchText: (pathParts.name + ' ' + relPath + ' ' + (entry.tags || []).join(' ')).toLowerCase()
    });
  }
  const taggedPaths = new Set(out.filter(i => i.category === CATEGORY.FILES).map(i => i.insert));
  for (const f of scanned) {
    if (!f.path || taggedPaths.has(f.path)) continue;
    if (f.binary) continue;
    const pathParts = filePathParts(f.path);
    out.push({
      id: 'file:' + f.path,
      label: pathParts.name,
      subtitle: pathParts.folder,
      category: CATEGORY.FILES, icon: 'file',
      insert: f.path,
      size: typeof f.size === 'number' ? f.size : null,
      excerpt: null,
      tags: [],
      searchText: (pathParts.name + ' ' + f.path).toLowerCase()
    });
  }

  // 2b. Chat and shared artifacts. `@artifact:<name>` can never be mistaken for a
  // project file of the same name, and attaches on send (src/artifacts.js).
  const artifactChatId = uiState && uiState.props && uiState.props.chatId;
  if (artifactChatId) {
    try {
      const ar = await fetchJson('/api/chats/' + encodeURIComponent(artifactChatId) + '/artifacts?prefix=all&projectDir=' + encodeURIComponent(projectDir));
      if (ar.status === 200 && Array.isArray(ar.body && ar.body.artifacts)) {
        for (const a of ar.body.artifacts) {
          out.push({
            id: 'artifact:' + a.name,
            label: a.name,
            subtitle: a.description || (a.name.startsWith('project/') ? 'Project artifact' : 'Artifact of this chat'),
            category: CATEGORY.ARTIFACTS, icon: 'artifact',
            insert: 'artifact:' + a.name,
            size: a.size,
            // An image goes to the model as an image, whatever the text limit is.
            excerpt: null,
            sizeExempt: a.kind === 'image',
            searchText: (a.name + ' artifact ' + (a.description || '')).toLowerCase()
          });
        }
      }
    } catch { /* no artifacts to offer */ }
  }

// 3. Tools from the catalog. Native model tools and MCP tools are separate
// categories so neither is confused with a saved project action.
const toolNames = new Set();
const tools = uiState && uiState.tools;
if (tools && Array.isArray(tools.catalog)) {
for (const t of tools.catalog) {
if (!t || !t.name || toolNames.has(t.name)) continue;
toolNames.add(t.name);
// Extract parameters schema if present
const params = t.parameters || (t.inputSchema) || null;
const props = (params && params.properties) || {};
const required = (params && Array.isArray(params.required)) ? params.required : [];
const isMcp = t.kind === 'mcp';
out.push({
id: (isMcp ? 'mcp:' : 'tool:') + t.name,
label: t.name,
subtitle: isMcp
? ((t.source ? t.source + ' · ' : '') + (t.description || 'MCP tool'))
: (t.description || 'Native tool'),
category: isMcp ? CATEGORY.MCP : CATEGORY.TOOLS,
icon: isMcp ? 'mcp' : 'tool',
insert: t.name,
searchText: (t.name + ' ' + (t.source || '') + ' ' + (t.description || '') + (isMcp ? ' mcp' : ' native tool')).toLowerCase(),
params: { properties: props, required }
});
}
}

// 3a. CLI — the user's own terminal(s), in words rather than tool names. This
// category holds the open terminals of this project (the Cli sheet), never the
// tools that drive them: cli_read / cli_send stay among the native Tools.
// Picking a row inserts a plain `@terminal`, shown as a chip; the server turns
// it into a note that sends the agent to cli_read, which asks the user for
// access (src/tools/cliSession.js mentionMessage).
//
// The row never waits on the network or on the tool catalog: `/api/tools/list`
// can take seconds (MCP cold start) and is empty for a brand-new project,
// which left the CLI chip blank until it landed — and blank for good when
// `cli_read` was turned off, even though `@terminal` is not a tool name.
// Whatever live shells are already known are used, and a stale lookup is
// refreshed in the background; the server note reports a turned-off
// `cli_read` itself.
{
  const cached = cachedCliSessions(projectDir);
  // Revalidate whenever the cached set is missing or stale, and also on an
  // explicit refresh (opening the popup, a turn ending, a change event): that
  // is the path a user triggers right after opening a terminal, and the TTL
  // alone would keep showing the pre-terminal answer for up to 5 s. Republish
  // after a stale lookup even when the live set is unchanged — this build may
  // be rendering older data than the server just answered with.
  if (!cached || !cached.fresh || (opts && (opts.rescan || opts.refresh))) {
    const wasBehind = !!(cached && !cached.fresh);
    refreshCliSessions(projectDir).then((changed) => {
      if (changed || wasBehind) refreshAtMentionItems({ refresh: false });
    });
  }
  for (const item of terminalMentionItems(cached ? cached.sessions : [], cached ? cached.jobs : [])) out.push(item);
}

  // 3b. Project custom actions — named CLI/MCP shortcuts. These are
// directly invocable even when they take no user-supplied arguments.
try {
const cr = await fetchJson('/api/actions?projectDir=' + encodeURIComponent(projectDir));
if (cr.status === 200 && Array.isArray(cr.body && cr.body.actions)) {
// Keep direct dispatch on the same fresh list the popup is rendering.
// Without this, a newly created action can appear here but fall through
// to a normal model turn because send() still has the chat-load snapshot.
if (uiState && typeof uiState._setCustomActions === 'function') uiState._setCustomActions(cr.body.actions);
else if (uiState) uiState.customActions = cr.body.actions;
for (const action of cr.body.actions) {
if (!action || !action.id) continue;
const actionLabel = action.label || action.id;
const actionSubtitle = action.description || (actionLabel !== action.id ? '@' + action.id : 'Project action');
out.push({
id: 'custom-action:' + action.id,
label: actionLabel,
subtitle: actionSubtitle,
category: CATEGORY.ACTIONS, icon: 'action',
insert: action.id,
searchText: (action.id + ' ' + actionLabel + ' ' + (action.description || '')).toLowerCase(),
params: null
});
}
}
} catch { /* no custom actions endpoint */ }
// 3c. Agents (subagent delegation personas) — selecting one inserts
// @<name> at the composer start; a leading @agent <task> dispatches
// the agent directly on send (see stream.js send()).
  try {
    const ar = await fetchJson('/api/agents?projectDir=' + encodeURIComponent(projectDir));
    if (ar.status === 200 && Array.isArray(ar.body && ar.body.agents)) {
      for (const a of ar.body.agents) {
        if (!a || !a.name) continue;
        out.push({
          id: 'agent:' + a.name,
          label: a.name,
          subtitle: (a.modelId ? modelLabel(a.modelId, a.providerId) + ' · ' : '') + 'agent',
          category: CATEGORY.AGENTS, icon: 'agent',
          insert: a.name,
          searchText: (a.name + ' agent ' + (a.content || '')).toLowerCase().slice(0, 200)
        });
      }
    }
  } catch { /* no agents endpoint */ }

  // 4. Model (current chat model)
  const chat = uiState && uiState.chat;
  if (chat && chat.modelId) {
    out.push({
      id: 'model:current',
      label: modelLabel(chat.modelId, chat.providerId),
      subtitle: providerLabel(chat.providerId) || 'model',
      category: CATEGORY.MODEL, icon: 'model',
      insert: chat.modelId,
      searchText: (chat.modelId + ' ' + (providerLabel(chat.providerId) || '')).toLowerCase()
    });
  }

  out.sort((a, b) => {
const catOrder = { files: 0, artifacts: 0.5, agents: 1, actions: 2, cli: 2.5, tools: 3, mcp: 4, model: 5 };
const ca = catOrder[a.category] ?? 6;
const cb = catOrder[b.category] ?? 6;
    if (ca !== cb) return ca - cb;
    if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
  return out;
}

// ---- Filtering + rendering ----------------------------------------------

// filterAtMentionItems(candidates, searchQuery, categoryFilter)
//
// Pure filter+rank step shared by the live popup and the regression tests.
// The category filter is honored even while a query is typed: picking
// "Tools" and then writing narrows the search to tools instead of silently
// expanding back to every category. An empty searchQuery means "at rest".
export function filterAtMentionItems(candidateItems, searchQuery, categoryFilter) {
  const q = searchQuery || '';
  // A category filter always applies first, with or without a query.
  let matches = categoryFilter
    ? candidateItems.filter(item => item.category === categoryFilter)
    : candidateItems;
  if (q) {
    matches = rankAtMentionItems(matches, q);
  }
  // With an active query there is no per-category cap — the user is
  // searching. Files still get the large global cap.
  if (q) {
    let fileCount = 0;
    const cappedMatches = matches.filter(item => {
      if (item.category !== CATEGORY.FILES) return true;
      if (fileCount >= MAX_FILE_RESULTS) return false;
      fileCount++;
      return true;
    });
    // Files stay first among real (substring/prefix) matches; fuzzy-only
    // hits come after every real match so a loose file subsequence never
    // buries an exact agent/tool/action name.
    const strong = cappedMatches.filter(item => !item.fuzzy);
    const loose = cappedMatches.filter(item => item.fuzzy);
    return prioritizeAtMentionFiles(strong).concat(prioritizeAtMentionFiles(loose));
  }
  if (categoryFilter) {
    // Single-category view: show everything in that category.
    return prioritizeAtMentionFiles(matches);
  }
  // Mixed "All" view: cap each category so the popup surfaces every
  // section without one pushing the others out of view.
  const counts = {};
  const cappedMatches = matches.filter(item => {
    const n = counts[item.category] || 0;
    counts[item.category] = n + 1;
    return n < REST_PER_CATEGORY;
  });
  return prioritizeAtMentionFiles(cappedMatches);
}

function filterItems(searchQuery) {
  return filterAtMentionItems(items, searchQuery, activeFilter);
}

// ---- Category filter bar ------------------------------------------------
// Renders a row of tappable type chips at the top of the popup. Tapping a
// chip filters the list to a single category; tapping the active chip again
// returns to the mixed "All" view. At rest the bar is always shown; while a
// query is typed it stays visible only when a category is active, so the
// user can see (and clear) the filter that is narrowing their search.
function renderFilterBar(root) {
if (query && !activeFilter) return;
const bar = document.createElement('div');
bar.className = 'at-mention__filter';
for (const { key, label } of FILTER_ORDER) {
const chip = document.createElement('button');
chip.type = 'button';
chip.className = 'at-mention__filter-chip' + (activeFilter === key ? ' is-active' : '');
chip.textContent = label;
chip.addEventListener('click', (e) => {
e.preventDefault();
e.stopPropagation();
// Toggle: tapping the active chip resets to the mixed view.
activeFilter = activeFilter === key ? null : key;
selectedIdx = 0;
filtered = filterItems(query);
renderPopup();
if (activeFilter === CATEGORY.CLI) refreshAtMentionItems({ refresh: true });
});
chip.addEventListener('mousedown', (e) => e.preventDefault());
bar.appendChild(chip);
}
root.appendChild(bar);
}

// Writes `text` into `el`, wrapping the characters at `hits` (indexes) in
// <mark> so the user sees why a row matched. Consecutive hits share a mark.
function appendHighlighted(el, text, hits) {
  const str = String(text || '');
  if (!Array.isArray(hits) || !hits.length) { el.textContent = str; return; }
  const set = new Set(hits);
  let i = 0;
  while (i < str.length) {
    const on = set.has(i);
    let j = i;
    while (j < str.length && set.has(j) === on) j++;
    const part = str.slice(i, j);
    if (on) {
      const mark = document.createElement('mark');
      mark.className = 'at-mention__hit';
      mark.textContent = part;
      el.appendChild(mark);
    } else {
      el.appendChild(document.createTextNode(part));
    }
    i = j;
  }
}

function renderPopup() {
  if (!popup) return;
  const f = filtered;

  popup.hidden = false;
  // With no rows, keep the popup open (and the filter bar, when a category
  // is active) so the user can switch category or clear the filter instead
  // of losing the popup. Otherwise say "no match" for a typed query.
  if (!visible || !f.length) {
    if (visible && (!query || activeFilter)) {
      popup.innerHTML = '';
      renderFilterBar(popup);
      if (query) {
        const empty = document.createElement('div');
        empty.className = 'at-mention__empty';
        empty.textContent = 'No matches for @' + query;
        popup.appendChild(empty);
      }
      return;
    }
    if (visible && query) {
      // Say so instead of silently closing, so a typo reads as "no match"
      // rather than "the popup broke".
      popup.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'at-mention__empty';
      empty.textContent = 'No matches for @' + query;
      popup.appendChild(empty);
      return;
    }
    popup.hidden = true;
    return;
  }

  if (selectedIdx >= f.length) selectedIdx = 0;
  if (selectedIdx < 0) selectedIdx = f.length - 1;

  const sections = [];
  for (let i = 0; i < f.length; i++) {
    sections.push({ type: 'item', index: i, item: f[i] });
  }

  popup.innerHTML = '';
  // Category filter bar — shown at rest (no query typed) so the user can
  // tap a type to filter the list to just that category. Hidden while
  // searching, since a query already narrows the results.
  renderFilterBar(popup);
  for (const sec of sections) {
    const row = document.createElement('div');
    row.className = 'at-mention__item' + (sec.index === selectedIdx ? ' is-selected' : '');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', sec.index === selectedIdx ? 'true' : 'false');

    const icon = document.createElement('span');
    icon.className = 'at-mention__icon';
    icon.textContent = ICON_MAP[sec.item.icon] || '📄';
    row.appendChild(icon);

    const textWrap = document.createElement('div');
    textWrap.className = 'at-mention__text';

    const label = document.createElement('div');
    label.className = 'at-mention__label';
    appendHighlighted(label, sec.item.label, sec.item.hits);
    textWrap.appendChild(label);
    if (sec.item.subtitle) {
      const subtitle = document.createElement('div');
      subtitle.className = 'at-mention__subtitle';
      subtitle.textContent = sec.item.subtitle;
      textWrap.appendChild(subtitle);
    }

    row.appendChild(textWrap);
    row.addEventListener('click', () => selectItem(sec.index));
    row.addEventListener('mousedown', (e) => e.preventDefault());
    popup.appendChild(row);
  }
}

// ---- Selection ---------------------------------------------------------

export function findExactCustomAction(text, actions) {
const match = String(text || '').trim().match(/^@([^\s:]+)$/);
if (!match || !Array.isArray(actions)) return null;
const actionId = match[1].toLowerCase();
return actions.find((action) => action && action.id &&
String(action.id).toLowerCase() === actionId) || null;
}
function selectItem(idx) {
const item = filtered[idx];
if (!item || !textarea || !range) return;

  const ta = textarea;
  const before = ta.value.slice(0, range.start);
  // The inserted token ends with a space; drop one leading space from the
  // rest so replacing a mid-text token does not leave a double space.
  const after = ta.value.slice(range.end).replace(/^ /, '');

  // Tools with parameters get the colon + first required arg inserted
  // and an arg bar shown below the textarea for remaining params.
  //
  // `restart_app` is the exception: its only parameter is a free-text reason,
  // and the picker prefills it with the schema's own description text. A
  // prefilled value is a command with trailing text, which no longer
  // dispatches directly — and an empty `reason=` template would hit the same
  // fall-through. So it inserts the bare `@restart_app` command that the
  // direct-dispatch path does accept.
  const takesParams = item.insert !== 'restart_app';
  if (takesParams && (item.category === CATEGORY.TOOLS || item.category === CATEGORY.MCP) && item.params && Object.keys(item.params.properties).length > 0) {
    const props = item.params.properties;
    const required = item.params.required;
    // Pick the first required param, or the first param if none required
    const firstKey = required.length > 0 ? required[0] : Object.keys(props)[0];
    const restKeys = [];
    for (const k of Object.keys(props)) {
      if (k !== firstKey) restKeys.push(k);
    }
    const desc = (props[firstKey] && props[firstKey].description) || '';
    const isString = !props[firstKey] || props[firstKey].type === 'string' || !props[firstKey].type;
    // Insert: @toolName:firstKey=` `  (cursor between backticks when string, else after = for number/bool)
    let insert, cursorOffset;
    if (isString) {
      insert = '@' + item.insert + ':' + firstKey + '=`' + desc + '` ';
      // Position the caret just past the OPENING backtick so the user types
      // the argument into the right slot. The prefix '@' + name + ':' + key
      // + '=' is `item.insert.length + firstKey.length + 3` characters long,
      // so the opening backtick sits at `before.length + that` and the caret
      // goes one past it. This matches appendArg's `pos + key.length + 3` for
      // the same shape. The old arithmetic (`before.length + 2 +
      // item.insert.length + 2 + firstKey.length + 2`) recounted a prefix it
      // had already measured and landed the caret two characters into the
      // description text, so the user's first keystrokes corrupted it.
      cursorOffset = before.length + item.insert.length + firstKey.length + 4;
    } else {
      insert = '@' + item.insert + ':' + firstKey + '= ';
      cursorOffset = before.length + insert.length - 1;
    }
    ta.value = before + insert + after;
    ta.selectionStart = ta.selectionEnd = cursorOffset;

    // Store remaining params for the arg bar
    activeToolParams = { properties: props, required };
    activeToolArgs = [firstKey];
    renderArgBar(props, required, [firstKey]);
    hide();
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    return;
  }

  // Files, model, or tools without known parameters — simple insert
  const insert = '@' + item.insert + ' ';
  ta.value = before + insert + after;
  const newPos = before.length + insert.length;
  ta.selectionStart = ta.selectionEnd = newPos;
  clearArgBar();
  activeToolParams = null;
  activeToolArgs = [];

  hide();
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
}

// renderArgBar(props, required, filled)
//
// Shows a chip bar below the composer with arg names the user can tap
// to append the next `key=\`\`` pair. Required args that aren't yet
// filled are shown with a ** bold style.
function renderArgBar(props, required, filled) {
  if (!argBar) return;
  const filledSet = new Set(filled || []);
  argBar.innerHTML = '';
  argBar.hidden = false;
  let anyShown = false;
  for (const [key, prop] of Object.entries(props)) {
    if (filledSet.has(key)) continue;
    anyShown = true;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'at-mention__arg-chip' + (required.indexOf(key) >= 0 ? ' is-required' : '');
    chip.textContent = key;
    const desc = (prop && prop.description) || '';
    if (desc) chip.title = desc;
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      appendArg(key, prop);
    });
    argBar.appendChild(chip);
  }
  if (!anyShown) argBar.hidden = true;
}

// appendArg(key, prop)
//
// Appends ` key=\`\`` at the end of the textarea value and places the
// cursor between the backticks. Called when the user taps an arg chip.
function appendArg(key, prop) {
  if (!textarea) return;
  const isString = !prop || prop.type === 'string' || !prop.type;
  const suffix = isString ? ' ' + key + '=`' + (prop.description || '') + '`' : ' ' + key + '= ';
  const pos = textarea.value.length;
  textarea.value = textarea.value.slice(0, pos) + suffix + textarea.value.slice(pos);
  if (isString) {
    // Cursor after opening backtick
    textarea.selectionStart = textarea.selectionEnd = pos + key.length + 3;
  } else {
    textarea.selectionStart = textarea.selectionEnd = pos + suffix.length;
  }
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.focus();
  activeToolArgs.push(key);
  if (activeToolParams) renderArgBar(activeToolParams.properties, activeToolParams.required, activeToolArgs);
}

function clearArgBar() {
  if (argBar) { argBar.innerHTML = ''; argBar.hidden = true; }
  activeToolParams = null;
  activeToolArgs = [];
}

function hide() {
visible = false;
filtered = [];
range = null;
activeFilter = null;
if (popup) popup.hidden = true;
// Don't clear the arg bar on hide — user may tap outside and come back
}

// ---- Input detection ---------------------------------------------------

function onInput() {
  const ta = textarea;
  if (!ta) return;

  const pos = ta.selectionStart;
  const val = ta.value;

  let start = pos - 1;
  while (start >= 0 && val[start] !== '@') start--;

  if (start < 0 || val[start] !== '@') {
    if (visible) hide();
    return;
  }

  if (start > 0 && !/\s/.test(val[start - 1]) && val[start - 1] !== '(') {
    if (visible) hide();
    return;
  }

  const afterAt = val.slice(start + 1);
  const q = afterAt.slice(0, pos - start - 1).toLowerCase();
  if (/\s/.test(q)) {
    // User typed a space after the tool name → they're entering args.
    // Keep the popup hidden and let send() handle the invocation.
    if (visible) hide();
    return;
  }

  // Replace the WHOLE token on selection, not just the part before the
  // caret: editing `@src/fo|o.js` and picking a file must not leave `o.js`.
  let end = pos;
  while (end < val.length && !/\s/.test(val[end])) end++;
  range = { start, end };
  const wasVisible = visible;
query = q;
selectedIdx = 0;
// Starting a fresh @-mention (no query): reset to the mixed "All" view.
if (!q) activeFilter = null;
filtered = filterItems(q);
visible = true;
renderPopup();
  // A fresh `@` refreshes the catalog (including a throttled file rescan)
  // so files created since the chat opened can be mentioned.
  if (!wasVisible) refreshAtMentionItems({ rescan: true });
}

function onKeydown(e) {
  if (!visible) return;
  // Exact direct commands do not depend on the suggestion cache. Handle them
  // before the empty-list guard so a slow catalog refresh cannot turn an
  // explicit restart/action into a newline or model turn.
  if (e.key === 'Enter') {
    const restartInvocation = parseDirectRestartInvocation(textarea && textarea.value);
    if (restartInvocation && uiState && typeof uiState._runRestartCommand === 'function') {
      e.preventDefault();
      hide();
      uiState._runRestartCommand();
      return;
    }
    const exactAction = findExactCustomAction(
      textarea && textarea.value,
      uiState && uiState.customActions
    );
    if (exactAction && uiState && typeof uiState._runCustomAction === 'function') {
      e.preventDefault();
      hide();
      uiState._runCustomAction(exactAction);
      return;
    }
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    hide();
    if (textarea) textarea.focus();
    return;
  }
  const f = filtered;
  if (!f.length) return;

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    selectedIdx = (selectedIdx + 1) % f.length;
    renderPopup();
    scrollSelectedIntoView();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    selectedIdx = (selectedIdx - 1 + f.length) % f.length;
    renderPopup();
    scrollSelectedIntoView();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    selectItem(selectedIdx);
  }
}

function scrollSelectedIntoView() {
  if (!popup) return;
  const sel = popup.querySelector('.is-selected');
  if (sel) sel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function onDocClick(e) {
  if (!visible) return;
  if (!popup || !textarea) return;
  if (popup.contains(e.target)) return;
  if (textarea.contains(e.target)) return;
  hide();
}

// ---- Public API ---------------------------------------------------------

export function mountAtMention(ta, popupEl, preactState, argBarEl) {
  textarea = ta;
  popup = popupEl;
  uiState = preactState;
  argBar = argBarEl || null;
  if (argBar) argBar.hidden = true;
  visible = false;
items = [];
itemsSignature = null;
filtered = [];
query = '';
range = null;
selectedIdx = 0;
activeFilter = null;
const projectDir = preactState.props && preactState.props.projectDir;
  if (projectDir) {
    buildItems(projectDir).then(newItems => {
      items = newItems;
      itemsSignature = JSON.stringify(newItems);
      notifyItemListeners();
    }).catch(() => {});
  }

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('keydown', onKeydown);
  document.addEventListener('click', onDocClick);

  return () => {
    textarea.removeEventListener('input', onInput);
    textarea.removeEventListener('keydown', onKeydown);
    document.removeEventListener('click', onDocClick);
    hide();
    uiState = null;
  };
}

export function refreshAtMentionItems(opts) {
  const projectDir = uiState && uiState.props && uiState.props.projectDir;
  if (projectDir) {
    // An explicit refresh always re-reads the live terminal set (`refresh`),
    // whatever the cache TTL says: opening the popup or ending a turn is
    // exactly when a terminal the user just opened has to appear.
    buildItems(projectDir, Object.assign({ refresh: true }, opts)).then(newItems => {
      const signature = JSON.stringify(newItems);
      if (signature === itemsSignature) return;
      itemsSignature = signature;
      items = newItems;
      notifyItemListeners();
          if (visible) {
            filtered = filterItems(query);
            renderPopup();
          }
    }).catch(() => {});
  }
}

export function isAtMentionActive() {
  return visible;
}

export function getAtMentionItems() {
  return items;
}

export function subscribeAtMentionItems(fn) {
  if (typeof fn !== 'function') return () => {};
  itemListeners.add(fn);
  return () => { itemListeners.delete(fn); };
}

// ---- Terminal mention ---------------------------------------------------

// The token the "Terminal" row inserts. Same rule as the server's
// TERMINAL_MENTION_RE in src/tools/cliSession.js.
export const TERMINAL_MENTION = 'terminal';
const TERMINAL_TOKEN_RE = /(^|\s)@terminal(?=$|[\s.,;:!?)])/i;

// mentionsTerminal(text) — the draft points the agent at the terminal.
export function mentionsTerminal(text) {
  return typeof text === 'string' && TERMINAL_TOKEN_RE.test(text);
}

// removeTerminalMention(text) — the chip's ×: drop every `@terminal`.
export function removeTerminalMention(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/(^|\s)@terminal(?=$|[\s.,;:!?)])/gi, '$1')
    .replace(/ {2,}/g, ' ')
    .replace(/^ +/, '');
}

// terminalMentionItems(liveSessions) — the CLI category's rows: this project's
// open terminals, one row each (src/server-handlers-tools.js serves
// GET /api/tools/cli/sessions). With no shell open the row still appears and
// says so, because an empty CLI chip is worse than a row that explains the
// state — the agent's note then asks the user to open File → Cli
// (src/tools/cliSession.js mentionMessage). `cli_read` / `cli_send` are not
// listed here: they are native tools, so they stay in the Tools category.
// terminalMentionItems(liveSessions, runningJobs) — the CLI category's rows.
// It mirrors what the Cli sheet lists, which is not only the interactive
// shell: the sheet's header switcher also offers the background commands
// started by `shell` / `group_cli` with `async: true`, and the File menu's
// Cli badge counts both (docs/features/background-terminal.md). Showing only
// the interactive session made a user watching a background command read
// "No terminal open".
//
// With nothing live, one row still appears and says so, because an empty CLI
// chip is worse than a row that explains the state — the agent's note then
// asks the user to open File → Cli (src/tools/cliSession.js mentionMessage).
// `cli_read` / `cli_send` are never listed here: they are native tools, so
// they stay in the Tools category.
export function terminalMentionItems(liveSessions, runningJobs) {
const sessions = Array.isArray(liveSessions) ? liveSessions.filter((s) => s && s.running) : [];
const jobs = Array.isArray(runningJobs) ? runningJobs.filter((j) => j && j.state === 'running') : [];
const rows = [];
sessions.forEach((s, i) => {
  const shell = String(s.shell || 'shell');
  rows.push({
  id: 'terminal:' + (s.id || i),
  label: rows.length === 0 ? 'Terminal' : 'Terminal ' + (rows.length + 1),
  subtitle: shell + ' \u00b7 open \u2014 the agent asks before it reads it',
  category: CATEGORY.CLI,
  icon: 'terminal',
  insert: TERMINAL_MENTION,
  pinned: true,
  searchText: ('terminal cli shell console command prompt output ' + shell).toLowerCase(),
  params: null
  });
});
jobs.forEach((j) => {
  const what = String(j.label || j.cmd || 'background command').split('\n')[0].slice(0, 60);
  rows.push({
  id: 'terminal:job:' + j.jobId,
  label: rows.length === 0 ? 'Terminal' : 'Terminal ' + (rows.length + 1),
  subtitle: 'background command still running \u00b7 ' + what,
  category: CATEGORY.CLI,
  icon: 'terminal',
  insert: TERMINAL_MENTION,
  pinned: true,
  searchText: ('terminal cli shell console command output background job ' + what).toLowerCase(),
  params: null
  });
});
if (rows.length) return rows;
return [{
  id: 'terminal',
  label: 'Terminal',
  subtitle: 'No terminal open \u2014 open File \u2192 Cli first',
  category: CATEGORY.CLI,
  icon: 'terminal',
  insert: TERMINAL_MENTION,
  pinned: true,
  searchText: 'terminal cli shell console command prompt output',
  params: null
}];
}

// ---- Composer file context chips ----------------------------------------
//
// Mirror src/tags.js `parseReferences` so the composer can show a row of
// context pills for every `@<file>` token in the current draft before the
// user hits Send.
//
// `candidateItems` is either the full `atMention` item catalog or an array
// of file items (`{ category: 'files', insert, label?, size?, excerpt? }`).
// Returns ordered unique matches:
//   [{ path, name, size, excerpt, oversized, tokens: ['@path', ...] }]
export function resolveMentionedFiles(text, candidateItems = items, opts = {}) {
  if (typeof text !== 'string' || !text || text.indexOf('@') === -1) return [];
  const maxBytes = (opts && Number.isInteger(opts.maxBytes) && opts.maxBytes > 0)
    ? opts.maxBytes
    : DEFAULT_MAX_FILE_BYTES;
  const fileList = Array.isArray(candidateItems)
    ? candidateItems.filter(i => i && (!i.category || i.category === CATEGORY.FILES || i.category === CATEGORY.ARTIFACTS) && typeof (i.insert || i.path) === 'string')
    : [];
  if (!fileList.length) return [];

  const byRel = new Map();
  const byBase = new Map();
  for (const item of fileList) {
    const rel = String(item.insert || item.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!rel || byRel.has(rel)) continue;
    const base = rel.split('/').pop() || rel;
    const entry = {
      path: rel,
      name: item.label || base,
      size: typeof item.size === 'number' ? item.size : null,
      excerpt: item.excerpt || null,
      sizeExempt: !!item.sizeExempt
    };
    byRel.set(rel, entry);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(entry);
  }
  for (const list of byBase.values()) {
    list.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  }

  const re = /(?:^|\s)@([^\s]+)/g;
  const resolvedOrder = [];
  const byResolvedPath = new Map();
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1];
    if (!raw) continue;
    let target = null;
    if (raw.indexOf('/') !== -1) {
      const norm = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '');
      target = byRel.get(norm) || null;
    } else {
      const hits = byBase.get(raw) || [];
      if (hits.length >= 1) target = hits[0];
    }
    if (!target) continue;
    const rawToken = '@' + raw;
    let rec = byResolvedPath.get(target.path);
    if (!rec) {
      const oversized = !target.excerpt && !target.sizeExempt && typeof target.size === 'number' && target.size > maxBytes;
      rec = {
        path: target.path,
        name: target.name,
        size: target.size,
        excerpt: target.excerpt,
        oversized,
        tokens: [rawToken]
      };
      byResolvedPath.set(target.path, rec);
      resolvedOrder.push(rec);
    } else if (!rec.tokens.includes(rawToken)) {
      rec.tokens.push(rawToken);
    }
  }
  return resolvedOrder;
}

// Remove every `@<token>` that resolved to `target` (either a resolved entry
// from `resolveMentionedFiles` or a relative file path string), collapsing
// duplicate whitespace left behind at the removal site.
export function removeMentionedFileFromText(text, target, candidateItems = items) {
  if (typeof text !== 'string' || !text) return '';
  let tokens = [];
  if (target && typeof target === 'object' && Array.isArray(target.tokens)) {
    tokens = target.tokens;
  } else if (typeof target === 'string' && target) {
    const found = resolveMentionedFiles(text, candidateItems).find(f => f.path === target);
    tokens = found ? found.tokens : ['@' + target, '@' + (target.split('/').pop() || target)];
  }
  if (!tokens.length) return text;
  const tokenSet = new Set(tokens);
  // Replace whitespace-delimited tokens that match any token for this file.
  let out = '';
  let lastIdx = 0;
  const re = /(^|\s)(@[^\s]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const lead = m[1];
    const tok = m[2];
    if (!tokenSet.has(tok)) continue;
    const tokenStart = m.index + lead.length;
    const tokenEnd = tokenStart + tok.length;
    out += text.slice(lastIdx, tokenStart);
    // If there is a leading space and a single trailing space on the same line,
    // consume the trailing space so `foo @file bar` becomes `foo bar`.
    if (lead && text[tokenEnd] === ' ') {
      lastIdx = tokenEnd + 1;
    } else if (!lead && text[tokenEnd] === ' ') {
      lastIdx = tokenEnd + 1;
    } else {
      lastIdx = tokenEnd;
    }
  }
  out += text.slice(lastIdx);
  return out;
}

export function formatMentionFileMeta(file) {
  if (!file) return 'Attached';
  if (file.excerpt && Number.isInteger(file.excerpt.start) && Number.isInteger(file.excerpt.end)) {
    return 'lines ' + file.excerpt.start + '–' + file.excerpt.end;
  }
  if (file.oversized) {
    return (typeof file.size === 'number' ? formatBytesShort(file.size) + ' · ' : '') + 'too large';
  }
  if (typeof file.size === 'number') {
    return formatBytesShort(file.size);
  }
  return 'attached';
}

function formatBytesShort(bytes) {
  if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  const kb = bytes / 1024;
  if (kb < 10) return kb.toFixed(1).replace(/\.0$/, '') + ' KB';
  return Math.round(kb) + ' KB';
}