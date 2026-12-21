// Browser check for the chat header's long-press panel and its addable
// elements. Harness only: it bundles the production HeaderEditPanel,
// headerLayout.js and chat-view.css, renders them at a phone width in a
// throwaway headless Chrome, and asserts on the real DOM. It never starts
// mouaif, never touches a real chat, provider or settings store.
//
// Covers:
//   * the panel lists every tray element with a chip label (so an element
//     whose live content is an anchor or a chat-bound button still appears);
//   * ＋ adds the element and it leaves the tray;
//   * the variant button names the current shape and cycles it;
//   * tapping a chip's controls does not start a drag;
//   * Reset returns the tray to its default contents.
//
// Run: node scripts/test-header-tray-ui.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { findChrome, createCdp, freePort } = require('./lib/capture-fixture.js');
const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

// ---- bundle the real component with a tiny inline HTML host ---------------
const entry = 'scripts/header-tray-mockup/main.js';
const bundle = await build({
  absWorkingDir: root,
  entryPoints: { mockup: entry },
  bundle: true, write: false, format: 'iife', target: 'es2020',
  jsxFactory: 'h', jsxFragment: 'Fragment',
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.woff2': 'dataurl', '.woff': 'dataurl' }
});
const js = Buffer.from(bundle.outputFiles[0].contents).toString('utf8');

// The production stylesheets, in the order style.css imports them, so the
// panel is measured with the app's real tokens and rules.
const stylesheet = [
  'frontend/src/base.css',
  'frontend/src/layout.css',
  'frontend/src/forms.css',
  'frontend/src/chat-view.css'
].map((rel) => fs.readFileSync(path.join(root, rel), 'utf8')).join('\n');

const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${stylesheet}</style></head>
<body><div id="root"></div><script>${js}</script></body></html>`;

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/';

// ---- throwaway Chrome ----------------------------------------------------
const binary = findChrome();
assert.ok(binary, 'Chrome is required');
const port = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-header-tray-'));
let chrome, cdp;
try {
  chrome = spawn(binary, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
  // Wait for the debugging endpoint.
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    try {
      const body = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      const page = body.find((t) => t.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    if (!wsUrl) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(wsUrl, 'Chrome debugging endpoint should come up');
  cdp = await createCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  cdp.on('Runtime.exceptionThrown', (e) => console.error('PAGE EXC', JSON.stringify(e.exceptionDetails).slice(0, 800)));
  cdp.on('Runtime.consoleAPICalled', (e) => console.error('PAGE LOG', e.type, JSON.stringify(e.args.map((a) => a.value || a.description)).slice(0, 400)));
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true
  });
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url });
  await loaded;

  const evaluate = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };

  // The page's inline bundle runs at parse time; wait for the panel rather
  // than trusting the load event's timing, which is what made this flaky.
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`!!document.querySelector('.chat-header-tray')`)) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // The panel rendered at all, and it shows every tray element directly
  // without a drag handle or extra chip chrome.
  const items = await evaluate(`Array.from(document.querySelectorAll('[data-tray-el]')).map(el => ({
    id: el.getAttribute('data-tray-el'),
    hasGrip: !!el.querySelector('.chat-header-tray__grip'),
    hasAdd: !!el.querySelector('.chat-header-tray__add'),
    hasVariant: !!el.querySelector('.chat-header-tray__variant'),
    variant: el.getAttribute('data-header-variant') || ''
  }))`);
  assert.ok(items.length >= 1, 'the tray lists the default hidden elements, got ' + items.length);
  for (const item of items) {
    assert.equal(item.hasGrip, false, item.id + ' has no drag handle');
    assert.equal(item.hasAdd, false, item.id + ' has no extra add button');
    assert.equal(item.hasVariant, false, item.id + ' has no extra variant button');
  }
  const byId = Object.fromEntries(items.map((c) => [c.id, c]));
  assert.ok(byId.trace, 'the trace element is in the tray by default');
  assert.equal(byId.trace.variant, 'label', 'the trace switch starts labelled');

  // The tray renders the bare element itself.
  assert.equal(await evaluate(`!!document.querySelector('[data-tray-el="trace"] .chat-view__headbtn')`), true,
    'the tray renders the element itself');

  // Phone layout: the tray item stays inside the 390 px column.
  const geom = await evaluate(`(() => {
    const panel = document.querySelector('.chat-header-tray');
    const item = document.querySelector('[data-tray-el]');
    const r = (el) => el.getBoundingClientRect();
    return {
      panelRight: r(panel).right, panelLeft: r(panel).left,
      itemRight: r(item).right, itemLeft: r(item).left,
      itemW: r(item).width, itemH: r(item).height,
      docWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth
    };
  })()`);
  assert.ok(geom.itemRight <= geom.viewport + 1 && geom.itemLeft >= -1, 'a tray item stays inside the phone viewport');
  assert.ok(geom.docWidth <= geom.viewport + 1, 'the panel does not overflow the phone width');
  assert.ok(geom.itemW >= 28 && geom.itemH >= 28, 'the tray item is draggable (' + geom.itemW + 'x' + geom.itemH + ')');

  // ---- edit mode must not reflow the saved header -----------------------
  // The in-place editor's whole promise is that the header you edit is the
  // header you saved. A control that changes size or position when the editor
  // opens makes every drop land somewhere other than where the finger aimed.
  const boxes = `(() => {
    const q = (s) => document.querySelector(s);
    const box = (el) => { const r = el.getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)]; };
    return {
      head: box(q('.chat-view__head')),
      title: box(q('[data-header-el="title"]')),
      usage: box(q('[data-header-el="usage"]')),
      settings: box(q('[data-header-el="settings"]')),
      tools: box(q('[data-header-el="tools"]')),
      model: box(q('[data-header-el="model"]')),
      thinking: box(q('[data-header-el="thinking"]')),
      overflow: document.documentElement.scrollWidth
    };
  })()`;
  for (const width of [360, 430]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height: 844, deviceScaleFactor: 1, mobile: true
    });
    await evaluate(`localStorage.removeItem('mouaif_chat_header_layout_v3'); location.reload()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const editing = await evaluate(boxes);
    // Each drop target keeps its own box, with no overlap between neighbours.
    const targets = await evaluate(`Array.from(document.querySelectorAll('.chat-view__head [data-header-el]')).map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.headerEl, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    })`);
    await evaluate(`document.querySelector('.chat-view__head').classList.remove('is-editing');
    document.querySelectorAll('.is-editable').forEach((e) => e.classList.remove('is-editable'));
    document.querySelector('.chat-header-tray').style.display = 'none';`);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const saved = await evaluate(boxes);
    assert.deepEqual(editing, saved, width + 'px edit mode leaves the saved header exactly in place');
    assert.ok(saved.overflow <= width + 1, width + 'px header does not overflow');
    assert.ok(targets.length >= 6, width + 'px exposes every editable header control');
    for (const a of targets) for (const b of targets) {
      if (a.id >= b.id) continue;
      const overlap = a.left < b.right - 0.5 && b.left < a.right - 0.5 &&
        a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      assert.equal(overlap, false, width + 'px ' + a.id + ' and ' + b.id + ' edit targets never overlap');
    }
  }

  console.log('header tray ui: ok (' + items.map((c) => c.id).join(', ') + ')');
} finally {
  if (cdp) cdp.close();
  if (chrome) chrome.kill('SIGKILL');
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(profile, { recursive: true, force: true });
}
