'use strict';

// HTTP server core — routes + handlers.
//
// The original single-file src/index.js was split so no file in the
// repo stays above ~2 000 lines. This module owns the request routing
// and the server bootstrap (createServer); the handlers live in focused
// sub-modules:
//
//   server-shared.js            — shared state + cross-cutting helpers
//                                 (sendJSON, cookies/origin auth, settings
//                                 redaction, model resolution, SSE, ...)
//   server-handlers-settings.js — /api/settings/*
//   server-handlers-chats.js    — /api/chats/* + the SSE stream loop
//   server-handlers-projects.js — /api/projects/*, /api/file(s), tags
//   server-handlers-ai.js       — /api/ai/*
//   server-handlers-auth.js     — /api/auth/* + /oauth/callback
//   server-handlers-access.js   — /api/access/*
//   server-handlers-push.js     — /api/push/*
//   server-handlers-git.js      — /api/git/*
//   server-handlers-tools.js    — /api/tools/*
//   server-handlers-prompts.js  — /api/prompts/*, /api/features, /api/agents/*
//   server-handlers-misc.js     — /api/mcp/*, /api/restart, /api/inspector/*,
//                                 /api/tools/authorization
//   server-web-static.js        — static frontend serving (at /)
//
// src/index.js is now a thin facade that re-exports this module.

const http = require('http');
const crypto = require('crypto');

const {
  DEFAULT_PORT,
  SESSION_COOKIE,
  ACCESS_COOKIE,
  sessionCookie,
  expectedOrigin,
  requestOrigin,
  parseCookies,
  requestHasBrowserOrigin,
  authorizeBrowserRequest,
  authorizeAccessRequest,
  handleSSE,
  sendJSON,
  broadcast,
  store,
  normalizePublicOrigin,
  trackSocket,
  destroyOpenSockets,
  settings,
  projects,
  ai,
  auth,
  oauthAnthropic,
  oauthCopilot,
  chats,
  resolveModel,
  seedModelListCache,
  accessAuth,
  push,
  inspector,
  usage,
  promptProfiles
} = require('./server-shared.js');

const { parseRequestTarget } = require('./util.js');

const { handleSettings } = require('./server-handlers-settings.js');
const { handleThemes } = require('./server-handlers-themes.js');
const { handleHooks, handleChatHooks, isChatHooksPath } = require('./server-handlers-hooks.js');
const { handleExtensions } = require('./server-handlers-extensions.js');
const { handleArtifacts, isArtifactsPath } = require('./server-handlers-artifacts.js');
const { handleChats } = require('./server-handlers-chats.js');
const { handleProjects, handleFileEditor } = require('./server-handlers-projects.js');
const { handleAI } = require('./server-handlers-ai.js');
const { handleTranscribe } = require('./server-handlers-transcribe.js');
const { handleRealtime, handleRealtimeUpgrade } = require('./server-handlers-realtime.js');
const { handleAuth, handleOAuthCallback, handleOAuthCallbackPost } = require('./server-handlers-auth.js');
const { handleAccess } = require('./server-handlers-access.js');
const { handlePush } = require('./server-handlers-push.js');
const { handleGit, handleGitInfo, handleGitLog, handleGitCommitFiles } = require('./server-handlers-git.js');
const { handleTools } = require('./server-handlers-tools.js');
const { handleActions } = require('./server-handlers-actions.js');
const { handlePrompts, handleFeatures, handleAgentFilesMatch, handleAgents } = require('./server-handlers-prompts.js');
const { handleMcp, handleRestart, handleInspector, handleToolAuthorization } = require('./server-handlers-misc.js');
const { handleMcpOAuth, handleMcpOAuthCallback } = require('./server-handlers-mcp-oauth.js');
const previewProxy = require('./previewProxy.js');
const share = require('./share.js');
const shareGate = require('./share-gate.js');
const { serveWebFile, serveWebRequest } = require('./server-web-static.js');

// ---- Route table --------------------------------------------------------

