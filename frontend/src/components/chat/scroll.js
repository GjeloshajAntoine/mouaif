// mouaif web — Chat transcript scroll helpers
//
// The transcript auto-scrolls to the newest message on every append
// while the user is "pinned" to the bottom. Scrolling up stops following:
// Next enables and Latest appears with a counter of new rows. Tapping
// Latest (or scrolling back to the bottom) re-pins.

// scrollHeight/clientHeight round to whole pixels, but scrollTop can be
// fractional (and on HiDPI/fractional zoom max scrollTop can land slightly
// below scrollHeight - clientHeight due to independent rounding). This
// tolerance absorbs sub-pixel rounding without acting as a snap-to-bottom band.
const BOTTOM_EPSILON = 2;

// trackUserScrollIntent(el, opts?) -> input and touch state + dispose()
//
// Whether the scroll event being handled was caused by the user. Not every
// scroll event is: the browser also moves `scrollTop` itself — clamping it
// when off-screen `content-visibility` rows collapse to their placeholder
// height, scroll anchoring when a row above the viewport resizes — and a
// streaming reply can grow `scrollHeight` between our pin and the event
// being dispatched. Treating any such event as "the user scrolled up"
// unpinned the transcript mid-stream, so the reply ran on below the fold
// with nothing left to follow it.
//
// So only real input that can take the view AWAY from the bottom unpins: an
// upward wheel, an upward scroll key, a touch drag, or a pointer press on
// the transcript (scrollbar drag). Touch and pointer are direction-ambiguous
// and always count. A downward wheel or key cannot mean "leave the bottom",
// so it does not open the window — otherwise a browser clamp landing right
// after the user scrolls back down would unpin them again. The window
// extends on every scroll event inside it so touch momentum, which keeps
// scrolling after `touchend`, stays attributed to the user.
const USER_SCROLL_UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
const USER_SCROLL_DOWN_KEYS = new Set(['ArrowDown', 'PageDown', 'End']);
const USER_SCROLL_WINDOW_MS = 250;
export function trackUserScrollIntent(el, { now = () => Date.now(), onTouchStart: onTouchStartCb, onTouchRelease } = {}) {
  let touching = false;
  let pointerHeld = false;
  let until = -Infinity;
  let dragReleaseUntil = -Infinity;
  let version = 0;
  let touchMoved = false;
  let touchStartY = null;
  const mark = () => { until = now() + USER_SCROLL_WINDOW_MS; };
  const markInput = () => { version++; mark(); };
  const onWheel = (e) => {
    if (e.deltaY === 0) return;
    version++;
    if (e.deltaY < 0) {
      mark();
      onTouchStartCb?.();
    }
  };
  const onTouchStart = (e) => {
    touching = true;
    touchMoved = false;
    touchStartY = e && e.touches && e.touches[0] ? e.touches[0].clientY : null;
    markInput();
    onTouchStartCb?.();
  };
  const onTouchMove = (e) => {
    if (touchStartY != null && e && e.touches && e.touches[0]) {
      if (Math.abs(e.touches[0].clientY - touchStartY) >= 4) touchMoved = true;
    } else {
      touchMoved = true;
    }
    markInput();
  };
  const onTouchEnd = (e) => {
    if (e.touches?.length) return;
    const wasDrag = touchMoved;
    touching = false;
    touchMoved = false;
    touchStartY = null;
    mark();
    if (wasDrag) {
      dragReleaseUntil = now() + USER_SCROLL_WINDOW_MS;
      return;
    }
    // Only resume auto-follow immediately when the user merely held/tapped
    // without dragging. If they dragged/flicked, let the compositor's scroll
    // momentum run instead of scheduling a rAF write that can cancel the fling.
    onTouchRelease?.();
  };
  const onPointerDown = () => {
    pointerHeld = true;
    markInput();
    onTouchStartCb?.();
  };
  const onPointerRelease = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    mark();
  };
  // Listen on the document for scroll keys, but skip keys typed into a
  // field (Home/arrows in the composer move the caret).
  const onKey = (e) => {
    const space = e.key === ' ' || e.key === 'Spacebar';
    const up = USER_SCROLL_UP_KEYS.has(e.key) || (e.shiftKey && space);
    if (!up && !space && !USER_SCROLL_DOWN_KEYS.has(e.key)) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    version++;
    if (up) mark();
  };
  const keyTarget = el.ownerDocument || el;
  const winTarget = keyTarget.defaultView || keyTarget;
  const opts = { passive: true };
  el.addEventListener('wheel', onWheel, opts);
  el.addEventListener('touchstart', onTouchStart, opts);
  el.addEventListener('touchmove', onTouchMove, opts);
  el.addEventListener('touchend', onTouchEnd, opts);
  el.addEventListener('touchcancel', onTouchEnd, opts);
  el.addEventListener('pointerdown', onPointerDown, opts);
  winTarget.addEventListener('pointerup', onPointerRelease, opts);
  winTarget.addEventListener('pointercancel', onPointerRelease, opts);
  keyTarget.addEventListener('keydown', onKey);
  return {
    inputVersion() { return version; },
    // A finger or pointer (scrollbar drag) is actively held on the transcript.
    isTouching() { return touching; },
    isPointerHeld() { return pointerHeld; },
    isDraggingTouch() { return touching && touchMoved; },
    // Whether the user just ended a drag/flick and momentum may still be
    // starting in the compositor — auto-follow must not write `scrollTop`
    // while this window is open, or it cancels the fling.
    inDragMomentum() { return !touching && now() <= dragReleaseUntil; },
    clearDragMomentum() { dragReleaseUntil = -Infinity; },
    isUserScroll() {
      if (touching || pointerHeld) return true;
      if (now() > until) return false;
      mark();
      return true;
    },
    isActiveInput() {
      return touching || pointerHeld || now() <= until;
    },
    dispose() {
      el.removeEventListener('wheel', onWheel, opts);
      el.removeEventListener('touchstart', onTouchStart, opts);
      el.removeEventListener('touchmove', onTouchMove, opts);
      el.removeEventListener('touchend', onTouchEnd, opts);
      el.removeEventListener('touchcancel', onTouchEnd, opts);
      el.removeEventListener('pointerdown', onPointerDown, opts);
      winTarget.removeEventListener('pointerup', onPointerRelease, opts);
      winTarget.removeEventListener('pointercancel', onPointerRelease, opts);
      keyTarget.removeEventListener('keydown', onKey);
    }
  };
}

