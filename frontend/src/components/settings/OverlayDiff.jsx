// Overlay compare for Tool wording (docs/features/tool-overrides.md).
//
// Both descriptions are stacked in the same panel; a divider wipes between
// them. Left of the divider shows the left set (removed words marked), right
// of it the right set (added words marked). Drag or swipe sideways anywhere on
// the panel to move it, tap to jump it there, tap a label to show that side
// whole. Vertical swipes still scroll the page (touch-action: pan-y). The
// divider is a slider for the keyboard.
import { h } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { clampWipe, wipeAt, wipeKey } from './toolOverrides.js';

const SLOP = 6;

export function OverlayDiff({ leftContent, rightContent, leftLabel, rightLabel }) {
  const [pos, setPos] = useState(50);
  const [snap, setSnap] = useState(false);
  const panel = useRef(null);
  const drag = useRef(null);

  function at(clientX) {
    return wipeAt(clientX, panel.current && panel.current.getBoundingClientRect());
  }

  function jump(value) {
    setSnap(true);
    setPos(clampWipe(value));
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'mouse') e.preventDefault();
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: '' };
  }

  function onPointerMove(e) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (!d.axis) {
      const dx = Math.abs(e.clientX - d.x);
      const dy = Math.abs(e.clientY - d.y);
      if (Math.max(dx, dy) < SLOP) return;
      d.axis = dx >= dy ? 'x' : 'y';
      if (d.axis === 'x') {
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
        setSnap(false);
      }
    }
    if (d.axis === 'x') setPos(at(e.clientX));
  }

  function onPointerUp(e) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!d.axis) jump(at(e.clientX));
  }

  function onPointerCancel() { drag.current = null; }

  function onKeyDown(e) {
    const next = wipeKey(pos, e.key);
    if (next === null) return;
    e.preventDefault();
    jump(next);
  }

  const rounded = Math.round(pos);
  const sideLabel = rounded >= 100 ? 'all ' + leftLabel
    : rounded <= 0 ? 'all ' + rightLabel
      : rounded + '% ' + leftLabel;

  return h('div', { class: 'tool-ov__overlay-wrap' },
    h('div', { class: 'tool-ov__overlay-head' },
      h('button', {
        type: 'button',
        class: 'tool-ov__overlay-side' + (rounded >= 100 ? ' tool-ov__overlay-side--on' : ''),
        'aria-pressed': rounded >= 100 ? 'true' : 'false',
        title: 'Show all of “' + leftLabel + '”',
        onClick: () => jump(pos >= 100 ? 50 : 100)
      }, '◀ ' + leftLabel),
      h('span', { class: 'tool-ov__overlay-hint', 'aria-hidden': 'true' }, 'drag ⇆'),
      h('button', {
        type: 'button',
        class: 'tool-ov__overlay-side tool-ov__overlay-side--right' + (rounded <= 0 ? ' tool-ov__overlay-side--on' : ''),
        'aria-pressed': rounded <= 0 ? 'true' : 'false',
        title: 'Show all of “' + rightLabel + '”',
        onClick: () => jump(pos <= 0 ? 50 : 0)
      }, rightLabel + ' ▶')
    ),
    h('div', {
      ref: panel,
      class: 'tool-ov__overlay' + (snap ? ' tool-ov__overlay--snap' : ''),
      style: { '--wipe': pos + '%' },
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture: onPointerCancel
    },
      h('div', { class: 'tool-ov__layer tool-ov__layer--left', 'aria-label': leftLabel },
        h('p', { class: 'tool-ov__text' }, leftContent)),
      h('div', { class: 'tool-ov__layer tool-ov__layer--right', 'aria-label': rightLabel },
        h('p', { class: 'tool-ov__text' }, rightContent)),
      h('div', {
        class: 'tool-ov__wipe',
        role: 'slider',
        tabIndex: 0,
        'aria-label': 'Divider between “' + leftLabel + '” and “' + rightLabel + '”',
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': rounded,
        'aria-valuetext': sideLabel,
        onKeyDown
      }, h('span', { class: 'tool-ov__wipe-grip', 'aria-hidden': 'true' }))
    )
  );
}
