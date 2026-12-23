'use strict';

// The connection between two mouaifs over time (docs/features/share-project.md):
// a second invitation, a share limited or stopped during a turn, a project left
// while the other machine is off, an invitation nobody accepted. Two mouaifs in
// one process, as in test-share-e2e.js, linked by invitations over WebRTC.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

// The provider's second connection of its type: its id is not its type.
const PROVIDER = 'openai-compatible-2';

(isMainThread ? sharingMachine() : addingMouaif()).then(() => { if (isMainThread) process.exit(0); },
  (e) => { console.error(e); process.exit(1); });

async function addingMouaif() {
  const settings = require('../src/settings.js');
  const { createServer } = require('../src/index.js');
  let held = null;
  const provider = http.createServer((req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":[{"id":"mock"}]}'); }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const { messages } = JSON.parse(raw);
      const last = messages[messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const write = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
      const finish = (step) => {
        if (step.tool) write({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }, finish_reason: 'tool_calls' }] });
        else write({ choices: [{ index: 0, delta: { content: step.text }, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      };
      if (last.role === 'user' && /hold/.test(JSON.stringify(last.content))) {
        write({ choices: [{ index: 0, delta: { content: 'partial ' } }] });
        held = finish;
        res.on('close', () => { if (!res.writableEnded) parentPort.postMessage({ type: 'cut' }); });
        parentPort.postMessage({ type: 'held' });
      } else finish({ text: 'answered' });
    });
  });
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const connection = { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:' + provider.address().port, apiKey: 'sk-adder' };
  settings.setApp({ providers: [{ ...connection, id: 'openai-compatible', baseUrl: 'http://127.0.0.1:1' }, { ...connection, id: PROVIDER }],
    models: [{ id: 'mock', provider: PROVIDER }] });
  const server = createServer(0, {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  parentPort.on('message', (step) => held(step));
  parentPort.postMessage({ type: 'ready', port: server.address().port });
}

async function sharingMachine() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-share-links-'));
  Object.assign(process.env, { MOUAIF_HOME: path.join(tmp, 'sharer'), MOUAIF_MACHINE_NAME: 'sharer', MOUAIF_ALLOW_ANY_ROOT: '1' });
  const settings = require('../src/settings.js');
  const share = require('../src/share.js');
  const store = require('../src/share-store.js');
  const projects = require('../src/projects.js');
  const { createServer } = require('../src/index.js');
  const broker = require('../src/share-signal').start({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => broker.once('listening', r));
  process.env.MOUAIF_SHARE_SIGNAL = 'ws://127.0.0.1:' + broker.address().port;

  const ok = (name) => console.log('  ok   - ' + name);
  const dirs = ['one', 'two', 'three'].map((n) => path.join(tmp, n));
  for (const dir of dirs) { fs.mkdirSync(dir); projects.registerProject(dir); }
  settings.setProject(dirs[0], { tools: { shell: { mode: 'allow' } } });

  const start = async () => { const s = createServer(0, {}); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s; };
  let sharer = await start();
  const worker = new Worker(__filename, { env: { ...process.env, MOUAIF_HOME: path.join(tmp, 'adder'), MOUAIF_MACHINE_NAME: 'adder' } });
  const seen = { held: 0, cut: 0 };
  const port = await new Promise((resolve) => worker.on('message', (m) => { if (m.type === 'ready') resolve(m.port); else seen[m.type]++; }));
  const A = () => 'http://127.0.0.1:' + sharer.address().port;
  const B = 'http://127.0.0.1:' + port;
  const call = async (origin, method, url, body) => {
    const r = await fetch(origin + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* SSE */ }
    return { status: r.status, body: json, text };
  };
  const waitFor = async (what, fn, ms = 8000) => {
    for (const end = Date.now() + ms; ;) {
      if (await fn()) return;
      if (Date.now() > end) throw new Error('timed out waiting for ' + what);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const invite = async (projectDir, access) => {
    const made = await call(A(), 'POST', '/api/share/invite', { projectDir, access });
    assert.equal(made.status, 200, made.text);
    const joined = await call(B, 'POST', '/api/share/join', { number: made.body.number });
    assert.equal(joined.status, 200, joined.text);
    return { number: made.body.number, id: joined.body.shareId, code: joined.body.code };
  };
  const add = async (projectDir, access) => {
    const { id, code } = await invite(projectDir, access);
    const r = await call(B, 'POST', '/api/share/shares/' + id + '/accept', code ? { code } : {});
    assert.equal(r.status, 200, r.text);
    return id;
  };
  const say = async (id, projectDir, content) => {
    const chat = await call(B, 'POST', '/s/' + id + '/api/chats', { projectDir });
    assert.equal(chat.status, 201, chat.text);
    return call(B, 'POST', '/s/' + id + '/api/chats/' + chat.body.chat.id + '/messages/stream', { projectDir, modelId: 'mock', providerId: PROVIDER, content });
  };
  const hold = async (id, projectDir) => {
    const before = seen.held;
    const answer = say(id, projectDir, 'hold').catch((e) => ({ text: 'cut: ' + e.message }));
    await waitFor('the provider call', () => seen.held > before);
    return { answer }; // boxed, so that awaiting hold() does not wait for the turn
  };

  try {
    const one = await add(dirs[0], 'full');
    const first = await say(one, dirs[0], 'hello');
    assert.match(first.text, /answered/, first.text);
    ok('a second connection of a provider answers a shared chat');

    const running = await hold(one, dirs[0]);
    const oldConn = [...share._state.conns.values()][0];
    const two = await add(dirs[1], 'files');
    assert.notEqual([...share._state.conns.values()][0], oldConn);
    worker.postMessage({ text: 'finished' });
    const survived = await running.answer;
    assert.match(survived.text, /finished/, survived.text);
    assert.match(survived.text, /event: done/);
    await waitFor('the replaced connection to close', () => oldConn.ws.readyState === 3);
    assert.equal((await call(B, 'GET', '/s/' + two + '/api/chats?projectDir=' + encodeURIComponent(dirs[1]))).status, 200);
    ok('inviting for another project leaves a running chat alone, then closes the old connection');

    const limited = await hold(one, dirs[0]);
    await call(A(), 'PATCH', '/api/share/shares/' + one, { access: 'files' });
    worker.postMessage({ tool: 'shell', args: { cmd: 'touch ran' } });
    const refused = await limited.answer;
    assert.match(refused.text, /answered/, refused.text);
    assert.equal(fs.existsSync(path.join(dirs[0], 'ran')), false, 'the shell did not run');
    ok('a share limited to files during a turn takes the shell away from that turn');

    const stopping = await hold(one, dirs[0]);
    await call(A(), 'DELETE', '/api/share/shares/' + one);
    await waitFor('the provider call to be cancelled', () => seen.cut === 1);
    await stopping.answer;
    assert.equal(share._state.conns.size, 1, 'the other project keeps the connection');
    ok('stopping one share ends its running turn, and only its own');

    share.detach(sharer);
    await new Promise((r) => { sharer.closeAllConnections(); sharer.close(r); });
    await waitFor('the adding side to go offline', async () => (await call(B, 'GET', '/api/share/state')).body.incoming.every((s) => !s.online));
    await call(B, 'DELETE', '/api/share/shares/' + two);
    assert.equal(store.getShare(two).status, 'active');
    sharer = await start();
    await waitFor('the sharing machine to hear of it', () => !store.getShare(two), 25000);
    await waitFor('the connection to stop', () => share._state.conns.size === 0 && share._state.dialers.size === 0);
    ok('a project left while the sharing machine was off is removed there when it is back');

    const paired = await invite(dirs[1], 'files');
    const retried = await invite(dirs[1], 'full');
    assert.equal(retried.id, paired.id);
    assert.equal(store.getShare(retried.id).access, 'full');
    await call(A(), 'DELETE', '/api/share/shares/' + retried.id);
    ok('a project offered but not accepted can be offered again');

    // As if these two had never paired.
    for (const p of store.listPeers('out')) store.deletePeer(p.id);
    const unanswered = await invite(dirs[2], 'files');
    for (const p of store.listPeers('out')) store.updatePeer(p.id, { paired: false });
    await worker.terminate();
    for (const conn of share._state.conns.values()) conn.ws.terminate();
    await waitFor('the link to drop', () => share._state.conns.size === 0);
    await call(A(), 'POST', '/api/share/cancel', { number: unanswered.number });
    assert.equal(store.getShare(unanswered.id), null);
    assert.equal(share._state.dialers.size, 0, 'nothing keeps waiting for it');
    ok('withdrawing an invitation after the other side vanished leaves nothing waiting');
    console.log('share links: all checks passed');
  } finally {
    await worker.terminate();
    share.detach(sharer);
    broker.close();
    sharer.closeAllConnections();
    await new Promise((r) => sharer.close(r));
    settings.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