// noteTranscriptScroll(refs, now?)
//
// Stamp the time of the latest transcript scroll event. Called from the
// scroll listener; read by whenTranscriptScrollIdle.
export function noteTranscriptScroll(refs, now = Date.now()) {
  refs._lastScrollAt = now;
}

// whenTranscriptScrollIdle(refs, opts?) -> Promise<void>
//
// Resolve once the transcript has stopped moving: no finger on it and no
// scroll event for `quietMs`. Older-page prepends wait on this before they
// write the compensating `scrollTop`. On WebKit (Safari, every iOS browser)
// a programmatic `scrollTop` write during touch momentum cancels the fling
// and the view lurches, so a page landing mid-swipe made history jump.
// Bounded by `maxMs` so a transcript that never goes quiet cannot starve
// pagination.
export function whenTranscriptScrollIdle(refs, opts = {}) {
  const quietMs = opts.quietMs == null ? 160 : opts.quietMs;
  const maxMs = opts.maxMs == null ? 3000 : opts.maxMs;
  const now = opts.now || (() => Date.now());
  const wait = opts.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const start = now();
  const busy = () => {
    const intent = refs._scrollIntent;
    if (intent && typeof intent.isTouching === 'function' && intent.isTouching()) return true;
    return typeof refs._lastScrollAt === 'number' && now() - refs._lastScrollAt < quietMs;
  };
  return (async () => {
    while (busy() && now() - start < maxMs) await wait(Math.max(16, quietMs / 2));
  })();
}

