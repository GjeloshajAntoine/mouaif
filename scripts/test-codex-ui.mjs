// Offline browser coverage for official Sign in with ChatGPT. All routes are
// strict mocks of the approved contract; no real credentials leave the fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
const { findChrome, createCdp, freePort } = require('./lib/capture-fixture.js');

const contents = `
import { h, render } from 'preact';
import { SettingsProviderEditView, SettingsProvidersView } from './frontend/src/components/SettingsProviders.jsx';
import { ActionConfirmation } from './frontend/src/components/ActionConfirmation.jsx';
import './frontend/src/style.css';

window.errors = [];
window.requests = [];
window.saved = [];
window.mode = 'local';
window.runtimeMode = 'local';
window.flowStatus = 'pending';
window.flowPlanEnabled = true;
window.flowAccount = 'new@example.com';
window.revokeStatus = 200;
window.revokeBody = { ok: true, account: 'ready@example.com', revoked: true, localSignedOut: true };
window.revokeNetworkFailure = false;
window.downloads = [];
window.popupCalls = [];
window.confirmations = [];
window.fileReads = 0;
window.accountDetails = [
  { account: 'ready@example.com', accountId: 'ready-id', clientId: 'oaiapp_ready', version: 2, status: 'valid', planEnabled: true, needsReauthentication: false },
  { account: 'declined@example.com', accountId: 'declined-id', clientId: 'oaiapp_declined', version: 2, status: 'valid', planEnabled: false, needsReauthentication: false },
  { account: 'legacy@example.com', version: 1, status: 'legacy', planEnabled: false, needsReauthentication: true }
];
window.accountNames = ['ready@example.com', 'declined@example.com', 'legacy@example.com'];
window.addEventListener('error', e => errors.push(e.message));
window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
window.fetch = async (url, init = {}) => {
  const method = init.method || 'GET';
  // Record route/method only. Request bodies can contain passphrases or
  // protected credential material and must not be retained by this fixture.
  requests.push({ url: String(url), method });
  if (url === '/api/settings') return json({ app: { providers: [
    { id: 'codex', type: 'codex', auth: 'oauth', oauthAccount: 'ready@example.com', baseUrl: 'https://chatgpt.com/backend-api/codex' }
  ] } });
  if (url === '/api/auth/accounts') return json({ accounts: { codex: accountNames }, codexAccounts: accountDetails });
  if (url === '/api/auth/codex/runtime') return json({ mode: runtimeMode, localLoopback: runtimeMode === 'local', hostId: 'fixture-host', transferFormat: 'mouaif-chatgpt', transferVersion: 1 });
  if (url === '/api/auth/sign-in/codex' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    // Boolean assertions are recorded without persisting authorization URLs.
    window.lastSignInShape = { keys: Object.keys(body).sort(), confirmPlanUsage: body.confirmPlanUsage === true,
      enablePlanUsage: body.enablePlanUsage === true, account: body.account || '' };
    if (runtimeMode === 'remote') return json({ mode: 'remote', flowId: 'fixture-flow', pasteRequired: true,
      authorizeUrl: 'https://auth.openai.com/api/accounts/authorize?fixture=1',
      redirectUri: 'http://127.0.0.1:49152/auth/callback', expiresAt: Date.now() + 60000 });
    return json({ mode: 'local', flowId: 'fixture-flow', authorizeUrl: 'https://auth.openai.com/api/accounts/authorize?fixture=1',
      redirectUri: 'http://127.0.0.1:49152/auth/callback', expiresAt: Date.now() + 60000 });
  }
  if (url === '/api/auth/sign-in/codex/complete' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    window.completeShape = { keys: Object.keys(body).sort(), flowId: body.flowId,
      callbackUrlLength: String(body.callbackUrl || '').length,
      callbackUrlHasState: /[?&]state=/.test(String(body.callbackUrl || '')) };
    if (String(body.callbackUrl || '').includes('state=wrong')) {
      return json({ error: 'The ChatGPT sign-in state did not match. Start sign-in again.', code: 'EOAUTH' }, 400);
    }
    if (!accountNames.includes(flowAccount)) accountNames.push(flowAccount);
    const existing = accountDetails.find(entry => entry.account === flowAccount);
    if (existing) { existing.status = 'valid'; existing.version = 2; existing.planEnabled = flowPlanEnabled; existing.needsReauthentication = false; }
    else accountDetails.push({ account: flowAccount, accountId: 'new-id', clientId: 'oaiapp_new', version: 2, status: 'valid', planEnabled: flowPlanEnabled, needsReauthentication: false });
    return json({ ok: true, account: flowAccount, planEnabled: flowPlanEnabled });
  }
  if (String(url).startsWith('/api/auth/sign-in/codex?flowId=')) {
    if (method === 'DELETE') return json({ ok: true });
    if (flowStatus === 'ok') {
      if (!accountNames.includes(flowAccount)) accountNames.push(flowAccount);
      const existing = accountDetails.find(entry => entry.account === flowAccount);
      if (existing) { existing.status = 'valid'; existing.version = 2; existing.planEnabled = flowPlanEnabled; existing.needsReauthentication = false; }
      else accountDetails.push({ account: flowAccount, accountId: 'new-id', clientId: 'oaiapp_new', version: 2, status: 'valid', planEnabled: flowPlanEnabled, needsReauthentication: false });
    }
    return json({ flowId: 'fixture-flow', status: flowStatus, account: flowStatus === 'ok' ? flowAccount : undefined,
      planEnabled: flowStatus === 'ok' ? flowPlanEnabled : undefined, error: flowStatus === 'error' ? 'ChatGPT sign-in failed' : undefined });
  }
  if (url === '/api/auth/codex/export' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    window.exportShape = { account: body.account, confirmation: body.confirmation, passphraseLength: String(body.passphrase || '').length };
    return json({ ok: true, filename: 'fixture.mouaif-chatgpt', contentType: 'application/vnd.mouaif-chatgpt+json',
      transfer: { format: 'mouaif-chatgpt', version: 1, kdf: { name: 'scrypt', N: 32768, r: 8, p: 1, salt: 'c2FsdA' },
        cipher: { name: 'aes-256-gcm', iv: 'aXY', tag: 'dGFn' }, ciphertext: 'Y2lwaGVydGV4dA' } });
  }
  if (url === '/api/auth/codex/import' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    window.importShape = { confirmation: body.confirmation, passphraseLength: String(body.passphrase || '').length,
    format: body.transfer && body.transfer.format, version: body.transfer && body.transfer.version, account: body.account || '' };
    if (!accountNames.includes('imported@example.com')) accountNames.push('imported@example.com');
    accountDetails.push({ account: 'imported@example.com', accountId: 'imported-id', clientId: 'oaiapp_imported', version: 2, status: 'valid', planEnabled: true, needsReauthentication: false });
    return json({ ok: true, account: 'imported@example.com', accountId: 'imported-id', email: 'imported@example.com', version: 2,
      hostId: 'destination-host', planEnabled: true, replaced: false });
  }
  if (url === '/api/auth/codex/revoke' && method === 'POST') {
    if (revokeNetworkFailure) throw new Error('fixture network failure');
    const body = JSON.parse(init.body || '{}');
    const entry = accountDetails.find(item => item.account === body.account);
    if (entry && (revokeStatus === 200 || revokeBody.localSignedOut === true)) {
    entry.signedOut = true;
    entry.planEnabled = false;
    entry.needsReauthentication = true;
    entry.remoteRevocationConfirmed = revokeBody.revoked === true;
    }
    return json(revokeBody, revokeStatus);
  }
  if (url === '/api/settings/app/providers' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    saved.push({ type: body.type, id: body.id, auth: body.auth, baseUrl: body.baseUrl, oauthAccount: body.oauthAccount });
    return json({ provider: { id: body.id || 'codex', type: body.type || 'codex', auth: body.auth || 'oauth', oauthAccount: body.oauthAccount, baseUrl: body.baseUrl } });
  }
  if (String(url).startsWith('/api/ai/models/live?')) return json({ models: [{ id: 'gpt-fixture' }] });
  return json({ error: 'Unexpected fixture route: ' + method + ' ' + url }, 500);
};
window.open = (url, target, features) => { popupCalls.push({ target, features: features || '', hasFixtureUrl: String(url).includes('fixture=1') }); return null; };
URL.createObjectURL = (blob) => { downloads.push({ size: blob.size, type: blob.type }); return 'blob:fixture-protected-export'; };
URL.revokeObjectURL = () => {};
window.mountEditor = (refreshKey = '') => {
  render(null, document.getElementById('fixture'));
  render(h('div', null, h(ActionConfirmation), h(SettingsProviderEditView, { id: 'codex', type: refreshKey })), document.getElementById('fixture'));
};
window.mountList = () => {
  render(null, document.getElementById('fixture'));
  render(h(SettingsProvidersView), document.getElementById('fixture'));
};
window.clickButton = (label) => {
  const button = Array.from(document.querySelectorAll('button')).find(el => el.textContent === label && !el.disabled);
  if (!button) throw new Error('Button not found or disabled: ' + label);
  button.click();
};
window.confirmDialog = () => {
  const dialog = document.querySelector('[role="alertdialog"]');
  if (!dialog) throw new Error('Confirmation not shown');
  confirmations.push(dialog.querySelector('strong').textContent);
  Array.from(dialog.querySelectorAll('button')).find(el => el.textContent !== 'Cancel').click();
};
window.setInput = (selector, value) => {
  const input = document.querySelector(selector);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
window.chooseFile = async (name, text, size) => {
  const input = document.querySelector('input[type="file"]');
  const file = new File([text], name, { type: 'application/vnd.mouaif-chatgpt+json' });
  Object.defineProperty(file, 'size', { value: size === undefined ? file.size : size });
  const originalText = file.text.bind(file);
  file.text = () => { fileReads++; return originalText(); };
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
};
window.mountEditor();
window.ready = true;
`;

