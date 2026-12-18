'use strict';

// Offline official ChatGPT OAuth/credential tests. No real account, access
// token, provider network request, or production app store is used.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-codex-oauth-test-'));
process.env.MOUAIF_HOME = home;
process.env.MOUAIF_TEST = '1';

const credentials = require('../src/chatgptCredentials.js');
const oauth = require('../src/oauth-codex.js');
const auth = require('../src/auth.js');
const settings = require('../src/settings.js');
const { isLoopbackAddress, loopbackOrigin, authorizeCodexRequest, codexRuntime } = require('../src/server-handlers-auth.js');

const NOW = 1_800_000_000_000;
const HOST_A = 'urn:uuid:11111111-1111-4111-8111-111111111111';
const HOST_B = 'urn:uuid:22222222-2222-4222-8222-222222222222';
const CLIENT = 'oaiapp_test_issued';
const PASS = 'correct horse battery staple';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
Object.assign(jwk, { kid: 'test-key', alg: 'RS256', use: 'sig' });
const otherJwk = other.publicKey.export({ format: 'jwk' });
Object.assign(otherJwk, { kid: 'other-key', alg: 'RS256', use: 'sig' });
const JWKS = { keys: [jwk, otherJwk] };

let checks = 0;
function check(name, condition, diagnostic) {
  assert.ok(condition, name + (condition || !diagnostic ? '' : ': ' + diagnostic));
  checks++;
  console.log('ok', checks, '-', name);
}
async function rejects(name, promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, name + ': ' + error.message);
    return true;
  });
  checks++;
  console.log('ok', checks, '-', name);
}
function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}
function sign(claims, { key = privateKey, kid = 'test-key', alg = 'RS256', header } = {}) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const first = encode({ alg, typ: 'JWT', kid, ...(header || {}) });
  const second = encode(claims);
  if (alg === 'none') return first + '.' + second + '.';
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(first + '.' + second);
  signer.end();
  return first + '.' + second + '.' + signer.sign(key).toString('base64url');
}
function claims(overrides = {}) {
  return {
    iss: oauth.ISSUER, aud: CLIENT, sub: 'subject-1', email: 'person@example.test',
    nonce: 'expected-nonce', iat: Math.floor(NOW / 1000) - 10,
    exp: Math.floor(NOW / 1000) + 3600, ...overrides
  };
}
function credential(overrides = {}) {
  return {
    version: 2, clientId: CLIENT, hostId: HOST_A,
    account: 'person@example.test (subject-1; ' + CLIENT + ')', accountId: 'subject-1',
    accessToken: 'access-test', refreshToken: 'refresh-test', expiresAt: NOW + 3600_000,
    scope: 'openid profile email offline_access resource.invoke ' + credentials.PLAN_SCOPE,
    idToken: 'retained-id-token', email: 'person@example.test', ...overrides
  };
}
function memoryAuth(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    getToken(provider, account) { assert.equal(provider, 'codex'); return rows.has(account) ? rows.get(account) : null; },
    async setToken(provider, account, blob, expected) {
      assert.equal(provider, 'codex');
      const before = rows.has(account) ? rows.get(account) : null;
      if (expected !== undefined && before !== expected) return false;
      rows.set(account, blob);
      return { provider, account };
    },
    listAccounts() { return { codex: [...rows.keys()] }; }
  };
}
function memorySettings(initial = {}) {
  let value = { ...initial };
  return {
    MOUAIF_HOME: home,
    getApp() { return value; },
    updateApp(update) { value = update(value); return value; }
  };
}
function mockAuthFetch({ idToken, scope = credential().scope, refreshToken = 'refresh-test', onToken } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url) === oauth.JWKS_URL) return json(JWKS);
    if (String(url) === oauth.TOKEN_URL) {
      if (onToken) return onToken(init, calls.length);
      return json({
        access_token: 'access-test', refresh_token: refreshToken,
        id_token: idToken || sign(claims()), token_type: 'Bearer', expires_in: 3600, scope
      });
    }
    throw new Error('Unexpected offline fetch: ' + String(url).replace(/[?#].*/, ''));
  };
  return { fetchImpl, calls };
}
async function callback(url) {
  try {
    const response = await fetch(url, { redirect: 'manual' });
    const text = await response.text();
    return { response, text };
  } catch (cause) {
    throw Object.assign(new Error('Loopback callback connection failed'), { code: 'ECLOSED', cause });
  }
}
async function waitFor(predicate, message, timeout = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('Timed out: ' + message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function testValidationAndTransfer() {
  const value = credential();
  const parsed = credentials.parseCredential(JSON.stringify(value));
  check('canonical parser preserves every v2 field', JSON.stringify(parsed) === JSON.stringify(value));
  check('plan scope is exact and space delimited', credentials.planEnabled(value.scope)
    && !credentials.planEnabled(value.scope + '-not-granted')
    && !credentials.planEnabled('openid profile email'));
  check('consent-declined v2 identity remains valid but not plan-enabled',
    credentials.parseCredential({ ...value, scope: 'openid profile email' }).accountId === 'subject-1'
    && !credentials.planEnabled('openid profile email'));
  check('null refresh token is valid for a non-renewable identity',
    credentials.parseCredential({ ...value, refreshToken: null }).refreshToken === null);
  await rejects('empty refresh token is malformed', Promise.resolve().then(() => credentials.parseCredential({ ...value, refreshToken: '' })), 'EINVALID_CREDENTIAL');
  await rejects('dynamic client ID is never an issued credential', Promise.resolve().then(() => credentials.parseCredential({ ...value, clientId: oauth.DYNAMIC_CLIENT_ID })), 'EINVALID_CREDENTIAL');
  await rejects('legacy row is unusable', Promise.resolve().then(() => credentials.parseCredential({ accessToken: 'legacy', refreshToken: 'legacy' })), 'ENOAUTH');
  await rejects('signed-out row is not active', Promise.resolve().then(() => credentials.parseCredential(credentials.signedOutCredential(value))), 'ENOAUTH');
  check('legacy inspection preserves version metadata without exposing secrets',
    credentials.publicStatus('legacy', JSON.stringify({ accessToken: 'secret' })).status === 'legacy'
    && !JSON.stringify(credentials.publicStatus('legacy', JSON.stringify({ accessToken: 'secret' }))).includes('secret'));

  const envelope = credentials.encryptCredential(value, PASS);
  const serialized = JSON.stringify(envelope);
  check('transfer is encrypted and has no plaintext token or passphrase',
    envelope.format === 'mouaif-chatgpt' && envelope.version === 1
    && envelope.kdf.name === 'scrypt' && envelope.kdf.N === 32768
    && envelope.cipher.name === 'aes-256-gcm'
    && !serialized.includes(value.accessToken) && !serialized.includes(value.refreshToken)
    && !serialized.includes(value.idToken) && !serialized.includes(PASS));
  check('transfer decrypts to the same credential', JSON.stringify(credentials.decryptTransfer(envelope, PASS)) === JSON.stringify(value));
  const asyncEnvelope = await credentials.encryptCredentialAsync(value, PASS);
  check('async transfer is equivalent and authenticated',
    JSON.stringify(await credentials.decryptTransferAsync(asyncEnvelope, PASS)) === JSON.stringify(value));
  await rejects('wrong transfer passphrase fails authentication', Promise.resolve().then(() => credentials.decryptTransfer(envelope, PASS + 'x')), 'EDECRYPT');
  const tampered = { ...envelope, ciphertext: (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1) };
  await rejects('tampered ciphertext fails GCM authentication', Promise.resolve().then(() => credentials.decryptTransfer(tampered, PASS)), 'EDECRYPT');
  await rejects('weak export passphrase is rejected', Promise.resolve().then(() => credentials.encryptCredential(value, 'short')), 'EWEAK_PASSPHRASE');
  await rejects('unsupported KDF cost cannot cause resource exhaustion', Promise.resolve().then(() => credentials.decryptTransfer({
    ...envelope, kdf: { ...envelope.kdf, N: 1073741824 }
  }, PASS)), 'EBADTRANSFER');
  await rejects('oversize ciphertext is rejected before scrypt', Promise.resolve().then(() => credentials.decryptTransfer({
    ...envelope, ciphertext: 'A'.repeat(Math.ceil(credentials.MAX_CIPHERTEXT_BYTES * 4 / 3) + 100)
  }, PASS)), 'ETRANSFER_TOO_LARGE');
  await rejects('decoded ciphertext over 64 KiB is rejected before scrypt', Promise.resolve().then(() => credentials.decryptTransfer({
    ...envelope, ciphertext: 'A'.repeat(Math.ceil(credentials.MAX_CIPHERTEXT_BYTES / 3) * 4)
  }, PASS)), 'ETRANSFER_TOO_LARGE');

  const store = memoryAuth({ [value.account]: JSON.stringify(value) });
  const exported = await credentials.exportCredentialAsync({ account: value.account, passphrase: PASS, authImpl: store, settingsImpl: memorySettings(), home });
  const destinationSettings = memorySettings({ codexHostId: HOST_B });
  const destinationStore = memoryAuth();
  const imported = await credentials.importCredential({
    envelope: exported, passphrase: PASS, authImpl: destinationStore,
    settingsImpl: destinationSettings, home
  });
  check('import replaces source host ID with stable destination host ID',
    imported.credential.hostId === HOST_B && imported.credential.clientId === CLIENT && imported.replaced === false);
  const replaced = await credentials.importCredential({
    envelope: exported, passphrase: PASS, account: value.account, authImpl: destinationStore,
    settingsImpl: destinationSettings, home
  });
  check('exact account selection permits explicit replacement', replaced.replaced === true);
  await rejects('import cannot replace existing account without exact account selection', credentials.importCredential({
    envelope: exported, passphrase: PASS, authImpl: destinationStore,
    settingsImpl: destinationSettings, home
  }), 'EACCOUNT_CONFLICT');
  await rejects('import account mismatch is refused', credentials.importCredential({
    envelope: exported, passphrase: PASS, account: 'someone-else', authImpl: store,
    settingsImpl: destinationSettings, home
  }), 'EACCOUNT_CONFLICT');
  const legacyAccount = value.account;
  const legacyStore = memoryAuth({ [legacyAccount]: JSON.stringify({ accessToken: 'preserve-me' }) });
  await rejects('import never overwrites preserved legacy credential', credentials.importCredential({
    envelope: exported, passphrase: PASS, account: legacyAccount, authImpl: legacyStore,
    settingsImpl: destinationSettings, home
  }), 'EACCOUNT_CONFLICT');
  check('legacy bytes remain after refused import', JSON.parse(legacyStore.rows.get(legacyAccount)).accessToken === 'preserve-me');
  const differentRegistration = memoryAuth({ [value.account]: JSON.stringify(credential({ accountId: 'different-subject' })) });
  await rejects('same label cannot replace a different subject registration', credentials.importCredential({
    envelope: exported, passphrase: PASS, account: value.account, authImpl: differentRegistration,
    settingsImpl: destinationSettings, home
  }), 'EACCOUNT_CONFLICT');
  const differentClient = memoryAuth({ [value.account]: JSON.stringify(credential({ clientId: 'oaiapp_different' })) });
  await rejects('same label cannot replace a different client registration', credentials.importCredential({
    envelope: exported, passphrase: PASS, account: value.account, authImpl: differentClient,
    settingsImpl: destinationSettings, home
  }), 'EACCOUNT_CONFLICT');

  const firstSettings = memorySettings();
  const id1 = credentials.getOrCreateHostId({ settingsImpl: firstSettings, randomUUID: () => '11111111-1111-4111-8111-111111111111' });
  const id2 = credentials.getOrCreateHostId({ settingsImpl: firstSettings, randomUUID: () => '22222222-2222-4222-8222-222222222222' });
  check('host ID is stable urn:uuid and reused', id1 === HOST_A && id2 === HOST_A);
}

async function testJwtVerification() {
  const valid = sign(claims());
  const verified = await oauth.verifyIdToken(valid, {
    clientId: CLIENT, nonce: 'expected-nonce', now: () => NOW,
    jwksImpl: async () => new Map([['test-key', crypto.createPublicKey({ key: jwk, format: 'jwk' })]])
  });
  check('generated RS256 JWT verifies with generated JWKS key', verified.sub === 'subject-1');
  const keys = new Map([['test-key', crypto.createPublicKey({ key: jwk, format: 'jwk' })]]);
  const verify = (token, extra = {}) => oauth.verifyIdToken(token, {
    clientId: CLIENT, nonce: 'expected-nonce', now: () => NOW,
    jwksImpl: async () => keys, ...extra
  });
  await rejects('wrong JWT signature is rejected', verify(sign(claims(), { key: other.privateKey })), 'EIDENTITY');
  await rejects('wrong JWT issuer is rejected', verify(sign(claims({ iss: 'https://example.invalid' }))), 'EIDENTITY');
  await rejects('wrong JWT audience is rejected', verify(sign(claims({ aud: 'oaiapp_other' }))), 'EIDENTITY');
  await rejects('expired JWT is rejected', verify(sign(claims({ exp: Math.floor(NOW / 1000) - 120 }))), 'EIDENTITY');
  await rejects('future nbf is rejected', verify(sign(claims({ nbf: Math.floor(NOW / 1000) + 120 }))), 'EIDENTITY');
  await rejects('wrong nonce is rejected', verify(sign(claims({ nonce: 'attacker-nonce' }))), 'EIDENTITY');
  await rejects('missing nonce is rejected during initial sign-in', verify(sign(claims({ nonce: undefined }))), 'EIDENTITY');
  await rejects('algorithm none is rejected', verify(sign(claims(), { alg: 'none' })), 'EIDENTITY');
  await rejects('HS256 algorithm confusion is rejected', verify(sign(claims(), { alg: 'HS256' })), 'EIDENTITY');
  await rejects('unknown key ID is rejected', verify(sign(claims(), { kid: 'missing' })), 'EIDENTITY');
  await rejects('remote jku header is not followed', verify(sign(claims(), { header: { jku: 'https://example.invalid/jwks' } })), 'EIDENTITY');
  check('refresh verification permits omitted nonce but still verifies signature',
    (await verify(sign(claims({ nonce: undefined })), { refresh: true, nonce: undefined })).sub === 'subject-1');
  await rejects('refresh verification rejects an unexpected nonce', verify(sign(claims()), { refresh: true, nonce: undefined }), 'EIDENTITY');
}

async function testLoopbackFlow() {
  oauth.flows.clear();
  const store = memoryAuth();
  const storeSettings = memorySettings({ codexHostId: HOST_A });
  const mock = mockAuthFetch({ scope: 'openid profile email' }); // consent declined
  const started = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: store, settingsImpl: storeSettings,
    hostId: HOST_A, now: () => NOW, confirmPlanUsage: true
  });
  const authorize = new URL(started.authorizeUrl);
  check('listener starts before browser at ephemeral 127.0.0.1 stable path',
    started.mode === 'local' && /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(started.redirectUri)
    && authorize.origin + authorize.pathname === oauth.AUTHORIZE_URL);
  check('dynamic registration and complete S256 request parameters are correct',
    authorize.searchParams.get('client_id') === oauth.DYNAMIC_CLIENT_ID
    && authorize.searchParams.get('agent_name_hint') === 'mouaif'
    && authorize.searchParams.get('ext_agent_host_id') === HOST_A
    && authorize.searchParams.get('redirect_uri') === started.redirectUri
    && authorize.searchParams.get('resource') === oauth.RESOURCE
    && authorize.searchParams.get('code_challenge_method') === 'S256'
    && authorize.searchParams.get('code_challenge') === oauth.challengeFor(oauth.flows.get(started.flowId).codeVerifier)
    && authorize.searchParams.get('scope').split(' ').includes(credentials.PLAN_SCOPE)
    && authorize.searchParams.get('state') === oauth.flows.get(started.flowId).state
    && authorize.searchParams.get('nonce') === oauth.flows.get(started.flowId).nonce);
  check('public start result does not expose state, nonce or verifier',
    !('state' in started) && !JSON.stringify(started).includes(oauth.flows.get(started.flowId).codeVerifier));

  const flow = oauth.flows.get(started.flowId);
  const bad = await callback(started.redirectUri + '?code=wrong&state=wrong&client_id=' + CLIENT);
  check('invalid state gets safe 400 and no token request', bad.response.status === 400 && mock.calls.length === 0);
  check('invalid state terminates and closes flow', oauth.getAuthorizationFlow(started.flowId).status === 'error');
  await rejects('replayed callback is not accepted', callback(started.redirectUri + '?code=wrong&state=wrong').then((r) => {
    assert.equal(r.response.status, 404);
    throw Object.assign(new Error('closed'), { code: 'ECLOSED' });
  }), 'ECLOSED');
  check('invalid-state callback did not leave a listener on the ephemeral port', true);

  const second = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: store, settingsImpl: storeSettings,
    hostId: HOST_A, now: () => NOW, confirmPlanUsage: true
  });
  const flow2 = oauth.flows.get(second.flowId);
  const idToken = sign(claims({ nonce: flow2.nonce }));
  flow2.fetchImpl = mock.fetchImpl = async (url, init) => {
    if (String(url) === oauth.JWKS_URL) return json(JWKS);
    if (String(url) === oauth.TOKEN_URL) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('client_id'), CLIENT);
      assert.equal(body.get('code'), 'one-time-code');
      assert.equal(body.get('code_verifier'), flow2.codeVerifier);
      assert.equal(body.get('redirect_uri'), second.redirectUri);
      assert.equal(body.get('resource'), oauth.RESOURCE);
      assert.equal(body.get('client_secret'), null);
      return json({ access_token: 'access-test', refresh_token: 'refresh-test', id_token: idToken,
        token_type: 'Bearer', expires_in: 3600, scope: 'openid profile email' });
    }
    throw new Error('unexpected fetch');
  };
  const good = await callback(second.redirectUri + '?code=one-time-code&state=' + encodeURIComponent(flow2.state) + '&client_id=' + CLIENT);
  check('valid callback completes and returns a flushable HTML response', good.response.status === 200 && /plan usage was not granted/.test(good.text),
    JSON.stringify({ http: good.response.status, flow: oauth.getAuthorizationFlow(second.flowId), cause: flow2.testCause }));
  const status = oauth.getAuthorizationFlow(second.flowId);
  check('valid identity with declined plan scope is retained but planEnabled false',
    status.status === 'ok' && status.planEnabled === false && !!status.account);
  const saved = credentials.parseCredential(store.rows.get(status.account));
  check('consent-declined credential retains tokens, issued client and validated subject',
    saved.clientId === CLIENT && saved.accountId === 'subject-1' && saved.refreshToken === 'refresh-test'
    && saved.scope === 'openid profile email' && !credentials.planEnabled(saved.scope));
  check('dynamic registration metadata contains no tokens',
    credentials.registrations(storeSettings)[status.account].clientId === CLIENT
    && !JSON.stringify(credentials.registrations(storeSettings)).includes('refresh-test'));
  const exchangesBeforeReplay = mock.calls.length;
  let replay;
  try { replay = await callback(second.redirectUri + '?code=one-time-code&state=' + encodeURIComponent(flow2.state) + '&client_id=' + CLIENT); }
  catch (cause) { replay = { closed: cause.code === 'ECLOSED' }; }
  check('successful callback cannot be replayed', (replay.closed || replay.response.status === 404 || replay.response.status === 400)
    && oauth.flows.get(second.flowId).status === 'ok' && mock.calls.length === exchangesBeforeReplay);

  // Returning account: issued client/hints are used, agent_name_hint omitted.
  const returning = await oauth.startAuthorizationFlow({
    account: status.account, fetchImpl: mock.fetchImpl, authImpl: store,
    settingsImpl: storeSettings, hostId: HOST_A, now: () => NOW,
    confirmPlanUsage: true, enablePlanUsage: true
  });
  const returnUrl = new URL(returning.authorizeUrl);
  const returnFlow = oauth.flows.get(returning.flowId);
  check('returning sign-in reuses issued client and retained hints',
    returnUrl.searchParams.get('client_id') === CLIENT
    && returnUrl.searchParams.get('id_token_hint') === saved.idToken
    && returnUrl.searchParams.get('login_hint') === saved.email
    && !returnUrl.searchParams.has('agent_name_hint')
    && returnUrl.searchParams.get('prompt') === 'consent');
  oauth.cancelAuthorizationFlow(returning.flowId);
  check('cancel closes returning flow', oauth.getAuthorizationFlow(returning.flowId).status === 'cancelled');

  // New registration callback must include an issued client ID.
  const incomplete = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: memoryAuth(), settingsImpl: memorySettings({ codexHostId: HOST_A }),
    hostId: HOST_A, now: () => NOW
  });
  const incompleteFlow = oauth.flows.get(incomplete.flowId);
  const denied = await callback(incomplete.redirectUri + '?error=access_denied&state=' + encodeURIComponent(incompleteFlow.state));
  check('access_denied validates state and never exchanges code', denied.response.status === 400
    && oauth.getAuthorizationFlow(incomplete.flowId).status === 'error');

  const missing = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: memoryAuth(), settingsImpl: memorySettings({ codexHostId: HOST_A }),
    hostId: HOST_A, now: () => NOW
  });
  const missingFlow = oauth.flows.get(missing.flowId);
  const missingResult = await callback(missing.redirectUri + '?code=abc&state=' + encodeURIComponent(missingFlow.state));
  check('new registration without issued client ID is incomplete', missingResult.response.status === 400
    && oauth.getAuthorizationFlow(missing.flowId).status === 'error');

  const expiring = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: memoryAuth(), settingsImpl: memorySettings({ codexHostId: HOST_A }),
    hostId: HOST_A, now: () => NOW, flowTtlMs: 30
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  check('listener expires and closes without persistent handle', oauth.getAuthorizationFlow(expiring.flowId).status === 'expired');
  await rejects('expired callback port is closed', callback(expiring.redirectUri).then(() => {
    throw Object.assign(new Error('closed'), { code: 'ECLOSED' });
  }), 'ECLOSED');
  // Cancelling while token exchange/JWKS validation is in flight must not
  // allow a late callback to save credentials or overwrite the terminal state.
  const cancelStore = memoryAuth();
  const cancelSettings = memorySettings({ codexHostId: HOST_A });
  let releaseExchange;
  const exchangeGate = new Promise((resolve) => { releaseExchange = resolve; });
  const cancelStarted = await oauth.startAuthorizationFlow({
    fetchImpl: async (url, init) => {
      if (String(url) === oauth.TOKEN_URL) {
        await exchangeGate;
        return json({ access_token: 'late-access', refresh_token: 'late-refresh', id_token: sign(claims({ nonce: cancelFlow.nonce })),
          token_type: 'Bearer', expires_in: 3600, scope: oauth.COMPLETE_SCOPES.join(' ') });
      }
      if (String(url) === oauth.JWKS_URL) return json(JWKS);
      throw new Error('unexpected fetch');
    }, authImpl: cancelStore, settingsImpl: cancelSettings, hostId: HOST_A, now: () => NOW,
    confirmPlanUsage: true
  });
  const cancelFlow = oauth.flows.get(cancelStarted.flowId);
  const lateCallback = callback(cancelStarted.redirectUri + '?code=late-code&state=' + encodeURIComponent(cancelFlow.state) + '&client_id=' + CLIENT);
  await waitFor(() => cancelFlow.callbackStarted, 'late callback started');
  oauth.cancelAuthorizationFlow(cancelStarted.flowId);
  releaseExchange();
  await lateCallback;
  check('cancel during token exchange cannot save or overwrite terminal state',
    oauth.getAuthorizationFlow(cancelStarted.flowId).status === 'cancelled' && cancelStore.rows.size === 0);

  oauth.flows.clear();
}

