'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-instant-apps-'));
process.env.MOUAIF_HOME = home;
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
const settings = require('../src/settings.js');
const chats = require('../src/chats.js');
const mcp = require('../src/mcp.js');
const apps = require('../src/instant-mcp-apps.js');
const { createServer } = require('../src/index.js');
const projectDir = path.join(home, 'project');
fs.mkdirSync(projectDir);
const server = createServer(0);
let base;
async function post(route, body, headers = {}) {
  const response = await fetch(base + '/api/mcp/apps/' + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ projectDir, ...body }) });
  return { status: response.status, body: await response.json() };
}

(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
    const html = '<!doctype html><html><head><title>Counter</title></head><body><p id="ready">Counter</p></body></html>';
    fs.writeFileSync(path.join(projectDir, 'counter.html'), html);
    const serverCount = mcp.listServers(projectDir).length;
    const imported = await post('import', { name: 'Counter', path: 'counter.html' });
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.name, 'Counter');
    assert.equal(imported.body.path, 'counter.html');
    assert.equal(imported.body.server, undefined, 'import does not register a project MCP server or tool');
    assert.equal(mcp.listServers(projectDir).length, serverCount, 'MCP server list stays untouched');
    assert.equal(settings.getProject(projectDir).mcpApps?.enabled, undefined, 'import does not enable apps');
    const rendered = apps.renderHtml(html, 'html', 'Counter');
    assert.match(rendered, /window\.mouaifAppReady/);
    assert.match(rendered, /id="ready"/);
    assert(rendered.indexOf('window.mouaifApp') < rendered.indexOf('<title>'), 'bridge precedes author modules');
    fs.writeFileSync(path.join(projectDir, 'counter.html'), html.replace('Counter</p>', 'Updated</p>'));
    assert.match(apps.renderHtml(apps.readSource(projectDir, 'counter.html').source, 'html', 'Counter'), /Updated<\/p>/);
    fs.writeFileSync(path.join(projectDir, 'counter.html'), html);

    const sentinel = path.join(home, 'never-execute');
    const source = 'document.querySelector("#app").textContent="JS app";\nconst marker="</script>";';
    const uploaded = await post('import', { name: 'Browser JS', filename: 'browser.js', source });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.server, undefined, 'uploaded import does not register an MCP server');
    assert.equal(fs.readFileSync(path.join(projectDir, uploaded.body.path), 'utf8'), source);
    assert(uploaded.body.path.startsWith(apps.APP_DIR + '/'));
    const jsRendered = apps.renderHtml(source, 'js', 'Browser JS');
    assert.match(jsRendered, /<main id="app">/);
    assert.match(jsRendered, /<\\\/script>/, 'script end in source cannot break out of module');
    assert.equal((jsRendered.match(/<script type="module">/g) || []).length, 2, 'SDK and author scope stay separate');
    const nodeSource = 'require("node:fs").writeFileSync(' + JSON.stringify(sentinel) + ', "unsafe");';
    const nodeImported = await post('import', { name: 'Not Node', filename: 'node.js', source: nodeSource });
    assert.equal(nodeImported.status, 201);
    assert.equal(nodeImported.body.server, undefined);
    assert.equal(fs.existsSync(sentinel), false, 'JS never executes on the server');

    const requested = await post('request', { name: 'Checklist', request: 'A project checklist' });
    assert.equal(requested.status, 201);
    assert.equal(requested.body.url, '#/chat/' + requested.body.chatId + '?projectDir=' + encodeURIComponent(projectDir));
    const chat = chats.getChat(projectDir, requested.body.chatId);
    assert.equal(chat.title, 'Build app: Checklist');
    assert.match(chat.draft, /A project checklist/);
    assert(chat.draft.includes(requested.body.path));
    assert.match(chat.draft, /Do not install dependencies/);
    assert.match(chat.draft, /Keep html\/body backgrounds transparent/);
    assert.match(chat.draft, /show_chat_app/);
    assert.equal(fs.existsSync(path.join(projectDir, requested.body.path)), false, 'request only prepares a draft');
    assert.equal(mcp.listServers(projectDir).length, serverCount, 'request does not register a server');

    for (const body of [{}, { path: 'missing.html', source: html }, { path: 'counter.html', filename: 'wrong.js', source: html },
    { path: '../outside.html' }, { path: '../outside.html', source: html },
    { path: path.join(projectDir, 'counter.html') }, { filename: 'app.ts', source: html },
    { filename: 123, source: html }, { source: html },
    { filename: 'app.html', source: '' }, { filename: 'app.html', source: 'x'.repeat(apps.MAX_SOURCE_BYTES + 1) }]) {
    assert.equal((await post('import', body)).status, 400, JSON.stringify(body).slice(0, 160));
    }
    const updatedHtml = html.replace('Counter</p>', 'Updated via import</p>');
    const reimported = await post('import', { name: 'Counter v2', path: 'counter.html', source: updatedHtml });
    assert.equal(reimported.status, 201, JSON.stringify(reimported.body));
    assert.equal(reimported.body.name, 'Counter v2');
    assert.equal(reimported.body.path, 'counter.html');
    assert.equal(reimported.body.updated, true);
    assert.equal(fs.readFileSync(path.join(projectDir, 'counter.html'), 'utf8'), updatedHtml);
    fs.writeFileSync(path.join(projectDir, 'counter.html'), html);
    fs.writeFileSync(path.join(home, 'outside.html'), html);
    fs.symlinkSync(path.join(home, 'outside.html'), path.join(projectDir, 'escape.html'));
    assert.equal((await post('import', { path: 'escape.html' })).status, 400);
    assert.equal((await post('import', { path: 'escape.html', source: html })).status, 400);
    const unsafe = path.join(home, 'unsafe-project'); fs.mkdirSync(unsafe);
    fs.symlinkSync(home, path.join(unsafe, '.mouaif'));
    assert.equal((await post('request', { projectDir: unsafe, request: 'test' })).status, 400);
    assert.equal((await post('request', { request: '' })).status, 400);
    assert.equal((await post('request', { request: 'x'.repeat(16001) })).status, 400);
    assert.equal((await post('import', { path: 'counter.html', name: 'x'.repeat(101) })).status, 400);
    // `inline` is echoed only when given, and only for an app being shown.
    assert.equal(apps.createApp(projectDir, { path: 'counter.html', inline: true }).inline, true);
    assert.equal(apps.createApp(projectDir, { path: 'counter.html', inline: false }).inline, false);
    assert.equal('inline' in apps.createApp(projectDir, { path: 'counter.html' }), false);
    assert.throws(() => apps.createApp(projectDir, { path: 'counter.html', inline: 'yes' }), /inline must be true or false/);
    assert.throws(() => apps.createApp(projectDir, { message: 'hi', inline: true }), /inline goes with an app being shown/);
    for (const headers of [{ Origin: 'null' }, { Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      assert.equal((await post('import', { path: 'counter.html' }, headers)).status, 403);
    }
    assert.equal((await fetch(base + '/api/mcp/apps/import')).status, 405);
    const native = require('../src/tools/mouaif.js');
    const authz = require('../src/tools/authorization.js');
    const messages = require('../src/messages.js');
    const host = chats.createChat(projectDir, { title: 'Native app host' });
    const opts = { projectDir, chatId: host.id };
    const nativeCreated = await native.runAppTool('show_chat_app', { name: 'Native app', filename: 'native.html', source: html }, opts);
    assert.equal(nativeCreated.ok, true, nativeCreated.content);
    assert.equal(nativeCreated.result.name, 'Native app');
    assert.equal(nativeCreated.result.server, undefined, 'native tool does not register a project MCP server');
    assert.equal(mcp.listServers(projectDir).length, serverCount, 'MCP server list stays untouched');
    const callId = 'native-app-call';
    messages.appendMessage(projectDir, host.id, { role: 'tool', phase: 'call', name: 'show_chat_app', toolCallId: callId, content: '{}' });
    messages.appendMessage(projectDir, host.id, { role: 'tool', phase: 'result', name: 'show_chat_app', toolCallId: callId, content: nativeCreated.content });
    const mounted = await post('mount', { chatId: host.id, callId });
    assert.equal(mounted.status, 200, JSON.stringify(mounted.body));
    assert.equal(mounted.body.enabled, true, 'native creation card mounts the app directly');
    assert.deepEqual(mounted.body.arguments, {}, 'creation source is not forwarded as view arguments');
    assert.match(mounted.body.html, /Counter/);
    assert.equal((await post(mounted.body.id + '/call', { requestId: 'req-1', name: 'view', arguments: {} })).status, 403, 'on-the-fly app has no server-callable MCP tools');
    const nativeUpdatedHtml = html.replace('Counter</p>', 'Updated native</p>');
    const nativeUpdated = await native.runAppTool('show_chat_app', {
    name: 'Native app v2',
    path: nativeCreated.result.path,
    source: nativeUpdatedHtml
    }, opts);
    assert.equal(nativeUpdated.ok, true, nativeUpdated.content);
    assert.equal(nativeUpdated.result.path, nativeCreated.result.path, 'update reuses existing app path in place');
    assert.equal(nativeUpdated.result.updated, true);
    assert.equal(require('../src/artifacts.js').readBytes(projectDir, host.id, nativeCreated.result.path).bytes.toString('utf8'), nativeUpdatedHtml);
    const remounted = await post('mount', { chatId: host.id, callId });
    assert.equal(remounted.status, 200);
    assert.match(remounted.body.html, /Updated native/);
    authz.setAuthorization(projectDir, { tools: { show_chat_app: { mode: 'off' } } });
    assert.equal((await post(mounted.body.id + '/status', {})).status, 403, 'native Off revokes existing mount');
    assert.equal((await post('mount', { chatId: host.id, callId })).status, 403);
    authz.setAuthorization(projectDir, { tools: { show_chat_app: { mode: 'ask' } } });
    const msgOut = await native.runAppTool('show_chat_app', { name: 'Native app', message: 'Hello from agent' }, opts);
    assert.equal(msgOut.ok, true);
    assert.equal(msgOut.result.mode, 'message');
    assert.equal(msgOut.result.message, 'Hello from agent');
    assert.equal(msgOut.result.path, undefined, 'message mode does not create a source file');
    const msgCallId = 'native-msg-call';
    messages.appendMessage(projectDir, host.id, { role: 'tool', phase: 'call', name: 'show_chat_app', toolCallId: msgCallId, content: '{}' });
    messages.appendMessage(projectDir, host.id, { role: 'tool', phase: 'result', name: 'show_chat_app', toolCallId: msgCallId, content: msgOut.content });
    assert.equal((await post('mount', { chatId: host.id, callId: msgCallId })).body.enabled, false, 'message result card does not mount a second iframe');
    const chatCount = chats.countChats(projectDir);
    for (const args of [{}, { path: 'missing.html', source: html }, { path: 'counter.html', filename: 'mismatch.js', source: html },
    { request: 'test', source: html }, { request: 'test', path: 'counter.html' },
    { message: 'hi', path: 'counter.html' }, { message: 'hi', source: html }, { message: '' }, { message: '   ' }, { message: 'x'.repeat(16385) },
    { source: html }, { filename: 'x.ts', source: html }, { filename: 'x.html', source: '' },
    { name: '', path: 'counter.html' }, { request: '' }, { request: 'x'.repeat(16001) },
    { path: '../outside.html' }, { path: '../outside.html', source: html }, { path: 'escape.html' }, { path: 'escape.html', source: html },
    { projectDir: home, path: 'counter.html' },
    { filename: 'x.html', source: 'x'.repeat(apps.MAX_SOURCE_BYTES + 1) },
    { path: 'counter.html', source: 'x'.repeat(apps.MAX_SOURCE_BYTES + 1) }]) {
    const out = await native.runAppTool('show_chat_app', args, opts);
    assert.equal(out.ok, false, JSON.stringify(args).slice(0, 120));
    }
    assert.equal(mcp.listServers(projectDir).length, serverCount, 'invalid calls do not register apps');
    assert.equal(chats.countChats(projectDir), chatCount, 'invalid requests do not create chats');
    const aborted = new AbortController(); aborted.abort();
    assert.equal((await native.runAppTool('show_chat_app', { path: 'counter.html' }, { ...opts, signal: aborted.signal })).result.code, 'EABORTED');
    assert.equal(mcp.listServers(projectDir).length, serverCount);
    const jsNative = await native.runAppTool('show_chat_app', { filename: 'native.js', source: nodeSource }, opts);
    assert.equal(jsNative.ok, true);
    assert.equal(mcp.listServers(projectDir).length, serverCount, 'JS native app does not register a project MCP server');
    const jsCallId = 'native-js-call';
    messages.appendMessage(projectDir, host.id, { role: 'tool', phase: 'call', name: 'show_chat_app', toolCallId: jsCallId, content: '{}' });
    messages.appendMessage(projectDir, host.id, { role: 'tool', phase: 'result', name: 'show_chat_app', toolCallId: jsCallId, content: jsNative.content });
    const jsMounted = await post('mount', { chatId: host.id, callId: jsCallId });
    assert.equal(jsMounted.status, 200);
    assert.equal(fs.existsSync(sentinel), false, 'native source is never executed in Node');
    const pathNative = await native.runAppTool('show_chat_app', { path: 'counter.html' }, { ...opts, workingDir: home });
    assert.equal(pathNative.ok, true, 'native paths stay relative to original project');
    assert.equal(pathNative.result.path, 'counter.html');
    assert.equal(mcp.listServers(projectDir).length, serverCount);
    assert.equal((await fetch(base + '/')).status, 200, 'existing frontend serve flow');
    console.log('PASS instant MCP Apps imports, official SDK injection, stdio discovery, JS isolation, request drafts, bounds and traversal/origin guards');
  } finally {
    await mcp.stopAll();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    settings.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
