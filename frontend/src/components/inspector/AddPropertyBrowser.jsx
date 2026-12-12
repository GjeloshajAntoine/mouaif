// AddPropertyBrowser — Step 1 of the Add-property flow inside StyleEditSheet.
//
// Searchable, lightweight property picker:
//   - Frequently used properties with their current computed value as context
//   - Full alphabetical CSS property list
//   - Custom property (`--foo`) support when typed into the search field
// Selecting a property never writes to the element; it advances to Step 2
// (Value editor) inside StyleEditSheet.
import { h } from 'preact';
import { useState, useMemo } from 'preact/hooks';
import { ValueSwatch } from './DeclarationRow.jsx';

const FREQUENT_PROPS = [
  'display',
  'padding',
  'margin',
  'color',
  'background-color',
  'font-size',
  'font-weight',
  'gap',
  'width',
  'height',
  'border-radius',
  'border',
  'opacity',
  'position',
  'flex-direction',
  'justify-content',
  'align-items'
];

export function AddPropertyBrowser({
  suggestions,
  computedMap,
  inlineMap,
  onPick
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();

  const allProps = useMemo(() => {
    const set = new Set(FREQUENT_PROPS);
    for (const p of suggestions || []) {
      if (p) set.add(String(p).toLowerCase());
    }
    if (computedMap) {
      for (const k of computedMap.keys()) {
        if (!k.startsWith('-webkit-') && !k.startsWith('-moz-')) set.add(k);
      }
    }
    return Array.from(set).sort();
  }, [suggestions, computedMap]);

  const filtered = useMemo(() => {
    if (!trimmed) return allProps;
    return allProps.filter((p) => p.includes(trimmed));
  }, [allProps, trimmed]);

  const isCustomProp = trimmed.startsWith('--') && trimmed.length > 2 && !filtered.includes(trimmed);
  const canUseRaw = trimmed.length > 0 && /^[a-z-][a-z0-9-]*$/i.test(trimmed) && !filtered.includes(trimmed);

  function renderRow(prop) {
    const inlineVal = inlineMap && inlineMap.get(prop);
    const computedVal = computedMap && computedMap.get(prop);
    const preview = inlineVal != null ? inlineVal : computedVal;
    const isInline = inlineVal != null;
    return h('li', { key: prop, class: 'inspector__addprop-item' },
      h('button', {
        type: 'button',
        class: 'inspector__addprop-btn',
        onClick: () => onPick(prop, isInline ? inlineVal : (computedVal || ''), isInline)
      },
      h('span', { class: 'inspector__addprop-name' }, prop),
      h('span', { class: 'inspector__addprop-ctx' },
        isInline ? h('span', { class: 'inspector__addprop-badge' }, 'inline') : null,
        preview ? h(ValueSwatch, { prop, value: preview }) : null,
        preview ? h('span', { class: 'inspector__addprop-val' }, preview) : null
      ),
      h('span', { class: 'inspector__decl-chev', 'aria-hidden': 'true' }, '›'))
    );
  }

  return h('div', { class: 'inspector__addprop' },
    h('div', { class: 'inspector__addprop-searchwrap' },
      h('input', {
        class: 'input inspector__addprop-search',
        type: 'search',
        value: query,
        placeholder: 'Search CSS properties or --custom…',
        'aria-label': 'Search CSS properties',
        autocapitalize: 'off',
        autocorrect: 'off',
        spellcheck: false,
        autoFocus: true,
        onInput: (e) => setQuery(e.currentTarget.value)
      }),
      query
        ? h('button', {
            type: 'button',
            class: 'inspector__addprop-clear',
            'aria-label': 'Clear search',
            onClick: () => setQuery('')
          }, '✕')
        : null
    ),

    (isCustomProp || canUseRaw)
      ? h('div', { class: 'inspector__addprop-section' },
          h('p', { class: 'inspector__addprop-h' }, isCustomProp ? 'Custom property' : 'Use typed property'),
          h('ul', { class: 'inspector__addprop-list' }, renderRow(trimmed))
        )
      : null,

    !trimmed
      ? h('div', { class: 'inspector__addprop-section' },
          h('p', { class: 'inspector__addprop-h' }, 'Frequently used'),
          h('ul', { class: 'inspector__addprop-list' }, FREQUENT_PROPS.map(renderRow))
        )
      : null,

    h('div', { class: 'inspector__addprop-section' },
      h('p', { class: 'inspector__addprop-h' }, trimmed ? 'Matches (' + filtered.length + ')' : 'All properties'),
      filtered.length > 0
        ? h('ul', { class: 'inspector__addprop-list' }, filtered.slice(0, 120).map(renderRow))
        : h('p', { class: 'inspector__addprop-empty' }, 'No matching CSS property.')
    )
  );
}