// handleRequest — public entry point for a request. It delegates to
// dispatchRequest and makes the handler failure path total: a handler
// that throws synchronously, or rejects asynchronously, is logged and
// answered instead of escaping. The route table calls its async handlers
// without awaiting each one (`return handleChats(...)`), so a rejected
// handler promise becomes an unhandledRejection, and Node's default
// `--unhandled-rejections=throw` turns that into a process exit. Any
// single bad request was therefore a crash: `GET /api/chats/%zz` raised
// a URIError out of decodeURIComponent (now safeDecode) with nothing to
// catch it.
function handleRequest(req, res, activePort = DEFAULT_PORT, sessionToken = '', lifecycle = {}, serverConfig = {}) {
  try {
    // A request forwarded through a shared project arrives on an in-memory
    // connection marked by src/share.js. It runs as a "share caller": its own
    // route gate, and an async context the tool gate and the borrowed-provider
    // model resolution read (src/share-gate.js).
    const shareCaller = req.socket && req.socket.mouaifShare;
    const pending = shareCaller
      ? shareGate.runAsCaller(shareCaller, () => dispatchShareRequest(req, res, activePort, sessionToken, lifecycle, serverConfig, shareCaller))
      : dispatchRequest(req, res, activePort, sessionToken, lifecycle, serverConfig);
    if (pending && typeof pending.then === 'function') pending.catch((e) => failRequest(res, e, req));
  } catch (e) {
    failRequest(res, e, req);
  }
}

function failRequest(res, e, req) {
  console.error('[mouaif] request failed:', (req && req.method) + ' ' + (req && req.url), (e && e.stack) || e);
  if (res.headersSent) {
    // The handler already started responding (an SSE stream, most
    // likely). The only way left to signal the failure is to drop the
    // connection so the client sees a truncation instead of hanging.
    try { res.destroy(); } catch { /* already gone */ }
    return;
  }
  try { sendJSON(res, 500, { error: 'Internal server error', code: 'EINTERNAL' }); } catch { /* already gone */ }
}

// dispatchShareRequest — the route table for a forwarded request. src/share.js
// already ran the full gate (allowlist, access level, project filter) with the
// request body in hand; the allowlist is checked again here so the in-memory
// connection can never reach a route the gate does not list.
function dispatchShareRequest(req, res, activePort, sessionToken, lifecycle, serverConfig, caller) {
  const parsed = parseRequestTarget(req.url);
  const route = shareGate.routeFor(req.method, parsed.pathname);
  if (!route || (route.access === 'full' && caller.access !== 'full')) {
    return sendJSON(res, 403, { error: 'This is not available through a shared project', code: 'ESHARE_ROUTE' });
  }
  // The app event stream: a share caller only gets notices about the shared
  // project (its chats, approvals, hooks…) and, with full access, the
  // `cli_output` frames of that project's own terminal session.
  if (parsed.pathname === '/events') {
    return handleSSE(req, res, (event, data) => {
      if (!data) return false;
      if (event === 'cli_output') {
        return caller.access === 'full' && shareGate.sameDir(cliSessionDir(data.id), caller.projectDir);
      }
      return appEvents.PROJECT_EVENTS.has(event) && shareGate.sameDir(data.projectDir, caller.projectDir);
    });
  }
  return dispatchRequest(req, res, activePort, sessionToken, lifecycle, Object.assign({}, serverConfig, { shareCaller: caller }));
}

const appEvents = require('./app-events.js');

function cliSessionDir(id) {
  if (!id) return '';
  const s = require('./server-handlers-tools.js').findCliSessionById(String(id));
  return s ? s.projectDir : '';
}

