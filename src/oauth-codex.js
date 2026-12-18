'use strict';

// Official Sign in with ChatGPT for open-source/local clients.
// Dynamic agent registration -> loopback authorization code + PKCE -> verified
// OIDC identity -> v2 credential. The retired device/private-backend flow is
// intentionally not retained as an alternate active path.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const auth = require('./auth.js');
const settings = require('./settings.js');
const credentials = require('./chatgptCredentials.js');

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE_URL = ISSUER + '/api/accounts/authorize';
const TOKEN_URL = ISSUER + '/api/accounts/oauth/token';
const DISCOVERY_URL = ISSUER + '/.well-known/openid-configuration';
const JWKS_URL = ISSUER + '/.well-known/jwks.json';
const RESOURCE = 'https://api.openai.com/v1';
const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
const CLIENT_ID = DYNAMIC_CLIENT_ID; // Registration entrypoint, never a saved issued ID.
const AGENT_NAME = 'mouaif';
const CALLBACK_PATH = '/auth/callback';
const IDENTITY_SCOPES = ['openid', 'profile', 'email'];
const PLAN_SCOPES = ['offline_access', 'resource.invoke', credentials.PLAN_SCOPE];
const COMPLETE_SCOPES = Object.freeze([...IDENTITY_SCOPES, ...PLAN_SCOPES]);
const FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_FLOWS = 8;
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'
]);
const flows = new Map();
const jwksCache = new Map();
let discoveryPromise = null;

function oauthError(message, code = 'EOAUTH', extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

function safeError(error, fallback = 'ChatGPT sign-in failed. Start sign-in again.') {
  const allowed = {
    EBADINPUT: 'The ChatGPT sign-in request is invalid.',
    ESTATE: 'The ChatGPT sign-in state did not match. Start sign-in again.',
    EOAUTH: 'ChatGPT authorization was not completed. Start sign-in again.',
    EPARSE: 'ChatGPT returned an invalid response. Start sign-in again.',
    ETOKEN: 'ChatGPT did not return usable tokens. Start sign-in again.',
    EIDENTITY: 'ChatGPT identity validation failed. Start sign-in again.',
    EPLAN_SCOPE: 'ChatGPT plan usage was not granted.',
    EREGISTRATION: 'ChatGPT dynamic registration was incomplete. Start sign-in again.',
    ECREDENTIALS: 'Could not store the credential in the app database.',
    EAUTH_CHANGED: 'The ChatGPT account changed during sign-in. Try again.',
    EINVALID_CREDENTIAL: 'The saved ChatGPT credential is invalid. Sign in again.',
    ENOAUTH: 'Sign in with ChatGPT before using this account.',
    EACCOUNT_CONFLICT: 'The ChatGPT account does not match the selected registration.',
    EREMOTE_CALLBACK: 'This deployment completes ChatGPT sign-in with a pasted callback URL.'
  };
  return allowed[error && error.code] || fallback;
}

function recordDiagnostic(flow, stage, details = {}) {
  // Deliberately secret-free: no authorize URL, state, nonce, verifier, code,
  // client ID, account claims, token endpoint body, or upstream error text.
  const diagnostic = {
    updatedAt: new Date().toISOString(), flowId: flow && flow.id || null,
    status: flow && flow.status || 'starting', stage,
    ...(Number.isInteger(details.httpStatus) ? { httpStatus: details.httpStatus } : {}),
    ...(details.networkError ? { networkError: true } : {}),
    ...(details.errorCode && /^[A-Z][A-Z0-9_]{1,40}$/.test(details.errorCode)
      ? { errorCode: details.errorCode } : {})
  };
  if (flow) flow.diagnostic = diagnostic;
  try {
    fs.mkdirSync(settings.MOUAIF_HOME, { recursive: true, mode: 0o700 });
    const file = path.join(settings.MOUAIF_HOME, 'codex-sign-in.json');
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(diagnostic) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch { /* Diagnostics must never prevent or expose sign-in material. */ }
}

function randomValue(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function challengeFor(verifier) {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function decodePart(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 16384) {
    throw oauthError('Invalid JWT ' + name + '.', 'EIDENTITY');
  }
  try {
    const buffer = Buffer.from(value, 'base64url');
    if (buffer.toString('base64url') !== value) throw new Error('non-canonical base64url');
    return buffer;
  } catch { throw oauthError('Invalid JWT ' + name + '.', 'EIDENTITY'); }
}

function decodeJsonPart(value, name) {
  const parsed = JSON.parse(decodePart(value, name).toString('utf8'));
  if (!credentials.isObject(parsed)) throw oauthError('Invalid JWT ' + name + '.', 'EIDENTITY');
  return parsed;
}

function rsaKeyFromJwk(jwk) {
  if (!credentials.isObject(jwk) || jwk.kty !== 'RSA' || (jwk.use !== undefined && jwk.use !== 'sig')
    || (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes('verify')))
    || (jwk.alg !== undefined && jwk.alg !== 'RS256')) {
    throw oauthError('The matching JWKS key is not an RS256 verification key.', 'EIDENTITY');
  }
  try {
    return crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch { throw oauthError('The JWKS key is invalid.', 'EIDENTITY'); }
}

async function fetchJson(fetchImpl, url, options = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs || 15000)
    });
  } catch (cause) {
    throw oauthError('Could not reach ChatGPT authentication.', 'ENETWORK', { cause });
  }
  let body;
  try { body = await response.json(); }
  catch { throw oauthError('ChatGPT authentication returned invalid JSON.', 'EPARSE', { httpStatus: response.status }); }
  return { response, body };
}