// scrollTranscriptToBottom(refs)
//
// Pin to the bottom and clear the pending counter. Pin again on the
// next frame so streaming subagent output (which expands after this
// tick) doesn't stop a few pixels above the newest content.
export function scrollTranscriptToBottom(refs) {
  const el = refs.transcript.current;
  if (!el) return;
  cancelTranscriptPin(refs);
  // Latest is explicit: clear any lingering drag-momentum window and don't
  // mistake the current history position for a new upward scroll.
  refs._scrollIntent?.clearDragMomentum?.();
  refs._lastScrollTop = el.scrollTop;
  refs.pinnedToBottom.current = true;
  refs.pendingCount.current = 0;
  updateJumpButton(refs);
  pinTranscriptAfterSettle(refs);
}

// pinTranscriptAfterSettle(refs)
//
// Re-pin to the bottom once the transcript has finished reflowing.
// A single `scrollTop = scrollHeight` pins against the PRE-layout
// height; content that grows a frame or two later (markdown code
// blocks, reflowing tool cards, image decode, font metrics) leaves the
// view a few pixels above the newest row with no further append to
// re-trigger a pin — the last element ends up half-visible below the
// fold. Schedule a short, bounded run of rAF checkpoints that re-pin
// while the content keeps growing and stop once the layout is stable.
// Only runs while still pinned (a user scroll-up cancels it) and
// while no chunked render is in flight (that path owns the scroll).
// Key by the stable transcript ref, not the refs bag (rebuilt by Preact).
const pendingPins = new WeakMap();
const pendingAlignments = new WeakMap();
const programmedTops = new WeakMap();
function isTranscriptPinScroll(refs, top) {
  const expected = programmedTops.get(refs.transcript);
  programmedTops.delete(refs.transcript);
  return expected != null && Math.abs(expected - top) <= BOTTOM_EPSILON;
}

export function cancelTranscriptPin(refs) {
  pendingAlignments.delete(refs.transcript);
  programmedTops.delete(refs.transcript);
  const pending = pendingPins.get(refs.transcript);
  if (!pending) return;
  cancelAnimationFrame(pending.frame);
  pendingPins.delete(refs.transcript);
}

function setPinnedTop(refs, el, bottom) {
  el.scrollTop = bottom;
  const landed = el.scrollTop;
  programmedTops.set(refs.transcript, landed);
  refs._lastScrollTop = landed;
  return landed;
}

// A virtual page or its header can change the entire scroll range in one
// layout. Align it before paint, but never override a gesture in progress.
export function followsTranscriptLayout(refs) {
  return !!refs?.pinnedToBottom?.current && !refs._suspendScrollPin && !refs._insertAnchor &&
    !refs._scrollIntent?.isActiveInput() && !refs._scrollIntent?.inDragMomentum();
}

export function pinTranscriptLayout(refs) {
  const el = refs?.transcript?.current;
  if (!el || !followsTranscriptLayout(refs)) return;
  const bottom = el.scrollHeight - el.clientHeight;
  if (bottom - el.scrollTop >= BOTTOM_EPSILON) setPinnedTop(refs, el, bottom);
}

