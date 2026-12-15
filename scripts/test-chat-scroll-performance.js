'use strict';
// Chat transcript scroll performance and geometry.
//
// The cases below pin the transcript's two scroll contracts: one coalesced
// layout read per frame while tokens stream, and a scroll position that only
// the user moves. The last case covers windowing, which had a silent version of
// the second one: a row skipped by `content-visibility: auto` reports the
// stylesheet's 120px placeholder, so pinning an observer entry's box gave a
// long chat a scrollHeight of a fifth of its content.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

(async () => {
  const { afterTranscriptAppend, pinTranscriptAfterSettle, cancelTranscriptPin, scrollTranscriptToBottom, syncTranscriptFollow, trackUserScrollIntent, scrollToTranscriptRow, scrollTranscriptToTop } = await import('../frontend/src/components/chat/scroll.js');
  const queue = new Map();
  let nextId = 0;
  global.requestAnimationFrame = (fn) => { queue.set(++nextId, fn); return nextId; };
  global.cancelAnimationFrame = (id) => queue.delete(id);
  const frame = () => { const callbacks = [...queue.values()]; queue.clear(); callbacks.forEach((fn) => fn()); };
  let reads = 0, writes = 0, height = 1000, top = 400;
  const el = {
    get scrollHeight() { reads++; return height; },
    get scrollTop() { return top; },
    set scrollTop(value) { writes++; top = value; },
    clientHeight: 500
  };
  const refs = { transcript: { current: el }, pinnedToBottom: { current: true }, pendingCount: { current: 0 }, jumpBtn: { current: null } };
  for (let i = 0; i < 100; i++) afterTranscriptAppend(refs, false);
  // Resize and mutation notifications must reuse the same callback.
  pinTranscriptAfterSettle(refs);
  assert.equal(queue.size, 1);
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  frame();
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.equal(top, 500);
  assert.equal(syncTranscriptFollow(refs, top), false, 'a pin scroll does not trigger older-page loading');
  height = 1300; // late image/tool expansion
  pinTranscriptAfterSettle(refs);
  frame();
  assert.equal(top, 800);
  assert.equal(syncTranscriptFollow(refs, 650), true, 'a scroll that missed the pin target is processed');
  frame(); frame();
  assert.equal(queue.size, 0);
  console.log('PASS 100 deltas share one frame, one height read and one write; late growth follows');

  height = 1500;
  pinTranscriptAfterSettle(refs);
  refs.pinnedToBottom.current = false;
  const before = writes;
  frame();
  assert.equal(writes, before);
  for (let i = 0; i < 100; i++) afterTranscriptAppend(refs, false);
  assert.equal(queue.size, 0);
  afterTranscriptAppend(refs, true);
  assert.equal(refs.pendingCount.current, 1);
  scrollTranscriptToBottom(refs);
  assert.equal(refs.pendingCount.current, 0);
  frame();
  assert.equal(top, 1000);
  refs._insertAnchor = {};
  frame();
  assert.equal(queue.size, 0);
  refs._insertAnchor = null;
  pinTranscriptAfterSettle(refs);
  cancelTranscriptPin(refs);
  assert.equal(queue.size, 0);
  pinTranscriptAfterSettle(refs);
  refs.transcript.current = null;
  frame();
  assert.equal(queue.size, 0);
  console.log('PASS unpin, jump, pagination suspension, cancellation and detached views');

  // The virtual list must land at the bottom before the first animation
  // frame, including when a header arrives after the messages.
  const { pinTranscriptLayout } = await import('../frontend/src/components/chat/scroll.js');
  const page = { scrollHeight: 2200, clientHeight: 500, scrollTop: 0 };
  const opening = { transcript: { current: page }, pinnedToBottom: { current: true } };
  pinTranscriptLayout(opening);
  assert.equal(page.scrollTop, 1700);
  assert.equal(syncTranscriptFollow(opening, page.scrollTop), false, 'initial pin is not a request for older history');
  page.scrollHeight += 160;
  pinTranscriptLayout(opening);
  assert.equal(page.scrollTop, 1860);
  // Any further scroll write is a regression, even at the same position.
  Object.defineProperty(page, 'scrollTop', { writable: false });
  pinTranscriptLayout(opening);
  page.scrollHeight += 100;
  opening._scrollIntent = { isActiveInput: () => true };
  pinTranscriptLayout(opening);
  opening._scrollIntent = { isActiveInput: () => false, inDragMomentum: () => true };
  pinTranscriptLayout(opening);
  opening._scrollIntent = null;
  opening.pinnedToBottom.current = false;
  pinTranscriptLayout(opening);
  assert.equal(page.scrollTop, 1860);
  assert.equal(queue.size, 0);
  console.log('PASS virtual layout lands before paint without overriding user input');

  // Execute the production observer effect and check row tracking without
  // a browser dependency. Nested mutations must never enumerate all rows.
  const source = fs.readFileSync(path.join(__dirname, '../frontend/src/components/chat/useChatState.js'), 'utf8');
  const start = source.indexOf('  useEffect(() => {\n    const el = transcript.current;');
  const end = source.indexOf('  }, [projectDir, chatId]);', start) + '  }, [projectDir, chatId]);'.length;
  let cleanup, mutation, resize, scans = 0, cancelled = false, intentDisposed = false;
  const observed = new Set();
  // The real windowing module starts observing this row, so it needs the small
  // amount of DOM it touches (a document to measure against, a box to read).
  const fakeDoc = {
    defaultView: { getComputedStyle: () => ({ contentVisibility: 'visible' }) },
    createDocumentFragment: () => ({ children: [], appendChild(n) { this.children.push(n); } })
  };
  const row = {
    nodeType: 1,
    ownerDocument: fakeDoc,
    style: {},
    classList: { contains: () => false },
    matches: () => false,
    querySelector: () => null,
    setAttribute() {}, removeAttribute() {},
    insertBefore() {}, get firstChild() { return null; },
    get nextElementSibling() { return null; },
    getBoundingClientRect: () => ({ height: 40 })
  };
  const transcriptEl = { get children() { scans++; return [row]; }, addEventListener() {}, removeEventListener() {} };
  row.parentNode = transcriptEl;
  const context = vm.createContext({
    useEffect: (fn) => { cleanup = fn(); }, transcript: { current: transcriptEl }, refs: {}, projectDir: '/test', chatId: 'test',
    ResizeObserver: class { constructor(fn) { resize = fn; } observe(node) { observed.add(node); } unobserve(node) { observed.delete(node); } disconnect() { observed.clear(); } },
    MutationObserver: class { constructor(fn) { mutation = fn; } observe() {} disconnect() {} },
    IntersectionObserver: class { constructor() {} observe() {} unobserve() {} disconnect() {} },
    pinTranscriptAfterSettle() {}, cancelTranscriptPin() { cancelled = true; },
    syncNavScrollbarLane() {},
    // Observe nothing: this harness runs the production effect to check row
    // tracking, not windowing (which its last case covers).
    createTranscriptWindow() { return { dispose() {} }; },
    trackUserScrollIntent() { return { isUserScroll: () => false, dispose() { intentDisposed = true; } }; }
  });
  vm.runInContext(source.slice(start, end), context);
  assert.equal(scans, 1);
  for (let i = 0; i < 100; i++) mutation([{ type: 'characterData', target: row }, { type: 'childList', target: row }]);
  assert.equal(scans, 1);
  const added = { nodeType: 1, parentNode: transcriptEl };
  mutation([{ type: 'childList', target: transcriptEl, addedNodes: [added], removedNodes: [] }]);
  assert.equal(observed.has(added), true);
  row.parentNode = null;
  mutation([{ type: 'childList', target: transcriptEl, addedNodes: [], removedNodes: [row] }]);
  assert.equal(observed.has(row), false);
  resize();
  cleanup();
  assert.equal(observed.size, 0);
  assert.equal(cancelled, true);
  assert.equal(intentDisposed, true);
  console.log('PASS nested text changes do not scan transcript rows; added/removed observers are cleaned up');

  // Only user input may unpin. A browser-caused scroll (content-visibility
  // clamp, scroll anchoring, streaming growth) must keep following.
  const listeners = {};
  const target = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || new Set()).add(fn); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn); }
  };
  const fire = (type, ev = {}) => { for (const fn of listeners[type] || []) fn(ev); };
  let clock = 1000;
  const intent = trackUserScrollIntent(target, { now: () => clock });
  assert.equal(intent.isUserScroll(), false, 'no input -> not a user scroll');
  fire('wheel', { deltaY: 120 });
  assert.equal(intent.isUserScroll(), false, 'a downward wheel cannot leave the bottom');
  fire('wheel', { deltaY: -120 });
  assert.equal(intent.isUserScroll(), true, 'an upward wheel counts');
  clock += 1000;
  assert.equal(intent.isUserScroll(), false, 'intent window expires');
  fire('touchstart');
  clock += 5000;
  assert.equal(intent.isUserScroll(), true, 'a held touch counts however long');
  fire('touchend');
  clock += 200;
  assert.equal(intent.isUserScroll(), true, 'momentum right after touchend counts');
  clock += 200;
  assert.equal(intent.isUserScroll(), true, 'each momentum scroll extends the window');
  clock += 1000;
  assert.equal(intent.isUserScroll(), false, 'momentum over');
  fire('pointerdown');
  clock += 5000;
  assert.equal(intent.isUserScroll(), true, 'a held pointer (scrollbar thumb) counts however long');
  fire('pointerup');
  clock += 1000;
  assert.equal(intent.isUserScroll(), false, 'pointer release expires');
  fire('keydown', { key: 'a' });
  assert.equal(intent.isUserScroll(), false, 'typing is not scrolling');
  fire('keydown', { key: 'Home', target: { tagName: 'TEXTAREA' } });
  assert.equal(intent.isUserScroll(), false, 'caret keys in the composer do not count');
  fire('keydown', { key: 'End', target: { tagName: 'BODY' } });
  assert.equal(intent.isUserScroll(), false, 'downward keys do not count');
  fire('keydown', { key: 'PageUp', target: { tagName: 'BODY' } });
  assert.equal(intent.isUserScroll(), true, 'scroll keys count');
  intent.dispose();
  const remaining = Object.values(listeners).reduce((n, set) => n + set.size, 0);
  assert.equal(remaining, 0, 'dispose removes every listener');
  console.log('PASS only wheel/touch/key/pointer input unpins; momentum is attributed; listeners disposed');

  Object.assign(el, target, { getBoundingClientRect: () => ({ top: 0 }) });
  refs.transcript.current = el;
  refs._scrollIntent = trackUserScrollIntent(el, {
    now: () => clock,
    onTouchStart: () => cancelTranscriptPin(refs),
    onTouchRelease: () => pinTranscriptAfterSettle(refs)
  });
  const scroll = (to) => { top = to; syncTranscriptFollow(refs, top); };
  top = refs._lastScrollTop = height - el.clientHeight;
  refs.pinnedToBottom.current = true;
  fire('touchstart');
  height += 40;
  pinTranscriptAfterSettle(refs);
  assert.equal(queue.size, 0, 'a hold does not schedule any auto-follow writes');
  fire('touchend');
  frame();
  assert.equal(top, 1040, 'releasing without scrolling restores follow after growth');
  scroll(top);
  fire('wheel', { deltaY: -10 });
  scroll(top - 10);
  assert.equal(refs.pinnedToBottom.current, false, 'a scroll inside the old 48px band stops follow');
  assert.equal(queue.size, 0, 'unpin cancels the queued settle frame');
  afterTranscriptAppend(refs, true);
  scroll(1038);
  assert.equal(refs.pinnedToBottom.current, false, 'being near the bottom does not resume follow');
  assert.equal(refs.pendingCount.current, 1);
  scroll(1040);
  assert.equal(refs.pinnedToBottom.current, true, 'actually reaching the bottom resumes follow');
  assert.equal(refs.pendingCount.current, 0);

  const savedHeight = height;
  fire('touchstart', { touches: [{ clientY: 500 }] });
  fire('touchmove', { touches: [{ clientY: 460 }] });
  height += 40;
  fire('touchend', { touches: [] });
  // Even if a ResizeObserver/MutationObserver fires immediately after touchend
  // before the first momentum scroll event lands, auto-follow must yield to
  // the drag momentum window instead of yanking back to bottom.
  pinTranscriptAfterSettle(refs);
  assert.equal(queue.size, 0, 'releasing a drag/flick does not queue an auto-follow write that kills momentum');
  top -= 10;
  const writesBeforeDrag = writes;
  frame();
  assert.equal(writes, writesBeforeDrag, 'drag release leaves momentum untouched');
  scroll(top);
  assert.equal(refs.pinnedToBottom.current, false, 'drag upward unpins');

  // Non-user clamp back to bottom (e.g. viewport grew when keyboard closed or
  // card collapsed) re-pins even though scrollTop moved down or stayed equal.
  clock += 1000;
  height = 1000;
  scroll(500);
  assert.equal(refs.pinnedToBottom.current, true, 'non-user clamp to bottom re-pins');
  height = savedHeight;
  top = refs._lastScrollTop = height - el.clientHeight;
  scroll(top);

  // Sub-pixel max scrollTop clamping (e.g. HiDPI/fractional zoom where
  // scrollTop clamps 1.4px short of scrollHeight - clientHeight) must settle
  // cleanly instead of spinning all 240 frames or mis-detecting an upward scroll.
  {
    let clampedTop = 400;
    let clampedWrites = 0;
    const clampedEl = {
      get scrollHeight() { return 1000; },
      get clientHeight() { return 500; },
      get scrollTop() { return clampedTop; },
      set scrollTop(v) { clampedWrites++; clampedTop = Math.min(498.6, v); }
    };
    const cRefs = {
      transcript: { current: clampedEl },
      pinnedToBottom: { current: true },
      pendingCount: { current: 0 },
      jumpBtn: { current: null },
      _lastScrollTop: 400
    };
    pinTranscriptAfterSettle(cRefs);
    frame();
    assert.equal(clampedWrites, 1, 'clamped pin writes once');
    assert.equal(clampedTop, 498.6);
    assert.equal(syncTranscriptFollow(cRefs, clampedTop), false, 'clamped pin scroll is recognized as programmatic');
    frame(); frame();
    assert.equal(clampedWrites, 1, 'clamped pin settles instead of spinning');
    assert.equal(queue.size, 0);
  }

  fire('touchstart');
  fire('touchend');
  height += 40;
  top -= 10; // native position changed, but the scroll event has not fired
  const writesBeforeGesture = writes;
  frame();
  assert.equal(writes, writesBeforeGesture, 'a queued pin cannot write over upward momentum');
  assert.equal(refs.pinnedToBottom.current, false);
  assert.equal(top, 1030);
  scroll(top);
  scrollTranscriptToBottom(refs);
  frame();
  assert.equal(top, 1080, 'Latest still overrides the history position');
  assert.equal(refs.pinnedToBottom.current, true);
  console.log('PASS slow scrolls and touch momentum win over auto-follow, which resumes at the bottom');

  // A run jump can correct for a late layout shift, but the correction
  // shouldn't reverse a new gesture or a second navigation command.
  let offset = 400;
  const rowTarget = { isConnected: true, getBoundingClientRect: () => ({ top: offset - top }) };
  assert.equal(scrollToTranscriptRow(refs, rowTarget), true);
  assert.equal(top, 394);
  offset += 40;
  frame();
  assert.equal(top, 434, 'a late layout shift is corrected while idle');
  fire('wheel', { deltaY: 10 });
  scroll(450);
  frame();
  assert.equal(top, 450, 'new downward input takes priority over alignment too');
  scrollToTranscriptRow(refs, rowTarget);
  scrollTranscriptToTop(refs);
  frame();
  assert.equal(top, 0, 'new navigation cancels an older alignment');
  assert.equal(queue.size, 0);
  refs._scrollIntent.dispose();
  console.log('PASS a settling jump yields to new input or navigation');

  // The rail's offset is driven by the lane the transcript's scrollbar
  // actually takes. Measure it, never assume the breakpoint's 10px: an
  // overlay scrollbar (every phone) reserves nothing, and a classic one is
  // as wide as the platform makes it.
  const { syncNavScrollbarLane } = await import('../frontend/src/components/chat/scroll.js');
  function laneHarness(metrics) {
    const style = new Map();
    const box = {
      style: {
        getPropertyValue: (name) => (style.has(name) ? style.get(name) : ''),
        setProperty(name, value) { style.set(name, value); }
      }
    };
    const el = Object.assign({ parentElement: box }, metrics);
    return { refs: { transcript: { current: el } }, style, box };
  }
  {
    // A classic bar with the reserved gutter: 10px on the right only.
    const h = laneHarness({ offsetWidth: 768, clientWidth: 748, clientLeft: 10 });
    syncNavScrollbarLane(h.refs);
    assert.equal(h.style.get('--nav-scrollbar'), '10px', 'the reserved right lane is published');
  }
  {
    // Overlay scrollbar: no lane at all, so the rail keeps the frame edge.
    const h = laneHarness({ offsetWidth: 390, clientWidth: 390, clientLeft: 0 });
    syncNavScrollbarLane(h.refs);
    assert.equal(h.style.get('--nav-scrollbar'), '0px', 'an overlay scrollbar reserves nothing');
  }
  {
    // No gutter reserved, but a classic bar still takes its own slice.
    const h = laneHarness({ offsetWidth: 768, clientWidth: 758, clientLeft: 0 });
    syncNavScrollbarLane(h.refs);
    assert.equal(h.style.get('--nav-scrollbar'), '10px', 'a bar without a gutter still counts');
  }
  {
    // A left border must not be mistaken for the scrollbar's lane.
    const h = laneHarness({ offsetWidth: 768, clientWidth: 758, clientLeft: 1 });
    syncNavScrollbarLane(h.refs);
    assert.equal(h.style.get('--nav-scrollbar'), '9px', 'the left inset is not counted as the lane');
  }
  {
    // Detached view: no transcript, no write, and no throw.
    const write = () => { throw new Error('must not write'); };
    syncNavScrollbarLane({ transcript: { current: null } });
    syncNavScrollbarLane({ transcript: { current: { parentElement: null, style: { setProperty: write } } } });
  }
  console.log('PASS the scrollbar lane is measured from the live scroller, not assumed from a breakpoint');

  // Windowing must pin a row's REAL height, and must publish it as the row's
  // intrinsic size. `content-visibility: auto` reports the transcript's 120px
  // placeholder for a skipped row, and believing that made a long chat's
  // scrollHeight a fraction of its content (measured in Chrome: 23k px for 92k
  // px of rows), so content moved under the reader as rows were skipped and
  // rendered again.
    {
      const { createTranscriptWindow } = await import('../frontend/src/components/chat/windowing.js');
      // The 120px `contain-intrinsic-size` the transcript's stylesheet declares.
      const PLACEHOLDER = 120;

      // A fresh fragment per hibernation, like a real document: taking a node
      // into one removes it from the row it came from. The rows that sink into
      // one are what `wakeRow` hands back.
      const doc = {};
      doc.createDocumentFragment = () => ({
        children: [],
        appendChild(n) {
          if (n && n._owner) n._owner.children = n._owner.children.filter((x) => x !== n);
          this.children.push(n);
        }
      });
      // `followsContentVisibility` reads the computed style from the document.
      doc.defaultView = { getComputedStyle: () => ({ contentVisibility: 'auto' }) };

      // A row with just enough DOM behaviour: children that move into the
      // hibernation fragment, following siblings for the keep-the-tail rule,
      // and a `content-visibility: auto` box that reports the placeholder while
      // the browser has not rendered the row.
      function makeRow(realHeight, { rendered = false } = {}) {
        const kid = {};
        const row = {
          nodeType: 1,
          parentNode: null,
          children: [kid],                     // the row's subtree
          _rendered: rendered,
          _inline: { height: '', minHeight: '', containIntrinsicSize: '', cv: '' },
          classList: { contains: (c) => c === 'chat-msg' },
          matches: () => false,
          querySelector: () => null,
          ownerDocument: doc,
          setAttribute(name) { row['attr:' + name] = true; },
          removeAttribute(name) { delete row['attr:' + name]; },
          insertBefore(node, ref) { row.children = node.children.concat(row.children); return ref; },
          get firstChild() { return row.children[0] || null; },
          get nextElementSibling() {
            const siblings = row.parentNode ? row.parentNode.children : [];
            const i = siblings.indexOf(row);
            return i < 0 ? null : (siblings[i + 1] || null);
          },
          get offsetHeight() { return realHeight; },
          getBoundingClientRect() {
            if (row._hibernated) return { height: realHeight };
            // A row with no children left has nothing to lay out.
            if (!row.children.length) return { height: PLACEHOLDER };
            const laidOpen = row.style.contentVisibility === 'visible';
            // Unrendered and not laid open => the browser skips it.
            return { height: (!laidOpen && !row._rendered) ? PLACEHOLDER : realHeight };
          }
        };
        kid._owner = row;
        row.style = {
          get height() { return row._inline.height; }, set height(v) { row._inline.height = v; },
          get minHeight() { return row._inline.minHeight; }, set minHeight(v) { row._inline.minHeight = v; },
          get containIntrinsicSize() { return row._inline.containIntrinsicSize; },
          set containIntrinsicSize(v) { row._inline.containIntrinsicSize = v; },
          get contentVisibility() { return row._inline.cv; },
          // Laying a row open for a measurement is what renders it, so it is
          // also what the browser remembers its size from afterwards.
          set contentVisibility(v) { row._inline.cv = v; if (v === 'visible') row._rendered = true; }
        };
        return row;
      }

      const root = { children: [], nodeType: 1 };
      let ioCallback;
      const observedRows = new Set();
      const g = globalThis;
      const prevIO = g.IntersectionObserver;
      const prevMO = g.MutationObserver;
      g.IntersectionObserver = class {
        constructor(fn) { ioCallback = fn; }
        observe(n) { observedRows.add(n); }
        unobserve(n) { observedRows.delete(n); }
        disconnect() { observedRows.clear(); }
      };
      g.MutationObserver = class { constructor() {} observe() {} disconnect() {} };
      try {
        const tall = makeRow(3870);
        const short = makeRow(40);
        const rendered = makeRow(200, { rendered: true });
        // The newest rows never hibernate (the stream finalises their meta
        // lines), so a row only hibernates with KEEP_TAIL rows below it.
        const tail = [makeRow(300, { rendered: true }), makeRow(300, { rendered: true }),
          makeRow(300, { rendered: true }), makeRow(300, { rendered: true })];
        for (const r of [tall, short, rendered, ...tail]) { r.parentNode = root; root.children.push(r); }
        const win = createTranscriptWindow(root);
        assert.equal(observedRows.size, 7, 'every row is observed');

        // The first three leave the observer band (none is intersecting).
        ioCallback([
          { target: tall, isIntersecting: false, boundingClientRect: { height: PLACEHOLDER } },
          { target: short, isIntersecting: false, boundingClientRect: { height: PLACEHOLDER } },
          { target: rendered, isIntersecting: false, boundingClientRect: { height: 200 } }
        ]);
        assert.equal(tall.style.height, '3870px', 'a tall unrendered row pins its real height, not 120px');
        assert.equal(short.style.height, '40px', 'a short unrendered row pins its real height, not 120px');
        assert.equal(rendered.style.height, '200px', 'a rendered row pins the height it measures');
        assert.equal(tall.style.containIntrinsicSize, '3870px', 'the real height is published as the intrinsic size');
        assert.equal(short.style.containIntrinsicSize, '40px', 'a short row publishes its own size');
        assert.equal(rendered.style.containIntrinsicSize, '200px', 'a rendered row publishes its size too');
        assert.equal(tall['attr:data-hibernated'], true, 'rows outside the band still hibernate');

        // The whole point: while skipped, a row still reports the height it
        // really has, so the scroller's geometry no longer depends on which
        // rows happen to be off-screen.
        assert.equal(tall.getBoundingClientRect().height, 3870,
          'a skipped row reports its own height, not the 120px placeholder');
        assert.equal(short.getBoundingClientRect().height, 40,
          'a skipped short row reports 40px, not the 120px placeholder');

        // A hibernated row is never re-measured: that would only pick up the
        // `overflow: hidden` box its hibernated style gives it.
        const pinned = tall.style.height;
        ioCallback([{ target: tall, isIntersecting: false, boundingClientRect: { height: PLACEHOLDER } }]);
        assert.equal(tall.style.height, pinned, 'a hibernated row keeps the height it was measured at');

        // Waking drops the marker and restores the inline height it had.
        ioCallback([{ target: tall, isIntersecting: true, boundingClientRect: { height: PLACEHOLDER } }]);
        assert.equal(tall['attr:data-hibernated'], undefined, 'a row back in the band wakes');
        assert.equal(tall.style.height, '', 'wake restores the inline height the row had');
        assert.equal(tall.getBoundingClientRect().height, 3870, 'the woken row is its real size again');

        // An already-measured row re-entering or leaving the band must NOT
        // toggle `contentVisibility` or force a synchronous reflow during scroll.
        let cvToggles = 0;
        const origCvDesc = Object.getOwnPropertyDescriptor(tall.style, 'contentVisibility');
        Object.defineProperty(tall.style, 'contentVisibility', {
        get: origCvDesc.get,
        set(v) { cvToggles++; origCvDesc.set.call(this, v); }
        });
        ioCallback([{ target: tall, isIntersecting: false, boundingClientRect: { height: 3870 } }]);
        assert.equal(cvToggles, 0, 're-hibernating an already-measured row avoids forced content-visibility reflow');
        assert.equal(tall['attr:data-hibernated'], true, 're-hibernated row still hibernates');
        assert.equal(tall.style.height, '3870px', 're-hibernated row keeps exact height');
        win.dispose();
      } finally {
        g.IntersectionObserver = prevIO;
        g.MutationObserver = prevMO;
      }
      console.log('PASS windowing pins real row heights and publishes them, so skipped rows stop reporting the 120px placeholder');
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
