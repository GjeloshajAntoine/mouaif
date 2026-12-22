// Inspector stability, end to end: the real InspectorView and the real server
// proxy, attached to a real page. Covers what source checks cannot see: state
// kept by callbacks from an earlier render, the second panel copy in full screen,
// elements the inspected page replaces, and a connection that drops or stalls.
//
// Launches one headless Chrome with a temporary profile and removes both.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = process.cwd();
const started = Date.now();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-stability-'));
process.env.MOUAIF_HOME = path.join(temp, 'home');
const require = createRequire(path.join(root, 'scripts/x.js'));
const { findChrome, createCdp, freePort } = require('./lib/capture-fixture.js');
const inspector = require('../src/inspector.js');

// `node scripts/test-inspector-stability.mjs reload` runs the matching checks only.
const only = process.argv[2] || '';
let failed = 0;
async function check(name, run) {
  if (!name.includes(only)) return;
  try { await run(); console.log('  ok   - ' + name + ' (' + ((Date.now() - started) / 1000).toFixed(1) + 's)'); }
  catch (e) { failed++; console.log('  FAIL - ' + name + '\n         ' + String(e.message).split('\n')[0]); }
}
const mark = (what) => process.env.TIMING && console.log('  ' + ((Date.now() - started) / 1000).toFixed(1) + 's ' + what);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const bundle = await build({
  stdin: { resolveDir: root, loader: 'jsx', contents: `
    import { h, render } from 'preact';
    import { InspectorView } from './frontend/src/components/Inspector.jsx';
    import './frontend/src/style.css';
    window.sockets = [];
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(...args) { super(...args); window.sockets.push(this); }
      send(data) {
        if (window.hold && String(data).includes(window.hold)) { window.held = (window.held || 0) + 1; return; }
        super.send(data);
      }
    };
    render(h(InspectorView), document.getElementById('app'));
  ` },
  bundle: true, write: false, outdir: path.join(temp, 'bundle'), format: 'esm',
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' }
});
mark('bundled');
const files = Object.fromEntries(bundle.outputFiles.map((f) => ['/' + path.basename(f.path), f.text]));
const fixture = (title) => `<!doctype html><title>${title}</title><body style="margin:0">
  <section id="one" style="color: red; padding: 8px">One</section>
  <section id="two" style="color: blue; padding: 8px">Two</section></body>`;

