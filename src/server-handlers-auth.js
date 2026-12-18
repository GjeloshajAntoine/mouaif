'use strict';

// App authentication/account routes, the existing generic OAuth callback, and
// the official ChatGPT authorization/protected-transfer API. Codex's browser
// callback is a separate short-lived 127.0.0.1 listener owned by oauth-codex.
const net = require('node:net');
const {
  sendJSON,
  qs,
  readJsonOr400,
  htmlPage,
  redirectMeta,
  finishOAuth,
  expectedOrigin,
  DEFAULT_PORT,
  auth,
  oauthOpenRouter,
  oauthCodex,
  chatgptCredentials: credentials,
  accessAuth,
  ACCESS_COOKIE,
  parseCookies,
  safeDecode
} = require('./server-shared.js');

// Kept for the existing OpenRouter flow. Codex never accepts a caller-provided
// redirect URI and never uses this generic callback.
function defaultCallbackUrl(req, publicOrigin) {
  const origin = expectedOrigin(req, publicOrigin);
  if (origin) return origin + '/oauth/callback';
  const port = req.socket.address() && req.socket.address().port;
  return 'http://127.0.0.1:' + (port || DEFAULT_PORT) + '/oauth/callback';
}

function isLoopbackAddress(value) {
  let address = String(value || '').toLowerCase().split('%')[0];
  if (address.startsWith('::ffff:')) address = address.slice(7);
  if (address === '::1' || address === '0:0:0:0:0:0:0:1') return true;
  if (!net.isIPv4(address)) return false;
  const octets = address.split('.').map(Number);
  return octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && octets[0] === 127;
}

function loopbackOrigin(value) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackAddress(url.hostname.replace(/^\[|\]$/g, ''));
  } catch { return false; }
}

function loopbackHost(value) {
  // A missing Host is only reachable from a direct loopback client (curl,
  // tests); every browser and proxy sends one. A non-loopback Host means a
  // same-host reverse proxy published mouaif under a public name, which is
  // remote for the browser even though the socket is loopback.
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return false;
  const host = value.trim().toLowerCase();
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  return isLoopbackAddress(hostname);
}

function hasForwardedHeaders(req) {
  const headers = req.headers || {};
  // A loopback proxy usually rewrites Host to the upstream, so also treat the
  // standard forwarding headers as proof that the request came from outside.
  return ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']
    .some((name) => headers[name] !== undefined);
}

function codexRuntime(req, serverConfig = {}) {
  // Socket address is not a spoofable Host/X-Forwarded-Host substitute. A
  // loopback reverse proxy plus a non-loopback public origin is still remote
  // from the browser's perspective and therefore fails closed to transfer.
  const localLoopback = isLoopbackAddress(req.socket && req.socket.remoteAddress)
    && isLoopbackAddress(req.socket && req.socket.localAddress)
    && loopbackOrigin(serverConfig.publicOrigin || null)
    && loopbackHost(req.headers && req.headers.host)
    && !hasForwardedHeaders(req);
  return {
    mode: localLoopback ? 'local' : 'remote', localLoopback,
    hostId: credentials.getOrCreateHostId(),
    transferFormat: credentials.TRANSFER_FORMAT,
    transferVersion: credentials.TRANSFER_VERSION
  };
}

function authorizeCodexRequest(req, res, runtime) {
  // Confirmation strings are not authentication. Loopback keeps the existing
  // local workflow. A remote deployment must have access auth configured and
  // every caller must present a valid access session or HTTP Basic credential;
  // non-browser requests without Origin must not bypass this boundary.
  if (runtime.localLoopback) return true;
  if (!accessAuth.configured()) {
    sendJSON(res, 503, {
      error: 'ChatGPT credential routes require access authentication on a remote deployment. Enable app access authentication or use a loopback installation.',
      code: 'EAUTH_REQUIRED'
    });
    return false;
  }
  const cookie = parseCookies(req.headers.cookie)[ACCESS_COOKIE] || '';
  if (accessAuth.session(cookie)) return true;
  const authorization = String(req.headers.authorization || '');
  if (authorization.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const split = decoded.indexOf(':');
      if (split >= 0 && accessAuth.verifyPassword(decoded.slice(0, split), decoded.slice(split + 1))) return true;
    } catch { /* malformed credentials fall through */ }
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="mouaif", charset="UTF-8"');
  sendJSON(res, 401, { error: 'Sign in is required for ChatGPT credential routes', code: 'EAUTH_REQUIRED' });
  return false;
}

