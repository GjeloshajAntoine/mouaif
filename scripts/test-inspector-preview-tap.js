'use strict';
// Regression test for the Inspector preview tap-to-page coordinate mapping.
//
// The preview frame is a scroll container holding a full-page capture image.
// When the user has panned the frame (scrollTop > 0) and taps a visible pixel,
// the tap must map to the correct point in the page. getBoundingClientRect()
// already offsets for the scroll container, so the mapper must NOT add the
// frame's scrollTop back in. Older code added it, double-counting the scroll
// and shifting every pan-then-tap click further down the page the farther the
// user scrolled. This test locks in the corrected mapping.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = (name) => fs.readFileSync(path.join(__dirname, '../frontend/src/components/inspector', name), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/^export /gm, '');

async function main() {
  // Simulate a scrolled preview. The image renders at the frame's width
  // (width:100%, height auto) and its bounding rect is shifted by the scroll:
  // a frame scrolled down by `scrollTop` gives the image a rect.top that is
  // `scrollTop` px above the frame's top.
  const frameTop = 120;
  const frameLeft = 30;
  const scrollTop = 600;
  const scrollLeft = 0;
  const rectWidth = 360;  // CSS width of the frame (and the image)
  const natW = 360, natH = 3600; // image natural (device-pixel) size
  // Image's viewport-relative rect after scrolling down 600px.
  const imgRect = { top: frameTop - scrollTop, left: frameLeft, width: rectWidth, height: natH };

  // Tap 40px down from the frame's top, 180px from its left (inside the frame).
  const clientX = frameLeft + 180;
  const clientY = frameTop + 40;
  // The CORRECT mapping uses the image's own bounding rect (already offset for
  // the scroll container), scaled to the image's natural size. Computing it the
  // same way the code does makes the assertion honest about which formula the
  // test is validating.
  const scaleX = natW / rectWidth;
  const scaleY = natH / imgRect.height;
  const correctX = Math.round((clientX - imgRect.left) * scaleX);
  const correctY = Math.round((clientY - imgRect.top) * scaleY);
  // The BUGGY mapping re-added the frame scroll, double-counting it.
  const buggyX = Math.round((clientX - imgRect.left + scrollLeft) * scaleX);
  const buggyY = Math.round((clientY - imgRect.top + scrollTop) * scaleY);

  let clicked = null;
  const nodes = [];
  const hooks = [];
  let cursor = 0, firstRender = true;
  // Provide naturalWidth/naturalHeight so the fallback-to-lastDims path is not taken.
  const imageNode = {
    naturalWidth: natW, naturalHeight: natH,
    getBoundingClientRect: () => imgRect
  };
  const frameNode = { scrollTop, scrollLeft };

  const context = vm.createContext({
    Blob, Uint8Array, atob, Date,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    setTimeout: () => 0, clearTimeout: () => {},
    document: { body: {}, addEventListener() {}, removeEventListener() {} },
    useRef: (initial) => {
      const i = cursor++;
      if (firstRender) hooks[i] = { current: initial };
      return hooks[i];
    },
    useState: (initial) => {
      const i = cursor++;
      if (firstRender) hooks[i] = initial;
      return [hooks[i], (v) => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }];
    },
    useEffect: () => {},
    // The shared sheet hook (Escape, Tab cycle, focus restore) returns a ref;
    // it is exercised in scripts/test-modal-hook.js, not in this DOM harness.
    useModal: () => ({ current: null }),
    Fragment: 'fragment', createPortal: (child) => child,
    h: (tag, attrs, ...children) => {
      const node = { tag, attrs, children };
      if (attrs && attrs.ref) {
        // Wire the img / frame refs so onPreviewClick reads the right node.
        const ref = attrs.ref;
        if (tag === 'img') ref.current = imageNode;
        else if (tag === 'div') ref.current = frameNode;
      }
      nodes.push(node);
      return node;
    }
  });
  vm.runInContext(source('PreviewPanel.jsx'), context);
  context.PreviewPanel({
    capture: async () => ({ data: 'iVBOR' }),
    clickAt: (x, y) => { clicked = { x, y }; },
    subscribe: null
  });

  // Find the frame's onClick handler (the preview frame is the div with
  // class inspector__preview-frame). Simulate the tap.
  const frameNodeOut = nodes.find((n) => n.attrs && n.attrs.class === 'inspector__preview-frame');
