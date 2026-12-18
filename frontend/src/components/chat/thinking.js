// mouaif web — Thinking-level options
//
// Builds the per-model thinking dropdown options. Options come from
// the provider when available: each model record may carry a
// `thinking` descriptor attached by the server (see src/ai.js —
// "Thinking capability descriptors"):
//
//   { kind: 'levels', levels: ['minimal','low','medium','high',...] }
//   { kind: 'budget' }   — raw token budget (Anthropic, Gemini 2.5+)
//   { kind: 'toggle' }   — on/off only (Ollama `think` flag)
//
// When the active model has no descriptor (unknown model, provider
// reports nothing), the UI falls back to the generic low/medium/high
// presets so the control stays usable.

const FALLBACK_LEVELS = ['low', 'medium', 'high'];

// thinkingDescriptorFor(state) -> descriptor | null
//
// Resolve the active chat model's thinking descriptor from the
// per-provider live cache (seeded from the project-level model list,
// then refreshed with provider-reported data).
export function thinkingDescriptorFor(state) {
  const c = state && state.chat;
  if (!c || !c.providerId || !c.modelId) return null;
  const live = (state.liveByProvider && state.liveByProvider[c.providerId]) || [];
  const found = live.find((m) => m && m.id === c.modelId);
  return (found && found.thinking) || null;
}

// reconcileThinkingLevel(level, descriptor) -> string
//
// Carry a chat's thinking level over to a newly picked model. The level is
// sent as-is, so a value valid for one provider can be wrong for the next
// (OpenAI-shaped providers pass it verbatim as `reasoning_effort`). A level
// the new model offers is kept; otherwise the nearest one it has is used.
// An unknown model (no descriptor) and "Inherit" keep the value.
const LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function levelRank(level) {
  const v = String(level || '').trim().toLowerCase();
  if (/^\d+$/.test(v)) {
    const n = parseInt(v, 10);
    return n <= 1024 ? 0 : n <= 4096 ? 1 : n <= 12000 ? 2 : n <= 32000 ? 3 : 4;
  }
  if (v === 'on') return 2;
  const i = LEVEL_ORDER.indexOf(v);
  return i < 0 ? 2 : i;
}
export function reconcileThinkingLevel(level, descriptor) {
  const v = String(level || '').trim();
  if (!v || !descriptor) return v;
  if (v === 'off' || v === 'none') {
    if (descriptor.kind === 'toggle') return 'off';
    if (descriptor.levels?.includes(v)) return v;
    return descriptor.levels?.find(lv => lv === 'off' || lv === 'none') || '';
  }
  if (descriptor.kind === 'toggle') return 'on';
  if (descriptor.kind === 'budget') {
    if (/^\d+$/.test(v) || FALLBACK_LEVELS.includes(v)) return v;
    const rank = levelRank(v);
    return rank <= 1 ? 'low' : rank === 2 ? 'medium' : 'high';
  }
  if (descriptor.kind === 'levels' && Array.isArray(descriptor.levels) && descriptor.levels.length) {
    if (descriptor.levels.includes(v)) return v;
    const want = levelRank(v);
    let best = descriptor.levels[0];
    let bestDist = Infinity;
    for (const lv of descriptor.levels) {
      const i = LEVEL_ORDER.indexOf(lv);
      if (i < 0) continue;
      const dist = Math.abs(i - want) + (i > want ? 0.5 : 0); // ties step down
      if (dist < bestDist) { best = lv; bestDist = dist; }
    }
    return best;
  }
  return v;
}

// thinkingOptionsFor(descriptor) -> [{ value, label }]
//
// The "" value is always "Inherit". A '__custom__' sentinel
// option is appended when the control should offer free-form input
// (numeric budgets or levels beyond the reported set).
export function thinkingOptionsFor(descriptor) {
  const opts = [{ value: '', label: 'Inherit' }];
  if (descriptor && descriptor.kind === 'toggle') {
    opts.push({ value: 'on', label: 'On' }, { value: 'off', label: 'Off' });
    return opts;
  }
  if (descriptor && descriptor.kind === 'levels'
      && Array.isArray(descriptor.levels) && descriptor.levels.length) {
    for (const lv of descriptor.levels) {
      opts.push({ value: lv, label: lv.charAt(0).toUpperCase() + lv.slice(1) });
    }
  } else {
    // 'budget' and the no-descriptor fallback share the same presets;
    // budget providers accept the preset → token-count mapping on the
    // server (low=2048, medium=8192, high=16384).
    for (const lv of FALLBACK_LEVELS) {
      opts.push({ value: lv, label: lv.charAt(0).toUpperCase() + lv.slice(1) });
    }
  }
  opts.push({ value: '__custom__', label: 'Custom…' });
  return opts;
}

// setThinkingCustomOpen(refs, open, value)
//
// Reveal / hide the free-form custom input for the '__custom__'
// sentinel. Kept here rather than inline in the chat view because the
// open state has to survive `syncThinkingSelect` (see its note) and
// both live in this module.
export function setThinkingCustomOpen(refs, open, value) {
  if (refs) refs._thinkingCustomOpen = !!open;
  const input = refs && refs.thinkingLevelCustom && refs.thinkingLevelCustom.current;
  if (!input) return;
  input.hidden = !open;
  if (open) {
    if (typeof value === 'string') input.value = value;
    input.focus();
  }
}

