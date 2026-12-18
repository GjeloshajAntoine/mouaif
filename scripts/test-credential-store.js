'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-credentials-'));
process.env.MOUAIF_HOME = home;
const legacy = new Map();
let legacyReads = 0;
const keyringPath = require.resolve('@napi-rs/keyring');
require.cache[keyringPath] = { id: keyringPath, filename: keyringPath, loaded: true, exports: {
  Entry: class {
    constructor(service, account) { this.key = service + '/' + account; }
    getPassword() {
    legacyReads++;
    if (!legacy.has(this.key)) throw new Error('KeyRevoked');
    const value = legacy.get(this.key);
    return typeof value === 'function' ? value() : value;
    }
    setPassword() { throw new Error('new credentials must not use the keychain'); }
    deletePassword() { throw new Error('legacy credentials must be preserved'); }
  }
} };
const settings = require('../src/settings.js');
const store = require('../src/credentialStore.js');
const auth = require('../src/auth.js');
const oauth = require('../src/oauth-mcp.js');

(async () => {
  try {
    await auth.setToken('codex', 'account', 'DB_TOKEN');
    assert.equal(legacyReads, 0, 'new sign-in needs no keychain');
    assert.equal(auth.getToken('codex', 'account'), 'DB_TOKEN');
    assert.equal(auth.getToken('anthropic', 'account'), null, 'provider namespaces remain isolated');
    assert.deepEqual(auth.listAccounts().codex, ['account']);
    assert.ok(!JSON.stringify(settings.getApp()).includes('DB_TOKEN'), 'tokens are not in settings JSON');
    const rawToken = settings.getDb().prepare('SELECT value, typeof(value) AS kind FROM credentials WHERE service = ? AND account = ?').get('mouaif/codex', 'account');
    assert.equal(rawToken.kind, 'blob');
    assert.ok(Buffer.isBuffer(rawToken.value) && !rawToken.value.includes('DB_TOKEN'), 'token is encrypted at rest');
    const keyPath = path.join(home, 'credentials.key');
    assert.equal(fs.statSync(keyPath).size, 32);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    const firstCiphertext = Buffer.from(rawToken.value);
    await auth.setToken('codex', 'account', 'DB_TOKEN');
    const secondCiphertext = settings.getDb().prepare('SELECT value FROM credentials WHERE service = ? AND account = ?').get('mouaif/codex', 'account').value;
    assert.ok(!firstCiphertext.equals(secondCiphertext), 'each write uses a fresh nonce');
    assert.equal(store.read('mouaif/mcp-oauth', 'account'), null, 'MCP namespace remains isolated');
    const context = { scope: 'app', entry: { id: 'server', url: 'https://example.com/mcp', oauth: { enabled: true } } };
    oauth.setSecret(context, 'MCP_SECRET');
    assert.equal(oauth.hasSecret(context), true);
    assert.ok(!JSON.stringify(settings.getApp()).includes('MCP_SECRET'));
    settings.close();
    assert.equal(auth.getToken('codex', 'account'), 'DB_TOKEN', 'survives connection reopen');
    const child = spawnSync(process.execPath, ['-e', `const auth=require('./src/auth.js'); if(auth.getToken('codex','account')!=='DB_TOKEN')process.exit(1); require('./src/settings.js').close();`], { cwd: path.join(__dirname, '..'), env: process.env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    settings.close();
    const Database = require('better-sqlite3');
    const legacyDb = new Database(path.join(home, 'store.sqlite'));
    legacyDb.prepare('INSERT INTO credentials (service, account, value) VALUES (?, ?, ?)')
    .run('mouaif/openrouter', 'plaintext-row', 'LEGACY_DB_TOKEN');
    legacyDb.close();
    assert.equal(store.read('mouaif/openrouter', 'plaintext-row'), 'LEGACY_DB_TOKEN', 'legacy DB row migrates on open');
    const migrated = settings.getDb().prepare('SELECT value, typeof(value) AS kind FROM credentials WHERE service = ? AND account = ?').get('mouaif/openrouter', 'plaintext-row');
    assert.equal(migrated.kind, 'blob');
    assert.ok(!migrated.value.includes('LEGACY_DB_TOKEN'));
    settings.getDb().prepare('INSERT INTO credentials (service, account, value) VALUES (?, ?, ?)')
    .run('mouaif/openrouter', 'late-plaintext', 'LATE_PLAINTEXT');
    assert.throws(() => store.read('mouaif/openrouter', 'late-plaintext'), { code: 'ECREDENTIALS' }, 'post-start plaintext is never served');
    settings.getDb().prepare('DELETE FROM credentials WHERE service = ? AND account = ?').run('mouaif/openrouter', 'late-plaintext');
    for (const suffix of ['', '-wal', '-shm']) {
      const file = path.join(home, 'store.sqlite' + suffix);
      if (process.platform !== 'win32' && fs.existsSync(file)) assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'owner-only DB ' + suffix);
    }
    legacy.set('mouaif/anthropic/legacy', 'LEGACY_TOKEN');
    settings.setApp({ authAccounts: { anthropic: ['legacy'] } });
    assert.equal(auth.getToken('anthropic', 'legacy'), 'LEGACY_TOKEN', 'copy-on-read migration');
    assert.equal(legacy.get('mouaif/anthropic/legacy'), 'LEGACY_TOKEN', 'legacy entry preserved');
    const reads = legacyReads;
    assert.equal(auth.getToken('anthropic', 'legacy'), 'LEGACY_TOKEN');
    assert.equal(legacyReads, reads, 'DB takes precedence after migration');
    assert.equal(auth.deleteToken('anthropic', 'legacy').deleted, true);
    assert.equal(auth.getToken('anthropic', 'legacy'), null, 'sign-out cannot resurrect legacy token');
    assert.deepEqual(auth.listAccounts().anthropic, []);
    assert.equal(auth.deleteToken('anthropic', 'legacy').deleted, false, 'sign-out is idempotent');
    await auth.setToken('anthropic', 'legacy', 'NEW_TOKEN');
    assert.equal(auth.getToken('anthropic', 'legacy'), 'NEW_TOKEN', 'sign-in replaces tombstone');
    legacy.set('mouaif/mcp-oauth/' + oauth.secretKey(context), JSON.stringify({ secret: 'OLD_MCP_SECRET' }));
    oauth.setSecret(context, null);
    assert.equal(oauth.hasSecret(context), false, 'cleared MCP secret stays cleared');
    legacy.set('mouaif/codex/race', () => {
    store.remove('mouaif/codex', 'race');
    return 'STALE_TOKEN';
    });
    assert.equal(store.read('mouaif/codex', 'race'), null, 'concurrent sign-out wins over legacy migration');
    const originalSetApp = settings.setApp;
    settings.setApp = () => { throw new Error('simulated index failure'); };
    await assert.rejects(auth.setToken('codex', 'rollback', 'NOT_COMMITTED'));
    settings.setApp = originalSetApp;
    assert.equal(store.accounts('mouaif/codex').includes('rollback'), false, 'credential/index write is atomic');
    assert.equal(await auth.setToken('codex', 'absent-cas', 'FIRST', 'unexpected'), false, 'CAS refuses an unexpected existing value');
    assert.equal(store.read('mouaif/codex', 'absent-cas'), null);
    assert.equal((await auth.setToken('codex', 'absent-cas', 'FIRST', null)).account, 'absent-cas', 'explicit null CAS permits first write');
    assert.equal(await auth.setToken('codex', 'absent-cas', 'SECOND', null), false, 'explicit null CAS refuses an existing row');
    assert.equal(store.read('mouaif/codex', 'absent-cas'), 'FIRST');
    const chatgptCredentials = require('../src/chatgptCredentials.js');
    const registration = {
    version: 2, clientId: 'oaiapp_rollback', hostId: 'urn:uuid:123e4567-e89b-42d3-a456-426614174000',
    account: 'rollback-metadata', accountId: 'subject-rollback', accessToken: 'secret',
    refreshToken: null, expiresAt: Date.now() + 3600000, scope: 'openid'
    };
    settings.setApp = () => { throw new Error('simulated registration failure'); };
    await assert.rejects(chatgptCredentials.saveCredentialAndRegistration(registration, JSON.stringify(registration), null));
    settings.setApp = originalSetApp;
    assert.equal(store.read('mouaif/codex', 'rollback-metadata'), null, 'registration failure rolls back credential');
    assert.equal(store.accounts('mouaif/codex').includes('rollback-metadata'), false, 'registration failure rolls back account index');
    assert.equal(settings.getApp().codexRegistrations?.['rollback-metadata'], undefined, 'registration failure leaves no metadata');
    assert.throws(() => store.write('mouaif/codex', 'bad', {}), { code: 'ECREDENTIALS' });

    // Ciphertext is bound to its record and authenticated before use.
    const original = settings.getDb().prepare('SELECT value FROM credentials WHERE service = ? AND account = ?').get('mouaif/codex', 'account').value;
    const tampered = Buffer.from(original);
    tampered[tampered.length - 1] ^= 1;
    settings.getDb().prepare('UPDATE credentials SET value = ? WHERE service = ? AND account = ?').run(tampered, 'mouaif/codex', 'account');
    settings.close();
    assert.throws(() => store.read('mouaif/codex', 'account'), { code: 'ECREDENTIALS' });
    settings.close();
    const repairDb = new Database(path.join(home, 'store.sqlite'));
    repairDb.prepare('UPDATE credentials SET value = ? WHERE service = ? AND account = ?').run(original, 'mouaif/codex', 'account');
    repairDb.close();
    assert.equal(store.read('mouaif/codex', 'account'), 'DB_TOKEN');
    settings.close();
    const swapDb = new Database(path.join(home, 'store.sqlite'));
    swapDb.prepare('UPDATE credentials SET account = ? WHERE service = ? AND account = ?').run('swapped', 'mouaif/codex', 'account');
    swapDb.close();
    assert.throws(() => store.read('mouaif/codex', 'swapped'), { code: 'ECREDENTIALS' });

    // A DB-only restore or wrong key must fail without creating a new key.
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-credentials-restore-'));
    try {
    settings.close();
    fs.copyFileSync(path.join(home, 'store.sqlite'), path.join(isolated, 'store.sqlite'));
    const script = `process.env.MOUAIF_HOME=${JSON.stringify(isolated)};const s=require('./src/settings.js');try{s.getDb();process.exit(2)}catch(e){if(e.code!=='ECREDENTIALS')throw e}finally{s.close()}`;
    const restored = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, MOUAIF_HOME: isolated }, encoding: 'utf8' });
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(fs.existsSync(path.join(isolated, 'credentials.key')), false, 'missing key is not replaced');
    fs.copyFileSync(keyPath, path.join(isolated, 'credentials.key'));
    fs.writeFileSync(path.join(isolated, 'credentials.key'), crypto.randomBytes(32));
    const wrong = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, MOUAIF_HOME: isolated }, encoding: 'utf8' });
    assert.equal(wrong.status, 0, wrong.stderr);
    } finally { fs.rmSync(isolated, { recursive: true, force: true }); }
    // Simultaneous first open must publish one complete key, never expose a
    // partial file or let a loser overwrite the winner.
    const concurrent = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-credentials-concurrent-'));
    const children = [];
    try {
    const childSource = `const s=require('./src/settings.js');const store=require('./src/credentialStore.js');store.write('mouaif/openrouter','shared','SHARED_TOKEN');if(store.read('mouaif/openrouter','shared')!=='SHARED_TOKEN')process.exit(3);s.close();`;
    for (let i = 0; i < 4; i++) {
      children.push(new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', childSource], { cwd: path.join(__dirname, '..'), env: { ...process.env, MOUAIF_HOME: concurrent }, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('Concurrent open failed (' + code + '): ' + stderr)));
      }));
    }
    await Promise.all(children);
    assert.equal(fs.statSync(path.join(concurrent, 'credentials.key')).size, 32);
    assert.deepEqual(fs.readdirSync(concurrent).filter(name => name.endsWith('.tmp')), []);
    } finally {
    settings.close();
    fs.rmSync(concurrent, { recursive: true, force: true });
    }
    console.log('PASS app DB credentials: encryption, fresh nonces, atomic migration/key creation, plaintext rejection, tamper/wrong-key failures, restart persistence, permissions, namespace isolation, keychain import, tombstones, atomic index, secret-free settings');
  } finally {
    settings.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