export function pinTranscriptAfterSettle(refs) {
  const el = refs.transcript.current;
  const intent = refs._scrollIntent;
  if (!el || !refs.pinnedToBottom.current || refs._suspendScrollPin || refs._insertAnchor || intent?.isTouching() || intent?.isPointerHeld?.() || intent?.inDragMomentum?.()) return;
  const existing = pendingPins.get(refs.transcript);
  if (existing && existing.el === el) {
    existing.stableFrames = 0;
    return;
  }
  cancelTranscriptPin(refs);
  const pending = { el, frame: null, stableFrames: 0, frames: 0 };
  pendingPins.set(refs.transcript, pending);
  function step() {
    if (pendingPins.get(refs.transcript) !== pending) return;
    if (!refs.pinnedToBottom.current || refs.transcript.current !== el || refs._suspendScrollPin || refs._insertAnchor) {
      pendingPins.delete(refs.transcript);
      return;
    }
    // All layout reads happen once per frame, after the token burst. Share
    // this scheduler with mutation/resize observers rather than repinning
    // independently for every source of content growth.
    const height = el.scrollHeight;
    const top = el.scrollTop;
    const viewport = el.clientHeight;
    const gap = height - top - viewport;
    // A compositor scroll can already be reflected in scrollTop before its
    // event reaches us. Don't write over it and interrupt the gesture.
    if (unpinForUserScroll(refs, top, refs._lastScrollTop, gap)) return;
    if (refs._scrollIntent?.isTouching() || refs._scrollIntent?.isPointerHeld?.() || refs._scrollIntent?.inDragMomentum?.()) {
    // A touch hold, scrollbar drag, or just-released flick momentum must not
    // be overwritten by auto-follow.
    pendingPins.delete(refs.transcript);
    return;
    }
    if (gap < BOTTOM_EPSILON) {
    pending.stableFrames++;
    } else {
    pending.stableFrames = 0;
    const bottom = Math.max(0, height - viewport);
    // Use the clamped position so fractional zoom can't spin the settle loop.
    const landed = setPinnedTop(refs, el, bottom);
    if (Math.abs(landed - top) < 0.5 && height - landed - viewport < 4) {
      pending.stableFrames++;
    }
    }
    if (pending.stableFrames >= 2 || ++pending.frames >= 240) {
      pendingPins.delete(refs.transcript);
      return;
    }
    pending.frame = requestAnimationFrame(step);
  }
  pending.frame = requestAnimationFrame(step);
}

function unpinForUserScroll(refs, top, previousTop, gap) {
  if (gap < BOTTOM_EPSILON || !(top < previousTop) || !refs._scrollIntent?.isUserScroll()) return false;
  cancelTranscriptPin(refs);
  refs._lastScrollTop = top;
  refs.pinnedToBottom.current = false;
  updateJumpButton(refs);
  return true;
}

// Handle follow state separately from pagination. Reading history stays
// put, even just above the bottom, until the user actually returns there.
export function syncTranscriptFollow(refs, top) {
  const previousTop = refs._lastScrollTop;
  refs._lastScrollTop = top;
  if (isTranscriptPinScroll(refs, top)) return false;
  const pinned = refs.pinnedToBottom.current;
  // While moving up through history by user scroll there's no reason to
  // measure layout. If this wasn't user input (e.g. a viewport resize or
  // collapsed card clamped scrollTop to the bottom), still check whether
  // we're now at the bottom so Latest doesn't stay stuck visible.
  if (!pinned && top <= previousTop && refs._scrollIntent?.isUserScroll()) return true;
  const el = refs.transcript.current;
  const gap = el.scrollHeight - el.clientHeight - top;
  if (pinned) {
    if (gap >= BOTTOM_EPSILON && !unpinForUserScroll(refs, top, previousTop, gap)) pinTranscriptAfterSettle(refs);
  } else if (gap < BOTTOM_EPSILON) {
    refs.pinnedToBottom.current = true;
    refs.pendingCount.current = 0;
    updateJumpButton(refs);
  }
  return true;
}

// scrollToolBodyToBottomSoon(descendant)
//
// Pin the nearest .tool-card__body to the bottom, for the live preview hot
// paths (a subagent's nested activity and a shell command's output both stream
// into one).
//
// A naive pin reads `scrollHeight` and writes `scrollTop` — a forced layout —
// and schedules a second, identical pair on the next frame, which on a
// token-rate stream is two synchronous layouts per chunk: exactly what made a
// long build log stall the page. This version performs the scroll at most once
// per animation frame per body, so the caller's chunk handling stays free of
// layout reads, and bounds the re-pin run (240 frames) so a body that keeps
// growing cannot hold the frame loop open indefinitely.
const pendingBodyScrolls = new WeakMap();

// Bounded re-pin budget for one coalesced scroll. Generous enough to cover a
// frame or two of post-append reflow, small enough that a body growing every
// frame stops quickly once the stream goes quiet.
const MAX_BODY_SCROLL_FRAMES = 4;

