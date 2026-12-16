// mouaif web — ProjectsView
import { h, Fragment } from 'preact';
import { confirmAction } from './ActionConfirmation.jsx';
import { useState, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { fetchJson, projectsReload, shareState, loadShareState, shareApi } from '../api.js';
import { subscribeChanges } from '../liveEvents.js';
import { ShareSheet } from './ShareSheet.jsx';
import { projectCards, projectCountText } from '../sharedProjects.js';
import { nav } from '../router.js';
import { formatCost } from '../usage.js';
import { useClickOutside } from '../hooks/useClickOutside.js';
import { useLongPressReorder } from '../hooks/useLongPressReorder.js';
import { PromptIcon } from './PromptIcon.jsx';
import { pinnedProfiles } from './settings/profileLaunchers.js';
import { WEBHOOK_ICON_PATH } from './chat/webhookDock.js';
import { HOOK_ICON_PATH } from './chat/hookEvents.js';
import { ProjectCardExtensions } from './ProjectCardExtensions.jsx';
import { ExtensionMenu } from './chat/ExtensionMenu.jsx';
const CHAT_PAGE_SIZE = 30;
// The server's cap on one /api/chats page.
const CHAT_PAGE_SIZE_MAX = 100;
// A card's search is a peek, not a page: the card holds about three rows and
// the server caps the list at its own maximum anyway.
const CHAT_SEARCH_LIMIT = 30;
// Typing is what the user does; a request per keystroke is not. Long enough to
// coalesce a burst of typing, short enough that a pause feels answered.
const CHAT_SEARCH_DEBOUNCE_MS = 220;

function fmtChatDate(chat) {
  const iso = chat && (chat.lastOpenedAt || chat.createdAt);
  if (!iso) return { kind: 'created', text: '' };
  const d = new Date(iso);
  if (isNaN(d.getTime())) return { kind: 'created', text: '' };
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const sameYear = d.getFullYear() === now.getFullYear();
  let text;
  if (sameDay) text = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  else if (sameYear) text = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  else text = d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
  return { kind: chat.lastOpenedAt ? 'opened' : 'created', text };
}

function ProjectMenu({ project, onRename, onUnregister, onMove, canMoveUp, canMoveDown, onShare }) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef(null);
  useClickOutside(menuRef, () => setOpen(false), open);
  // A project added from another mouaif: its settings live there (and open
  // through the share); here it can only be removed.
  if (project.shared) {
    return h('div', { ref: menuRef, class: 'project-card__menu' },
      h('button', {
        class: 'project-card__menu-btn', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': String(open),
        'aria-label': 'Shared project options', onClick: (e) => { e.stopPropagation(); setOpen(!open); }
      }, '⋯'),
      h('div', { class: 'menu-pop project-card__menu-pop', hidden: !open, role: 'menu', onClick: (e) => e.stopPropagation() },
        project.shared.online ? h('button', { type: 'button', onClick: () => { setOpen(false); nav('settings/project?projectDir=' + encodeURIComponent(project.path) + '&from=projects'); } }, 'Settings…') : null,
        h('button', { type: 'button', 'data-danger': '1', onClick: () => { setOpen(false); onUnregister(project); } }, 'Leave shared project')));
  }

  return h('div', { ref: menuRef, class: 'project-card__menu' },
    h('button', {
      class: 'project-card__menu-btn',
      type: 'button',
      'aria-haspopup': 'true',
      'aria-expanded': String(open),
      'aria-label': 'Project options',
      onClick: (e) => { e.stopPropagation(); setOpen(!open); }
    }, '⋯'),
    h('div', {
      class: 'menu-pop project-card__menu-pop',
      hidden: !open,
      role: 'menu',
      onClick: e => e.stopPropagation()
    },
      h('button', { type: 'button', onClick: () => { setOpen(false); nav('settings/project?projectDir=' + encodeURIComponent(project.path) + '&from=projects'); } }, 'Settings…'),
      h('button', { type: 'button', onClick: () => { setOpen(false); onRename(project); } }, 'Rename…'),
      onShare ? h('button', { type: 'button', onClick: () => { setOpen(false); onShare(project); } }, 'Share project…') : null,
      // The keyboard / one-tap route to the same reorder a long press does.
      onMove && (canMoveUp || canMoveDown) ? h('button', { type: 'button', disabled: !canMoveUp, onClick: () => { setOpen(false); onMove(project, -1); } }, 'Move up') : null,
      onMove && (canMoveUp || canMoveDown) ? h('button', { type: 'button', disabled: !canMoveDown, onClick: () => { setOpen(false); onMove(project, 1); } }, 'Move down') : null,
      h('button', { type: 'button', 'data-danger': '1', onClick: () => { setOpen(false); onUnregister(project); } }, 'Unregister')
    )
  );
}