function routeError(res, error, fallbackStatus = 400) {
  const statuses = {
    EBADINPUT: 400, ECONFIRMATION: 400, EWEAK_PASSPHRASE: 400,
    EBADTRANSFER: 400, EDECRYPT: 400, ETRANSFER_TOO_LARGE: 413,
    ETOOLARGE: 413, EINVALID_CREDENTIAL: 422, ENOAUTH: 409,
    EACCOUNT_CONFLICT: 409, EAUTH_CHANGED: 409,
    ECREDENTIAL_NOT_EXPORTABLE: 409, EREMOTE_CALLBACK: 409,
    EREAUTH_REQUIRED: 409, ELOCK_TIMEOUT: 409, EREVOKE: 502,
    ECREDENTIALS: 500, ENETWORK: 502, ELISTENER: 500, ETRANSFER_BUSY: 429
  };
  const status = error.status || statuses[error.code] || fallbackStatus;
  const message = error.expose === true || statuses[error.code]
    ? error.message : 'The ChatGPT request could not be completed.';
  return sendJSON(res, status, {
    error: message || 'The ChatGPT request could not be completed.',
    code: error.code || 'EOAUTH',
    ...(error.code === 'EREVOKE' ? { localSignedOut: true, account: error.account } : {}),
    ...(error.code === 'EREAUTH_REQUIRED' ? { reauthenticationRequired: true } : {})
  });
}

async function bodyOrError(req, res, maxBytes) {
  const body = await readJsonOr400(req, res, maxBytes ? { maxBytes } : undefined);
  if (body && (!credentials.isObject(body))) {
    sendJSON(res, 400, { error: 'JSON body must be an object', code: 'EBADINPUT' });
    return null;
  }
  return body;
}