function dispatchRequest(req, res, activePort = DEFAULT_PORT, sessionToken = '', lifecycle = {}, serverConfig = {}) {
  // `parseRequestTarget` replaces the deprecated `url.parse(req.url, true)`,
  // which printed a DEP0169 warning on the first request of every run. It
  // keeps the raw, still-encoded path and parses the query with
  // `querystring.parse`, so every `parsed.query.<name>` read below is
  // unchanged. See src/util.js for why the WHATWG `URL` cannot be used here.
  const parsed = parseRequestTarget(req.url);
  const urlPath = parsed.pathname;
  const method = req.method;

  // The UI and API are deliberately same-origin. A browser first loads
  // /, which receives an HttpOnly SameSite cookie. API/SSE requests
  // carrying an Origin must present that cookie and match Host exactly.
  // Requests without Origin remain available to local CLI clients and tests;
  // the CLI binds to loopback unless the user explicitly opts into a remote
  // host. No Access-Control-Allow-Origin header is emitted.
  if (method === 'OPTIONS') {
    return sendJSON(res, 403, { error: 'Cross-origin preflight is not allowed', code: 'EORIGIN' });
  }
  // `/oauth/callback` is exempt from the same-origin browser gate: the OAuth
  // provider (openrouter.ai, anthropic.com, github.com, ...) redirects the
  // user's browser back here in a top-level navigation, so the Origin header
  // is legitimately the provider's, not ours. Rejecting on that mismatch is
  // what broke iOS PWA sign-in ("shows in provider" = the redirect-back
  // arrived in the web preview tab, and the app never got the token). The
  // callback is safe to admit because it is not authenticated: it only
  // exchanges a one-time code bound to a pending `state` + PKCE verifier that
  // the user started in the app, then writes the result into the keyring.
  // The session/CSRF gates below still protect every `/api/*` route.
  // A share caller has no browser session here: it was authenticated by the
  // share connection's key and gated in dispatchShareRequest.
  const shareCaller = serverConfig.shareCaller || null;
  const browserProtected = urlPath === '/events'
    || urlPath.startsWith('/api/')
    || urlPath.startsWith('/s/');
  if (!shareCaller && browserProtected && requestHasBrowserOrigin(req) && !authorizeBrowserRequest(req, res, sessionToken, serverConfig.publicOrigin)) {
    return;
  }

  // Access setup/login endpoints must remain reachable before a user has a
  // session. They still pass the same-origin/CSRF check above in browsers.
  if (urlPath.startsWith('/api/access/')) {
    return handleAccess(req, res, parsed, serverConfig);
  }

  // Webhook-triggered turns (docs/features/webhook-turns.md). `/hook/<uuid>`
  // is public on purpose: the unguessable token in the path is the
  // credential, so an outside service can call it without a session. It sits
  // outside `/api/`, so neither the browser-origin gate nor the access gate
  // applies, and it only ever queues a turn in the chat that owns the token.
  if (urlPath.startsWith('/hook/')) {
    return require('./webhooks.js').handleHookRequest(req, res, parsed, { sendJSON });
  }

  // Static assets and the Preact shell stay public so they can render the
  // login/setup view. Everything containing app data is authenticated.
  const accessProtected = urlPath === '/events'
    || urlPath === '/oauth/callback'
    || urlPath.startsWith('/api/')
    || urlPath.startsWith('/s/')
    || urlPath === '/data';
  // The OAuth loopback callback is the one exception to the access gate: a
  // browser redirected back from the IdP has no reason to hold an access
  // cookie (iOS PWA popup flow, fresh Safari context, or the popup being
  // denied entirely). It must be reachable to complete the code exchange;
  // `finishOAuth` still validates the state against a pending record the
  // user created inside the authenticated app.
  if (!shareCaller && accessProtected && urlPath !== '/oauth/callback' && !authorizeAccessRequest(req, res, serverConfig.authEnabled)) return;

  // Shared projects (docs/features/share-project.md). `/api/share/*` is this
  // mouaif's own share state for its UI; `/s/<share>/…` forwards a request of
  // a project added from another mouaif to the machine that has the folder.
  // Neither is reachable by a share caller (not in the allowlist).
  if (urlPath === '/api/share' || urlPath.startsWith('/api/share/')) {
    return share.handleShareApi(req, res, parsed);
  }
  if (urlPath.startsWith('/s/')) {
    return share.handleForward(req, res, parsed);
  }

  // SSE endpoint
  if (urlPath === '/events' && method === 'GET') {
    return handleSSE(req, res);
  }

  // Static UI (mobile PWA bundle), served at the root. Prefers the Vite
  // build at frontend/dist/; falls back to frontend/ when the build hasn't
  // run yet (e.g. during development before `npm run build:web`). This lets
  // the repo keep working in either state without breaking.
  if (urlPath === '/') {
    const servedOrigin = expectedOrigin(req, serverConfig.publicOrigin);
    res.setHeader('Set-Cookie', sessionCookie(sessionToken, !!servedOrigin && servedOrigin.startsWith('https://')));
    return serveWebFile(res, 'index.html', { preferDist: true, req });
  }
  // Legacy /web/ alias: the app now lives at the root; a simple redirect
  // keeps old bookmarks and installed PWAs working. The browser preserves
  // the hash fragment across the redirect, so /web/#/chat/<id> lands on
  // /#/chat/<id>. No static bundle is served under /web/ anymore.
  if (urlPath === '/web' || urlPath === '/web/') {
    res.writeHead(301, { Location: '/' });
    res.end();
    return;
  }

  // Browser auto-requests a favicon. Serve the real one now that
  // we've generated a 32x32 PNG (no more 204 stub).
  if (urlPath === '/favicon.ico' && method === 'GET') {
    return serveWebFile(res, 'icons/favicon-32.png', { preferDist: true, req });
  }

  // UI themes (docs/features/themes.md)
  if (urlPath === '/api/themes' || urlPath.startsWith('/api/themes/')) {
    return handleThemes(req, res, parsed);
  }

  // Hooks (docs/features/hooks.md)
  if (urlPath === '/api/hooks' || urlPath.startsWith('/api/hooks/')) {
    return handleHooks(req, res, parsed);
  }
  // Extensions (docs/features/extensions.md)
  if (urlPath === '/api/extensions' || urlPath.startsWith('/api/extensions/')) {
    return handleExtensions(req, res, parsed);
  }
  // A chat's own hooks; matched before the generic /api/chats/* router.
  if (isChatHooksPath(urlPath)) {
    return handleChatHooks(req, res, parsed);
  }
  // A chat's artifacts (docs/features/chat-artifacts.md).
  if (isArtifactsPath(urlPath)) {
    return handleArtifacts(req, res, parsed);
  }

  // Settings API
  if (urlPath === '/api/model-preferences' || urlPath.startsWith('/api/settings')) {
    return handleSettings(req, res, parsed);
  }

  // Projects API (folder picker + registered projects)
  if (urlPath.startsWith('/api/projects')) {
    return handleProjects(req, res, parsed);
  }

  // File editor (in-app CodeMirror popup). See handleFileEditor for the
  // contract; dispatched here as a top-level route so /api/file,
  // /api/files, and the image-preview /api/file-media are all
  // first-class (they do not start with /api/projects).
  if (urlPath === '/api/file' || urlPath === '/api/files' || urlPath === '/api/file-media') {
    return handleFileEditor(req, res, parsed);
  }

  // AI proxy (server-side call to upstream providers; SSE stream back)
  //
  // Dictation's transcription proxy is mounted *before* the generic /api/ai/
  // branch: it is a different product with a different shape (one JSON-response
  // round-trip, one audio payload) and its own handler module, so keeping it a
  // sibling of `/api/ai/chat` rather than a case inside handleAI keeps both
  // readable. See src/server-handlers-transcribe.js.
  if (urlPath === '/api/ai/transcribe' || urlPath.startsWith('/api/ai/transcribe/')) {
  return handleTranscribe(req, res, parsed);
  }
  // Live voice's model catalog; the session itself is a WebSocket upgrade
  // (see the 'upgrade' handler below and src/server-handlers-realtime.js).
  if (urlPath === '/api/ai/realtime' || urlPath.startsWith('/api/ai/realtime/')) {
  return handleRealtime(req, res, parsed);
  }
  if (urlPath.startsWith('/api/ai/')) {
  return handleAI(req, res, parsed);
  }

  // Auth API (account list, sign-out, status polling, sign-in)
  if (urlPath.startsWith('/api/auth/')) {
    return handleAuth(req, res, parsed, serverConfig);
  }

  // Usage / pricing (model id list, built-in pricing table).
  // The chat UI never holds pricing data; the cost is computed
  // server-side per the stream and shipped on the `done` event.
  // The only read endpoint the chat UI uses here is /builtin, for
  // the SettingsPricing view's "known model ids" hint.
  if (urlPath === '/api/usage/builtin' && method === 'GET') {
    const table = usage.BUILTIN_PRICING || {};
    return sendJSON(res, 200, {
      ids: Object.keys(table).sort(),
      // Echo the table itself so the Settings view (or any future
      // "I want to see what default prices are" UI) doesn't have to
      // duplicate the data. Pricing values are public — no secrets
      // are exposed here.
      table
    });
  }

  // Prompt-size profiles. Static read-only endpoint that lists the
  // profiles (very-small | average | extensive | chat) so the chat
  // UI and the Settings view can render a picker without hard-coding
  // the labels or descriptions. The actual profile text is consumed
  // server-side at stream time; only the metadata is exposed here.
  if (urlPath === '/api/prompt-profiles' && method === 'GET') {
    return sendJSON(res, 200, {
      profiles: promptProfiles.listProfiles(),
      default: promptProfiles.DEFAULT_PROFILE
    });
  }

  // Agent features — structured state of every mouaif feature for a
  // project. Returns the same data the `list_features` tool provides.
  // Requires ?projectDir=<abs>.
  if (urlPath === '/api/features' && method === 'GET') {
    return handleFeatures(req, res, parsed);
  }

  // What each agent file name or pattern matches (Settings → Agent files).
  if (urlPath === '/api/agent-files/match' && method === 'GET') {
    return handleAgentFilesMatch(req, res, parsed);
  }

  // MCP's callback is public like the provider callback; one-shot state +
  // PKCE binds it to a sign-in begun through an authenticated API request.
  if (urlPath === '/oauth/mcp/callback') return handleMcpOAuthCallback(req, res, parsed);

  // OAuth loopback callback (provider redirects here after login)
  if (urlPath === '/oauth/callback' && method === 'GET') {
    return handleOAuthCallback(req, res, parsed);
  }
  // No-browser fallback: the UI POSTs { provider, state, code } and
  // gets a JSON response. Same exchange as the GET path.
  if (urlPath === '/oauth/callback' && method === 'POST') {
    return handleOAuthCallbackPost(req, res, parsed);
  }

  // Chats (per-project chat list). The projectDir is part of the URL so
  // the routes are stable and cacheable; for the common case the
  // mobile UI ships it as a query string. PUT and DELETE carry it in
  // the JSON body.
  if (urlPath === '/api/chats' || urlPath.startsWith('/api/chats/')) {
    return handleChats(req, res, parsed, sessionToken, lifecycle);
  }

  // Prompts (custom per-project prompts)
  if (urlPath === '/api/prompts' || urlPath.startsWith('/api/prompts/')) {
    return handlePrompts(req, res, parsed);
  }

  // Project agents (project-scoped Markdown definitions + configuration)
  if (urlPath === '/api/agents' || urlPath.startsWith('/api/agents/')) {
    return handleAgents(req, res, parsed);
  }

  // Tool Authorization API
  if (urlPath.startsWith('/api/tools/authorization')) {
    return handleToolAuthorization(req, res, parsed);
  }

  // Git — direct git command execution (status, diff, log, add, commit).
  // Uses the project directory as working dir. No model round-trip.
  // GET /api/git/info?projectDir=<abs> returns parsed status + recent
  // commits + per-section diffs for the Git modal in the chat view.
  if (urlPath === '/api/git/info' && method === 'GET') {
    return handleGitInfo(req, res, parsed);
  }
  if (urlPath === '/api/git/commits' && method === 'GET') {
    return handleGitLog(req, res, parsed);
  }
  if (urlPath === '/api/git/commit-files' && method === 'GET') {
    return handleGitCommitFiles(req, res, parsed);
  }
  if (urlPath === '/api/git' && method === 'POST') {
    return handleGit(req, res, parsed);
  }
  // Project custom actions — named CLI/MCP shortcuts configured in project
  // settings and launched directly from the composer.
  if (urlPath === '/api/actions' || urlPath.startsWith('/api/actions/')) {
    return handleActions(req, res, parsed);
  }
  // Tools — the native shell tool's direct REST surface (also the
  // /shell composer command). Model-initiated calls run inside the
  // AI client's tool loop and do not hit this endpoint.
  if (urlPath === '/api/tools/shell' || urlPath.startsWith('/api/tools/')) {
    return handleTools(req, res, parsed, sessionToken);
  }

  // MCP (Model Context Protocol) — per-project server registry +
  // lifecycle + tool dispatch. Routes are mounted in handleMcp below.
  if (urlPath === '/api/mcp/apps/import' || urlPath === '/api/mcp/apps/request') {
    return require('./server-handlers-instant-mcp-apps.js').handleInstantMcpApps(req, res, parsed, serverConfig.publicOrigin);
  }
  if (urlPath.startsWith('/api/mcp/apps/')) {
    return serverConfig.mcpAppsHost.handle(req, res, parsed, serverConfig.publicOrigin);
  }
  if (urlPath === '/api/mcp' || urlPath.startsWith('/api/mcp/')) {
    if (/^\/api\/mcp\/servers\/[^/]+\/oauth(?:\/start)?$/.test(urlPath)) return handleMcpOAuth(req, res, parsed, serverConfig);
    return handleMcp(req, res, parsed, sessionToken);
  }

  // Server lifecycle — graceful restart. Stops MCP children, closes the
  // listening socket, then exits. When possible the CLI relaunches in-process;
  // otherwise an external supervisor may relaunch after exit code 0.
  if (urlPath === '/api/restart') {
    return handleRestart(req, res, parsed, lifecycle);
  }

  // Inspector — REST surface for the CDP bridge. The WebSocket proxy
  // at /api/inspector/proxy is handled in the server's 'upgrade'
  // event (see createServer below), not here.
  if (urlPath.startsWith('/api/inspector/')) {
    return handleInspector(req, res, parsed);
  }

  // Local preview proxy — re-serves a dev server running on this machine
  // under the mouaif origin, so the web preview's Live iframe reaches
  // `localhost:5173` from a phone. Loopback (and the Docker host aliases)
  // only; GET/HEAD only. See docs/features/local-preview-proxy.md. It sits
  // under `/api/`, so the same-origin, session and access gates above have
  // already run, and it is dispatched before the API 404 below.
  if (urlPath.startsWith(previewProxy.PREFIX)) {
    return previewProxy.handlePreviewProxy(req, res, parsed, sessionToken, serverConfig);
  }

  // Root serves the mobile UI directly (served above in the static
  // branch). The old 302 / -> /web/ redirect is gone — the app now
  // lives at the root; /web/ is only a legacy alias.

  // REST: GET /data
  if (urlPath === '/data' && method === 'GET') {
    return sendJSON(res, 200, store);
  }

  // REST: POST /data
  //
  // Legacy KV demo surface. It merges client JSON into the in-memory
  // `store`, so the payload is validated before it lands: a non-object
  // body, a body over the cap, or a `__proto__`-style key is refused
  // rather than merged. Without that, `Object.assign(store, parsedBody)`
  // let any no-Origin client replace the object's prototype and grow the
  // buffer without limit.
  if (urlPath === '/data' && method === 'POST') {
    const MAX_BODY = 256 * 1024;
    const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    let body = '';
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      body += chunk;
      if (body.length > MAX_BODY) { tooLarge = true; body = ''; }
    });
    req.on('end', () => {
      if (tooLarge) return sendJSON(res, 413, { error: 'Payload too large', code: 'ETOOLARGE', maxBytes: MAX_BODY });
      let parsedBody;
      try {
        parsedBody = JSON.parse(body || '{}');
      } catch (e) {
        return sendJSON(res, 400, { error: 'Invalid JSON' });
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        return sendJSON(res, 400, { error: 'Body must be a JSON object', code: 'EBADINPUT' });
      }
      const clean = {};
      for (const [key, value] of Object.entries(parsedBody)) {
        if (BLOCKED_KEYS.has(key)) continue;
        clean[key] = value;
      }
      Object.assign(store, clean);
      store.timestamp = new Date().toISOString();
      broadcast('data-update', store);
      sendJSON(res, 200, { ok: true, data: store });
    });
    return;
  }

  // Push notification API — managed by the browser push subsystem.
  if (urlPath.startsWith('/api/push/')) {
    return handlePush(req, res, parsed, sessionToken, expectedOrigin(req, serverConfig.publicOrigin));
  }

  // Static frontend fallback. Every API/SSE/REST route is dispatched
  // above; anything left on a GET is a frontend asset (manifest, sw.js,
  // icons, hashed /assets/*) or a deep-link path, so serve from
  // frontend/dist/ (or the source tree during development). For a
  // GET with no known asset extension the hash router owns routing, so
  // we serve index.html (SPA fallback) — but only for HTML-accepting
  // navigations, never for API-looking paths.
  if (method === 'GET') {
    // Never treat an unknown /api/* or /oauth path as a frontend asset.
    if (urlPath === '/api' || urlPath.startsWith('/api/')
      || urlPath === '/oauth' || urlPath.startsWith('/oauth/')
      || urlPath === '/events' || urlPath === '/data') {
      return sendJSON(res, 404, { error: 'Not found' });
    }
    return serveWebRequest(res, urlPath === '/' ? '' : urlPath.slice(1), req);
  }

  // 404
  sendJSON(res, 404, { error: 'Not found' });
}

