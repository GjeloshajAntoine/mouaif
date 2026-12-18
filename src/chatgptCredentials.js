'use strict';

// Official Sign in with ChatGPT credential records and protected transfer.
// Tokens live only in auth's encrypted credential table. The small registration
// index in app settings contains no access, refresh, or ID tokens.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const settings = require('./settings.js');
const auth = require('./auth.js');

const VERSION = 2;
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const HOST_SETTING = 'codexHostId';
const REGISTRATIONS_SETTING = 'codexRegistrations';
const TRANSFER_FORMAT = 'mouaif-chatgpt';
const TRANSFER_VERSION = 1;
const TRANSFER_MEDIA_TYPE = 'application/vnd.mouaif-chatgpt+json';
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const MAX_TRANSFER_BYTES = 128 * 1024;
const MAX_CIPHERTEXT_BYTES = 64 * 1024;
const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, keyLength: 32, maxmem: 64 * 1024 * 1024 });
const TRANSFER_AAD = Buffer.from('mouaif-chatgpt-credential\x00' + TRANSFER_VERSION);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function error(message, code, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max = 512) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function validHostId(value) {
  return typeof value === 'string' && value.startsWith('urn:uuid:')
    && UUID_RE.test(value.slice(9)) && value.length === 45;
}

function planEnabled(scope) {
  return typeof scope === 'string' && scope.split(/\s+/).includes(PLAN_SCOPE);
}

function getOrCreateHostId({ settingsImpl = settings, randomUUID = crypto.randomUUID } = {}) {
  // updateApp is a SQLite IMMEDIATE transaction, so two first-run processes
  // cannot publish different host IDs.
  return settingsImpl.updateApp((current) => {
    if (validHostId(current[HOST_SETTING])) return current;
    return { ...current, [HOST_SETTING]: 'urn:uuid:' + randomUUID() };
  })[HOST_SETTING];
}

function registrations(settingsImpl = settings) {
  const value = settingsImpl.getApp()[REGISTRATIONS_SETTING];
  return isObject(value) ? value : {};
}

function registrationEntry(credential) {
  if (!credential || credential.version !== VERSION || !text(credential.account)
    || !text(credential.accountId) || !text(credential.clientId) || !validHostId(credential.hostId)) {
    throw error('A validated ChatGPT registration is required.', 'EINVALID_CREDENTIAL');
  }
  return {
    account: credential.account,
    accountId: credential.accountId,
    clientId: credential.clientId,
    hostId: credential.hostId,
    ...(text(credential.email, 320) ? { email: credential.email } : {})
  };
}

function mergeRegistration(current, credential) {
  const entry = registrationEntry(credential);
  const old = isObject(current[REGISTRATIONS_SETTING]) ? current[REGISTRATIONS_SETTING] : {};
  const next = { ...old, [credential.account]: entry };
  // Bound metadata growth without touching any credential rows.
  const keys = Object.keys(next);
  if (keys.length > 128) {
    for (const key of keys.slice(0, keys.length - 128)) delete next[key];
  }
  return { ...current, [REGISTRATIONS_SETTING]: next };
}

function saveRegistration(credential, { settingsImpl = settings } = {}) {
  const entry = registrationEntry(credential);
  settingsImpl.updateApp((current) => mergeRegistration(current, credential));
  return entry;
}

// Commit credential, account index and registration metadata together in the
// real auth store. Injected test stores without this primitive deliberately
// use their explicit combined fake rather than a production two-write fallback.
async function saveCredentialAndRegistration(credential, blob, expected, { authImpl = auth, settingsImpl = settings } = {}) {
  if (typeof authImpl.setTokenWithMetadata === 'function') {
    return authImpl.setTokenWithMetadata('codex', credential.account, blob, expected,
      () => settingsImpl.updateApp((current) => mergeRegistration(current, credential)));
  }
  if (authImpl === auth && settingsImpl === settings) {
    return auth.setToken('codex', credential.account, blob, expected, {
      beforeCommit: () => settings.updateApp((current) => mergeRegistration(current, credential))
    });
  }
  const saved = await authImpl.setToken('codex', credential.account, blob, expected);
  if (saved === false) return false;
  saveRegistration(credential, { settingsImpl });
  return saved;
}

