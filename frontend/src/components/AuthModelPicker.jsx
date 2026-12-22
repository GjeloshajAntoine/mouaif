// mouaif web — stateful adapter for an imperative authorization card
import { h } from 'preact';
import { useState, useMemo, useCallback, useEffect } from 'preact/hooks';
import { ModelPickerField } from './ModelPickerField.jsx';
import { ThinkingSelectField } from './ThinkingSelectField.jsx';
import { modelIdentity } from '../api.js';
import {
loadPinned, loadRecent, loadRecentFromServer, touchRecent, togglePin,
migrateProjectScopedBookmarks, liveModelUnion
} from './chat/modelPicker.js';
// AuthModelPicker({ models, providers, initialValue, projectDir, onChange })
//
// `models` is what the chat already has: its project models and the live
// catalog of its own provider (the chat loads no other). `providers` lists
// every provider connection; the picker loads their catalogs on mount, the
// way the agent editor does, so a run can be sent to any of them.
//
// Owns the per-run model + thinking selection for the subagent
// authorization card and passes it through to the props-driven
// ModelPickerField / ThinkingSelectField. `onChange` receives the full
// selection object whenever either changes so the host can read it for
// the decision payload:
//   { modelOverride: { providerId, modelId } | null,
//     thinkingLevel: string,  // '' = inherit
//     model: { ... } }        // the picked model row (for its thinking descriptor)
//
// Bookmark state (pinned / recent) is owned here — the same source of
// truth the chat top bar picker uses — so the card shows the Pinned and
// Recent sections. Both lists are app-wide: `pinned` lives in localStorage,
// `recent` is the server-backed list refreshed when the sheet opens.
export function AuthModelPicker({ models: chatModels, providers, initialValue, chatValue, modelSource, modelError, projectDir, onChange }) {
const providerIds = Array.isArray(providers) ? providers : [];
const [models, setModels] = useState(chatModels);
useEffect(() => {
let alive = true;
if (providerIds.length) {
  liveModelUnion(chatModels, providerIds)
    .then((all) => { if (alive) setModels(all); })
    .catch(() => { /* keep the chat's models */ });
}
return () => { alive = false; };
}, []);
const refresh = useCallback(async () => {
  setModels(await liveModelUnion(chatModels, providerIds, true));
}, [chatModels, providerIds]);
// The effective default is display-only, never an implicit per-run override.
const [value, setValue] = useState(null);
const [thinking, setThinking] = useState('');
// A minimal `state`-shaped bag with the field the recent cache lives on
// (`recentModels`). Pins and recents are app-wide, so it carries no
// projectDir and is stable for the life of the card.
const bookmarks = useMemo(() => ({
recentModels: [],
}), []);
const [recent, setRecent] = useState(() => loadRecent(bookmarks));
const [pinned, setPinned] = useState(() => loadPinned());
// Refresh the server-backed Recent list when the sheet opens, so stale
// entries are never briefly shown. `ModelPickerField` calls `onOpen` as
// the sheet becomes visible; the fresh list lands in one re-render (the
// same "open instantly, refresh Recent in the background" behavior the
// chat top bar picker documents).
const refreshRecent = useCallback(() => {
let alive = true;
loadRecentFromServer(bookmarks).then((refreshed) => {
if (alive && refreshed) { setRecent(loadRecent(bookmarks)); setPinned(loadPinned()); }
});
return () => { alive = false; };
}, [bookmarks]);
function onModelChange(next) {
// Picking the default's own row is the same as "Use default": keep no
// override, so the clear row stays the one marked as chosen.
const isDefault = next && initialValue && next.modelId === initialValue.modelId
  && (next.providerId || '') === (initialValue.providerId || '');
const nextValue = isDefault ? null : next;
setValue(nextValue);
// Record recency for a real pick (mirrors the chat top bar), so the
// authored model surfaces under Recent next time the picker opens.
if (nextValue && nextValue.providerId && nextValue.modelId) {
touchRecent(bookmarks, nextValue.providerId, nextValue.modelId);
setRecent(loadRecent(bookmarks));
}
if (onChange) onChange({
modelOverride: nextValue ? { providerId: nextValue.providerId, modelId: nextValue.modelId } : null,
thinkingLevel: thinking,
model: nextValue
});
}
function onThinkingChange(tl) {
setThinking(tl);
if (onChange) onChange({
modelOverride: value ? { providerId: value.providerId, modelId: value.modelId } : null,
thinkingLevel: tl,
model: value
});
}
const onTogglePin = useCallback((m) => {
if (!m || !m.provider || !m.id) return;
togglePin(m.provider, m.id);
setPinned(loadPinned());
// A newly pinned model leaves Recent to avoid duplication, matching
// the chat top bar picker. Refresh Recent from the cache so any
// pin-in-common entry is dropped.
setRecent(loadRecent(bookmarks));
}, [bookmarks]);
const effective = value || initialValue;
const identity = (m) => m ? modelIdentity(m.modelId, m.providerId) : 'the chat model';
// Server sources read as-is ("agent", "chat default"…) except `call`: the
// model asked for this model in its subagent call.
const sourceLabel = modelSource === 'call' ? 'chosen by the model' : modelSource;
const clearLabel = 'Use default: ' + identity(initialValue);
const pickedModel = effective && models.find((m) => m.id === effective.modelId && m.provider === effective.providerId);
const differs = effective && chatValue && (effective.modelId !== chatValue.modelId || effective.providerId !== chatValue.providerId);
return h('div', { class: 'auth-model-picker' },
h('p', { class: 'hint hint--compact', 'aria-live': 'polite' },
  !value && modelError ? 'Default unavailable: ' + modelError + '. Choose a model for this run.'
  : 'Runs on ' + identity(effective) + (differs ? ' instead of ' + identity(chatValue) : '')
    + ' (' + (value ? 'this run only' : sourceLabel || 'chat model') + ').'),
h('div', { class: 'model-row' },
h(ModelPickerField, {
models,
// Only a one-run pick is a selection. With none, the "Use default" row is
// the chosen one, rather than the default model's row in the list.
value,
variant: 'chat',
extraProviders: providerIds,
allowNativeIds: true,
refresh: providerIds.length ? refresh : undefined,
allowClear: true,
clearLabel,
ariaLabel: 'Model for this subagent run',
pinned,
recent,
onTogglePin,
onOpen: refreshRecent,
onChange: onModelChange
}),
h(ThinkingSelectField, {
class: 'chat-view__thinking-select',
value: thinking,
descriptor: pickedModel && pickedModel.thinking,
inheritLabel: 'Inherit chat thinking',
ariaLabel: 'Thinking level for this subagent run',
onChange: onThinkingChange
})
)
);
}
