// TreeNavigator — the Styles panel's element-tree navigation, after the
// "Mobile-first Web Inspector" design (merged board: drag tree + CSS editing).
//
// Canvas starts on the drag pad; Tree switches to the scrollable outline.
//   Parent   — the parent and its siblings (the row on the path is greyed in)
//   Siblings — the selected element and its siblings, full width
//   Children — the selected element's children
// A breadcrumb above jumps straight to any ancestor.
//
// Moving: tap a row; or drag anywhere on the block — vertical steps through
// siblings, sideways goes to the first child (right) or the parent (left); or
// wheel / arrow keys. While dragging, the row being headed for fills up in the
// drag direction, and the readout line spells out the distance in px. When
// there is nothing in that direction the selected row shows an orange bar on
// that side instead.
//
// Every hop is a CDP round-trip, so vertical drag steps move a local cursor
// through the sibling window and commit once the finger rests or lifts; a
// sideways hop commits immediately (the tree has to be re-read anyway).
import { h } from 'preact';
import { CanvasDivider } from './CanvasDivider.jsx';
import { useRef, useState, useEffect } from 'preact/hooks';

const STEP_Y = 36;   // px of vertical drag per sibling
const STEP_X = 72;   // px of sideways drag per level
const COMMIT_MS = 220;

