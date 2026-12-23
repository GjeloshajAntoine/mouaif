// The browser's list of shared projects decides where a project's calls go
// (frontend/src/api.js → loadShareState). A failed refresh must not lose it.
import assert from 'node:assert/strict';

let answer;
const jsonOf = (status, body) => ({ status, ok: status === 200, json: async () => body });
globalThis.window = { fetch: async () => answer(), addEventListener() {} };
answer = () => jsonOf(200, { enabled: true, incoming: [{ id: 'share-one', status: 'active', projectDir: '/p' }], outgoing: [], addresses: [] });
const { loadShareState, shareUrl, shareState, whenSharesReady } = await import('../frontend/src/api.js');
await whenSharesReady();
const url = '/api/chats?projectDir=%2Fp';
const routed = '/s/share-one' + url;
assert.equal(shareUrl(url), routed);

for (const [what, reply] of [['offline', () => { throw new TypeError('Failed to fetch'); }], ['a failing server', () => jsonOf(502, null)]]) {
  answer = reply;
  await loadShareState();
  assert.equal(shareUrl(url), routed, what);
  assert.equal(shareState.value.incoming.length, 1, what);
}
console.log('  ok   - a refresh that fails keeps the shared projects');

let release;
answer = () => new Promise((resolve) => { release = () => resolve(jsonOf(200, { enabled: true, incoming: [] })); });
const slow = loadShareState();
answer = () => jsonOf(200, { enabled: true, incoming: [{ id: 'share-two', status: 'active', projectDir: '/p' }] });
await loadShareState();
release();
await slow;
assert.equal(shareUrl(url), '/s/share-two' + url);
console.log('  ok   - an older answer does not replace a newer one');

answer = () => jsonOf(401, null);
await loadShareState();
assert.equal(shareUrl(url), url);
console.log('  ok   - signing out clears them');
