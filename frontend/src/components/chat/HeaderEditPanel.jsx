// mouaif web — WYSIWYG chat header drag-and-drop hook & available-elements tray
//
// Long-pressing the chat header enters edit mode. Once in edit mode:
// - The real header bar stays live and interactive as a drag surface.
// - A compact tray panel appears directly below the header (without covering it)
//   holding hidden/available elements plus Reset and Done controls.
// - Dragging any element in the header or in the tray moves it directly between
//   the top row, the second row, and the tray (WYSIWYG).

import { h } from 'preact';
import { useState, useRef, useEffect, useCallback } from 'preact/hooks';
import {
  HEADER_ELEMENT_MAP,
  moveHeaderElement,
  isDefaultHeaderLayout,
  elementVariant,
  elementVariantLabel,
} from './headerLayout.js';
import { useBackClose } from '../../hooks/useBackClose.js';

export const HEADER_HOLD_MS = 400;
const HOLD_SLOP_PX = 8;

// Long-press detector for the chat header bar.
// Ignores normal taps and scrolls; fires `onTrigger` after HEADER_HOLD_MS.
export function useHeaderLongPress({ enabled, onTrigger }) {
  const holdRef = useRef(null);

  const clear = useCallback(() => {
    const h = holdRef.current;
    if (!h) return;
    clearTimeout(h.timer);
    window.removeEventListener('pointermove', h.onMove);
    window.removeEventListener('pointerup', h.onEnd);
    window.removeEventListener('pointercancel', h.onEnd);
    holdRef.current = null;
  }, []);

  useEffect(() => clear, [clear]);

  const onPointerDown = useCallback((e) => {
    if (!enabled) return;
    if (e.button && e.button !== 0) return;
    if (e.target && e.target.closest('.chat-view__back, input, textarea, select')) return;
    clear();
    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;
    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > HOLD_SLOP_PX) {
        clear();
      }
    };
    const onEnd = (ev) => {
      if (ev.pointerId !== pointerId) return;
      clear();
    };
    const timer = setTimeout(() => {
      clear();
      try { if (navigator.vibrate) navigator.vibrate(12); } catch {}
      onTrigger();
    }, HEADER_HOLD_MS);
    holdRef.current = { timer, onMove, onEnd };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }, [enabled, onTrigger, clear]);

  return { onPointerDown };
}

// Pointer-based WYSIWYG drag-and-drop across the live header rows and tray.
export function useHeaderWysiwygDrag({ active, layout, headerRef, trayRef, onChange }) {
  const [drag, setDrag] = useState(null);
  const dragRef = useRef(null);

  const computeDropTarget = useCallback((clientX, clientY, dragId) => {
    const meta = HEADER_ELEMENT_MAP[dragId];
    const zones = [];
    const head = headerRef.current;
    if (head) {
      const topRow = head.querySelector('[data-header-row="top"]');
      const modelRow = head.querySelector('[data-header-row="model"]');
      if (topRow) zones.push({ id: 'top', el: topRow });
      if (modelRow) zones.push({ id: 'model', el: modelRow });
    }
    if (trayRef.current && !(meta && meta.required)) {
      zones.push({ id: 'hidden', el: trayRef.current });
    }

    let matched = null;
    for (const z of zones) {
      const r = z.el.getBoundingClientRect();
      if (
        clientX >= r.left - 10 &&
        clientX <= r.right + 10 &&
        clientY >= r.top - 10 &&
        clientY <= r.bottom + 10
      ) {
        matched = z;
        break;
      }
    }
    if (!matched) return null;

    const list = layout[matched.id] || [];
    let targetIndex = list.length;
    const selector = matched.id === 'hidden' ? '[data-tray-el]' : '[data-header-el]';
    const nodes = Array.from(matched.el.querySelectorAll(selector));
    const byId = new Map();
    for (const node of nodes) {
      const elId = node.getAttribute(matched.id === 'hidden' ? 'data-tray-el' : 'data-header-el');
      if (elId) byId.set(elId, node);
    }

    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      if (id === dragId) continue;
      const node = byId.get(id);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      const sameRow = clientY >= r.top - 6 && clientY <= r.bottom + 6;
      if (clientY < r.top - 6 || (sameRow && clientX < r.left + r.width / 2)) {
        targetIndex = i;
        break;
      }
    }
    return { zone: matched.id, index: targetIndex };
  }, [layout, headerRef, trayRef]);

  useEffect(() => {
    if (!drag) return;
    const onMove = (e) => {
      const cur = dragRef.current;
      if (!cur || e.pointerId !== cur.pointerId) return;
      e.preventDefault();
      const target = computeDropTarget(e.clientX, e.clientY, cur.id);
      const next = { ...cur, x: e.clientX, y: e.clientY, target };
      dragRef.current = next;
      setDrag(next);
    };
    const onUp = (e) => {
      const cur = dragRef.current;
      if (!cur || e.pointerId !== cur.pointerId) return;
      dragRef.current = null;
      setDrag(null);
      if (cur.target) {
        onChange(moveHeaderElement(layout, cur.id, cur.target.zone, cur.target.index));
      }
    };
    const onCancel = () => {
      dragRef.current = null;
      setDrag(null);
    };
    const onTouchMove = (e) => {
      if (dragRef.current) e.preventDefault();
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.removeEventListener('touchmove', onTouchMove);
    };
  }, [drag !== null, computeDropTarget, layout, onChange]);

  useEffect(() => {
    if (!active && dragRef.current) {
      dragRef.current = null;
      setDrag(null);
    }
  }, [active]);

  const startDrag = useCallback((e, id, fromZone) => {
    if (!active) return;
    if (e.button && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const clone = el.cloneNode(true);
    clone.classList.remove('is-dragging', 'is-editable');
    clone.style.margin = '0';
    clone.style.pointerEvents = 'none';
    const next = {
      id,
      fromZone,
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
      width: rect.width,
      height: rect.height,
      clone,
      target: { zone: fromZone, index: (layout[fromZone] || []).indexOf(id) },
    };
    dragRef.current = next;
    setDrag(next);
  }, [active, layout]);

  return { drag, startDrag };
}

