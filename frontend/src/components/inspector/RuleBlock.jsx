// RuleBlock — one CSS rule (element.style, matched author rule, inherited rule,
// or browser-default rule) with a tappable header and its declarations.
import { h } from 'preact';
import { useState } from 'preact/hooks';
import { RuleEditor } from './RuleEditor.jsx';
import { DeclarationRow } from './DeclarationRow.jsx';
import { Icon } from '../Icon.jsx';

export function RuleBlock({
  selector,
  editor,
  source,
  media,
  originLabel,
  open,
  onToggleOpen,
  declarations,
  expanded,
  editable,
  more,
  highlightedProp,
  onToggleDecl,
  onSelectDecl,
  footer
}) {
  const [active, setActive] = useState(null);
  const [showExpanded, setShowExpanded] = useState(false);
  const longhands = expanded || [];
  const lost = longhands.filter((d) => d.overridden).length;
  const count = declarations ? declarations.length : 0;
  const listed = showExpanded ? (declarations || []).concat(longhands) : (declarations || []);
  const draft = active && listed.find((d) => d.name === active && !d.disabled);
  function renderEditor(decl) {
    return h(RuleEditor, {
      ...editor, key: decl?.name || 'add', decl, override: !editable,
      onClose: () => setActive(null),
      onMore: () => { setActive(null); onSelectDecl(decl); }
    });
  }

  return h('section', { class: 'inspector__rule-block' + (open ? ' is-open' : '') },
    h('button', {
      class: 'inspector__rule-head',
      type: 'button',
      'aria-expanded': String(!!open),
      onClick: onToggleOpen
    },
    h('span', { class: 'inspector__rule-caret' + (open ? ' is-open' : ''), 'aria-hidden': 'true' }, h(Icon, { name: 'chevron-down', size: 14 })),
    h('span', { class: 'inspector__rule-ident' },
      h('span', { class: 'inspector__rule-sel' }, selector),
      (source || media)
        ? h('span', { class: 'inspector__rule-meta' },
            source ? h('span', { class: 'inspector__rule-src' }, source) : null,
            media ? h('span', { class: 'inspector__rule-media' }, '@media ' + media) : null
          )
        : null
    ),
    originLabel
      ? h('span', { class: 'inspector__rule-origin' }, originLabel)
      : (!open && count > 0
          ? h('span', { class: 'inspector__rule-count' }, String(count))
          : null)
    ),
    open
      ? h('div', { class: 'inspector__rule-body' },
          listed.length > 0
            ? h('ul', { class: 'inspector__rule-list' },
                listed.map((decl) => decl === draft
                ? h('li', { key: 'editor' }, renderEditor(decl))
                : h(DeclarationRow, {
                  key: decl.key || (decl.name + ':' + (decl.disabled ? 'off' : 'on')),
                  prop: decl.name,
                  value: decl.value,
                  important: decl.important,
                  disabled: decl.disabled,
                  overridden: decl.overridden,
                  overriddenBy: decl.overriddenBy,
                  changed: decl.changed,
                  editable: !!editable,
                  highlighted: highlightedProp && highlightedProp === decl.name && !decl.disabled,
                  onToggle: editable && onToggleDecl ? (on) => onToggleDecl(decl, on) : null,
                  onSelect: () => editor ? setActive(decl.name) : onSelectDecl && onSelectDecl(decl)
                }))
              )
            : null,
          longhands.length > 0
            ? h('button', {
              class: 'inspector__rule-longhands',
              type: 'button',
              'aria-expanded': String(showExpanded),
              onClick: () => setShowExpanded(!showExpanded)
            }, (showExpanded ? 'Hide ' : 'Show ') + longhands.length + (longhands.length === 1 ? ' longhand' : ' longhands')
              + (lost ? ' · ' + lost + ' overridden' : ''))
            : null,
          more > 0
            ? h('p', { class: 'inspector__rule-more' }, '+' + more + ' more declaration' + (more === 1 ? '' : 's'))
            : null,
          editable && editor && !draft && active === '+' ? renderEditor(null) : null,
          !active && ((editable && editor) || footer)
            ? h('div', { class: 'inspector__rule-actions' },
                editable && editor
                  ? h('button', {
                    class: 'inspector__add-prop-btn', type: 'button', onClick: () => setActive('+')
                  }, '+ Add property')
                  : null,
                footer || null)
            : null
        )
      : null
  );
}