const bundle = await build({ stdin: { contents, resolveDir: process.cwd(), loader: 'jsx' },
  bundle: true, write: false, outdir: '/tmp/mouaif-codex-ui', format: 'esm',
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl' } });
const files = Object.fromEntries(bundle.outputFiles.map(file => [file.path.endsWith('.css') ? '/app.css' : '/app.js', file.text]));
const server = http.createServer((req, res) => {
  if (files[req.url]) {
    res.writeHead(200, { 'Content-Type': req.url.endsWith('.css') ? 'text/css' : 'text/javascript' });
    res.end(files[req.url]);
  } else res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><main class="app__main app__main--flush"><div id="fixture"></div></main><script type="module" src="/app.js"></script></body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let chrome, cdp, profile;
try {
  const binary = findChrome();
  assert.ok(binary, 'Chrome required for offline Codex UI coverage');
  const port = await freePort();
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-codex-ui-'));
  chrome = spawn(binary, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let page;
  for (let i = 0; i < 100 && !page; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(p => p.type === 'page'); } catch {}
    if (!page) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(page, 'Chrome started');
  cdp = await createCdp(page.webSocketDebuggerUrl);
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  const waitFor = async expression => {
    for (let i = 0; i < 160; i++) {
      if (await evaluate(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('UI timed out: ' + expression + '\n' + await evaluate('document.body.textContent'));
  };
  const clickButton = label => evaluate(`clickButton(${JSON.stringify(label)})`);
  const confirmDialog = () => evaluate('confirmDialog()');
  const assertMobile = async label => {
    for (const width of [360, 390, 430]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
      await settle();
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `${label} fits ${width}px`);
      const small = await evaluate(`Array.from(document.querySelectorAll('#fixture button, #fixture a.btn, #fixture summary, .confirm-sheet__actions button')).filter(el => !!(el.offsetWidth || el.offsetHeight)).map(el => { const r = el.getBoundingClientRect(); return { text: el.textContent, width: r.width, height: r.height, right: r.right }; }).filter(r => r.width < 44 || r.height < 44 || r.right > innerWidth)`);
      assert.deepEqual(small, [], `${label} touch targets at ${width}px`);
    }
  };
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await waitFor('!!window.ready && document.body.textContent.includes("Saved ChatGPT accounts")');
  await settle();

  // Existing legacy accounts remain visible, but only the valid v2 rows can be
  // selected. The retired private backend URL is replaced on any eventual save.
  assert.equal(await evaluate(`document.body.textContent.includes('legacy@example.com') && document.body.textContent.includes('Reauthentication required')`), true);
  assert.equal(await evaluate(`document.body.textContent.includes('Preserved for history; not used for inference.')`), true);
  assert.deepEqual(await evaluate(`Array.from(document.querySelector('#sp-account').options).map(o => o.value).filter(Boolean)`), ['ready@example.com', 'declined@example.com']);
  assert.equal(await evaluate(`document.querySelector('#sp-account').value`), 'ready@example.com');
  assert.equal(await evaluate(`requests.some(r => r.url.includes('/device/'))`), false);
  await assertMobile('local account statuses');
  console.log('PASS official account status: ready, consent-declined, and preserved legacy rows');

  // Ordinary sign-in sends no consent fields. Declined consent retains the
  // validated account but does not change selection or save a provider.
  await evaluate(`flowAccount = 'declined@example.com'; flowPlanEnabled = false; flowStatus = 'ok'; clickButton('Sign in with another ChatGPT account')`);
  await waitFor(`document.body.textContent.includes('The sign-in is saved; this connection was not changed')`);
  assert.deepEqual(await evaluate('lastSignInShape'), { keys: [], confirmPlanUsage: false, enablePlanUsage: false, account: '' });
  assert.equal(await evaluate('saved.length'), 0, 'declined consent never auto-saves');
  assert.equal(await evaluate(`document.querySelector('#sp-account').value`), 'ready@example.com', 'selection remains unchanged');
  assert.deepEqual(await evaluate('popupCalls'), [{ target: '_blank', features: 'noopener,noreferrer', hasFixtureUrl: true }]);
  assert.equal(await evaluate(`requests.some(r => r.url.includes('state=') || r.url.includes('code='))`), false);
  console.log('PASS ordinary OAuth uses {}, noopener, flowId polling, and no auto-save on consent decline');

  // Explicit enable confirmation repeats OAuth with complete-scope intent.
  await evaluate(`flowAccount = 'declined@example.com'; flowPlanEnabled = true; flowStatus = 'ok'; clickButton('Enable ChatGPT plan usage')`);
  await waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await confirmDialog();
  await waitFor(`lastSignInShape && lastSignInShape.confirmPlanUsage && document.body.textContent.includes('Tap Save to use this account')`);
  assert.deepEqual(await evaluate('lastSignInShape'), { keys: ['account', 'confirmPlanUsage', 'enablePlanUsage'], confirmPlanUsage: true, enablePlanUsage: true, account: 'declined@example.com' });
  assert.deepEqual(await evaluate('confirmations'), ['Enable ChatGPT plan usage']);
  assert.equal(await evaluate('saved.length'), 0, 'editing still leaves Save to the user');
  await clickButton('Save');
  await waitFor('saved.length === 1');
  assert.deepEqual(await evaluate('saved[0]'), { id: 'codex', auth: 'oauth', baseUrl: 'https://api.openai.com/v1', oauthAccount: 'declined@example.com' });
  console.log('PASS explicit plan enable confirms, repeats OAuth with exact fields, and saves only public API base');

  // Cancellation closes the server flow using only its opaque flowId.
  await evaluate(`flowStatus = 'pending'; clickButton('Sign in with another ChatGPT account')`);
  await waitFor(`!!document.querySelector('a[href*="fixture=1"]')`);
  await clickButton('Cancel');
  await waitFor(`requests.some(r => r.url === '/api/auth/sign-in/codex?flowId=fixture-flow' && r.method === 'DELETE')`);
  assert.equal(await evaluate(`requests.some(r => /passphrase|ciphertext|accessToken|refreshToken/i.test(r.url))`), false);
  console.log('PASS flow cancellation and secret-free URLs');

  // A signed-out v2 registration can reauthenticate its issued client without
  // implicitly requesting plan consent. Preserved legacy rows get no such button.
  await evaluate(`accountDetails = accountDetails.map(entry => entry.account === 'legacy@example.com' ? { ...entry, accountId: 'legacy-id', clientId: 'oaiapp_legacy', version: 2, status: 'valid', signedOut: true, needsReauthentication: true, remoteRevocationConfirmed: false } : entry); mountEditor('reauth')`);
  await waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Reauthenticate ChatGPT')`);
  await evaluate(`flowStatus = 'pending'; clickButton('Reauthenticate ChatGPT')`);
  await waitFor(`lastSignInShape && lastSignInShape.account === 'legacy@example.com'`);
  assert.deepEqual(await evaluate('lastSignInShape'), { keys: ['account'], confirmPlanUsage: false, enablePlanUsage: false, account: 'legacy@example.com' });
  await waitFor(`!!document.querySelector('a[href*="fixture=1"]')`);
  await clickButton('Cancel');
  await settle();
  console.log('PASS signed-out v2 reauthentication uses account only; legacy rows remain preserved');

  // Protected export requires confirmation and clears the passphrase input.
  await evaluate(`setInput('#sp-codex-passphrase', 'correct horse battery')`);
  await clickButton('Export protected file');
  await waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await confirmDialog();
  await waitFor('downloads.length === 1');
  assert.deepEqual(await evaluate('exportShape'), { account: 'ready@example.com', confirmation: 'EXPORT CHATGPT CREDENTIALS', passphraseLength: 21 });
  assert.equal(await evaluate(`document.querySelector('#sp-codex-passphrase').value`), '');
  assert.equal(await evaluate('downloads[0].type'), 'application/vnd.mouaif-chatgpt+json');
  assert.equal(await evaluate('confirmations.includes("Export ChatGPT credentials")'), true);
  console.log('PASS protected export confirmation, structured download, and passphrase cleanup');

  // Oversize and wrong-type files are refused before file.text().
  const protectedText = JSON.stringify({ format: 'mouaif-chatgpt', version: 1, kdf: { name: 'scrypt' }, cipher: { name: 'aes-256-gcm' }, ciphertext: 'Y2lwaGVydGV4dA' });
  await evaluate(`chooseFile('large.mouaif-chatgpt', '${protectedText}', ${128 * 1024 + 1})`);
  await waitFor(`document.body.textContent.includes('larger than 128 KiB')`);
  assert.equal(await evaluate('fileReads'), 0, 'oversize file is not read');
  await evaluate(`chooseFile('credentials.json', '${protectedText}')`);
  await waitFor(`document.body.textContent.includes('Choose a protected .mouaif-chatgpt file.')`);
  assert.equal(await evaluate('fileReads'), 0, 'wrong extension is not read');

  await evaluate(`chooseFile('fixture.mouaif-chatgpt', ${JSON.stringify(protectedText)})`);
  await waitFor(`document.body.textContent.includes('Protected file selected.')`);
  assert.equal(await evaluate('fileReads'), 1);
  await evaluate(`document.querySelector('#sp-account').value = ''; document.querySelector('#sp-account').dispatchEvent(new Event('change', { bubbles: true })); setInput('#sp-codex-passphrase', 'correct horse battery')`);
  await settle();
  await clickButton('Import protected file');
  await waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await confirmDialog();
  await waitFor(`document.body.textContent.includes('Imported imported@example.com')`);
  assert.deepEqual(await evaluate('importShape'), { confirmation: 'IMPORT CHATGPT CREDENTIALS', passphraseLength: 21, format: 'mouaif-chatgpt', version: 1, account: '' });
  await waitFor(`Array.from(document.querySelector('#sp-account').options).some(o => o.value === 'imported@example.com')`);
  assert.equal(await evaluate(`document.querySelector('#sp-account').value`), '', 'import as new does not switch the edited connection');
  assert.equal(await evaluate(`document.querySelector('#sp-codex-passphrase').value`), '');
  assert.equal(await evaluate(`document.body.textContent.includes('Selected: fixture.mouaif-chatgpt')`), false, 'protected file selection is cleared');
  await assertMobile('protected transfer controls');
  console.log('PASS protected import validation, exact body shape, size guard, and sensitive-state cleanup');

  // Remote failure is reported honestly, including local-only sign-out.
  await evaluate(`document.querySelector('#sp-account').value = 'declined@example.com'; document.querySelector('#sp-account').dispatchEvent(new Event('change', { bubbles: true }))`);
  await settle();
  await waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Revoke ChatGPT access' && !b.disabled)`);
  await evaluate(`revokeStatus = 502; revokeBody = { error: 'ChatGPT revocation was not confirmed', code: 'EREVOKE', localSignedOut: true, account: 'declined@example.com' }; clickButton('Revoke ChatGPT access')`);
  await waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await confirmDialog();
  await waitFor(`document.body.textContent.includes('Local tokens were removed, but ChatGPT did not confirm remote revocation')`);
  assert.equal(await evaluate(`accountDetails.find(entry => entry.account === 'declined@example.com').signedOut`), true,
    'failed remote revocation still marks the local account signed out');
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Revoke ChatGPT access')`), false,
    'signed-out account cannot report a second remote revocation as a fresh action');
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Reauthenticate ChatGPT')`), true,
    'signed-out account offers reauthentication instead');
  await evaluate(`accountDetails = accountDetails.map(entry => entry.account === 'declined@example.com' ? { ...entry, signedOut: false, planEnabled: true, needsReauthentication: false } : entry); mountEditor('network-revoke')`);
  await waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Revoke ChatGPT access' && !b.disabled)`);
  await evaluate(`document.querySelector('#sp-account').value = 'declined@example.com'; document.querySelector('#sp-account').dispatchEvent(new Event('change', { bubbles: true }))`);
  await settle();
  await evaluate(`revokeNetworkFailure = true; clickButton('Revoke ChatGPT access')`);
  await waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await confirmDialog();
  await waitFor(`document.body.textContent.includes('remote access may still be active')`);
  console.log('PASS revoke distinguishes remote failure, local sign-out, and unknown network outcome');

  // Remote runtime signs in by pasting the callback URL back to the server.
  await evaluate(`runtimeMode = 'remote'; revokeNetworkFailure = false; mountEditor('remote')`);
  await waitFor(`document.body.textContent.includes('Remote deployment: official ChatGPT sign-in')`);
  await settle();
  const signInCount = await evaluate(`requests.filter(r => r.url === '/api/auth/sign-in/codex' && r.method === 'POST').length`);
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Sign in with') && b.textContent.includes('ChatGPT')).disabled`), false,
    'remote sign-in button stays enabled');
  await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Sign in with') && b.textContent.includes('ChatGPT')).click()`);
  await waitFor(`!!document.querySelector('#sp-codex-callback')`);
  assert.equal(await evaluate(`requests.filter(r => r.url === '/api/auth/sign-in/codex' && r.method === 'POST').length`), signInCount + 1,
  'remote sign-in starts an authorization flow');
  // Leaving and reopening the form must not cancel a remote attempt: the
  // user is away in another tab signing in, then returns to paste.
  const deleteCount = await evaluate(`requests.filter(r => r.url.startsWith('/api/auth/sign-in/codex?flowId=') && r.method === 'DELETE').length`);
  const storedKeys = `Object.keys(JSON.parse(sessionStorage.getItem('codexRemoteFlow'))).sort()`;
  assert.deepEqual(await evaluate(storedKeys), ['expiresAt', 'flowId']);
  await evaluate(`sessionStorage.setItem('codexRemoteFlow', JSON.stringify({
    ...JSON.parse(sessionStorage.getItem('codexRemoteFlow')),
    authorizeUrl: 'https://auth.openai.com/?state=legacy', redirectUri: 'http://127.0.0.1:49152/auth/callback'
  })); mountEditor('remote-reload')`);
  await waitFor(`document.body.textContent.includes('Remote deployment: official ChatGPT sign-in')`);
  await settle();
  assert.equal(await evaluate(`requests.filter(r => r.url.startsWith('/api/auth/sign-in/codex?flowId=') && r.method === 'DELETE').length`), deleteCount,
  'unmounting the form does not cancel a remote ChatGPT sign-in');
  assert.equal(await evaluate(`!!document.querySelector('#sp-codex-callback')`), true,
  'the remote attempt and its paste field are restored after a reload');
  assert.deepEqual(await evaluate(storedKeys), ['expiresAt', 'flowId'], 'legacy URL fields are removed on restore');
  assert.equal(await evaluate(`document.body.textContent.includes('Open ChatGPT sign-in')`), false);
  // A wrong state is rejected and the error is shown.
  await evaluate(`document.querySelector('#sp-codex-callback').value = 'http://127.0.0.1:49152/auth/callback?code=x&state=wrong'; document.querySelector('#sp-codex-callback').dispatchEvent(new Event('input', { bubbles: true }))`);
  await settle();
  await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Complete sign-in' && !b.disabled).click()`);
  await waitFor(`document.body.textContent.includes('state did not match')`);
  // A valid pasted callback completes the sign-in and clears the field.
  await evaluate(`flowAccount = 'paste@example.com'; flowPlanEnabled = true; document.querySelector('#sp-codex-callback').value = 'http://127.0.0.1:49152/auth/callback?code=ok&state=good'; document.querySelector('#sp-codex-callback').dispatchEvent(new Event('input', { bubbles: true }))`);
  await settle();
  await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Complete sign-in' && !b.disabled).click()`);
  await waitFor(`document.body.textContent.includes('Signed in as paste@example.com')`);
  const completeShape = await evaluate('completeShape');
  assert.deepEqual(completeShape.keys, ['callbackUrl', 'flowId']);
  assert.equal(completeShape.flowId, 'fixture-flow');
  assert.ok(completeShape.callbackUrlLength > 0 && completeShape.callbackUrlHasState,
    'the completion sends only the flow id and the pasted callback URL: ' + JSON.stringify(completeShape));
  assert.equal(await evaluate(`document.querySelector('#sp-codex-callback') === null || document.querySelector('#sp-codex-callback').value === ''`), true,
    'callback field is cleared after completion');
  assert.equal(await evaluate(`sessionStorage.getItem('codexRemoteFlow')`), null);
  await assertMobile('remote paste completion');
  console.log('PASS remote deployment signs in by pasting the callback URL and fails closed on a wrong state');

  // The saved registration is signed out and exactly one other account is ready.
  await evaluate(`accountNames = ['ready@example.com', 'paste@example.com'];
    accountDetails = accountDetails.filter(entry => accountNames.includes(entry.account));
    Object.assign(accountDetails.find(entry => entry.account === 'ready@example.com'),
      { signedOut: true, needsReauthentication: true, planEnabled: false });
    mountEditor('unavailable')`);
  await waitFor(`document.body.textContent.includes('Saved account: ready@example.com')`);
  await evaluate(`setInput('#sp-name', 'Renamed')`);
  await settle();
  assert.equal(await evaluate(`document.querySelector('#sp-account').value`), '', 'no implicit account switch');
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Save')`), false);
  await assertMobile('unavailable saved account');

  // Provider list health never calls the model endpoint for a legacy row.
  const modelRequestCount = await evaluate(`requests.filter(r => r.url.startsWith('/api/ai/models/live?')).length`);
  await evaluate(`accountNames = ['legacy@example.com']; accountDetails = [{ account: 'legacy@example.com', version: 1, status: 'legacy', planEnabled: false, needsReauthentication: true }]; mountList()`);
  await waitFor(`document.body.textContent.includes('Reauthentication required')`);
  assert.equal(await evaluate(`requests.filter(r => r.url.startsWith('/api/ai/models/live?')).length`), modelRequestCount, 'legacy row adds no model request');
  await assertMobile('provider list legacy status');
  assert.deepEqual(await evaluate('errors'), []);
  console.log('PASS provider list preserves and labels legacy account without testing it as usable');
} finally {
  if (cdp) cdp.close();
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise(resolve => chrome.once('exit', resolve));
    chrome.kill(); await exited;
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
