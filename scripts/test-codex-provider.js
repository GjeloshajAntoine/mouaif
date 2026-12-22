'use strict';

// Retired Codex transport contract. Official Sign in with ChatGPT behavior is
// covered by test-chatgpt-credentials.js and test-chatgpt-inference.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.MOUAIF_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-codex-retired-'));

const auth = require('../src/auth.js');
const ai = require('../src/ai.js');
const oauth = require('../src/oauth-codex.js');
const { supportsOpenAIToolLoop } = require('../src/providerShapes.js');

(async () => {
  let server;
  const realFetch = global.fetch;
  let sent = 0;
  try {
    assert.ok(auth.SUPPORTED_PROVIDERS.includes('codex'));
    assert.equal(auth.authProviderFor({ provider: 'codex' }), 'codex');
    assert.equal(oauth.startDeviceFlow, undefined, 'retired device flow is not an alternate active path');
    assert.equal(oauth.getDeviceFlow, undefined);
    assert.equal(oauth.cancelDeviceFlow, undefined);
    assert.equal(oauth.accountIdFor, undefined, 'unverified JWT account claims are not used');
    assert.equal(auth.getRefresher('codex'), null, 'refresher registers with the server, not module import');

    global.fetch = async () => { sent++; throw new Error('unexpected network'); };
    for (const authMode of ['oauth', 'apikey']) {
      const model = { provider: 'codex', id: 'test', auth: authMode, apiKey: 'not-chatgpt', __accessToken: 'legacy' };
      const result = await ai.streamChat({ model, messages: [{ role: 'user', content: 'Hi' }], onEvent() {} });
      assert.equal(result.ok, false);
      assert.ok(['ENOAUTH', 'EINVALID_CREDENTIAL', 'EPROVIDER_DISABLED'].includes(result.error.code));
    }
    assert.equal(sent, 0, 'legacy credentials never reach the network');

    const handler = fs.readFileSync(path.join(__dirname, '../src/server-handlers-chats.js'), 'utf8');
    const historyCheck = handler.match(/const supportsOpenAIToolHistory = ([\s\S]*?);/)[1];
    assert.equal(Function('model', 'supportsOpenAIToolLoop', 'ai', 'return ' + historyCheck)({ provider: 'codex' }, supportsOpenAIToolLoop, ai), true,
      'Codex chat resumes include historical tool calls/results');
    assert.equal(Function('model', 'supportsOpenAIToolLoop', 'ai', 'return ' + historyCheck)({ provider: 'ollama' }, supportsOpenAIToolLoop, ai), false);

    global.fetch = realFetch;
    server = require('../src/index.js').createServer(0);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    await auth.setToken('codex', 'legacy', JSON.stringify({ accessToken: 'legacy-secret', refreshToken: 'REFRESH' }));
    for (const method of ['GET', 'POST', 'DELETE']) {
      const response = await fetch(base + '/api/auth/device/codex', { method });
      assert.equal(response.status, 410);
      assert.equal((await response.json()).code, 'EDEVICE_RETIRED');
    }
    const generic = await fetch(base + '/oauth/callback?provider=codex&state=old&code=old');
    assert.equal(generic.status, 410, 'generic callback cannot route Codex through the retired exchange');
    const publicSettings = await (await fetch(base + '/api/settings')).text();
    assert.ok(!publicSettings.includes('legacy-secret') && !publicSettings.includes('REFRESH'));
    assert.ok(!publicSettings.includes('codexRegistrations') && !publicSettings.includes('codexHostId'), 'internal registration metadata is redacted');
    console.log('PASS retired Codex device/private transport; official behavior covered by ChatGPT credential and inference suites');
  } finally {
    global.fetch = realFetch;
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    require('../src/settings.js').close();
    fs.rmSync(process.env.MOUAIF_HOME, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