export function scrollToolBodyToBottomSoon(descendant) {
  if (typeof requestAnimationFrame !== 'function') return;
  const body = descendant && descendant.closest && descendant.closest('.tool-card__body');
  if (!body) return;
  // Already scheduled for the upcoming frame: the pin is a single
  // `scrollTop = scrollHeight` and it will observe every node appended before
  // it runs, so a second chunk in the same frame needs no second schedule.
  if (pendingBodyScrolls.has(body)) return;
  const pending = { frames: 0, cancelled: false };
  pendingBodyScrolls.set(body, pending);
  function step() {
    // Cancelled while the frame was queued (the card was replaced by its
    // result, the transcript was rebuilt) — a browser rAF cannot be un-queued,
    // so the frame is neutralised here instead.
    if (pending.cancelled) return;
    // Forget a body that left the document rather than scrolling it.
    if (body.isConnected === false) {
      pendingBodyScrolls.delete(body);
      return;
    }
    body.scrollTop = body.scrollHeight;
    // Usually settled: the write above landed after the appends. If the body
    // is still short of the bottom, something reflowed later in this frame
    // (wrapped text, a decoded image), so follow up — bounded, so a body that
    // grows every frame cannot hold the loop open once the stream goes quiet.
    const settled = body.scrollHeight - body.scrollTop - body.clientHeight < 1;
    if (settled || ++pending.frames >= MAX_BODY_SCROLL_FRAMES) {
      pendingBodyScrolls.delete(body);
      return;
    }
    requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

// cancelToolBodyScroll(descendant)
//
// Neutralise a scheduled coalesced scroll. Called when a live preview is torn
// down (its card is replaced by the result body) so the queued frame cannot
// scroll nodes that are about to be removed. The frame itself still runs — a
// browser rAF cannot be un-queued — so it is flagged instead, and a later
// schedule for the same body starts from a fresh, unflagged entry.
export function cancelToolBodyScroll(descendant) {
  const body = descendant && descendant.closest && descendant.closest('.tool-card__body');
  if (!body) return;
  const pending = pendingBodyScrolls.get(body);
  if (pending) pending.cancelled = true;
  pendingBodyScrolls.delete(body);
}

// syncNavScrollbarLane(refs)
//
// The rail hangs off `.chat-view__transcript-box`, but the transcript
// scroller's scrollbar is painted inside that same box: in the lane
// `scrollbar-gutter: stable both-edges` reserves above the 48rem
// breakpoint, or simply in the slice of the content box a classic
// scrollbar takes below it. The rail's own right offset knew about
// neither, so on a frame narrow enough to hold it at the frame edge a
// pill overlapped the bar.
//
// Publish the lane the browser actually uses as `--nav-scrollbar`, which
// the rail reads in chat-transcript.css. Measured rather than assumed
// from the breakpoint: overlay scrollbars — every phone — reserve nothing,
// and a classic one is as wide as the platform makes it. Layout reads
// only, so this is safe to call from a ResizeObserver callback.
export function syncNavScrollbarLane(refs) {
  const el = refs.transcript.current;
  const box = el && el.parentElement;
  if (!el || !box) return;
  // `offsetWidth - clientWidth` is both lanes where a gutter is reserved.
  // Dropping the left one (`clientLeft`, the left border otherwise) leaves
  // the lane the scrollbar is actually painted in.
  const lane = Math.max(0, el.offsetWidth - el.clientWidth - el.clientLeft);
  const value = lane + 'px';
  if (box.style.getPropertyValue('--nav-scrollbar') !== value) box.style.setProperty('--nav-scrollbar', value);
}

// updateJumpButton(refs)
//
// Keep message navigation in fixed slots. While pinned, Next is disabled
// and Latest is hidden; reading history enables Next and shows Latest in
// its own slot, with a counter of rows that arrived in the meantime.
export function updateJumpButton(refs) {
  const pinned = refs.pinnedToBottom.current;
  const nav = refs.scrollNav && refs.scrollNav.current;
  if (nav) {
    const mode = pinned ? 'pinned' : 'free';
    if (nav.dataset.mode !== mode) nav.dataset.mode = mode;
    const hide = pinned && !refs._transcriptOverflows;
    if (nav.hidden !== hide) nav.hidden = hide;
    const next = nav.querySelector('.chat-view__nav-btn--next');
    if (next && next.disabled !== pinned) next.disabled = pinned;
  }
  const btn = refs.jumpBtn.current;
  if (!btn) return;
  // Returning to Latest hides this button. Keep keyboard focus in the
  // conversation rather than dropping it onto the page body.
  if (pinned && btn.ownerDocument?.activeElement === btn) {
    refs.transcript.current?.focus({ preventScroll: true });
  }
  btn.hidden = pinned;
  const label = btn.querySelector('.chat-view__jump-count');
  if (label) {
    const n = refs.pendingCount.current;
    const text = pinned || n <= 0 ? '' : (n > 99 ? '99+' : String(n));
    if (label.textContent !== text) label.textContent = text;
  }
}

// noteTranscriptScrollTop(refs, scrollTop)
//
// Called from the transcript scroll listener with the scrollTop it has
// already read (no extra layout read). A non-zero scrollTop means the
// content overflows, which is when the "previous message" arrow is
// worth showing while pinned.
export function noteTranscriptScrollTop(refs, scrollTop) {
  const overflows = scrollTop > 0;
  if (refs._transcriptOverflows === overflows) return;
  refs._transcriptOverflows = overflows;
  updateJumpButton(refs);
}

// findAdjacentMessage(tops, line, dir, slop?) -> index | -1
//
// Pure helper: given the ascending content-space tops of the message
// rows and the current reading line (scrollTop + padding), return the
// row to jump to. dir < 0 picks the last row starting above the line
// (the start of the row being read, or the one before it); dir > 0
// picks the first row starting below it.
export function findAdjacentMessage(tops, line, dir, slop = 4) {
  if (dir < 0) {
    for (let i = tops.length - 1; i >= 0; i--) if (tops[i] < line - slop) return i;
    return -1;
  }
  for (let i = 0; i < tops.length; i++) if (tops[i] > line + slop) return i;
  return -1;
}

// Gap kept between the transcript's top edge and a jumped-to row.
const NAV_TOP_GAP = 6;
// Smallest distance one arrow tap may move the view. A row starting just
// above the top edge (the one cut off there) would otherwise be the
// "previous" target, and the tap nudged the view only a few pixels.
// Keep message navigation deliberate, independent of the follow tolerance.
const NAV_MIN_STEP = 48;

// messageRows(el) — only navigable conversation message rows (excluding the
// top-level system-prompt header card, which also carries `.chat-msg`).
function messageRows(el) {
  const rows = [];
  for (const row of el.children) {
    if (row.dataset && row.dataset.sysPrompt !== undefined) continue;
    if (row.classList && row.classList.contains('chat-msg')) rows.push(row);
  }
  return rows;
}

function contentTop(el, row) {
  return row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

// scrollToAdjacentMessage(refs, dir)
//
// Step the transcript to the previous (dir -1) or next (dir 1) message
// row, aligning its top with the top of the transcript. Tool cards are
// skipped so an agentic turn steps between what was said, not every
// command. Past the last row it re-pins to the bottom; before the first
// it scrolls to the very top (which also triggers the older-page loader).
// Layout is only read on the tap, never on the scroll hot path.
export function scrollToAdjacentMessage(refs, dir) {
  const el = refs.transcript.current;
  if (!el) return;
  const rows = el._messageTops ? null : messageRows(el);
  const tops = rows ? rows.map(r => contentTop(el, r)) : el._messageTops();
  const line = el.scrollTop + NAV_TOP_GAP;
  const idx = findAdjacentMessage(tops, line, dir, NAV_MIN_STEP);
  // Past the last row — or the next row is the tail that can never reach
  // the top because the view is already as low as it goes — is "bottom":
  // re-pin rather than unpinning at the bottom with nothing to scroll.
  if (dir > 0 && (idx < 0 || tops[idx] - NAV_TOP_GAP >= el.scrollHeight - el.clientHeight - 1)) {
    scrollTranscriptToBottom(refs);
    return;
  }
  // A tap on the rail is outside the transcript, so the user-intent
  // tracker cannot see it: unpin explicitly or the scroll listener would
  // treat the jump as a browser clamp and yank the view back down.
  cancelTranscriptPin(refs);
  refs.pinnedToBottom.current = false;
  updateJumpButton(refs);
  if (idx < 0) {
    el.scrollTop = 0;
    return;
  }
  if (rows) alignRowToTop(refs, el, rows[idx]);
  else el.scrollTop = Math.max(0, tops[idx] - NAV_TOP_GAP);
}

// scrollTranscriptToTop(refs)
//
// Jump to the start of the transcript. Unpins first: a tap on the rail is
// outside the user-intent tracker (see scrollToAdjacentMessage).
export function scrollTranscriptToTop(refs) {
  const el = refs.transcript.current;
  if (!el) return;
  cancelTranscriptPin(refs);
  refs.pinnedToBottom.current = false;
  updateJumpButton(refs);
  el.scrollTop = 0;
}

// scrollToTranscriptRow(refs, row)
//
// Bring one row to the top of the transcript and stay there: unpins from the
// bottom first (a jump is outside the user-intent tracker), then aligns for a
// few frames while rows around it settle.
export function scrollToTranscriptRow(refs, row) {
  const el = refs.transcript.current;
  if (!el || !row || !row.isConnected) return false;
  cancelTranscriptPin(refs);
  refs.pinnedToBottom.current = false;
  updateJumpButton(refs);
  // A long jump lands among rows that are still placeholders (see below), so
  // keep aligning until the position holds still, not just for a few frames.
  alignRowToTop(refs, el, row, JUMP_SETTLE_FRAMES);
  return true;
}

// Frames a jump keeps re-aligning at most (about 1.2 s at 60 fps).
const JUMP_SETTLE_FRAMES = 72;
// Consecutive frames without a correction that count as settled.
const JUMP_STABLE_FRAMES = 6;

function alignRowToTop(refs, el, target, settleFrames) {
  if (target._wake) target._wake();
  const align = () => {
    const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top - NAV_TOP_GAP;
    if (Math.abs(delta) < 1) return false;
    el.scrollTop += delta;
    return true;
  };
  align();
  // Layout around the target may settle after the initial jump. A newer
  // navigation command or user input takes priority over late corrections.
  if (typeof requestAnimationFrame !== 'function') return;
  const key = refs.transcript;
  const intent = refs._scrollIntent;
  const inputVersion = intent?.inputVersion();
  const alignment = {};
  pendingAlignments.set(key, alignment);
  let frames = 0;
  let stable = 0;
  const settle = () => {
    if (pendingAlignments.get(key) !== alignment) return;
    if (key.current === el && target.isConnected && !refs.pinnedToBottom.current &&
        !intent?.isTouching() && intent?.inputVersion() === inputVersion) {
      stable = align() ? 0 : stable + 1;
      if (++frames < (settleFrames ?? 3) && stable < (settleFrames ? JUMP_STABLE_FRAMES : 1)) {
        requestAnimationFrame(settle);
        return;
      }
    }
    pendingAlignments.delete(key);
  };
  requestAnimationFrame(settle);
}

// afterTranscriptAppend(refs, countNew)
//
// Centralised "something was appended" hook. While pinned, keep the
// view glued to the bottom; while unpinned, bump the FAB counter
// instead of scrolling. Replaces the raw `scrollTop = scrollHeight`
// assignments scattered through the append helpers.
export function afterTranscriptAppend(refs, countNew) {
  const el = refs.transcript.current;
  if (!el) return;
  // While a chunked transcript render is filling in, don't pin to the
  // bottom on every chunk — the transcript is still growing and
  // scrollTop = scrollHeight on each step would yank the scrollbar
  // down dozens of times. The chunked pass re-pins once at the end.
  if (refs._suspendScrollPin) return;
  // The scroll listener owns the pin state. Reading geometry here would
  // force layout for every token, and could repin someone reading history.
  if (refs.pinnedToBottom.current) {
    pinTranscriptAfterSettle(refs);
  } else if (countNew) {
    refs.pendingCount.current += 1;
    updateJumpButton(refs);
  }
}