async function handleCodex(req, res, parsed, serverConfig) {
  const urlPath = parsed.pathname;
  const method = req.method;
  const runtime = () => codexRuntime(req, serverConfig);
  if (!authorizeCodexRequest(req, res, runtime())) return;

  if (urlPath === '/api/auth/codex/runtime' && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return sendJSON(res, 200, runtime());
  }

  if (urlPath === '/api/auth/sign-in/codex' && method === 'POST') {
    const currentRuntime = runtime();
    const body = await bodyOrError(req, res, 16 * 1024);
    if (!body) return;
    if (Object.keys(body).some((key) => !['account', 'confirmPlanUsage', 'enablePlanUsage'].includes(key))) {
      return sendJSON(res, 400, { error: 'Unknown ChatGPT sign-in field.', code: 'EBADINPUT' });
    }
    if (body.confirmPlanUsage !== undefined && typeof body.confirmPlanUsage !== 'boolean'
      || body.enablePlanUsage !== undefined && typeof body.enablePlanUsage !== 'boolean') {
      return sendJSON(res, 400, { error: 'Plan-usage confirmation must be boolean.', code: 'EBADINPUT' });
    }
    try {
      const flow = await oauthCodex.startAuthorizationFlow({
        account: body.account,
        confirmPlanUsage: body.confirmPlanUsage === true,
        enablePlanUsage: body.enablePlanUsage === true,
        // A remote deployment cannot receive a browser loopback callback: the
        // user signs in locally with the same tool and pastes the callback URL.
        remote: currentRuntime.mode !== 'local'
      });
      res.setHeader('Cache-Control', 'no-store');
      return sendJSON(res, 200, flow);
    } catch (error) { return routeError(res, error, 400); }
  }

  if (urlPath === '/api/auth/sign-in/codex/complete' && method === 'POST') {
    const body = await bodyOrError(req, res, 32 * 1024);
    if (!body) return;
    if (Object.keys(body).some((key) => !['flowId', 'callbackUrl'].includes(key))) {
      return sendJSON(res, 400, { error: 'Unknown ChatGPT completion field.', code: 'EBADINPUT' });
    }
    if (!credentials.text(body.flowId, 128)) {
      return sendJSON(res, 400, { error: 'flowId is required', code: 'EBADINPUT' });
    }
    const flow = oauthCodex.flows.get(body.flowId);
    if (!flow) return sendJSON(res, 404, { error: 'Sign-in flow was not found', code: 'ENO_FLOW' });
    if (!flow.remote) {
      return sendJSON(res, 409, { error: 'This sign-in attempt completes through its own loopback callback.', code: 'ELOCAL_ONLY' });
    }
    try {
      const result = await oauthCodex.completeAuthorizationFromUrl(flow, body.callbackUrl);
      res.setHeader('Cache-Control', 'no-store');
      if (!result.ok) {
        return sendJSON(res, 400, { error: result.error || 'ChatGPT sign-in failed. Start again.', code: 'EOAUTH' });
      }
      return sendJSON(res, 200, {
        ok: true, account: result.account, planEnabled: result.planEnabled === true
      });
    } catch (error) { return routeError(res, error, 400); }
  }

  if (urlPath === '/api/auth/sign-in/codex' && (method === 'GET' || method === 'DELETE')) {
    const flowId = qs(parsed.query || {}, 'flowId');
    if (!flowId || flowId.length > 128) return sendJSON(res, 400, { error: 'flowId is required', code: 'EBADINPUT' });
    if (method === 'DELETE') {
      const found = oauthCodex.cancelAuthorizationFlow(flowId);
      return found ? sendJSON(res, 200, { ok: true }) : sendJSON(res, 404, { error: 'Sign-in flow was not found', code: 'ENO_FLOW' });
    }
    const flow = oauthCodex.getAuthorizationFlow(flowId);
    if (!flow) return sendJSON(res, 404, { error: 'Sign-in flow was not found', code: 'ENO_FLOW' });
    res.setHeader('Cache-Control', 'no-store');
    return sendJSON(res, 200, flow);
  }

  if (urlPath === '/api/auth/codex/export' && method === 'POST') {
    const body = await bodyOrError(req, res, 16 * 1024);
    if (!body) return;
    if (body.confirmation !== 'EXPORT CHATGPT CREDENTIALS') {
      return sendJSON(res, 400, { error: 'Exact export confirmation is required.', code: 'ECONFIRMATION' });
    }
    try {
      const transfer = await credentials.exportCredentialAsync({ account: body.account, passphrase: body.passphrase });
      res.setHeader('Cache-Control', 'no-store');
      return sendJSON(res, 200, {
        ok: true, filename: credentials.safeFilename(body.account),
        contentType: credentials.TRANSFER_MEDIA_TYPE, transfer
      });
    } catch (error) { return routeError(res, error); }
  }

  if (urlPath === '/api/auth/codex/import' && method === 'POST') {
    const body = await bodyOrError(req, res, credentials.MAX_TRANSFER_BYTES);
    if (!body) return;
    if (body.confirmation !== 'IMPORT CHATGPT CREDENTIALS') {
      return sendJSON(res, 400, { error: 'Exact import confirmation is required.', code: 'ECONFIRMATION' });
    }
    if (body.account !== undefined && !credentials.text(body.account, 1024)) {
      return sendJSON(res, 400, { error: 'Invalid destination account.', code: 'EBADINPUT' });
    }
    try {
      const result = await credentials.importCredential({
        envelope: body.transfer, passphrase: body.passphrase, account: body.account
      });
      const credential = result.credential;
      res.setHeader('Cache-Control', 'no-store');
      return sendJSON(res, 200, {
        ok: true, account: credential.account, accountId: credential.accountId,
        email: credential.email || null, version: 2, hostId: credential.hostId,
        planEnabled: credentials.planEnabled(credential.scope), replaced: result.replaced
      });
    } catch (error) { return routeError(res, error); }
  }

  if (urlPath === '/api/auth/codex/revoke' && method === 'POST') {
    const body = await bodyOrError(req, res, 16 * 1024);
    if (!body) return;
    try {
      const result = await oauthCodex.revoke({ account: body.account, confirmation: body.confirmation });
      res.setHeader('Cache-Control', 'no-store');
      if (!result.revoked) {
        const error = Object.assign(new Error(result.error), {
          code: 'EREVOKE', account: result.account, localSignedOut: true, expose: true
        });
        return routeError(res, error, 502);
      }
      return sendJSON(res, 200, {
        ok: true, account: result.account, revoked: true, localSignedOut: true
      });
    } catch (error) { return routeError(res, error); }
  }

  return false;
}

