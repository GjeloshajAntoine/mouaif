// mouaif web — shared model picker field
//
// A Preact version of the chat top bar's model picker: a two-line
// trigger (model id over provider id) that opens the same modal the
// chat head shows — search input, per-provider filter chips, model
// sections grouped by provider, a refresh button, and an inline
// empty-state card. It is the drop-in replacement for the old single
// <select> model dropdowns that only listed project model ids.
//
// Used by:
//   - the chat top bar (pinned/recent sections, sheet variant,
//     max-output slot, iOS keyboard + scroll handling)
//   - the subagent authorization card (project + live catalog union)
//   - the Settings → Project → Agents editor (project + live catalogs)
//
// It is self-contained: no dependency on the chat state hook or the
// imperative chat picker module. Bookmark state (pinned/recent) is
// owned by the caller and passed in, so the field stays a pure view.
import { h } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'preact/hooks';
import { useBackClose } from '../hooks/useBackClose.js';
import { appProviders, fetchJson, isCliConnection, loadApp, modelLabel, providerLabel } from '../api.js';
import { ModelPreferences } from './ModelPreferences.jsx';

// modelsForField(list) — normalize a flat model list into
// { id, provider, label, ghost } rows, dropping falsy entries and
// defaulting a missing provider to '' (rendered under an "Other"
// section). `ghost` marks an active model that is no longer in the
// catalog so the picker can still surface + clear it.
function normalizeModels(list) {
  const out = new Map();
  for (const m of (list || [])) {
    if (!m || !m.id) continue;
    const provider = m.provider || '';
    const key = provider + '\u0000' + m.id;
    if (out.has(key)) continue;
    out.set(key, { id: m.id, provider, label: m.label || '', note: m.note || '', ghost: !!m.ghost, live: !!m.live, liveOnly: !!m.liveOnly });
  }
  return Array.from(out.values());
}

// groupByProvider(rows) — [{ provider, items }] sorted by provider,
// each section's items sorted by id. '' provider becomes 'Other'.
function groupByProvider(rows) {
  const map = new Map();
  for (const m of rows) {
    const bucket = map.get(m.provider) || [];
    bucket.push(m);
    map.set(m.provider, bucket);
  }
  const out = [];
  for (const [provider, items] of map) {
    items.sort((a, b) => a.id.localeCompare(b.id));
    out.push({ provider, items });
  }
  out.sort((a, b) => (a.provider || 'Other').localeCompare(b.provider || 'Other'));
  return out;
}

function matches(m, q) {
  if (!q) return true;
  return (m.id || '').toLowerCase().indexOf(q) >= 0
    || (m.label || '').toLowerCase().indexOf(q) >= 0;
}

function keyOf(m) {
  return (m.provider || '') + '\u0000' + m.id;
}

// rowFromKey(key, list) -> { id, provider, label }
//
// A bookmarked row addressed by its `provider\0id` key, resolved against the
// loaded catalog for a label when one is present. Bookmarks are the user's own
// record and must survive a catalog that is empty, still loading, or narrowed
// by a filter, so an unresolved key yields a plain { id, provider } row rather
// than being dropped.
function rowFromKey(key, list) {
  const at = key.indexOf('\u0000');
  if (at < 0) return null;
  const provider = key.slice(0, at);
  const id = key.slice(at + 1);
  if (!id) return null;
  return (list || []).find((m) => keyOf(m) === key) || { id, provider, label: '' };
}

// readableName(m) — the provider's name for a model, '' when it only has an ID.
function readableName(m) {
  return m && m.label && m.label !== m.id ? m.label : '';
}

// RowName — the readable name with the exact ID under it. The ID is left out
// when the name already contains it (`mistral-large-latest (mistral-large-4)`).
// A row without a name shows its ID, then the caller's `note` if there is one.
function RowName({ m }) {
  const name = readableName(m);
  const badge = m.live ? h('span', { class: 'mp__badge mp__badge--live' }, 'LIVE') : null;
  return h('span', { class: 'mp__row-name' },
    name ? h('span', { class: 'mp__row-label' }, name, badge) : null,
    name && name.includes(m.id) ? null : h('span', { class: 'mp__row-id' }, m.id, name ? null : badge),
    !name && m.note ? h('span', { class: 'mp__row-note' }, m.note) : null
  );
}

