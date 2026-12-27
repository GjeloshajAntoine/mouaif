'use strict';

// Exercise the shared importer against a disposable store, including the
// command-line exit status and the REST handler without a listening server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-chat-import-'));
process.env.MOUAIF_HOME = path.join(root, 'home');
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
const settings = require('../src/settings.js');
const projects = require('../src/projects.js');
const db = require('../src/chatdb.js');
const { handleChats } = require('../src/server-handlers-chats.js');
const id = 'abcde123';
const cost = { total: 4, known: true, knownCount: 1 };
const first = { role: 'user', content: 'first' };
const answer = { role: 'assistant', content: 'second', cost };
const file = dir => path.join(dir, `.mouaif.messages.${id}.json`);
function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  fs.writeFileSync(path.join(dir, '.mouaif.json'), JSON.stringify({ chats: [{ id, totalCost: cost }] }));
  return dir;
}
function write(dir, messages) { fs.writeFileSync(file(dir), JSON.stringify({ messages })); }
function cli(dir, ...args) {
  return spawnSync(process.execPath, [path.join(__dirname, '../bin/mouaif.js'), 'import-chats', dir, ...args], { encoding: 'utf8' });
}
async function post(projectDir) {
  const req = Readable.from([Buffer.from(JSON.stringify({ projectDir, skipExisting: true }))]);
  req.method = 'POST';
  req.headers = {};
  let body;
  await handleChats(req, { writeHead(status) { assert.equal(status, 200); }, end(data) { body = JSON.parse(data); } }, { pathname: '/api/chats/import' });
  return body;
}

async function main() {
  settings.runMigrations();
  for (const count of [-1, 0, 1, 2]) for (const skipExisting of [false, true]) {
    for (const input of ['valid', 'malformed', 'missing', 'mixed']) {
      const dir = fixture();
      if (count >= 0) db.createChat(dir, { id, title: 'Leave alone' });
      if (count > 0) db.replaceMessages(dir, id, [first, answer].slice(0, count).map(m => ({ ...m, ts: 'original' })));
      if (input === 'valid') write(dir, [first, answer]);
      if (input === 'mixed') write(dir, [first, { ...answer, content: 3 }]);
      if (input === 'malformed') fs.writeFileSync(file(dir), '{');
      const info = JSON.stringify({ count, skipExisting, input });
      const r = db.importFromJson(dir, { skipExisting });
      const error = input === 'mixed' || input === 'malformed' || (count >= 0 && !skipExisting);
      const initial = Math.max(0, count);
      const added = !error && input === 'valid' ? 2 - initial : 0;
      assert.equal(r.errors.length, Number(error), info);
      assert.equal(r.chats, Number(!error && count < 0), info);
      assert.equal(r.messages, added, info);
      assert.equal(r.skipped, Number(!error && count >= 0 && !added), info);
      assert.equal(db.getMessageCount(dir, id), initial + added, info);
      assert.equal(!!db.getChat(dir, id), !error || count >= 0, info);
      if (count >= 0) assert.equal(db.getChat(dir, id).title, 'Leave alone');
      if (count > 0) assert.equal(db.listMessages(dir, id)[0].ts, 'original');
    }
  }
  const dir = fixture();
  projects.registerProject(dir);
  write(dir, [first, null]);
  const failed = cli(dir);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Invalid message 2/);
  assert.equal(db.getChat(dir, id), null);
  write(dir, [first, answer]);
  const retry = cli(dir);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(projects.listProjects().find(p => p.path === dir).totalCost.total, 4);
  assert.equal(db.getChat(dir, id).totalCost.total, 4);
  assert.match(cli(dir, '--skip-existing').stdout, /0 chats, 0 messages imported; 1 chats skipped/);
  assert.equal(cli(dir).status, 1);
  write(dir, [{ ...first, content: 'different' }, answer, first]);
  assert.equal((await post(dir)).ok, false);
  assert.equal(db.getMessageCount(dir, id), 2);
  write(dir, [first, answer, first]);
  assert.deepEqual((await post(dir)).imported, { chats: 0, messages: 1, skipped: 0, errors: [] });

  const rollback = fixture();
  write(rollback, [first, answer]);
  settings.getDb().exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON message_store
    WHEN NEW.seq = 1 BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  assert.match(db.importFromJson(rollback).errors[0], /write failed/);
  assert.equal(db.getChat(rollback, id), null);
  assert.equal(db.getMessageCount(rollback, id), 0);
  console.log('PASS 32 chat import combinations, CLI, project totals, REST prefix recovery and rollback');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  settings.close();
  fs.rmSync(root, { recursive: true, force: true });
});