function normalized(credential) {
  const out = {
    version: VERSION,
    clientId: credential.clientId,
    hostId: credential.hostId,
    account: credential.account,
    accountId: credential.accountId,
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken,
    expiresAt: credential.expiresAt,
    scope: credential.scope
  };
  // Preserve optional identity fields without allowing unknown fields from a
  // transferred file to become executable metadata or override the host ID.
  if (typeof credential.idToken === 'string' && credential.idToken) out.idToken = credential.idToken;
  if (typeof credential.email === 'string' && credential.email) out.email = credential.email;
  return out;
}

// Parse only active official v2 credentials. In particular, a version:2 label
// on a legacy or signed-out row is not enough to make it usable.
function parseCredential(blob) {
  let value = blob;
  if (typeof blob === 'string') {
    if (blob.length > MAX_CREDENTIAL_BYTES * 2) throw error('ChatGPT credential is too large.', 'EINVALID_CREDENTIAL');
    try { value = JSON.parse(blob); } catch { throw error('ChatGPT credential is not valid JSON.', 'EINVALID_CREDENTIAL'); }
  }
  if (!isObject(value) || value.version !== VERSION || value.signedOut === true) {
    throw error('Legacy or signed-out ChatGPT credentials require reauthentication.', 'ENOAUTH');
  }
  if (!text(value.clientId, 256) || value.clientId === 'dynamic_agent_client'
    || !validHostId(value.hostId) || !text(value.account, 1024)
    || !text(value.accountId, 512) || !text(value.accessToken, 16384)
    || !(value.refreshToken === null || (typeof value.refreshToken === 'string'
    && value.refreshToken.length > 0 && value.refreshToken.length <= 16384))
    || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0
    || typeof value.scope !== 'string' || value.scope.length > 4096
    || (value.idToken !== undefined && (typeof value.idToken !== 'string' || value.idToken.length > 16384))
    || (value.email !== undefined && (typeof value.email !== 'string' || value.email.length > 320))) {
    throw error('ChatGPT credential does not have the required v2 fields.', 'EINVALID_CREDENTIAL');
  }
  return normalized(value);
}

function signedOutValue(value) {
  return isObject(value) && value.version === VERSION && value.signedOut === true
    && text(value.clientId, 256) && validHostId(value.hostId)
    && text(value.account, 1024) && text(value.accountId, 512)
    && value.accessToken === null && value.refreshToken === null
    && value.expiresAt === null && value.scope === ''
    && (value.idToken === null || value.idToken === undefined)
    && typeof value.remoteRevocationConfirmed === 'boolean';
}

function inspectCredential(blob) {
  let value = blob;
  if (typeof blob === 'string') {
    try { value = JSON.parse(blob); } catch { return { kind: 'legacy', version: null }; }
  }
  if (signedOutValue(value)) return { kind: 'signed-out', version: VERSION, credential: value };
  try { return { kind: 'active', version: VERSION, credential: parseCredential(value) }; }
  catch (cause) {
    return { kind: 'legacy', version: isObject(value) && Number.isInteger(value.version) ? value.version : null, cause };
  }
}

// ---- preserved legacy device-flow session -------------------------------
//
// Legacy Codex rows (the retired device-flow credential: `accessToken`,
// `refreshToken`, `expiresAt`, `chatgptAccountId`, `account`) stay preserved
// and are never used for official inference. The one thing they can still do
// is read the ChatGPT plan's rate-limit windows, because the official Sign in
// with ChatGPT token is rejected by `chatgpt.com/backend-api/wham/usage`. These
// helpers read and renew that row for the balance chip only.

const LEGACY_ISSUER = 'https://auth.openai.com';
// The device-flow OAuth client the legacy rows were issued to. Refreshing
// requires the issued client id; it is not a secret and never used for
// official Sign in with ChatGPT.
const LEGACY_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

