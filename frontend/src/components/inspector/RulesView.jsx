// RulesView — the Style (`rules`) and Computed views of the Inspector Styles
// panel. The Applied styles view, with the quick controls, is StylesPanel's own.
//
// Layout (mobile-first, 360–430 px):
//   1. Segmented switch: [ Rules ] [ Computed ]  (Rules is default)
//   2. Single filter bar searching property names and values
//   3. Rules tab:
//        - element.style (Inline) — always expanded by default, with checkboxes
//          to disable/re-enable declarations and a full-width "＋ Add property"
//          button inside it
//        - Matched author rules — expanded by default, with selector,
//          source location (`file.css:line`), `@media`, and overridden state
//        - Inherited groups — collapsed by default (auto-expand when filtering)
//        - Browser defaults (user-agent) — collapsed by default
//   4. Computed tab:
//        - Styled / All filter chips + paged computed list showing resolved
//          `property: value;` and its winning source; tapping opens the same
//          StyleEditSheet in "Override on this element" mode.
import { h, Fragment } from 'preact';
import { useState, useMemo, useEffect } from 'preact/hooks';
import { RuleBlock } from './RuleBlock.jsx';
import { Icon } from '../Icon.jsx';
import { ValueSwatch, ValueTokens } from './DeclarationRow.jsx';
import { ORIGIN_LABEL } from './matchedRules.js';
import { FILTERS, filterComputed, pageEnd, moreAfter, emptyMessage, statusLine } from './computedFilter.js';
import { sourceFor } from './styledProps.js';
import { isChanged } from './stylesOrder.js';
import { groupChanged } from './declaredGroups.js';
import { valueKind as valueKindOf } from './valueDisplay.js';

function matchesFilter(prop, value, q) {
  if (!q) return true;
  const p = String(prop || '').toLowerCase();
  const v = String(value || '').toLowerCase();
  return p.includes(q) || v.includes(q);
}

