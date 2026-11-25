// Compare panel for Tool wording (docs/features/tool-overrides.md).
//
// Both descriptions are stacked in one panel, so the words line up; a divider
// wipes between them. Left of the divider is the left set (removed words
// marked), right of it the right set (added words marked). The whole panel is
// the handle: drag sideways and the divider follows the finger, let go and it
// glides on with the fling's momentum, slowing down, and springs back if it
// runs past an edge. Vertical swipes still scroll the page
// (touch-action: pan-y). The panel is a slider for the keyboard.
//
// The position lives in a ref and is written to the DOM (--wipe and the aria
// value) every frame, so dragging and gliding never re-render.
import { h } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { clampWipe, releaseVelocity, rubberWipe, stepWipe, wipeKey } from './toolOverrides.js';

const SLOP = 6;

export function OverlayDiff({ leftContent, rightContent, leftLabel, rightLabel }) {
  const panel = useRef(null);
  const pos = useRef(50);
  const drag = useRef(null);
  const frame = useRef(0);

  function paint(value) {
    pos.current = value;
    const el = panel.current;
    if (!el) return;
    el.style.setProperty('--wipe', value + '%');
    const shown = Math.round(clampWipe(value));
    el.setAttribute('aria-valuenow', String(shown));
    el.setAttribute('aria-valuetext', shown >= 100 ? leftLabel : shown <= 0 ? rightLabel : shown + '% ' + leftLabel);
  }

  function stop() {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
  }

  function glide(v) {
    stop();
    let state = { pos: pos.current, v };
    let last = performance.now();
    const tick = (now) => {
      state = stepWipe(state, now - last);
      last = now;
      paint(state.pos);
      frame.current = state.done ? 0 : requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }

  useEffect(() => { paint(pos.current); return stop; }, []);

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stop();
    const el = panel.current;
    const width = el ? el.getBoundingClientRect().width : 0;
    if (!width) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start: pos.current, width, axis: '', samples: [] };
  }

  function onPointerMove(e) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    if (!d.axis) {
      const dy = e.clientY - d.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
      if (Math.abs(dx) < Math.abs(dy)) { drag.current = null; return; }
      d.axis = 'x';
      // Start from where the finger is now, so the slop isn't a jump.
      d.x = e.clientX;
      try { panel.current.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      return;
    }
    e.preventDefault();
    const raw = d.start + ((e.clientX - d.x) / d.width) * 100;
    const t = e.timeStamp || performance.now();
    d.samples.push({ t, pos: raw });
    if (d.samples.length > 8) d.samples.shift();
    paint(rubberWipe(raw));
  }

  function onPointerUp(e) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!d.axis) return;
    glide(releaseVelocity(d.samples, e.timeStamp || performance.now()));
  }

  function onPointerCancel(e) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.axis) glide(0);
  }

  function onKeyDown(e) {
    const next = wipeKey(clampWipe(pos.current), e.key);
    if (next === null) return;
    e.preventDefault();
    stop();
    paint(next);
  }

  return h('div', {
    ref: panel,
    class: 'tool-ov__overlay',
    role: 'slider',
    tabIndex: 0,
    'aria-label': 'Compare “' + leftLabel + '” with “' + rightLabel + '”: slide to reveal either side',
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onKeyDown
  },
    h('div', { class: 'tool-ov__layer tool-ov__layer--left' },
      h('span', { class: 'tool-ov__layer-tag' }, leftLabel),
      h('p', { class: 'tool-ov__text' }, leftContent)),
    h('div', { class: 'tool-ov__layer tool-ov__layer--right' },
      h('span', { class: 'tool-ov__layer-tag' }, rightLabel),
      h('p', { class: 'tool-ov__text' }, rightContent)),
    h('div', { class: 'tool-ov__wipe', 'aria-hidden': 'true' },
      h('span', { class: 'tool-ov__wipe-grip' }))
  );
}
