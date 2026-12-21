// mouaif web — WYSIWYG chat header drag-and-drop hook & available-elements tray
//
// Long-pressing the chat header enters edit mode. Once in edit mode:
// - The real header bar stays live and interactive as a drag surface.
// - A compact tray panel appears directly below the header (without covering it)
//   holding hidden/available elements plus Reset and Done controls.
// - Dragging any element in the header or in the tray moves it directly between
//   the top row, the second row, and the tray (WYSIWYG).

import { h } from 'preact';
import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'preact/hooks';
import {
  HEADER_ELEMENT_MAP,
  availableHeaderStacks,
  headerDropTarget,
  moveHeaderElement,
  isDefaultHeaderLayout,
  elementVariant,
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
    window.removeEventListener('blur', clear);
    holdRef.current = null;
  }, []);

  useEffect(() => clear, [clear]);

  const onPointerDown = useCallback((e) => {
    if (!enabled || e.isPrimary === false) return;
    if (e.button && e.button !== 0) return;
    if (e.target.closest('.chat-view__back, input, textarea, select:not(.chat-view__thinking-select), dialog, [role="dialog"], [role="listbox"]')) return;
    const slot = e.target.closest('[data-header-el]');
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
      onTrigger(e, slot);
    }, HEADER_HOLD_MS);
    holdRef.current = { timer, onMove, onEnd };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    window.addEventListener('blur', clear);
  }, [enabled, onTrigger, clear]);

  return { onPointerDown };
}

// Pointer-based WYSIWYG drag-and-drop across the live header rows and tray.
export function useHeaderWysiwygDrag({ active, layout, headerRef, trayRef, onChange }) {
  const [drag, setDrag] = useState(null);
  const dragRef = useRef(null);

  const computeDropTarget = useCallback((e, id) => {
    const head = headerRef.current;
    if (!head) return null;
    const rows = Array.from(head.querySelectorAll('[data-header-row]'));
    if (trayRef.current) rows.push(trayRef.current);
    const zones = rows.map((row) => ({
      zone: row.dataset.headerRow || 'hidden',
      rect: row.getBoundingClientRect(),
      slots: Array.from(row.querySelectorAll('[data-header-el], [data-tray-el]'), (slot) => {
        const { left, top, right, bottom } = slot.getBoundingClientRect();
        return {
          left, top, right, bottom,
          id: slot.dataset.headerEl || slot.dataset.trayEl,
          stacked: slot.parentElement.classList.contains('chat-view__head-col'),
        };
      }),
    }));
    return headerDropTarget(zones, e.clientX, e.clientY, id);
  }, [headerRef, trayRef]);

  // Listen for the whole edit session: even a quick down/up between
  // paints must finish the gesture. Don't show a ghost for a simple tap.
  useLayoutEffect(() => {
    if (!active) {
      dragRef.current = null;
      setDrag(null);
      return;
    }
    const moved = (cur, e) => Math.hypot(e.clientX - cur.x, e.clientY - cur.y) >= HOLD_SLOP_PX;
    const onMove = (e) => {
    const cur = dragRef.current;
    if (!cur || e.pointerId !== cur.pointerId) return;
    if (!cur.started && !moved(cur, e)) return;
    cur.started = true;
    e.preventDefault();
    const target = computeDropTarget(e, cur.id);
    setDrag({ ...cur, x: e.clientX, y: e.clientY, target });
    };
    const onCancel = (e) => {
    const cur = dragRef.current;
    if (!cur || (e.type !== 'blur' && e.pointerId !== cur.pointerId)) return;
    dragRef.current = null;
    setDrag(null);
    };
    const onUp = (e) => {
    const cur = dragRef.current;
    if (!cur || e.pointerId !== cur.pointerId) return;
    onCancel(e);
    if (!cur.started && !moved(cur, e)) return;
    // Release may be over a different row or outside the editor entirely.
    const target = computeDropTarget(e, cur.id);
    if (!target) return;
    const from = layout[cur.fromZone].indexOf(cur.id);
    if (target.zone === cur.fromZone && (target.index === from || target.index === from + 1)) return;
    onChange(moveHeaderElement(layout, cur.id, target.zone, target.index));
    };
    const onTouchMove = (e) => {
      if (dragRef.current) e.preventDefault();
    };
    const onSelectStart = (e) => {
      if (dragRef.current) e.preventDefault();
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('selectstart', onSelectStart);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('selectstart', onSelectStart);
    };
  }, [active, computeDropTarget, layout, onChange]);

  // Use the original slot: currentTarget is gone when the timer fires.
  const armDrag = useCallback((e, el, id, fromZone) => {
    if (dragRef.current || !el.isConnected) return;
    try {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount) sel.removeAllRanges();
    } catch {}
    try { el.setPointerCapture(e.pointerId); } catch {}
    const rect = el.getBoundingClientRect();
    const clone = el.cloneNode(true);
    clone.classList.remove('is-dragging', 'is-editable');
    clone.inert = true;
    clone.style.width = '100%';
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
      started: false,
    };
    dragRef.current = next;
  }, []);

  const startHeldDrag = useCallback((e, slot) => {
    const row = slot.closest('[data-header-row]');
    if (row) armDrag(e, slot, slot.dataset.headerEl, row.dataset.headerRow);
  }, [armDrag]);

  const startDrag = useCallback((e, id, fromZone) => {
    if (!active || e.isPrimary === false || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    armDrag(e, e.currentTarget, id, fromZone);
  }, [active, armDrag]);

  return { drag, startDrag, startHeldDrag };
}