async function handleAuth(req, res, parsed, serverConfig) {
  const urlPath = parsed.pathname;
  const method = req.method;
  const q = parsed.query || {};
  const publicOrigin = serverConfig && serverConfig.publicOrigin;

  if (urlPath.startsWith('/api/auth/codex/') || urlPath === '/api/auth/sign-in/codex'
    || urlPath === '/api/auth/sign-in/codex/complete') {
    const handled = await handleCodex(req, res, parsed, serverConfig);
    if (handled !== false) return handled;
  }

  // Do not apply the retired generic provider-disabled gate to Codex's new
  // official routes. Other providers retain their existing policy behavior.
  const flow = urlPath.match(/^\/api\/auth\/(?:sign-in|device)\/([a-z0-9-]+)$/);
  if (flow && flow[1] !== 'codex') {
    const { providerProblem } = require('./providerPolicy.js');
    const disabled = providerProblem(flow[1], 'oauth');
    if (disabled) return sendJSON(res, 410, { error: disabled, code: 'EPROVIDER_DISABLED' });
  }
  // The retired Codex device endpoints are gone, not aliases of official OAuth.
  if (urlPath === '/api/auth/device/codex' || urlPath === '/api/auth/sign-in/codex' && method !== 'POST'
    && method !== 'GET' && method !== 'DELETE') {
    return sendJSON(res, 410, { error: 'ChatGPT device sign-in has been retired. Use official Sign in with ChatGPT.', code: 'EDEVICE_RETIRED' });
  }

  if (urlPath === '/api/auth/accounts' && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return sendJSON(res, 200, { accounts: auth.listAccounts(), codexAccounts: credentials.listAccountStatus() });
  }

  if (urlPath === '/api/auth/status' && method === 'GET') {
    const provider = qs(q, 'provider');
    if (!provider) return sendJSON(res, 400, { error: 'provider query param is required' });
    if (!auth.SUPPORTED_PROVIDERS.includes(provider)) {
      return sendJSON(res, 400, { error: 'Unknown provider', provider });
    }
    const accounts = auth.listAccounts();
    return sendJSON(res, 200, {
      provider,
      accounts: accounts[provider] || [],
      hasExchange: !!auth.getExchange(provider)
    });
  }

  const delMatch = urlPath.match(/^\/api\/auth\/accounts\/([a-z0-9-]+)\/(.+)$/);
  if (delMatch && method === 'DELETE') {
    const provider = delMatch[1];
    const account = safeDecode(delMatch[2]);
    if (!auth.SUPPORTED_PROVIDERS.includes(provider)) {
      return sendJSON(res, 400, { error: 'Unknown provider', provider });
    }
    try {
      if (provider === 'codex') {
        // Existing DELETE is deliberately local-only and does not claim remote
        // revocation. It retains the non-secret issued-client/host mapping.
        const previous = auth.getToken('codex', account);
        const inspected = credentials.inspectCredential(previous);
        if (inspected.kind === 'legacy') {
        return sendJSON(res, 409, {
        error: 'Legacy credentials are preserved. Use official sign-in or protected import; local deletion is not automatic.',
        code: 'EINVALID_CREDENTIAL'
        });
        }
        const registration = credentials.registrations()[account];
        const current = inspected.credential || registration;
        if (!current || !current.accountId) return sendJSON(res, 404, { error: 'ChatGPT account was not found', code: 'ENOAUTH' });
        const cleared = credentials.signedOutCredential({ ...current, account }, false);
        const registrationMetadata = { ...current, account };
        const saved = await credentials.saveCredentialAndRegistration(registrationMetadata, JSON.stringify(cleared), previous);
        if (saved === false) return sendJSON(res, 409, { error: 'ChatGPT account changed during sign-out.', code: 'EAUTH_CHANGED' });
        return sendJSON(res, 200, { ok: true, provider, account, deleted: true, localSignedOut: true, remoteRevocationConfirmed: false });
      }
      const r = auth.deleteToken(provider, account);
      return sendJSON(res, 200, Object.assign({ ok: true }, r));
    } catch (e) {
      return sendJSON(res, 500, { error: e.message, code: e.code || 'ECREDENTIALS' });
    }
  }

  if (urlPath === '/api/auth/sign-in/openrouter' && method === 'POST') {
    if (!auth.getExchange('openrouter')) {
      return sendJSON(res, 501, { error: 'OpenRouter OAuth is not registered in this build' });
    }
    const body = await readJsonOr400(req, res);
    if (!body) return;

    const rawState = oauthOpenRouter.newState();
    const state = 'openrouter:' + rawState;
    const verifier = oauthOpenRouter.newVerifier();
    const callbackUrl = new URL(body.redirectUri || defaultCallbackUrl(req, publicOrigin));
    if (!callbackUrl.searchParams.has('provider')) callbackUrl.searchParams.set('provider', 'openrouter');
    const redirectUri = callbackUrl.toString();

    auth.recordPending('openrouter', {
      state, codeVerifier: verifier, redirectUri,
      scopes: 'openrouter', accountHint: body.accountHint || ''
    });

    const authorizeUrl = oauthOpenRouter.buildAuthorizeUrl({ callbackUrl: redirectUri, state, verifier });
    return sendJSON(res, 200, {
      authorizeUrl, redirectUri, state,
      expiresAt: Date.now() + 10 * 60 * 1000,
      apiBase: oauthOpenRouter.KEYS_URL
    });
  }

  return sendJSON(res, 404, { error: 'Not found', scope: 'auth' });
}

