// mouaif web — transcript windowing
//
// After every older page has loaded the whole chat stays in the DOM, and
// `content-visibility: auto` only skips style/layout/paint: every off-screen
// row still holds its full subtree (markdown, code blocks, tool bodies). This
// takes those subtrees out of the document while the row is far from the
// viewport.
//
// The shared `virtual-list.js` (fixed height, absolutely positioned recycled
// nodes) does not fit the transcript: rows have variable height, are built
// and keyed by the reconciler, and are looked up as elements by the stream,
// card index, scroll nav and jump-to-run. So the row element itself always
// stays where it is — keyed, ordered, carrying its data-* attributes and its
// classes — and only its children move into a detached fragment. The row is
// pinned to the height it really has (see measureRows), so hibernating is
// geometry-neutral: the scrollbar and scroll position do not move.
//
// A row wakes when it comes back within the observer margin, and on demand
// via `row._wake()` before code reaches inside it (findToolCard, the expanded-state
// snapshot, jump-to-run). Rows that may be written to from the stream, or
// whose subtree cannot leave the document without losing state (iframes
// reload, media stops), are never hibernated.

// Screens above and below the viewport kept fully mounted.
const MARGIN = '200% 0px 200% 0px';
// Newest rows never hibernate: the stream finalises their meta lines.
const KEEP_TAIL = 4;

const NEVER = [
  '[data-live]',
  '[data-auth-call-id]',
  '[data-mcp-app-card]',
  '.tool-card--mcp-app',
  '.tool-card--subagent',
  '.tool-card--progress',
  '.tool-card--authorization',
  '.tool-card--ask-user',
  '.tool-card--ext-renderer',
  '[data-sys-prompt]',
  '[data-tools-card]',
  '[data-agent-files-card]',
  '[data-skills-card]',
].join(',');
const STATEFUL = 'iframe,video,audio,canvas,object,embed';

export function isHibernated(row) {
  return !!(row && row._hibernated);
}

function isRow(node) {
  if (!node || node.nodeType !== 1 || !node.classList) return false;
  return node.classList.contains('chat-msg') || node.classList.contains('tool-card');
}

function eligible(row, root) {
  if (!isRow(row) || row._hibernated || row.parentNode !== root) return false;
  if (row.matches(NEVER)) return false;
  // A call still waiting for its result is updated in place by the stream.
  if (row.classList.contains('tool-card--call') && !row.classList.contains('tool-card--result')) return false;
  if (row.querySelector(STATEFUL)) return false;
  const active = row.ownerDocument && row.ownerDocument.activeElement;
  if (active && active !== row && row.contains(active)) return false;
  // Keep the tail mounted.
  let n = 0;
  for (let s = row.nextElementSibling; s; s = s.nextElementSibling) {
    if (isRow(s) && ++n >= KEEP_TAIL) return true;
  }
  return false;
}

// measureRows(rows) -> Map<row, height>
//
// Measure several rows with ONE layout flush. Only rows whose height is still
// unknown (skipped by `content-visibility: auto` without a cached measurement)
// are temporarily laid open. Rows already intersecting the observer band — or
// already measured — are read directly without toggling `contentVisibility` or
// forcing an extra synchronous layout during scrolling.
function measureRows(rows, entriesByRow) {
  const heights = new Map();
  if (!rows.length) return heights;
  const opened = [];
  const toRead = [];
  for (const row of rows) {
    const entry = entriesByRow && entriesByRow.get(row);
    const entryHeight = entry && entry.boundingClientRect ? entry.boundingClientRect.height : 0;
    // Fast path: if the row already has a real published measurement and is
    // intersecting (or already laid out), trust the observer's entry rect and
    // skip getComputedStyle + contentVisibility toggling + forced reflow.
    if (row._measuredHeight > 0 && entry && entry.isIntersecting) {
      if (entryHeight > 0 && Math.abs(entryHeight - row._measuredHeight) >= 1) {
        heights.set(row, entryHeight);
      }
      continue;
    }
    if (entry && entry.isIntersecting && entryHeight > 0 && !followsContentVisibility(row)) {
      heights.set(row, entryHeight);
      continue;
    }
    if (followsContentVisibility(row)) {
      // A row leaving the band that was ALREADY rendered and measured has an
      // accurate boundingClientRect in the IntersectionObserver entry when
      // leaving from the rendered band — unless it has never been measured yet
      // (initial observe of off-screen rows), in which case it reports the
      // 120px placeholder and must be laid open once.
      if (!row._measuredHeight) {
        row.style.contentVisibility = 'visible';
        opened.push(row);
        toRead.push(row);
      } else if (entry && entryHeight > 0) {
        heights.set(row, entryHeight);
      } else {
        toRead.push(row);
      }
    } else if (entry && entryHeight > 0) {
      heights.set(row, entryHeight);
    } else {
      toRead.push(row);
    }
  }
  try {
    // One flush for the whole batch of unmeasured skipped rows, not one per row.
    if (opened.length) void opened[0].offsetHeight;
    for (const row of toRead) {
      const height = row.getBoundingClientRect().height;
      if (height > 0) heights.set(row, height);
    }
  } finally {
    for (const row of opened) row.style.contentVisibility = '';
  }
  for (const [row, height] of heights) publishIntrinsicSize(row, height);
  return heights;
}