// Pin glyph (filled when pinned, outline otherwise). Mirrors the old
// imperative chat picker's icon.
function PinIcon({ pinned }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true',
    fill: pinned ? 'currentColor' : 'none',
    stroke: pinned ? 'none' : 'currentColor',
    'stroke-width': pinned ? 0 : 2
  },
  h('path', { d: 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z' })
  );
}

// ModelPickerField
//
// props:
//   models          — array of { id, provider?, label?, note?, ghost? }
//   value           — controlled { providerId, modelId } selection
//   onChange        — (selection | null) => void; parent updates value
//   allowClear      — bool, show a "clear/inherit" action row at the top
//   clearLabel      — string for that row (default "Inherit chat model")
//   placeholder     — trigger text when no value and no clear row
//   noProviders     — bool, style the trigger as "no providers configured"
//   label           — optional field label above the trigger
//   refresh         — optional async () => {} to re-fetch the catalog
//   refreshEmpty    — optional status text for the no-models empty state
//   disabled        — bool
//   ariaLabel       — trigger aria-label (default "Pick model")
//   className       — extra class on the root `.mp` element
//   variant         — 'dropdown' | 'sheet' | 'chat'; both sheet variants
//                     use the chat picker's mobile viewport modal, while
//                     'chat' also applies the compact top-bar trigger layout
//   pinned          — Set<string> of "providerId\0modelId" bookmarks
//   onTogglePin     — (model) => void, shown when provided (pin button)
//   recent          — Array<{ provider, id, ts }> recency, newest first
//   recommended     — Array<{ id, provider }> rows to show first, in this
//                     order, above Pinned/Recent. Rows already pinned or
//                     recent are dropped so nothing is listed twice.
//   extraProviders  — Array<string> provider ids to show as chips even
//                     when they currently have zero models
//   allowNativeIds  — bool, let a CLI connection take a model ID it doesn't list
//   onOpen          — () => void, called when the sheet opens
//   children        — optional slot rendered between the head and chips
export function ModelPickerField(props) {
  const {
    models,
    value,
    onChange,
    allowClear = false,
    clearLabel = 'Inherit chat model',
    placeholder = 'Pick a model',
    noProviders = false,
    label,
    refresh,
    refreshEmpty = 'Refresh models',
    disabled = false,
    ariaLabel = 'Pick model',
    className,
    variant = 'dropdown',
    open: controlledOpen,
    onOpenChange,
    pinned,
    onTogglePin,
    preferenceContext,
    recent: recentProp,
    recommended,
    extraProviders,
    allowNativeIds = false,
    onOpen,
    children
  } = props;

  // providerLabel and the CLI check read the app settings, which a settings page
  // opened directly may not have loaded yet. Render again once they arrive.
  const [appLoaded, setAppLoaded] = useState(false);
  useEffect(() => { loadApp().then(() => setAppLoaded(true)).catch(() => {}); }, []);
  const takesNativeIds = (provider) => allowNativeIds && isCliConnection(provider);
  const nativeKey = appProviders().map(p => p && p.id).filter(takesNativeIds).join('\n');

  const list = useMemo(() => {
    const normalized = normalizeModels(models);
    if (value && value.modelId) {
      const p = value.providerId || '';
      const id = value.modelId;
      if (!normalized.some((m) => m.id === id && (m.provider || '') === p)) {
        normalized.unshift({ id, provider: p, label: '', ghost: !takesNativeIds(p) });
      }
    }
    for (const row of normalized) {
      if (row.id === 'default' && takesNativeIds(row.provider)) row.label = 'CLI default';
    }
    return normalized;
  }, [models, value && value.providerId, value && value.modelId, nativeKey]);
  // Recents outlive the connection they ran on. Once the settings are loaded,
  // drop the ones whose provider is gone: picking one could only fail.
  const extraKey = (extraProviders || []).join('\n');
  const recent = useMemo(() => {
    if (!recentProp || !appLoaded) return recentProp;
    const live = new Set([...appProviders().map(p => p && p.id), ...(extraProviders || []), ...list.filter(m => !m.ghost).map(m => m.provider)]);
    return recentProp.filter(r => !r.provider || live.has(r.provider));
  }, [recentProp, appLoaded, extraKey, list]);
  const [open, setOpen] = useState(false);
  // Support both uncontrolled (internal state, the default for the auth
  // card / Agents editor) and controlled (chat head's `open` +
  // onOpenChange so stream.js can force it open when the chat has no
  // model). When a controlled `open` prop is present it wins.
  const isControlled = typeof controlledOpen === 'boolean';
  const effectiveOpen = isControlled ? controlledOpen : open;
  const setEffectiveOpen = useCallback((v) => {
    if (isControlled) { if (onOpenChange) onOpenChange(v); }
    else setOpen(v);
  }, [isControlled, onOpenChange]);
  const [q, setQ] = useState('');
  const [providerFilter, setProviderFilter] = useState('all');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const refreshingRef = useRef(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const rootRef = useRef(null);
  const popRef = useRef(null);
  const searchRef = useRef(null);
  const listRef = useRef(null);
  const triggerRef = useRef(null);
  const backdropPressRef = useRef(false);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const isSheet = variant === 'sheet' || variant === 'chat';
  // Selection and models are controlled props. Keep only transient UI
  // concerns (open/search/filter/refreshing) as local component state.
  const sel = (value && (value.providerId || value.modelId))
    ? { providerId: value.providerId || '', modelId: value.modelId || '' }
    : null;

  const closeAndRestoreFocus = useCallback(() => {
    // Release native modal inertness before returning focus to the trigger.
    if (isSheet && popRef.current && popRef.current.open) popRef.current.close();
    setEffectiveOpen(false);
    if (triggerRef.current) triggerRef.current.focus({ preventScroll: true });
  }, [setEffectiveOpen, isSheet]);
  const [editing, setEditing] = useState(null);
  useEffect(() => { setEditing(null); }, [effectiveOpen, preferenceContext?.chatId, preferenceContext?.projectDir]);
  useBackClose(effectiveOpen, closeAndRestoreFocus);

  const { projectDir, chatId } = preferenceContext || {};
  const showPreferences = effectiveOpen && !!preferenceContext;
  const [configured, setConfigured] = useState(() => new Set());
  useEffect(() => {
    setConfigured(new Set());
    if (!showPreferences) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function loadConfigured() {
      const params = new URLSearchParams({ configured: '1' });
      if (projectDir) params.set('projectId', projectDir);
      if (chatId) params.set('chatId', chatId);
      const { status, body } = await fetchJson('/api/model-preferences?' + params, { signal });
      if (signal.aborted || status !== 200 || !Array.isArray(body?.configured)) return;
      setConfigured(new Set(body.configured.map(({ providerId, modelId }) =>
        keyOf({ provider: providerId, id: modelId }))));
    }
    loadConfigured().catch(() => {}); // Badges are optional; keep the picker usable offline.
    return () => controller.abort();
  }, [showPreferences, projectDir, chatId]);

  function onSaved(data) {
    const saved = data.hiddenScopes?.length || [data.app, data.project, data.chat].some(values => values && Object.keys(values).length);
    setConfigured(prev => {
      const next = new Set(prev);
      if (saved) next.add(keyOf(editing));
      else next.delete(keyOf(editing));
      return next;
    });
  }

  function preferencesButton(m) {
    if (!preferenceContext || !m.provider || m.ghost) return null;
    const saved = configured.has(keyOf(m));
    return h('button', {
      type: 'button', class: 'mp__pin mp__preferences' + (saved ? ' is-configured' : ''),
      title: saved ? 'Model options · saved settings' : 'Model options',
      'aria-label': 'Model options for ' + m.id + ' · ' + providerLabel(m.provider) + (saved ? ' · saved settings' : ''),
      'aria-haspopup': 'dialog',
      onClick: () => setEditing(m)
    }, h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'aria-hidden': 'true' },
      h('path', { d: 'M2 7h5m5 0h10M2 17h10m5 0h5' }),
      h('circle', { cx: 9.5, cy: 7, r: 2.5 }), h('circle', { cx: 14.5, cy: 17, r: 2.5 })));
  }

  // Outside taps must not steal focus from the control being tapped.
  useEffect(() => {
    if (!effectiveOpen || isSheet) return;
    const onDocClick = (ev) => {
      if (rootRef.current && !rootRef.current.contains(ev.target)) setEffectiveOpen(false);
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') closeAndRestoreFocus();
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('touchstart', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('touchstart', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [effectiveOpen, isSheet, setEffectiveOpen, closeAndRestoreFocus]);

  // Loading models never controls focus or remounts the search input.
  useEffect(() => {
    if (!effectiveOpen) {
      setOptionsOpen(false);
      return;
    }
    if (onOpenRef.current) onOpenRef.current();
  }, [effectiveOpen]);

  // Size before focusing: a keyboard may already be open in the composer.
  // Keep the fixed sheet inside the visual viewport throughout keyboard
  // resize/pan events. Native scrollers + CSS overscroll containment handle
  // gestures; cancelling touchmove here used to swallow tap-sized row drags.
  useLayoutEffect(() => {
    if (!effectiveOpen || !isSheet) return;
    const pop = popRef.current;
    if (!pop) return;
    const vv = window.visualViewport;
    let frame = 0;
    // Capture once: background auto-scroll must not move the open dialog
    // later just because focus changes. Viewport changes only clamp it.
    const anchor = triggerRef.current && triggerRef.current.getBoundingClientRect();
    const sync = () => {
    const height = vv && vv.height ? vv.height : window.innerHeight;
    const top = vv ? Math.max(0, vv.offsetTop) : 0;
    pop.style.setProperty('--model-picker-viewport-height', height + 'px');
    pop.style.setProperty('--model-picker-viewport-top', top + 'px');
    // Desktop remains anchored near the trigger, but the native top layer
    // cannot inherit its coordinates from a positioned/scrolled ancestor.
    // Re-measure the trigger on viewport resize/orientation so the dropdown
    // stays aligned when the window width changes.
    const rect = (triggerRef.current && triggerRef.current.getBoundingClientRect()) || anchor;
    if (rect) {
      const bottom = Math.min(Math.max(top, rect.bottom + 4), top + height - Math.min(280, height));
      pop.style.setProperty('--model-picker-anchor-top', bottom + 'px');
      pop.style.setProperty('--model-picker-anchor-left', rect.left + 'px');
      pop.style.setProperty('--model-picker-available-height', Math.max(0, top + height - bottom) + 'px');
    }
    };
    const scheduleSync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    };
    if (vv) {
      vv.addEventListener('resize', sync);
      vv.addEventListener('scroll', sync);
    }
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    pop.addEventListener('focusin', scheduleSync);
    pop.addEventListener('focusout', scheduleSync);
    sync();
    // showModal promotes the sheet out of every clipping/transform/scroll
    // ancestor and makes background controls inert, including incoming cards.
    if (!pop.open) pop.showModal();
    return () => {
      if (pop.open) pop.close();
      cancelAnimationFrame(frame);
      if (vv) {
        vv.removeEventListener('resize', sync);
        vv.removeEventListener('scroll', sync);
      }
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
      pop.removeEventListener('focusin', scheduleSync);
      pop.removeEventListener('focusout', scheduleSync);
      pop.style.removeProperty('--model-picker-viewport-height');
      pop.style.removeProperty('--model-picker-viewport-top');
      pop.style.removeProperty('--model-picker-anchor-top');
      pop.style.removeProperty('--model-picker-anchor-left');
      pop.style.removeProperty('--model-picker-available-height');
    };
  }, [effectiveOpen, isSheet]);

  useLayoutEffect(() => {
    if (effectiveOpen && searchRef.current) searchRef.current.focus({ preventScroll: true });
  }, [effectiveOpen]);

  const providers = useMemo(() => {
    const set = [];
    for (const m of list) {
      if (m.provider && set.indexOf(m.provider) < 0) set.push(m.provider);
    }
    for (const p of (extraProviders || [])) {
      if (p && set.indexOf(p) < 0) set.push(p);
    }
    return set.sort((a, b) => a.localeCompare(b));
  }, [list, extraProviders]);

  const counts = useMemo(() => {
    const c = { all: list.length };
    for (const m of list) c[m.provider] = (c[m.provider] || 0) + 1;
    for (const p of (extraProviders || [])) if (p && c[p] === undefined) c[p] = 0;
    return c;
  }, [list, extraProviders]);

  // Only offer an unlisted ID after the user picks a specific CLI connection.
  // Keep the original case: search is case-insensitive, model IDs aren't.
  const native = takesNativeIds(providerFilter);
  const filtered = useMemo(() => {
    let rows = list;
    if (providerFilter !== 'all') rows = rows.filter((m) => m.provider === providerFilter);
    const id = q.trim();
    const qq = id.toLowerCase();
    if (qq) rows = rows.filter((m) => matches(m, qq));
    // Match src/ai-cli.js: only model IDs, never flags or command lines.
    if (native && id !== 'default' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+\[\]-]{0,199}$/.test(id) && !rows.some(m => m.id === id)) {
      rows.push({ provider: providerFilter, id, note: 'Use native ID' });
    }
    return rows;
  }, [list, providerFilter, q, native]);

  const groups = useMemo(() => groupByProvider(filtered), [filtered]);
  const selectedKey = sel ? (sel.providerId + '\u0000' + sel.modelId) : null;
  const hasQuery = !!q.trim();
  const showingFullList = providerFilter === 'all' && !hasQuery;
  // A bookmarked row is rendered even when the catalog is empty or still
  // loading, so the empty-state card must not be drawn underneath one — that
  // read as "no models" over a list that had rows in it.
  const hasRows = groups.length > 0
    || (showingFullList && (!!(recommended && recommended.length) || !!(pinned && pinned.size) || !!(recent && recent.length)));

  function pick(m) {
    closeAndRestoreFocus();
    if (onChange) onChange({ providerId: m.provider, modelId: m.id });
  }
  function pickClear() {
    closeAndRestoreFocus();
    if (onChange) onChange(null);
  }  async function doRefresh() {
    if (!refresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshError('');
    try {
      const result = await refresh();
      if (result && result.error) setRefreshError(result.error);
    } catch {
      setRefreshError('Could not refresh models. Try again.');
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }
  // Keep pointer activation from blurring search before click runs. Keyboard
  // users can still Tab to the actions; only an already-focused search is kept.
  function keepSearchFocus(ev) {
    if (ev.button === 0 && document.activeElement === searchRef.current) ev.preventDefault();
  }
  function doClearSearch() {
    setQ('');
    if (listRef.current) listRef.current.scrollTop = 0;
    // Stay in the activating gesture (important for iOS keyboard focus).
    if (searchRef.current) searchRef.current.focus({ preventScroll: true });
  }

  // The trigger is narrow: drop the vendor from names like "Anthropic: Claude
  // Opus 5.6". A CLI default keeps its own wording, which names the CLI.
  const selName = sel ? modelLabel(sel.modelId, sel.providerId) : '';
  const selRow = sel && selName === sel.modelId ? list.find((m) => keyOf(m) === selectedKey) : null;
  const trigId = sel ? (readableName(selRow).replace(/^[^:]+: /, '') || selName) : (allowClear ? clearLabel : placeholder);
  const trigProvider = sel ? providerLabel(sel.providerId) : (noProviders ? 'add a provider in Settings → Providers' : '');
  const isEmpty = !sel && !allowClear;
  const rootClass = 'mp'
    + (className ? ' ' + className : '')
    + (variant === 'chat' ? ' mp--chat mp--sheet' : (variant === 'sheet' ? ' mp--sheet' : ''));

  return h('div', { class: rootClass, ref: rootRef },
    label ? h('label', { class: 'mp__label' }, label) : null,
    h('button', {
    ref: triggerRef,
    type: 'button',
    class: 'mp__trigger tap-target' + (isEmpty ? ' is-empty' : '') + (noProviders ? ' no-providers' : ''),
      disabled: !!disabled,
      'aria-label': ariaLabel,
      'aria-haspopup': 'dialog',
      'aria-expanded': String(effectiveOpen),
      onClick: () => setEffectiveOpen(!effectiveOpen)
    },
    h('span', { class: 'mp__stack' },
      h('span', { class: 'mp__id' }, trigId),
      h('span', { class: 'mp__provider' }, trigProvider)
    ),
    h('span', { class: 'mp__caret', 'aria-hidden': 'true' }, h(Icon, { name: 'chevron-down', size: 12 }))
    ),
    effectiveOpen ? h(isSheet ? 'dialog' : 'div', {
      class: 'mp__pop',
      role: 'dialog',
      'aria-modal': isSheet ? 'true' : undefined,
      'aria-label': ariaLabel,
      ref: popRef,
      onCancel: isSheet && !editing ? (ev) => { ev.preventDefault(); closeAndRestoreFocus(); } : undefined,
      onKeyDown: isSheet ? (ev) => {
        // Search inputs can consume Escape before the native cancel event.
        if (!editing && ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeAndRestoreFocus(); }
      } : undefined,
      // Dismiss only gestures that start AND end outside the content.
      // A text-selection drag from search onto the backdrop is not a tap.
      onPointerDown: isSheet ? (ev) => {
        const r = ev.currentTarget.getBoundingClientRect();
        backdropPressRef.current = ev.target === ev.currentTarget
          && (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom);
      } : undefined,
      onPointerCancel: isSheet ? () => { backdropPressRef.current = false; } : undefined,
      onClick: isSheet ? (ev) => {
        const startedOutside = backdropPressRef.current;
        backdropPressRef.current = false;
        if (!startedOutside || ev.target !== ev.currentTarget) return;
        const r = ev.currentTarget.getBoundingClientRect();
        if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) closeAndRestoreFocus();
      } : undefined
    },
      editing && preferenceContext ? h(ModelPreferences, {
        projectDir, chatId, model: editing, onSaved, onDismiss: () => setEditing(null)
      }) : null,
      h('div', { class: 'mp__head' },
        h('input', {
          ref: searchRef,
          class: 'mp__search',
          type: 'search',
          placeholder: native ? 'Search or enter native model ID' : 'Search models',
          'aria-label': native ? 'Search or enter native model ID' : 'Search models',
          value: q,
          onInput: (e) => setQ(e.currentTarget.value)
        }),
        children ? h('button', {
          type: 'button',
          class: 'mp__options' + (optionsOpen ? ' is-active' : ''),
          'aria-label': optionsOpen ? 'Hide chat fallbacks' : 'Show chat fallbacks',
          title: 'Chat fallbacks',
          'aria-expanded': String(optionsOpen),
          onClick: () => setOptionsOpen(!optionsOpen)
        },
        h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', 'aria-hidden': 'true' },
          h('path', { d: 'M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.84a.5.5 0 0 0-.5.42l-.36 2.54a7.03 7.03 0 0 0-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.66 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88L2.78 14.16a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.5.39 1.05.71 1.63.94l.36 2.54a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.54c.58-.23 1.13-.55 1.63-.94l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.04-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z' })
        )
        ) : null,
        refresh ? h('button', {
          type: 'button',
          class: 'mp__refresh',
          'aria-label': 'Refresh model lists',
          title: 'Refresh model lists',
          disabled: refreshing,
          onPointerDown: keepSearchFocus,
          onClick: doRefresh
        },
        h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true' },
          h('path', { d: 'M12 4V1L7 6l5 5V7c3.31 0 6 2.69 6 6 0 1-.25 1.97-.7 2.8l1.46 1.46A7.93 7.93 0 0 0 20 13c0-4.42-3.58-8-8-8Zm-5.3 7.7A7.93 7.93 0 0 0 4 13c0 4.42 3.58 8 8 8v3l5-5-5-5v3c-3.31 0-6-2.69-6-6 0-1 .25-1.97.7-2.8L5.24 10.24Z', fill: 'currentColor' })
        )
        ) : null,
        h('button', {
          type: 'button',
          class: 'mp__close',
          'aria-label': 'Close',
          title: 'Close',
      onClick: closeAndRestoreFocus
        }, '×')
      ),
      children ? h('div', {
        class: 'mp__options-panel',
        hidden: !optionsOpen
      }, children) : null,
      providers.length ? h('div', { class: 'mp__chips', role: 'tablist', 'aria-label': 'Filter by provider' },
        [{ id: 'all', label: 'All' }].concat(providers.map((p) => ({ id: p, label: providerLabel(p) }))).map((c) =>
          h('button', {
            key: c.id,
            type: 'button',
            class: 'mp__chip' + (providerFilter === c.id ? ' is-active' : ''),
            onClick: () => setProviderFilter(c.id)
          },
          h('span', { class: 'mp__chip-label' }, c.label),
          h('span', { class: 'mp__chip-count' }, String(counts[c.id] || 0))
          )
        )
      ) : null,
      refreshError ? h('p', { class: 'mp__refresh-error', role: 'alert' }, refreshError) : null,
      h('div', { class: 'mp__list', ref: listRef, 'aria-busy': refreshing ? 'true' : undefined },
        allowClear ? h('div', {
          class: 'mp__clear' + (!sel ? ' is-active' : ''),
          role: 'button',
          tabindex: '0',
          onClick: pickClear,
          onKeyDown: (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pickClear(); }
          }
        },
h('span', { class: 'mp__clear-id' }, clearLabel)
) : null,
        showingFullList && recommended
        ? renderBookmarkSection('Recommended', recommendedRows(list, recommended, pinned, recent))
        : null,
        showingFullList && pinned ? renderBookmarkSection('Pinned', pinnedRows(pinned, list)) : null,
        showingFullList && recent ? renderRecentSection(recent, list, pinned) : null,
        !groups.length && !hasRows ? h('div', { class: 'mp__empty' },
          h('p', { class: 'mp__empty-title' }, hasQuery ? 'No matches' : (list.length ? 'No models for this provider' : (hasRows ? 'No other models' : 'No models yet'))),
          h('p', { class: 'mp__empty-text' }, hasQuery
            ? 'No model matches "' + q + '". Try a shorter query or clear the search.'
            : (refresh ? refreshEmpty : (list.length ? '' : 'Connect a provider in Settings to list its models.'))),
          h('div', { class: 'mp__empty-actions' },
            refresh ? h('button', {
              type: 'button',
              class: 'mp__empty-action',
              disabled: refreshing,
              onPointerDown: keepSearchFocus,
              onClick: doRefresh
            }, refreshing ? 'Refreshing…' : refreshEmpty) : null,
            hasQuery ? h('button', {
              type: 'button',
              class: 'mp__empty-action mp__empty-action--clear',
              onPointerDown: keepSearchFocus,
              onClick: doClearSearch
            }, 'Clear search') : null
          )
        ) : groups.map((g) =>
          h('section', { class: 'mp__section', key: g.provider || 'other' },
            h('div', { class: 'mp__section-head' },
              h('span', { class: 'mp__section-title' }, providerLabel(g.provider) || 'Other'),
              h('span', { class: 'mp__section-count' }, String(g.items.length))
            ),
            g.items.map((m) => {
              const key = keyOf(m);
              return h('div', {
              key,
              class: 'mp__row' + (key === selectedKey ? ' is-active' : '') + (m.ghost ? ' is-ghost' : '')
              },
              h('button', {
              type: 'button',
              class: 'mp__row-select',
              'aria-label': 'Select model ' + m.id,
              onClick: () => pick(m)
              },
              h(RowName, { m }),
              h('span', { class: 'mp__row-meta' }, m.ghost ? 'unavailable' : providerLabel(m.provider || ''))
              ),
              preferencesButton(m),
              !m.ghost && onTogglePin ? h('button', {
              type: 'button',
              class: 'mp__pin',
              'aria-label': 'Pin model ' + m.id,
              'aria-pressed': pinned && pinned.has(key) ? 'true' : 'false',
              onClick: () => onTogglePin(m)
              }, h(PinIcon, { pinned: pinned && pinned.has(key) })) : null
              );
            })
          )
        )
      )
    ) : null
  );

  function renderBookmarkSection(title, items) {
    if (!items.length) return null;
    return h('section', { class: 'mp__section', key: title.toLowerCase() },
      h('div', { class: 'mp__section-head' },
        h('span', { class: 'mp__section-title' }, title),
        h('span', { class: 'mp__section-count' }, String(items.length))
      ),
      items.map((m) => {
        const key = keyOf(m);
        return h('div', {
        key,
        class: 'mp__row' + (key === selectedKey ? ' is-active' : '')
        },
        h('button', {
        type: 'button',
        class: 'mp__row-select',
        'aria-label': 'Select model ' + m.id,
        onClick: () => pick(m)
        },
        h(RowName, { m }),
        h('span', { class: 'mp__row-meta' }, providerLabel(m.provider || ''))
        ),
        preferencesButton(m),
        onTogglePin ? h('button', {
        type: 'button',
        class: 'mp__pin',
        'aria-label': 'Pin model ' + m.id,
        'aria-pressed': pinned && pinned.has(key) ? 'true' : 'false',
        onClick: () => onTogglePin(m)
        }, h(PinIcon, { pinned: pinned && pinned.has(key) })) : null
        );
      })
    );
  }

  // pinnedRows(pinnedSet, fullList) — every pinned key as a row. The pin is the
  // user's own record, so it survives a catalog that is empty or still loading;
  // the loaded entry supplies the label when there is one.
  function pinnedRows(pinnedSet, fullList) {
    const rows = [];
    for (const key of pinnedSet) {
      const row = rowFromKey(key, fullList);
      if (row) rows.push(row);
    }
    return rows;
  }

  // recommendedRows(list, refs, pinnedSet, recentItems) — the caller's rows, in
  // the caller's order, resolved against the normalized list. Rows that the
  // Pinned/Recent sections below already show are dropped: the whole point of a
  // short list is that it is short, and a row listed twice reads as a bug.
  function recommendedRows(list, refs, pinnedSet, recentItems) {
    const elsewhere = new Set((recentItems || []).map((r) => (r.provider || '') + '\u0000' + r.id));
    const out = [];
    for (const ref of (refs || [])) {
      const key = (ref.provider || '') + '\u0000' + ref.id;
      if (elsewhere.has(key) || (pinnedSet && pinnedSet.has(key))) continue;
      const found = list.find((m) => keyOf(m) === key);
      if (found) out.push(found);
    }
    return out;
  }

  // The Recent section is the server-backed record of what the user actually
  // used, newest first, so it renders whether or not the loaded catalog still
  // carries each entry (the picker opens before the live catalogs resolve).
  function renderRecentSection(recentItems, fullList, pinnedSet) {
    if (!recentItems.length) return null;
    const seen = new Set();
    const rows = [];
    for (const r of recentItems) {
      const key = (r.provider || '') + '\u0000' + r.id;
      if (seen.has(key)) continue;
      seen.add(key);
      if (pinnedSet && pinnedSet.has(key)) continue;
      const m = (fullList || []).find((x) => keyOf(x) === key);
      rows.push(m || { id: r.id, provider: r.provider || '', label: r.id === 'default' && takesNativeIds(r.provider) ? 'CLI default' : '' });
      if (rows.length >= 5) break;
    }
    if (!rows.length) return null;
    return renderBookmarkSection('Recent', rows);
  }
}

export { normalizeModels, groupByProvider };
