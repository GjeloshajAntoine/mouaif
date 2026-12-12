// RuleBlock — one CSS rule (element.style, matched author rule, inherited rule,
// or browser-default rule) with a tappable header and its declarations.
import { h } from 'preact';
import { DeclarationRow } from './DeclarationRow.jsx';

export function RuleBlock({
  selector,
  source,
  media,
  originLabel,
  open,
  onToggleOpen,
  declarations,
  editable,
  more,
  highlightedProp,
  onToggleDecl,
  onSelectDecl,
  footer
}) {
  const count = declarations ? declarations.length : 0;

  return h('section', { class: 'inspector__rule-block' + (open ? ' is-open' : '') },
    h('button', {
      class: 'inspector__rule-head',
      type: 'button',
      'aria-expanded': String(!!open),
      onClick: onToggleOpen
    },
    h('span', { class: 'inspector__rule-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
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
          count > 0
            ? h('ul', { class: 'inspector__rule-list' },
                declarations.map((decl) => h(DeclarationRow, {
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
                  onSelect: () => onSelectDecl && onSelectDecl(decl)
                }))
              )
            : (editable
                ? h('p', { class: 'inspector__rule-empty' }, 'No inline declarations yet.')
                : null),
          more > 0
            ? h('p', { class: 'inspector__rule-more' }, '+' + more + ' more declaration' + (more === 1 ? '' : 's'))
            : null,
          footer || null
        )
      : null
  );
}