function legacySessionOf(blob) {
  let value = blob;
  if (typeof blob === 'string') {
    try { value = JSON.parse(blob); } catch { return null; }
  }
  if (!isObject(value) || value.version !== undefined) return null;
  if (value.signedOut === true) return null;
  if (!text(value.accessToken, 16384)) return null;
  const workspace = text(value.chatgptAccountId, 512) ? value.chatgptAccountId : null;
  return {
    accessToken: value.accessToken,
    refreshToken: text(value.refreshToken, 16384) ? value.refreshToken : null,
    workspace,
    ...(Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0 ? { expiresAt: value.expiresAt } : {})
  };
}

// Renew a preserved legacy session from its refresh token. Serialized under
// the account lock and compare-and-swap so a rotation cannot race or undo a
// sign-out or a re-sign-in. Only the legacy row's own fields are written back;
// no v2 field is ever added, so the row stays classified as legacy.
async function refreshLegacySession(account, { fetchImpl = globalThis.fetch, authImpl = auth,
  settingsImpl = settings, now = Date.now, home, skewMs = 60000 } = {}) {
  if (!text(account, 1024)) throw error('ChatGPT account is required.', 'EBADINPUT');
  return withAccountLock(account, async () => {
    const previousBlob = authImpl.getToken('codex', account);
    const current = legacySessionOf(previousBlob);
    if (!current) throw error('No preserved ChatGPT session is available.', 'ENOAUTH');
    if (current.expiresAt && current.expiresAt - now() > skewMs) return current;
    if (!current.refreshToken) throw error('The preserved ChatGPT session has expired.', 'ENOAUTH');
    const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: LEGACY_CLIENT_ID,
      refresh_token: current.refreshToken });
    let json;
    try {
      const res = await fetchImpl(LEGACY_ISSUER + '/oauth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString(), signal: AbortSignal.timeout(15000)
      });
      if (!res || !res.ok) throw error('ChatGPT session refresh failed.', 'EREFRESH', { status: res ? res.status : 0 });
      json = await res.json();
    } catch (cause) {
      if (cause && cause.code) throw cause;
      throw error('ChatGPT session refresh failed.', 'EREFRESH');
    }
    if (!json || typeof json.access_token !== 'string' || !json.access_token) {
      throw error('ChatGPT returned an invalid refresh response.', 'EREFRESH');
    }
    const stored = JSON.parse(previousBlob);
    const next = {
      ...stored,
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : current.refreshToken,
      expiresAt: now() + (Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600) * 1000
    };
    if (!text(next.chatgptAccountId, 512)) {
      const workspace = legacyAccountIdFor(json.access_token) || legacyAccountIdFor(json.id_token);
      if (workspace) next.chatgptAccountId = workspace;
      else throw error('ChatGPT account ID is missing from the refreshed session.', 'EREFRESH');
    }
    const latest = authImpl.getToken('codex', account);
    if (latest !== previousBlob) throw error('ChatGPT account changed during refresh.', 'EAUTH_CHANGED');
    const saved = await authImpl.setToken('codex', account, JSON.stringify(next), previousBlob);
    if (saved === false) throw error('ChatGPT account changed during refresh.', 'EAUTH_CHANGED');
    return legacySessionOf(next);
  }, { home: home || settingsImpl.MOUAIF_HOME });
}

// Unverified routing hint from a legacy access token, used only to recover the
// workspace when a refreshed session omits it. Never grants access.
function legacyAccountIdFor(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString());
    const auth = claims && isObject(claims['https://api.openai.com/auth']) ? claims['https://api.openai.com/auth'] : {};
    return text(auth.chatgpt_account_id, 512) ? auth.chatgpt_account_id : null;
  } catch { return null; }
}

