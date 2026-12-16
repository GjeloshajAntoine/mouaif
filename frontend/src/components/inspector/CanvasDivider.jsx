import { h } from 'preact';
import { useRef, useState } from 'preact/hooks';

// Resize just the navigator: the canvas, selection and live CSS fields stay mounted.
export function CanvasDivider({ children, hint, blocked }) {
  const [height, setHeight] = useState(120);
  const start = useRef(null);
  const pane = useRef(null);
  const resize = next => setHeight(Math.max(72, Math.min(480, Math.round(next))));
  return h('div', { class: 'canvas-split' },
    h('div', { ref: pane, class: 'canvas-tree', style: { height: height + 'px' } }, children),
    h('div', {
      role: 'separator', tabIndex: 0, class: 'canvas-divider',
      'aria-label': 'Resize element navigator', 'aria-orientation': 'horizontal',
      'aria-valuemin': 72, 'aria-valuemax': 480, 'aria-valuenow': height,
      onPointerDown(e) {
        if (e.button !== 0 || !e.isPrimary) return;
        start.current = e.clientY - pane.current.offsetHeight;
        e.currentTarget.setPointerCapture(e.pointerId);
      },
      onPointerMove(e) {
        if (start.current != null && e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientY - start.current);
      },
      onLostPointerCapture: () => { start.current = null; },
      onKeyDown(e) {
        const next = { ArrowUp: height - 24, ArrowDown: height + 24, Home: 72, End: 480 }[e.key];
        if (next == null) return;
        e.preventDefault();
        resize(next);
      }
    }, hint && h('small', { class: 'tnav__readout' + (blocked ? ' is-wall' : '') }, hint),
    h('span', { 'aria-hidden': 'true' }))
  );
}
