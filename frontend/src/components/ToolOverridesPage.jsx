// mouaif web — Settings → Project → Tool wording (its own page)
//
// Reworked mobile-first Tool Wording Studio (docs/features/tool-overrides.md).
// - Wording Sets Deck at the top: Built-in + all custom sets as scannable
//   cards/pills showing which set is Active (working for chats) and how many
//   tools each modifies, with 1-tap New, Duplicate, and Import.
// - Edit mode: edit descriptions & top-level field renames with an inline
//   "vs Built-in" diff toggle inside every tool row so you never lose context.
// - Compare mode: side-by-side / stacked word-level diff between any two sets
//   (defaulting to Built-in vs selected set), with Swap and per-tool Copy.
// - Everything edits a draft; nothing is written until Save in the sticky bar.
import { h, Fragment } from 'preact';
import { Icon } from './Icon.jsx';
import { confirmAction } from './ActionConfirmation.jsx';
import { back as goBack } from '../router.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fetchJson, activeProject } from '../api.js';
import { sectionIcon } from './settingsProjectUi.js';
import { settingsLink, backHref, backTarget } from './settings/projectNavigation.js';
import {
  MAX_DESCRIPTION_CHARS, MAX_SETS, MAX_SET_NAME, changedTools, diffStats, diffWords, differsFromBuiltIn,
  effectiveEntry, exportText, fieldList, fieldProblem, initialSelection, newSetId, newSetTools, normalizeWording,
  parseImport, renameProblems, searchTools, selectionAfterDelete, uniqueSetName, wordingChanges, wordingFromProjectResponse
} from './settings/toolOverrides.js';

const BUILTIN = '';

function diffSpans(parts, keep) {
  return parts.filter((p) => keep.includes(p.op)).map((p, i) => (
    p.op === 'same' ? p.text
      : h(p.op === 'ins' ? 'ins' : 'del', { key: i, class: 'tool-ov__' + p.op }, p.text)
  ));
}

function DiffView({ left, right, leftLabel, rightLabel, unified = false }) {
  const parts = useMemo(() => (left === right ? null : diffWords(left, right)), [left, right]);
  const stats = useMemo(() => (parts ? diffStats(parts) : null), [parts]);

  if (unified) {
    return h('div', { class: 'tool-ov__diffwrap' },
      h('div', { class: 'tool-ov__diffmeta' },
        h('span', null, leftLabel + ' → ' + rightLabel),
        h('span', { class: 'tool-ov__diffstats' },
          stats
            ? h(Fragment, null,
              h('span', { class: 'tool-ov__stat-add' }, '+' + stats.added),
              ' ',
              h('span', { class: 'tool-ov__stat-del' }, '−' + stats.removed),
              ' words')
            : 'Identical')
      ),
      h('p', { class: 'tool-ov__text tool-ov__diff' },
        parts ? diffSpans(parts, ['same', 'del', 'ins']) : (right || '—'))
    );
  }

  return h('div', { class: 'tool-ov__diffwrap' },
    h('div', { class: 'tool-ov__compare' },
      h('div', { class: 'tool-ov__col' },
        h('div', { class: 'tool-ov__col-title' }, leftLabel),
        h('p', { class: 'tool-ov__text' }, parts ? diffSpans(parts, ['same', 'del']) : (left || '—'))
      ),
      h('div', { class: 'tool-ov__col tool-ov__col--sent' },
        h('div', { class: 'tool-ov__col-title' }, rightLabel),
        h('p', { class: 'tool-ov__text' }, parts ? diffSpans(parts, ['same', 'ins']) : (right || '—'))
      )
    ),
    h('div', { class: 'tool-ov__diffmeta' },
      h('span', { class: 'tool-ov__diffstats' },
        stats
          ? h(Fragment, null,
            h('span', { class: 'tool-ov__stat-add' }, '+' + stats.added),
            ' ',
            h('span', { class: 'tool-ov__stat-del' }, '−' + stats.removed),
            ' words')
          : 'Same text.')
    )
  );
}

// Inline description editor for one tool in a custom set.
// Shows built-in text immediately when not yet customized, and offers an inline
// "Edit" / "vs Built-in" toggle so the user can compare without leaving the row.
function SetDescription({ tool, value, setLabel, onChange }) {
  const builtIn = tool.description || '';
  const [editing, setEditing] = useState(!!value);
  const [previewDiff, setPreviewDiff] = useState(false);
  const area = useRef(null);
  const focusNext = useRef(false);
  const parts = useMemo(() => (value && value !== builtIn ? diffWords(builtIn, value) : []), [builtIn, value]);
  const stats = useMemo(() => diffStats(parts), [parts]);
  const showBox = editing || !!value;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el || previewDiff) return;
    el.style.height = 'auto';
    el.style.height = (el.scrollHeight + 2) + 'px';
    if (focusNext.current) { focusNext.current = false; el.focus(); }
  }, [value, showBox, previewDiff]);

  function start(text) {
    focusNext.current = true;
    setEditing(true);
    setPreviewDiff(false);
    onChange(text);
  }

  if (!showBox) {
    return h('div', { class: 'tool-ov__descbox' },
      h('div', { class: 'tool-ov__deschead' },
        h('span', { class: 'tool-ov__label' }, 'Description · Inheriting Built-in')
      ),
      h('p', { class: 'tool-ov__text tool-ov__builtin-preview' }, builtIn || 'No built-in description.'),
      h('div', { class: 'tool-ov__create' },
        builtIn ? h('button', { class: 'btn btn--primary', type: 'button', onClick: () => start(builtIn) }, 'Edit from built-in') : null,
        h('button', { class: 'btn', type: 'button', onClick: () => start('') }, builtIn ? 'Start blank' : 'Write description')
      )
    );
  }

  const note = !value.trim()
    ? 'Empty — built-in description is sent until you type one.'
    : value.trim() === builtIn.trim()
      ? 'Matches built-in today (frozen copy).'
      : '+' + stats.added + ' −' + stats.removed + ' words vs built-in';

  return h('div', { class: 'tool-ov__descbox' },
    h('div', { class: 'tool-ov__deschead' },
      h('label', { class: 'tool-ov__label', for: 'to-d-' + tool.name }, 'Description'),
      h('div', { class: 'tool-ov__seg tool-ov__seg--sm', role: 'tablist', 'aria-label': 'Description view' },
        h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': !previewDiff ? 'true' : 'false',
          class: 'tool-ov__seg-btn' + (!previewDiff ? ' tool-ov__seg-btn--on' : ''),
          onClick: () => setPreviewDiff(false)
        }, 'Edit'),
        h('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': previewDiff ? 'true' : 'false',
          class: 'tool-ov__seg-btn' + (previewDiff ? ' tool-ov__seg-btn--on' : ''),
          onClick: () => setPreviewDiff(true)
        }, 'vs Built-in')
      )
    ),
    previewDiff
      ? h(DiffView, {
        left: builtIn,
        right: value.trim() ? value : builtIn,
        leftLabel: 'Built-in',
        rightLabel: setLabel || 'Custom',
        unified: true
      })
      : h(Fragment, null,
        h('textarea', {
          ref: area,
          class: 'input settings-project__mono tool-ov__desc tool-ov__desc--grow',
          id: 'to-d-' + tool.name,
          rows: 4,
          maxLength: MAX_DESCRIPTION_CHARS,
          spellcheck: false,
          placeholder: 'Describe the tool for the model.',
          value,
          onInput: (e) => onChange(e.currentTarget.value),
          'aria-label': 'Description of ' + tool.name + ' in this set'
        }),
        h('div', { class: 'tool-ov__descfoot' },
          h('span', { class: 'settings-project__item-note' }, note),
          h('span', { class: 'tool-ov__count' + (value.length >= MAX_DESCRIPTION_CHARS ? ' tool-ov__count--full' : '') },
            value.length + ' / ' + MAX_DESCRIPTION_CHARS)
        )
      ),
    h('div', { class: 'tool-ov__actions tool-ov__actions--plain' },
      h('button', { class: 'btn', type: 'button', onClick: () => { setEditing(false); setPreviewDiff(false); onChange(''); } }, 'Reset to built-in')
    )
  );
}

