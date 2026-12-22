import { h } from 'preact';
import { useRef, useState } from 'preact/hooks';

// Resize just the navigator: the canvas, selection and live CSS fields stay mounted.
// MIN is the smallest useful pane; START shows a column head and three rows, so
// the selected element is visible with a neighbour on each side.
const MIN = 72;
const START = 116;

export function CanvasDivider({ children, hint, blocked }) {
  const [height, setHeight] = useState(START);
  const start = useRef(null);
  const pane = useRef(null);
  const resize = next => setHeight(Math.max(MIN, Math.min(480, Math.round(next))));
  return h('div', { class: 'canvas-split' },
    h('div', { ref: pane, class: 'canvas-tree', style: { height: height + 'px' } }, children),
    h('div', {
      role: 'separator', tabIndex: 0, class: 'canvas-divider',
      'aria-label': 'Resize element navigator', 'aria-orientation': 'horizontal',
      'aria-valuemin': MIN, 'aria-valuemax': 480, 'aria-valuenow': height,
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
        const next = { ArrowUp: height - 24, ArrowDown: height + 24, Home: MIN, End: 480 }[e.key];
        if (next == null) return;
        e.preventDefault();
        resize(next);
      }
    }, hint && h('small', { class: 'tnav__readout' + (blocked ? ' is-wall' : '') }, hint),
    h('span', { 'aria-hidden': 'true' }))
  );
}