async function handleOAuthCallback(req, res, parsed) {
  const q = parsed.query || {};
  const provider = qs(q, 'provider');
  const state = qs(q, 'state');
  const code = qs(q, 'code');
  const errorParam = qs(q, 'error');

  // Explicitly reject attempts to route Codex through the retired generic
  // exchange. Its only callback is the ephemeral /auth/callback listener.
  if (provider === 'codex') {
    res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(htmlPage('Sign-in method retired', '<p class="err">Use official Sign in with ChatGPT from provider settings.</p>'));
  }
  const result = await finishOAuth({ provider, state, code, errorParam, format: 'html' });
  res.writeHead(result.status, { 'Content-Type': 'text/html; charset=utf-8' });
  const returnUrl = '/';
  if (result.status === 200) {
    res.end(htmlPage('Signed in', '<p class="ok">Signed in to <code>' + provider + '</code> as <code>' + result.account + '</code>.</p>'
      + redirectMeta(returnUrl, true, { type: 'mouaif:oauth-complete', state, account: result.account })));
  } else if (result.code === 'EPROVIDER_ERROR') {
    res.end(htmlPage('Sign-in failed', '<p class="err">' + result.error + '</p>' + redirectMeta(returnUrl)));
  } else if (result.code === 'ENOEXCHANGE') {
    res.end(htmlPage('OAuth not configured', '<p class="err">Sign-in for <code>' + provider + '</code> is not configured in this build.</p>'
      + redirectMeta(returnUrl)));
  } else {
    res.end(htmlPage('OAuth callback', '<p class="err">' + (result.error || 'unknown error') + '</p>' + redirectMeta(returnUrl)));
  }
}

async function handleOAuthCallbackPost(req, res, parsed) {
  const body = await readJsonOr400(req, res);
  if (!body) return;
  const provider = typeof body.provider === 'string' ? body.provider : '';
  if (provider === 'codex') return sendJSON(res, 410, { error: 'Use official Sign in with ChatGPT.', code: 'EDEVICE_RETIRED' });
  const state = typeof body.state === 'string' ? body.state : '';
  const code = typeof body.code === 'string' ? body.code : '';
  const errorParam = typeof body.error === 'string' ? body.error : '';
  const result = await finishOAuth({ provider, state, code, errorParam, format: 'json' });
  if (result.status === 200) return sendJSON(res, 200, { ok: true, provider, account: result.account });
  return sendJSON(res, result.status, { ok: false, error: result.error, code: result.code });
}

module.exports = {
  handleAuth, handleOAuthCallback, handleOAuthCallbackPost,
  handleCodex, codexRuntime, isLoopbackAddress, loopbackOrigin, routeError, authorizeCodexRequest
};
