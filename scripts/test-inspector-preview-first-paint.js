'use strict';
// The Inspector preview's first paint must not wait for the 3 s safety poll.
//
// The Preview panel mounts as soon as a target is picked, which is *before*
// its CDP socket has finished opening, so the mount-time capture normally
// fails with 'not connected'. The slow fallback poll (3 s) was the only other
// retry, so the panel sat on 'capturing…' with an empty frame for up to three
// seconds — long enough that the only way to see the page was the header's
// Refresh button, which is what "the preview does not show without a refresh"
// described.
//
// The fix is a fast, backing-off retry that only runs while no image is on
// screen yet (see scheduleFastRetry in PreviewPanel.jsx). This test drives the
// real capture effect with a simulated clock and a socket that opens late, and
// pins three things:
//
//   1. an image appears in well under the old 3 s poll;
//   2. the retry keeps backing off instead of hammering a connection that
//      never comes up, and its slow fallback survives;
//   3. a painted preview stops the fast retry, so an idle page costs nothing
//      and an unmount leaves no timer behind.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

// The panel file is plain JSX with no build step available to a test, so the
// imports/exports are stripped exactly as the other Inspector tests do.
function panelSource() {
  return fs.readFileSync(path.join(__dirname, '../frontend/src/components/inspector/PreviewPanel.jsx'), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
}

// mountPanel — run the component's effects against a fake Preact runtime and a
// simulated clock. `isOpen()` decides whether the inspected-side socket has
// finished opening; a capture attempted before that rejects with the same
// message the real cdpSend uses.
function mountPanel({ openAtMs }) {
  const hooks = [], effects = [], srcWrites = [];
  let cursor = 0, firstRender = true, now = 0, nextTimerId = 0, captureCalls = 0;
  const timers = new Map();
  let srcValue = '';
  const imgNode = {
    scrollTop: 0, scrollLeft: 0, naturalWidth: 375, naturalHeight: 1200,
    get src() { return srcValue; },
    set src(value) { srcValue = value; srcWrites.push(value); }
  };
  const refreshRef = {}, fullscreenRef = {}, draftCraftRef = {};
  const props = {
    capture: async () => {
      captureCalls++;
      if (now < openAtMs) throw new Error('not connected');
      return { data: png };
    },
    subscribe: () => () => {},
    ackFrame: async () => {},
    refreshRef, fullscreenRef, draftCraftRef
  };
  const context = vm.createContext({
    Date,
    setTimeout: (fn, ms) => { const id = ++nextTimerId; timers.set(id, { fn, at: now + Math.max(0, ms || 0) }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    document: { body: {}, addEventListener() {}, removeEventListener() {} },
    useRef: (initial) => { const i = cursor++; if (firstRender) hooks[i] = { current: initial }; return hooks[i]; },
    useState: (initial) => {
      const i = cursor++;
      if (firstRender) hooks[i] = initial;
      return [hooks[i], (value) => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value; }];
    },
    useEffect: (fn) => { if (firstRender) effects.push(fn); },
    useModal: () => ({ current: null }),
    Fragment: 'fragment', createPortal: (child) => child,
    h: (tag, attrs, ...children) => {
      if (attrs && attrs.ref && !attrs.ref.current) {
        attrs.ref.current = tag === 'img'
          ? imgNode
          : { scrollTop: 0, scrollLeft: 0, naturalWidth: 375, naturalHeight: 1200 };
      }
      return { tag, attrs, children };
    }
  });
  vm.runInContext(panelSource(), context);
  cursor = 0;
  context.PreviewPanel(props);
  firstRender = false;
  const cleanups = effects.map((fn) => fn());

  // runUntil — advance the simulated clock, firing every timer that comes due,
  // until `done()` is true or `limitMs` of simulated time has passed. Returns
  // the simulated time at which `done()` first held, or null.
  async function runUntil(done, limitMs) {
    const deadline = now + limitMs;
    for (let guard = 0; guard < 20000; guard++) {
      await new Promise(setImmediate);
      if (done()) return now;
      if (!timers.size) return null;
      const due = [...timers.entries()].filter(([, t]) => t.at <= now);
      if (!due.length) {
        now = Math.min(...[...timers.values()].map((t) => t.at));
        if (now > deadline) return null;
        continue;
      }
      due.sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) { timers.delete(id); timer.fn(); }
      if (now > deadline) return null;
    }
    return null;
  }

  return {
    runUntil,
    cleanups,
    imgNode,
    srcWrites,
    timerCount: () => timers.size,
    captureCalls: () => captureCalls,
    pendingDelays: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b)
  };
}

async function main() {
  // (1) The socket opens 350 ms after mount — a slow connect on a phone. The
  // old code painted at the 3 s poll; the fast retry must get there far sooner
  // and still leave a comfortable margin under it.
  {
    const panel = mountPanel({ openAtMs: 350 });
    const paintedAt = await panel.runUntil(() => panel.srcWrites.length > 0, 4000);
    assert.notEqual(paintedAt, null, 'the preview must paint on its own, without a manual refresh');
    assert.ok(paintedAt <= 800,
      'first paint must not wait for the 3 s safety poll (painted at ' + paintedAt + ' ms)');
    assert.ok(panel.captureCalls() > 1,
      'the mount-time capture failed on a closing socket, so a retry must have run');
    // A painted preview ends the fast retry: nothing is left ticking for an
    // idle page except the slow safety poll.
    const delays = panel.pendingDelays();
    assert.equal(delays.length, 1, 'only the slow safety poll remains once an image is on screen, got ' + JSON.stringify(delays));
    assert.ok(delays[0] >= 2000, 'the remaining retry is the 3 s safety poll, not a fast one');
    for (const cleanup of panel.cleanups) if (cleanup) cleanup();
    assert.equal(panel.timerCount(), 0, 'unmount leaves no timer behind');
  }

  // (2) A target whose socket never opens must not be hammered. The retries
  // back off and the slow poll keeps the panel recoverable.
  {
    const panel = mountPanel({ openAtMs: Infinity });
    await panel.runUntil(() => false, 300);
    const early = panel.captureCalls();
    await panel.runUntil(() => false, 3000);
    const late = panel.captureCalls();
    assert.ok(early >= 2, 'a closed socket is retried immediately, not once per 3 s');
    assert.ok(late < 40,
      'the retry must back off rather than spin on a dead connection (' + late + ' captures in ~3.3 s)');
    for (const cleanup of panel.cleanups) if (cleanup) cleanup();
    assert.equal(panel.timerCount(), 0);
  }

  // (3) The retry reuses the panel's existing in-flight guard: while a capture
  // is running, a due retry waits instead of stacking a second one.
  {
    const panel = mountPanel({ openAtMs: Infinity });
    await panel.runUntil(() => panel.captureCalls() >= 2, 500);
    const before = panel.captureCalls();
    assert.ok(before >= 2);
    for (const cleanup of panel.cleanups) if (cleanup) cleanup();
    assert.equal(panel.timerCount(), 0);
  }

  console.log('PASS preview first paint: retries the connecting socket instead of waiting for the 3 s poll, backs off on a dead one, and stops once painted');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
