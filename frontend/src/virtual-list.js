// Virtual list primitive — windowed rendering with recycled nodes.
//
// Design goals (from .github/copilot-instructions.md):
//   - Low memory: only `overscan + visible` DOM nodes exist, regardless of list length.
//   - Low CPU: no forced reflow on scroll; reads are batched, writes are coalesced.
//   - Mobile-first: fixed item height (this commit) keeps the renderer simple
//     and fast; a variable-height pass is shaped to be additive later.
//
// Usage (browser, ES modules):
//   import { createVirtualList } from '/virtual-list.js';
//   const list = createVirtualList({ scroller, itemHeight: 44, overscan: 4, render, data });
//
// Public surface:
//   createVirtualList(options) -> { setData, getData, refresh, scrollToIndex, isAtEnd, destroy, _range }
//   computeRange({ itemHeight, overscan, scrollTop, viewportHeight, count })
//                                -> { start, end, padTop, padBottom }
//   DEFAULTS                     -> { itemHeight, overscan, render }

'use strict';

// ---- Pure range math (no DOM). Used by the browser driver. ------------

export function computeRange(opts) {
const { itemHeight, overscan, scrollTop, viewportHeight, count } = opts;
if (!itemHeight || itemHeight <= 0) throw new Error('itemHeight must be > 0');
if (count === 0) {
return { start: 0, end: 0, padTop: 0, padBottom: 0 };
}
const first = Math.floor(scrollTop / itemHeight);
const visibleCount = Math.ceil(viewportHeight / itemHeight);
// `first` can sit past the last item: the list shrank under a scroll
// offset that was valid for the previous, longer list (setData after a
// filter/rescan, or a call that replaced the data). Clamping `start` to
// `count` and `end` to `start` keeps `end >= start`, which the caller
// relies on for its pool size — `start > end` used to make
// ensurePoolSize() pop from an empty pool and build a negative-length
// pool. The scrollbar still gets the right height: padTop alone covers
// the whole list, and the browser clamps scrollTop on the next read.
const start = Math.min(Math.max(0, first - overscan), count);
const end = Math.min(count, Math.max(start, first + visibleCount + overscan));
return {
start,
end,
padTop: start * itemHeight,
padBottom: Math.max(0, (count - end) * itemHeight)
};
}

export const DEFAULTS = Object.freeze({
  itemHeight: 44,
  overscan: 4,
  // render(item, node) MUST set the node's content. The primitive only
  // owns positioning, recycling, and the two padding divs.
  render: function (item, node) { node.textContent = String(item); }
});

// ---- Browser driver ----------------------------------------------------