function validateDiscovery(document) {
  if (!credentials.isObject(document) || document.issuer !== ISSUER
    || document.authorization_endpoint !== AUTHORIZE_URL || document.token_endpoint !== TOKEN_URL
    || document.jwks_uri !== JWKS_URL
    || document.revocation_endpoint !== ISSUER + '/api/accounts/oauth/revoke') {
    throw oauthError('ChatGPT discovery document is invalid.', 'EPARSE');
  }
  return document;
}

async function discovery({ fetchImpl = globalThis.fetch, force = false } = {}) {
  if (!force && discoveryPromise) return discoveryPromise;
  discoveryPromise = fetchJson(fetchImpl, DISCOVERY_URL).then(({ response, body }) => {
    if (!response.ok) throw oauthError('ChatGPT discovery failed (HTTP ' + response.status + ').', 'EPARSE');
    return validateDiscovery(body);
  }).catch((error) => { discoveryPromise = null; throw error; });
  return discoveryPromise;
}

async function jwksFor(kid, { fetchImpl = globalThis.fetch, force = false, now = Date.now() } = {}) {
  const cached = jwksCache.get(JWKS_URL);
  if (!force && cached && now - cached.at < 60 * 60 * 1000) return cached.keys;
  const { response, body } = await fetchJson(fetchImpl, JWKS_URL);
  if (!response.ok || !credentials.isObject(body) || !Array.isArray(body.keys) || body.keys.length > 64) {
    throw oauthError('ChatGPT JWKS response is invalid.', 'EPARSE');
  }
  const keys = new Map();
  for (const jwk of body.keys) {
    if (!credentials.isObject(jwk) || typeof jwk.kid !== 'string' || jwk.kid.length > 256 || keys.has(jwk.kid)) continue;
    keys.set(jwk.kid, rsaKeyFromJwk(jwk));
  }
  jwksCache.set(JWKS_URL, { keys, at: now });
  return keys;
}

// Verify the compact JWS before trusting any identity claim. Only RS256 from
// the production JWKS is accepted; algorithm confusion and untrusted jku/x5u
// fields are not followed. issuer/audience/expiry/nbf/nonce are then checked.
async function verifyIdToken(token, {
  clientId, nonce, fetchImpl = globalThis.fetch, now = () => Date.now(), clockToleranceSeconds = 60,
  jwksImpl, refresh = false
} = {}) {
  try {
    if (typeof token !== 'string' || token.length > 16384) throw new Error('token length');
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('compact serialization');
    const header = decodeJsonPart(parts[0], 'header');
    const claims = decodeJsonPart(parts[1], 'claims');
    const signature = decodePart(parts[2], 'signature');
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 256
      || header.crit !== undefined || header.jku !== undefined || header.x5u !== undefined) {
      throw new Error('header policy');
    }
    let keys;
    if (jwksImpl) keys = await jwksImpl(header.kid);
    else {
      keys = await jwksFor(header.kid, { fetchImpl });
      if (!keys.has(header.kid)) keys = await jwksFor(header.kid, { fetchImpl, force: true });
    }
    const key = keys instanceof Map ? keys.get(header.kid) : keys;
    if (!key) throw new Error('unknown kid');
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(parts[0] + '.' + parts[1], 'ascii');
    verifier.end();
    if (!verifier.verify(key, signature)) throw new Error('signature');
    const seconds = Math.floor(now() / 1000);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== ISSUER || !audience.includes(clientId)
      || (Array.isArray(claims.aud) && claims.aud.length > 1 && !claims.azp)
      || (claims.azp !== undefined && claims.azp !== clientId)
      || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 512
      || !Number.isSafeInteger(claims.exp) || seconds > claims.exp + clockToleranceSeconds
      || !Number.isSafeInteger(claims.iat) || claims.iat > seconds + clockToleranceSeconds
      || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || seconds + clockToleranceSeconds < claims.nbf))
      || (refresh
      ? (nonce ? claims.nonce !== nonce : claims.nonce !== undefined)
      : claims.nonce !== nonce)) {
      throw new Error('claims');
    }
    if (claims.email !== undefined && (typeof claims.email !== 'string' || claims.email.length > 320)) {
      throw new Error('email');
    }
    return claims;
  } catch (cause) {
    if (cause && cause.code === 'EIDENTITY') throw cause;
    throw oauthError('ChatGPT ID token validation failed.', 'EIDENTITY', {
    cause,
    ...(process.env.MOUAIF_TEST === '1' ? { validationCause: cause && cause.message } : {})
    });
  }
}

function scopeString(value) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  return [...new Set(value.split(/\s+/).filter(Boolean))].join(' ');
}

