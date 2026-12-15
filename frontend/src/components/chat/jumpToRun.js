// mouaif web — jump to a message by its seq
//
// The run list (RunDock.jsx) lists every prompt a recurring task started in the
// chat. The transcript only holds the newest pages until older ones are loaded,
// but even loaded rows outside the virtual window may have no DOM yet.

const DEFAULT_TIMEOUT_MS = 20000;
const BUSY_WAIT_MS = 120;
const MOUNT_WAIT_MS = 16;
const MOUNT_RETRIES = 12;

// findRowBySeq(root, seq) -> Element | null
export function findRowBySeq(root, seq) {
  if (!root || typeof root.querySelector !== 'function' || !Number.isFinite(seq)) return null;
  return root.querySelector('[data-seq="' + Math.trunc(seq) + '"]');
}

// findToolCard(root, callId) -> Element | null — a top-level tool card.
export function findToolCard(root, callId) {
  if (!root || typeof root.querySelector !== 'function' || !callId) return null;
  const id = String(callId);
  const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
  return root.querySelector('.tool-card[data-tool-id="' + esc + '"]');
}

// jumpToSeq({ root, seq, callId, find, hasMore, loadOlder, scrollTo, flash, wait, now, timeoutMs }) -> Promise<boolean>
//
//   callId      top-level tool card to reveal instead of a message seq
//   find(root)  optional: the element to land on (e.g. a nested agent card)
//   hasMore()   whether an older page still exists
//   loadOlder() fetches and prepends one older page; resolves false when nothing
//               was inserted (also while the background drain holds the page latch)
// Resolves true once the row was found and scrolled to, false if it never
// appeared (deleted, or the wait ran out).
export async function jumpToSeq({ root, seq, callId, find, hasMore, loadOlder, scrollTo, flash, wait, now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const sleep = wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  const locate = find || ((r) => callId ? findToolCard(r, callId) : findRowBySeq(r, seq));
  let waitedForDrain = false;
  let mountAttempts = 0;
  for (;;) {
    const row = locate(root);
    if (row) {
      scrollTo(row);
      if (flash) flash(row);
      return true;
    }
    if (now() > deadline) return false;
    // Once the model contains the target, wait only for its mount. Re-run
    // the original finder so nested card jumps still align and flash the
    // requested element, not its virtual wrapper or top-level ancestor.
    if (mountAttempts || root?._revealVirtualRow?.({ seq, callId })) {
      if (++mountAttempts > MOUNT_RETRIES) return false;
      await sleep(MOUNT_WAIT_MS);
      continue;
    }
    if (!hasMore()) {
      // A final background prepend may not have committed its layout yet.
      if (waitedForDrain) return false;
      waitedForDrain = true;
      await sleep(BUSY_WAIT_MS);
      continue;
    }
    waitedForDrain = false;
    const inserted = await loadOlder();
    // Give the declarative list a chance to commit before paging again.
    if (!inserted) await sleep(BUSY_WAIT_MS);
    else if (root?._revealVirtualRow) await sleep(0);
  }
}

// flashRow(row) — a short highlight on the row a jump landed on.
export function flashRow(row, ms = 1700) {
  if (!row || !row.classList) return;
  row.classList.remove('chat-msg--flash');
  // Restart the animation when the same row is jumped to twice.
  void row.offsetWidth;
  row.classList.add('chat-msg--flash');
  setTimeout(() => row.classList.remove('chat-msg--flash'), ms);
}
