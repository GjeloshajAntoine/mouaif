'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-access-auth-'));
process.env.MOUAIF_HOME = home;

const access = require('../src/access-auth.js');
const settings = require('../src/settings.js');
const qr = require('../src/qr.js');
const { createServer } = require('../src/index.js');

async function main() {
  assert.equal(access.configured(), false);
  assert.throws(() => access.setPassword('alice', 'short'), { code: 'EBADPASSWORD' });
  access.setPassword('alice', 'correct-horse');
  const stableSession = access.issueSession();
  access.setPassword('alice', 'correct-horse');
  assert.equal(!!access.session(stableSession.token), true);
  assert.equal(access.verifyPassword('alice', 'correct-horse'), true);
  assert.equal(access.verifyPassword('alice', 'wrong-password'), false);

  const setup = access.createSetupCode();
  assert.match(setup.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(access.setupCodeValid(setup.code.toLowerCase()), true);

  const server = createServer(0, { authEnabled: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let csrfCookie = '';
  let durableAccessCookie = '';
  try {
    const page = await fetch(origin + '/');
    csrfCookie = String(page.headers.get('set-cookie') || '').split(';')[0];

    const blocked = await fetch(origin + '/api/settings', { headers: { Origin: origin, Cookie: csrfCookie } });
    assert.equal(blocked.status, 401);

    const bad = await fetch(origin + '/api/access/login', {
      method: 'POST', headers: { Origin: origin, Cookie: csrfCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'bad-password' })
    });
    assert.equal(bad.status, 401);

    const login = await fetch(origin + '/api/access/login', {
      method: 'POST', headers: { Origin: origin, Cookie: csrfCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'correct-horse' })
    });
    assert.equal(login.status, 200);
    const accessCookie = String(login.headers.get('set-cookie') || '').split(';')[0];
    assert.match(accessCookie, /^mouaif_access=/);
    durableAccessCookie = accessCookie;
    const accessToken = accessCookie.slice('mouaif_access='.length);
    const cookieAttributes = String(login.headers.get('set-cookie') || '');
    assert.match(cookieAttributes, /; Path=\//);
    assert.match(cookieAttributes, /; HttpOnly/);
    assert.match(cookieAttributes, /; SameSite=Lax/);
    assert.match(cookieAttributes, /; Max-Age=2592000(?:;|$)/);
    assert.equal(access.session(accessToken).username, 'alice');

    const allowed = await fetch(origin + '/api/settings', { headers: { Origin: origin, Cookie: csrfCookie + '; ' + accessCookie } });
    assert.equal(allowed.status, 200);

    // A browser-side hostile frame must not skip the same-origin check by
    // omitting a parseable Origin: opaque ("null") origins and cross-site
    // Sec-Fetch-Site are both rejected even with a valid session cookie.
    for (const headers of [
    { Origin: 'null', Cookie: csrfCookie + '; ' + accessCookie },
    { 'Sec-Fetch-Site': 'cross-site', Cookie: csrfCookie + '; ' + accessCookie },
    { 'Sec-Fetch-Site': 'same-site', Cookie: csrfCookie + '; ' + accessCookie }
    ]) {
    const rejected = await fetch(origin + '/api/settings', { headers });
    assert.equal(rejected.status, 403, JSON.stringify(headers));
    assert.equal((await rejected.json()).code, 'EORIGIN', JSON.stringify(headers));
    }
    // Same-origin browser GETs carry Sec-Fetch-Site without an Origin and
    // must keep working.
    const sameOriginGet = await fetch(origin + '/api/settings', {
    headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: csrfCookie + '; ' + accessCookie }
    });
    assert.equal(sameOriginGet.status, 200);

    const basic = Buffer.from('alice:correct-horse').toString('base64');
    const cli = await fetch(origin + '/api/settings', { headers: { Authorization: 'Basic ' + basic } });
    assert.equal(cli.status, 200);

    const qrResponse = await fetch(origin + '/api/access/setup/qr?code=' + encodeURIComponent(setup.code), {
      headers: { Origin: origin, Cookie: csrfCookie }
    });
    assert.equal(qrResponse.status, 200);
    assert.match(await qrResponse.text(), /^<svg[^>]+/);

    const replace = await fetch(origin + '/api/access/setup', {
      method: 'POST', headers: { Origin: origin, Cookie: csrfCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: setup.code, username: 'bob', password: 'new-password' })
    });
    assert.equal(replace.status, 200);
    assert.equal(access.setupCodeValid(setup.code), false);
      assert.equal(access.verifyPassword('bob', 'new-password'), true);

    // Password change from an authenticated session.
    const changeSession = access.issueSession();
    const changeCookie = 'mouaif_access=' + changeSession.token;
    durableAccessCookie = changeCookie;
    const otherSession = access.issueSession();
    assert.throws(() => access.changePassword('bob', 'wrong-current', 'next-password'), { code: 'EBADCREDENTIALS' });
    assert.throws(() => access.changePassword('bob', 'new-password', 'new-password'), { code: 'EBADPASSWORD' });
    assert.throws(() => access.changePassword('bob', 'new-password', 'short'), { code: 'EBADPASSWORD' });
    const changed = await fetch(origin + '/api/access/password', {
      method: 'POST', headers: { Origin: origin, Cookie: csrfCookie + '; ' + changeCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'new-password', newPassword: 'rotated-password' })
    });
    assert.equal(changed.status, 200);
    assert.equal(access.verifyPassword('bob', 'rotated-password'), true);
    assert.equal(access.verifyPassword('bob', 'new-password'), false);
    assert.equal(!!access.session(changeSession.token), true, 'current session survives a password change');
    assert.equal(!!access.session(otherSession.token), false, 'other sessions are revoked by a password change');

    const unauthenticatedChange = await fetch(origin + '/api/access/password', {
      method: 'POST', headers: { Origin: origin, Cookie: csrfCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'rotated-password', newPassword: 'rogue-password' })
    });
    assert.equal(unauthenticatedChange.status, 401, 'password change requires an authenticated session');
    const staleChange = await fetch(origin + '/api/access/password', {
      method: 'POST', headers: { Origin: origin, Cookie: csrfCookie + '; ' + changeCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'rotated-password', newPassword: 'double-rotate' })
    });
    assert.equal(staleChange.status, 200, 'changing the password again re-issues the same session');
    assert.equal(access.verifyPassword('bob', 'double-rotate'), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Simulate a normal worker replacement: the SQLite-backed access session
  // must survive, while the per-worker browser CSRF cookie is refreshed
  // when the first same-origin request arrives with its stale value.
  let openServer = createServer(0, { authEnabled: true });
  await new Promise((resolve) => openServer.listen(0, '127.0.0.1', resolve));
  const workerPort = openServer.address().port;
  const openOrigin = 'http://127.0.0.1:' + workerPort;
  try {
        const page = await fetch(openOrigin + '/');
        const oldWorkerCookie = String(page.headers.get('set-cookie') || '').split(';')[0];
        const status = await fetch(openOrigin + '/api/access/status', { headers: { Origin: openOrigin, Cookie: oldWorkerCookie } });
        assert.deepEqual(await status.json(), { enabled: true, configured: true, user: 'bob', passkeyCount: 0, authenticated: false });

        await new Promise((resolve) => openServer.close(resolve));
        // A replacement worker may receive a new ephemeral port in a test
        // harness; the browser cookies themselves are origin-scoped, not
        // port-bound, so use the new origin while retaining both old cookies.
        openServer = createServer(0, { authEnabled: true });
        await new Promise((resolve) => openServer.listen(0, '127.0.0.1', resolve));
        const replacementOrigin = 'http://127.0.0.1:' + openServer.address().port;
        const restarted = await fetch(replacementOrigin + '/api/settings', {
          headers: { Origin: replacementOrigin, Cookie: oldWorkerCookie + '; ' + durableAccessCookie }
        });
        assert.equal(restarted.status, 200, 'access login survives worker replacement');
        assert.match(String(restarted.headers.get('set-cookie') || ''), /^mouaif_session=/, 'stale worker cookie is refreshed');

        const freshCookie = String(restarted.headers.get('set-cookie') || '').split(';')[0];
        const allowed = await fetch(replacementOrigin + '/api/settings', {
          headers: { Origin: replacementOrigin, Cookie: freshCookie + '; ' + durableAccessCookie }
        });
        assert.equal(allowed.status, 200, 'fresh worker cookie continues to authorize browser requests');
      } finally {
        await new Promise((resolve) => openServer.close(resolve));
        settings.close();
        fs.rmSync(home, { recursive: true, force: true });
      }

  assert.equal(qr.makeMatrix('https://example.test/#/setup?code=ABCD-2345').length >= 21, true);
  console.log('access auth: 30 assertions passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