async function tokenRequest(body, { fetchImpl = globalThis.fetch, flow } = {}) {
  let response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(body).toString(),
      redirect: 'error', signal: AbortSignal.timeout(30000)
    });
  } catch (cause) {
    if (flow) recordDiagnostic(flow, 'token_network_error', { networkError: true });
    throw oauthError('Could not reach the ChatGPT token endpoint.', 'ENETWORK', { cause });
  }
  if (flow) recordDiagnostic(flow, 'token_response', { httpStatus: response.status });
  let json;
  try { json = await response.json(); }
  catch { throw oauthError('ChatGPT returned an invalid token response.', 'EPARSE'); }
  if (!response.ok) {
    const upstreamCode = credentials.isObject(json)
    ? (typeof json.error === 'string' ? json.error : json.error && typeof json.error.code === 'string' ? json.error.code : '')
    : '';
    throw oauthError('ChatGPT token exchange failed (HTTP ' + response.status + ').', 'ETOKEN', {
    httpStatus: response.status, upstreamCode: upstreamCode.slice(0, 128)
    });
  }
  if (!credentials.isObject(json) || typeof json.access_token !== 'string' || !json.access_token
    || (json.id_token !== undefined && (typeof json.id_token !== 'string' || !json.id_token))
    || !Number.isSafeInteger(Number(json.expires_in)) || Number(json.expires_in) <= 0
    || Number(json.expires_in) > 86400
    || (json.scope !== undefined && typeof json.scope !== 'string')) {
    throw oauthError('ChatGPT returned an incomplete token response.', 'ETOKEN');
  }
  return json;
}

function publicFlow(flow) {
  if (!flow) return null;
  return {
    flowId: flow.id, status: flow.status,
    ...(flow.account ? { account: flow.account } : {}),
    ...(flow.status === 'ok' ? { planEnabled: credentials.planEnabled(flow.scope) } : {}),
    ...(flow.error ? { error: flow.error } : {})
  };
}

function getFlow(id) {
  return flows.get(String(id || '')) || null;
}

function getAuthorizationFlow(id) {
  return publicFlow(getFlow(id));
}

function closeListener(flow, { immediate = false } = {}) {
  if (!flow) return;
  if (flow.timer) clearTimeout(flow.timer);
  flow.timer = null;
  if (flow.server) {
    const server = flow.server;
    flow.server = null;
    if (immediate) {
      try { server.closeAllConnections(); } catch { /* best effort */ }
    }
    try { server.close(); } catch { /* already closed */ }
  }
}

function scheduleFlowReap(flow) {
  if (!flow || flow.reapTimer) return;
  flow.reapTimer = setTimeout(() => flows.delete(flow.id), 60_000);
  flow.reapTimer.unref?.();
}

function finishFlow(flow, status, error) {
  if (!flow || flow.status !== 'pending') return false;
  flow.status = status;
  flow.error = error || null;
  closeListener(flow);
  recordDiagnostic(flow, status, error ? { errorCode: 'EOAUTH' } : {});
  scheduleFlowReap(flow);
  return true;
}

function cancelAuthorizationFlow(id) {
  const flow = getFlow(id);
  if (!flow) return false;
  if (flow.status === 'pending') finishFlow(flow, 'cancelled');
  return true;
}

function pruneFlows() {
  for (const [id, flow] of flows) {
    if (flow.status !== 'pending' && flow.status !== 'ok' && flow.status !== 'error') flows.delete(id);
  }
  while (flows.size >= MAX_FLOWS) {
    const oldest = flows.keys().next().value;
    cancelAuthorizationFlow(oldest);
    flows.delete(oldest);
  }
}

function callbackPage(title, message, ok) {
  const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + escape(title) + '</title></head><body style="font:16px system-ui;max-width:36rem;margin:3rem auto;padding:1rem">'
    + '<h1>' + escape(title) + '</h1><p>' + escape(message) + '</p>'
    + (ok ? '' : '<p>Return to mouaif and start sign-in again.</p>')
    + '<script>try{if(window.opener&&!window.opener.closed)window.close();}catch{}</script></body></html>';
}

function sendCallback(res, status, title, message, ok = false) {
  // A remote deployment completes a flow from a pasted callback URL, which has
  // no HTTP response to write to.
  if (!res || res.headersSent || res.writableEnded) return;
  const body = callbackPage(title, message, ok);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Connection': 'close',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
  });
  res.end(body);
}

function queryOf(req) {
  try { return new URL(req.url, 'http://127.0.0.1').searchParams; }
  catch { return new URLSearchParams(); }
}

