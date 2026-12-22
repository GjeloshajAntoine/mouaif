// DeclarationRow — one CSS `property: value;` row inside a RuleBlock.
//
// Renders as recognizable left-aligned monospace CSS with an optional colour
// swatch, `!important` badge, and clear visual states:
//   - active: full contrast
//   - overridden: strikethrough + concise "Overridden by <source>" note
//   - off (disabled): unchecked checkbox + dimmed strikethrough + "Off" note
//
// Only editable inline declarations render a toggle checkbox. Tapping the
// declaration body opens the single StyleEditSheet.
import { h } from 'preact';
import { Icon } from '../Icon.jsx';
import { classify } from './valueKinds.js';
import { splitValue, valueKind as valueKindOf } from './valueDisplay.js';

export function ValueSwatch({ prop, value }) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const verdict = classify(prop, raw);
  if (!verdict || verdict.kind !== 'color') return null;
  return h('span', {
    class: 'inspector__decl-swatch',
    style: { background: raw },
    'aria-hidden': 'true'
  });
}

export function ValueTokens({ value, kind, title }) {
  const raw = String(value == null ? '' : value);
  if (!raw) return h('span', { class: 'inspector__decl-val inspector__decl-val--empty' }, '—');
  const segs = splitValue(raw);
  return h('span', {
    class: 'inspector__decl-val inspector__decl-val--' + (kind || 'other'),
    title: title || raw
  },
  segs.map((seg, i) => seg.kind === 'space'
    ? ' '
    : h('span', { key: i, class: 'inspector__val-' + seg.kind, 'aria-hidden': 'true' }, seg.text)
  ),
  h('span', { class: 'inspector__val-plain' }, raw));
}

export function DeclarationRow({
  prop,
  value,
  important,
  disabled,
  overridden,
  overriddenBy,
  changed,
  editable,
  highlighted,
  onToggle,
  onSelect
}) {
  const isOff = !!disabled;
  const isOverridden = !isOff && !!overridden;
  const kind = valueKindOf(prop, value);

  const rowClass = 'inspector__decl-row'
    + (isOff ? ' is-off' : '')
    + (isOverridden ? ' is-overridden' : '')
    + (changed && !isOff ? ' is-changed' : '')
    + (highlighted ? ' is-highlighted' : '');

  const ariaLabel = (changed && !isOff ? 'Changed. ' : '')
    + (isOff ? 'Disabled. ' : '')
    + (isOverridden && overriddenBy ? 'Overridden by ' + overriddenBy + '. ' : '')
    + (editable ? 'Edit ' : 'Override ')
    + prop + ': ' + (value || '') + (important ? ' !important' : '');

  return h('li', { class: rowClass },
    editable
      ? h('label', {
          class: 'inspector__decl-check',
          title: (isOff ? 'Enable ' : 'Disable ') + prop
        },
        h('input', {
          type: 'checkbox',
          checked: !isOff,
          'aria-label': (isOff ? 'Enable ' : 'Disable ') + prop,
          onChange: (e) => onToggle && onToggle(e.currentTarget.checked)
        }))
      : null,
    h('button', {
      class: 'inspector__decl-main',
      type: 'button',
      disabled: isOff,
      'aria-label': ariaLabel,
      onClick: () => !isOff && onSelect && onSelect()
    },
    h('span', { class: 'inspector__decl-code' },
      h('span', { class: 'inspector__decl-prop' }, prop),
      h('span', { class: 'inspector__decl-colon', 'aria-hidden': 'true' }, ': '),
      h(ValueSwatch, { prop, value }),
      h(ValueTokens, { value, kind }),
      important ? h('span', { class: 'inspector__decl-imp' }, ' !important') : null,
      h('span', { class: 'inspector__decl-semi', 'aria-hidden': 'true' }, ';')
    ),
    isOff
      ? h('span', { class: 'inspector__decl-note' }, 'Off')
      : (isOverridden && overriddenBy
          ? h('span', { class: 'inspector__decl-note' }, 'Overridden by ' + overriddenBy)
          : null)
    ),
    h('span', { class: 'inspector__decl-chev', 'aria-hidden': 'true' }, h(Icon, { name: 'pencil', size: 14 }))
  );
}
