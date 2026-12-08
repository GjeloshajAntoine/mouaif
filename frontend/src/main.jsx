// mouaif web entry. Built by Vite into /assets/index.js and
// served by the Node server at /.
//
// Architecture:
//   - One Preact tree, mounted into <main id="app"> from index.html.
//   - A small hash router (no history API; the Node server doesn't
//     rewrite unknown paths to index.html, so deep links would 404
//     anyway; the hash is enough for our views).
//   - Per-feature components live in frontend/src/components/,
//     imported below. Each file is one view or a small set of tightly
//     coupled views.

import { render, h } from 'preact';
import { App } from './components/App.jsx';
import { AccessGate } from './components/AccessAuth.jsx';
import { registerServiceWorker } from './sw-registration.js';
import { startConnectivityTracking } from './pwa-connectivity.js';
import { consumePendingNotificationClick } from './notification-click.js';
import { refreshProjectsOnVisible, startPushPageBridge } from './push-page-bridge.js';
import { syncPushState } from './components/push.js';
import { bootTheme } from './theme/runtime.js';
import { prefetchChatFromHash } from './chatPrefetch.js';
import { startInfoPopoverDismiss } from './infoPopovers.js';
import './style.css';
import './router.js';

// Drop --safe-bottom and shrink #app to the visual viewport height while the
// soft keyboard is open. In installed iOS standalone mode, html/body are
// pinned to 100lvh (which does not shrink when the keyboard opens), and
// visualViewport.height shrinks while innerHeight may stay at 100lvh.
function startKeyboardSafeBottomSync() {
  if (typeof window === 'undefined' || !window.visualViewport) return;
  const rootEl = document.documentElement;
  const vv = window.visualViewport;
  const sync = () => {
    const scale = vv.scale || 1;
    const layoutH = Math.max(window.innerHeight || 0, rootEl.clientHeight || 0);
    const kbHeight = scale <= 1.05 ? Math.max(0, layoutH - vv.height) : 0;
    if (kbHeight > 100) {
      rootEl.classList.add('kb-open');
      rootEl.style.setProperty('--vv-height', Math.round(vv.height) + 'px');
      rootEl.style.setProperty('--vv-top', Math.round(vv.offsetTop) + 'px');
    } else {
      rootEl.classList.remove('kb-open');
      rootEl.style.removeProperty('--vv-height');
      rootEl.style.removeProperty('--vv-top');
    }
  };
  sync();
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  window.addEventListener('resize', sync);
  document.addEventListener('focusin', () => setTimeout(sync, 120));
  document.addEventListener('focusout', () => setTimeout(sync, 120));
}

// ---- Render ------------------------------------------------------------

// Repaint the last theme's tokens and CSS from the local cache before the
// first render, so a themed app does not flash the default palette.
bootTheme();

// Start the opened chat's two transcript requests now, in parallel with the
// access gate, instead of after the app mounts (chatPrefetch.js).
prefetchChatFromHash(window.location.hash);

const root = document.getElementById('app');
if (root) render(h(AccessGate, null, h(App, null)), root);

// Start page-side PWA services independently: connectivity, push messages,
// cold-launch notification routing, and deferred worker registration.
startConnectivityTracking();
startPushPageBridge();
refreshProjectsOnVisible();
consumePendingNotificationClick();
registerServiceWorker();

// Close settings "?" help popovers on an outside tap or Escape.
startInfoPopoverDismiss();

// Zero --safe-bottom while the soft keyboard is up.
startKeyboardSafeBottomSync();

// Sync push notification state when the service worker is ready.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.ready.then(() => syncPushState()).catch(() => {});
}