// A tool's fields: read-only (Built-in), rename + description inputs (Edit), or diff (Compare).
function FieldList({ tool, fields, mode, renames, descriptions, left, right, leftDescs, rightDescs, leftLabel, rightLabel, unifiedDiff }) {
  if (!fields.length) return h('div', { class: 'settings-project__item-note' }, 'This tool takes no fields.');
  const properties = {};
  for (const f of fields) properties[f.name] = true;
  return h('div', { class: 'tool-ov__fieldbox' },
    h('div', { class: 'tool-ov__label' }, 'Fields'),
    mode === 'set' ? h('div', { class: 'settings-project__item-note' }, 'Leave a field name or description empty to keep the built-in wording.') : null,
    h('ul', { class: 'tool-ov__fields' }, fields.map((f) => {
      const value = (mode === 'set' && renames.fields[f.name]) || '';
      const descValue = (mode === 'set' && descriptions.values[f.name]) || '';
      const problem = mode === 'set' ? fieldProblem(f.name, value, properties, renames.fields) : '';
      const a = mode === 'compare' ? (left[f.name] || f.name) : '';
      const b = mode === 'compare' ? (right[f.name] || f.name) : '';
      const descA = mode === 'compare' ? ((leftDescs && leftDescs[f.name]) || f.description || '') : '';
      const descB = mode === 'compare' ? ((rightDescs && rightDescs[f.name]) || f.description || '') : '';
      return h('li', { key: f.name, class: 'tool-ov__field' },
        h('div', { class: 'tool-ov__field-head' },
          mode === 'compare'
            ? (a === b
              ? h(Fragment, null, h('code', null, a), h('span', { class: 'tool-ov__type' }, 'same'))
              : h(Fragment, null, h('code', { class: 'tool-ov__del' }, a), h('span', { 'aria-hidden': 'true' }, '→'), h('code', { class: 'tool-ov__ins' }, b)))
            : h('code', null, f.name),
          f.type ? h('span', { class: 'tool-ov__type' }, f.type) : null,
          f.required ? h('span', { class: 'tool-ov__type' }, 'required') : null
        ),
        mode === 'builtin' && f.description ? h('div', { class: 'settings-project__item-note' }, f.description) : null,
        mode === 'compare' && (descA || descB)
          ? (descA === descB
            ? h('div', { class: 'settings-project__item-note' }, descB)
            : h(DiffView, { left: descA, right: descB, leftLabel, rightLabel, unified: unifiedDiff }))
          : null,
        mode === 'set'
          ? h(Fragment, null,
            h('input', {
              class: 'input settings-project__mono',
              type: 'text',
              value,
              placeholder: f.name,
              autocapitalize: 'off',
              autocomplete: 'off',
              spellcheck: false,
              'aria-label': 'Custom name for field ' + f.name + ' of ' + tool.name,
              'aria-invalid': problem ? 'true' : undefined,
              onInput: (e) => renames.set(f.name, e.currentTarget.value)
            }),
            h('textarea', {
              class: 'input settings-project__mono tool-ov__field-desc',
              rows: 2,
              maxLength: MAX_DESCRIPTION_CHARS,
              spellcheck: false,
              value: descValue,
              placeholder: f.description || ('Describe ' + f.name + ' for the model.'),
              'aria-label': 'Description for field ' + f.name + ' of ' + tool.name,
              onInput: (e) => descriptions.set(f.name, e.currentTarget.value)
            })
          )
          : null,
        problem ? h('div', { class: 'settings-project__item-status', 'data-state': 'error', role: 'alert' }, problem) : null
      );
    }))
  );
}

