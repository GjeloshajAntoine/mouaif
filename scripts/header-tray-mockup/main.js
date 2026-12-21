// Browser harness for the chat header's long-press panel (tray) and the
// elements it can add. Harness only, not a second chat implementation: it
// mounts the PRODUCTION HeaderEditPanel component and the production
// stylesheets in a throwaway headless Chrome. It never starts mouaif and never
// touches a real chat, provider, or settings store.
//
// What it renders:
//   * the real chat header rows (`.chat-view__head`) built from
//     headerLayout.js + chat-view.css, so the added elements are measured in
//     the layout they actually ship in;
//   * the real HeaderEditPanel below them, with the real ＋ / variant buttons;
//   * header slots stubbed per element id (the panel is a label for each
//     element now, so its markup does not depend on slot content).
//
// The chat element slots themselves (their data and actions) are covered by
// the app; this page checks the panel and the header layout at phone width.
import { h } from 'preact';
import { render } from 'preact';
import {
  HeaderEditPanel, useHeaderWysiwygDrag
} from '../../frontend/src/components/chat/HeaderEditPanel.jsx';
import { useRef, useState } from 'preact/hooks';
import {
  HEADER_ELEMENT_MAP, normalizeHeaderLayout, DEFAULT_HEADER_LAYOUT,
  moveHeaderElement, nextElementVariant, elementVariant, elementVariantLabel,
  saveHeaderLayout, resetHeaderLayout
} from '../../frontend/src/components/chat/headerLayout.js';

// ---- fixture data the slots would read from a real chat -------------------
const chat = { trace: false, workingDir: '' };

function slotContent(id, layout) {
  const variant = elementVariant(layout, id);
  if (id === 'title') {
    return h('div', { class: 'chat-view__title-stack' },
      h('button', { class: 'chat-view__chat-switcher-trigger', type: 'button' },
        h('div', { class: 'chat-view__chat-switcher-title' },
          h('div', { class: 'chat-view__name' }, 'Header elements review'),
          h('div', { class: 'chat-view__meta' }, chat.trace ? 'trace on' : ''))));
  }
  if (id === 'usage') return h('div', { class: 'chat-view__usage-summary' },
    h('span', null, h('span', { class: 'chat-view__usage-summary-label' }, 'Context'),
      h('span', { class: 'chat-view__usage-summary-value' }, '12k')),
    h('span', null, h('span', { class: 'chat-view__usage-summary-label' }, 'Total'),
      h('span', { class: 'chat-view__usage-summary-value' }, '$0.04')));
  if (id === 'model') return h('div', { class: 'chat-view__model-slot' },
    h('div', { class: 'mp mp--chat' }, h('button', { class: 'mp__trigger', type: 'button' },
      h('span', { class: 'mp__stack' }, h('span', { class: 'mp__id' }, 'gpt-5-codex')))));
  if (id === 'thinking') return h('div', { class: 'chat-view__thinking-slot' },
    h('select', { class: 'input chat-view__thinking-select', 'aria-label': 'Thinking level' },
      h('option', null, 'Low')));
  if (id === 'settings') return h('span', { class: 'glyph-btn chat-view__iconbtn' }, '⚙');
  if (id === 'tools') return h('span', { class: 'tool-popup__trigger' }, '🔧');
  if (id === 'trace') {
    return h('button', {
      type: 'button',
      class: 'chat-view__headbtn chat-view__headbtn--trace' + (chat.trace ? ' is-on' : '')
        + (variant === 'icon' ? ' chat-view__headbtn--icon' : '')
    },
      h('span', { class: 'chat-view__headbtn-dot', 'aria-hidden': 'true' }),
      variant === 'label'
        ? h('span', { class: 'chat-view__headbtn-text' }, chat.trace ? 'trace on' : 'trace off')
        : null);
  }
  return null;
}

