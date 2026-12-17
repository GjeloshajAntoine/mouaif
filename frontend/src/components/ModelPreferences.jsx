import { h } from 'preact';
import { resolveProjectId } from './chat/atMention.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { fetchJson, providerLabel } from '../api.js';
import { useBackClose } from '../hooks/useBackClose.js';

const scopes = { app: 'App', project: 'Project', chat: 'Chat' };

async function request(url, init) {
  const { status, body } = await fetchJson(url, init);
  if (status !== 200 || !Array.isArray(body?.fields)) {
    throw new Error(body?.error || `Preferences unavailable (${status})`);
  }
  return body;
}

export function ModelPreferences({ projectDir, chatId, model, onDismiss }) {
  const dialog = useRef(null);
  const [scope, setScope] = useState('chat');
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [url, setUrl] = useState('');
  useBackClose(true, onDismiss);
  useLayoutEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    resolveProjectId(projectDir).then(async projectId => {
    if (controller.signal.aborted) return;
    if (!projectId) throw new Error('Could not resolve this project.');
    const endpoint = '/api/model-preferences?' + new URLSearchParams({
      projectId, chatId, providerId: model.provider, modelId: model.id
    });
    setUrl(endpoint);
    setData(await request(endpoint, { signal: controller.signal }));
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [projectDir, chatId, model.provider, model.id]);

  const values = draft ?? data?.[scope] ?? {};
  async function save() {
    setSaving(true);
    setError('');
    try {
      setData(await request(url, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, values })
      }));
      setDraft(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return h('dialog', {
    ref: dialog, class: 'mp-prefs', 'aria-label': 'Model preferences',
    onKeyDown: e => e.stopPropagation(),
    onCancel: e => { e.preventDefault(); e.stopPropagation(); onDismiss(); }
  },
    h('strong', null, 'Model preferences'),
    h('small', null, providerLabel(model.provider), ' · ', model.id),
    error && h('p', { role: 'alert' }, error),
    !data && !error && h('p', { role: 'status' }, 'Loading…'),
    data && !data.fields.length && h('p', null, 'No preferences available for this model.'),
    data && data.fields.length > 0 && h('div', { class: 'mp-prefs__fields' },
      h('label', null, 'Scope', h('select', {
        class: 'input', value: scope, disabled: saving || draft !== null,
        onChange: e => setScope(e.currentTarget.value)
      }, Object.entries(scopes).map(([key, label]) => h('option', { key, value: key }, label)))),
      data.fields.map(field => {
        const key = field.key;
        const inherited = scope === 'chat' ? data.project?.[key] ?? data.app?.[key] : data.app?.[key];
        return h('label', { key }, field.label, h('select', {
          class: 'input', value: values[key] ?? '', disabled: saving,
          onChange: e => {
            const next = { ...values };
            if (e.currentTarget.value) next[key] = e.currentTarget.value;
            else delete next[key];
            setDraft(next);
          }
        }, h('option', { value: '' }, scope === 'app' ? 'Provider default' : 'Inherit · ' + (inherited ?? 'Provider default')),
        field.values.map(value => h('option', { key: value, value }, value))));
      }),
      h('button', { type: 'button', class: 'btn', disabled: saving || !Object.keys(values).length,
        onClick: () => setDraft({}) }, 'Reset ', scopes[scope], ' preferences')
    ),
    h('div', { class: 'mp-prefs__actions' },
      h('button', { type: 'button', class: 'btn', onClick: onDismiss }, draft ? 'Cancel' : 'Done'),
      draft && h('button', { type: 'button', class: 'btn btn--primary', disabled: saving, onClick: save }, saving ? 'Saving…' : 'Save')
    )
  );
}
