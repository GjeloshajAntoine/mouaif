'use strict';

// Drive /api/mcp/* over in-memory HTTP connections (as in src/share.js).
// No CLI supervisor, listening port or persistent project is needed.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { duplexPair } = require('node:stream');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-mcp-http-'));
const PROJECT_DIR = fs.mkdtempSync(path.join(TMP, 'project-'));
process.env.MOUAIF_HOME = path.join(TMP, 'home');
const { createServer, chats, settings } = require('../src/index.js');
const mcp = require('../src/mcp.js');
const authz = require('../src/tools/authorization.js');
const server = createServer(0);

function fetchJson(method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const [clientEnd, serverEnd] = duplexPair();
    server.emit('connection', serverEnd);
    const headers = { connection: 'close' };
    if (data) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': data.length });
    const req = http.request(url, { createConnection: () => clientEnd, method, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => buf += c);
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(buf || '{}'); } catch { parsed = buf; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function approvedCall(body) {
  const endpoint = 'http://localhost/api/mcp/call';
  const prompt = await fetchJson('POST', endpoint, body);
  check('call requires approval: ' + body.callId, prompt.status === 409 && prompt.body.code === 'EAUTH_REQUIRED');
  authz.recordDecision(PROJECT_DIR, body.chatId, body.callId, 'allow-once');
  return fetchJson('POST', endpoint, body);
}

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')); }
}

async function main() {
  try {
    const base = 'http://localhost';
    const qp = 'projectDir=' + encodeURIComponent(PROJECT_DIR);
    const srv = path.join(__dirname, 'test-mcp-server.js');

    // 1) List (empty)
    let r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('GET /api/mcp/servers empty', r.status === 200 && Array.isArray(r.body.servers) && r.body.servers.length === 0, JSON.stringify(r));

    // 2) Add
    r = await fetchJson('POST', `${base}/api/mcp/servers`, {
      projectDir: PROJECT_DIR, name: 'Test', command: process.execPath,
      args: [srv]
    });
    check('POST /api/mcp/servers adds', r.status === 201 && r.body.server && r.body.server.id, JSON.stringify(r).slice(0, 200));
    const id = r.body.server && r.body.server.id;

    // 3) List (one)
    r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('GET /api/mcp/servers one', r.status === 200 && r.body.servers.length === 1);

    // 4) Start
    r = await fetchJson('POST', `${base}/api/mcp/servers/${encodeURIComponent(id)}/start`, { projectDir: PROJECT_DIR });
    check('POST /start ready', r.status === 200 && r.body.server && r.body.server.status === 'ready', 'status=' + (r.body.server && r.body.server.status));
    check('POST /start discovered tools', r.body.server && Array.isArray(r.body.server.tools) && r.body.server.tools.length === 2);

    // 5) List (ready)
    r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('GET /api/mcp/servers ready', r.body.servers[0].status === 'ready');

    // 6) Exercise the direct-call approval and retry flow.
    const chat = chats.createChat(PROJECT_DIR, { title: 'MCP smoke test' });
    const call = { projectDir: PROJECT_DIR, serverId: id, toolName: 'add', args: { a: 7, b: 35 }, chatId: chat.id };
    r = await approvedCall({ ...call, callId: 'initial' });
    check('POST /api/mcp/call ok', r.status === 200 && r.body.ok === true && r.body.content[0].text === '42', JSON.stringify(r.body));

    // A retry allowance covers the exact arguments shown on its card. Changed
    // args prompt again, without running or consuming the original allowance.
    const boundCall = { ...call, callId: 'argument-bound' };
    r = await fetchJson('POST', `${base}/api/mcp/call`, boundCall);
    check('MCP retry binding initially asks', r.status === 409 && r.body.code === 'EAUTH_REQUIRED');
    let pending = authz.listPending(PROJECT_DIR, chat.id).find(p => p.callId === boundCall.callId);
    check('MCP approval details include actual args', !!pending && pending.args && pending.args.a === 7 && pending.args.b === 35
    && pending.details && pending.details.args && pending.details.args.a === 7 && pending.details.args.b === 35,
    JSON.stringify(pending));
    authz.recordDecision(PROJECT_DIR, chat.id, boundCall.callId, 'allow-once');
    const changedCall = { ...boundCall, args: { a: 100, b: 23 } };
    r = await fetchJson('POST', `${base}/api/mcp/call`, changedCall);
    check('changed MCP args prompt instead of executing', r.status === 409 && r.body.code === 'EAUTH_REQUIRED', JSON.stringify(r));
    pending = authz.listPending(PROJECT_DIR, chat.id).find(p => p.callId === boundCall.callId);
    check('changed MCP prompt describes changed args', !!pending && pending.args.a === 100 && pending.args.b === 23
    && pending.details.args.a === 100 && pending.details.args.b === 23, JSON.stringify(pending));
    authz.cancelSession(PROJECT_DIR, chat.id);
    r = await fetchJson('POST', `${base}/api/mcp/call`, { ...boundCall, args: { b: 35, a: 7 } });
    check('key-reordered original MCP retry executes once', r.status === 200 && r.body.ok === true && r.body.content[0].text === '42', JSON.stringify(r));
    r = await fetchJson('POST', `${base}/api/mcp/call`, boundCall);
    check('matching MCP retry grant is single-use', r.status === 409 && r.body.code === 'EAUTH_REQUIRED', JSON.stringify(r));
    authz.cancelSession(PROJECT_DIR, chat.id);

    // 7) Force refresh tools
    r = await fetchJson('GET', `${base}/api/mcp/servers/${encodeURIComponent(id)}/tools?${qp}`);
    check('GET /tools forces re-discovery', r.status === 200 && r.body.tools.length === 2);

    // 8) Stop
    r = await fetchJson('POST', `${base}/api/mcp/servers/${encodeURIComponent(id)}/stop`, { projectDir: PROJECT_DIR });
    check('POST /stop ok', r.status === 200 && r.body.ok === true);

    // 9) After stop, list shows stopped
    r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('GET /api/mcp/servers stopped', r.body.servers[0].status === 'stopped');

    // 9b) Listing uses cached tools, without restarting the server.
    r = await fetchJson('GET', `${base}/api/tools/list?${qp}`);
    const cached = (r.body.tools || []).filter(t => t.kind === 'mcp' && t.serverId === id);
    check('tools/list keeps both cached tools', r.status === 200 && cached.length === 2);
    r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('tools/list leaves the server stopped', r.body.servers[0].status === 'stopped');

    // 9c) Only the next authorized call starts the server again.
    r = await approvedCall({ ...call, callId: 'after-stop' });
    check('on-demand call succeeds', r.status === 200 && r.body.ok && r.body.content[0].text === '42');
    r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('GET /api/mcp/servers ready after auto-start', r.body.servers[0].status === 'ready');

    // 10) PATCH rename
    r = await fetchJson('PATCH', `${base}/api/mcp/servers/${encodeURIComponent(id)}`, {
      projectDir: PROJECT_DIR, name: 'Renamed'
    });
    check('PATCH renames', r.status === 200 && r.body.server && r.body.server.name === 'Renamed');

    // 11) DELETE
    r = await fetchJson('DELETE', `${base}/api/mcp/servers/${encodeURIComponent(id)}?${qp}`);
    check('DELETE removes', r.status === 200 && r.body.ok === true);

    // 12) DELETE again -> 404
    r = await fetchJson('DELETE', `${base}/api/mcp/servers/${encodeURIComponent(id)}?${qp}`);
    check('DELETE missing -> 404', r.status === 404);

    // 13) GET /api/mcp/servers after delete -> empty
    r = await fetchJson('GET', `${base}/api/mcp/servers?${qp}`);
    check('GET /api/mcp/servers empty after delete', r.status === 200 && r.body.servers.length === 0);

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed > 0 ? 1 : 0;
  } finally {
    await mcp.stopAll();
    server.close();
    settings.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

main();
