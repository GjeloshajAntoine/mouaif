// mouaif web — Variable-height virtual list hook for declarative Preact lists
//
// Designed for the chat transcript:
//   - Prefix-sum height table (`Float64Array`) with O(log n) binary search for
//     viewport start/end indices.
//   - `ResizeObserver` per mounted row updates measured heights lazily and
//     rebuilds prefix sums only from the first changed index.
//   - Scroll anchoring: when a row ABOVE the current scroll viewport changes
//     height (e.g. an expanded tool card, loaded image, or first-time measure),
//     `scrollTop` is adjusted by the exact height delta so the reading position
//     never jumps.
//   - Pinned stateful rows: rows with `pinned: true` (MCP Apps with iframes,
//     subagent cards, active tool calls, overlays) stay mounted even when
//     outside the overscan window so their DOM/iframe state is never lost.
//     When off-screen they are positioned at their true offset via `top`
//     (or kept in-flow at their exact height) without disrupting scrollHeight.
//
// Core math is exported as pure functions (`buildPrefixSums`, `findIndexAtOffset`,
// `computeVirtualRange`) so unit tests can verify them in plain Node without DOM.

import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'preact/hooks';

/**
 * Build a prefix-sum array of length `count + 1` where `sums[i]` is the top
 * offset of item `i` (including `gap` between items) and `sums[count]` is the
 * total content height.
 *
 * @param {Array<{ key: string, estimatedHeight?: number }>} items
 * @param {Map<string, number>} measuredHeights
 * @param {number} [gap=4]
 * @param {number} [defaultHeight=64]
 * @returns {Float64Array}
 */
export function buildPrefixSums(items, measuredHeights, gap = 4, defaultHeight = 64) {
  const n = items ? items.length : 0;
  const sums = new Float64Array(n + 1);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    sums[i] = acc;
    const item = items[i];
    const measured = measuredHeights && item ? measuredHeights.get(item.key) : undefined;
    const h = (typeof measured === 'number' && measured > 0)
      ? measured
      : ((item && item.estimatedHeight > 0) ? item.estimatedHeight : defaultHeight);
    acc += h + (i < n - 1 ? gap : 0);
  }
  sums[n] = acc;
  return sums;
}

/**
 * Binary search: return the largest index `i` in `[0, n - 1]` with `sums[i] <= offset`.
 * Returns 0 when `n === 0` or `offset <= 0`.
 *
 * @param {Float64Array} sums  Length `n + 1`.
 * @param {number} offset
 * @returns {number}
 */
