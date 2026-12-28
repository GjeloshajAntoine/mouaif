// Exercise the mounted ChatHeader in the Docker review app and existing debug Chrome.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createCdp } from './lib/capture-fixture.js';
import { populateReviewTab } from './fixtures/populated-ui.mjs';

const chrome = 'http://127.0.0.1:9222/json';
const tab = await (await fetch(chrome + '/new?about:blank', { method: 'PUT' })).json();
const url = 'http://127.0.0.1:5732/#/chat/review0?projectDir=%2Fworkspace%2Fexample';
let cdp;
try {
  cdp = await createCdp(tab.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  // Persist drops across reloads without changing another review tab's layout.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    // A pending update banner can shift the header by 40px midway through a gesture.
    delete Navigator.prototype.serviceWorker;
    Object.defineProperty(window, 'localStorage', { value: sessionStorage });
    (${populateReviewTab})();
  ` });
  const run = async expression => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const until = async expression => {
    for (let i = 0; i < 80; i++) {
      if (await run(expression)) return;
      await wait(100);
    }
    assert.fail(expression);
  };
  const box = selector => run(`document.querySelector('${selector}').getBoundingClientRect().toJSON()`);
  const slot = id => box(`[data-header-el="${id}"], [data-tray-el="${id}"]`);
  const top = () => run(`Array.from(document.querySelectorAll('[data-header-row="top"] [data-header-el]'), e => e.dataset.headerEl)`);
  const center = r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  const ready = `document.querySelector('.chat-view__usage-summary')?.textContent.includes('840') && document.querySelector('.mp__id')?.textContent.includes('local/')`;
  const ghost = '.chat-header-editor__ghost';
  const checkSpacing = async (head, title) => {
    const model = await slot('model');
    const gear = await slot('settings');
    assert.equal(model.top, title.top, 'long model label shrinks before wrapping');
    assert.equal(gear.top, title.top, 'settings stays at the upper right');
    assert.equal(gear.right, head.right - 8);
    assert.equal((await slot('tools')).top - gear.bottom, 4);
    assert.equal((await slot('thinking')).left, title.left, 'single control still lines up with title');
    assert.equal((await box('.chat-view__head')).height, head.height, 'moving model adds no empty rows');
  };
  for (const width of [360, 430, 1024]) {
    const mobile = width < 720;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await cdp.send('Page.navigate', { url });
    await until(ready);
    const pointer = (phase, point) => mobile
      ? cdp.send('Input.dispatchTouchEvent', { type: 'touch' + phase, touchPoints: phase === 'End' ? [] : [point] })
      : cdp.send('Input.dispatchMouseEvent', { type: { Start: 'mousePressed', Move: 'mouseMoved', End: 'mouseReleased' }[phase], button: 'left', buttons: phase === 'End' ? 0 : 1, ...point });
    const drag = async (id, point) => {
      await pointer('Start', center(await slot(id)));
      await until(`!!document.querySelector('[data-header-tray]')`);
      await pointer('Move', point);
      await until(`!!document.querySelector('${ghost}')`);
      const preview = await box(ghost);
      assert.ok(preview.left >= 0 && preview.right <= width && preview.top >= 0, JSON.stringify(preview));
      await pointer('End', point);
      await until(`!document.querySelector('${ghost}')`);
    };
    const usage = await slot('usage');
    const title = await slot('title');
    const head = await box('.chat-view__head');
    const picker = await slot('model');
    const thinking = await slot('thinking');
    assert.equal(picker.top, thinking.top, 'default controls share a line');
    assert.equal(thinking.left - picker.right, 4, 'compact gap between controls');
    assert.equal(usage.top - title.bottom, 2, 'compact gap above usage');
    assert.equal(picker.top - usage.bottom, 2, 'compact gap below usage');
    await drag('model', { x: title.right - 12, y: usage.y + 6 });
    assert.deepEqual(await top(), ['title', 'usage', 'model', 'settings', 'tools']);
    await checkSpacing(head, title);
    await drag('model', center(await box('[data-header-tray]')));
    assert.ok(await run(`!!document.querySelector('[data-tray-el="model"]')`));
    assert.equal((await slot('model')).top, (await slot('trace')).top, 'tray picker fits beside Trace');
    const gear = await slot('settings');
    await drag('model', { x: gear.right - 2, y: gear.y + 2 });
    const saved = ['title', 'usage', 'model', 'settings', 'tools'];
    assert.deepEqual(await top(), saved);
    await run(`document.querySelector('.chat-header-tray__btn--done').click()`);
    await cdp.send('Page.reload');
    await wait(300);
    await until(ready);
    assert.deepEqual(await top(), saved);
    await checkSpacing(head, title);
    await drag('title', { x: 2, y: 380 });
    assert.deepEqual(await top(), saved, 'outside drop cancels');
    // Both pickers fit beside the title even at 360px. The old 96px
    // bases forced Thinking onto another line before either label shrank.
    await drag('thinking', { x: gear.right - 2, y: gear.y + 2 });
    assert.deepEqual(await top(), ['title', 'usage', 'model', 'thinking', 'settings', 'tools']);
    const compactModel = await slot('model');
    const compactThinking = await slot('thinking');
    assert.equal(compactModel.top, title.top);
    assert.equal(compactThinking.top, title.top, 'no extra line in a crowded top row');
    assert.ok(compactModel.right <= compactThinking.left && compactThinking.right <= gear.left,
    'controls stay clear of each other and the icon rail');
    await run(`document.querySelector('.chat-header-tray__btn').click()`);
    assert.deepEqual(await top(), ['title', 'usage', 'settings', 'tools']);
    await run(`document.querySelector('.chat-header-tray__btn--done').click()`);
    console.log(`PASS ${width}px ${mobile ? 'touch' : 'mouse'}: held drag, tray, edge preview, persistence, cancel and reset`);
  }
} finally {
  cdp?.close();
  await fetch(chrome + '/close/' + tab.id);
}