function publicStatus(account, blob, registration) {
  const inspected = inspectCredential(blob);
  const reg = registration || (inspected.credential && {
    account, accountId: inspected.credential.accountId,
    clientId: inspected.credential.clientId, hostId: inspected.credential.hostId,
    email: inspected.credential.email
  }) || {};
  if (inspected.kind === 'active') {
    const credential = inspected.credential;
    return {
      account, accountId: credential.accountId, email: credential.email || null,
      version: VERSION, status: 'valid', legacy: false,
      clientId: credential.clientId, expiresAt: credential.expiresAt,
      scope: credential.scope, planEnabled: planEnabled(credential.scope),
      needsReauthentication: false, reauthenticationRequired: false,
      signedOut: false, hostId: credential.hostId
    };
  }
  if (inspected.kind === 'signed-out' || (reg.clientId && reg.accountId)) {
    return {
      account, accountId: reg.accountId || null, email: reg.email || null,
      version: VERSION, status: 'valid', legacy: false,
      clientId: reg.clientId || null, expiresAt: null, scope: '',
      planEnabled: false, needsReauthentication: true,
      reauthenticationRequired: true, signedOut: true, hostId: reg.hostId || null,
      remoteRevocationConfirmed: inspected.credential?.remoteRevocationConfirmed === true
    };
  }
  return {
    account, accountId: null, email: null, version: inspected.version,
    status: 'legacy', legacy: true, planEnabled: false,
    needsReauthentication: true, reauthenticationRequired: true,
    signedOut: false, hostId: null
  };
}

function listAccountStatus({ authImpl = auth, settingsImpl = settings } = {}) {
  const accounts = authImpl.listAccounts();
  const names = new Set([...(accounts.codex || []), ...Object.keys(registrations(settingsImpl))]);
  return [...names].sort().map((account) => {
    let blob = null;
    try { blob = authImpl.getToken('codex', account); }
    catch (cause) {
      return { account, accountId: null, email: null, version: null, status: 'legacy', legacy: true,
        planEnabled: false, needsReauthentication: true, reauthenticationRequired: true, signedOut: false,
        hostId: null, storageError: cause.code === 'ECREDENTIALS' };
    }
    return publicStatus(account, blob, registrations(settingsImpl)[account]);
  });
}

function accountLabel(claims, clientId) {
  const email = typeof claims.email === 'string' && claims.email ? claims.email : 'ChatGPT';
  // Keep the complete issued client ID in the label even for long claims; it
  // distinguishes registrations that share email and subject. accountId is
  // stored separately in full, so display-label shortening loses no identity.
  const tail = '; ' + clientId + ')';
  const prefix = email + ' (' + claims.sub;
  return prefix.slice(0, Math.max(0, 1000 - tail.length)) + tail;
}

function signedOutCredential(credential, remoteRevocationConfirmed = false) {
  return {
    version: VERSION, clientId: credential.clientId, hostId: credential.hostId,
    account: credential.account, accountId: credential.accountId,
    accessToken: null, refreshToken: null, expiresAt: null, scope: '',
    idToken: null, email: credential.email || null,
    signedOut: true, signedOutAt: new Date().toISOString(),
    remoteRevocationConfirmed: remoteRevocationConfirmed === true
  };
}

function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 256
    || Buffer.byteLength(passphrase, 'utf8') > 1024) {
    throw error('Use a passphrase between 12 and 256 characters.', 'EWEAK_PASSPHRASE');
  }
}

function b64url(buffer, expectedLength) {
  if (!Buffer.isBuffer(buffer) || (expectedLength !== undefined && buffer.length !== expectedLength)) {
    throw error('Protected transfer has an invalid field length.', 'EBADTRANSFER');
  }
  return buffer.toString('base64url');
}

function fromB64url(value, expectedLength, maxLength = MAX_CIPHERTEXT_BYTES) {
  if (typeof value !== 'string' || !value || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw error('Protected transfer has invalid encoding.', 'EBADTRANSFER');
  }
  if (value.length > Math.ceil(maxLength * 4 / 3) + 4) {
    throw error('Protected transfer field is too large.', 'ETRANSFER_TOO_LARGE');
  }
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.length > maxLength) throw error('Protected transfer field is too large.', 'ETRANSFER_TOO_LARGE');
  if ((expectedLength !== undefined && buffer.length !== expectedLength)
    || buffer.toString('base64url') !== value) {
    throw error('Protected transfer has invalid encoding.', 'EBADTRANSFER');
  }
  return buffer;
}