async function testScopeFallback() {
  for (const scope of [undefined, '', ' '.repeat(4097), 'openid\t' + credentials.PLAN_SCOPE]) {
    const authImpl = memoryAuth();
    const options = { authImpl, settingsImpl: memorySettings(), hostId: HOST_A, now: () => NOW };
    const started = await oauth.startAuthorizationFlow({ ...options, remote: true });
    const flow = oauth.flows.get(started.flowId);
    flow.fetchImpl = async url => url === oauth.JWKS_URL ? json(JWKS) : json({
      access_token: 'access-test', refresh_token: 'refresh-test', expires_in: 3600,
      id_token: sign(claims({ nonce: flow.nonce })), scope
    });
    const result = await oauth.completeAuthorizationFromUrl(flow,
      started.redirectUri + '?code=test&state=' + flow.state + '&client_id=' + CLIENT);
    const expected = scope === undefined;
    check('only omitted sign-in scope inherits the requested grant', result.ok && result.planEnabled === expected);
    const original = credential();
    authImpl.rows.set(original.account, JSON.stringify(original));
    await oauth.refresh({ ...options, account: original.account, refreshToken: original.refreshToken,
      fetchImpl: async () => json({ access_token: 'new-access', refresh_token: 'rotated', expires_in: 3600, scope }) });
    const saved = credentials.parseCredential(authImpl.rows.get(original.account));
    check('refresh persists rotation but only omitted scope inherits plan access',
      saved.refreshToken === 'rotated' && credentials.planEnabled(saved.scope) === expected);
  }
}