// The card's filter: which chats the list shows. The server does the
// narrowing (GET /api/chats?filter=), so paging and "Scroll for more…" follow it.
const FILTER_PATHS = {
  all: 'M3 5h18l-7 8.5V19l-4 2v-7.5L3 5Z',
  draft: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z',
  recurring: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  webhook: WEBHOOK_ICON_PATH,
  hooks: HOOK_ICON_PATH
};
const CHAT_FILTERS = [
  { id: 'all', label: 'All chats' },
  { id: 'draft', label: 'Drafts' },
  { id: 'recurring', label: 'Recurring' },
  { id: 'webhook', label: 'Webhooks' },
  { id: 'hooks', label: 'Hooks' }
];

function FilterIcon({ id, size = 18 }) {
  return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
    h('path', { d: FILTER_PATHS[id] || FILTER_PATHS.all }));
}

// The button wears the icon of the chosen filter (a funnel for "All chats"),
// so a shortened list says why.
function ProjectFilter({ project, value, onChange }) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef(null);
  useClickOutside(menuRef, () => setOpen(false), open);
  const active = value !== 'all';
  const current = CHAT_FILTERS.find((f) => f.id === value) || CHAT_FILTERS[0];

  return h('div', { ref: menuRef, class: 'project-card__menu' },
    h('button', {
      class: 'project-card__menu-btn project-card__filter-btn',
      type: 'button',
      'data-active': active ? '1' : undefined,
      'aria-haspopup': 'true',
      'aria-expanded': String(open),
      'aria-label': 'Filter chats in ' + (project.name || project.path) + ': ' + current.label,
      title: 'Filter: ' + current.label,
      onClick: (e) => { e.stopPropagation(); setOpen(!open); }
    }, h(FilterIcon, { id: current.id, size: 18 })),
    h('div', {
      class: 'menu-pop project-card__menu-pop project-card__filter-pop',
      hidden: !open,
      role: 'menu',
      onClick: e => e.stopPropagation()
    },
      CHAT_FILTERS.map((f) => h('button', {
        key: f.id,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': String(f.id === value),
        class: f.id === value ? 'project-card__filter-opt is-on' : 'project-card__filter-opt',
        onClick: () => { setOpen(false); onChange(f.id); }
      }, h(FilterIcon, { id: f.id, size: 16 }), h('span', null, f.label)))
    )
  );
}

// highlightMatch(text, query) -> the text with every occurrence of the query
// wrapped in a <mark>. The search row is a reminder of *why* a chat matched,
// and the eye finds the reason faster when the hit itself stands out instead
// of being somewhere in a muted grey line. Case-insensitive, no regex (a user
// types punctuation — `(` must not throw), and the plain string is returned
// when nothing matches so callers need no special case.
function highlightMatch(text, query) {
  const str = String(text || '');
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return str;
  const lower = str.toLowerCase();
  if (lower.indexOf(needle) < 0) return str;
  const out = [];
  let from = 0;
  let at = lower.indexOf(needle);
  let key = 0;
  while (at >= 0) {
    if (at > from) out.push(str.slice(from, at));
    out.push(h('mark', { class: 'project-card__chat-hit', key: 'hit' + key++ }, str.slice(at, at + needle.length)));
    from = at + needle.length;
    at = lower.indexOf(needle, from);
  }
  if (from < str.length) out.push(str.slice(from));
  return out;
}

function ProjectSearchIcon({ size = 18 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true'
  },
    h('circle', { cx: '11', cy: '11', r: '7' }),
    h('path', { d: 'M20 20l-3.9-3.9' })
  );
}

// A shared project whose machine is off: its chats live there, so there is
// nothing to list until it is back.
function OfflineChats({ project }) {
  return h('ul', { class: 'project-card__chats', 'aria-label': 'Chats in ' + (project.name || project.path) },
    h('li', { class: 'project-card__chats-empty project-card__offline-note' },
      project.shared.machine + ' is offline. Its chats come back when it reconnects.'));
}