// A change made through the content write path (a settings page, the model's
// update_settings, a shared project's caller) reaches every open page, so a
// settings view the model just changed can refresh itself.
require('./content/service.js').events.on('content_changed', (change) => {
  broadcast('content_changed', change);
});

function createServer(port = DEFAULT_PORT, options = {}) {
  const requestedPublicOrigin = options && typeof options === 'object'
    ? (options.publicOrigin || process.env.MOUAIF_PUBLIC_ORIGIN || '')
    : (process.env.MOUAIF_PUBLIC_ORIGIN || '');
  const publicOrigin = normalizePublicOrigin(requestedPublicOrigin);
  if (requestedPublicOrigin && !publicOrigin) {
    throw Object.assign(new Error('publicOrigin must be an http(s) origin without a path'), { code: 'EBAD_PUBLIC_ORIGIN' });
  }
  // Run any pending database migrations before serving requests.
  try { settings.runMigrations(); } catch (e) { console.warn('[mouaif] migrations failed:', e.message); }
  try { accessAuth.ensureTables(); } catch (e) { console.warn('[mouaif] access auth init failed:', e.message); }
  // Initialise push notification tables and VAPID keys.
  try { push.ensureTable(); } catch (e) { console.warn('[mouaif] push table init failed:', e.message); }
  try { push.ensureVapidKeys(publicOrigin); } catch (e) { console.warn('[mouaif] VAPID key init failed:', e.message); }
  const sessionToken = crypto.randomBytes(32).toString('base64url');
  const lifecycle = (options && typeof options === 'object') ? (options.lifecycle || {}) : {};
  const mcpAppsHost = require('./server-handlers-mcp-apps.js').createMcpAppsHost(lifecycle);
  const serverConfig = { publicOrigin, authEnabled: options.authEnabled === true, mcpAppsHost };
  const server = http.createServer((req, res) => {
    // Bind port to the request handler
    handleRequest(req, res, port, sessionToken, lifecycle, serverConfig);
  });
  // Shared projects: dispatch forwarded requests into this server and reopen
  // the connections of projects shared earlier (src/share.js).
  try { share.attach(server, serverConfig); } catch (e) { console.warn('[mouaif] sharing unavailable:', e.message); }
  server.once('close', () => { mcpAppsHost.close().catch(() => {}); });
  // Scheduled wake-ups (docs/features/scheduled-wakes.md): one unref'd ticker
  // that starts a turn in the chat when a schedule is due.
  try {
    const scheduler = require('./schedules.js').startScheduler({ lifecycle });
    server.once('close', () => scheduler.stop());
  } catch (e) { console.warn('[mouaif] scheduled wake-ups unavailable:', e.message); }
  // Webhook-triggered turns: delivers queued calls to /hook/<uuid> as turns.
  try {
    const deliverer = require('./webhooks.js').startWebhooks({ lifecycle });
    server.once('close', () => deliverer.stop());
  } catch (e) { console.warn('[mouaif] webhooks unavailable:', e.message); }
  // Track connections so the graceful-restart path can force-close
  // SSE / keep-alive sockets that would otherwise hang server.close().
  server.on('connection', trackSocket);
  server.on('secureConnection', trackSocket);
  // WebSocket upgrade routing. Only /api/inspector/proxy, /api/ai/realtime and /api/share are upgraded;
  // any other upgrade is rejected so the rest of the server stays
  // untouched. The noServer WebSocketServer gives us manual
  // handleUpgrade() so we can decide per-request.
  // Created on the first inspector upgrade so an idle server never loads `ws`.
  let wss = null;
  server.on('upgrade', (req, socket, head) => {
    const u = req.url || '';
    // A sharing mouaif dials in here (src/share.js). It is authenticated by
    // the share handshake, not by a browser session. Note that `/s/<share>/…`
    // is never upgraded: the inspector WebSocket is not forwarded through a
    // share, so it falls through to the 404 below.
    if (u === '/api/share' || u.startsWith('/api/share?')) {
      share.handleUpgrade(req, socket, head);
      return;
    }
    // A browser socket is held to what a REST call is: same origin, the
    // session cookie, and the access session when sign-in is on.
    const browserSessionOk = () => {
      const origin = requestOrigin(req);
      const expected = expectedOrigin(req, publicOrigin);
      const cookies = parseCookies(req.headers.cookie);
      const actual = cookies[SESSION_COOKIE] || '';
      const validToken = actual.length === sessionToken.length
        && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(sessionToken));
      const accessToken = cookies[ACCESS_COOKIE] || '';
      const validAccess = !serverConfig.authEnabled || !!accessAuth.session(accessToken);
      return !!origin && origin === expected && validToken && validAccess;
    };
    const forbid = () => {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.end();
    };
    // A Live voice session (docs/features/live-voice.md). It spends the
    // provider credential, so it is never reachable through a share either.
    if (u === '/api/ai/realtime' || u.startsWith('/api/ai/realtime?')) {
      if (!browserSessionOk()) return forbid();
      handleRealtimeUpgrade(req, socket, head);
      return;
    }
    if (u.startsWith('/api/inspector/proxy')) {
      if (!browserSessionOk()) return forbid();
      // The inspector module does the heavy lifting. We pass `server`
      // so it can complete the upgrade on the browser side via
      // server.handleUpgrade().
      if (!wss) wss = inspector.makeNoServerWss();
      inspector.handleProxy(req, socket, head, { server, wss, debuggerUrl: inspector.getDebuggerUrl() })
        .catch((e) => {
          // Already-closed sockets are normal; the only way to surface
          // a true error here is to write a 500-style HTTP response on
          // the raw socket.
          try {
            socket.write('HTTP/1.1 500 Internal\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            socket.end();
          } catch { /* ignore */ }
        });
      return;
    }
    // Reject anything else.
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.end();
  });
  // Stash the wss so the inspector module can find it; not strictly
  // required today but lets a future commit add server-initiated
  // pushes (e.g. browser-driven "fetch the next page of history").
  void wss;
  return server;
}

module.exports = {
  createServer,
  handleRequest,
  broadcast,
  destroyOpenSockets,
  DEFAULT_PORT,
  settings,
  projects,
  ai,
  auth,
  oauthAnthropic,
  oauthCopilot,
  chats,
  resolveModel,
  seedModelListCache
};