// A remote deployment has no listener the browser could reach (OpenAI requires
// the loopback callback on the machine running the browser). The user therefore
// signs in locally with the same tool, then pastes the callback URL back:
// this parses it exactly as the local listener would and completes the flow.
function callbackQueryFromUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) {
    throw oauthError('Paste the callback URL from your browser address bar.', 'EBADINPUT');
  }
  const raw = value.trim();
  if (!raw) throw oauthError('Paste the callback URL from your browser address bar.', 'EBADINPUT');
  const appBase = 'http://127.0.0.1/auth/callback';
  let parsed;
  try { parsed = new URL(raw, appBase); }
  catch { throw oauthError('The pasted callback URL is not a valid URL.', 'EBADINPUT'); }
  // It may be a full callback URL or the query alone; either way it must be an
  // http(s) URL with the callback path, or no path when only a query was given.
  const queryOnly = !/^[a-z][a-z0-9+.-]*:/i.test(raw);
  if (!queryOnly && !(parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    throw oauthError('The pasted callback URL must be http(s).', 'EBADINPUT');
  }
  if (!queryOnly && parsed.pathname !== CALLBACK_PATH) {
    throw oauthError('The pasted URL is not a ChatGPT sign-in callback.', 'EBADINPUT');
  }
  if (queryOnly && raw.startsWith('/') && parsed.pathname !== CALLBACK_PATH) {
    throw oauthError('The pasted URL is not a ChatGPT sign-in callback.', 'EBADINPUT');
  }
  return parsed.searchParams;
}

async function completeAuthorizationFromUrl(flow, value) {
  if (flow.status !== 'pending') return { ok: false, error: 'This sign-in attempt has already finished.' };
  // Only a remote attempt accepts a pasted callback; a local one owns an
  // ephemeral listener, and letting a paste drive it would bypass the listener.
  if (!flow.remote) return { ok: false, error: 'This sign-in attempt completes through its own loopback callback.' };
  const query = callbackQueryFromUrl(value);
  if (['code', 'client_id', 'error', 'scope', 'state'].some((key) => query.getAll(key).length > 1)) {
    finishFlow(flow, 'error', 'ChatGPT returned duplicate callback parameters.');
    return { ok: false, error: flow.error };
  }
  await completeAuthorization(flow, query);
  if (flow.status === 'ok') return { ok: true, account: flow.account, planEnabled: credentials.planEnabled(flow.scope) };
  return { ok: false, error: flow.error || 'ChatGPT sign-in failed. Start again.' };
}