function Harness() {
  const [layout, setLayout] = useState(() => normalizeHeaderLayout(DEFAULT_HEADER_LAYOUT));
  const [editOpen, setEditOpen] = useState(true);
  const headerRef = useRef(null);
  const trayRef = useRef(null);
  const onChange = (next) => setLayout(saveHeaderLayout(next));
  const drag = useHeaderWysiwygDrag({
    active: editOpen, layout, headerRef, trayRef, onChange
  });
  const headerSlots = Object.fromEntries(
    ['title', 'usage', 'model', 'thinking', 'settings', 'tools', 'trace']
      .map((id) => [id, slotContent(id, layout)])
  );

  const renderHeaderSlot = (id, zone) => {
    const content = headerSlots[id];
    if (!content) return null;
    const variant = elementVariant(layout, id);
    return h('div', {
      key: id + '-' + variant,
      class: 'chat-view__head-slot chat-view__head-slot--' + id + ' is-editable',
      'data-header-el': id,
      'data-header-variant': variant || undefined,
      onPointerDown: (e) => drag.startDrag(e, id, zone),
      onClickCapture: (e) => { e.preventDefault(); e.stopPropagation(); }
    }, content);
  };

  // Mirror the production pairing (Chat.jsx renderTopRowItems) so the shot and
  // the geometry assertions measure the real layout, not a looser one.
  const topItems = () => {
    const out = [];
    const ids = layout.top;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const next = ids[i + 1];
      if (layout.stacks.title && id === 'title' && next === 'usage') {
        out.push(h('div', { key: 'col-title-usage', class: 'chat-view__head-col chat-view__head-col--title' },
          renderHeaderSlot('title', 'top'), renderHeaderSlot('usage', 'top')));
        i++;
        continue;
      }
      const stackedIcons = layout.stacks.icons &&
        ((id === 'settings' && next === 'tools') || (id === 'tools' && next === 'settings'));
      if (stackedIcons) {
        out.push(h('div', { key: 'col-icons', class: 'chat-view__head-col chat-view__head-icons' },
          renderHeaderSlot(id, 'top'), renderHeaderSlot(next, 'top')));
        i++;
        continue;
      }
      out.push(renderHeaderSlot(id, 'top'));
    }
    return out;
  };

  const hasSeparatedLayout = layout.top.join(',') === 'title,usage,settings,tools' &&
    layout.model.join(',') === 'model,thinking' &&
    !layout.stacks.title && !layout.stacks.icons;

  return h('section', { class: 'chat-view' },
    h('div', { ref: headerRef, class: 'chat-view__head' +
    (hasSeparatedLayout ? ' has-separated-layout' : '') + (editOpen ? ' is-editing' : '') },
      h('div', { class: 'chat-view__head-row chat-view__head-row--top', 'data-header-row': 'top' },
        h('button', { class: 'chat-view__back', type: 'button', 'aria-label': 'Back' }, '←'),
        topItems()
      ),
      h('div', { class: 'chat-view__model-row chat-view__head-row chat-view__head-row--model', 'data-header-row': 'model' },
        layout.model.length
          ? layout.model.map((id) => renderHeaderSlot(id, 'model'))
          : h('div', { class: 'chat-view__head-row-empty' }, 'Drop here for second row'))
    ),
    h(HeaderEditPanel, {
      open: editOpen,
      layout,
      headerSlots,
      trayRef,
      drag: drag.drag,
      onStartDrag: drag.startDrag,
      onAdd: (id) => {
        const meta = HEADER_ELEMENT_MAP[id];
        onChange(moveHeaderElement(layout, id, meta.defaultRow === 'model' ? 'model' : 'top'));
      },
      onCycleVariant: (id) => onChange(nextElementVariant(layout, id)),
      onChange,
      onReset: () => setLayout(resetHeaderLayout()),
      onClose: () => setEditOpen(false)
    }))
  ;
}

render(h(Harness), document.getElementById('root'));

// Expose the pure layout helpers for the assertions that need them.
window.__headerLayout = { elementVariant, elementVariantLabel };