export function HeaderEditPanel({ open, layout, headerSlots, trayRef, drag, onStartDrag, onAdd, onCycleVariant, onChange, onReset, onClose }) {
  useBackClose(open, onClose);
  const ghostRef = useRef(null);

  useLayoutEffect(() => {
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
  const available = availableHeaderStacks(layout.top);
  const stackButton = (key, label) => available[key] && h('button', {
    type: 'button',
    class: 'chat-header-tray__btn',
    onClick: () => onChange({
      ...layout,
      stacks: { ...layout.stacks, [key]: !layout.stacks[key] },
    }),
  }, (layout.stacks[key] ? 'Unstack ' : 'Stack ') + label);
  const marker = drag?.target?.marker;
  const isDropTray = drag && drag.target && drag.target.zone === 'hidden';
  const trayBlocked = drag && HEADER_ELEMENT_MAP[drag.id] && HEADER_ELEMENT_MAP[drag.id].required;

  return h('div', {
    class: 'chat-header-tray',
    role: 'region',
    'aria-label': 'Edit chat header bar',
    onContextMenu: (e) => e.preventDefault(),
  },
    h('div', { class: 'chat-header-tray__bar' },
    h('span', { class: 'chat-header-tray__hint' },
    h('strong', null, 'Edit header'),
    h('span', null, trayBlocked ? 'Title must stay visible' : 'Drag below to hide')
    ),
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
    (available.title || available.icons) && h('div', { class: 'chat-header-tray__stacks' },
    stackButton('title', 'title & usage'),
    stackButton('icons', 'icons')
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
        const slotContent = headerSlots && headerSlots[id];
        const isDragging = drag && drag.id === id;
        const variant = elementVariant(layout, id);
        return h('div', {
        key: id + '-' + variant,
        class: 'chat-view__head-slot chat-view__head-slot--' + id + ' is-editable chat-header-tray__item' + (isDragging ? ' is-dragging' : ''),
        'data-tray-el': id,
        'data-header-variant': variant || undefined,
        title: meta.hint || meta.label,
        onPointerDown: (e) => onStartDrag(e, id, 'hidden'),
        onClickCapture: (e) => {
          e.preventDefault();
          e.stopPropagation();
        },
        }, slotContent || h('span', { class: 'chat-header-tray__label' }, meta.label));
      })
    ),
    marker && h('div', {
    class: 'chat-header-editor__marker',
    style: marker,
    'aria-hidden': 'true',
    }),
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