// commitThinkingCustom(refs)
//
// End an in-progress entry *without* hiding the field. Blur is not a
// dismissal — tapping the composer, the keyboard opening and the
// closing native picker all fire one — so the visibility is left to the
// next `syncThinkingSelect`, which reconciles it against the value that
// was just stored (a known level hides the field and shows its label; a
// free-form number keeps it visible). This clears only the open flag.
export function commitThinkingCustom(refs) {
  if (refs) refs._thinkingCustomOpen = false;
}

// thinkingCustomOpen(refs) -> bool
//
// True while the user is mid-entry in the custom input. Cleared by the
// commit paths (blur / Enter) before they persist, so the next sync
// falls back to normal reconciliation.
export function thinkingCustomOpen(refs) {
  return !!(refs && refs._thinkingCustomOpen);
}

// effectiveThinkingLevel(state, refs) -> string
//
// The level the next send uses, derived (never stored): an open custom
// entry sends what is typed in it; otherwise the chat record's level.
// The chat record is the only stored copy, so a background re-sync or a
// late PATCH acknowledgement can never make the send path disagree with
// the dropdown.
export function effectiveThinkingLevel(state, refs) {
  if (thinkingCustomOpen(refs)) {
    const input = refs.thinkingLevelCustom && refs.thinkingLevelCustom.current;
    return input ? String(input.value || '').trim() : '';
  }
  return (state && state.chat && state.chat.thinkingLevel) || '';
}

// saveRunSettings(state, patch, updateChat)
//
// The one writer for the chat's run settings (thinking level, max output
// tokens): patch `state.chat` first — the dropdown, the picker field and
// the send path all read it — then persist. The PATCH acknowledgement
// carries the same value back, so there is no second copy to reconcile.
export function saveRunSettings(state, patch, updateChat) {
  if (!state || !state.chat) return undefined;
  state.chat = Object.assign({}, state.chat, patch);
  return updateChat(patch);
}

// syncThinkingSelect(refs, state)
//
// Rebuild the thinking <select> options from the active model's
// provider-reported descriptor, then restore the chat's stored
// thinkingLevel selection. Falls back to the generic presets when
// the provider reports nothing. Called whenever the chat record or
// the live model data changes.
//
// This is an imperative DOM rebuild that leaves Preact's render cycle
// alone — which is exactly why it must not close an open custom
// input. It runs on every background live-model fetch (the provider
// catalog can land seconds after the chat paints), and rebuilding the
// <select> used to reset `hidden = true` on the custom input: the
// field the user had just revealed vanished under their finger, and
// the focus() that ran alongside it fired on a display:none element
// so no keyboard ever opened. An in-progress entry now wins over the
// stored value until it is committed.

// thinkingOptionsForSelect(descriptor) -> [{ value, label }]
//
// The same options as thinkingOptionsFor but without the __custom__
// sentinel. Used by consumers that do not render the free-form custom
// input (the Agents editor and the subagent authorization card), which
// surface a plain <select> of presets + "Inherit".
export function thinkingOptionsForSelect(descriptor) {
  return thinkingOptionsFor(descriptor).filter((o) => o.value !== "__custom__");
}

export function syncThinkingSelect(refs, state) {
  const sel = refs.thinkingLevel && refs.thinkingLevel.current;
  if (!sel) return;
  const tlVal = (state.chat && state.chat.thinkingLevel) || '';

  const opts = thinkingOptionsFor(thinkingDescriptorFor(state));
  // Rebuild options in place. The select is a plain DOM node managed
  // outside Preact's render cycle, so replaceChildren is safe here.
  sel.replaceChildren();
  const group = document.createElement('optgroup');
  group.label = 'Chat fallback · model Chat settings win';
  sel.appendChild(group);
  for (const o of opts) {
    const el = document.createElement('option');
    el.value = o.value;
    el.textContent = o.label;
    if (o.value === '__custom__') el.style.fontStyle = 'italic';
    group.appendChild(el);
  }

  const custom = refs.thinkingLevelCustom && refs.thinkingLevelCustom.current;
  // Do not restore a saved custom value over an in-progress draft.
  // Catalog refreshes can arrive while an existing budget is being edited.
  if (thinkingCustomOpen(refs) && opts.some((o) => o.value === '__custom__')) {
    sel.value = '__custom__';
    if (custom) custom.hidden = false;
    return;
  }
  const inOpts = opts.some((o) => o.value === tlVal);
  if (inOpts) {
    sel.value = tlVal;
    if (custom) custom.hidden = true;
  } else if (tlVal) {
    // Stored value not in the reported set — keep it via the custom path.
    const hasCustomSentinel = opts.some((o) => o.value === '__custom__');
    if (hasCustomSentinel) {
      sel.value = '__custom__';
      if (custom) { custom.value = tlVal; custom.hidden = false; }
    } else {
      // No custom escape hatch (toggle kind) — the stored value can't
      // be represented; show "Inherit" and leave state untouched
      // until the user picks a supported fallback.
      sel.value = '';
      if (custom) custom.hidden = true;
    }
  } else {
    sel.value = '';
    if (custom) custom.hidden = true;
  }
}