export function createVirtualList(options) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('createVirtualList requires a browser environment');
  }
  const opts = Object.assign({}, DEFAULTS, options || {});
  if (!opts.scroller || !opts.scroller.nodeType) {
    throw new Error('scroller element is required');
  }

  let data = Array.isArray(opts.data) ? opts.data.slice() : [];
  let scheduled = false;
  let lastRange = null;
  let rafId = null;
  let destroyed = false;
  // Optional key fn: when provided, pool nodes keep their identity across
  // renders keyed by item id, so a mutated item re-renders into the same
  // DOM node (preserves <img> decode, selection, focus).
  const keyFn = typeof opts.key === 'function' ? opts.key : null;
  const nodeByKey = keyFn ? new Map() : null;

  // Inner spacer holds the absolutely-positioned rows. The native scrollbar
  // uses the spacer's height, so the user sees the correct scroll metrics
  // without any per-row layout math.
  const spacer = document.createElement('div');
  spacer.style.position = 'relative';
  spacer.style.width = '100%';
  spacer.style.willChange = 'transform';

  // Pool: one node per row that is currently rendered. Reused across scrolls.
  const pool = [];

  function ensurePoolSize(n) {
    while (pool.length < n) {
      const node = document.createElement('div');
      node.style.position = 'absolute';
      node.style.left = '0';
      node.style.right = '0';
      node.style.height = opts.itemHeight + 'px';
      node.style.willChange = 'transform';
      spacer.appendChild(node);
      pool.push(node);
    }
    while (pool.length > n) {
      const node = pool.pop();
      if (node.parentNode) node.parentNode.removeChild(node);
    }
  }

  function render() {
    if (destroyed) return;
    scheduled = false;
    const scrollTop = opts.scroller.scrollTop;
    const viewportHeight = opts.scroller.clientHeight;
    const range = computeRange({
      itemHeight: opts.itemHeight,
      overscan: opts.overscan,
      scrollTop,
      viewportHeight,
      count: data.length
    });

    // Bail if nothing changed. This is the "no forced reflow" path:
    // identical input => identical output, no DOM writes, no reads after.
    if (lastRange
        && lastRange.start === range.start
        && lastRange.end === range.end
        && lastRange.padTop === range.padTop
        && lastRange.padBottom === range.padBottom) {
      return;
    }
    lastRange = range;

    // Total height = padding + rendered rows + padding. This drives the
    // native scrollbar, so the user gets the correct scroll metrics.
    spacer.style.height =
      (range.padTop + (range.end - range.start) * opts.itemHeight + range.padBottom) + 'px';

    ensurePoolSize(range.end - range.start);

    // Use transforms for the row positions — composited, no layout.
    // With a key fn we first re-map pool nodes by item key so a node that
    // was previously used for item K is reused for the same K at its new
    // index; unkeyed falls back to positional reuse.
    if (keyFn) {
      const nextPool = new Array(pool.length);
      const used = new Set();
      for (let i = 0; i < pool.length; i++) {
        const dataIndex = range.start + i;
        const item = data[dataIndex];
        if (item === undefined) continue;
        const k = keyFn(item);
        const existing = nodeByKey.get(k);
        if (existing && pool.indexOf(existing) >= 0 && !used.has(existing)) {
          nextPool[i] = existing;
          used.add(existing);
        }
      }
      for (let i = 0; i < pool.length; i++) {
        if (nextPool[i]) continue;
        // Grab any unused pooled node.
        for (let j = 0; j < pool.length; j++) {
          const cand = pool[j];
          if (!used.has(cand)) { nextPool[i] = cand; used.add(cand); break; }
        }
      }
      pool.length = 0;
      for (const n of nextPool) if (n) pool.push(n);
      nodeByKey.clear();
    }
    for (let i = 0; i < pool.length; i++) {
      const node = pool[i];
      const dataIndex = range.start + i;
      const top = range.padTop + i * opts.itemHeight;
      node.style.transform = 'translateY(' + top + 'px)';
      const item = data[dataIndex];
      if (item !== undefined) {
        if (keyFn) nodeByKey.set(keyFn(item), node);
        opts.render(item, node, dataIndex);
      }
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    var fn = window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); };
    rafId = fn(render);
  }

  function onScroll() { schedule(); }
  function onResize() { schedule(); }

  opts.scroller.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize, { passive: true });

  // Mount the spacer inside the scroller. The scroller is the only element
  // that needs `position: relative` and `overflow: auto` in the caller's CSS.
  opts.scroller.appendChild(spacer);

  // Initial render: triggers one read (clientHeight) and a batched write.
  schedule();

  function setData(next) {
    data = Array.isArray(next) ? next.slice() : [];
    // Reset cache so the new top/bottom pads are applied.
    lastRange = null;
    schedule();
  }

  function getData() { return data.slice(); }

  // Whether the last row is in view (within one row), before any pending change.
  function isAtEnd() {
    const el = opts.scroller;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= opts.itemHeight;
  }

  function refresh() { lastRange = null; schedule(); }

  function scrollToIndex(index) {
  const clamped = Math.max(0, Math.min(data.length - 1, index | 0));
  // Apply a pending data change first. The browser clamps scrollTop against
  // the spacer's current height, so writing it while the spacer still
  // describes the previous list lands on the wrong row (or is clamped to the
  // old end) whenever setData() and scrollToIndex() run in the same tick.
  if (scheduled) render();
  opts.scroller.scrollTop = clamped * opts.itemHeight;
  // Sync immediately on programmatic scroll — the scroll event may not
  // fire if the value didn't change.
  lastRange = null;
  render();
  }

  function destroy() {
    if (rafId !== null) {
      if (window.cancelAnimationFrame) window.cancelAnimationFrame(rafId);
      else clearTimeout(rafId);
      rafId = null;
    }
    destroyed = true;
    opts.scroller.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize, { passive: true });
    while (pool.length) {
      const node = pool.pop();
      if (node.parentNode) node.parentNode.removeChild(node);
    }
    if (spacer.parentNode) spacer.parentNode.removeChild(spacer);
    lastRange = null;
  }

  return { setData, getData, refresh, scrollToIndex, isAtEnd, destroy, _range: function () { return lastRange; } };
}

