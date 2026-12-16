import { h } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useLiveDeclaration } from './useLiveDeclaration.js';
import { keywordsFor } from './valueKinds.js';
import { ValueHelpers } from './ValueHelpers.jsx';
import './ruleEditor.css';

export function RuleEditor({ decl, override, computedMap, inlineMap, pageValues, onApply, onClose, onMore }) {
  const [name, setName] = useState(decl?.name || '');
  const [value, setValue] = useState(decl?.value || '');
  const [important, setImportant] = useState(!!decl?.important);
  const [property, setProperty] = useState(!decl);
  const [visual, setVisual] = useState(false);
  const live = useLiveDeclaration(onApply, name);
  const field = useRef(null);
  const input = useRef(null);
  useLayoutEffect(() => {
    const el = decl ? input.current : field.current;
    el.focus({ preventScroll: true });
    el.select();
    el.closest('fieldset')?.scrollIntoView({ block: 'nearest' });
  }, []);

  const prop = name.trim();
  const used = prop ? pageValues(prop) : [];
  const query = (property ? prop : value === decl?.value ? '' : value.trim()).toLowerCase();
  const candidates = property
    ? ['display', 'color', 'padding', 'margin', 'background', 'border', 'gap', 'width', 'height', 'font-size', ...inlineMap.keys(), ...computedMap.keys()]
    : [inlineMap.get(prop), ...used, computedMap.get(prop), ...keywordsFor(prop),
        ...['0', '8px', '16px', '1rem', '100%', 'auto', 'transparent', 'currentColor', 'red', 'white', 'black'].filter(v => CSS.supports(prop, v))];
  const choices = [...new Set(candidates)].filter(v => v && v.toLowerCase().includes(query))
    .sort((a, b) => Number(b.toLowerCase().startsWith(query)) - Number(a.toLowerCase().startsWith(query))).slice(0, 12);

  function change(next) {
    setValue(next);
    live.change(prop, next, important);
  }
  function pick(next) {
    if (property) {
      setName(next);
      setProperty(false);
      input.current.focus();
    } else change(next);
  }
  function back() {
    live.flush();
    onClose();
  }
  const attrs = { autoComplete: 'off', autoCapitalize: 'none', spellcheck: false };
  return h('fieldset', { class: 'rule-editor', onKeyDown: e => {
    if (e.isComposing) return;
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    if (e.target === field.current && ['Enter', ':'].includes(e.key)) {
      e.preventDefault();
      pick(prop.startsWith('--') || CSS.supports(prop, 'initial') ? prop : choices[0] || prop);
    } else if (e.target === input.current && e.key === 'Enter') {
      e.preventDefault();
      if (!live.error) back();
    }
  } },
  h('div', { class: 'rule-editor-scope' }, override ? 'Inline override · this element only' : 'Inline style · this element only'),
  h('div', { class: 'rule-editor-line' },
  decl ? h('code', { title: prop }, prop) : h('input', { ...attrs, ref: field, placeholder: 'property', 'aria-label': 'CSS property', value: name,
    onFocus: () => setProperty(true), onInput: e => { setName(e.currentTarget.value); setValue(''); } }),
  h('input', { ...attrs, ref: input, placeholder: 'value', 'aria-label': 'CSS value', value,
    onFocus: () => setProperty(false), onBlur: live.flush, onInput: e => change(e.currentTarget.value) })),
  h('div', { class: 'rule-editor-buttons' },
    h('button', { type: 'button', disabled: !prop, 'aria-expanded': visual && !property,
      onClick: () => { setProperty(false); setVisual(property || !visual); } }, important ? 'Tools !' : 'Tools'),
    h('button', { type: 'button', onClick: back }, '‹ Back')),
  (property || (prop && !visual)) && choices.length > 0 && h('div', { class: 'rule-editor-options' },
    choices.map(v => h('button', { type: 'button', key: v, onClick: () => pick(v) }, v))),
  visual && prop && !property && h('div', { class: 'rule-editor-actions' },
    decl && h('button', { type: 'button', onClick: onMore, disabled: value !== decl.value || important !== !!decl.important }, override ? 'Override…' : 'More…'),
    h('label', null, h('input', { type: 'checkbox', checked: important, onChange: () => { setImportant(!important); live.change(prop, value, !important, 0); } }), ' !important')),
  visual && prop && !property && h(ValueHelpers, { prop, value, pageValues: used, onChange: change }),
  live.error && h('span', { role: 'alert' }, live.error));
}