async function completeAuthorization(flow, query) {
  if (flow.status !== 'pending') return;
  const stillPending = () => {
    if (flow.status === 'pending') return true;
    if (flow.response) sendCallback(flow.response, 409, 'Sign-in already handled', 'Return to mouaif for the sign-in result.');
    closeListener(flow);
    return false;
  };
  const returnedState = query.get('state') || '';
  const returnedStateBuffer = Buffer.from(returnedState);
  const expectedStateBuffer = Buffer.from(flow.state);
  const safeLength = returnedState.length <= 256
    && returnedStateBuffer.length === expectedStateBuffer.length;
  if (query.getAll('state').length !== 1 || !safeLength
    || !crypto.timingSafeEqual(returnedStateBuffer, expectedStateBuffer)) {
    sendCallback(flow.response, 400, 'Sign-in not completed', 'The sign-in state did not match.');
    finishFlow(flow, 'error', safeError(oauthError('', 'ESTATE')));
    closeListener(flow, { immediate: true });
    scheduleFlowReap(flow);
    return;
  }
  // A callback is one-shot even when its state is invalid. Stop accepting new
  // connections before awaiting the network so a second request cannot exchange
  // it. The active response is allowed to flush; it is not forcibly destroyed.
  closeListener(flow);
  if (['code', 'client_id', 'error', 'scope'].some((key) => query.getAll(key).length > 1)) {
    if (flow.response) sendCallback(flow.response, 400, 'Sign-in not completed', 'The callback contained duplicate parameters.');
    finishFlow(flow, 'error', 'ChatGPT returned duplicate callback parameters.');
    return;
  }
  const providerError = query.get('error');
  if (providerError) {
    if (flow.response) sendCallback(flow.response, 400, 'Sign-in not completed', 'ChatGPT authorization was denied or failed.');
    finishFlow(flow, 'error', providerError === 'access_denied'
      ? 'ChatGPT authorization was denied. Start sign-in again.' : 'ChatGPT authorization failed. Start sign-in again.');
    return;
  }
  const code = query.get('code') || '';
  const returnedClientId = query.get('client_id');
  if (!code || code.length > 4096) {
    if (flow.response) sendCallback(flow.response, 400, 'Sign-in not completed', 'The authorization code is missing.');
    finishFlow(flow, 'error', 'ChatGPT did not return an authorization code.');
    return;
  }
  let clientId = flow.clientId;
  if (flow.registration) {
    if (!returnedClientId || returnedClientId === DYNAMIC_CLIENT_ID || returnedClientId.length > 256) {
      if (flow.response) sendCallback(flow.response, 400, 'Registration not completed', 'ChatGPT did not issue a client ID.');
      finishFlow(flow, 'error', 'ChatGPT dynamic registration did not issue a client ID.');
      return;
    }
    clientId = returnedClientId;
    flow.clientId = clientId;
  } else if (returnedClientId && returnedClientId !== flow.clientId) {
    if (flow.response) sendCallback(flow.response, 400, 'Sign-in not completed', 'The ChatGPT client registration changed.');
    finishFlow(flow, 'error', 'The returned ChatGPT client ID does not match this account.');
    return;
  }
  try {
    recordDiagnostic(flow, 'token_exchange');
    const json = await tokenRequest({
    grant_type: 'authorization_code', client_id: clientId, code,
    code_verifier: flow.codeVerifier, redirect_uri: flow.redirectUri, resource: RESOURCE
    }, { fetchImpl: flow.fetchImpl, flow });
    if (!stillPending()) return;
    if (typeof json.id_token !== 'string' || !json.id_token) {
    throw oauthError('ChatGPT did not return an ID token.', 'ETOKEN');
    }
    recordDiagnostic(flow, 'validate_identity');
    const claims = await verifyIdToken(json.id_token, {
    clientId, nonce: flow.nonce, fetchImpl: flow.fetchImpl, now: flow.now
    });
    if (!stillPending()) return;
    if (flow.selected && (claims.sub !== flow.selected.accountId || clientId !== flow.selected.clientId)) {
      throw oauthError('The validated identity does not match the selected account.', 'EACCOUNT_CONFLICT');
    }
    const scope = scopeString(json.scope) || flow.scopeRequest;
    // A returning registration keeps its stable label even if the verified
    // email changed; identity is matched by subject + issued client ID above.
    const account = flow.selected ? flow.selected.account : credentials.accountLabel(claims, clientId);
    const credential = credentials.normalized({
      version: 2, clientId, hostId: flow.hostId, account,
      accountId: claims.sub, accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
      expiresAt: flow.now() + Number(json.expires_in) * 1000,
      scope, idToken: json.id_token,
      ...(typeof claims.email === 'string' && claims.email ? { email: claims.email } : {})
    });
    // This also validates field sizes and the issued (not dynamic) client ID.
    credentials.parseCredential(credential);
    if (!stillPending()) return;
    await credentials.withAccountLock(account, async () => {
    if (!stillPending()) return;
    const previous = flow.authImpl.getToken('codex', account);
      if (previous && credentials.inspectCredential(previous).kind === 'legacy') {
      throw oauthError('Refusing to overwrite a preserved legacy credential.', 'EACCOUNT_CONFLICT');
      }
      if (previous !== null && !flow.selected) {
      throw oauthError('A new registration cannot overwrite an existing account.', 'EACCOUNT_CONFLICT');
      }
      if (flow.selected && previous === null) {
        throw oauthError('The selected ChatGPT account was removed during sign-in.', 'EAUTH_CHANGED');
      }
      const saved = await credentials.saveCredentialAndRegistration(credential, JSON.stringify(credential), previous,
      { authImpl: flow.authImpl, settingsImpl: flow.settingsImpl });
      if (saved === false) throw oauthError('ChatGPT account changed during sign-in.', 'EAUTH_CHANGED');
      }, { home: flow.home });
      if (!stillPending()) return;
      flow.account = account;
    flow.scope = scope;
    flow.status = 'ok';
    flow.error = null;
    recordDiagnostic(flow, 'complete');
    if (flow.response) sendCallback(flow.response, 200, 'ChatGPT sign-in complete',
      credentials.planEnabled(scope) ? 'Return to mouaif. ChatGPT plan usage is enabled.'
        : 'Return to mouaif. Identity sign-in succeeded, but ChatGPT plan usage was not granted.', true);
  } catch (cause) {
    flow.status = 'error';
    flow.error = safeError(cause);
    recordDiagnostic(flow, 'failed', { errorCode: cause.code || 'EOAUTH', httpStatus: cause.httpStatus });
    if (process.env.MOUAIF_TEST === '1') flow.testCause = cause.validationCause || cause.cause?.message || cause.message;
    if (flow.response) sendCallback(flow.response, 400, 'Sign-in not completed', flow.error);
  } finally {
    closeListener(flow);
    // Keep one public terminal result for the UI poll, then reap it.
    scheduleFlowReap(flow);
  }
}

function createCallbackServer(flow, { httpImpl = http } = {}) {
  const server = httpImpl.createServer((req, res) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; }
    catch { /* 404 below */ }
    if (req.method !== 'GET' || pathname !== CALLBACK_PATH) {
      sendCallback(res, 404, 'Not found', 'Not found.');
      return;
    }
    // Do not allow concurrent callbacks to enter token exchange twice.
    if (flow.status !== 'pending' || flow.callbackStarted) {
      sendCallback(res, 409, 'Sign-in already handled', 'Return to mouaif for the sign-in result.');
      return;
    }
    flow.callbackStarted = true;
    flow.response = res;
    completeAuthorization(flow, queryOf(req)).catch((cause) => {
      flow.status = 'error';
      flow.error = safeError(cause);
      sendCallback(res, 500, 'Sign-in not completed', flow.error);
      closeListener(flow);
    });
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  return server;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    // No host header, proxy header, or public origin participates in this
    // listener. Only an ephemeral port on the IPv4 loopback interface.
    server.listen(0, '127.0.0.1');
  });
}

