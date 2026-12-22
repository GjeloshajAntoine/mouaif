import { h } from 'preact';
import { useState } from 'preact/hooks';
import { Icon } from '../Icon.jsx';
import { scalarValue } from './touchValues.js';
import { parseColor } from './contrast.js';
import { rgbToHex } from './ValueHelpers.jsx';
import { useLiveDeclaration } from './useLiveDeclaration.js';

// Keep a local value while typing or while Chrome is catching up. Do not reset
// the cursor on an intermediate style snapshot from a previous slider tick.
export function CanvasProperty({ prop, value, priority, source, onApply, onEdit }) {
  const [draft, setDraft] = useState(null);
  const [focused, setFocused] = useState(false);
  const live = useLiveDeclaration(onApply, prop);
  const color = prop.endsWith('color');
  const parsed = color && parseColor(value);
  // `rgba(0, 0, 0, 0)` is the engine's spelling of transparent, and too long here.
  const display = value === 'rgba(0, 0, 0, 0)' ? 'transparent'
    : parsed && parsed.a === 1 ? rgbToHex(parsed) : value;
  const text = draft != null && (focused || live.saving || live.error) ? draft : display;
  const opacity = prop === 'opacity';
  const parts = text.trim().split(/\s+/).map(scalarValue);
  function update(next, delay) {
    setDraft(next);
    live.change(prop, next, priority === 'important', delay);
  }
  function step(dir) {
    update(parts.map(({ number, unit }) => {
      const delta = /^(rem|em)$/.test(unit) ? 0.125 : 1;
      return Math.max(0, Math.round((number + dir * delta) * 1000) / 1000) + (unit || 'px');
    }).join(' '), 90);
  }
  const nudge = dir => h('button', {
    type: 'button', disabled: parts.some(p => !p),
    'aria-label': (dir < 0 ? 'Decrease ' : 'Increase ') + prop,
    onClick: () => step(dir)
  }, dir < 0 ? '−' : '+');
  const details = () => onEdit({ prop, value: text, priority, originSelector: source, originValue: value });
  return h('div', { class: 'canvas-property' },
    h('button', { type: 'button', class: 'canvas-property__name', title: source, onClick: details },
      h('code', null, prop), h('small', null, live.saving ? 'Saving…' : source + (priority ? ' !' : ''))),
    h('div', { class: 'canvas-property__controls' },
      color ? h('input', {
        type: 'color', 'aria-label': 'Pick ' + prop, value: rgbToHex(parseColor(text)),
        onInput: e => update(e.currentTarget.value, 85), onChange: live.flush
      }) : opacity ? h('input', {
        type: 'range', min: 0, max: 1, step: 0.01, value: text,
        'aria-label': 'Adjust opacity', onInput: e => update(e.currentTarget.value, 85), onChange: live.flush
      }) : nudge(-1),
      h('input', {
        type: 'text', value: text, 'aria-label': prop + ' value', 'aria-invalid': !!live.error,
        spellcheck: false, autocapitalize: 'off', autocomplete: 'off',
        onInput: e => update(e.currentTarget.value),
        onFocus: e => { setFocused(true); setDraft(text); e.currentTarget.select(); },
        onBlur: () => { live.flush(); setFocused(false); },
        onKeyDown: e => { if (!e.isComposing && e.key === 'Enter') e.currentTarget.blur(); }
      }),
      !color && !opacity && nudge(1)),
    h('button', { type: 'button', 'aria-label': 'Edit ' + prop + ' details', onClick: details }, h(Icon, { name: 'more', size: 16 })),
    live.error && h('small', { role: 'alert' }, live.error));
}