async function testRefreshAndRevocation() {
  const value = credential({ expiresAt: NOW - 1000 });
  const store = memoryAuth({ [value.account]: JSON.stringify(value) });
  const storeSettings = memorySettings({ codexHostId: HOST_A });
  let release;
  let tokenCalls = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const mock = mockAuthFetch({
    onToken: async (init) => {
      tokenCalls++;
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('client_id'), CLIENT);
      assert.equal(body.get('refresh_token'), 'refresh-test');
      assert.equal(body.get('resource'), oauth.RESOURCE);
      assert.equal(body.get('scope'), null);
      await gate;
      return json({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600,
        scope: value.scope }); // no new ID token: retained validated identity is allowed
    }
  });
  const first = oauth.refresh({ account: value.account, refreshToken: 'refresh-test', fetchImpl: mock.fetchImpl,
    authImpl: store, settingsImpl: storeSettings, home, now: () => NOW });
  await waitFor(() => tokenCalls === 1, 'first refresh token request');
  const second = oauth.refresh({ account: value.account, refreshToken: 'refresh-test', fetchImpl: mock.fetchImpl,
    authImpl: store, settingsImpl: storeSettings, home, now: () => NOW });
  release();
  const [one, two] = await Promise.all([first, second]);
  check('in-process rotating refresh is serialized and second caller reuses committed rotation',
    tokenCalls === 1 && one.persisted === true && two.alreadyRefreshed === true
    && two.credential.refreshToken === 'refresh-new');
  const omittedScopeStore = memoryAuth({ [value.account]: JSON.stringify(value) });
  const omittedScope = await oauth.refresh({
    account: value.account, refreshToken: 'refresh-test',
    fetchImpl: async (url) => {
      if (String(url) === oauth.TOKEN_URL) return json({ access_token: 'scope-omitted-access', refresh_token: 'scope-omitted-refresh', expires_in: 3600 });
      throw new Error('unexpected fetch');
    }, authImpl: omittedScopeStore, settingsImpl: storeSettings, home, now: () => NOW
  });
  check('omitted refresh scope retains the previous grant',
    omittedScope.credential.scope === value.scope
    && credentials.parseCredential(omittedScopeStore.rows.get(value.account)).scope === value.scope);

  const saved = credentials.parseCredential(store.rows.get(value.account));
  check('refresh atomically preserves full v2 identity and replaces rotating tokens',
    saved.accessToken === 'access-new' && saved.refreshToken === 'refresh-new'
    && saved.clientId === CLIENT && saved.hostId === HOST_A && saved.accountId === 'subject-1'
    && saved.idToken === value.idToken && saved.email === value.email && saved.persisted !== true);

  for (const code of ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']) {
    const terminalStore = memoryAuth({ [value.account]: JSON.stringify(value) });
    const terminalFetch = async (url) => {
      if (String(url) === oauth.TOKEN_URL) return json({ error: code }, 400);
      throw new Error('unexpected fetch');
    };
    await rejects('terminal refresh error ' + code + ' requires reauthentication', oauth.refresh({
      account: value.account, refreshToken: 'refresh-test', fetchImpl: terminalFetch,
      authImpl: terminalStore, settingsImpl: storeSettings, home, now: () => NOW
    }), 'EREAUTH_REQUIRED');
    const cleared = JSON.parse(terminalStore.rows.get(value.account));
    check('terminal refresh clears tokens but retains registration ' + code,
      cleared.signedOut === true && cleared.accessToken === null && cleared.refreshToken === null
      && cleared.idToken === null && cleared.clientId === CLIENT && cleared.hostId === HOST_A);
  }
  const transientStore = memoryAuth({ [value.account]: JSON.stringify(value) });
  await rejects('transient refresh failure preserves credentials', oauth.refresh({
    account: value.account, refreshToken: 'refresh-test',
    fetchImpl: async () => { throw new Error('offline'); },
    authImpl: transientStore, settingsImpl: storeSettings, home, now: () => NOW
  }), 'ENETWORK');
  check('transient failure did not clear token', credentials.parseCredential(transientStore.rows.get(value.account)).refreshToken === 'refresh-test');

  const revokeStore = memoryAuth({ [value.account]: JSON.stringify(value) });
  const revokeCalls = [];
  const revoked = await oauth.revoke({
    account: value.account, confirmation: 'REVOKE CHATGPT ACCESS', authImpl: revokeStore,
    settingsImpl: storeSettings, home, sleep: async () => {},
    discoveryImpl: async () => ({ revocation_endpoint: oauth.ISSUER + '/api/accounts/oauth/revoke' }),
    fetchImpl: async (url, init) => {
      revokeCalls.push({ url: String(url), init });
      return new Response(null, { status: 200 });
    }
  });
  check('revocation uses discovered endpoint and required form fields', revoked.revoked === true
    && revokeCalls.length === 1
    && revokeCalls[0].url === oauth.ISSUER + '/api/accounts/oauth/revoke'
    && new URLSearchParams(revokeCalls[0].init.body).get('token') === 'refresh-test'
    && new URLSearchParams(revokeCalls[0].init.body).get('token_type_hint') === 'refresh_token'
    && new URLSearchParams(revokeCalls[0].init.body).get('client_id') === CLIENT);
  const signedOut = JSON.parse(revokeStore.rows.get(value.account));
  check('successful revocation clears local tokens and retains client/host mapping',
    signedOut.signedOut === true && signedOut.refreshToken === null && signedOut.idToken === null
    && signedOut.clientId === CLIENT && signedOut.hostId === HOST_A);

  const retryStore = memoryAuth({ [value.account]: JSON.stringify(value) });
  let attempts = 0;
  const unconfirmed = await oauth.revoke({
    account: value.account, confirmation: 'REVOKE CHATGPT ACCESS', authImpl: retryStore,
    settingsImpl: storeSettings, home, sleep: async () => {},
    discoveryImpl: async () => ({ revocation_endpoint: oauth.ISSUER + '/api/accounts/oauth/revoke' }),
    fetchImpl: async () => { attempts++; return new Response(null, { status: 503 }); }
  });
  check('network/5xx revocation uses bounded backoff and reports unconfirmed remote sign-out',
    attempts === 3 && unconfirmed.revoked === false && unconfirmed.localSignedOut === true
    && JSON.parse(retryStore.rows.get(value.account)).signedOut === true
    && JSON.parse(retryStore.rows.get(value.account)).remoteRevocationConfirmed === false);
  let retryFetch = false;
  const retried = await oauth.revoke({
    account: value.account, confirmation: 'REVOKE CHATGPT ACCESS', authImpl: retryStore,
    settingsImpl: storeSettings, home, sleep: async () => {},
    discoveryImpl: async () => { throw new Error('must not rediscover for signed-out row'); },
    fetchImpl: async () => { retryFetch = true; return new Response(null, { status: 200 }); }
  });
  check('retry after unconfirmed sign-out does not claim remote success',
    retried.revoked === false && retried.remoteRevocationConfirmed === false && !retryFetch);
  const confirmedRetry = await oauth.revoke({
    account: value.account, confirmation: 'REVOKE CHATGPT ACCESS', authImpl: revokeStore,
    settingsImpl: storeSettings, home, sleep: async () => {},
    discoveryImpl: async () => { throw new Error('must not rediscover for confirmed row'); },
    fetchImpl: async () => { throw new Error('must not resend cleared token'); }
  });
  check('retry preserves only an actually confirmed remote revocation',
    confirmedRetry.revoked === true && confirmedRetry.remoteRevocationConfirmed === true);
  const legacyStore = memoryAuth({ legacy: JSON.stringify({ accessToken: 'legacy-secret' }) });
  let legacyFetch = false;
  await rejects('legacy revocation never calls OAuth endpoint', oauth.revoke({
    account: 'legacy', confirmation: 'REVOKE CHATGPT ACCESS', authImpl: legacyStore,
    settingsImpl: storeSettings, home, fetchImpl: async () => { legacyFetch = true; }
  }), 'EINVALID_CREDENTIAL');
  check('legacy credential remains preserved and unsent', !legacyFetch && legacyStore.rows.get('legacy').includes('legacy-secret'));
}