function ChatList({ project, filter, revision = 0 }) {
  const [chats, setChats] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [offset, setOffset] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
// Appended to every list request; empty for "all".
const filterQuery = filter && filter !== 'all' ? '&filter=' + filter : '';
const [isCreating, setIsCreating] = useState(false);
const [prompts, setPrompts] = useState([]);
// Built-in prompt-size profiles pinned to this card (icon + promptSize).
const [pinnedBuiltins, setPinnedBuiltins] = useState([]);
// Search state. `searchOpen` is the field's presence, `term` what the user
// typed, `results` the last answered query. While `results.query === term` the
// list renders the results; the moment the term moves on it falls back to the
// normal chat page, so a stale result can never be attributed to a new term.
const [searchOpen, setSearchOpen] = useState(false);
const [term, setTerm] = useState('');
const [results, setResults] = useState(null);
const [searching, setSearching] = useState(false);
const searchInputRef = useRef(null);
const searchSeq = useRef(0);
// load(quiet, limit) — the first page of chats plus the card's launchers.
// A quiet load (the list coming back from a chat, see `revision`) keeps the
// rows on screen instead of flashing "loading chats…", and asks for as many
// rows as were already loaded so the restored scroll position still exists.
function load(quiet, limit, isCanceled) {
async function init() {
if (!quiet) setLoading(true);
try {
const none = { status: 0, body: {} };
const [r, promptRes, profileRes, resolvedRes] = await Promise.all([
fetchJson('/api/chats?projectDir=' + encodeURIComponent(project.path) + '&offset=0&limit=' + limit + filterQuery),
fetchJson('/api/prompts?projectDir=' + encodeURIComponent(project.path)).catch(() => none),
fetchJson('/api/prompt-profiles').catch(() => none),
fetchJson('/api/settings/resolved?projectDir=' + encodeURIComponent(project.path)).catch(() => none)
]);
if (isCanceled()) return;
setPrompts(promptRes.status === 200 ? (promptRes.body.prompts || []) : []);
setPinnedBuiltins(pinnedProfiles(
profileRes.status === 200 ? profileRes.body.profiles : [],
resolvedRes.status === 200 && resolvedRes.body.resolved ? resolvedRes.body.resolved.profileLaunchers : null
));
if (r.status === 200) {
const list = r.body.chats || [];
          setChats(list);
          setTotal(r.body.total || list.length);
          setOffset(list.length);
        } else if (!quiet) {
          setChats([]);
          setTotal(0);
        }
      } catch (err) {
        if (!isCanceled() && !quiet) { setChats([]); setTotal(0); }
      }
      if (!isCanceled()) setLoading(false);
    }
    return init();
  }
  useEffect(() => {
    let canceled = false;
    load(false, CHAT_PAGE_SIZE, () => canceled);
    return () => { canceled = true; };
  }, [project.path, filter]);
  // `revision` moves when the parked list is shown again (ProjectsView): the
  // chat that was open may have been renamed, created or deleted meanwhile.
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (revision === seenRevision.current) return;
    seenRevision.current = revision;
    let canceled = false;
    load(true, Math.min(Math.max(CHAT_PAGE_SIZE, offset), CHAT_PAGE_SIZE_MAX), () => canceled);
    return () => { canceled = true; };
  }, [revision]);

  async function loadMore() {
    if (loadingMore || loading || offset >= total) return;
    setLoadingMore(true);
    try {
      const r = await fetchJson('/api/chats?projectDir=' + encodeURIComponent(project.path) + '&offset=' + offset + '&limit=' + CHAT_PAGE_SIZE + filterQuery);
      if (r.status === 200) {
        const list = r.body.chats || [];
        setChats(prev => [...prev, ...list]);
        setTotal(r.body.total || total || (offset + list.length));
        setOffset(prev => prev + list.length);
      }
    } catch (err) {}
    setLoadingMore(false);
  }

  // Debounced search. The field is a controlled input, so every keystroke
  // re-renders; only a settled term goes to the network. Each request carries a
  // sequence number: the response that is not the newest one is dropped, since
  // a slow early request must never overwrite a later answer.
  useEffect(() => {
    const q = term.trim();
    if (!searchOpen) return;
    if (!q) { setResults(null); setSearching(false); return; }
    setSearching(true);
    const mine = ++searchSeq.current;
    const timer = setTimeout(async () => {
      try {
        const r = await fetchJson(
          '/api/chats/search?projectDir=' + encodeURIComponent(project.path)
          + '&q=' + encodeURIComponent(q) + '&limit=' + CHAT_SEARCH_LIMIT
        );
        if (mine !== searchSeq.current) return;
        if (r.status === 200) setResults({ query: q, chats: r.body.chats || [] });
        else setResults({ query: q, chats: [], error: 'HTTP ' + r.status });
      } catch (err) {
        if (mine === searchSeq.current) setResults({ query: q, chats: [], error: 'network error' });
      }
      if (mine === searchSeq.current) setSearching(false);
    }, CHAT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term, searchOpen, project.path]);

  function openSearch() {
    setSearchOpen(true);
    // Focus after the field exists — the input is mounted by the same render
    // that sets the flag, so it is not in the tree yet when this runs.
    requestAnimationFrame(() => {
      const el = searchInputRef.current;
      if (el && el.focus) el.focus();
    });
  }

  function closeSearch() {
    searchSeq.current++;   // drop any answer still in flight
    setSearchOpen(false);
    setTerm('');
    setResults(null);
    setSearching(false);
  }

  // A chat deleted from inside a search result must also leave the normal list
  // and the counts, so both views read from the same state.
  function dropChat(chatId) {
    setChats(prev => prev.filter(c => c.id !== chatId));
    setTotal(prev => Math.max(0, prev - 1));
    setOffset(prev => Math.max(0, prev - 1));
    setResults(prev => prev ? Object.assign({}, prev, { chats: prev.chats.filter(c => c.id !== chatId) }) : prev);
  }

  // createChat(promptId?, promptSize?) — a custom prompt launcher passes
  // its id; a built-in launcher passes its prompt-size profile id.
  async function createChat(promptId = null, promptSize = null) {
setIsCreating(true);
try {
const body = { projectDir: project.path };
if (promptId) body.promptId = promptId;
if (promptSize) body.promptSize = promptSize;
const r = await fetchJson('/api/chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.status !== 201) { alert('create chat failed: HTTP ' + r.status); setIsCreating(false); return; }
      const chat = r.body && r.body.chat;
      if (chat && chat.id) {
        nav('chat/' + encodeURIComponent(chat.id) + '?projectDir=' + encodeURIComponent(project.path));
        // The list stays mounted under the chat, so it must not come back
        // with its buttons still disabled.
        setIsCreating(false);
      } else {
        // Fallback: reload list
        const r2 = await fetchJson('/api/chats?projectDir=' + encodeURIComponent(project.path) + '&offset=0&limit=' + CHAT_PAGE_SIZE + filterQuery);
        if (r2.status === 200) {
          const list = r2.body.chats || [];
          setChats(list);
          setTotal(r2.body.total || list.length);
          setOffset(list.length);
        }
        setIsCreating(false);
      }
    } catch (err) {
      alert('create chat failed: network error');
      setIsCreating(false);
    }
  }

  async function deleteChat(chat) {
    if (!await confirmAction('Delete chat', 'Delete chat "' + (chat.title || chat.id) + '"?')) return;
    const r = await fetchJson('/api/chats/' + encodeURIComponent(chat.id) + '?projectDir=' + encodeURIComponent(project.path), { method: 'DELETE' });
    if (r.status !== 200) { alert('delete failed: HTTP ' + r.status); return; }
    dropChat(chat.id);
  }

  // chatRow(c, match) — one row of the card's chat list.
  //
  // The same renderer serves the normal page and the search results, because a
  // search hit *is* a chat and must behave identically (tap to open, × to
  // delete, running dot, draft marker). `match` — the `matchField` the search
  // returned — adds the one thing a plain row cannot show: the snippet, which
  // is why this row is in the list when the title alone does not explain it.
  function chatRow(c, match) {
const costBits = c.totalCost || { total: 0, known: false, currency: 'USD' };
const costStr = costBits.known ? formatCost(costBits.total) : '--';
const dateBits = fmtChatDate(c);
const dateStr = (dateBits.kind === 'created' ? 'new · ' : '') + dateBits.text;
const traceStr = c.trace ? ' · trace' : '';
const titleStr = (c.title && c.title.trim()) ? c.title : 'New chat';
// A chat with no persisted messages but a non-empty composer draft is a
// "draft-only" chat. The project card surfaces the start of the draft and
// a yellow (warning) indicator — the inverse of the blue "running" accent.
//
// The list payload carries `draftSnippet` (a bounded head of the draft) and
// `hasDraftImage` instead of the `draft` / `draftAttachments` bodies: a
// pending picture is up to 8 base64 data URLs, and shipping them for every
// row made the whole Chats tab slow. Nothing here needs the body — only the
// first line and "is there also a picture?".
const msgCount = typeof c.messageCount === 'number' ? c.messageCount : 0;
const draftText = typeof c.draftSnippet === 'string' ? c.draftSnippet : '';
const hasDraftImage = c.hasDraftImage === true;
const draftOnly = !c.running && msgCount === 0 && (draftText.trim().length > 0 || hasDraftImage);
const draftSnippet = draftOnly
? (draftText.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Image draft')
: '';
const chatPrompt = c.promptId ? prompts.find((prompt) => prompt.id === c.promptId) : null;
const isMatch = typeof match === 'string' && match.length > 0;
// Why the row is in the results, when the row does not already say it. A
// `title` hit needs no badge: the title is right there with the term in
// emphasis. So only a message hit (`text`) and a draft hit (`draft`) are
// labelled — the same two badges as before, one per row.
const isTitleHit = match === 'title';
// The snippet is only worth a line when it says something the title does not.
// A title hit's snippet is the title, and printing it twice would waste the
// row's single extra line.
const showSnippet = isMatch && typeof c.snippet === 'string' && c.snippet.trim() !== ''
  && c.snippet.trim() !== titleStr;
const showBadge = isMatch && !isTitleHit;
return h('li', {
key: c.id,
'data-match': match || undefined,
class: showSnippet ? 'project-card__chat project-card__chat--match' : 'project-card__chat',
onClick: () => nav('chat/' + c.id + '?projectDir=' + encodeURIComponent(project.path)),
'aria-label': showSnippet
  ? titleStr + ' — ' + (match === 'draft' ? 'draft: ' : '') + c.snippet
  : c.running ? titleStr + ' (running)' : draftOnly ? draftSnippet + ' (draft)' : undefined
},
h('div', { class: 'project-card__chat-main' },
  h('div', { class: 'project-card__chat-line' },
    chatPrompt ? h('span', {
      class: 'project-card__chat-prompt',
      title: chatPrompt.title,
      'aria-label': 'Prompt: ' + chatPrompt.title
    }, h(PromptIcon, { name: chatPrompt.icon, size: 17 })) : null,
    draftOnly
      ? h('span', { class: 'project-card__chat-title project-card__chat-title--draft' }, draftSnippet)
      : h('span', { class: 'project-card__chat-title' },
          isTitleHit ? highlightMatch(titleStr, term) : titleStr),
    showBadge ? h('span', {
      class: 'project-card__chat-badge',
      'data-match': match,
      title: match === 'draft' ? 'Matched composer draft' : 'Matched message text'
    }, match === 'draft' ? 'draft' : 'text') : null
  ),
  showSnippet ? h('div', { class: 'project-card__chat-snippet' }, highlightMatch(c.snippet, term)) : null
),
c.recurring ? h('span', {
class: 'project-card__chat-recurring',
title: 'Recurring task',
role: 'img',
'aria-label': 'Recurring task'
}, h(FilterIcon, { id: 'recurring', size: 15 })) : null,
c.webhook ? h('span', {
class: 'project-card__chat-recurring project-card__chat-webhook',
title: 'Webhook',
role: 'img',
'aria-label': 'Webhook'
}, h(FilterIcon, { id: 'webhook', size: 15 })) : null,
c.hooks ? h('span', {
class: 'project-card__chat-recurring project-card__chat-hooks',
title: 'Has its own hooks',
role: 'img',
'aria-label': 'Has its own hooks'
}, h(FilterIcon, { id: 'hooks', size: 15 })) : null,
draftOnly
? h('span', { class: 'project-card__chat-draft', 'aria-hidden': 'true' })
: c.running ? h('span', { class: 'project-card__chat-running', 'aria-hidden': 'true' }) : null,
h('span', {
class: 'project-card__chat-meta',
'data-trace': c.trace ? '1' : undefined,
'data-running': c.running ? '1' : undefined,
'data-draft': draftOnly ? '1' : undefined,
'data-cost-known': costBits.known ? '1' : '0'
}, costStr + ' · ' + dateStr + traceStr),
// chat.list.action views (docs/features/extensions.md): this chat's id.
project.shared ? null : h(ExtensionMenu, { projectDir: project.path, chatId: c.id, slot: 'chat.list.action',
  class: 'project-card__chat-ext', label: 'Extension actions for ' + titleStr }),
h('button', {
class: 'project-card__chat-delete',
type: 'button',
'aria-label': 'Delete chat ' + titleStr,
onClick: (e) => { e.stopPropagation(); deleteChat(c); }
}, '×')
);
  }

  // `results.query` is the term the server actually answered. Comparing it to
  // the live `term` is what keeps a stale result off the screen: while the user
  // types, the list falls back to the normal page instead of showing hits for
  // the previous word.
  const answered = results && results.query === term.trim() ? results : null;
  const searchMode = searchOpen && term.trim().length > 0;
  const rows = searchMode
    ? (answered ? answered.chats.map((c) => chatRow(c, c.matchField)) : [])
    : chats.map((c) => chatRow(c, undefined));

  // How many hits the current term answered with, stated beside the field so
  // the user knows whether three rows is the whole answer or the first three.
  // Only for a non-empty answer: "no match" is the empty row's job, and a
  // failed search says so there too.
  const hitCount = answered && !answered.error ? answered.chats.length : 0;

  return h(Fragment, null,
    searchOpen ? h('div', { class: 'project-card__search' },
      h('span', { class: 'project-card__search-icon', 'aria-hidden': 'true' }, h(ProjectSearchIcon, { size: 16 })),
      // The field and its clear × share one wrapper: the × is positioned on
      // the field's trailing edge, so wiping the term reads as part of the
      // field ("start over") rather than as a second action beside it — the
      // close × at the end of the bar stays the only way out.
      h('div', { class: 'project-card__search-field' },
        h('input', {
          ref: searchInputRef,
          class: 'project-card__search-input',
          type: 'search',
          value: term,
          // The placeholder names the fields after a colon, the way the app's
          // other fields do, and stays short enough not to be clipped in a
          // 360 px card. The full sentence lives in `aria-label` below.
          // (The input keeps `type="search"` for the phone keyboard's Search
          // key; its native clear button is hidden in CSS, since the card draws
          // its own × inside the field.)
          placeholder: 'Search chats: title, draft, text',
          'aria-label': 'Search chats in ' + (project.name || project.path) + ' by title, draft, or message text',
          autocomplete: 'off',
          autocapitalize: 'none',
          autocorrect: 'off',
          spellcheck: 'false',
          enterkeyhint: 'search',
          onInput: (e) => setTerm(e.currentTarget.value),
          onKeyDown: (e) => {
            if (e.key === 'Escape') { e.preventDefault(); closeSearch(); return; }
            // Enter opens the newest hit — it is the row a tap would have
            // opened. Without this the keyboard's search key does nothing.
            if (e.key === 'Enter') {
              e.preventDefault();
              if (answered && !answered.error && answered.chats.length) {
                nav('chat/' + answered.chats[0].id + '?projectDir=' + encodeURIComponent(project.path));
              }
            }
          }
        }),
        // In-field clear: wipes the term and keeps the field open, so a second
        // search is one tap away. Hidden (and out of the tab order) while the
        // term is already empty.
        h('button', {
          class: 'project-card__search-clear',
          type: 'button',
          hidden: term.length === 0,
          tabIndex: term.length === 0 ? -1 : 0,
          'aria-label': 'Clear search term',
          title: 'Clear',
          onClick: () => {
            setTerm('');
            const el = searchInputRef.current;
            if (el && el.focus) el.focus();
          }
        }, '×')
      ),
      h('span', {
        class: 'project-card__search-count',
        hidden: hitCount === 0,
        'aria-live': 'polite'
      },
        h('span', { class: 'project-card__search-count-n' }, String(hitCount)),
        h('span', { class: 'project-card__search-count-word' }, hitCount === 1 ? ' match' : ' matches')
      ),
      h('button', {
        class: 'project-card__search-close',
        type: 'button',
        'aria-label': 'Close search',
        onClick: closeSearch
      }, '×')
    ) : null,
    h('ul', {
      class: 'project-card__chats',
      'aria-label': 'Chats in ' + (project.name || project.path),
      onScroll: (e) => {
        const el = e.currentTarget;
        if (!searchMode && el.scrollTop + el.clientHeight >= el.scrollHeight - 48) {
          loadMore();
        }
      }
    },
      searchMode ?
        (searching && !answered ? h('li', { class: 'project-card__chats-empty' }, 'searching…')
        : answered && answered.error ? h('li', { class: 'project-card__chats-empty' }, 'search failed: ' + answered.error)
        : answered && answered.chats.length === 0 ? h('li', { class: 'project-card__chats-empty' }, 'No chat matches “' + term.trim() + '”.')
        : rows)
      : (loading ? h('li', { class: 'project-card__chats-empty' }, 'loading chats…')
        : (chats.length === 0) ? h('li', { class: 'project-card__chats-empty' },
          filter === 'draft' ? 'No drafts.' : filter === 'recurring' ? 'No recurring chats.' : filter === 'webhook' ? 'No chats with a webhook.' : filter === 'hooks' ? 'No chats with hooks of their own.' : 'No chats yet. Tap "+ New chat" below to start one.')
        : rows),
      searchMode ? null :
      loadingMore ? h('li', { class: 'project-card__chats-more' }, 'Loading more…') :
      (!loading && offset < total) ? h('li', { class: 'project-card__chats-more' }, 'Scroll for more…') : null
    ),
h('div', { class: 'project-card__new-actions' },
h('button', {
class: 'project-card__new',
type: 'button',
onClick: () => createChat(),
disabled: isCreating
}, '+ New chat'),
prompts.filter((prompt) => prompt.showOnProjectCard).map((prompt) => h('button', {
class: 'project-card__prompt-new',
type: 'button',
key: prompt.id,
onClick: () => createChat(prompt.id),
disabled: isCreating,
'aria-label': 'New chat with ' + prompt.title,
title: 'New chat with ' + prompt.title
}, h(PromptIcon, { name: prompt.icon, size: 20 }))),
pinnedBuiltins.map((p) => h('button', {
class: 'project-card__prompt-new',
type: 'button',
key: 'profile:' + p.id,
onClick: () => createChat(null, p.id),
disabled: isCreating,
'aria-label': 'New chat with ' + p.label,
title: 'New chat with ' + p.label
}, h(PromptIcon, { name: p.icon, size: 20 }))),
h('button', {
class: 'project-card__search-open',
type: 'button',
'aria-expanded': String(searchOpen),
onClick: () => { if (searchOpen) closeSearch(); else openSearch(); },
'aria-label': searchOpen ? 'Close chat search' : 'Search chats in ' + (project.name || project.path),
title: searchOpen ? 'Close search' : 'Search chats'
}, h(ProjectSearchIcon, { size: 18 }))
)
);
}

// The status line shows the card count by default. It is computed at render
// from the cards on screen — this mouaif's projects plus the ones added from
// another mouaif — so the number always agrees with the list.
const COUNT_STATUS = '\u0000count';

// Each card's chat-list scroll offset, by project id. Hiding the section
// (display: none) drops them.
function readCardScroll(section) {
  const cards = {};
  if (!section) return cards;
  section.querySelectorAll('[data-project-id] .project-card__chats').forEach((el) => {
    const id = el.closest('[data-project-id]').getAttribute('data-project-id');
    if (el.scrollTop) cards[id] = el.scrollTop;
  });
  return cards;
}
function restoreCardScroll(section, cards) {
  if (!section || !cards) return;
  section.querySelectorAll('[data-project-id] .project-card__chats').forEach((el) => {
    const id = el.closest('[data-project-id]').getAttribute('data-project-id');
    if (cards[id]) el.scrollTop = cards[id];
  });
}

// ProjectsView({ parked }) — the Chats tab. App keeps it mounted but `parked`
// (hidden, inert) under a chat or another drill-in page opened from it, so
// Back shows the same list at the same scroll position instead of rebuilding
// it from the network (docs/features/chat-list-return.md).
export function ProjectsView({ parked = false }) {
  const [projects, setProjects] = useState([]);
  const sectionRef = useRef(null);
  const wasParked = useRef(false);
  const savedCards = useRef(null);
  // The main region's offset, kept by a scroll listener: by the time this view
  // renders parked, App has already made the main region the chat's flex
  // column, which is not a scroller, so its offset reads 0.
  const mainScroll = useRef(0);
  const parkedNow = useRef(parked);
  parkedNow.current = parked;
  // Bumped each time the list is shown again; every ChatList refreshes quietly.
  const [revision, setRevision] = useState(0);
  // Read the card offsets while the list is still laid out: this render is the
  // one that hides it, and the section has not changed yet.
  if (parked && !wasParked.current) savedCards.current = readCardScroll(sectionRef.current);
  // The project whose Share sheet is open (docs/features/share-project.md).
  const [sharing, setSharing] = useState(null);
  // Per-card chat filter ('all' | 'draft' | 'recurring' | 'webhook' | 'hooks'), by project id.
  const [filters, setFilters] = useState({});
  const [statusText, setStatusText] = useState('loading…');
  const [statusState, setStatusState] = useState('busy');
  const listRef = useRef(null);
  const projectsRef = useRef([]);
  const reorder = useLongPressReorder({ listRef, onReorder: commitOrder, idAttr: 'data-project-id' });
  const statusTimer = useRef(0);

  // Show `text` in the status line for a moment, then go back to the count.
  function flashStatus(text, state) {
    clearTimeout(statusTimer.current);
    setStatusText(text);
    setStatusState(state || 'success');
    statusTimer.current = setTimeout(() => {
      setStatusText(COUNT_STATUS);
      setStatusState(null);
    }, 2500);
  }
  useEffect(() => () => clearTimeout(statusTimer.current), []);

  // loadProjects(quiet) — a quiet load (the list shown again) keeps the
  // count in the status line instead of flashing "loading…".
  async function loadProjects(quiet) {
    // A reload mid-drag would re-render the cards under the finger.
    if (reorder.isDragging()) return;
    clearTimeout(statusTimer.current);
    if (!quiet) {
      setStatusText('loading…');
      setStatusState('busy');
    }
    try {
      const r = await fetchJson('/api/projects/registered');
      if (r.status !== 200) {
        setStatusText('HTTP ' + r.status);
        setStatusState('error');
        return;
      }
      const list = r.body.projects || [];
      setProjects(list);
      projectsRef.current = list;
      setStatusText(COUNT_STATUS);
      setStatusState(null);
    } catch (err) {
      setStatusText('network error');
      setStatusState('error');
    }
  }

  useEffect(() => {
    loadProjects().catch(err => {
      setStatusText('load failed');
      setStatusState('error');
      console.warn('loadProjects rejected:', err);
    });
    loadShareState();
  }, [projectsReload.value]);

  useEffect(() => {
    const main = sectionRef.current && sectionRef.current.parentElement;
    if (!main) return undefined;
    const onScroll = () => { if (!parkedNow.current) mainScroll.current = main.scrollTop; };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => main.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    if (parked) { wasParked.current = true; return; }
    if (!wasParked.current) return;
    wasParked.current = false;
    const section = sectionRef.current;
    restoreCardScroll(section, savedCards.current);
    savedCards.current = null;
    if (section && section.parentElement) section.parentElement.scrollTop = mainScroll.current;
    setRevision((n) => n + 1);
    loadProjects(true).catch(() => {});
    loadShareState();
    // Slide back in from the left: the page under the chat, not a new one.
    if (section) {
      section.classList.remove('projects-view--return');
      void section.offsetWidth;
      section.classList.add('projects-view--return');
    }
  }, [parked]);

  // Shared projects come and go with the other machine: refresh their
  // online state when the server says it changed
  // (docs/features/live-events.md).
  useEffect(() => subscribeChanges({ app: ['share'], onChange: () => loadShareState() }), []);

  // Save a new card order. The list is reordered at once (the card is already
  // where the user put it) and the server confirms; if it does not, the list is
  // reloaded so the screen shows what is actually stored.
  async function commitOrder(ids) {
    const byId = new Map(projectsRef.current.map((p) => [p.id, p]));
    const next = ids.map((id) => byId.get(id)).filter(Boolean);
    if (next.length !== projectsRef.current.length) return;
    projectsRef.current = next;
    setProjects(next);
    let ok = false;
    try {
      const r = await fetchJson('/api/projects/registered/order', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
      ok = r.status === 200;
    } catch (err) {}
    if (!ok) {
      await loadProjects();
      flashStatus('reorder failed', 'error');
    }
  }

  function moveProject(project, delta) {
    const ids = projectsRef.current.map((p) => p.id);
    const from = ids.indexOf(project.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    commitOrder(ids);
    // Announced through the status line, which is an aria-live region.
    flashStatus('Moved ' + (project.name || project.path) + ' to ' + (to + 1) + ' of ' + ids.length);
  }

  async function renameProject(project) {
    const next = prompt('Rename project', project.name || project.path);
    if (next == null) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === project.name) return;
    const r = await fetchJson('/api/projects/registered/' + encodeURIComponent(project.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: trimmed }) });
    if (r.status !== 200) { alert('rename failed: HTTP ' + r.status); return; }
    loadProjects();
  }

  async function unregisterProject(project) {
    if (project.shared) {
      if (!await confirmAction('Leave project', 'Leave "' + (project.name || project.path) + '"? It stays on ' + project.shared.machine + '.')) return;
      try { await shareApi('DELETE', '/api/share/shares/' + project.shared.id); }
      catch (err) { alert('leave failed: ' + err.message); return; }
      loadShareState();
      return;
    }
    if (!await confirmAction('Unregister', 'Unregister project "' + (project.name || project.path) + '"? The folder on disk is not touched.')) return;
    const r = await fetchJson('/api/projects/registered/' + encodeURIComponent(project.id), { method: 'DELETE' });
    if (r.status !== 200) { alert('unregister failed: HTTP ' + r.status); return; }
    loadProjects();
  }

  // Projects added from another mouaif, after this mouaif's own.
  const share = shareState.value;
  const outgoingCount = (dir) => (share.outgoing || []).filter((s) => s.projectDir === dir).length;
  const cards = projectCards(projects, share);

  return h('section', {
    ref: sectionRef,
    class: 'projects-view',
    hidden: parked,
    inert: parked,
    'aria-hidden': parked ? 'true' : undefined,
    onAnimationEnd: (e) => { if (e.target === e.currentTarget) e.currentTarget.classList.remove('projects-view--return'); }
  },
    sharing ? h(ShareSheet, { project: sharing, onClose: () => { setSharing(null); loadShareState(); } }) : null,
    h('div', { class: 'page-bar' },
      h('div', { class: 'page-bar__title' }, 'Chats'),
      h('span', {
        class: 'status page-bar__status',
        'data-state': (statusText === COUNT_STATUS ? (cards.length ? 'success' : null) : statusState) || undefined,
        'aria-live': 'polite'
      }, statusText === COUNT_STATUS ? projectCountText(cards) : statusText),
      h('button', { class: 'page-bar__add tap-target', type: 'button', onClick: () => nav('projects/new'), 'aria-label': 'Add project' }, '+')
    ),
    h('ul', { class: 'projects__list', ref: listRef, 'aria-label': 'Registered projects' },
      cards.length === 0 && statusState !== 'busy' ?
      h('li', { class: 'projects__empty' },
        h('span', { class: 'projects__empty-icon', dangerouslySetInnerHTML: { __html: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.379a1.5 1.5 0 0 1 1.06.44L11.88 8.38a.5.5 0 0 0 .354.146H19.5A1.5 1.5 0 0 1 21 10.027v7.473A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-10Z"/></svg>' } }),
        h('p', { class: 'projects__empty-title' }, 'No projects yet'),
        h('p', { class: 'projects__empty-text' }, 'Tap "Add project" to register a folder on disk. Each project keeps its own chats, prompt profile, and trace setting.')
      )
      : cards.map((p, index) => {
          const shared = p.shared || null;
          const costBits = shared
            ? { total: shared.usage ? shared.usage.cost : 0, known: !!(shared.usage && shared.usage.known) }
            : (p.totalCost || { total: 0, known: false, currency: 'USD' });
          const costStr = costBits.known ? formatCost(costBits.total) : '--';
          const sharedOut = shared ? 0 : outgoingCount(p.path);
          return h('li', {
            key: p.id, class: 'project-card' + (shared ? ' project-card--shared' : ''), 'data-project-id': p.id,
            'data-offline': shared && !shared.online ? '1' : undefined,
            // Once the entrance animation has played the card keeps its place
            // for good: moving it in the DOM (a reorder) would replay it.
            onAnimationEnd: (e) => { if (e.target === e.currentTarget) e.currentTarget.setAttribute('data-entered', '1'); }
          },
            // Press and hold the header to lift the card and drag it.
            h('div', shared
              ? { class: 'project-card__head' }
              : { class: 'project-card__head', onPointerDown: (e) => reorder.start(e, p.id), onContextMenu: reorder.suppress },
              h('div', { class: 'project-card__identity' },
                h('div', { class: 'project-card__name' }, p.name || p.path,
                  sharedOut ? h('span', { class: 'project-card__share-badge', title: 'Shared with ' + sharedOut + (sharedOut === 1 ? ' mouaif' : ' mouaifs') }, 'Shared') : null),
                shared
                  ? h('div', { class: 'project-card__shared-from' },
                    h('span', { class: 'share-sheet__dot', 'data-online': shared.online ? '1' : '0', 'aria-hidden': 'true' }),
                    'Shared from ' + shared.machine + (shared.online ? '' : ' · offline'))
                  : h('div', { class: 'project-card__path' }, p.path)
              ),
              h('span', { class: 'project-card__cost', title: shared ? 'Provider cost on this mouaif' : undefined }, costStr),
              shared && !shared.online ? null : h(ProjectFilter, { project: p, value: filters[p.id] || 'all', onChange: (f) => setFilters((prev) => Object.assign({}, prev, { [p.id]: f })) }),
              h(ProjectMenu, { project: p, onRename: renameProject, onUnregister: unregisterProject, onMove: shared ? null : moveProject, canMoveUp: index > 0, canMoveDown: index < projects.length - 1, onShare: shared ? null : setSharing })
            ),
            shared && !shared.online
              ? h(OfflineChats, { project: p })
              : h(ChatList, { key: shared ? 'online' : 'local', project: p, filter: filters[p.id] || 'all', revision }),
            shared ? null : h(ProjectCardExtensions, { projectDir: p.path })
          );
      })
    )
  );
}