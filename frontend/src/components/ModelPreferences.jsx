import { h } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { fetchJson, providerLabel } from '../api.js';
import { useBackClose } from '../hooks/useBackClose.js';
import './model-preferences.css';

const scopes = { app: 'App', project: 'Project', chat: 'Chat' };

async function request(url, init) {
  const { status, body } = await fetchJson(url, init);
  if (status !== 200 || !Array.isArray(body?.fields)) {
    throw new Error(body?.error || `Preferences unavailable (${status})`);
  }
  return body;
}

const priority = ['chat', 'manual', 'project', 'app'];
const sourceNames = { ...scopes, manual: 'Chat control' };
const groups = {
  Reasoning: ['thinkingLevel', 'summary'],
  Output: ['fastMode', 'maxOutputTokens', 'verbosity', 'stop'],
  Input: ['imageDetail'],
  Context: ['contextWindow', 'longContext'],
  Sampling: [],
  Tools: ['parallelToolCalls', 'nativeWebSearch']
};

function display(value) {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (Array.isArray(value)) return value.map(s => JSON.stringify(s)).join(', ');
  return String(value).replace(/[_-]/g, ' ').replace(/^./, c => c.toUpperCase());
}

function details({ contextWindow, maxContextWindow, knowledgeCutoff, expirationDate, pricing }) {
  return [
    contextWindow && `${contextWindow.toLocaleString()} context`,
    maxContextWindow && maxContextWindow !== contextWindow && `${maxContextWindow.toLocaleString()} max context`,
    knowledgeCutoff && `Cutoff ${knowledgeCutoff}`,
    expirationDate && `Expires ${expirationDate}`,
    pricing?.inputPer1K != null && `$${pricing.inputPer1K} input / 1K`,
    pricing?.outputPer1K != null && `$${pricing.outputPer1K} output / 1K`
  ].filter(Boolean).join(' · ');
}

function segments(label, choices, selected, disabled, choose) {
  return h('div', { class: 'seg', role: 'group', 'aria-label': label },
    choices.map(([key, text]) => h('button', {
      key: String(key), type: 'button', disabled, 'aria-pressed': key === selected,
      class: 'seg__item' + (key === selected ? ' seg__item--on' : ''),
      onClick: () => choose(key)
    }, h('span', { class: 'seg__pill' }, text)))
  );
}

// Keep partial input as text until Save, including trailing newlines in stop lists.
function typedValues(fields, draft) {
  const values = {};
  for (const { key, type } of fields) {
    const value = draft[key];
    if (value == null || value === '') continue;
    if (type === 'number' || type === 'integer') values[key] = Number(value);
    else if (type === 'list') {
      const entries = value.split('\n').filter(Boolean).map(line => line.replace(/\\(\\|n|r)/g,
        (_, escape) => escape === 'n' ? '\n' : escape === 'r' ? '\r' : '\\'));
      if (entries.length) values[key] = entries;
    }
    else values[key] = type === 'enum' && value.startsWith('custom:') ? value.slice(7) : value;
  }
  return values;
}