function deriveKey(passphrase, salt, params = SCRYPT) {
  return crypto.scryptSync(passphrase, salt, params.keyLength, {
    N: params.N, r: params.r, p: params.p, maxmem: params.maxmem
  });
}

function deriveKeyAsync(passphrase, salt, params = SCRYPT) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, params.keyLength, {
      N: params.N, r: params.r, p: params.p, maxmem: params.maxmem
    }, (cause, key) => cause ? reject(cause) : resolve(key));
  });
}

// Transfer KDFs run on libuv's threadpool, not the HTTP event loop. Bound
// concurrent operations so authenticated users cannot exhaust that pool.
const MAX_TRANSFER_KDF = 2;
const MAX_TRANSFER_KDF_QUEUE = 8;
let activeTransferKdf = 0;
const transferKdfWaiters = [];
async function withTransferKdf(operation) {
  // Ticket lock with a bounded queue. Excess requests fail instead of
  // accumulating unlimited pending bodies and promises.
  if (transferKdfWaiters.length >= MAX_TRANSFER_KDF_QUEUE) {
    throw error('Too many ChatGPT credential transfers are waiting. Try again shortly.', 'ETRANSFER_BUSY', { status: 429 });
  }
  const ticket = {};
  transferKdfWaiters.push(ticket);
  while (transferKdfWaiters[0] !== ticket || activeTransferKdf >= MAX_TRANSFER_KDF) {
    await new Promise((resolve) => { ticket.wake = resolve; });
  }
  transferKdfWaiters.shift();
  activeTransferKdf++;
  try { return await operation(); }
  finally {
    activeTransferKdf--;
    const next = transferKdfWaiters[0];
    if (next && next.wake) next.wake();
  }
}

function encryptCredential(credential, passphrase, { randomBytes = crypto.randomBytes } = {}) {
  const value = parseCredential(credential);
  validatePassphrase(passphrase);
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  if (plaintext.length > MAX_CIPHERTEXT_BYTES) throw error('ChatGPT credential is too large.', 'ETRANSFER_TOO_LARGE');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(TRANSFER_AAD);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      format: TRANSFER_FORMAT,
      version: TRANSFER_VERSION,
      kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: b64url(salt, 16) },
      cipher: { name: 'aes-256-gcm', iv: b64url(iv, 12), tag: b64url(cipher.getAuthTag(), 16) },
      ciphertext: b64url(ciphertext)
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

async function encryptCredentialAsync(credential, passphrase, options = {}) {
  return withTransferKdf(async () => {
    const value = parseCredential(credential);
    validatePassphrase(passphrase);
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
    if (plaintext.length > MAX_CIPHERTEXT_BYTES) throw error('ChatGPT credential is too large.', 'ETRANSFER_TOO_LARGE');
    const randomBytes = options.randomBytes || crypto.randomBytes;
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveKeyAsync(passphrase, salt);
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(TRANSFER_AAD);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return {
        format: TRANSFER_FORMAT, version: TRANSFER_VERSION,
        kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: b64url(salt, 16) },
        cipher: { name: 'aes-256-gcm', iv: b64url(iv, 12), tag: b64url(cipher.getAuthTag(), 16) },
        ciphertext: b64url(ciphertext)
      };
    } finally { key.fill(0); plaintext.fill(0); }
  });
}

function transferError(cause) {
  if (cause && ['EBADTRANSFER', 'ETRANSFER_TOO_LARGE', 'EINVALID_CREDENTIAL', 'ENOAUTH', 'EWEAK_PASSPHRASE'].includes(cause.code)) return cause;
  return error('The protected transfer passphrase is wrong or the file is damaged.', 'EDECRYPT');
}