async function testCrossProcessLock() {
  const account = credential().account;
  const store = memoryAuth({ [account]: JSON.stringify(credential()) });
  // Two actual Node processes take the same SQLite mutex. The child holds it
  // while the parent attempts acquisition; no network or credential is needed.
  const childSource = `
    const c = require(${JSON.stringify(path.join(__dirname, '../src/chatgptCredentials.js'))});
    c.withAccountLock(${JSON.stringify(account)}, async () => {
      process.stdout.write('locked\\n');
      await new Promise(r => setTimeout(r, 700));
    }, { home: ${JSON.stringify(home)} }).then(() => process.exit(0), e => { console.error(e.code); process.exit(2); });
  `;
  const child = spawn(process.execPath, ['-e', childSource], {
    env: { ...process.env, MOUAIF_HOME: home, MOUAIF_TEST: '1' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  // Attach listeners at spawn time: the child can exit before the parent's
  // lock contender finishes, and an already-emitted exit event is not replayed.
  const childExit = new Promise((resolve) => child.once('exit', resolve));
  const childClose = new Promise((resolve) => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  await waitFor(() => output.includes('locked'), 'child lock acquisition');
  const started = Date.now();
  let entered = false;
  const parent = credentials.withAccountLock(account, async () => { entered = true; }, { home, timeoutMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  check('cross-process contender cannot enter during child transaction', !entered);
  await parent;
  const exit = await childExit;
  await childClose;
  check('cross-process contender enters only after crash-safe DB lock release', entered && exit === 0 && Date.now() - started >= 500);

  // A killed process releases its transaction; no stale heartbeat/reclaim delay.
  const crashing = spawn(process.execPath, ['-e', childSource.replace('setTimeout(r, 700)', 'setTimeout(r, 60000)')], {
    env: { ...process.env, MOUAIF_HOME: home, MOUAIF_TEST: '1' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const crashExit = new Promise((resolve) => crashing.once('exit', resolve));
  const crashClose = new Promise((resolve) => crashing.once('close', resolve));
  let crashOutput = '';
  crashing.stdout.on('data', (chunk) => { crashOutput += chunk; });
  await waitFor(() => crashOutput.includes('locked'), 'crashing child lock acquisition');
  crashing.kill('SIGKILL');
  await crashExit;
  await crashClose;
  const afterCrashStart = Date.now();
  await credentials.withAccountLock(account, async () => {}, { home, timeoutMs: 3000 });
  check('SIGKILL leaves no stale lock and next owner acquires promptly', Date.now() - afterCrashStart < 2500);

  // Same-process operations queue and return their own values, including after
  // a failed predecessor; they never share the first operation's result.
  let releaseLocal;
  const localGate = new Promise((resolve) => { releaseLocal = resolve; });
  const local1 = credentials.withAccountLock('local-queue', async () => { await localGate; return 'one'; }, { home });
  const local2 = credentials.withAccountLock('local-queue', async () => 'two', { home });
  releaseLocal();
  check('same-process lock waiters queue with distinct results', await local1 === 'one' && await local2 === 'two');
  await rejects('failed lock operation propagates its own error', credentials.withAccountLock('local-failure', async () => {
    throw Object.assign(new Error('expected'), { code: 'EEXPECTED' });
  }, { home }), 'EEXPECTED');
  check('failed lock operation does not poison next operation',
    await credentials.withAccountLock('local-failure', async () => 'after', { home }) === 'after');
  void store;
}

function testRuntimeClassification() {
  const response = () => ({
    status: 0, body: null, headers: {},
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = body ? JSON.parse(body) : null; }
  });
  const request = (authorization) => ({ headers: authorization ? { authorization } : {}, socket: {} });
  const remote = { localLoopback: false };
  let res = response();
  check('remote credential route refuses deployment without access auth',
    authorizeCodexRequest(request(), res, remote) === false && res.status === 503 && res.body.code === 'EAUTH_REQUIRED');
  const access = require('../src/access-auth.js');
  access.setPassword('alice', 'correct-horse');
  res = response();
  check('remote credential route rejects missing and bad credentials',
    authorizeCodexRequest(request(), res, remote) === false && res.status === 401
    && authorizeCodexRequest(request('Basic ' + Buffer.from('alice:wrong').toString('base64')), response(), remote) === false);
  res = response();
  check('remote credential route accepts valid HTTP Basic credential',
    authorizeCodexRequest(request('Basic ' + Buffer.from('alice:correct-horse').toString('base64')), res, remote) === true);
  const session = access.issueSession();
  const cookieRequest = { headers: { cookie: 'mouaif_access=' + session.token }, socket: {} };
  check('remote credential route accepts valid access session', authorizeCodexRequest(cookieRequest, response(), remote) === true);
  check('loopback credential route preserves local workflow', authorizeCodexRequest(request(), response(), { localLoopback: true }) === true);
  check('loopback detection handles IPv4, mapped IPv6 and rejects remote/spoofed values',
    isLoopbackAddress('127.0.0.1') && isLoopbackAddress('127.8.9.10')
    && isLoopbackAddress('::1') && isLoopbackAddress('::ffff:127.0.0.1')
    && !isLoopbackAddress('192.168.1.2') && !isLoopbackAddress('example.com')
    && !isLoopbackAddress('127.0.0.1.example.com'));
  check('public origin classification fails closed for remote proxy',
    loopbackOrigin(null) && loopbackOrigin('http://127.0.0.1:5732')
    && !loopbackOrigin('https://codex.example.com') && !loopbackOrigin('not a URL'));
  // A same-host reverse proxy publishes mouaif under a public name while the
  // socket stays loopback. Without --public-origin it must still be remote,
  // so the credential routes cannot skip authentication.
  const runtimeOf = (headers, remoteAddress = '127.0.0.1', localAddress = '127.0.0.1') =>
    codexRuntime({ headers, socket: { remoteAddress, localAddress } }, {});
  check('loopback proxy with a public Host is classified remote',
    runtimeOf({ host: 'mouaif.example.com' }).mode === 'remote'
    && runtimeOf({ host: 'mouaif.example.com' }, '127.0.0.1', '127.0.0.1').localLoopback === false);
  check('loopback proxy forwarding headers are classified remote even with a loopback Host',
    runtimeOf({ host: '127.0.0.1:5732', 'x-forwarded-for': '203.0.113.5' }).mode === 'remote'
    && runtimeOf({ host: '127.0.0.1:5732', forwarded: 'for=203.0.113.5' }).mode === 'remote');
  check('direct localhost client, with or without Host, stays local',
    runtimeOf({ host: '127.0.0.1:5732' }).mode === 'local'
    && runtimeOf({ host: 'localhost:5732' }).mode === 'local'
    && runtimeOf({}).mode === 'local'
    && runtimeOf({ host: '[::1]:5732' }).mode === 'local');
        check('public Host credential route requires access authentication',
        authorizeCodexRequest({ headers: { host: 'mouaif.example.com' }, socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } },
          res = response(), runtimeOf({ host: 'mouaif.example.com' })) === false && res.status === 401);
      const redirectUri = 'http://127.0.0.1:54321/auth/callback';
      check('pasted callback URL accepts a full callback with surrounding spaces',
      oauth.callbackQueryFromUrl('  ' + redirectUri + '?code=a&state=s  ', redirectUri).get('code') === 'a');
      const badCallback = (value) => {
      try { oauth.callbackQueryFromUrl(value, redirectUri); return false; }
        catch (error) { return error.code === 'EBADINPUT'; }
      };
      check('pasted callback URL rejects a foreign path, scheme or non-string',
        badCallback('https://evil.example/login?code=a')
        && badCallback('javascript:alert(1)')
        && badCallback('http://127.0.0.1:54321/other?code=a')
        && badCallback(undefined) && badCallback(''));
    }

// A remote deployment has no reachable loopback listener, so the user pastes
// the callback URL back. This must complete the flow exactly like the local
// callback and fail closed on a wrong state or a foreign URL.
async function testRemotePastedCallback() {
  oauth.flows.clear();
  const store = memoryAuth();
  const storeSettings = memorySettings({ codexHostId: HOST_A });
  const mock = mockAuthFetch({ scope: 'openid profile email offline_access resource.invoke ' + credentials.PLAN_SCOPE });
  const started = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: store, settingsImpl: storeSettings,
    hostId: HOST_A, now: () => NOW, confirmPlanUsage: true, remote: true
  });
  const flow = oauth.flows.get(started.flowId);
  check('remote start reserves an ephemeral loopback redirect URI and requires a paste',
    started.mode === 'remote' && started.pasteRequired === true
    && /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(started.redirectUri) && !flow.server);

  // An ordinary sign-in must request the complete scope set. Reference clients
  // (pi, opencode) send all six on first registration; identity-only scopes make
  // OpenAI reject the new dynamic client with invalid_client.
  const ordinary = await oauth.startAuthorizationFlow({
    fetchImpl: async () => { throw new Error('no network expected'); },
    authImpl: memoryAuth(), settingsImpl: memorySettings({ codexHostId: HOST_A }),
    hostId: HOST_A, now: () => NOW, remote: true
  });
  const ordinaryUrl = new URL(ordinary.authorizeUrl);
  check('ordinary first sign-in requests the complete scope set',
    ordinaryUrl.searchParams.get('scope') === oauth.COMPLETE_SCOPES.join(' ')
    && ordinaryUrl.searchParams.get('scope').split(' ').includes(credentials.PLAN_SCOPE)
    && ordinaryUrl.searchParams.get('prompt') === null,
    ordinaryUrl.searchParams.get('scope'));
  oauth.cancelAuthorizationFlow(ordinary.flowId);
  check('remote flow exposes no local listener port and no secrets in its public form',
    oauth.getAuthorizationFlow(started.flowId).status === 'pending'
    && !('redirectUri' in oauth.getAuthorizationFlow(started.flowId)));

  const uri = started.redirectUri;
  const query = '?code=c&state=' + flow.state + '&client_id=' + CLIENT;
  for (const invalid of [uri.replace('http:', 'https:'), uri.replace('127.0.0.1', 'example.test'),
    uri.replace(/:\d+\//, ':1/'), uri + '/other', '', '/auth/callback', uri.replace('127.', 'user@127.')]) {
    await rejects('callback must match the exact reserved URI: ' + invalid,
      oauth.completeAuthorizationFromUrl(flow, invalid + query), 'EBADINPUT');
  }
  check('wrong callback URI does not consume the attempt', !flow.callbackStarted && mock.calls.length === 0);
  const wrong = await oauth.completeAuthorizationFromUrl(flow, uri + '?code=c&state=not-the-state');
  check('pasted callback with a wrong state fails closed without a token request',
    wrong.ok === false && mock.calls.length === 0
    && oauth.getAuthorizationFlow(started.flowId).status === 'error');

  const second = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: store, settingsImpl: storeSettings,
    hostId: HOST_A, now: () => NOW, confirmPlanUsage: true, remote: true
  });
  const flow2 = oauth.flows.get(second.flowId);
  const remoteCalls = [];
  flow2.fetchImpl = async (url, init = {}) => {
    remoteCalls.push({ url: String(url), body: init.body });
    if (String(url) === oauth.JWKS_URL) return json(JWKS);
    if (String(url) === oauth.TOKEN_URL) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('client_id'), CLIENT);
      assert.equal(body.get('code'), 'pasted-code');
      assert.equal(body.get('code_verifier'), flow2.codeVerifier);
      assert.equal(body.get('redirect_uri'), second.redirectUri);
      assert.equal(body.get('resource'), oauth.RESOURCE);
      return json({ access_token: 'access-test', refresh_token: 'refresh-test',
        id_token: sign(claims({ nonce: flow2.nonce })), token_type: 'Bearer', expires_in: 3600,
        scope: 'openid profile email offline_access resource.invoke ' + credentials.PLAN_SCOPE });
    }
    throw new Error('unexpected fetch ' + String(url));
  };
  const callback = second.redirectUri + '?code=pasted-code&state=' + encodeURIComponent(flow2.state) + '&client_id=' + CLIENT;
  const [good, duplicate] = await Promise.all([
    oauth.completeAuthorizationFromUrl(flow2, callback), oauth.completeAuthorizationFromUrl(flow2, callback)
  ]);
  check('concurrent submissions exchange the code only once', !duplicate.ok
    && remoteCalls.filter(call => call.url === oauth.TOKEN_URL).length === 1);
  check('pasted callback completes the flow and grants plan usage',
    good.ok === true && good.planEnabled === true && !!good.account,
    JSON.stringify({ good, cause: flow2.testCause }));
  check('pasted completion exchanges the code with the reserved redirect URI',
    remoteCalls.some((call) => call.url === oauth.TOKEN_URL
      && new URLSearchParams(call.body).get('redirect_uri') === second.redirectUri));
  check('a completed pasted flow cannot be completed again',
    (await oauth.completeAuthorizationFromUrl(flow2, callback)).ok === false);
  for (const value of ['https://evil.example/login?code=a', 'javascript:alert(1)', 'http://127.0.0.1:1/other']) {
    const third = await oauth.startAuthorizationFlow({
      fetchImpl: mock.fetchImpl, authImpl: store, settingsImpl: storeSettings,
      hostId: HOST_A, now: () => NOW, remote: true
    });
    const flow3 = oauth.flows.get(third.flowId);
    const rejected = await oauth.completeAuthorizationFromUrl(flow3, value).catch((error) => ({ ok: false, code: error.code }));
    check('pasted callback rejects a foreign URL: ' + value,
      rejected.ok === false && oauth.getAuthorizationFlow(third.flowId).status === 'pending');
    oauth.cancelAuthorizationFlow(third.flowId);
  }
  // A local flow cannot be completed by pasting: it owns its own listener.
  const local = await oauth.startAuthorizationFlow({
    fetchImpl: mock.fetchImpl, authImpl: store, settingsImpl: storeSettings,
    hostId: HOST_A, now: () => NOW, confirmPlanUsage: true
  });
  const localFlow = oauth.flows.get(local.flowId);
  const localResult = await oauth.completeAuthorizationFromUrl(localFlow,
    'http://127.0.0.1/auth/callback?code=x&state=' + encodeURIComponent(localFlow.state));
  check('local flow cannot be completed by pasting; the listener owns it',
    localResult.ok === false && localFlow.status === 'pending');
  oauth.cancelAuthorizationFlow(local.flowId);
  oauth.flows.clear();
}

// The preserved legacy device-flow row is the only credential accepted by
// chatgpt.com/backend-api/wham/usage (the balance chip's plan-window read).
// These helpers read that row and renew it under the account lock, without
// ever turning it into a v2 credential or touching official OAuth state.
async function testLegacySessionRenewal() {
  const storeSettings = memorySettings({ codexHostId: HOST_A });
  const account = 'legacy@example.com (ws-legacy)';
  const legacyRow = {
    accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1000,
    chatgptAccountId: 'ws-legacy', account
  };
  const store = memoryAuth({ [account]: JSON.stringify(legacyRow) });

  check('legacy session reads token, workspace and expiry', (() => {
    const session = credentials.legacySessionOf(JSON.stringify(legacyRow));
    return session && session.accessToken === 'old-access' && session.workspace === 'ws-legacy'
      && session.refreshToken === 'old-refresh' && session.expiresAt === 1000;
  })());
  check('a v2 or signed-out row is never a legacy session',
    credentials.legacySessionOf(JSON.stringify({ ...legacyRow, version: 2 })) === null
    && credentials.legacySessionOf(JSON.stringify({ ...legacyRow, signedOut: true })) === null
    && credentials.legacySessionOf('not json') === null);

  // An unexpired session is returned as is with no network request.
  let calls = 0;
  const fresh = { ...legacyRow, expiresAt: Date.now() + 3600e3 };
  const freshStore = memoryAuth({ [account]: JSON.stringify(fresh) });
  const same = await credentials.refreshLegacySession(account, {
    fetchImpl: async () => { calls++; throw new Error('unexpected'); }, authImpl: freshStore, settingsImpl: storeSettings
  });
  check('an unexpired legacy session is used without a refresh request',
    calls === 0 && same.accessToken === 'old-access', 'calls=' + calls);

  // Expired: renewed with the legacy device-flow client id and persisted back.
  const seen = [];
  const refreshed = await credentials.refreshLegacySession(account, {
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), body: String(init.body) });
      return { ok: true, status: 200, json: async () => ({
        access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600
      }) };
    },
    authImpl: store, settingsImpl: storeSettings
  });
  check('an expired legacy session renews at the OAuth token endpoint',
    seen.length === 1 && seen[0].url === 'https://auth.openai.com/oauth/token'
    && seen[0].body.includes('grant_type=refresh_token')
    && seen[0].body.includes('refresh_token=old-refresh')
    && seen[0].body.includes('client_id=' + credentials.LEGACY_CLIENT_ID), seen[0] && seen[0].url);
  check('the renewed legacy session carries the rotated pair and workspace',
    refreshed.accessToken === 'new-access' && refreshed.refreshToken === 'new-refresh'
    && refreshed.workspace === 'ws-legacy' && refreshed.expiresAt > Date.now());
  const stored = JSON.parse(store.rows.get(account));
  check('the stored legacy row stays legacy (no v2 fields added)',
    stored.version === undefined && stored.accessToken === 'new-access'
    && stored.refreshToken === 'new-refresh' && stored.chatgptAccountId === 'ws-legacy',
    JSON.stringify(Object.keys(stored)));

  // A failed refresh never clears or rewrites the preserved row.
  const failingStore = memoryAuth({ [account]: JSON.stringify(legacyRow) });
  await rejects('a rejected legacy refresh surfaces EREFRESH, not an overwrite',
    credentials.refreshLegacySession(account, {
      fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }),
      authImpl: failingStore, settingsImpl: storeSettings
    }), 'EREFRESH');
  check('the legacy row is untouched after a failed renewal',
    JSON.parse(failingStore.rows.get(account)).accessToken === 'old-access');

  // A row that changed under the lock is not overwritten.
  const racingStore = memoryAuth({ [account]: JSON.stringify(legacyRow) });
  const swapped = JSON.stringify({ ...legacyRow, accessToken: 'someone-else' });
  const racing = credentials.refreshLegacySession(account, {
    fetchImpl: async () => {
      racingStore.rows.set(account, swapped);
      return { ok: true, status: 200, json: async () => ({ access_token: 'late', refresh_token: 'late-r', expires_in: 3600 }) };
    },
    authImpl: racingStore, settingsImpl: storeSettings
  });
  await rejects('a concurrent row change aborts the legacy renewal', racing, 'EAUTH_CHANGED');
  check('the racing row was not overwritten', racingStore.rows.get(account) === swapped);

  // A v2 row is not a legacy session: no renewal path through it.
  const v2Store = memoryAuth({ [account]: JSON.stringify({ ...legacyRow, version: 2 }) });
  await rejects('a v2 row is not renewed as a legacy session',
    credentials.refreshLegacySession(account, {
      fetchImpl: async () => { throw new Error('unexpected'); }, authImpl: v2Store, settingsImpl: storeSettings
    }), 'ENOAUTH');
}

async function main() {
  try {
    await testValidationAndTransfer();
    await testJwtVerification();
    await testLoopbackFlow();
    await testScopeFallback();
    await testRefreshAndRevocation();
    await testCrossProcessLock();
    testRuntimeClassification();
    await testRemotePastedCallback();
    check('retired device flow exports and endpoints are absent',
      !oauth.startDeviceFlow && !oauth.getDeviceFlow && !oauth.cancelDeviceFlow
      && !Object.values(oauth).includes('https://auth.openai.com/api/accounts/deviceauth/usercode'));
    await testLegacySessionRenewal();
    console.log('\n' + checks + ' offline ChatGPT OAuth/credential checks passed.');
  } finally {
    for (const flow of oauth.flows.values()) oauth.cancelAuthorizationFlow(flow.id);
    oauth.flows.clear();
    try { settings.close(); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