export function TreeNavigator(props) {
  const tree = props.tree;
  const sib = tree && tree.siblings;
  const par = tree && tree.parents;
  const kids = (tree && tree.children) || [];
  const selfAt = sib ? sib.at : -1;

  // cursor — the sibling index the selection is heading to (local, before the
  // hop is committed). Reset whenever a new tree arrives.
  const pad = props.pad;
  const [cursor, setCursor] = useState(selfAt);
  const outline = useRef(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!outline.current) return;
    const current = outline.current.querySelector('[aria-current]');
    if (!current) return;
    if (restoreFocus.current) current.focus({ preventScroll: true });
    restoreFocus.current = false;
    // Only move the inner scroller. scrollIntoView would also move the page.
    const panel = current.closest('.canvas-tree');
    if (panel) panel.scrollTop = current.offsetTop - 44;
  }, [tree, pad]);
  const [drag, setDrag] = useState(null); // { axis, dx, dy }
  const g = useRef({ o: null, axis: null, moved: false, timer: 0, cursor: selfAt });
  const rootRef = useRef(null);
  const wheelRef = useRef(null);
  useEffect(() => {
    const pane = rootRef.current?.closest('.canvas-tree');
    if (!pane) return;
    const reveal = () => {
      const current = rootRef.current?.querySelector('.is-sel');
      if (current) pane.scrollTop = current.offsetTop - (pane.clientHeight - current.offsetHeight) / 2;
      // The columns beside it are pinned to the pane, so each keeps its own
      // scroll: the parent column has to land on the real parent.
      for (const col of rootRef.current?.querySelectorAll('.tnav__col--left, .tnav__col--right') || []) {
        col.style.maxHeight = pane.clientHeight + 'px';
        const path = col.querySelector('.is-path');
        if (path) col.scrollTop += path.getBoundingClientRect().top - col.getBoundingClientRect().top - (col.clientHeight - path.offsetHeight) / 2;
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [tree, pad, cursor]);
  useEffect(() => {
    clearTimeout(g.current.timer);
    setCursor(selfAt);
    g.current.cursor = selfAt;
  }, [tree, pad]);
  useEffect(() => () => clearTimeout(g.current.timer), []);
  // The interesting end of the breadcrumb is the selected element, so the
  // strip is scrolled to its end whenever a new tree arrives.
  const crumbsRef = useRef(null);
  useEffect(() => {
    const c = crumbsRef.current;
    if (!c) return;
    const reveal = () => { c.scrollLeft = c.scrollWidth; };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(c);
    return () => observer.disconnect();
  }, [tree]);

  const sibItems = (sib && sib.items) || [];
  const posOf = (index) => sibItems.findIndex((s) => s.index === index);
  const curPos = posOf(cursor);

  function commitSoon(index) {
    clearTimeout(g.current.timer);
    g.current.timer = setTimeout(() => commit(index), COMMIT_MS);
  }
  function commit(index) {
    clearTimeout(g.current.timer);
    if (index == null || index === selfAt || index < 0) return;
    props.onSelect(1, index);
  }
  // step — 'prev' | 'next' | 'parent' | 'child'. Returns false at a wall.
  function step(dir) {
    if (dir === 'prev' || dir === 'next') {
      const p = posOf(g.current.cursor);
      const to = sibItems[p + (dir === 'next' ? 1 : -1)];
      if (!to) return false;
      g.current.cursor = to.index;
      setCursor(to.index);
      commitSoon(to.index);
      return true;
    }
    if (dir === 'child') {
      // From a cursor that moved off the real selection, "child" means that
      // sibling's first child: commit the sibling first, the tree follows.
      if (g.current.cursor !== selfAt) { commit(g.current.cursor); return true; }
      if (!kids.length) return false;
      props.onSelect(0, kids[0].index ?? 0);
      return true;
    }
    if (dir === 'parent') {
      if (!tree || !tree.ancestors || !tree.ancestors.length) return false;
      clearTimeout(g.current.timer);
      props.onSelect(1, null);
      return true;
    }
    return false;
  }
  function has(dir) {
    if (dir === 'prev') return curPos > 0;
    if (dir === 'next') return curPos >= 0 && curPos < sibItems.length - 1;
    if (dir === 'child') return g.current.cursor !== selfAt || kids.length > 0;
    if (dir === 'parent') return !!(tree && tree.ancestors && tree.ancestors.length);
    return false;
  }

  function down(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    g.current.o = { x: e.clientX, y: e.clientY };
    g.current.axis = null;
    g.current.moved = false;
    g.current.mouse = e.pointerType === 'mouse';
    setDrag({ axis: null, dx: 0, dy: 0 });
  }
  function move(e) {
    const s = g.current;
    if (!s.o) return;
    const f = s.mouse ? 2 / 3 : 1;
    const SY = Math.round(STEP_Y * f), SX = Math.round(STEP_X * f), LOCK = s.mouse ? 6 : 12;
    let dx = e.clientX - s.o.x, dy = e.clientY - s.o.y;
    if (!s.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= LOCK) {
      s.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      s.moved = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    }
    if (s.axis === 'y' && Math.abs(dx) > Math.abs(dy) + 16) { s.axis = 'x'; s.o.y = e.clientY; dy = 0; }
    else if (s.axis === 'x' && Math.abs(dy) > Math.abs(dx) + 16) { s.axis = 'y'; s.o.x = e.clientX; dx = 0; }
    if (s.axis === 'y') {
      dx = 0;
      while (Math.abs(dy) >= SY) {
        const d = dy > 0 ? 1 : -1;
        if (!step(d > 0 ? 'next' : 'prev')) { dy = d * SY; break; }
        s.o.y += d * SY;
        dy -= d * SY;
      }
    } else if (s.axis === 'x') {
      dy = 0;
      if (Math.abs(dx) >= SX) {
        const d = dx > 0 ? 1 : -1;
        if (step(d > 0 ? 'child' : 'parent')) {
          s.o = { x: e.clientX, y: e.clientY }; s.axis = null; dx = 0;
        } else dx = d * SX;
      }
    }
    setDrag({ axis: s.axis, dx, dy, sx: SX, sy: SY });
  }
  function up() {
    const s = g.current;
    if (!s.o) return;
    s.o = null; s.axis = null;
    setTimeout(() => { s.moved = false; }, 80);
    setDrag(null);
    if (s.cursor !== selfAt) commit(s.cursor);
  }
  function key(e) {
    const dir = { ArrowUp: 'prev', ArrowDown: 'next', ArrowLeft: 'parent', ArrowRight: 'child' }[e.key];
    if (!dir) return;
    e.preventDefault();
    step(dir);
  }
  // Wheel — a non-passive listener, so the block doesn't scroll the panel
  // while it is being used as a trackpad.
  wheelRef.current = (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : 1;
    let x = e.deltaX * unit, y = e.deltaY * unit;
    if (e.shiftKey && Math.abs(x) < Math.abs(y)) { x = y; y = 0; }
    const s = g.current, now = Date.now();
    if (!s.w || now - s.w.t > 250) s.w = { x: 0, y: 0, t: now };
    s.w.t = now;
    if (Math.abs(x) > Math.abs(y)) {
      s.w.x += x; s.w.y = 0;
      if (Math.abs(s.w.x) >= 80) { step(s.w.x > 0 ? 'child' : 'parent'); s.w.x = 0; }
    } else {
      s.w.y += y; s.w.x = 0;
      if (Math.abs(s.w.y) >= 40) { step(s.w.y > 0 ? 'next' : 'prev'); s.w.y = 0; }
    }
  };
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    const fn = (e) => wheelRef.current(e);
    el.addEventListener('wheel', fn, { passive: false });
    return () => el.removeEventListener('wheel', fn);
  }, [!!tree, pad]);

  if (!tree) return null;

  // Drag feedback: which row fills, how far, and the readout line.
  const axis = drag && drag.axis;
  let dir = null;
  // A distance of exactly 0 (just after a step) has no direction yet: keep
  // the one the drag was heading in, rather than snapping to next/child.
  if (axis === 'y') dir = drag.dy > 0 ? 'next' : drag.dy < 0 ? 'prev' : g.current.lastDir;
  if (axis === 'x') dir = drag.dx > 0 ? 'child' : drag.dx < 0 ? 'parent' : g.current.lastDir;
  if (dir) g.current.lastDir = dir;
  const lim = axis === 'y' ? drag.sy : (drag && drag.sx);
  const dist = Math.round(Math.abs(axis === 'y' ? drag.dy : (drag ? drag.dx : 0)));
  const pct = dir ? Math.round(Math.min(1, dist / lim) * 100) : 0;
  const can = dir ? has(dir) : false;
  const sibTarget = dir === 'next' ? sibItems[curPos + 1] : (dir === 'prev' ? sibItems[curPos - 1] : null);
  const parentPos = par ? par.items.findIndex((p) => p.index === par.at) : -1;

  const words = { prev: 'previous', next: 'next', parent: 'parent', child: 'child' };
  const targetLabel = dir === 'next' || dir === 'prev' ? (sibTarget && sibTarget.label)
    : dir === 'child' ? (cursor !== selfAt ? (sibItems[curPos] || {}).label : (kids[0] || {}).label)
      : dir === 'parent' ? (tree.ancestors[0] || {}).label : '';
  let readout = '↕ siblings   ·   ← parent   ·   child →';
  if (drag) readout = 'Locks to one axis after ' + (g.current.mouse ? 6 : 12) + ' px';
  if (dir) readout = can ? dist + ' / ' + lim + ' px to ' + words[dir] + ': ' + targetLabel : 'No ' + words[dir] + ' here';

  const fillTo = { next: 'to bottom', prev: 'to top', child: 'to right', parent: 'to left' };
  function row(item, col, opts) {
    const isSel = !!opts.sel, onPath = !!opts.path, isTarget = !!opts.target && can;
    const style = {};
    if (isTarget) style.backgroundImage = 'linear-gradient(' + fillTo[dir] + ', var(--tnav-fill) ' + pct + '%, transparent ' + pct + '%)';
    const cls = 'tnav__row tap-target tnav__row--' + col
      + (isSel ? ' is-sel' : '') + (onPath ? ' is-path' : '') + (isTarget ? ' is-target' : '')
      + (isSel && dir && !can ? ' is-wall-' + dir : '');
    const badge = item.kids ? (col === 'mid' ? item.kids + ' ›' : '›') : '';
    return h('button', {
      type: 'button',
      class: cls,
      style,
      key: col + '-' + (item.index != null ? item.index : item.label) + '-' + opts.i,
      'aria-current': isSel ? 'true' : undefined,
      title: item.label,
      onClick: () => { if (!g.current.moved) opts.go(); },
      onKeyDown: key
    },
    h('span', { class: 'tnav__label', dir: 'auto' }, item.label),
    badge ? h('span', { class: 'tnav__badge', 'aria-hidden': 'true' }, badge) : null);
  }

  const crumbs = tree.ancestors.slice().reverse();
  const left = par ? par.items.map((p, i) => row(p, 'left', {
    i, path: p.index === par.at, target: dir === 'parent' && i === parentPos,
    go: () => props.onSelect(2, p.index)
  })) : [];
  const mid = sib ? sibItems.map((s, i) => row(s, 'mid', {
    i, sel: s.index === cursor, target: (dir === 'next' || dir === 'prev') && sibTarget && s.index === sibTarget.index,
    go: () => { clearTimeout(g.current.timer); if (s.index !== selfAt) props.onSelect(1, s.index); }
  })) : [row({ label: tree.label, kids: tree.childCount }, 'mid', { i: 0, sel: true, go: () => {} })];
  const right = cursor === selfAt ? kids.map((c, i) => row(c, 'right', {
    i, target: dir === 'child' && i === 0, go: () => props.onSelect(0, c.index ?? i)
  })) : [];
  const more = (list) => (list && list.count > list.items.length
    ? h('span', { class: 'tnav__more' }, list.count + ' total') : null);

  const offset = tree.childOffset || 0;
  const pageSize = tree.pageSize || kids.length;
  const end = offset + kids.length;
  const pager = props.onPage && tree.childCount > pageSize && h('div', { class: 'tnav__pager' },
    h('button', { type: 'button', disabled: !offset, 'aria-label': 'Previous children', onClick: () => props.onPage(offset - pageSize) }, '←'),
    h('span', { role: 'status' }, `Children ${offset + 1}–${end} of ${tree.childCount}`),
    h('button', { type: 'button', disabled: end >= tree.childCount, 'aria-label': 'Next children', onClick: () => props.onPage(end) }, '→'));

  function branch(item, level, index, selected = false) {
    const label = String(item.label || '');
    const tag = label.split(/[.#]/)[0];
    const number = index == null ? '' : String(index + 1);
    const hint = selected ? 'Edit CSS' : item.kids ? `${item.kids} ›` : '';
    return h('button', {
      key: `${level}:${index}`, type: 'button', title: label,
      class: 'tnav__branch' + (level === 0 ? ' is-child' : ''),
      'aria-current': selected ? 'true' : undefined,
      onClick: e => {
        if (selected) return props.onEdit();
        restoreFocus.current = e.detail === 0;
        props.onSelect(level, index);
      }
    }, h('span', { class: 'tnav__number' }, number),
    h('span', { class: 'tnav__label' }, tag, h('span', { class: 'inspector__id-cls' }, label.slice(tag.length))),
    h('span', { class: 'tnav__hint' }, hint));
  }
  function outlineKey(e) {
    const rows = [...outline.current.querySelectorAll('.tnav__branch')];
    const at = rows.indexOf(e.target);
    if (at < 0) return;
    const next = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: rows.length - 1 }[e.key];
    if (next != null) {
      e.preventDefault();
      rows[next]?.focus();
    } else if (e.key === 'ArrowLeft' && crumbs.length) {
      e.preventDefault();
      restoreFocus.current = true;
      props.onSelect(1, null);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (!e.target.hasAttribute('aria-current')) e.target.click();
      else outline.current.querySelector('.is-child')?.focus();
    }
  }
  const current = sibItems.find(s => s.index === selfAt) || { label: tree.label };
  const peers = sibItems.length ? sibItems : [current];
  const list = h('div', { ref: outline, onKeyDown: outlineKey, role: 'group', 'aria-label': 'Element tree' },
    peers.map(item => item !== current ? branch(item, 1, item.index) : [
      branch(item, 1, item.index, true),
      kids.map((child, i) => branch(child, 0, child.index ?? i)),
      pager
    ]));

  return h('div', { class: 'tnav' },
    !pad && h('div', { class: 'tnav__tools' },
    h('strong', null, 'Element tree'),
    h('span', null, sib ? `${selfAt + 1} of ${sib.count}` : 'Root')),
    h('div', { class: 'tnav__bar' },
    h('div', { class: 'tnav__crumbs', ref: crumbsRef, role: 'group', 'aria-label': 'Parent elements, root first' },
      crumbs.map((a) => [
        h('button', { type: 'button', class: 'tnav__crumb', key: 'c' + a.levels, onClick: () => props.onSelect(a.levels, null) }, a.label),
        h('span', { class: 'tnav__sep', 'aria-hidden': 'true', key: 's' + a.levels }, '›')
      ]),
      h('span', { class: 'tnav__crumb is-here', 'aria-current': 'true' }, tree.label)),
    props.onTogglePad && h('button', {
      type: 'button', class: 'tnav__view', onClick: props.onTogglePad,
      title: pad ? 'Show the tree as a list' : 'Show the drag pad'
    }, pad ? 'List' : 'Pad')),
    h(CanvasDivider, { hint: pad ? readout : '', blocked: dir && !can }, !pad ? list : h('div', {
    class: 'tnav__pad' + (axis ? ' is-dragging' : ''),
      ref: rootRef,
      onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: up
    },
    h('div', { class: 'tnav__col tnav__col--left' },
      h('span', { class: 'tnav__head' }, 'Parent'), left, more(par)),
    h('div', { class: 'tnav__col tnav__col--mid' },
      h('span', { class: 'tnav__head' }, 'Siblings'), mid, more(sib)),
    h('div', { class: 'tnav__col tnav__col--right' },
      h('span', { class: 'tnav__head' }, right.length ? 'Children' : 'No children'), right))),
    pad && pager);
}
