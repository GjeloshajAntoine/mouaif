'use strict';

// Pending OAuth state is one-shot, expires after the advertised ten minutes,
// and a new sign-in supersedes older pending flows for the same provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-oauth-pending-'));
process.env.MOUAIF_HOME = home;
const settings = require('../src/settings.js');
const auth = require('../src/auth.js');

(async () => {
  try {
    auth.recordPending('openrouter', { state: 'first', codeVerifier: 'v1' });
    auth.recordPending('openrouter', { state: 'second', codeVerifier: 'v2' });
    assert.equal(auth.consumePending('openrouter', 'first'), null, 'new sign-in supersedes old state');
    assert.equal(auth.consumePending('openrouter', 'second').state, 'second');
    assert.equal(auth.consumePending('openrouter', 'second'), null, 'state is one-shot');

    const expiredAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    auth.recordPending('openrouter', { state: 'stale', codeVerifier: 'v3', createdAt: expiredAt });
    assert.equal(auth.consumePending('openrouter', 'stale'), null, 'expired state is rejected');

    auth.recordPending('anthropic', { state: 'other', codeVerifier: 'v4' });
    auth.recordPending('openrouter', { state: 'fresh', codeVerifier: 'v5' });
    assert.equal(auth.consumePending('anthropic', 'other').state, 'other', 'other providers are untouched');
    assert.equal(auth.consumePending('openrouter', 'fresh').state, 'fresh');

    auth.recordPending('openrouter', { state: 'one' });
    auth.recordPending('anthropic', { state: 'two' });
    auth.clearPending('openrouter', 'one');
    assert.equal(auth.consumePending('openrouter', 'one'), null);
    assert.equal(auth.consumePending('anthropic', 'two').state, 'two');

    console.log('oauth pending: supersede, expiry, one-shot and per-provider isolation passed');
  } finally {
    settings.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});