function buildAuthorizeUrl(flow) {
  const url = new URL(AUTHORIZE_URL);
  const params = {
    client_id: flow.clientId,
    ext_agent_host_id: flow.hostId,
    response_type: 'code', redirect_uri: flow.redirectUri,
    scope: flow.scopeRequest, resource: RESOURCE,
    state: flow.state, nonce: flow.nonce,
    code_challenge_method: 'S256', code_challenge: challengeFor(flow.codeVerifier)
  };
  if (flow.registration) params.agent_name_hint = AGENT_NAME;
  else {
    if (flow.idTokenHint) params.id_token_hint = flow.idTokenHint;
    if (flow.loginHint) params.login_hint = flow.loginHint;
    if (flow.enablePlanUsage) params.prompt = 'consent';
  }
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function startAuthorizationFlow({
  account, confirmPlanUsage = false, enablePlanUsage = false, remote = false,
  fetchImpl = globalThis.fetch, httpImpl = http,
  authImpl = auth, settingsImpl = settings,
  now = Date.now, hostId, flowTtlMs = FLOW_TTL_MS
} = {}) {
  if (account !== undefined && (!credentials.text(account, 1024))) {
    throw oauthError('A valid ChatGPT account selection is required.', 'EBADINPUT');
  }
  if (confirmPlanUsage !== true && enablePlanUsage === true) {
    throw oauthError('Explicit plan-usage confirmation is required.', 'ECONFIRMATION');
  }
  pruneFlows();
  let selected = null;
  if (account) {
    const blob = authImpl.getToken('codex', account);
    const inspected = credentials.inspectCredential(blob);
    if (inspected.kind === 'legacy') {
      throw oauthError('This legacy account is preserved but cannot be reauthorized as an official credential.', 'EINVALID_CREDENTIAL');
    }
    const registration = credentials.registrations(settingsImpl)[account];
    const source = inspected.credential || registration;
    if (!source || !credentials.text(source.clientId, 256) || !credentials.text(source.accountId, 512)) {
      throw oauthError('The saved ChatGPT registration is incomplete.', 'EINVALID_CREDENTIAL');
    }
    selected = {
      account, accountId: source.accountId, clientId: source.clientId,
      idToken: inspected.credential?.idToken || null,
      email: inspected.credential?.email || registration?.email || null
    };
  }
  const stableHostId = hostId || credentials.getOrCreateHostId({ settingsImpl });
  const flow = {
    id: randomValue(18), status: 'pending', createdAt: now(), expiresAt: now() + flowTtlMs,
    state: randomValue(32), nonce: randomValue(32), codeVerifier: randomValue(64),
    hostId: stableHostId, registration: !selected, selected, remote: remote === true,
    authImpl, settingsImpl, home: settingsImpl.MOUAIF_HOME,
    clientId: selected ? selected.clientId : DYNAMIC_CLIENT_ID,
    idTokenHint: selected?.idToken || null, loginHint: selected?.email || null,
    enablePlanUsage: enablePlanUsage === true,
    // OpenAI's OSS dynamic-registration flow grants the ChatGPT plan scopes
    // at first registration. Both reference clients (pi, opencode) and our
    // own docs send the complete set on every ordinary sign-in: requesting
    // identity scopes alone makes the new client fail with invalid_client.
    // Consent is still explicit: the browser asks the user to allow them,
    // and a declined grant is retained with plan usage disabled.
    scopeRequest: COMPLETE_SCOPES.join(' '),
    fetchImpl, now, callbackStarted: false, response: null,
    account: null, scope: '', error: null, server: null, timer: null
  };
  if (flow.remote) {
    // Remote: the browser's 127.0.0.1 is not this machine, so a listener here
    // would never be reached. Pick an unused ephemeral loopback port for the
    // redirect URI only; the user pastes the callback URL back instead.
    const probe = createCallbackServer(flow, { httpImpl });
    try { await listen(probe); } catch (cause) {
      closeListener(flow);
      throw oauthError('Could not reserve a ChatGPT callback port.', 'ELISTENER', { cause });
    }
    const address = probe.address();
    closeListener({ server: probe });
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1' || !address.port) {
      throw oauthError('The reserved ChatGPT callback port is invalid.', 'ELISTENER');
    }
    flow.redirectUri = 'http://127.0.0.1:' + address.port + CALLBACK_PATH;
  } else {
    flow.server = createCallbackServer(flow, { httpImpl });
    try {
      await listen(flow.server);
    } catch (cause) {
      closeListener(flow);
      throw oauthError('Could not start the local ChatGPT callback listener.', 'ELISTENER', { cause });
    }
    const address = flow.server.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1' || !address.port) {
      closeListener(flow);
      throw oauthError('The local ChatGPT callback listener has an invalid address.', 'ELISTENER');
    }
    flow.redirectUri = 'http://127.0.0.1:' + address.port + CALLBACK_PATH;
  }
  flow.authorizeUrl = buildAuthorizeUrl(flow);
  flows.set(flow.id, flow);
  flow.timer = setTimeout(() => {
    if (flow.status === 'pending') {
      finishFlow(flow, 'expired', 'ChatGPT sign-in expired. Start sign-in again.');
      closeListener(flow, { immediate: true });
    }
  }, Math.max(1, flow.expiresAt - now()));
  flow.timer.unref?.();
  recordDiagnostic(flow, 'awaiting_callback');
  return {
    mode: flow.remote ? 'remote' : 'local', flowId: flow.id, authorizeUrl: flow.authorizeUrl,
    redirectUri: flow.redirectUri, expiresAt: flow.expiresAt,
    ...(flow.remote ? { pasteRequired: true } : {})
  };
}