function editable(fields, saved) {
  const values = {};
  for (const { key, type } of fields) {
    const value = saved?.[key];
    if (value == null) continue;
    values[key] = type === 'list' ? value.map(line => line.replaceAll('\\', '\\\\')
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r')).join('\n') : type === 'boolean' ? value : String(value);
  }
  return values;
}

export function ModelPreferences({ projectDir, chatId, model, onDismiss, onSaved }) {
  const dialog = useRef(null);
  const [scope, setScope] = useState('chat');
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [url, setUrl] = useState('');
  const [retry, setRetry] = useState(0);
  const fields = data?.fields ?? [];
  const available = data?.scopes ?? (chatId ? priority.filter(s => s !== 'manual') : ['project', 'app']);
  const saved = editable(fields, data?.[scope]);
  const values = draft?.values ?? saved;
  const hidden = data?.hiddenScopes?.includes(scope);
  const canEdit = fields.length > 0 || data?.hiddenScopes?.length > 0;
  const dirty = (hidden && draft?.reset) || fields.some(({ key }) => values[key] !== saved[key]);
  const meta = data?.meta ?? model;
  const info = details(meta);
  const grouped = Object.fromEntries(Object.keys(groups).map(name => [name, []]));
  for (const field of fields) {
    const name = Object.keys(groups).find(name => groups[name].includes(field.key));
    grouped[name ?? 'Sampling'].push(field);
  }
  const title = model.label || meta.label || model.id;

  function canLeave() {
    return !saving && (!dirty || window.confirm(`Discard unsaved ${scopes[scope]} options?`));
  }
  function dismiss() {
    if (canLeave()) onDismiss();
  }
  useBackClose(true, dismiss);
  useLayoutEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setData(null);
    setDraft(null);
    const query = new URLSearchParams({ providerId: model.provider, modelId: model.id });
    if (projectDir) query.set('projectId', projectDir);
    if (chatId) query.set('chatId', chatId);
    const endpoint = '/api/model-preferences?' + query;
    request(endpoint, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setUrl(endpoint);
      setScope(result.scopes?.[0] ?? (chatId ? 'chat' : projectDir ? 'project' : 'app'));
      setData(result);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [projectDir, chatId, model.provider, model.id, retry]);

  function edit(next, reset = draft?.reset) {
    setError('');
    setDraft(next === null ? null : { values: next, reset });
  }
  async function save() {
    // The picker can itself be inside a form. Validate only the sheet's inputs.
    for (const input of dialog.current.querySelectorAll('input')) {
      if (!input.reportValidity()) return;
    }
    setSaving(true);
    setError('');
    try {
      const next = typedValues(fields, values);
      const unset = Object.keys(saved).filter(key => !Object.hasOwn(next, key));
      const removals = draft?.reset ? { reset: true } : { unset };
      const result = await request(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, values: next, ...removals })
      });
      setData(result);
      setDraft(null);
      onSaved?.(result);
      if (fields.some(field => field.key === 'contextWindow')) {
        window.dispatchEvent(new CustomEvent('context-window-saved', {
          detail: { providerId: model.provider, modelId: model.id }
        }));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  function row({ key, label, type, min, max, step, values: options, custom }) {
    const value = values[key];
    const level = priority.indexOf(scope);
    const has = source => data[source]?.[key] != null;
    const lower = priority.slice(level + 1).find(has);
    const higher = priority.slice(0, level).find(has);
    const describe = source => `${sourceNames[source]}: ${display(data[source][key])}`;
    const provider = key === 'contextWindow' ? meta.contextWindow : key === 'thinkingLevel' ? meta.defaultReasoningLevel : meta.defaultParameters?.[key];
    const fallback = lower ? describe(lower) : provider == null ? 'Provider default' : `Provider: ${display(provider)}`;
    const inherit = scope === 'app' ? fallback : `Inherit (${fallback})`;
    const change = next => edit({ ...values, [key]: next });
    const props = { class: 'input', disabled: saving, 'aria-label': label, value: value ?? '' };
    const numeric = type === 'integer' || type === 'number';
    const isCustom = custom && value != null && !options.includes(value);
    const number = () => h('input', {
      ...props, 'aria-label': isCustom ? 'Custom budget in tokens' : label, type: 'number', value: value?.replace(/^custom:/, '') ?? '', min, max, step: step ?? (type === 'number' ? 'any' : 1),
      required: isCustom, placeholder: isCustom ? 'Tokens' : scope === 'app' ? 'Default' : 'Inherit',
      onInput: e => change(isCustom ? 'custom:' + e.currentTarget.value : e.currentTarget.value || undefined)
    });
    let control;
    if (type === 'boolean') {
      control = segments(label, [[undefined, scope === 'app' ? 'Default' : 'Inherit'], [true, 'On'], [false, 'Off']], value, saving, change);
    } else if (numeric) {
      control = number();
    } else if (type === 'list') {
      control = h('textarea', { ...props, rows: 2, placeholder: 'One per line', spellcheck: false,
        onInput: e => change(e.currentTarget.value || undefined) });
    } else {
      control = h('select', { ...props, value: isCustom ? 'custom' : value ?? '',
        onChange: e => change(e.currentTarget.value === 'custom' ? 'custom:' : e.currentTarget.value || undefined)
      }, h('option', { value: '' }, inherit),
      options.map(v => h('option', { key: v, value: v }, display(v))),
      custom && h('option', { value: 'custom' }, 'Custom…'));
    }
    return h('div', { key, class: 'mo__row' },
      h('div', null, label,
        h('small', null, higher ? `In use · ${describe(higher)}` : value == null ? fallback : `Inherit: ${fallback}`),
        key === 'contextWindow' && h('small', null, 'Usage meter only. Does not change the Codex limit.'),
        type === 'list' && h('small', null, 'Up to 4 × 128 characters. Use \\n for a newline.'),
        (numeric || isCustom) && min != null && max != null && max < 2147483647 && h('small', null, `${min} to ${max}`)),
      h('div', { class: 'mo__control' }, control, isCustom && number()));
  }

  return h('dialog', {
    ref: dialog, class: 'mo', 'aria-label': `Model options · ${title}`,
    onKeyDown: e => {
      e.stopPropagation();
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault();
    },
    onCancel: e => { e.preventDefault(); e.stopPropagation(); dismiss(); }
  },
    h('div', { class: 'mo__head' },
      h('div', null, h('small', null, 'Model options · ', providerLabel(model.provider)),
        h('strong', null, title), title !== model.id && h('small', null, model.id)),
      h('button', { type: 'button', class: 'btn btn--ghost', disabled: saving, 'aria-label': 'Close model options', onClick: dismiss }, '✕')),
    canEdit && segments('Scope', available.map(s => [s, scopes[s]]), scope, saving, next => {
      if (next !== scope && canLeave()) { setScope(next); edit(null); }
    }),
    h('div', { class: 'mo__body', key: scope },
      meta.description && h('p', { class: 'mo__description' }, meta.description),
      info && h('small', null, info),
      meta.catalogHints && h('details', { class: 'mo__catalog' },
      h('summary', null, 'Catalog capabilities'),
      h('div', null, `Inputs: ${meta.catalogHints.inputs.map(display).join(', ')}`),
      fields.map(field => h('div', { key: field.key }, field.label,
      field.values ? `: ${field.values.map(display).join(', ')}` : ': Supported')),
      meta.catalogHints.excludedEfforts?.length > 0 && h('div', null,
      `Listed but unavailable through subscription sharing: ${meta.catalogHints.excludedEfforts.map(display).join(', ')}`),
      meta.catalogHints.effortUpdates && h('div', null, 'Provider advertises mid-turn reasoning updates'),
      meta.catalogHints.upgrade && h('div', null, `Upgrade: ${meta.catalogHints.upgrade}`),
      meta.catalogHints.plans?.length > 0 && h('div', null, `Plans: ${meta.catalogHints.plans.join(', ')}`)),
      !data && !error && h('p', { role: 'status' }, 'Loading options…'),
      data && fields.length > 0 && meta.catalogLoaded === false && h('small', null, 'Showing adapter defaults only. Refresh the model list for catalog options.'),
      data && !fields.length && h('p', null, 'No options available. This model may not support overrides, or its catalog may not have loaded yet.'),
      hidden && h('small', { role: 'status' }, draft?.reset
      ? 'Saving will also clear unavailable options.' : 'Unavailable options stay saved unless you reset this scope.'),
      !fields.length && (data || error) && h('button', { type: 'button', class: 'btn', disabled: saving,
      onClick: () => { if (canLeave()) setRetry(retry + 1); } }, 'Retry'),
      Object.entries(grouped).map(([name, rows]) => {
        return rows.length ? h('section', { key: name }, h('h3', null, name), rows.map(row)) : null;
      })),
    error && h('small', { role: 'alert' }, error),
    canEdit && h('div', { class: 'mo__actions' },
    h('button', { type: 'button', class: 'btn btn--ghost',
      disabled: saving || (!(hidden && !draft?.reset) && !Object.values(values).some(v => v != null)),
      onClick: () => edit({}, true) }, 'Reset ', scopes[scope]),
      h('button', { type: 'button', class: 'btn', disabled: saving, onClick: dismiss }, dirty ? 'Cancel' : 'Done'),
      h('button', { type: 'button', class: 'btn btn--primary', 'data-dirty': dirty ? 'true' : undefined, disabled: saving || !dirty, onClick: save }, saving ? 'Saving…' : 'Save'))
  );
}