// One tool row. Collapsed state shows a 1-line preview of the effective description.
function ToolRow({
  tool, mode, entry, left, right, leftLabel, rightLabel, badge, dirty, open,
  unifiedDiff, onToggle, onChange, onRevert, onCopyLeftToRight
}) {
  const fields = useMemo(() => fieldList(tool), [tool]);
  const current = entry || {};
  const renameMap = current.fields || {};
  const fieldDescMap = current.fieldDescriptions || {};
  const previewText = useMemo(() => {
    const text = mode === 'set'
      ? effectiveEntry(tool, entry).description
      : mode === 'compare'
        ? effectiveEntry(tool, right).description
        : (tool.description || '');
    return text.replace(/\s+/g, ' ').trim();
  }, [tool, mode, entry, right]);

  function setDescription(value) {
    onChange(tool.name, { description: value, fields: renameMap, fieldDescriptions: fieldDescMap });
  }
  function setField(original, value) {
    const next = Object.assign({}, renameMap);
    if (value) next[original] = value; else delete next[original];
    onChange(tool.name, { description: current.description || '', fields: next, fieldDescriptions: fieldDescMap });
  }
  function setFieldDesc(original, value) {
    const next = Object.assign({}, fieldDescMap);
    if (value) next[original] = value; else delete next[original];
    onChange(tool.name, { description: current.description || '', fields: renameMap, fieldDescriptions: next });
  }

  let body = null;
  if (open) {
    const description = mode === 'builtin'
      ? h('div', { class: 'tool-ov__descbox' },
        h('span', { class: 'tool-ov__label' }, 'Built-in description'),
        h('p', { class: 'tool-ov__text tool-ov__builtin-preview' }, tool.description || 'No built-in description.'))
      : mode === 'set'
        ? h(SetDescription, { tool, value: current.description || '', setLabel: rightLabel, onChange: setDescription })
        : h('div', { class: 'tool-ov__descbox' },
          h('span', { class: 'tool-ov__label' }, 'Description comparison'),
          h(DiffView, {
            left: effectiveEntry(tool, left).description,
            right: effectiveEntry(tool, right).description,
            leftLabel,
            rightLabel,
            unified: unifiedDiff
          }));
    body = h('div', { class: 'tool-ov__body' },
      description,
      h(FieldList, {
      tool,
      fields,
      mode,
      renames: { fields: renameMap, set: setField },
      descriptions: { values: fieldDescMap, set: setFieldDesc },
      left: (left && left.fields) || {},
      right: (right && right.fields) || {},
      leftDescs: (left && left.fieldDescriptions) || {},
      rightDescs: (right && right.fieldDescriptions) || {},
      leftLabel,
      rightLabel,
      unifiedDiff
      }),
      mode === 'set' && (dirty || entry)
        ? h('div', { class: 'tool-ov__actions' },
          dirty ? h('button', { class: 'btn', type: 'button', onClick: () => onRevert(tool.name) }, 'Revert unsaved') : null,
          entry ? h('button', { class: 'btn', type: 'button', onClick: () => onChange(tool.name, null) }, 'Remove from set') : null
        )
        : null,
      mode === 'compare' && badge === 'differs' && onCopyLeftToRight
        ? h('div', { class: 'tool-ov__actions' },
          h('button', { class: 'btn', type: 'button', onClick: () => onCopyLeftToRight(tool.name) },
            'Copy from “' + leftLabel + '” to “' + rightLabel + '”')
        )
        : null
    );
  }

  return h('details', {
    class: 'tool-ov__row' + (badge ? ' tool-ov__row--custom' : '') + (dirty ? ' tool-ov__row--dirty' : ''),
    open,
    onToggle: (e) => onToggle(tool.name, e.currentTarget.open)
  },
    h('summary', { class: 'tool-ov__summary' },
      h('div', { class: 'tool-ov__summary-top' },
        h('code', { class: 'tool-ov__name' }, tool.name),
        badge ? h('span', { class: 'tool-ov__badge' }, badge) : null,
        dirty ? h('span', { class: 'tool-ov__badge tool-ov__badge--dirty' }, 'unsaved') : null,
        h('span', { class: 'tool-ov__source' }, tool.source || '')
      ),
      !open && previewText ? h('div', { class: 'tool-ov__preview' }, previewText) : null
    ),
    body
  );
}

// Compact select for "Compare against" in Compare mode.
function CompareSelect({ id, label, value, sets, active, exclude, onChange }) {
  const options = [];
  if (exclude !== BUILTIN) options.push({ id: BUILTIN, label: 'Built-in' + (active === BUILTIN ? ' (active)' : '') });
  for (const sid of Object.keys(sets)) {
    if (sid === exclude) continue;
    options.push({ id: sid, label: sets[sid].name + (active === sid ? ' (active)' : '') });
  }
  return h('div', { class: 'tool-ov__cmp-field' },
    h('label', { class: 'tool-ov__label', for: id }, label),
    h('select', {
      id,
      class: 'input tool-ov__select',
      value,
      onChange: (e) => onChange(e.currentTarget.value)
    }, options.map((opt) => h('option', { key: opt.id || 'builtin', value: opt.id }, opt.label)))
  );
}