// Cross-process refresh: re-read under the account file lock. If another
// process already rotated this exact token, return its saved replacement
// instead of presenting the consumed refresh token a second time.
async function refresh({
  provider, account, refreshToken, scope, baseUrl, credential: suppliedCredential,
  fetchImpl = globalThis.fetch, authImpl = auth, settingsImpl = settings,
  now = Date.now, home
} = {}) {
  void provider; void scope; void baseUrl; // Official endpoint and grant are fixed.
  if (!credentials.text(account, 1024)) throw oauthError('ChatGPT account is required.', 'EBADINPUT');
  return credentials.withAccountLock(account, async () => {
    const previousBlob = authImpl.getToken('codex', account);
    const inspected = credentials.inspectCredential(previousBlob);
    if (inspected.kind !== 'active') {
      throw oauthError('ChatGPT credentials are unavailable. Sign in again.', 'ENOAUTH');
    }
    let current = inspected.credential;
    if (suppliedCredential) {
      const expected = credentials.parseCredential(suppliedCredential);
      if (expected.account !== account) throw oauthError('ChatGPT account mismatch.', 'EAUTH_CHANGED');
      // A stale generic caller may hold the pre-rotation blob. Only its refresh
      // token is used to recognize an already-completed rotation, never to
      // overwrite newer identity/client fields.
      if (expected.refreshToken && current.refreshToken !== expected.refreshToken) {
        if (current.refreshToken && current.accessToken !== expected.accessToken) {
          return { ...current, credential: current, persisted: true, alreadyRefreshed: true };
        }
        throw oauthError('ChatGPT account changed during refresh.', 'EAUTH_CHANGED');
      }
    }
    if (!current.refreshToken || (refreshToken && current.refreshToken !== refreshToken)) {
      if (refreshToken && current.refreshToken && current.refreshToken !== refreshToken) {
        return { ...current, credential: current, persisted: true, alreadyRefreshed: true };
      }
      throw oauthError('ChatGPT refresh token is missing. Sign in again.', 'ENOAUTH');
    }
    const json = await tokenRequest({
      grant_type: 'refresh_token', client_id: current.clientId,
      refresh_token: current.refreshToken, resource: RESOURCE
    }, { fetchImpl }).catch(async (cause) => {
      if (TERMINAL_REFRESH_ERRORS.has(cause.upstreamCode)) {
        const cleared = credentials.signedOutCredential(current);
        const saved = await credentials.saveCredentialAndRegistration(current, JSON.stringify(cleared), previousBlob,
        { authImpl, settingsImpl });
        if (saved === false) throw oauthError('ChatGPT account changed during refresh.', 'EAUTH_CHANGED');
        throw oauthError('ChatGPT session expired. Sign in again with the saved account.', 'EREAUTH_REQUIRED', {
          terminal: true, upstreamCode: cause.upstreamCode
        });
      }
      throw cause;
    });
    // A refresh has no new authorization-transaction nonce. When a new ID token
    // is returned, verify it as such and require the same subject; otherwise
    // retain the already validated identity and previous retained ID token.
    // Access-token claims are never used as a substitute for identity proof.
    const claims = json.id_token ? await verifyIdToken(json.id_token, {
      clientId: current.clientId, nonce: undefined, fetchImpl, now, refresh: true
    }) : { sub: current.accountId, ...(current.email ? { email: current.email } : {}) };
    if (claims.sub !== current.accountId) throw oauthError('ChatGPT identity changed during refresh.', 'EAUTH_CHANGED');
    const next = credentials.normalized({
      ...current,
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : current.refreshToken,
      expiresAt: now() + Number(json.expires_in) * 1000,
      scope: scopeString(json.scope) || current.scope,
      ...(json.id_token ? { idToken: json.id_token } : {}),
      ...(claims.email ? { email: claims.email } : {})
      });
    credentials.parseCredential(next);
    // Re-read immediately before CAS: revocation/sign-in may have happened
    // while network and JWKS requests were in flight (same process excluded by
    // the account lock, other processes excluded by expected-value CAS).
    const latestBlob = authImpl.getToken('codex', account);
    if (latestBlob !== previousBlob) throw oauthError('ChatGPT account changed during refresh.', 'EAUTH_CHANGED');
    const saved = await credentials.saveCredentialAndRegistration(next, JSON.stringify(next), previousBlob,
    { authImpl, settingsImpl });
    if (saved === false) throw oauthError('ChatGPT account changed during refresh.', 'EAUTH_CHANGED');
    // persisted:true tells the parent/generic auth integration not to perform
    // its legacy second write/CAS. Full v2 fields are preserved in `credential`.
    return { ...next, credential: next, persisted: true, alreadyRefreshed: false };
  }, { home: home || settingsImpl.MOUAIF_HOME });
}

