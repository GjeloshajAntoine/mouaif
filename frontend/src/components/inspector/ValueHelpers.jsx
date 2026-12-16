// ValueHelpers — contextual mobile-first value helpers rendered inside
// StyleEditSheet underneath the authoritative CSS text input.
//
// Shows ONE helper suited to the current property/value:
//   - simple number: [ − ] value [ + ] + unit select
//   - colour: swatch + native <input type="color">
//   - enum/keywords: tappable keyword chips
//   - plus a single deduplicated "Used on this page" / suggestions chip row.
import { h, Fragment } from 'preact';
import { classify, unitOptions, formatNumber } from './valueKinds.js';
import { parseColor } from './contrast.js';
import { stepFor } from './snapping.js';

export function rgbToHex(c) {
  if (!c) return '#000000';
  const h2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return '#' + h2(c.r) + h2(c.g) + h2(c.b);
}

const KEYWORD_MAP = {
  display: ['block', 'flex', 'grid', 'inline', 'inline-block', 'inline-flex', 'none'],
  position: ['static', 'relative', 'absolute', 'fixed', 'sticky'],
  'flex-direction': ['row', 'column', 'row-reverse', 'column-reverse'],
  'flex-wrap': ['nowrap', 'wrap', 'wrap-reverse'],
  'justify-content': ['flex-start', 'center', 'flex-end', 'space-between', 'space-around', 'space-evenly'],
  'align-items': ['stretch', 'flex-start', 'center', 'flex-end', 'baseline'],
  'text-align': ['left', 'center', 'right', 'justify'],
  overflow: ['visible', 'hidden', 'auto', 'scroll', 'clip'],
  'overflow-x': ['visible', 'hidden', 'auto', 'scroll', 'clip'],
  'overflow-y': ['visible', 'hidden', 'auto', 'scroll', 'clip'],
  'font-weight': ['400', '500', '600', '700', 'normal', 'bold'],
  'font-style': ['normal', 'italic'],
  'box-sizing': ['border-box', 'content-box'],
  visibility: ['visible', 'hidden'],
  cursor: ['auto', 'default', 'pointer', 'text', 'not-allowed'],
  'pointer-events': ['auto', 'none'],
  'white-space': ['normal', 'nowrap', 'pre', 'pre-wrap'],
  'text-transform': ['none', 'uppercase', 'lowercase', 'capitalize'],
  'text-decoration': ['none', 'underline', 'line-through']
};

const NUM_RE = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/i;

export function ValueHelpers({ prop, value, pageValues, onChange }) {
  const trimmed = String(value == null ? '' : value).trim();
  const verdict = classify(prop, trimmed);
  const propLower = String(prop || '').trim().toLowerCase();

  // 1. Numeric stepper + unit picker when the current value is a single number+unit
  const numMatch = trimmed.match(NUM_RE);
  const isNumber = !!numMatch;
  const numVal = isNumber ? parseFloat(numMatch[1]) : 0;
  const numUnit = isNumber ? (numMatch[2] || '') : '';
  const units = isNumber ? unitOptions(propLower, trimmed).map((option) => option.unit) : [];

  function stepNum(dir) {
    if (!isNumber) return;
    const step = stepFor(propLower, numUnit) || 1;
    const next = Math.round((numVal + dir * step) * 1000) / 1000;
    onChange(formatNumber(next) + numUnit);
  }

  function setUnit(nextUnit) {
    if (!isNumber) return;
    onChange(formatNumber(numVal) + nextUnit);
  }

  // 2. Colour picker when property or value is a colour
  const isColor = verdict.kind === 'color' || /(^|-)color$/.test(propLower);
  const parsedColor = isColor ? parseColor(trimmed) : null;
  const hexValue = parsedColor ? rgbToHex(parsedColor) : '#000000';

  // 3. Keyword chips for known enum properties
  const keywords = KEYWORD_MAP[propLower] || [];

  // 4. Deduplicated page values / suggestions (exclude exact current value? keep for selection feedback)
  const seen = new Set();
  const suggestions = [];
  for (const raw of pageValues || []) {
    const v = String(typeof raw === 'string' ? raw : (raw && raw.value) || '').trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    suggestions.push(v);
    if (suggestions.length >= 8) break;
  }

  return h('div', { class: 'inspector__helpers' },
    isNumber
      ? h('div', { class: 'inspector__helper-num', role: 'group', 'aria-label': 'Adjust number' },
          h('button', {
            class: 'inspector__helper-step',
            type: 'button',
            'aria-label': 'Decrease value',
            onClick: () => stepNum(-1)
          }, '−'),
          h('span', { class: 'inspector__helper-readout' }, formatNumber(numVal)),
          h('button', {
            class: 'inspector__helper-step',
            type: 'button',
            'aria-label': 'Increase value',
            onClick: () => stepNum(1)
          }, '+'),
          units && units.length > 1
            ? h('select', {
                class: 'inspector__helper-unit',
                value: numUnit,
                'aria-label': 'Unit',
                onChange: (e) => setUnit(e.currentTarget.value)
              }, units.map((u) => h('option', { key: u || 'unitless', value: u }, u || '—')))
            : (numUnit ? h('span', { class: 'inspector__helper-unit-static' }, numUnit) : null)
        )
      : null,

    isColor
      ? h('div', { class: 'inspector__helper-color' },
          h('label', { class: 'inspector__helper-color-pick' },
            h('span', {
              class: 'inspector__helper-swatch',
              style: { background: trimmed || 'transparent' },
              'aria-hidden': 'true'
            }),
            h('span', { class: 'inspector__helper-color-label' }, 'Pick colour'),
            h('input', {
              type: 'color',
              class: 'inspector__helper-color-input',
              value: hexValue,
              'aria-label': 'Choose colour',
              onInput: (e) => onChange(e.currentTarget.value)
            })
          )
        )
      : null,

    keywords.length > 0
      ? h('div', { class: 'inspector__helper-group' },
          h('span', { class: 'inspector__helper-label' }, 'Values'),
          h('div', { class: 'inspector__helper-chips' },
            keywords.map((kw) => h('button', {
              key: kw,
              type: 'button',
              class: 'inspector__helper-chip' + (trimmed === kw ? ' is-on' : ''),
              'aria-pressed': String(trimmed === kw),
              onClick: () => onChange(kw)
            }, kw))
          )
        )
      : null,

    suggestions.length > 0
      ? h('div', { class: 'inspector__helper-group' },
          h('span', { class: 'inspector__helper-label' }, 'Used on this page'),
          h('div', { class: 'inspector__helper-chips' },
            suggestions.map((sv) => {
              const svColor = isColor || (classify(propLower, sv) || {}).kind === 'color';
              return h('button', {
                key: sv,
                type: 'button',
                class: 'inspector__helper-chip' + (trimmed === sv ? ' is-on' : ''),
                'aria-pressed': String(trimmed === sv),
                onClick: () => onChange(sv)
              },
              svColor
                ? h('span', {
                    class: 'inspector__decl-swatch',
                    style: { background: sv },
                    'aria-hidden': 'true'
                  })
                : null,
              sv);
            })
          )
        )
      : null
  );
}