// publishIntrinsicSize(row, height) — record the row's measured height as the
// size `content-visibility` reports while the row is skipped. Without it a
// skipped row reports the stylesheet's 120px placeholder, which is how a long
// chat ended up with a scrollHeight of a fifth of its content and the reader's
// position jumping as rows were skipped and rendered again. `auto` is left out
// on purpose: this is a measurement, and it has to survive the row being
// skipped before the browser has rendered it. A skipped row is never
// re-measured, so the value does not drift; it follows a real change, such as
// expanding a tool card while the row is on screen.
function publishIntrinsicSize(row, height) {
  row._measuredHeight = height;
  const value = Math.round(height) + 'px';
  if (row.style.containIntrinsicSize !== value) row.style.containIntrinsicSize = value;
}

// followsContentVisibility(row) — whether a `content-visibility` rule applies
// to this row at all. False outside the `@supports (overflow-anchor: auto)`
// browsers the transcript opts in on, which skips the style writes entirely.
function followsContentVisibility(row) {
  const doc = row.ownerDocument;
  const view = doc && doc.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') return false;
  const value = view.getComputedStyle(row).contentVisibility;
  return value === 'auto' || value === 'hidden';
}

function hibernate(row, height) {
  if (!(height > 0)) return;
  const frag = row.ownerDocument.createDocumentFragment();
  while (row.firstChild) frag.appendChild(row.firstChild);
  row._hibernated = { frag, height: row.style.height, minHeight: row.style.minHeight };
  // Callers outside this module wake a row through this property, so they
  // need no import (the vm test harnesses strip imports).
  row._wake = () => wakeRow(row);
  row.style.height = height + 'px';
  row.style.minHeight = height + 'px';
  row.setAttribute('data-hibernated', '1');
}

// wakeRow(row) — put a hibernated row's subtree back. Safe on any node.
export function wakeRow(row) {
  const h = row && row._hibernated;
  if (!h) return row;
  row._hibernated = null;
  row._wake = null;
  // Children added while hibernated (a builder appending to the empty row)
  // stay after the restored ones.
  row.insertBefore(h.frag, row.firstChild);
  row.style.height = h.height;
  row.style.minHeight = h.minHeight;
  row.removeAttribute('data-hibernated');
  return row;
}

// wakeAll(root) — wake every hibernated row under `root`.
export function wakeAll(root) {
  if (!root || !root.children) return;
  for (const child of Array.from(root.children)) if (child._hibernated) wakeRow(child);
}

// createTranscriptWindow(root) -> { dispose() }
//
// Observes the transcript's direct child rows; rows the reconciler adds or
// removes are picked up by a MutationObserver, so no builder needs to know.
//
// Every entry is measured (see measureRows) before it is woken or hibernated.
// The measurement does double duty: it is the height a hibernated row is
// pinned at, and it is published as the row's `contain-intrinsic-size`, so the
// rows the browser skips report their real height instead of the stylesheet's
// 120px placeholder. Without the second half a long chat's scrollHeight was a
// fraction of its content — measured at 23k px for 92k px of rows — and the
// reader's position moved by the missing difference as rows were skipped and
// rendered again.
export function createTranscriptWindow(root) {
  if (!root || typeof IntersectionObserver !== 'function' || typeof MutationObserver !== 'function') {
    return { dispose() {} };
  }
  const io = new IntersectionObserver((entries) => {
    // The measurement is what makes rows OUTSIDE this band report their real
    // height instead of the 120px placeholder (see measureRows), so every
    // observed row is measured once, not forced through a layout on every scroll.
    const toMeasure = [];
    const entriesByRow = new Map();
    for (const e of entries) {
      const row = e.target;
      // A hibernated row is already pinned at the height it was measured at;
      // re-measuring it would only pick up the `overflow: hidden` box its
      // `data-hibernated` style gives it and drift the pin.
      if (isRow(row) && row.parentNode === root && !row._hibernated) {
        toMeasure.push(row);
        entriesByRow.set(row, e);
      }
    }
    const heights = measureRows(toMeasure, entriesByRow);
    for (const e of entries) {
      const row = e.target;
      if (e.isIntersecting) wakeRow(row);
      else {
        const height = heights.get(row) || row._measuredHeight || 0;
        if (height > 0 && eligible(row, root)) hibernate(row, height);
      }
    }
  }, { root, rootMargin: MARGIN });
  const observed = new Set();
  const watch = (node) => {
    if (isRow(node) && !observed.has(node)) { observed.add(node); io.observe(node); }
  };
  const unwatch = (node) => {
    if (observed.has(node) && node.parentNode !== root) {
      observed.delete(node);
      io.unobserve(node);
      // A removed row may be re-inserted elsewhere (moved) or kept by a
      // cache; give it back its subtree.
      wakeRow(node);
    }
  };
  for (const child of Array.from(root.children)) watch(child);
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.removedNodes) unwatch(n);
      for (const n of r.addedNodes) watch(n);
    }
  });
  mo.observe(root, { childList: true });
  // When the transcript's inline width changes (e.g. phone rotation or
  // desktop window resize), wrapped text heights change too. Invalidate
  // cached measurements and wake hibernated rows so stale fixed heights
  // don't clip or leave empty gaps when the user scrolls back through them.
  let lastWidth = root.clientWidth || 0;
  let widthRo = null;
  if (typeof ResizeObserver === 'function') {
    widthRo = new ResizeObserver(() => {
      const nextWidth = root.clientWidth || 0;
      if (!nextWidth || nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      for (const row of observed) {
      row._measuredHeight = 0;
      if (!row._hibernated) row.style.containIntrinsicSize = '';
      }
    });
    widthRo.observe(root);
  }
  return {
    dispose() {
      if (widthRo) widthRo.disconnect();
      mo.disconnect();
      io.disconnect();
      observed.clear();
      wakeAll(root);
    },
  };
}