async function revoke({
  account, confirmation, fetchImpl = globalThis.fetch, authImpl = auth,
  settingsImpl = settings, now = Date.now, sleep,
  home, discoveryImpl = discovery
} = {}) {
  if (confirmation !== 'REVOKE CHATGPT ACCESS') throw oauthError('Exact revocation confirmation is required.', 'ECONFIRMATION');
  if (!credentials.text(account, 1024)) throw oauthError('ChatGPT account is required.', 'EBADINPUT');
  return credentials.withAccountLock(account, async () => {
    const previousBlob = authImpl.getToken('codex', account);
    const inspected = credentials.inspectCredential(previousBlob);
    if (inspected.kind === 'legacy') {
      throw oauthError('Legacy credentials are preserved and are never sent to OAuth endpoints.', 'EINVALID_CREDENTIAL');
    }
    const registration = credentials.registrations(settingsImpl)[account];
    const current = inspected.credential || registration;
    if (!current || !credentials.text(current.clientId, 256)) {
      throw oauthError('ChatGPT registration was not found.', 'ENOAUTH');
    }
    let revoked = false;
    let failure = null;
    if (inspected.kind === 'active' && current.refreshToken) {
      let config;
      try { config = await discoveryImpl({ fetchImpl }); }
      catch (cause) { failure = cause; }
      if (config) {
        const delays = [0, 250, 1000];
        for (let attempt = 0; attempt < delays.length; attempt++) {
          if (delays[attempt]) await (sleep || ((ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); })))(delays[attempt]);
          try {
            const response = await fetchImpl(config.revocation_endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
              body: new URLSearchParams({
                token: current.refreshToken, token_type_hint: 'refresh_token', client_id: current.clientId
              }).toString(), redirect: 'error', signal: AbortSignal.timeout(15000)
            });
            // Consume/cancel the body without retaining it in diagnostics.
            try { await response.arrayBuffer(); } catch { /* status is authoritative */ }
            if (response.status === 200) { revoked = true; failure = null; break; }
            failure = oauthError('ChatGPT revocation returned HTTP ' + response.status + '.', 'EREVOKE', { httpStatus: response.status });
            // Other 4xx responses will not become success through backoff.
            if (response.status < 500 && response.status !== 429) break;
          } catch (cause) { failure = cause; }
        }
      }
    } else if (inspected.kind === 'signed-out') {
    // Local sign-out is not proof of remote revocation. Only a previously
    // confirmed response may be reported as such on a retry.
    revoked = inspected.credential.remoteRevocationConfirmed === true;
    if (!revoked) failure = oauthError('Remote revocation was not confirmed by the earlier sign-out.', 'EREVOKE');
    }
    const source = inspected.credential || {
      ...current, account, accountId: current.accountId || registration?.accountId,
      hostId: current.hostId || registration?.hostId || credentials.getOrCreateHostId({ settingsImpl }),
      email: current.email || registration?.email
    };
    if (!source.accountId || !source.hostId) throw oauthError('ChatGPT registration is incomplete.', 'EINVALID_CREDENTIAL');
    const cleared = credentials.signedOutCredential(source, revoked);
    const registrationMetadata = { ...source, account };
    const saved = await credentials.saveCredentialAndRegistration(registrationMetadata, JSON.stringify(cleared), previousBlob,
    { authImpl, settingsImpl });
    if (saved === false) throw oauthError('ChatGPT account changed during revocation.', 'EAUTH_CHANGED');
    recordDiagnostic(null, 'revocation_complete', { errorCode: revoked ? undefined : 'EREVOKE' });
    return { ok: true, account, revoked, localSignedOut: true, remoteRevocationConfirmed: revoked,
      ...(failure && !revoked ? { error: 'Local tokens were removed, but remote revocation was not confirmed. You can disconnect mouaif in ChatGPT Settings.', code: 'EREVOKE' } : {}) };
  }, { home: home || settingsImpl.MOUAIF_HOME });
}

function clearOAuthCaches() {
  discoveryPromise = null;
  jwksCache.clear();
}

function register() {
  if (!auth.getRefresher('codex')) auth.registerRefresher('codex', refresh);
}

module.exports = {
  ISSUER, AUTHORIZE_URL, TOKEN_URL, DISCOVERY_URL, JWKS_URL, RESOURCE,
  CLIENT_ID, DYNAMIC_CLIENT_ID, AGENT_NAME, CALLBACK_PATH,
  IDENTITY_SCOPES, PLAN_SCOPES, COMPLETE_SCOPES, FLOW_TTL_MS,
  TERMINAL_REFRESH_ERRORS,
  oauthError, safeError, randomValue, challengeFor,
  decodePart, rsaKeyFromJwk, verifyIdToken, validateDiscovery,
  discovery, jwksFor, tokenRequest, scopeString,
  buildAuthorizeUrl, startAuthorizationFlow, getAuthorizationFlow,
  cancelAuthorizationFlow, completeAuthorization, completeAuthorizationFromUrl,
  callbackQueryFromUrl, createCallbackServer,
  refresh, revoke, register, clearOAuthCaches,
  publicFlow, flows,
  // Test/integration introspection without the retired device API.
  _private: { listen, closeListener, finishFlow }
};