export function ToolOverridesPageView({ projectDir = '', from = '', chatId = '' } = {}) {
  const dir = projectDir || activeProject() || '';
  const context = { projectDir: dir, from, chatId };
  // Only enable editing for the project whose settings and catalog loaded.
  const [catalog, setCatalog] = useState(null);
  const tools = catalog?.dir === dir ? catalog.tools : null;
  const [saved, setSaved] = useState({ active: BUILTIN, sets: {} });
  const [draft, setDraft] = useState({ active: BUILTIN, sets: {} });
  const [legacy, setLegacy] = useState(''); // 'pending' | 'dismissed' until a flat map is migrated

  // Selected wording: '' = Built-in, or a set id.
  const [selected, setSelected] = useState(BUILTIN);
  // When a custom set is selected: 'edit' | 'compare'
  const [modeTab, setModeTab] = useState('edit');
  // Left side of Compare ('' = Built-in, or another set id)
  const [compareWith, setCompareWith] = useState(BUILTIN);
  // Compare layout: false = side-by-side (stacked on mobile), true = unified inline
  const [unifiedDiff, setUnifiedDiff] = useState(false);
  // Optional inline sheet: '' | 'new' | 'import'
  const [panel, setPanel] = useState('');
  const [newName, setNewName] = useState('');
  const [newFrom, setNewFrom] = useState(BUILTIN);
  const [importText, setImportText] = useState('');
  const [importName, setImportName] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);

  // Tool list filters
  const [query, setQuery] = useState('');
  const [filterKind, setFilterKind] = useState('all'); // 'all' | 'changed' | 'unsaved'

  const [status, setStatus] = useState('Loading…');
  const [statusState, setStatusState] = useState('');
  const [note, setNote] = useState('');
  const [noteState, setNoteState] = useState('');
  const [openRows, setOpenRows] = useState({});
  const [generation, setGeneration] = useState(0);
  const [revs, setRevs] = useState({});
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setCatalog(null);
      if (!dir) { setStatus('No project selected.'); setStatusState('error'); return; }
      setStatus('Loading…'); setStatusState('');
      try {
        const [settings, list] = await Promise.all([
          fetchJson('/api/settings/project?projectDir=' + encodeURIComponent(dir)),
          fetchJson('/api/tools/list?projectDir=' + encodeURIComponent(dir))
        ]);
        if (cancelled) return;
        if (settings.status !== 200 || list.status !== 200) throw new Error('HTTP ' + (settings.status !== 200 ? settings.status : list.status));
        const loaded = wordingFromProjectResponse(settings.body);
        if (!Array.isArray(list.body?.tools)) throw new Error('Invalid tool list.');
        setSaved(loaded.wording);
        setDraft(loaded.wording);
        setLegacy(loaded.legacy ? 'pending' : '');
        setSelected(initialSelection(loaded.wording));
        setModeTab('edit');
        setCatalog({ dir, tools: list.body.tools.filter((t) => t && t.name) });
        setStatus(''); setStatusState('');
        if (loaded.legacy) {
          setNote('Your earlier wording is now the set “Custom”. Save to keep it that way.');
          setNoteState('');
        }
      } catch (error) {
        if (!cancelled) {
          setStatus('Cannot load: ' + (error && error.message ? error.message : String(error)));
          setStatusState('error');
        }
      }
    }
    load();
    return () => { cancelled = true; };
  }, [dir]);

  const sets = draft.sets;
  const setIds = Object.keys(sets);
  const currentSet = selected && sets[selected] ? sets[selected] : null;
  const effectiveSelected = currentSet ? selected : BUILTIN;
  const comparing = !!currentSet && modeTab === 'compare';
  const left = compareWith !== effectiveSelected && (compareWith === BUILTIN || sets[compareWith]) ? compareWith : BUILTIN;
  const rowMode = comparing ? 'compare' : currentSet ? 'set' : 'builtin';

  const changes = useMemo(() => wordingChanges(draft, saved), [draft, saved]);
  const dirtyCount = changes.count + (legacy === 'pending' ? 1 : 0);
  const dirtyTools = useMemo(() => {
    const was = saved.sets[effectiveSelected];
    if (!currentSet || !was) return new Set();
    return new Set(changedTools(normalizeWording({ sets: { x: currentSet } }).sets.x.tools, was.tools));
  }, [currentSet, effectiveSelected, saved]);
  const problems = useMemo(
    () => setIds.filter((id) => renameProblems(sets[id].tools, tools).length).map((id) => sets[id].name),
    [sets, tools]
  );
  const saving = statusState === 'busy';

  useEffect(() => {
    if (!dirtyCount) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirtyCount]);

  async function guardLeave(e) {
    if (!dirtyCount || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const target = e.currentTarget.hash.slice(2);
    if (await confirmAction('Discard changes', 'Discard unsaved tool wording changes?')) goBack(target);
  }

  function say(text, state = 'success') { setNote(text); setNoteState(state); }

  async function save() {
    if (!tools || !dirtyCount || problems.length || saving) return;
    const payload = normalizeWording(draft);
    setStatus('Saving…'); setStatusState('busy');
    try {
      const body = { projectDir: dir, toolWording: payload };
      if (legacy) body.unset = ['toolOverrides'];
      const r = await fetchJson('/api/settings/project', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      if (alive.current) {
        setSaved(payload);
        setLegacy('');
        setNote('');
        setStatus('Saved — chats use ' + (payload.active ? '“' + payload.sets[payload.active].name + '”' : 'Built-in') + ' from their next message.');
        setStatusState('success');
      }
    } catch (error) {
      if (alive.current) {
        setStatus('Not saved: ' + (error && error.message ? error.message : String(error)));
        setStatusState('error');
      }
    }
  }

  async function discard() {
    if (!await confirmAction('Discard changes', 'Discard all unsaved tool wording changes?')) return;
    setDraft(saved);
    // Discard the pending migration, not the existing wording. A later
    // edit/import must still preserve Custom and clear the flat map on save.
    if (legacy) setLegacy('dismissed');
    if (effectiveSelected && !saved.sets[effectiveSelected]) setSelected(initialSelection(saved));
    setGeneration((g) => g + 1);
    setStatus(''); setStatusState('');
    setNote('');
  }

  function edit(mutator) {
    setDraft((current) => {
      const next = { active: current.active, sets: Object.assign({}, current.sets) };
      mutator(next);
      return next;
    });
    if (statusState === 'success') { setStatus(''); setStatusState(''); }
  }

  function bump(name) {
    setRevs((r) => Object.assign({}, r, { [name]: (r[name] || 0) + 1 }));
  }

  // ---- tool mutations ----
  function updateTool(name, entry) {
    const id = effectiveSelected;
    if (!id || !sets[id]) return;
    edit((next) => {
      const current = next.sets[id];
      const toolsMap = Object.assign({}, current.tools);
      const hasFields = entry && entry.fields && Object.keys(entry.fields).length;
      const hasFieldDescs = entry && entry.fieldDescriptions && Object.keys(entry.fieldDescriptions).length;
      if (entry && (entry.description || hasFields || hasFieldDescs)) toolsMap[name] = entry;
      else delete toolsMap[name];
      next.sets[id] = { name: current.name, tools: toolsMap };
    });
    if (!entry) bump(name);
  }

  function revertTool(name) {
    const id = effectiveSelected;
    const was = saved.sets[id] && saved.sets[id].tools[name];
    edit((next) => {
      const current = next.sets[id];
      const toolsMap = Object.assign({}, current.tools);
      if (was) toolsMap[name] = was; else delete toolsMap[name];
      next.sets[id] = { name: current.name, tools: toolsMap };
    });
    bump(name);
  }

  function copyLeftToolToRight(toolName) {
    if (!currentSet) return;
    const leftEntry = left && sets[left] ? sets[left].tools[toolName] : undefined;
    if (!leftEntry) {
      updateTool(toolName, null);
      say('Reset “' + toolName + '” in “' + currentSet.name + '” to Built-in.');
    } else {
    const copy = {
      description: leftEntry.description || '',
      fields: leftEntry.fields ? Object.assign({}, leftEntry.fields) : {},
      fieldDescriptions: leftEntry.fieldDescriptions ? Object.assign({}, leftEntry.fieldDescriptions) : {}
    };
    updateTool(toolName, copy);
      say('Copied “' + toolName + '” from “' + labelOf(left) + '” into “' + currentSet.name + '”.');
    }
    bump(toolName);
  }

  // ---- set selection & 1-tap duplication ----
  function selectWording(id) {
    setPanel('');
    setMoreOpen(false);
    setNote('');
    setSelected(id);
    if (!id) setModeTab('edit');
    else if (comparing && id === left) setCompareWith(effectiveSelected);
  }

  function duplicateImmediate(sourceId) {
    if (!tools || setIds.length >= MAX_SETS) {
      say('A project holds at most ' + MAX_SETS + ' sets.', 'error');
      return;
    }
    const baseName = sourceId && sets[sourceId] ? 'Copy of ' + sets[sourceId].name : 'Copy of Built-in';
    const name = uniqueSetName(baseName, sets);
    const id = newSetId(name, sets);
    const toolsMap = newSetTools(sourceId, tools, sets);
    edit((next) => { next.sets[id] = { name, tools: toolsMap }; });
    setPanel('');
    setMoreOpen(false);
    setSelected(id);
    setModeTab('edit');
    say('Duplicated into “' + name + '”. Edit it, tap Make default when ready, then Save.');
  }

  function sourceName(source) {
    return source === 'empty' ? 'New set' : source && sets[source] ? 'Copy of ' + sets[source].name : 'Copy of Built-in';
  }

  function openNew(source = effectiveSelected) {
    setPanel('new');
    setMoreOpen(false);
    setNote('');
    setNewFrom(source);
    setNewName(uniqueSetName(sourceName(source), sets));
  }

  function chooseSource(source) {
    if (newName === uniqueSetName(sourceName(newFrom), sets)) setNewName(uniqueSetName(sourceName(source), sets));
    setNewFrom(source);
  }

  function createSet() {
    if (setIds.length >= MAX_SETS) return;
    const name = uniqueSetName(newName, sets);
    const id = newSetId(name, sets);
    const toolsMap = newSetTools(newFrom, tools, sets);
    edit((next) => { next.sets[id] = { name, tools: toolsMap }; });
    setPanel('');
    setSelected(id);
    setModeTab('edit');
    say('Created “' + name + '”. Edit it, tap Make default to activate it, then Save.');
  }

  function renameSet(id, value) {
    edit((next) => { next.sets[id] = { name: value.slice(0, MAX_SET_NAME), tools: next.sets[id].tools }; });
  }

  function settleName(id) {
    const current = sets[id];
    if (!current) return;
    const name = uniqueSetName(current.name, sets, id);
    if (name !== current.name) renameSet(id, name);
  }

  async function deleteSet(id) {
    if (!await confirmAction('Delete set', 'Delete the set “' + sets[id].name + '”? It is removed when you Save.')) return;
    const nextActive = draft.active === id ? BUILTIN : draft.active;
    setSelected(selectionAfterDelete(sets, id, nextActive));
    setMoreOpen(false);
    setNote('');
    edit((next) => {
      delete next.sets[id];
      if (next.active === id) next.active = BUILTIN;
    });
  }

  function makeDefault(id) {
    edit((next) => { next.active = id; });
    say('“' + (id && sets[id] ? sets[id].name : 'Built-in') + '” will be active for chats when you Save.');
  }

  function swapCompare() {
    if (!left || !sets[left]) return;
    const prevRight = effectiveSelected;
    setSelected(left);
    setCompareWith(prevRight);
  }

  function applyImport() {
    const parsed = parseImport(importText);
    if (parsed.error) { say(parsed.error, 'error'); return; }
    if (setIds.length >= MAX_SETS) { say('A project holds at most ' + MAX_SETS + ' sets.', 'error'); return; }
    const name = uniqueSetName(importName || parsed.name || 'Imported', sets);
    const id = newSetId(name, sets);
    edit((next) => { next.sets[id] = { name, tools: parsed.overrides }; });
    const known = new Set((tools || []).map((t) => t.name));
    const unlisted = Object.keys(parsed.overrides).filter((n) => !known.has(n)).length;
    const parts = ['Imported “' + name + '” with ' + parsed.tools + ' tool' + (parsed.tools === 1 ? '' : 's') + ' — review, then Save'];
    if (parsed.skipped) parts.push(parsed.skipped + ' entr' + (parsed.skipped === 1 ? 'y' : 'ies') + ' skipped');
    if (unlisted) parts.push(unlisted + ' not in this project’s tool list (kept)');
    say(parts.join(' · ') + '.');
    setImportText(''); setImportName('');
    setPanel('');
    setSelected(id);
    setModeTab('edit');
  }

  function onFile(e) {
    const file = e.currentTarget.files && e.currentTarget.files[0];
    e.currentTarget.value = '';
    if (!file) return;
    if (!importName) setImportName(file.name.replace(/\.json$/i, ''));
    file.text().then(setImportText).catch(() => say('Cannot read that file.', 'error'));
  }

  async function copyExport(id) {
    const text = exportText(sets[id]);
    try {
      await navigator.clipboard.writeText(text);
      say('Copied “' + sets[id].name + '” as JSON.');
    } catch {
      setImportText(text);
      setPanel('import');
      say('Copy is blocked here. The JSON is in the box below — copy it from there, then tap Cancel.', '');
    }
  }

  function downloadExport(id) {
    const url = URL.createObjectURL(new Blob([exportText(sets[id])], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = newSetId(sets[id].name) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say('Downloaded “' + sets[id].name + '” as ' + a.download + '.');
  }

  function toggleRow(name, open) {
    setOpenRows((rows) => (!!rows[name] === open ? rows : Object.assign({}, rows, { [name]: open })));
  }

  // ---- derived counts & filtered tool list ----
  const entryOf = (id, name) => (id && sets[id] ? sets[id].tools[name] : undefined);
  const labelOf = (id) => (id && sets[id] ? sets[id].name : 'Built-in');

  const setModifiedCounts = useMemo(() => {
    const out = {};
    if (!tools) return out;
    for (const id of setIds) {
      out[id] = tools.filter((t) => differsFromBuiltIn(t, sets[id].tools[t.name])).length;
    }
    return out;
  }, [tools, sets, setIds.join(',')]);

  const differs = (tool) => {
    if (comparing) {
    const a = effectiveEntry(tool, entryOf(left, tool.name));
    const b = effectiveEntry(tool, entryOf(effectiveSelected, tool.name));
    return a.description !== b.description
      || JSON.stringify(a.fields) !== JSON.stringify(b.fields)
      || JSON.stringify(a.fieldDescriptions) !== JSON.stringify(b.fieldDescriptions);
    }
    if (currentSet) return differsFromBuiltIn(tool, currentSet.tools[tool.name]) || dirtyTools.has(tool.name);
    return false;
  };

  const differingCount = useMemo(
    () => (tools && rowMode !== 'builtin' ? tools.filter(differs).length : 0),
    [tools, rowMode, effectiveSelected, left, draft, dirtyTools]
  );

  const effectiveFilter = rowMode === 'builtin'
    ? 'all'
    : (filterKind === 'unsaved' && (rowMode !== 'set' || !dirtyTools.size) ? 'all' : filterKind);

  const shown = useMemo(() => {
    let base = tools || [];
    if (effectiveFilter === 'changed') base = base.filter(differs);
    else if (effectiveFilter === 'unsaved') base = base.filter((t) => dirtyTools.has(t.name));
    return searchTools(base, query);
  }, [tools, query, effectiveFilter, rowMode, effectiveSelected, left, draft, dirtyTools]);

  const back = backTarget(context);

  const saveSummary = [];
  if (legacy) saveSummary.push('migrate earlier wording to sets');
  for (const c of changes.sets) {
    if (c.kind === 'new') saveSummary.push('new set “' + c.name + '”');
    else if (c.kind === 'deleted') saveSummary.push('delete “' + c.name + '”');
    else saveSummary.push('“' + c.name + '”' + (c.tools.length ? ': ' + c.tools.length + ' tool' + (c.tools.length === 1 ? '' : 's') : '') + (c.renamed ? ' (renamed)' : ''));
  }
  if (changes.active) {
    saveSummary.push('active: ' + (draft.active ? '“' + labelOf(draft.active) + '”' : 'Built-in'));
  }

  const isSelectedActive = draft.active === effectiveSelected;
  const sources = [[BUILTIN, 'Copy of Built-in', 'Freezes every tool’s current description so you can edit and track drift.']]
    .concat(setIds.map((id) => [id, 'Copy of ' + sets[id].name, 'Clones everything in that set, including unsaved edits.']))
    .concat([['empty', 'Empty set', 'Inherits Built-in for every tool until you customize one.']]);

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: backHref(context), class: 'view-back', 'aria-label': back.label, onClick: guardLeave }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'Tool wording')
    ),
    !tools ? h('p', { class: 'status hint', 'data-state': statusState, role: 'status' }, status) :
    h('section', { class: 'settings-project tool-ov-page' },

      // ---- Wording Sets Deck ----
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' },
          sectionIcon('tools'),
          h('span', null, 'Wording sets'),
          h('details', { class: 'settings-project__info' },
            h('summary', { 'aria-label': 'About wording sets' }, '?'),
            h('div', { class: 'settings-project__info-body' },
              h('p', null, 'Built-in is the read-only wording each tool ships with. Create or duplicate a set to customize tool descriptions and top-level field names, then activate it for chats.'),
              h('p', null, 'Nothing changes what a tool actually does — renamed fields are mapped back before execution. All edits stay in a draft until you tap Save.')
            )
          )
        ),
        h('div', { class: 'tool-ov__deck-wrap' },
          h('div', { class: 'tool-ov__deck', role: 'tablist', 'aria-label': 'Wording sets' },
            h('button', {
              type: 'button',
              role: 'tab',
              'aria-selected': !panel && effectiveSelected === BUILTIN ? 'true' : 'false',
              class: 'tool-ov__pill' + (!panel && effectiveSelected === BUILTIN ? ' tool-ov__pill--on' : ''),
              onClick: () => selectWording(BUILTIN)
            },
              draft.active === BUILTIN ? h('span', { class: 'tool-ov__pill-dot', title: 'Active for chats' }) : null,
              h('span', { class: 'tool-ov__pill-name' }, 'Built-in')
            ),
            setIds.map((id) => {
              const on = !panel && effectiveSelected === id;
              const isAct = draft.active === id;
              const count = setModifiedCounts[id] || 0;
              return h('button', {
                key: id,
                type: 'button',
                role: 'tab',
                'aria-selected': on ? 'true' : 'false',
                class: 'tool-ov__pill' + (on ? ' tool-ov__pill--on' : ''),
                onClick: () => selectWording(id)
              },
                isAct ? h('span', { class: 'tool-ov__pill-dot', title: 'Active for chats' }) : null,
                h('span', { class: 'tool-ov__pill-name' }, sets[id].name),
                count ? h('span', { class: 'tool-ov__pill-count' }, String(count)) : null
              );
            }),
            h('button', {
              type: 'button',
              class: 'tool-ov__pill tool-ov__pill--action' + (panel === 'new' ? ' tool-ov__pill--on' : ''),
              disabled: setIds.length >= MAX_SETS,
              onClick: () => (panel === 'new' ? setPanel('') : openNew())
            }, '+ New set'),
            h('button', {
              type: 'button',
              class: 'tool-ov__pill tool-ov__pill--action' + (panel === 'import' ? ' tool-ov__pill--on' : ''),
              disabled: setIds.length >= MAX_SETS,
              onClick: () => { setPanel(panel === 'import' ? '' : 'import'); setNote(''); }
            }, 'Import')
          )
        ),

        note
          ? h('div', { class: 'tool-ov__banner', 'data-state': noteState || undefined, role: 'status', 'aria-live': 'polite' }, note)
          : null,
        status && (!dirtyCount || !statusState)
          ? h('div', { class: 'tool-ov__banner', 'data-state': statusState || undefined, role: 'status', 'aria-live': 'polite' }, status)
          : null,

        // ---- Inline Panel: New / Import / Selected Set Workspace Card ----
        panel === 'new'
          ? h('div', { class: 'tool-ov__card' },
            h('div', { class: 'tool-ov__card-head' }, h('span', { class: 'tool-ov__card-title' }, 'Create wording set')),
            h('div', { class: 'tool-ov__field-group' },
              h('label', { class: 'tool-ov__label', for: 'to-new-name' }, 'Name'),
              h('input', {
                class: 'input', id: 'to-new-name', type: 'text', maxLength: MAX_SET_NAME,
                value: newName, onInput: (e) => setNewName(e.currentTarget.value)
              })
            ),
            h('div', { class: 'tool-ov__field-group' },
              h('span', { class: 'tool-ov__label', id: 'to-new-from-label' }, 'Start from'),
              h('div', { class: 'tool-ov__choices', role: 'radiogroup', 'aria-labelledby': 'to-new-from-label' },
                sources.map(([key, label, hint]) => h('label', { key: key || 'builtin', class: 'tool-ov__choice' },
                  h('input', { type: 'radio', name: 'to-new-from', value: key, checked: newFrom === key, onChange: () => chooseSource(key) }),
                  h('span', null, h('span', { class: 'tool-ov__choice-label' }, label), h('span', { class: 'settings-project__item-note' }, hint))
                ))
              )
            ),
            h('div', { class: 'tool-ov__actions tool-ov__actions--end' },
              h('button', { class: 'btn', type: 'button', onClick: () => setPanel('') }, 'Cancel'),
              h('button', { class: 'btn btn--primary', type: 'button', disabled: !newName.trim() || !tools || setIds.length >= MAX_SETS, onClick: createSet }, 'Create set')
            )
          )
          : panel === 'import'
            ? h('div', { class: 'tool-ov__card' },
              h('div', { class: 'tool-ov__card-head' }, h('span', { class: 'tool-ov__card-title' }, 'Import a set')),
              h('div', { class: 'tool-ov__field-group' },
                h('label', { class: 'tool-ov__label', for: 'to-import' }, 'JSON'),
                h('textarea', {
                  class: 'input settings-project__mono tool-ov__desc',
                  id: 'to-import',
                  rows: 6,
                  spellcheck: false,
                  placeholder: '{\n  "name": "Terse",\n  "tools": {\n    "shell": { "description": "Run a command", "fields": { "cmd": "command" } }\n  }\n}',
                  value: importText,
                  onInput: (e) => setImportText(e.currentTarget.value)
                }),
                h('div', { class: 'settings-project__item-note' }, 'Paste a set’s JSON or choose a .json file. Bare tool maps and older project files also work.')
              ),
              h('div', { class: 'tool-ov__field-group' },
                h('label', { class: 'tool-ov__label', for: 'to-import-name' }, 'Name (optional)'),
                h('input', {
                  class: 'input', id: 'to-import-name', type: 'text', maxLength: MAX_SET_NAME,
                  value: importName, placeholder: 'From the file, or “Imported”',
                  onInput: (e) => setImportName(e.currentTarget.value)
                })
              ),
              h('div', { class: 'tool-ov__actions' },
                h('label', { class: 'btn' }, 'Choose file',
                  h('input', { type: 'file', accept: 'application/json,.json', class: 'tool-ov__file', onChange: onFile })
                ),
                h('span', { class: 'tool-ov__spacer' }),
                h('button', { class: 'btn', type: 'button', onClick: () => { setPanel(''); setImportText(''); setImportName(''); } }, 'Cancel'),
                h('button', { class: 'btn btn--primary', type: 'button', disabled: !importText.trim() || setIds.length >= MAX_SETS, onClick: applyImport }, 'Import as new set')
              )
            )
            : currentSet
              ? h('div', { class: 'tool-ov__card' + (isSelectedActive ? ' tool-ov__card--default' : '') },
                h('div', { class: 'tool-ov__card-head' },
                  h('input', {
                    class: 'input tool-ov__card-name',
                    id: 'to-set-name',
                    type: 'text',
                    maxLength: MAX_SET_NAME,
                    value: currentSet.name,
                    'aria-label': 'Set name',
                    onInput: (e) => renameSet(effectiveSelected, e.currentTarget.value),
                    onBlur: () => settleName(effectiveSelected)
                  }),
                  isSelectedActive
                    ? h('span', { class: 'tool-ov__badge tool-ov__badge--active' }, 'Active')
                    : h('button', { class: 'btn btn--primary', type: 'button', onClick: () => makeDefault(effectiveSelected) }, 'Make default')
                ),
                h('div', { class: 'tool-ov__modebar' },
                  h('div', { class: 'tool-ov__seg', role: 'tablist', 'aria-label': 'Set mode' },
                    h('button', {
                      type: 'button',
                      role: 'tab',
                      'aria-selected': !comparing ? 'true' : 'false',
                      class: 'tool-ov__seg-btn' + (!comparing ? ' tool-ov__seg-btn--on' : ''),
                      onClick: () => setModeTab('edit')
                    }, 'Edit'),
                    h('button', {
                      type: 'button',
                      role: 'tab',
                      'aria-selected': comparing ? 'true' : 'false',
                      class: 'tool-ov__seg-btn' + (comparing ? ' tool-ov__seg-btn--on' : ''),
                      onClick: () => setModeTab('compare')
                    }, 'Compare')
                  ),
                  h('button', {
                    type: 'button',
                    class: 'btn',
                    disabled: !tools || setIds.length >= MAX_SETS,
                    onClick: () => duplicateImmediate(effectiveSelected)
                  }, 'Duplicate'),
                  h('button', {
                    type: 'button',
                    class: 'btn',
                    'aria-expanded': moreOpen ? 'true' : 'false',
                    onClick: () => setMoreOpen((v) => !v)
                  }, moreOpen ? 'Less' : 'More')
                ),
                moreOpen
                  ? h('div', { class: 'tool-ov__actions' },
                    h('button', { class: 'btn', type: 'button', onClick: () => copyExport(effectiveSelected) }, 'Copy JSON'),
                    h('button', { class: 'btn', type: 'button', onClick: () => downloadExport(effectiveSelected) }, 'Download'),
                    h('span', { class: 'tool-ov__spacer' }),
                    h('button', { class: 'btn btn--danger', type: 'button', onClick: () => deleteSet(effectiveSelected) }, 'Delete set')
                  )
                  : null,
                comparing
                  ? h('div', { class: 'tool-ov__cmp-bar' },
                    h(CompareSelect, {
                      id: 'to-cmp',
                      label: 'Compare against',
                      value: left,
                      sets,
                      active: draft.active,
                      exclude: effectiveSelected,
                      onChange: setCompareWith
                    }),
                    h('div', { class: 'tool-ov__cmp-tools' },
                      left
                        ? h('button', { type: 'button', class: 'btn', onClick: swapCompare, title: 'Swap left and right sets' }, '⇄ Swap')
                        : null,
                      h('button', {
                        type: 'button',
                        class: 'btn',
                        onClick: () => setUnifiedDiff((u) => !u)
                      }, unifiedDiff ? 'Split view' : 'Unified diff')
                    ),
                    tools
                      ? h('div', { class: 'tool-ov__cmp-summary' },
                        h('span', null, '“' + labelOf(left) + '” → “' + currentSet.name + '”'),
                        h('span', { class: 'tool-ov__cmp-count' }, differingCount + (differingCount === 1 ? ' tool differs' : ' tools differ')))
                      : null
                  )
                  : h('div', { class: 'settings-project__item-note' },
                    tools ? (setModifiedCounts[effectiveSelected] || 0) + ' of ' + tools.length + ' tools differ from built-in · ' + Object.keys(currentSet.tools).length + ' in this set' : '')
              )
              : h('div', { class: 'tool-ov__card' + (isSelectedActive ? ' tool-ov__card--default' : '') },
              h('div', { class: 'tool-ov__card-head' },
              h('span', { class: 'settings-project__item-note' }, 'Read-only wording every tool ships with.'),
              isSelectedActive
              ? h('span', { class: 'tool-ov__badge tool-ov__badge--active' }, 'Active for chats')
              : h('button', { class: 'btn btn--primary', type: 'button', onClick: () => makeDefault(BUILTIN) }, 'Make default')
              ),
              h('div', { class: 'tool-ov__actions' },
              h('button', {
              class: 'btn btn--primary',
              type: 'button',
              disabled: !tools || setIds.length >= MAX_SETS,
              onClick: () => duplicateImmediate(BUILTIN)
              }, 'Copy to new set')
              )
              )
      ),

      // ---- Tool list & filters ----
      panel ? null : h('div', { class: 'group settings-project__section' },
        h('div', { class: 'tool-ov__filters' },
          h('input', {
            class: 'input',
            type: 'search',
            value: query,
            placeholder: 'Search tools by name or description…',
            'aria-label': 'Search tools',
            onInput: (e) => setQuery(e.currentTarget.value)
          }),
          rowMode !== 'builtin'
            ? h('div', { class: 'tool-ov__filter-pills', role: 'group', 'aria-label': 'Filter tools' },
              h('button', {
                type: 'button',
                class: 'tool-ov__fpill' + (effectiveFilter === 'all' ? ' tool-ov__fpill--on' : ''),
                onClick: () => setFilterKind('all')
              }, 'All (' + (tools ? tools.length : 0) + ')'),
              h('button', {
                type: 'button',
                class: 'tool-ov__fpill' + (effectiveFilter === 'changed' ? ' tool-ov__fpill--on' : ''),
                onClick: () => setFilterKind('changed')
              }, (comparing ? 'Differs' : 'Changed') + ' (' + differingCount + ')'),
              rowMode === 'set' && dirtyTools.size
                ? h('button', {
                  type: 'button',
                  class: 'tool-ov__fpill' + (effectiveFilter === 'unsaved' ? ' tool-ov__fpill--on' : ''),
                  onClick: () => setFilterKind('unsaved')
                }, 'Unsaved (' + dirtyTools.size + ')')
                : null
            )
            : null
        ),
        tools
          ? h('div', { class: 'tool-ov__list' },
            shown.length
              ? shown.map((tool) => {
                const entry = rowMode === 'set' ? currentSet.tools[tool.name] : undefined;
                const badge = rowMode === 'set'
                  ? (differsFromBuiltIn(tool, entry) ? 'changed' : '')
                  : rowMode === 'compare'
                    ? (differs(tool) ? 'differs' : '')
                    : '';
                return h(ToolRow, {
                  key: tool.name + '|' + rowMode + '|' + effectiveSelected + '|' + generation + '|' + (revs[tool.name] || 0),
                  tool,
                  mode: rowMode,
                  entry,
                  left: entryOf(left, tool.name),
                  right: entryOf(effectiveSelected, tool.name),
                  leftLabel: labelOf(left),
                  rightLabel: labelOf(effectiveSelected),
                  badge,
                  dirty: rowMode === 'set' && dirtyTools.has(tool.name),
                  open: !!openRows[tool.name],
                  unifiedDiff,
                  onToggle: toggleRow,
                  onChange: updateTool,
                  onRevert: revertTool,
                  onCopyLeftToRight: rowMode === 'compare' ? copyLeftToolToRight : null
                });
              })
              : h('div', { class: 'settings-project__item-note tool-ov__empty' },
                effectiveFilter !== 'all' && !query ? 'No tool differs.' : 'No tool matches.'))
          : null
      ),

      tools && dirtyCount
        ? h('div', { class: 'tool-ov__savebar', role: 'region', 'aria-label': 'Save tool wording' },
          h('div', { class: 'tool-ov__savebar-text' },
            h('span', { class: 'tool-ov__savebar-count' }, 'Unsaved changes'),
            h('span', { class: 'settings-project__item-note' }, saveSummary.join(' · ')),
            problems.length
              ? h('span', { class: 'settings-project__item-status', 'data-state': 'error', role: 'alert' }, 'Fix the field names in ' + problems.join(', ') + ' to save.')
              : status && statusState
                ? h('span', { class: 'settings-project__item-status', 'data-state': statusState, role: 'status', 'aria-live': 'polite' }, status)
                : null
          ),
          h('div', { class: 'tool-ov__savebar-actions' },
            h('button', { class: 'btn', type: 'button', disabled: saving, onClick: discard }, 'Discard'),
            h('button', { class: 'btn btn--primary', type: 'button', disabled: saving || problems.length > 0, onClick: save }, saving ? 'Saving…' : 'Save')
          )
        )
        : null,

      h('div', { class: 'group settings-project__section' },
        h('a', {
          class: 'group__row settings-project__link-row',
          href: settingsLink('settings/project', context),
          'aria-label': 'Back to project settings',
          onClick: guardLeave
        },
          h('span', { class: 'group__row-body' },
            h('span', { class: 'group__row-label' }, 'Project settings'),
            h('span', { class: 'settings-project__link-sub' }, 'Tools, agents, and the rest of this project')
          ),
          h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        )
      )
    )
  );
}
