// mouaif web — Settings → Project → Shell review (its own page)
//
// The configuration page for shell review (docs/features/shell-review.md):
// the same model as the rest of the app reads a shell command when the CLI is
// set to Ask, reports its effects with a SAFE / CAUTION / DANGER verdict, and
// auto-allows SAFE commands to run without waiting for a manual tap.
import { h, Fragment } from 'preact';
import { Icon } from './Icon.jsx';
import { useEffect, useRef, useState } from 'preact/hooks';
import { fetchJson, fetchLiveModels, activeProject } from '../api.js';
import { ModelPickerField } from './ModelPickerField.jsx';
import { ThinkingSelectField } from './ThinkingSelectField.jsx';
import { loadPinned, loadRecent, loadRecentFromServer, touchRecent, togglePin } from './chat/modelPicker.js';
import { backHref, backTarget } from './settings/projectNavigation.js';
import { SHELL_REVIEW_MODES, shellReviewFromResolved } from './chat/shellReview.js';

export function ShellReviewPageView({ projectDir = '', from = '', chatId = '' } = {}) {
  const dir = projectDir || (activeProject.value && activeProject.value.dir) || '';
  const context = { projectDir: dir, chatId, from };
  const [config, setConfig] = useState(null);
  const [models, setModels] = useState([]);
  const [providers, setProviders] = useState([]);
  const bookmarks = useRef({ recentModels: [] });
  const [pinned, setPinned] = useState(() => loadPinned());
  const [recent, setRecent] = useState(() => loadRecent(bookmarks.current));
  async function refreshModels() {
    const catalogs = await Promise.all(providers.map(async provider => {
      const catalog = await fetchLiveModels(provider, { purpose: 'chat', force: true });
      if (catalog.error) throw new Error(catalog.error);
      return (catalog.models || []).map(model => ({ ...model, provider }));
    }));
    if (alive.current) setModels(current => [
      ...current.filter(model => !providers.includes(model.provider)), ...catalogs.flat()
    ]);
  }
  function refreshRecent() {
    let cancelled = false;
    loadRecentFromServer(bookmarks.current).then(updated => {
      if (!cancelled && updated) { setRecent(loadRecent(bookmarks.current)); setPinned(loadPinned()); }
    });
    return () => { cancelled = true; };
  }
  useEffect(() => {
    let cancelled = false;
    async function loadModels() {
      const [saved, connections] = await Promise.all([
        fetchJson('/api/ai/models?projectDir=' + encodeURIComponent(dir)).catch(() => ({ body: {} })),
        fetchJson('/api/ai/models/providers').catch(() => ({ body: {} }))
      ]);
      if (cancelled) return;
      const ids = (connections.body.providers || []).map(provider => provider.id).filter(Boolean);
      setProviders(ids);
      setModels(saved.body.models || []);
      const catalogs = await Promise.all(ids.map(async provider => {
        const catalog = await fetchLiveModels(provider, { purpose: 'chat' }).catch(() => ({ models: [] }));
        return (catalog.models || []).map(model => ({ ...model, provider }));
      }));
      if (!cancelled) setModels([...(saved.body.models || []), ...catalogs.flat()]);
    }
    loadModels();
    return () => { cancelled = true; };
  }, [dir]);
  const [status, setStatus] = useState('');
  const [statusState, setStatusState] = useState('');   // '' | 'busy' | 'success' | 'error'
  const [prompt, setPrompt] = useState('');
  const alive = useRef(true);
  // Authoritative config snapshot for serialized writes, so rapid mode/prompt
  // edits never overwrite each other with stale closure state.
  const configRef = useRef({ mode: 'off', providerId: '', modelId: '', prompt: '', autoAllow: true });
  const writeChainRef = useRef(Promise.resolve());
  // The debounce for the prompt's autosave. One timer, cleared on unmount, so
  // navigating away never writes a prompt the user had already abandoned.
  const promptTimer = useRef(null);
  useEffect(() => () => {
    alive.current = false;
    if (promptTimer.current) clearTimeout(promptTimer.current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!dir) { setStatus('Open this page from a project’s settings.'); setStatusState('error'); return; }
      setStatus('Loading…'); setStatusState('busy');
      try {
        const r = await fetchJson('/api/settings/resolved?projectDir=' + encodeURIComponent(dir));
        if (cancelled) return;
        const next = shellReviewFromResolved(r.status === 200 ? r.body.resolved : null);
        configRef.current = next;
        setConfig(next);
        setPrompt(next.prompt || '');
        setStatus(''); setStatusState('');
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

  // write(next) — one complete `shellReview` object per save, serialized so
  // rapid mode/autoAllow/prompt edits never overwrite each other.
  function write(next) {
    if (!dir) {
      setStatus('Open this page from a project’s settings.');
      setStatusState('error');
      return Promise.resolve(false);
    }
    configRef.current = next;
    writeChainRef.current = writeChainRef.current.then(async () => {
      if (!alive.current) return false;
      const latest = configRef.current;
      try {
        const payload = {
          mode: latest.mode,
          prompt: latest.prompt || '',
          autoAllow: latest.autoAllow !== false
        };
        if (latest.providerId) payload.providerId = latest.providerId;
        if (latest.modelId) payload.modelId = latest.modelId;
        if (latest.thinkingLevel) payload.thinkingLevel = latest.thinkingLevel;
        const r = await fetchJson('/api/settings/project', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectDir: dir,
            shellReview: payload
          })
        });
        if (r.status !== 200) throw new Error('HTTP ' + r.status);
        if (!alive.current) return false;
        const saved = shellReviewFromResolved(r.body && r.body.project);
        configRef.current = Object.assign({}, saved, { prompt: configRef.current.prompt });
        setStatus(''); setStatusState('');
        return true;
      } catch (error) {
        if (alive.current) {
          setStatus('Not saved: ' + (error && error.message ? error.message : String(error)));
          setStatusState('error');
        }
        return false;
      }
    });
    return writeChainRef.current;
  }

  function nextConfig(patch) {
    const base = configRef.current || config || { mode: 'off', providerId: '', modelId: '', prompt: '', autoAllow: true };
    const merged = Object.assign({}, base, { prompt }, patch || {});
    merged.configured = merged.mode !== 'off';
    return merged;
  }

  function onModeChange(e) {
    const mode = e && e.target ? e.target.value : 'off';
    if (!config) return;
    const next = nextConfig({ mode });
    setConfig(next);
    write(next);
  }

  function onAutoAllowChange(e) {
    const autoAllow = !!(e && e.target && e.target.checked);
    if (!config) return;
    const next = nextConfig({ autoAllow });
    setConfig(next);
    write(next);
  }

  // The prompt saves as you type, debounced: it is free text, and a PUT per
  // keystroke would rewrite the project file dozens of times for one sentence
  // (the same rule the agent editor's instructions follow).
  function onPromptInput(value) {
    setPrompt(value);
    configRef.current = Object.assign({}, configRef.current, { prompt: value });
    if (promptTimer.current) clearTimeout(promptTimer.current);
    promptTimer.current = setTimeout(() => {
      promptTimer.current = null;
      if (alive.current) write(nextConfig({ prompt: value }));
    }, 600);
  }

  const back = backTarget(context);

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: backHref(context), class: 'view-back', 'aria-label': back.label }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'CLI auto-approve')
    ),
    h('section', { class: 'settings-project' },
      h('div', { class: 'group settings-project__section' },
        h('div', { class: 'group__title settings-project__section-title' }, 'Model'),
        h('ul', { class: 'group__list' },
          h('li', { class: 'settings-project__item settings-project__item--col' },
            h('div', { class: 'model-row' },
              h(ModelPickerField, {
                models, extraProviders: providers, variant: 'chat', allowNativeIds: true,
                pinned, recent, onOpen: refreshRecent,
                onTogglePin: model => {
                  togglePin(model.provider, model.id);
                  setPinned(loadPinned());
                  setRecent(loadRecent(bookmarks.current));
                },
                refresh: refreshModels,
                refreshEmpty: 'Refresh models',
                value: config && config.modelId ? { providerId: config.providerId, modelId: config.modelId } : null,
                allowClear: true, clearLabel: 'Same as the chat',
                ariaLabel: 'Review model', disabled: !config,
                onChange: selection => {
                  if (selection && selection.providerId && selection.modelId) {
                    touchRecent(bookmarks.current, selection.providerId, selection.modelId);
                    setRecent(loadRecent(bookmarks.current));
                  }
                  const next = nextConfig({ providerId: selection ? selection.providerId : '', modelId: selection ? selection.modelId : '' });
                  setConfig(next);
                  write(next);
                }
              }),
              h(ThinkingSelectField, {
                id: 'sr-thinking',
                class: 'chat-view__thinking-select',
                value: config ? config.thinkingLevel : '',
                descriptor: models.find(model => config && model.id === config.modelId && model.provider === config.providerId)?.thinking,
                inheritLabel: 'Model default',
                ariaLabel: 'Review thinking level',
                disabled: !config,
                onChange: thinkingLevel => {
                  const next = nextConfig({ thinkingLevel });
                  setConfig(next);
                  write(next);
                }
              })
            )
          )
        )
      ),

      h('div', { class: 'group settings-project__section' },
        h('ul', { class: 'group__list' },
          h('li', { class: 'settings-project__item settings-project__item--col' },
            h('div', { class: 'settings-project__item-main' },
              h('label', { class: 'settings-project__item-title', for: 'sr-mode' }, 'Mode'),
              status
                ? h('div', {
                  class: 'settings-project__item-status',
                  'data-state': statusState || undefined,
                  role: 'status',
                  'aria-live': 'polite'
                }, status)
                : null
            ),
            h('select', {
              class: 'input settings-project__select',
              id: 'sr-mode',
              value: config ? config.mode : 'off',
              disabled: !config,
              onChange: onModeChange
            }, SHELL_REVIEW_MODES.map((m) => h('option', { key: m.value, value: m.value }, m.label)))
          ),
          h('li', { class: 'settings-project__item settings-project__item--col' },
          h('div', { class: 'settings-project__item-row' },
          h('div', { class: 'settings-project__item-main' },
          h('label', { class: 'settings-project__item-title', for: 'sr-auto-allow' }, 'Auto-approve SAFE commands')
          ),
          h('label', { class: 'switch' },
          h('input', {
          type: 'checkbox',
          role: 'switch',
          id: 'sr-auto-allow',
          checked: config ? config.autoAllow !== false : true,
          'aria-checked': String(config ? config.autoAllow !== false : true),
          disabled: !config,
          onChange: onAutoAllowChange,
          'aria-label': 'Auto-approve SAFE commands'
          }),
          h('span', { class: 'switch__track', 'aria-hidden': 'true' },
          h('span', { class: 'switch__thumb' })
          )
          )
          )
          )
        )
      ),

      h('div', { class: 'group settings-project__section' },
        h('ul', { class: 'group__list' },
          h('li', { class: 'settings-project__item settings-project__item--col' },
            h('div', { class: 'settings-project__item-main' },
              h('label', { class: 'settings-project__item-title', for: 'sr-prompt' }, 'Prompt')
            ),
            h('textarea', {
              class: 'input settings-project__mono settings-project__shell-review-prompt',
              id: 'sr-prompt',
              rows: 6,
              spellcheck: false,
              placeholder: 'Leave blank for default',
              value: prompt,
              disabled: !config,
              onInput: (e) => onPromptInput(e.currentTarget.value),
              'aria-label': 'Prompt'
            })
          )
        )
      )
    )
  );
}
