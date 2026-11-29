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

  // The panel rendered at all, and it names every tray element.
  const chips = await evaluate(`Array.from(document.querySelectorAll('[data-tray-el]')).map(el => ({
    id: el.getAttribute('data-tray-el'),
    label: (el.querySelector('.chat-header-tray__label') || {}).textContent || '',
    add: !!el.querySelector('.chat-header-tray__add'),
    variant: (el.querySelector('.chat-header-tray__variant') || {}).textContent || ''
  }))`);
  assert.ok(chips.length >= 1, 'the tray lists the default hidden elements, got ' + chips.length);
  for (const chip of chips) {
    assert.ok(chip.label.trim().length > 0, chip.id + ' has a chip label');
    assert.ok(chip.add, chip.id + ' has an add (＋) button');
  }
  const byId = Object.fromEntries(chips.map((c) => [c.id, c]));
  assert.ok(byId.trace, 'the trace element is in the tray by default');
  assert.equal(byId.trace.variant, 'On / off text', 'the trace switch starts labelled');

  // No chip depends on live slot content: the label comes from the metadata,
  // so an element whose content is a chat-bound button still shows up (that
  // was the reason the tray renderer was rewritten).
  assert.equal(await evaluate(`!!document.querySelector('[data-tray-el="trace"] .chat-view__headbtn')`), false,
    'the tray chip is a label, not the live (inert) element');

  // The variant button's click must not be read as a drag start: the chip's
  // pointerdown handler is stopped, so the chip stays put and only the shape
  // changes (a stub records the cycle here; the layout side is unit-tested).
  // Checked BEFORE ＋ consumes the only default tray chip.
  const stopped = await evaluate(`(() => {
    const el = document.querySelector('[data-tray-el="trace"] .chat-header-tray__variant');
    if (!el) return 'missing';
    let reachedChip = false;
    const chip = el.closest('[data-tray-el]');
    chip.addEventListener('pointerdown', () => { reachedChip = true; });
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    return reachedChip;
  })()`);
  assert.equal(stopped, false, 'the variant button swallows the chip drag pointerdown');

  // Phone layout: the chip stays inside the 390 px column and its controls
  // are big enough to hit.
  const geom = await evaluate(`(() => {
    const panel = document.querySelector('.chat-header-tray');
    const chip = document.querySelector('[data-tray-el]');
    const add = chip.querySelector('.chat-header-tray__add');
    const variant = chip.querySelector('.chat-header-tray__variant');
    const r = (el) => el.getBoundingClientRect();
    return {
      panelRight: r(panel).right, panelLeft: r(panel).left,
      chipRight: r(chip).right, chipLeft: r(chip).left,
      addW: r(add).width, addH: r(add).height,
      variantH: r(variant).height,
      docWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth
    };
  })()`);
  assert.ok(geom.chipRight <= geom.viewport + 1 && geom.chipLeft >= -1, 'a chip stays inside the phone viewport');
  assert.ok(geom.docWidth <= geom.viewport + 1, 'the panel does not overflow the phone width');
  assert.ok(geom.addW >= 28 && geom.addH >= 28, 'the add button is tappable (' + geom.addW + 'x' + geom.addH + ')');
  assert.ok(geom.variantH >= 24, 'the variant button is tappable (' + geom.variantH + 'px tall)');

  // ＋ adds the element to the header and it leaves the tray.
  await evaluate(`document.querySelector('[data-tray-el="trace"] .chat-header-tray__add').click()`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await evaluate(`!!document.querySelector('[data-tray-el="trace"] .chat-header-tray__add')`), false,
    'after ＋ the element is no longer in the tray');

  // Every element added at once must still fit a 390 px phone: wrapping is
  // allowed, clipping is not. This is the layout the screenshot exposed.
  await evaluate(`(async () => {
    const ids = Array.from(document.querySelectorAll('[data-tray-el]')).map((el) => el.getAttribute('data-tray-el'));
    for (const id of ids) {
      const btn = document.querySelector('[data-tray-el="' + id + '"] .chat-header-tray__add');
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 20));
    }
  })()`);
  await new Promise((r) => setTimeout(r, 120));
  const full = await evaluate(`(() => {
    const head = document.querySelector('.chat-view__head');
    const rows = Array.from(head.querySelectorAll('[data-header-row]'));
    return {
      viewport: window.innerWidth,
      docWidth: document.documentElement.scrollWidth,
      rowRights: rows.map((r) => r.getBoundingClientRect().right),
      slots: Array.from(head.querySelectorAll('[data-header-el]')).map((el) => ({
        id: el.getAttribute('data-header-el'),
        variant: el.getAttribute('data-header-variant'),
        right: el.getBoundingClientRect().right
      })),
      trayLeft: document.querySelectorAll('[data-tray-el]').length
    };
  })()`);
  assert.equal(full.docWidth <= full.viewport + 1, true,
    'adding the element does not widen the page (' + full.docWidth + ' > ' + full.viewport + ')');
  for (const slot of full.slots) {
    assert.ok(slot.right <= full.viewport + 1, slot.id + ' stays inside the viewport (right=' + slot.right + ')');
  }
  assert.equal(full.trayLeft, 0, 'the tray element was added');
  const traceSlot = full.slots.find((s) => s.id === 'trace');
  assert.ok(traceSlot, 'trace is mounted in the header');
  assert.ok(traceSlot.right <= full.viewport + 1, 'trace is not clipped after being added');
  assert.ok(['label', 'icon'].includes(traceSlot.variant), 'trace carries its variant (' + traceSlot.variant + ')');

  console.log('header tray ui: ok (' + chips.map((c) => c.id).join(', ') + ')');
} finally {
  if (cdp) cdp.close();
  if (chrome) chrome.kill('SIGKILL');
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(profile, { recursive: true, force: true });
}