function decryptTransfer(envelope, passphrase) {
  validatePassphrase(passphrase);
  try {
    if (!isObject(envelope) || envelope.format !== TRANSFER_FORMAT || envelope.version !== TRANSFER_VERSION
      || !isObject(envelope.kdf) || !isObject(envelope.cipher)
      || envelope.kdf.name !== 'scrypt' || envelope.kdf.N !== SCRYPT.N
      || envelope.kdf.r !== SCRYPT.r || envelope.kdf.p !== SCRYPT.p
      || envelope.cipher.name !== 'aes-256-gcm') {
      throw error('Unsupported protected ChatGPT transfer.', 'EBADTRANSFER');
    }
    const salt = fromB64url(envelope.kdf.salt, 16, 16);
    const iv = fromB64url(envelope.cipher.iv, 12, 12);
    const tag = fromB64url(envelope.cipher.tag, 16, 16);
    const ciphertext = fromB64url(envelope.ciphertext, undefined, MAX_CIPHERTEXT_BYTES);
    if (!ciphertext.length) throw error('Protected transfer is empty.', 'EBADTRANSFER');
    const key = deriveKey(passphrase, salt);
    let plaintext;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(TRANSFER_AAD);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      if (plaintext.length > MAX_CREDENTIAL_BYTES) throw error('ChatGPT credential is too large.', 'ETRANSFER_TOO_LARGE');
      let value;
      try { value = JSON.parse(plaintext.toString('utf8')); }
      catch { throw error('Protected transfer does not contain valid credential JSON.', 'EDECRYPT'); }
      return parseCredential(value);
    } finally {
      key.fill(0);
      if (plaintext) plaintext.fill(0);
    }
  } catch (cause) {
    throw transferError(cause);
  }
}

async function decryptTransferAsync(envelope, passphrase) {
  return withTransferKdf(async () => {
    validatePassphrase(passphrase);
    try {
      if (!isObject(envelope) || envelope.format !== TRANSFER_FORMAT || envelope.version !== TRANSFER_VERSION
        || !isObject(envelope.kdf) || !isObject(envelope.cipher)
        || envelope.kdf.name !== 'scrypt' || envelope.kdf.N !== SCRYPT.N
        || envelope.kdf.r !== SCRYPT.r || envelope.kdf.p !== SCRYPT.p
        || envelope.cipher.name !== 'aes-256-gcm') {
        throw error('Unsupported protected ChatGPT transfer.', 'EBADTRANSFER');
      }
      const salt = fromB64url(envelope.kdf.salt, 16, 16);
      const iv = fromB64url(envelope.cipher.iv, 12, 12);
      const tag = fromB64url(envelope.cipher.tag, 16, 16);
      const ciphertext = fromB64url(envelope.ciphertext, undefined, MAX_CIPHERTEXT_BYTES);
      if (!ciphertext.length) throw error('Protected transfer is empty.', 'EBADTRANSFER');
      const key = await deriveKeyAsync(passphrase, salt);
      let plaintext;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(TRANSFER_AAD);
        decipher.setAuthTag(tag);
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        if (plaintext.length > MAX_CREDENTIAL_BYTES) throw error('ChatGPT credential is too large.', 'ETRANSFER_TOO_LARGE');
        let value;
        try { value = JSON.parse(plaintext.toString('utf8')); }
        catch { throw error('Protected transfer does not contain valid credential JSON.', 'EDECRYPT'); }
        return parseCredential(value);
      } finally { key.fill(0); if (plaintext) plaintext.fill(0); }
    } catch (cause) { throw transferError(cause); }
  });
}

function exportCredential({ account, passphrase, authImpl = auth } = {}) {
  if (!text(account, 1024)) throw error('Choose a ChatGPT account to export.', 'EBADINPUT');
  const blob = authImpl.getToken('codex', account);
  if (!blob) throw error('ChatGPT credential was not found.', 'ECREDENTIAL_NOT_EXPORTABLE');
  let credential;
  try { credential = parseCredential(blob); }
  catch { throw error('Legacy or signed-out credentials cannot be exported. Sign in again.', 'ECREDENTIAL_NOT_EXPORTABLE'); }
  if (credential.account !== account) throw error('ChatGPT credential account mismatch.', 'ECREDENTIAL_NOT_EXPORTABLE');
  return encryptCredential(credential, passphrase);
}

function safeFilename(account) {
  const cleaned = String(account).normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return 'mouaif-chatgpt-' + (cleaned || 'account') + '.mouaif-chatgpt';
}