assert.ok(frameNodeOut, 'preview frame rendered');
assert.ok(typeof frameNodeOut.attrs.onClick === 'function', 'frame has an onClick handler');
// A tap is a press that does not move. The frame now requires the pointer-down
// to survive the gesture (see the tap-vs-pan guard), so the harness presses
// first — exactly like a finger does before the browser fires `click`.
assert.ok(typeof frameNodeOut.attrs.onPointerDown === 'function', 'frame tracks pointer-down');
frameNodeOut.attrs.onPointerDown({ button: 0, clientX, clientY });
frameNodeOut.attrs.onClick({ clientX, clientY });
assert.ok(clicked, 'clickAt was called');

  // The corrected mapping must land on the tapped page point (NOT double-counted).
  assert.ok(Math.abs(clicked.x - correctX) < 1, 'x maps to the tapped page point (got ' + clicked.x + ', want ~' + correctX + ')');
  assert.ok(Math.abs(clicked.y - correctY) < 1, 'y maps to the tapped page point (got ' + clicked.y + ', want ~' + correctY + ')');
  // Sanity-check the scenario: the buggy formula must differ from the correct
  // one once the frame has panned (otherwise the fix would be a no-op).
  assert.ok(Math.abs(buggyY - correctY) > 1, 'the frame scroll actually matters here (scrollTop=' + scrollTop + ')');
  // Assert the old, buggy behaviour is gone: the click must not have been
  // shifted a full extra scrollTop down.
  assert.ok(clicked.y !== buggyY, 'click is not double-counting the frame scroll');
// Scenario 2: a pan must NOT click the page. Dragging the preview scrolls it,
// and the browser still fires a `click` on whatever the finger lifted over —
// which forwarded a real click into the inspected page at the end of every
// scroll. The guard must drop that click.
clicked = null;
frameNodeOut.attrs.onPointerDown({ button: 0, clientX, clientY });
frameNodeOut.attrs.onPointerMove({ clientX: clientX + 40, clientY: clientY + 40 });
frameNodeOut.attrs.onClick({ clientX: clientX + 40, clientY: clientY + 40 });
assert.equal(clicked, null, 'a drag that scrolled the frame must not click the page');
// A frame that scrolls without a pointermove (momentum, a trackpad, a
// scrollbar drag) must be dropped too. Such a gesture *moves* the frame, and a
// real move is what the guard keys on — a `scroll` event that leaves the offset
// where the finger found it is not a pan (the panel's own capture loop fires
// those, see test-inspector-preview-scroll-guard.js).
frameNodeOut.attrs.onPointerDown({ button: 0, clientX, clientY, currentTarget: frameNode });
frameNode.scrollTop = scrollTop + 60;
frameNodeOut.attrs.onScroll({ currentTarget: frameNode });
frameNodeOut.attrs.onClick({ clientX, clientY });
assert.equal(clicked, null, 'a scroll that moved the frame cancels the pending tap with no pointermove');
frameNode.scrollTop = scrollTop;
// A scroll that does NOT move the frame must keep the tap: the capture loop
// restores the user's offset as it swaps frames, and that restore fires a real
// `scroll` event the user did not cause. Dropping the tap there is what made a
// preview tap silently do nothing.
frameNodeOut.attrs.onPointerDown({ button: 0, clientX, clientY, currentTarget: frameNode });
frameNodeOut.attrs.onScroll({ currentTarget: frameNode });
frameNodeOut.attrs.onClick({ clientX, clientY });
assert.ok(clicked, 'a scroll that leaves the frame where the finger found it keeps the tap');
clicked = null;
// And pointercancel — the browser taking the gesture over for a scroll —
// must drop it as well.
frameNodeOut.attrs.onPointerDown({ button: 0, clientX, clientY });
frameNodeOut.attrs.onPointerCancel();
frameNodeOut.attrs.onClick({ clientX, clientY });
assert.equal(clicked, null, 'pointercancel drops the pending tap');
// A fresh tap after all that still works: the guard resets per gesture.
frameNodeOut.attrs.onPointerDown({ button: 0, clientX, clientY });
frameNodeOut.attrs.onClick({ clientX, clientY });
assert.ok(clicked, 'the next real tap still reaches the page');
// Fit on desktop centers the image. Frame gutters must not dispatch clicks.
imgRect.left = frameLeft + 400;
imageNode.naturalWidth = rectWidth * 2;
clicked = null;
for (const x of [imgRect.left - 10, imgRect.left + rectWidth + 10, imgRect.left + 50]) {
  frameNodeOut.attrs.onPointerDown({ button: 0, clientX: x, clientY });
  frameNodeOut.attrs.onClick({ clientX: x, clientY });
  assert.deepEqual(clicked, x === imgRect.left + 50 ? { x: 100, y: correctY } : null);
}
console.log('PASS preview tap-to-page maps correctly after panning the frame');

}
main().catch((error) => { console.error(error); process.exitCode = 1; });
