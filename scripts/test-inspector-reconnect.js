'use strict';
// A phone suspends the browser when the user switches apps, which kills the
// Inspector's CDP socket. Covers the retry policy, the console replay filter and
// the proxy's keepalive.
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ok   - ' + name); }

// Accepts the proxied socket the way http-server.js does, in front of a fake Chrome page.
async function withProxy(pingMs, fn) {
  const inspector = require('../src/inspector.js');
  const chrome = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => chrome.once('listening', r));
  const upstream = [];
  chrome.on('connection', (ws) => { upstream.push(ws); ws.on('message', (d) => ws.send(String(d))); });
  const server = http.createServer();
  const wss = inspector.makeNoServerWss();
  server.on('upgrade', (req, socket, head) => inspector.handleProxy(req, socket, head, { wss, pingMs }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const target = encodeURIComponent('ws://127.0.0.1:' + chrome.address().port + '/devtools/page/A');
  const url = 'ws://127.0.0.1:' + server.address().port + '/api/inspector/proxy?ws=' + target;
  try { await fn(url, upstream); }
  finally {
    for (const ws of [...upstream, ...wss.clients]) ws.terminate();
    chrome.close(); server.close(); server.closeAllConnections();
  }
}

(async () => {
  const { createReconnector } = await import('../frontend/src/components/inspector/reconnector.js');
  const { createEventHandlers } = await import('../frontend/src/components/inspector/events.js');

  function setup(delays) {
    const s = { retries: 0, hidden: false, time: 1000 };
    s.r = createReconnector({ retry: () => { s.retries++; }, isHidden: () => s.hidden, delays, now: () => s.time });
    return s;
  }

  await test('a drop while hidden waits for the page to come back', async () => {
    const s = setup([1]);
    s.r.opened(); s.hidden = true;
    assert.equal(s.r.lost(), true);
    await sleep(15);
    assert.equal(s.retries, 0);
    s.hidden = false;
    s.r.wake(); s.r.wake();
    assert.equal(s.retries, 1, 'wake events fired together start one attempt');
  });
  await test('a visible drop retries, then gives up until the next wake', async () => {
    const s = setup([1, 1]);
    assert.equal(s.r.lost(), true); await sleep(15);
    assert.equal(s.r.lost(), true); await sleep(15);
    assert.equal(s.r.lost(), false);
    assert.equal(s.retries, 2);
    s.r.wake();
    assert.equal(s.retries, 3);
  });
  await test('only a connection that lasted starts a new series', () => {
    const s = setup([1000]);
    s.r.wake(); s.r.lost(); s.r.wake(); s.r.opened();
    assert.equal(s.r.lost(), false, 'opened and dropped at once');
    s.r.opened(); s.time += 60000;
    assert.equal(s.r.lost(), true);
    s.r.stop();
  });
  await test('leaving the tab cancels the retry', async () => {
    const s = setup([1]);
    s.r.lost(); s.r.stop(); await sleep(15);
    assert.equal(s.r.wake(), false);
    assert.equal(s.retries, 0);
  });

  await test('a resumed session skips replayed console messages', () => {
    const state = {
      consoleEntries: { current: [] }, networkEntries: { current: [] }, reqMap: { current: new Map() },
      consoleVL: { current: null }, networkVL: { current: null }, lastConsoleTsRef: { current: 0 },
      cdpSend: async () => ({})
    };
    const log = (h, value, timestamp) => h.onConsoleEvent({ type: 'log', timestamp, args: [{ type: 'string', value }] });
    const first = createEventHandlers(state);
    log(first, 'a', 10.5); log(first, 'b', 11); log(first, 'c', 11);
    const second = createEventHandlers(state);
    log(second, 'a', 10.5); log(second, 'b', 11); log(second, 'c', 11);
    second.onExceptionEvent({ timestamp: 9, exceptionDetails: { text: 'old' } });
    log(second, 'missed', 12);
    const rows = state.consoleEntries.current;
    assert.deepEqual(rows.map((e) => e.text), ['a', 'b', 'c', 'missed']);
    assert.equal(new Set(rows.map((e) => e.id)).size, rows.length);
  });

  await test('the proxy pings an idle browser and keeps it connected', () => withProxy(15, async (url) => {
    const ws = new WebSocket(url);
    let pings = 0;
    ws.on('ping', () => { pings++; });
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    await sleep(200);
    assert.ok(pings > 4, 'pings: ' + pings);
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.terminate();
  }));
  await test('a browser that stops answering is dropped, and Chrome with it', () => withProxy(15, async (url, upstream) => {
    const ws = new WebSocket(url, { autoPong: false });
    ws.on('error', () => {});
    await new Promise((r) => ws.once('open', r));
    await sleep(300);
    assert.equal(ws.readyState, WebSocket.CLOSED);
    assert.equal(upstream[0].readyState, WebSocket.CLOSED);
  }));

  console.log(passed + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
