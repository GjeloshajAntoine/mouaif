'use strict';

// Real registry, project files and tool cache; only the transport is a fixture.
// Run: node scripts/test-mcp-import-scope.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-mcp-import-'));
process.env.MOUAIF_HOME = path.join(tmp, 'home');
const mcp = require('../src/mcp.js');
const settings = require('../src/settings.js');
const content = require('../src/content/service.js');
const stores = require('../src/content/stores/index.js');
const command = path.join(tmp, 'not-an-executable');
const project = () => fs.mkdtempSync(path.join(tmp, 'project-'));

function checkWrites() {
  const dir = project();
  const file = mcp.getMcpPath(dir);
  const original = { servers: { old: { command } }, authorization: { mode: 'ask' }, inputs: [] };
  const bytes = JSON.stringify(original, null, 2) + '\n';
  fs.writeFileSync(file, bytes);
  const refused = { code: 'EBADINPUT', message: /servers.*array/i };
  const next = { name: 'Next', command };
  assert.throws(() => mcp.addServer(dir, next), refused);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  // The write hook must protect the current document even if the caller
  // already prepared a replacement list from an earlier read.
  assert.throws(() => content.writeType({ type: 'projectMcpServers', scope: 'project',
    projectDir: dir, via: 'route', value: [next] }), refused);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);

  const dbDir = project();
  settings.setDbBacked(dbDir, true);
  const db = stores.storeFor('mcp', 'project', dbDir);
  db.write(original);
  assert.throws(() => mcp.addServer(dbDir, next), refused);
  assert.deepEqual(db.read(), original);
  assert.equal(fs.existsSync(mcp.getMcpPath(dbDir)), false);

  const app = stores.storeFor('mcp', 'app');
  app.write(original);
  assert.throws(() => mcp.addServer(null, { ...next, scope: 'app' }), refused);
  assert.deepEqual(app.read(), original);
  app.write({});

  const old = { id: 'old', name: 'Old', command };
  fs.writeFileSync(file, JSON.stringify({ ...original, servers: [old] }));
  const added = mcp.addServer(dir, next);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved, { ...original, servers: [old, saved.servers[1]] });
  assert.equal(saved.servers[1].id, added.id);
  console.log('PASS  unsupported maps left intact; supported list appended without losing other keys');
}

// Register the exact contexts and IDs that startSession would track, without
// starting a process or connecting to a server. All sessions expose the same
// tool so a wrong dispatch would succeed and return the wrong marker.
function ready(dir, entry, marker) {
  const context = dir || 'app';
  mcp._sessions.set(context + '::' + entry.id, {
    entry, status: 'ready', tools: [{ name: 'read', description: marker }],
    client: { async callTool() { return { content: [{ type: 'text', text: marker }] }; } },
    async shutdown() {}
  });
  if (!mcp._byProject.has(context)) mcp._byProject.set(context, new Set());
  mcp._byProject.get(context).add(entry.id);
}

async function checkShadowing() {
  const dir = project();
  const other = project();
  const app = mcp.addServer(null, { scope: 'app', name: 'Shared FS', command });
  const specs = context => mcp.listComposedToolSpecs(context).map(s => [s.serverId, s.description]);
  const call = async context => (await mcp.callTool(context, app.slug, 'read', {})).content[0].text;
  ready(null, app, 'settings');
  ready(dir, app, 'app in project');
  assert.equal(await call(dir), 'app in project');
  assert.deepEqual(specs(other), [[app.id, 'settings']]);

  const local = mcp.addServer(dir, { name: 'Shared-FS', command });
  assert.equal(local.slug, app.slug);
  assert.deepEqual(mcp.listServers(dir).map(s => s.id), [local.id]);
  assert.deepEqual(specs(dir), [], 'no descriptors from either hidden app session');
  settings.setMcpToolCache(dir, local.id, [{ name: 'read', description: 'cached project' }]);
  assert.deepEqual(specs(dir), [[local.id, 'cached project']]);
  const auth = require('../src/tools/authorization.js');
  auth.setAuthorization(dir, { mcp: { servers: { [local.slug]: { mode: 'off' } } } });
  await assert.rejects(call(dir), { code: 'ETOOL_DISABLED' });
  auth.setAuthorization(dir, { mcp: { servers: { [local.slug]: { mode: 'ask' } } } });

  ready(dir, local, 'live project');
  assert.equal(await call(dir), 'live project');
  assert.deepEqual(specs(dir), [[local.id, 'live project']]);
  assert.deepEqual(specs(null), [[app.id, 'settings']]);
  ready(other, app, 'other project');
  assert.equal(await call(other), 'other project');
  assert.equal(mcp.removeServer(dir, local.id), true);
  assert.equal(await call(dir), 'app in project');
  assert.deepEqual(specs(dir), [[app.id, 'app in project']]);

  // A malformed row is skipped during normalization. Its cached tools must
  // not be attributed to the next valid entry with the winning slug.
  const edited = project();
  fs.writeFileSync(mcp.getMcpPath(edited), JSON.stringify({ servers: [
    { id: 'invalid', name: 'No command' },
    { id: 'valid', name: 'Shared FS', command }
  ] }));
  settings.setMcpToolCache(edited, 'invalid', [{ name: 'read', description: 'wrong' }]);
  settings.setMcpToolCache(edited, 'valid', [{ name: 'read', description: 'right' }]);
  assert.deepEqual(specs(edited), [['valid', 'right']]);
  console.log('PASS  calls and live/cached descriptors follow the merged server ID in each context');
}

async function main() {
  try {
    checkWrites();
    await checkShadowing();
  } finally {
    await mcp.stopAll();
    settings.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