// ---- Cross-process account lock ---------------------------------------
// A dedicated SQLite database provides an OS/process-crash-safe mutex. Each
// contender uses its own connection and retries BEGIN IMMEDIATE asynchronously;
// the app settings connection is never held open across network awaits. There
// are no stale files to reclaim and no heartbeat that could let two live owners
// overlap. auth.setToken's expected-value CAS remains the final race guard.
const Database = require('better-sqlite3');
const LOCAL_LOCKS = new Map();
const LOCK_WAIT_MS = 70_000;
const lockContexts = new Map();

function lockContext(home, accountDigest) {
  const root = path.resolve(home || settings.MOUAIF_HOME);
  const key = root + '\0' + accountDigest;
  let context = lockContexts.get(key);
  if (context) return context;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // A separate small DB per account avoids serializing unrelated accounts on
  // SQLite's database-wide writer lock.
  const file = path.join(root, 'codex-lock-' + accountDigest + '.sqlite');
  const setup = new Database(file);
  try {
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    setup.pragma('journal_mode = WAL');
    setup.pragma('busy_timeout = 0');
    setup.exec('CREATE TABLE IF NOT EXISTS account_lock (id INTEGER PRIMARY KEY CHECK (id = 1), account_hash TEXT NOT NULL)');
    if (process.platform !== 'win32') {
      for (const suffix of ['-wal', '-shm']) {
        try { fs.chmodSync(file + suffix, 0o600); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
      }
    }
  } finally { setup.close(); }
  context = { file };
  lockContexts.set(key, context);
  return context;
}

function delay(ms) {
  // A pending lock operation must keep its process alive. Unref'ing this wait
  // let short-lived CLI/test processes exit successfully before the operation
  // (and its callers' assertions) had completed.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function withAccountLock(account, operation, options = {}) {
  if (!text(account, 1024)) throw error('ChatGPT account is required.', 'EBADINPUT');
  const home = path.resolve(options.home || settings.MOUAIF_HOME);
  const previous = LOCAL_LOCKS.get(home + '\0' + account);
  // Share only an identical in-flight operation in this process. Different
  // operations queue instead of incorrectly receiving the first one's result.
  if (previous) {
    try { await previous; } catch { /* A failed operation must not poison the queue. */ }
    return withAccountLock(account, operation, options);
  }
  const key = home + '\0' + account;
  const digest = crypto.createHash('sha256').update(account).digest('hex');
  const promise = (async () => {
    const { file } = lockContext(home, digest);
    const db = new Database(file);
    const started = Date.now();
    let locked = false;
    const wait = options.sleep || delay;
    try {
      db.pragma('busy_timeout = 0');
      while (!locked) {
        try {
          // One row per account hash. INSERT is completed before BEGIN so the
          // IMMEDIATE write transaction itself is the mutual exclusion boundary.
          db.prepare('INSERT OR IGNORE INTO account_lock (id, account_hash) VALUES (1, ?)').run(digest);
          db.exec('BEGIN IMMEDIATE');
          locked = true;
        } catch (cause) {
          if (locked) { try { db.exec('ROLLBACK'); } catch {} locked = false; }
          if (!/locked|busy/i.test(String(cause && cause.message))) throw cause;
          if (Date.now() - started >= (options.timeoutMs || LOCK_WAIT_MS)) {
            throw error('Another ChatGPT token operation is still running. Try again.', 'ELOCK_TIMEOUT');
          }
          await wait(25 + Math.floor(Math.random() * 50));
        }
      }
      return await operation();
    } finally {
    if (locked) {
      try { db.exec('COMMIT'); }
      catch (cause) { try { db.exec('ROLLBACK'); } catch {} throw cause; }
    }
    db.close();
    }
  })();
  LOCAL_LOCKS.set(key, promise);
  try { return await promise; }
  finally { if (LOCAL_LOCKS.get(key) === promise) LOCAL_LOCKS.delete(key); }
}

async function exportCredentialAsync(options = {}) {
  const { account, passphrase, authImpl = auth, settingsImpl = settings, home } = options;
  if (!text(account, 1024)) throw error('Choose a ChatGPT account to export.', 'EBADINPUT');
  // Hold the same account lock used by refresh/revoke across KDF and the final
  // comparison. A revoked/rotated credential cannot be exported as a successful
  // snapshot of the account's current state.
  return withAccountLock(account, async () => {
    const blob = authImpl.getToken('codex', account);
    if (!blob) throw error('ChatGPT credential was not found.', 'ECREDENTIAL_NOT_EXPORTABLE');
    let credential;
    try { credential = parseCredential(blob); }
    catch { throw error('Legacy or signed-out credentials cannot be exported. Sign in again.', 'ECREDENTIAL_NOT_EXPORTABLE'); }
    if (credential.account !== account) throw error('ChatGPT credential account mismatch.', 'ECREDENTIAL_NOT_EXPORTABLE');
    const transfer = await encryptCredentialAsync(credential, passphrase, options);
    if (authImpl.getToken('codex', account) !== blob) {
      throw error('ChatGPT credential changed during export. Try again.', 'EAUTH_CHANGED');
    }
    return transfer;
  }, { home: home || settingsImpl.MOUAIF_HOME });
}

async function importCredential({ envelope, passphrase, account, home, authImpl = auth,
  settingsImpl = settings, randomUUID } = {}) {
  const imported = await decryptTransferAsync(envelope, passphrase);
  const hostId = getOrCreateHostId({ settingsImpl, ...(randomUUID ? { randomUUID } : {}) });
  const destination = { ...imported, hostId };
  if (account !== undefined && account !== destination.account) {
    throw error('The selected destination account does not match the protected credential.', 'EACCOUNT_CONFLICT');
  }
  return withAccountLock(destination.account, async () => {
    const previous = authImpl.getToken('codex', destination.account);
    if (previous && inspectCredential(previous).kind === 'legacy') {
    throw error('Refusing to overwrite a preserved legacy credential.', 'EACCOUNT_CONFLICT');
    }
    // Omitting account never authorizes replacement. Callers replacing an
    // existing registration must repeat its exact verified account label.
    if (previous !== null && account !== destination.account) {
    throw error('Choose the exact existing account before replacing its credential.', 'EACCOUNT_CONFLICT');
    }
    if (previous !== null) {
    const current = inspectCredential(previous).credential;
    // Account labels are display strings, not security identities. Never
    // replace a different subject or issued-client registration merely
    // because a transfer file reuses the same label.
    if (!current || current.accountId !== destination.accountId || current.clientId !== destination.clientId) {
      throw error('The protected credential belongs to a different ChatGPT registration. Sign in again instead of replacing it.', 'EACCOUNT_CONFLICT');
    }
    }
    const blob = JSON.stringify(destination);
    const saved = await saveCredentialAndRegistration(destination, blob, previous, { authImpl, settingsImpl });
    if (saved === false) throw error('ChatGPT account changed during import. Try again.', 'EAUTH_CHANGED');
    return { credential: destination, replaced: previous !== null };
  }, { home });
}

module.exports = {
  VERSION, PLAN_SCOPE, HOST_SETTING, REGISTRATIONS_SETTING,
  TRANSFER_FORMAT, TRANSFER_VERSION, TRANSFER_MEDIA_TYPE,
  MAX_CREDENTIAL_BYTES, MAX_TRANSFER_BYTES, MAX_CIPHERTEXT_BYTES, SCRYPT,
  error, isObject, text, validHostId, planEnabled,
  getOrCreateHostId, registrationEntry, mergeRegistration, saveRegistration, saveCredentialAndRegistration, registrations,
  parseCredential, inspectCredential, publicStatus, listAccountStatus,
  legacySessionOf, refreshLegacySession, LEGACY_CLIENT_ID,
  accountLabel, signedOutCredential, normalized,
  validatePassphrase, encryptCredential, decryptTransfer,
  encryptCredentialAsync, decryptTransferAsync,
  exportCredential, exportCredentialAsync, safeFilename, importCredential,
  withAccountLock, lockContext, LOCAL_LOCKS,
  LOCK_WAIT_MS
};
