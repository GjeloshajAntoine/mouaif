// Decides when a dropped Inspector connection is retried.
//
// A phone suspends the browser a few seconds after the user leaves it, which
// kills the CDP socket. Nothing can be retried while the page is hidden, so the
// retry waits for `wake()` (page visible again, network back). A drop while the
// page is visible is retried on a growing delay, then left to the user.
export const RECONNECT_DELAYS_MS = [250, 1000, 2000, 4000, 8000, 15000];

// A connection that lasted this long was healthy: its drop starts a new series.
// Without it, a tab that accepts and closes at once would be retried forever.
const STABLE_MS = 10000;

export function createReconnector({ retry, isHidden, delays = RECONNECT_DELAYS_MS, now = Date.now }) {
  let attempts = 0;
  let timer = null;
  let dropped = false;
  let running = false;
  let openedAt = 0;

  function clear() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  function run() {
    clear();
    attempts++;
    running = true;
    retry();
  }

  return {
    // The connection dropped, or a retry failed. Returns whether another
    // attempt will follow without the user's help.
    lost() {
      if (openedAt && now() - openedAt >= STABLE_MS) attempts = 0;
      openedAt = 0;
      dropped = true;
      running = false;
      clear();
      if (isHidden()) return true;
      if (attempts >= delays.length) return false;
      timer = setTimeout(run, delays[attempts]);
      return true;
    },
    opened() {
      clear();
      dropped = false;
      running = false;
      openedAt = now();
    },
    // Returns true when a dropped connection is being retried, false when there
    // was nothing to retry.
    wake() {
      if (!dropped) return false;
      if (running || isHidden()) return true;
      attempts = 0;
      run();
      return true;
    },
    stop() {
      clear();
      attempts = 0;
      dropped = false;
      running = false;
      openedAt = 0;
    }
  };
}