export function findIndexAtOffset(sums, offset) {
  const n = sums.length - 1;
  if (n <= 0 || offset <= 0) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (sums[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Precompute indices of pinned items once per `items` change so scrolling
 * stays O(log n + visible + pinned) instead of scanning all `n` items.
 *
 * @param {Array<{ pinned?: boolean }>} items
 * @returns {number[]}
 */
export function collectPinnedIndices(items) {
  const out = [];
  if (!items) return out;
  for (let i = 0; i < items.length; i++) {
    if (items[i] && items[i].pinned) out.push(i);
  }
  return out;
}

/**
 * Compute the set of indices to render: the visible viewport + overscan band,
 * unioned with any `pinned` items and the last `keepTail` items.
 *
 * @param {object} opts
 * @param {Array<{ key: string, pinned?: boolean }>} opts.items
 * @param {Float64Array} opts.sums
 * @param {number} opts.scrollTop
 * @param {number} opts.viewportHeight
 * @param {number} [opts.overscanPx=800]
 * @param {number} [opts.keepTail=4]
 * @param {number[]} [opts.pinnedIndices]
 * @returns {{ startIndex: number, endIndex: number, totalHeight: number, indices: number[] }}
 */
export function computeVirtualRange({
  items,
  sums,
  scrollTop,
  viewportHeight,
  overscanPx = 800,
  keepTail = 4,
  pinnedIndices
}) {
  const n = items ? items.length : 0;
  const totalHeight = n > 0 ? sums[n] : 0;
  if (n === 0) {
    return { startIndex: 0, endIndex: -1, totalHeight: 0, indices: [] };
  }
  const topBound = Math.max(0, scrollTop - overscanPx);
  const bottomBound = Math.max(0, scrollTop + Math.max(1, viewportHeight) + overscanPx);
  const startIndex = findIndexAtOffset(sums, topBound);
  const endIndex = Math.min(n - 1, findIndexAtOffset(sums, bottomBound));
  const tailStart = Math.max(0, n - keepTail);

  const pinned = pinnedIndices || collectPinnedIndices(items);
  // Fast path: no pinned items outside [startIndex, endIndex] and tail overlaps.
  if (pinned.length === 0 && tailStart <= endIndex + 1) {
    const end = Math.max(endIndex, n - 1);
    const indices = new Array(end - startIndex + 1);
    for (let i = startIndex; i <= end; i++) indices[i - startIndex] = i;
    return { startIndex, endIndex, totalHeight, indices };
  }

  const included = new Set();
  for (let i = 0; i < pinned.length; i++) included.add(pinned[i]);
  for (let i = startIndex; i <= endIndex; i++) included.add(i);
  for (let i = tailStart; i < n; i++) included.add(i);
  const indices = Array.from(included).sort((a, b) => a - b);
  return { startIndex, endIndex, totalHeight, indices };
}

/**
 * Variable-height virtual list hook.
 *
 * @param {object} opts
 * @param {ReadonlyArray<{ key: string, pinned?: boolean, estimatedHeight?: number }>} opts.items
 * @param {{ current: HTMLElement|null }} opts.scrollRef
 * @param {number} [opts.gap=4]
 * @param {number} [opts.overscanPx=800]
 * @param {number} [opts.keepTail=4]
 * @param {boolean} [opts.anchorScroll=true]
 */
export function useVariableVirtualList({
  items,
  scrollRef,
  gap = 4,
  overscanPx = 800,
  keepTail = 4,
  pinnedToBottom,
  anchorScroll = true
}) {
  const measuredRef = useRef(new Map());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [scrollState, setScrollState] = useState({ scrollTop: 0, viewportHeight: 800 });

  // Cached list-relative geometry updated only on ResizeObserver / mount,
  // never read via getBoundingClientRect() during scroll events.
  const listOffsetRef = useRef(0);
  const viewportHeightRef = useRef(800);

  // Track mounted row DOM elements by key so ResizeObserver can map entries back.
  const rowElementsRef = useRef(new Map());
  const keyByElementRef = useRef(new WeakMap());
  const roRef = useRef(null);

  // Prefix sums recomputed whenever items or measured heights change.
  const sums = useMemo(
    () => buildPrefixSums(items, measuredRef.current, gap),
    [items, measureVersion, gap]
  );

  // Preserve the first visible key, not an array index. Apply the correction
  // after the spacer grows so the browser cannot clamp it to the old height.
  const sumsRef = useRef(sums);
  const itemsRef = useRef(items);
  useLayoutEffect(() => {
   const el = scrollRef.current;
   const old = itemsRef.current;
   const offsets = sumsRef.current;
   sumsRef.current = sums;
   itemsRef.current = items;
   if (!el || !anchorScroll || !old.length || pinnedToBottom?.current) return;
   const top = el.scrollTop - listOffsetRef.current;
   if (top < 0) return;
   const i = findIndexAtOffset(offsets, top);
   const j = old === items ? i : items.findIndex(item => item.key === old[i].key);
   if (j < 0 || sums[j] === offsets[i]) return;
   el.scrollTop += sums[j] - offsets[i];
   setScrollState({ scrollTop: Math.max(0, el.scrollTop - listOffsetRef.current), viewportHeight: viewportHeightRef.current });
  }, [items, sums, anchorScroll, scrollRef, pinnedToBottom]);

  // Prune stale measured keys when items shrink or chat switches.
  useEffect(() => {
    const map = measuredRef.current;
    if (map.size > Math.max(256, items.length * 2)) {
      const liveKeys = new Set();
      for (let i = 0; i < items.length; i++) liveKeys.add(items[i].key);
      for (const k of map.keys()) {
        if (!liveKeys.has(k)) map.delete(k);
      }
    }
  }, [items]);

  // Set up ResizeObserver once.
  useEffect(() => {
    if (typeof ResizeObserver !== 'function') return undefined;
    let layoutFrame = 0;
    const ro = new ResizeObserver((entries) => {
    const map = measuredRef.current;
      let changed = false;

      for (const entry of entries) {
        const el = entry.target;
        const key = keyByElementRef.current.get(el);
        if (!key) continue;
        const nextH = entry.borderBoxSize && entry.borderBoxSize[0]
          ? entry.borderBoxSize[0].blockSize
          : el.getBoundingClientRect().height;
        if (!(nextH > 0)) continue;
        const prevH = map.get(key);
        if (prevH !== undefined && Math.abs(prevH - nextH) < 0.5) continue;

        map.set(key, nextH);
        changed = true;
      }

      // The spacer is itself observed by the bottom-follow and geometry
      // observers. Resizing that ancestor during delivery triggers a browser
      // ResizeObserver loop error. Commit the new geometry outside delivery.
      if (changed && !layoutFrame) {
      layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      setMeasureVersion(v => v + 1);
      });
      }
    });
    roRef.current = ro;
    // Observe any elements already registered before the effect ran.
    for (const el of rowElementsRef.current.values()) ro.observe(el);
    return () => {
      ro.disconnect();
      if (layoutFrame) cancelAnimationFrame(layoutFrame);
      roRef.current = null;
    };
  }, [scrollRef, anchorScroll]);

  // Listen to scroll + viewport resize on the scroller.
  useEffect(() => {
    const scroller = scrollRef && scrollRef.current;
    if (!scroller) return undefined;
    let rafId = 0;

    // Measure the spacer offset and viewport height only on mount and on
    // ResizeObserver callbacks, never on scroll frames (no forced reflow).
    const measureGeometry = () => {
      const spacer = scroller.querySelector('.chat-view__virtual-spacer');
      if (spacer) {
        listOffsetRef.current = Math.max(
          0,
          spacer.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - scroller.clientTop
        );
      } else {
        listOffsetRef.current = 0;
      }
      viewportHeightRef.current = scroller.clientHeight || 800;
    };

    const sync = () => {
      rafId = 0;
      const st = Math.max(0, scroller.scrollTop - listOffsetRef.current);
      const vh = viewportHeightRef.current;
      setScrollState((prev) =>
        (Math.abs(prev.scrollTop - st) < 1 && Math.abs(prev.viewportHeight - vh) < 1)
          ? prev
          : { scrollTop: st, viewportHeight: vh }
      );
    };
    const onScroll = () => {
      if (!rafId) rafId = requestAnimationFrame(sync);
    };
    const onResize = () => {
      measureGeometry();
      onScroll();
    };
    measureGeometry();
    sync();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    let scrollerRo = null;
    let headerObserver = null;
    if (typeof ResizeObserver === 'function') {
      scrollerRo = new ResizeObserver(onResize);
      scrollerRo.observe(scroller);
      // Expanding a header moves the list without resizing the viewport.
      for (const child of scroller.children) scrollerRo.observe(child);
      // Header cards arrive asynchronously, after the initial observer pass.
      headerObserver = new MutationObserver(records => {
       for (const record of records) {
       for (const child of record.removedNodes) if (child.nodeType === 1) scrollerRo.unobserve(child);
       for (const child of record.addedNodes) if (child.nodeType === 1) scrollerRo.observe(child);
       }
       onResize();
      });
      headerObserver.observe(scroller, { childList: true });
      }
      return () => {
      headerObserver?.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      if (scrollerRo) scrollerRo.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [scrollRef]);

  // Ref callback factory for each rendered row.
  const measureRow = useCallback((key, el) => {
    const prev = rowElementsRef.current.get(key);
    if (prev && prev !== el) {
      if (roRef.current) roRef.current.unobserve(prev);
      rowElementsRef.current.delete(key);
    }
    if (el) {
      rowElementsRef.current.set(key, el);
      keyByElementRef.current.set(el, key);
      if (roRef.current) roRef.current.observe(el);
    }
  }, []);

  // Re-measure the spacer offset whenever the rows change (header cards mount
  // or unmount, chat switches) so listOffsetRef never stays stale.
  useEffect(() => {
    const scroller = scrollRef && scrollRef.current;
    if (!scroller) return;
    const spacer = scroller.querySelector('.chat-view__virtual-spacer');
    const nextOffset = spacer
      ? Math.max(0, spacer.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - scroller.clientTop)
      : 0;
    if (Math.abs(nextOffset - listOffsetRef.current) >= 1) {
      listOffsetRef.current = nextOffset;
      const st = Math.max(0, scroller.scrollTop - nextOffset);
      const vh = scroller.clientHeight || viewportHeightRef.current || 800;
      viewportHeightRef.current = vh;
      setScrollState((prev) =>
        (Math.abs(prev.scrollTop - st) < 1 && Math.abs(prev.viewportHeight - vh) < 1)
          ? prev
          : { scrollTop: st, viewportHeight: vh }
      );
    }
  }, [items, scrollRef]);

  // Precompute pinned indices once per items change.
  // Select the new band around the same key before diffing a prepend, or
  // Preact would discard and immediately recreate every visible row.
  let rangeTop = scrollState.scrollTop;
  const previous = itemsRef.current;
  if (anchorScroll && previous.length && previous !== items && rangeTop > 0 && !pinnedToBottom?.current) {
   const i = findIndexAtOffset(sumsRef.current, rangeTop);
   const j = items.findIndex(item => item.key === previous[i].key);
   if (j >= 0) rangeTop += sums[j] - sumsRef.current[i];
  }
  useLayoutEffect(() => {
   const el = scrollRef.current;
   if (!el) return;
   el._messageTops = () => {
    const tops = [];
    items.forEach((item, i) => {
     if (item.kind !== 'tool') tops.push(listOffsetRef.current + sums[i]);
    });
    return tops;
   };
   return () => { delete el._messageTops; };
  }, [items, sums, scrollRef]);
  const pinnedIndices = useMemo(() => collectPinnedIndices(items), [items]);
  // A server MCP resource is discovered only after expansion. Keep its host
  // alive without pinning every historical MCP tool invocation.
  const indexByKey = useMemo(() => new Map(items.map((item, index) => [item.key, index])), [items]);
  const range = useMemo(() => {
   const retained = new Set(pinnedIndices);
   for (const [key, el] of rowElementsRef.current) {
    const index = indexByKey.get(key);
    if (items[index]?.kind !== 'tool' || retained.has(index)) continue;
    if (el.querySelector('.tool-card--mcp-app, .tool-card.is-expanded[data-user-open]')) retained.add(index);
   }
   return computeVirtualRange({
    items,
    sums,
    scrollTop: rangeTop,
    viewportHeight: scrollState.viewportHeight,
    overscanPx,
    keepTail,
    pinnedIndices: Array.from(retained)
    });
   }, [items, sums, rangeTop, scrollState.viewportHeight, overscanPx, keepTail, pinnedIndices, indexByKey]);

  // Scroll to a specific item index (e.g. jumpToSeq / jumpToToolCard).
  const scrollToIndex = useCallback((index, behavior = 'auto') => {
    const scroller = scrollRef && scrollRef.current;
    if (!scroller || index < 0 || index >= itemsRef.current.length) return;
    // Rows are positioned inside the spacer, which itself starts
    // listOffsetRef.current below the scroller's top edge.
    const top = listOffsetRef.current + (sumsRef.current[index] || 0);
    scroller.scrollTo({ top, behavior });
  }, [scrollRef]);

  const virtualRows = useMemo(() => {
    return range.indices.map((index) => ({
      index,
      item: items[index],
      offsetTop: sums[index]
    }));
  }, [range.indices, items, sums]);

  return {
    virtualRows,
    totalHeight: range.totalHeight,
    startIndex: range.startIndex,
    endIndex: range.endIndex,
    measureRow,
    scrollToIndex
  };
}