export function RulesView({
  editor,
  selectionKey,
  inlineDecls,      // grouped inline declarations + offDecls
  rulesData,        // { rules, counts, truncated } | null
  rulesBusy,
  changed,
  highlightedProp,
  computedRows,
  styledSourceMap,
  styledNameSet,
  onToggleInlineDecl,
  onEditInlineDecl,
  onOverrideDecl,
  onAddProperty,
  tab: tabProp,
  onTabChange,
  declaredRef,
  rulesRef,
  computedRef
}) {
  // The tab is controlled by the panel when it passes one: the section rail has to
  // be able to switch it, because only the mounted tab has a section node to scroll
  // to. Standalone (no `tab` prop) it keeps its own state as before.
  const [localTab, setLocalTab] = useState('rules');
  const tab = tabProp || localTab;
  const setTab = onTabChange || setLocalTab;
  const [query, setQuery] = useState('');
  const [openMap, setOpenMap] = useState({});
  const [inheritedOpen, setInheritedOpen] = useState({});
  const [uaOpen, setUaOpen] = useState(false);

  // Computed tab state
  const [computedFilter, setComputedFilter] = useState('styled');
  const [computedSteps, setComputedSteps] = useState(0);

  // Reset per-element collapse state when a new element is selected.
  useEffect(() => {
    setOpenMap({});
    setInheritedOpen({});
    setUaOpen(false);
    setComputedSteps(0);
  }, [selectionKey]);

  const q = query.trim().toLowerCase();
  const filtering = q.length > 0;

  // Partition matched rules into:
  //   - ownAuthor: directly matched non-inline, non-UA rules (expanded by default)
  //   - inheritedGroups: grouped by ancestor label (collapsed by default)
  //   - uaRules: browser default rules (collapsed by default)
  const { ownAuthor, inheritedGroups, uaRules } = useMemo(() => {
    const list = (rulesData && rulesData.rules) || [];
    const own = [];
    const inhMap = new Map();
    const ua = [];
    for (const r of list) {
      if (!r) continue;
      // element.style for the selected element is rendered from live inlineDecls
      if (r.origin === 'inline' && !r.inherited) continue;
      if (r.group === 'user-agent') {
        ua.push(r);
      } else if (r.inherited) {
        if (!inhMap.has(r.inherited)) inhMap.set(r.inherited, []);
        inhMap.get(r.inherited).push(r);
      } else {
        own.push(r);
      }
    }
    return {
      ownAuthor: own,
      inheritedGroups: Array.from(inhMap.entries()).map(([from, rules]) => ({ from, rules })),
      uaRules: ua
    };
  }, [rulesData]);

  // Both tabs share one card, so each tabpanel carries the ref the section rail
  // measures: the spy skips a section whose node is absent, which is exactly the
  // unmounted tab.
  const sectionRef = tab === 'computed' ? computedRef : rulesRef;

  // Inline declarations formatted for RuleBlock
  const filteredInline = useMemo(() => {
    const out = [];
    for (const row of inlineDecls || []) {
      if (!matchesFilter(row.prop, row.value, q)) continue;
      out.push({
        key: row.prop + ':' + (row.off ? 'off' : 'on'),
        name: row.prop,
        value: row.value,
        important: row.priority === 'important',
        disabled: !!row.off,
        changed: !row.off && groupChanged(row, changed),
        raw: row
      });
    }
    return out;
  }, [inlineDecls, q, changed]);

  function filterRuleProps(rule) {
    if (!filtering) return rule.props || [];
    // A search covers the longhands too: `padding-top` must find `padding: 12px`.
    return (rule.props || []).concat(rule.expanded || []).filter((p) => matchesFilter(p.name, p.value, q));
  }

  function isRuleOpen(id, defaultOpen) {
    if (filtering) return true;
    if (Object.prototype.hasOwnProperty.call(openMap, id)) return !!openMap[id];
    return defaultOpen;
  }

  function toggleRule(id, defaultOpen) {
    setOpenMap((prev) => ({
      ...prev,
      [id]: Object.prototype.hasOwnProperty.call(prev, id) ? !prev[id] : !defaultOpen
    }));
  }

  // Computed tab filtering & paging
  const computedVisible = useMemo(() => {
    const setNames = new Set((inlineDecls || []).filter((r) => !r.off).map((r) => r.prop));
    const changedNames = new Set(changed || []);
    return filterComputed(computedRows || [], {
      query,
      filter: computedFilter,
      setNames,
      changedNames,
      styledNames: styledNameSet
    });
  }, [computedRows, query, computedFilter, inlineDecls, changed, styledNameSet]);

  const computedPageLimit = pageEnd(computedVisible, computedSteps);
  const computedPage = computedVisible.slice(0, computedPageLimit);
  const computedMore = moreAfter(computedVisible, computedSteps);

  // Filtered rule lists for Rules tab
  const visibleOwnAuthor = useMemo(() => {
    if (!filtering) return ownAuthor;
    return ownAuthor.filter((r) => filterRuleProps(r).length > 0);
  }, [ownAuthor, filtering, q]);

  const visibleInherited = useMemo(() => {
    if (!filtering) return inheritedGroups;
    return inheritedGroups
      .map((g) => ({
        from: g.from,
        rules: g.rules.filter((r) => filterRuleProps(r).length > 0)
      }))
      .filter((g) => g.rules.length > 0);
  }, [inheritedGroups, filtering, q]);

  const visibleUa = useMemo(() => {
    if (!filtering) return uaRules;
    return uaRules.filter((r) => filterRuleProps(r).length > 0);
  }, [uaRules, filtering, q]);

  const anyRuleMatch = filteredInline.length > 0
    || visibleOwnAuthor.length > 0
    || visibleInherited.length > 0
    || visibleUa.length > 0;

  return h('div', { class: 'inspector__cascade' },
    // 1. Segmented switch: Rules | Computed
    !tabProp && h('div', { class: 'inspector__seg', role: 'tablist', 'aria-label': 'Style view' },
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(tab === 'rules'),
        class: 'inspector__seg-btn' + (tab === 'rules' ? ' is-on' : ''),
        onClick: () => setTab('rules')
      }, 'Rules'),
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(tab === 'computed'),
        class: 'inspector__seg-btn' + (tab === 'computed' ? ' is-on' : ''),
        onClick: () => setTab('computed')
      }, 'Computed')
    ),

    // 2. Single filter bar
    h('div', { class: 'inspector__filter-bar' },
      h('input', {
        class: 'input inspector__filter-input',
        type: 'search',
        value: query,
        placeholder: 'Filter properties or values…',
        'aria-label': 'Filter properties or values',
        autocapitalize: 'off',
        autocorrect: 'off',
        spellcheck: false,
        onInput: (e) => { setQuery(e.currentTarget.value); setComputedSteps(0); }
      }),
      query
        ? h('button', {
            type: 'button',
            class: 'inspector__filter-clear',
            'aria-label': 'Clear filter',
            onClick: () => { setQuery(''); setComputedSteps(0); }
          }, h(Icon, { name: 'close', size: 16 }))
        : null
    ),

    // 3. Rules tab
    tab === 'rules'
    ? h('div', { class: 'inspector__rules-panel', role: 'tabpanel', 'aria-label': 'CSS rules', ref: sectionRef },
          // element.style — always first, expanded by default
          (!filtering || filteredInline.length > 0)
            ? h(RuleBlock, {
                selector: 'element.style',
                originLabel: 'Inline',
                open: isRuleOpen('inline', true),
                onToggleOpen: () => toggleRule('inline', true),
                key: selectionKey,
                editor,
                declarations: filteredInline,
                editable: true,
                highlightedProp,
                onToggleDecl: (decl, on) => onToggleInlineDecl && onToggleInlineDecl(decl.raw, on),
                onSelectDecl: (decl) => onEditInlineDecl && onEditInlineDecl(decl.raw),
                footer: h('button', {
                  type: 'button',
                  class: 'inspector__add-prop-btn',
                  'aria-haspopup': 'dialog',
                  onClick: onAddProperty
                }, 'Browse properties')
              })
            : null,

          // Matched author rules — expanded by default
          rulesBusy && !rulesData
            ? h('p', { class: 'inspector__rules-status', role: 'status' }, 'Loading matched rules…')
            : null,

          visibleOwnAuthor.map((rule) => {
          const decls = filterRuleProps(rule);
          return h(RuleBlock, {
          editor,
          key: selectionKey + ':' + rule.id,
              selector: rule.selector,
              source: rule.source,
              media: rule.media,
              originLabel: ORIGIN_LABEL[rule.origin] || '',
              open: isRuleOpen(rule.id, true),
              onToggleOpen: () => toggleRule(rule.id, true),
              declarations: decls,
              expanded: filtering ? null : rule.expanded,
              editable: false,
              more: filtering ? 0 : rule.more,
              onSelectDecl: (decl) => onOverrideDecl && onOverrideDecl({
                prop: decl.name,
                value: decl.value,
                originSelector: rule.selector,
                originValue: decl.value
              })
            });
          }),

          // Inherited groups — collapsed by default, auto-open while filtering
          visibleInherited.map((group) => {
            const isOpen = filtering || !!inheritedOpen[group.from];
            const count = group.rules.length;
            return h('div', { key: 'inh-' + group.from, class: 'inspector__rule-group' },
              h('button', {
                type: 'button',
                class: 'inspector__rule-group-head',
                'aria-expanded': String(isOpen),
                onClick: () => setInheritedOpen((prev) => ({ ...prev, [group.from]: !prev[group.from] }))
              },
              h('span', { class: 'inspector__rule-caret' + (isOpen ? ' is-open' : ''), 'aria-hidden': 'true' }, h(Icon, { name: 'chevron-down', size: 14 })),
              h('span', { class: 'inspector__rule-group-title' }, 'Inherited from ' + group.from),
              h('span', { class: 'inspector__rule-group-count' }, count + (count === 1 ? ' rule' : ' rules'))),
              isOpen
                ? h('div', { class: 'inspector__rule-group-body' },
                    group.rules.map((rule) => {
                      const decls = filterRuleProps(rule);
                      return h(RuleBlock, {
                        key: rule.id,
                        selector: rule.selector,
                        source: rule.source,
                        media: rule.media,
                        originLabel: ORIGIN_LABEL[rule.origin] || '',
                        open: isRuleOpen(rule.id, true),
                        onToggleOpen: () => toggleRule(rule.id, true),
                        declarations: decls,
                        expanded: filtering ? null : rule.expanded,
                        editable: false,
                        more: filtering ? 0 : rule.more,
                        onSelectDecl: (decl) => onOverrideDecl && onOverrideDecl({
                          prop: decl.name,
                          value: decl.value,
                          originSelector: rule.selector + ' (inherited from ' + group.from + ')',
                          originValue: decl.value
                        })
                      });
                    })
                  )
                : null
            );
          }),

          // Browser defaults (user-agent) — collapsed by default
          visibleUa.length > 0
            ? h('div', { class: 'inspector__rule-group' },
                h('button', {
                  type: 'button',
                  class: 'inspector__rule-group-head',
                  'aria-expanded': String(filtering || uaOpen),
                  onClick: () => setUaOpen((o) => !o)
                },
                h('span', { class: 'inspector__rule-caret' + ((filtering || uaOpen) ? ' is-open' : ''), 'aria-hidden': 'true' }, h(Icon, { name: 'chevron-down', size: 14 })),
                h('span', { class: 'inspector__rule-group-title' }, 'Browser defaults'),
                h('span', { class: 'inspector__rule-group-count' }, visibleUa.length + (visibleUa.length === 1 ? ' rule' : ' rules'))),
                (filtering || uaOpen)
                  ? h('div', { class: 'inspector__rule-group-body' },
                      visibleUa.map((rule) => {
                        const decls = filterRuleProps(rule);
                        return h(RuleBlock, {
                          key: rule.id,
                          selector: rule.selector,
                          source: rule.source,
                          media: rule.media,
                          originLabel: 'browser',
                          open: isRuleOpen(rule.id, true),
                          onToggleOpen: () => toggleRule(rule.id, true),
                          declarations: decls,
                          expanded: filtering ? null : rule.expanded,
                          editable: false,
                          more: filtering ? 0 : rule.more,
                          onSelectDecl: (decl) => onOverrideDecl && onOverrideDecl({
                            prop: decl.name,
                            value: decl.value,
                            originSelector: rule.selector + ' (browser default)',
                            originValue: decl.value
                          })
                        });
                      })
                    )
                  : null
              )
            : null,

          filtering && !anyRuleMatch
            ? h('p', { class: 'inspector__rules-status', role: 'status' }, 'No rules match “' + query + '”.')
            : null
        )

      // 4. Computed tab
      : h('div', { class: 'inspector__computed-panel', role: 'tabpanel', 'aria-label': 'Computed styles', ref: sectionRef },
          h('div', { class: 'inspector__computed-toolbar' },
            h('div', { class: 'inspector__computed-filters', role: 'group', 'aria-label': 'Filter computed properties' },
              FILTERS.map((f) => h('button', {
                key: f.id,
                type: 'button',
                class: 'inspector__computed-filter' + (computedFilter === f.id ? ' is-on' : ''),
                'aria-pressed': String(computedFilter === f.id),
                onClick: () => { setComputedFilter(f.id); setComputedSteps(0); }
              }, f.label))
            ),
            h('span', { class: 'inspector__computed-count' }, computedVisible.length + '/' + (computedRows || []).length)
          ),
          h('p', { class: 'inspector__computed-status', role: 'status' },
            statusLine({
              filter: computedFilter,
              shown: computedVisible.length,
              total: (computedRows || []).length,
              query
            })
          ),
          computedVisible.length > 0
            ? h(Fragment, null,
                h('ul', { class: 'inspector__rule-list inspector__computed-list' },
                  computedPage.map((row) => {
                    const changedRow = isChanged(changed, row.prop);
                    const src = sourceFor(styledSourceMap, row.prop);
                    const srcLabel = changedRow ? 'changed here' : (src ? src.label : 'browser default');
                    return h('li', {
                      key: row.prop,
                      class: 'inspector__decl-row' + (changedRow ? ' is-changed' : '')
                    },
                    h('button', {
                      type: 'button',
                      class: 'inspector__decl-main',
                      'aria-label': 'Override ' + row.prop + ': ' + row.value + ', from ' + srcLabel,
                      onClick: () => onOverrideDecl && onOverrideDecl({
                        prop: row.prop,
                        value: row.value,
                        originSelector: srcLabel,
                        originValue: row.value
                      })
                    },
                    h('span', { class: 'inspector__decl-code' },
                      h('span', { class: 'inspector__decl-prop' }, row.prop),
                      h('span', { class: 'inspector__decl-colon', 'aria-hidden': 'true' }, ': '),
                      h(ValueSwatch, { prop: row.prop, value: row.value }),
                      h(ValueTokens, { value: row.value, kind: valueKindOf(row.prop, row.value) }),
                      h('span', { class: 'inspector__decl-semi', 'aria-hidden': 'true' }, ';')
                    ),
                    h('span', { class: 'inspector__decl-note' }, srcLabel)),
                    h('span', { class: 'inspector__decl-chev', 'aria-hidden': 'true' }, h(Icon, { name: 'pencil', size: 14 })));
                  })
                ),
                computedMore > 0
                  ? h('button', {
                      type: 'button',
                      class: 'inspector__computed-more',
                      onClick: () => setComputedSteps(computedSteps + 1)
                    }, 'Show ' + computedMore + ' more of ' + computedVisible.length)
                  : (computedSteps > 0
                      ? h('button', {
                          type: 'button',
                          class: 'inspector__computed-more',
                          onClick: () => setComputedSteps(0)
                        }, 'Collapse to first ' + computedPageLimit)
                      : null)
              )
            : h('p', { class: 'inspector__rules-status', role: 'status' },
                emptyMessage({ query, filter: computedFilter }))
        )
  );
}