let chrome, cdp, target, server, wss, debuggerUrl;
let targetsDelay = 0;
const body = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (value) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  try {
    if (url.pathname === '/api/inspector/config') return json({ url: debuggerUrl, defaultUrl: debuggerUrl });
    if (url.pathname === '/api/inspector/targets') {
      const targets = (await inspector.fetchInspectorTargets(debuggerUrl)).filter((t) => t.url.includes('/page/'));
      await sleep(targetsDelay);
      return json({ targets });
    }
    if (url.pathname === '/api/inspector/history') return json(await inspector.historyInspectorTarget(debuggerUrl, (await body(req)).targetId));
    if (url.pathname.startsWith('/api/')) return json({});
    if (url.pathname.startsWith('/page/')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(fixture(url.pathname)); }
    const file = files[url.pathname];
    res.writeHead(200, { 'Content-Type': !file ? 'text/html' : url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' });
    res.end(file || '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/stdin.css"><main class="app__main" id="app"></main><script type="module" src="/stdin.js"></script>');
  } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
});
server.on('upgrade', (req, socket, head) => {
  wss ||= inspector.makeNoServerWss();
  inspector.handleProxy(req, socket, head, { wss, debuggerUrl }).catch(() => socket.destroy());
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

try {
  const binary = findChrome();
  assert.ok(binary, 'Chrome required');
  const port = await freePort();
  debuggerUrl = 'http://127.0.0.1:' + port;
  chrome = spawn(binary, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--disable-gpu',
    // Without this the first request waits 25 s for a system keyring that never answers.
    '--password-store=basic',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--remote-debugging-port=' + port, '--user-data-dir=' + path.join(temp, 'profile'), 'about:blank'], { stdio: 'ignore' });
  let page;
  for (let i = 0; i < 100 && !page; i++) {
    try { page = (await (await fetch(debuggerUrl + '/json/list')).json()).find((p) => p.type === 'page'); } catch { /* starting */ }
    if (!page) await sleep(100);
  }
  assert.ok(page, 'Chrome started');
  mark('chrome started');
  const targetInfo = await (await fetch(debuggerUrl + '/json/new?' + encodeURIComponent(origin + '/page/a'), { method: 'PUT' })).json();
  cdp = await createCdp(page.webSocketDebuggerUrl);
  target = await createCdp(targetInfo.webSocketDebuggerUrl);
  const evalOn = (client) => async (expression) => {
    const out = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (out.exceptionDetails) throw Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result.value;
  };
  const ui = evalOn(cdp), inPage = evalOn(target);
  const until = async (expression, what, ms = 6000) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await ui(expression)) return;
      if (Date.now() > end) throw Error('timed out waiting for ' + what);
      await sleep(50);
    }
  };
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async (selector) => { await until(`!!${q(selector)} && !${q(selector)}.disabled`, selector); await ui(`${q(selector)}.click()`); };
  const panel = (id) => `.inspector__panels [data-panel="${id}"]`;
  const fs1 = '.inspector__fs [data-panel="styles"]';
  const label = (scope) => `(${q(scope + ' .inspector__styles-elem-name')} || {}).textContent`;
  const select = async (scope, selector) => {
    if (!await ui(`!!${q(scope + ' .inspector__styles-sel')}`)) {
      await until(`!![...document.querySelectorAll('${scope} .canvas-identity button')].find((b) => b.textContent === 'Find')`, 'Find');
      await ui(`[...document.querySelectorAll('${scope} .canvas-identity button')].find((b) => b.textContent === 'Find').click()`);
    }
    await until(`!!${q(scope + ' .inspector__styles-sel')}`, 'selector field');
    await ui(`(() => { const el = ${q(scope + ' .inspector__styles-sel')}; el.value = '${selector}'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await click(scope + ' .inspector__styles-sel-go');
    await until(`(${label(scope)} || '').includes('${selector}')`, selector + ' selected');
  };
  // Switch the element's own `color` off: one real, undoable edit.
  const dropColor = async (scope) => {
    await click(scope + ' [data-view="rules"]');
    await click(scope + ' input[aria-label="Disable color"]');
    await until(`!!${q(scope + ' .inspector__receipt')}`, 'the receipt');
  };
  const color = (id) => inPage(`document.getElementById('${id}').style.color`);
  const goTo = (name) => inPage(`location.href = '/page/${name}'`).catch(() => {});

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
  // A background tab gets no animation frames, and the new target took the front.
  await cdp.send('Page.bringToFront');
  await cdp.send('Page.navigate', { url: origin + '/' });
  const row = '.inspector__row-targets button';
  await until(`!!${q(row)}`, 'the target list');
  const attach = async () => {
    await ui(`[...document.querySelectorAll('${row}')].find((b) => /page/.test(b.textContent)).click()`);
    await until(`!!${q('.inspector__panelbar')}`, 'the inspect view');
    await until(`window.sockets.at(-1).readyState === 1`, 'the connection');
  };

  mark('ready');
  await check('a slow tab list does not pull the user off the tab they opened', async () => {
    targetsDelay = 1200;
    await ui(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Refresh targets').click()`);
    await attach();
    await sleep(1600);
    targetsDelay = 0;
    assert.ok(await ui(`!!${q('.inspector__panelbar')}`), 'the inspect view was replaced by the target list');
  });
  if (!await ui(`!!${q('.inspector__panelbar')}`)) await attach();

  mark('attached');
  await check('the chosen preview size survives a navigation', async () => {
    await until(`!!${q(panel('preview') + ' .inspector__size-opt')}`, 'the size menu');
    await sleep(800);
    const width = await inPage('innerWidth');
    await ui(`[...document.querySelectorAll('${panel('preview')} .inspector__size-opt')].find((b) => /Laptop|Desktop/.test(b.textContent)).click()`);
    await sleep(500);
    const chosen = await inPage('innerWidth');
    assert.notEqual(chosen, width, 'the size changed');
    await goTo('b');
    await sleep(1500);
    assert.equal(await inPage('innerWidth'), chosen, 'the size was reset by the navigation');
  });

  await check('the history arrows follow a navigation', async () => {
    await until(`${q('.inspector__nav-forward')}.disabled === true`, 'forward to be disabled', 3000);
    assert.equal(await ui(`${q('.inspector__nav-back')}.disabled`), false, 'back is available');
  });

  await check('switching Styles off and on keeps the element and its undo list', async () => {
    await select(panel('styles'), '#one');
    await dropColor(panel('styles'));
    assert.equal(await color('one'), '');
    await click('[data-panel-id="styles"]');
    await until(`!${q(panel('styles'))}`, 'Styles hidden');
    await click('[data-panel-id="styles"]');
    await until(`(${label(panel('styles'))} || '').includes('#one')`, 'the element to come back');
    await sleep(400);
    assert.ok(await ui(`!!${q(panel('styles') + ' .inspector__receipt')}`), 'the undo list was lost');
    await click(panel('styles') + ' .inspector__receipt-undoall');
    await sleep(500);
    assert.equal(await color('one'), 'red');
  });

  await check('an element picked in full screen is the one edited after closing it', async () => {
    await select(panel('styles'), '#one');
    await ui(`[...document.querySelectorAll('${panel('styles')} .inspector__panel-head button')].find((b) => /full screen/i.test(b.getAttribute('aria-label') || '')).click()`);
    await until(`(${label(fs1)} || '').includes('#one')`, 'full screen to show the element');
    await select(fs1, '#two');
    await dropColor(fs1);
    await ui(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await until(`!${q('.inspector__fs')}`, 'full screen to close');
    await until(`(${label(panel('styles'))} || '').includes('#two')`, 'the card to show the same element', 3000);
    await click(panel('styles') + ' .inspector__receipt-undoall');
    await sleep(500);
    assert.equal(await color('two'), 'blue', 'undo reached the element that was edited');
    assert.equal(await color('one'), 'red', 'the other element was left alone');
  });

  await check('a pick during a slow read does not leave the panel disabled', async () => {
    await select(panel('styles'), '#one');
    await ui(`window.hold = 'getComputedStyle(this)'`);
    await ui(`${q(panel('styles') + ' .inspector__styles-refresh')}.click()`);
    await until('window.held > 0', 'the held read');
    await ui(`window.hold = ''`);
    const pick = panel('styles') + ' .inspector__panel-pick, ' + panel('styles') + ' [aria-label="Pick an element from the preview"]';
    await click(pick);
    await until(`!!${q('.inspector__preview.is-picking')}`, 'pick mode');
    await ui(`(() => { const img = ${q('.inspector__preview img')}; const r = img.getBoundingClientRect();
      const at = { bubbles: true, clientX: r.left + 6, clientY: r.top + 3, button: 0 };
      img.dispatchEvent(new PointerEvent('pointerdown', at)); img.dispatchEvent(new MouseEvent('click', at)); })()`);
    await until(`!${q('.inspector__preview.is-picking')}`, 'the pick to finish');
    // The held read is still unanswered; only its timeout would release it.
    await sleep(500);
    assert.equal(await ui(`${q(panel('styles') + ' .inspector__styles-refresh')}.disabled`), false, 'still busy');
  });

  await check('an element the page replaced is reported, not edited in the void', async () => {
    await select(panel('styles'), '#one');
    await click(panel('styles') + ' [data-view="rules"]');
    await until(`!!${q(panel('styles') + ' input[aria-label="Disable color"]')}`, 'the row');
    // What a React re-render with a new key does.
    await inPage(`document.getElementById('one').replaceWith(document.getElementById('one').cloneNode(true))`);
    await click(panel('styles') + ' .inspector__styles-refresh');
    await until(`/no longer on the page/.test(${q(panel('styles'))}.textContent)`, 'the message', 3000);
    assert.doesNotMatch(await ui(`${q(panel('styles'))}.textContent`), /\(no element\)/);
  });

  await check('a reload drops the dead selection and says so', async () => {
    await select(panel('styles'), '#two');
    await target.send('Page.reload');
    await until(`/The page reloaded/.test(${q(panel('styles'))}.textContent)`, 'the message', 4000);
    await select(panel('styles'), '#two');
  });

  await check('a burst of logs paints per frame and keeps the reading position', async () => {
    if (!await ui(`!!${q(panel('console'))}`)) await click('[data-panel-id="console"]');
    const scroller = q('.inspector__scroller--console');
    await until(`!!${scroller}`, 'the console');
    await inPage(`for (let i = 0; i < 300; i++) console.log('first ' + i)`);
    await until(`/first 299/.test(${scroller}.textContent)`, 'the list to follow the newest row');
    mark('first logs shown');
    await ui(`${scroller}.scrollTop = 0`);
    await sleep(100);
    await inPage(`for (let i = 0; i < 1500; i++) console.log('burst ' + i)`);
    mark('burst sent');
    await sleep(1000);
    assert.equal(await ui(`${scroller}.scrollTop`), 0, 'the list jumped to the end');
  });

  await check('a dropped connection settles what was waiting and can reconnect', async () => {
    await select(panel('styles'), '#one');
    await ui(`window.held = 0; window.hold = 'getComputedStyle(this)'`);
    await ui(`${q(panel('styles') + ' .inspector__styles-refresh')}.click()`);
    await until('window.held > 0', 'the held read');
    await ui(`window.hold = ''; window.sockets.at(-1).close()`);
    await until(`!!${q('.inspector__reconnect')}`, 'the Reconnect button');
    await sleep(300);
    assert.equal(await ui(`${q(panel('styles') + ' .inspector__styles-refresh')}.disabled`), false, 'the panel is still waiting');
    const before = await ui('window.sockets.length');
    await click('.inspector__reconnect');
    await until(`window.sockets.length > ${before} && window.sockets.at(-1).readyState === 1`, 'the new connection');
    await select(panel('styles'), '#one');
  });

  await check('a browser that drops the proxy handshake does not end the server', async () => {
    let crash = null;
    const onCrash = (e) => { crash = e; };
    process.on('uncaughtException', onCrash);
    for (let i = 0; i < 5; i++) {
      const socket = net.connect(server.address().port, '127.0.0.1');
      await new Promise((resolve) => socket.on('connect', resolve));
      // No Sec-WebSocket-Key: the upgrade is refused after the upstream was dialled.
      socket.on('error', () => {});
      socket.write('GET /api/inspector/proxy?ws=' + encodeURIComponent('ws://127.0.0.1:1/x') + ' HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      await sleep(30);
      socket.resetAndDestroy();
    }
    await sleep(300);
    process.off('uncaughtException', onCrash);
    assert.equal(crash, null, 'uncaught: ' + (crash && crash.message));
  });
} finally {
  mark('checks done');
  cdp?.close(); target?.close();
  if (chrome) { const gone = new Promise((resolve) => chrome.once('exit', resolve)); chrome.kill(); await Promise.race([gone, sleep(5000)]); }
  server.closeAllConnections(); server.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log('finished at ' + ((Date.now() - started) / 1000).toFixed(1) + 's');
console.log(failed ? '--- ' + failed + ' failed ---' : '--- all passed ---');
process.exit(failed ? 1 : 0);