export function HeaderEditPanel({ open, layout, trayRef, drag, onStartDrag, onAdd, onCycleVariant, onChange, onReset, onClose }) {
  useBackClose(open, onClose);
  const ghostRef = useRef(null);

  useEffect(() => {
    const host = ghostRef.current;
    if (!host) return;
    host.innerHTML = '';
    if (drag && drag.clone) {
      host.appendChild(drag.clone);
    }
  }, [drag && drag.clone]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const hidden = layout.hidden || [];
  const isDefault = isDefaultHeaderLayout(layout);
  const isDropTray = drag && drag.target && drag.target.zone === 'hidden';
  const trayBlocked = drag && HEADER_ELEMENT_MAP[drag.id] && HEADER_ELEMENT_MAP[drag.id].required;

  return h('div', {
    class: 'chat-header-tray',
    role: 'region',
    'aria-label': 'Edit chat header bar',
  },
    h('div', { class: 'chat-header-tray__bar' },
      h('span', { class: 'chat-header-tray__hint' }, 'Drag an element, or tap ＋ to add it'),
      h('div', { class: 'chat-header-tray__actions' },
        h('button', {
          type: 'button',
          class: 'chat-header-tray__btn',
          disabled: isDefault,
          onClick: onReset,
        }, 'Reset'),
        h('button', {
          type: 'button',
          class: 'chat-header-tray__btn chat-header-tray__btn--done',
          onClick: onClose,
        }, 'Done')
      )
    ),
    h('div', {
      ref: trayRef,
      class: 'chat-header-tray__drop' +
        (isDropTray ? ' is-drop-target' : '') +
        (trayBlocked ? ' is-blocked' : ''),
      'data-header-tray': '1',
    },
      hidden.length === 0
        ? h('div', { class: 'chat-header-tray__empty' }, 'Drop an element here to remove it from the header')
        : hidden.map((id) => {
            const meta = HEADER_ELEMENT_MAP[id];
            if (!meta) return null;
            const isDragging = drag && drag.id === id;
            const variant = elementVariant(layout, id);
            const canCycle = Array.isArray(meta.variants) && meta.variants.length > 1;
            // A tray chip is a LABEL for the element, not the element itself:
            // its live content may be inert in the tray (an anchor, a button
            // with a chat-specific handler), so the chip names the element and
            // carries the two controls. Dragging the chip's label still moves
            // the element into the header.
            return h('div', {
              key: id,
              class: 'chat-header-tray__chip' + (isDragging ? ' is-dragging' : ''),
              'data-tray-el': id,
              title: meta.hint || meta.label,
              onPointerDown: (e) => onStartDrag(e, id, 'hidden'),
            },
              h('span', { class: 'chat-header-tray__grip', 'aria-hidden': 'true' }, '⋮⋮'),
              h('span', { class: 'chat-header-tray__label' }, meta.label),
              canCycle
                ? h('button', {
                    type: 'button',
                    class: 'chat-header-tray__variant',
                    onPointerDown: (e) => e.stopPropagation(),
                    onClick: (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onCycleVariant(id);
                    },
                    title: 'Switch this element’s shape',
                    'aria-label': 'Variant of ' + meta.label + ': ' + elementVariantLabel(id, variant) + '. Tap to change.'
                  }, elementVariantLabel(id, variant))
                : null,
              h('button', {
                type: 'button',
                class: 'chat-header-tray__add',
                onPointerDown: (e) => e.stopPropagation(),
                onClick: (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onAdd(id);
                },
                title: 'Add ' + meta.label + ' to the header',
                'aria-label': 'Add ' + meta.label + ' to the header'
              }, '＋')
            );
          })
    ),
    drag
      ? h('div', {
          ref: ghostRef,
          class: 'chat-header-editor__ghost',
          style: {
            left: (drag.x - drag.offsetX) + 'px',
            top: (drag.y - drag.offsetY) + 'px',
            width: drag.width + 'px',
            height: drag.height + 'px',
          },
          'aria-hidden': 'true',
        })
      : null
  );
}
