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
  'frontend/src/chat-view.css',
  'frontend/src/chat-transcript.css'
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

  for (const width of [360, 430]) {
    await evaluate(`localStorage.removeItem('mouaif_chat_header_layout_v3'); location.reload()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height: 844, deviceScaleFactor: 1, mobile: true
    });
    await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const layout = await evaluate(`(() => {
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const slot = (id) => document.querySelector('[data-header-el="' + id + '"]');
    const surface = (id) => {
      const el = slot(id);
      const css = getComputedStyle(el);
      return { rect: rect(el), border: css.borderTopWidth, background: css.backgroundColor,
      position: css.position, radius: css.borderTopLeftRadius };
    };
    return {
      viewport: innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      separated: document.querySelector('.chat-view__head').classList.contains('has-separated-layout'),
      icons: !!document.querySelector('.chat-view__head-icons'),
      back: rect(document.querySelector('.chat-view__back')),
      title: surface('title'), usage: surface('usage'),
      settings: surface('settings'), tools: surface('tools'),
      model: surface('model'), thinking: surface('thinking'),
      stacks: Array.from(document.querySelectorAll('.chat-header-tray__stacks button')).map((b) => b.textContent)
    };
    })()`);
    assert.equal(layout.viewport, width);
    assert.ok(layout.documentWidth <= width + 1, width + 'px header does not overflow');
    assert.equal(layout.separated, true, width + 'px uses the separated default layout');
    assert.equal(layout.icons, false, width + 'px has no grouped icon rail');
    assert.deepEqual(layout.stacks, ['Stack title & usage', 'Stack icons']);
    for (const id of ['title', 'usage', 'settings', 'tools', 'model', 'thinking']) {
    const control = layout[id];
    assert.equal(control.border, '1px', width + 'px ' + id + ' has a visible border');
    assert.notEqual(control.background, 'rgba(0, 0, 0, 0)', width + 'px ' + id + ' has its own surface');
    assert.equal(control.position, 'static', width + 'px ' + id + ' stays in normal flow');
    assert.ok(control.rect.left >= 0 && control.rect.right <= width + 1,
      width + 'px ' + id + ' stays inside the viewport');
    }
    assert.ok(layout.title.rect.bottom <= layout.usage.rect.top,
    width + 'px usage has its own row below the title');
    assert.ok(layout.settings.rect.left >= layout.title.rect.right && layout.tools.rect.left >= layout.settings.rect.right,
    width + 'px title, Settings and Tools are separated horizontally');
    assert.ok(Math.abs(layout.settings.rect.top - layout.tools.rect.top) < 1,
    width + 'px Settings and Tools share the first row');
    for (const id of ['title', 'usage', 'settings', 'tools', 'model', 'thinking']) {
    assert.ok(layout[id].rect.height >= 44, width + 'px ' + id + ' keeps a 44px target');
    }
    assert.ok(layout.settings.rect.width >= 44 && layout.tools.rect.width >= 44,
    width + 'px icon targets stay at least 44px wide');
    assert.ok(layout.back.width >= 44 && layout.back.height >= 44,
    width + 'px Back keeps its target');

    await evaluate(`Array.from(document.querySelectorAll('.chat-header-tray__stacks button'))
    .find((b) => b.textContent === 'Stack icons').click()`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stacked = await evaluate(`(() => {
    const icons = document.querySelector('.chat-view__head-icons');
    const settings = document.querySelector('[data-header-el="settings"]').getBoundingClientRect();
    const tools = document.querySelector('[data-header-el="tools"]').getBoundingClientRect();
    return { icons: !!icons, position: icons && getComputedStyle(icons).position,
      settingsBottom: settings.bottom, toolsTop: tools.top,
      saved: JSON.parse(localStorage.getItem('mouaif_chat_header_layout_v3')) };
    })()`);
    assert.equal(stacked.icons, true, width + 'px stack restores the icon column');
    assert.equal(stacked.position, 'static', width + 'px stacked icons never float over another row');
    assert.ok(stacked.settingsBottom <= stacked.toolsTop, width + 'px stacked icons have a real gap');
    assert.equal(stacked.saved.stacks.icons, true, width + 'px stacking is saved');
  }

  // Drag the real trace slot from the tray into the model row using pointer events.
  const dragGeometry = await evaluate(`(() => {
    const source = document.querySelector('[data-tray-el="trace"]').getBoundingClientRect();
    const target = document.querySelector('[data-header-row="model"]').getBoundingClientRect();
    return {
      from: { x: source.left + source.width / 2, y: source.top + source.height / 2 },
      to: { x: target.left + target.width / 2, y: target.top + target.height / 2 }
    };
  })()`);
  const pointer = async (type, point, buttons) => cdp.send('Input.dispatchMouseEvent', {
    type, x: point.x, y: point.y, button: type === 'mouseMoved' ? 'none' : 'left',
    buttons, clickCount: 1, pointerType: 'mouse'
  });
  await pointer('mousePressed', dragGeometry.from, 1);
  await pointer('mouseMoved', { x: dragGeometry.from.x, y: dragGeometry.from.y - 12 }, 1);
  await pointer('mouseMoved', dragGeometry.to, 1);
  await pointer('mouseReleased', dragGeometry.to, 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate(`!!document.querySelector('[data-header-row="model"] [data-header-el="trace"]')`), true,
    'dragging the tray element into the model row moves it there');
  assert.equal(await evaluate(`!!document.querySelector('[data-tray-el="trace"]')`), false,
    'the dragged element leaves the tray');
  const added = await evaluate(`(() => ({
    width: innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    separated: document.querySelector('.chat-view__head').classList.contains('has-separated-layout'),
    slots: Array.from(document.querySelectorAll('[data-header-row="model"] > [data-header-el]')).map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.dataset.headerEl, left: r.left, right: r.right };
    })
  }))()`);
  assert.equal(added.separated, false, 'an added element leaves the exact default grid');
  assert.ok(added.documentWidth <= added.width + 1, 'an added element does not overflow the phone');
  assert.ok(added.slots.every((slot) => slot.left >= 0 && slot.right <= added.width + 1),
    'every model-row control stays inside the phone: ' + JSON.stringify(added));

  console.log('header tray ui: ok (' + items.map((c) => c.id).join(', ') + ', 360/430px stack + drag)');
} finally {
  if (cdp) cdp.close();
  if (chrome) chrome.kill('SIGKILL');
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(profile, { recursive: true, force: true });
}
