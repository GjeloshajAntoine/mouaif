// Run against compose.ui-review.yaml and the existing debug Chrome. Own only
// this tab; use unsaved forms, never save a hook, prompt or MCP permission.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createCdp } from './lib/capture-fixture.js';

const chrome = 'http://127.0.0.1:9222/json';
const base = 'http://127.0.0.1:5732/';
const project = '?projectDir=%2Fworkspace%2Fexample';
const tab = await (await fetch(chrome + '/new?about:blank', { method: 'PUT' })).json();
let cdp;
try {
  cdp = await createCdp(tab.webSocketDebuggerUrl);
  const run = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw Error(exceptionDetails.exception.description);
    return result.value;
  };
  const until = async (expression) => {
    for (let i = 0; i < 80; i++) {
      if (await run(expression)) return;
      await wait(100);
    }
    assert.fail(`Timed out: ${expression}`);
  };
  const open = async (route, selector) => {
    await run(`location.hash = '#/${route}'`);
    await until(`!!document.querySelector('${selector}')?.getClientRects().length`);
  };
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.send('Page.navigate', { url: base + '#/chats' });
  await until(`!!document.querySelector('.page-bar__add')`);
  // Read-only fixtures for the server card and chat dock, scoped to this tab.
  await run(`(() => {
    const original = window.fetch;
    window.fetch = (url, init) => {
      if (String(url).startsWith('/api/chats/visual-test/hooks?')) {
        return Promise.resolve(Response.json({ hooks: [{ status: 'paused', hook: {
          id: 'preview', event: 'tool.before', handler: { kind: 'command', command: '' }
        } }] }));
      }
      if (String(url).startsWith('/api/mcp/servers?projectDir=')) {
        return Promise.resolve(Response.json({ servers: [{
          id: 'preview', name: 'A very long server name for testing permissions', enabled: false, scope: 'project'
        }] }));
      }
      return original(url, init);
    };
  })()`);
  for (const width of [360, 430]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, mobile: true, deviceScaleFactor: 1 });
    await open('chats', '.page-bar__add');
    assert.ok(await run(`(() => {
      const add = document.querySelector('.page-bar__add');
      const r = add.getBoundingClientRect(), style = getComputedStyle(add);
      return r.height === 26 && r.width - 2 * parseFloat(style.borderWidth) >= 26 && [-21, 21].every(x => [-21, 21].every(y =>
        add.contains(document.elementFromPoint(r.x + r.width / 2 + x, r.y + r.height / 2 + y))));
    })()`), 'compact plus has a 26px face and a 44px target');

    const network = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
    await cdp.send('Network.emulateNetworkConditions', { ...network, offline: true });
    try {
      await until(`!!document.querySelector('.pwa-banner--offline')`);
      assert.ok(await run(`(() => {
      const banner = document.querySelector('.pwa-banner--offline');
      const strip = document.querySelector('.app__ios-top-strip');
      strip.style.pointerEvents = 'auto';
      const top = document.elementFromPoint(innerWidth / 2, 4);
      strip.style.removeProperty('pointer-events');
      const retry = banner.querySelector('button');
      return banner.contains(top) && retry.offsetHeight === 26 && parseFloat(getComputedStyle(retry, '::after').height) >= 44;
      })()`), 'the status-bar strip paints behind the banner even without animation');
    } finally {
      await cdp.send('Network.emulateNetworkConditions', { ...network, offline: false });
    }
    await until(`!document.querySelector('.pwa-banner--offline')`);

    let reference;
    for (const [page, title] of [
      ['providers', 'Providers'], ['access', 'Access & passkeys'], ['dictation', 'Dictation'],
      ['live-voice', 'Live voice'], ['extensions', 'Extensions'], ['extensions/hooks', 'Hooks'],
      ['mcp', 'MCP · App defaults']
    ]) {
      await open('settings/' + page, '.view-head');
      await until(`document.querySelector('.view-title')?.textContent === '${title}'`);
      const intro = await run(`(() => {
        const node = document.querySelector('.app__main > section:not([hidden]) .hint');
        const s = getComputedStyle(node), box = node.getBoundingClientRect();
        return [s.fontSize, s.lineHeight, s.color, box.left, box.top - document.querySelector('.view-head').getBoundingClientRect().bottom];
      })()`);
      reference ??= intro;
      assert.deepEqual(intro, reference, `${page} intro matches Providers`);
    }
    assert.ok(await run(`(() => {
      const radios = [...document.querySelectorAll('.mcp-hub__gate-card input')];
      const actions = [...document.querySelectorAll('.mcp-hub__cta')];
      return radios.length === 3 && radios.every(e => e.offsetHeight >= 38 && e.offsetWidth >= 44 && e.nextElementSibling.offsetHeight === 22) &&
        actions.length === 2 && actions.every(e => e.offsetHeight === 26 && e.offsetWidth >= 44 && parseFloat(getComputedStyle(e, '::after').height) >= 44);
    })()`), 'MCP actions and permission targets');
    for (const [path, selector] of [
      ['mcp', '.mcp__row'], ['mcp/preview', '.mcp-edit .mcp-hub__gate-card'],
      ['notifications', '.settings-notifications__actions'], ['pricing', '.pricing__copy']
    ]) {
      await open('settings/' + path + (path.startsWith('mcp') ? project : ''), selector);
      assert.ok(await run(`(() => {
        const section = document.querySelector('.app__main > section:not([hidden])');
        const actions = [...section.querySelectorAll('.btn--small')];
        return section.scrollWidth <= section.clientWidth && actions.every(e => e.offsetHeight === 26 && e.offsetWidth >= 44 &&
          parseFloat(getComputedStyle(e, '::after').height) >= (e.closest('.mcp__card-controls') ? 34 : 44)) &&
          [...section.querySelectorAll('.mcp__card-auth input')].every(e => e.offsetHeight >= 34 && e.offsetWidth >= 44);
      })()`), `${path} actions fit the viewport and meet the touch minimum`);
    }

    for (const [page, label, button] of [
      ['actions/new' + project, 'Action type'], ['mcp/new' + project, 'MCP transport'],
      ['extensions/hooks', 'Handler', 'New hook'], ['prompts' + project, 'Prompt scope', '+ New prompt']
    ]) {
      const group = `.seg[aria-label="${label}"]`;
      if (button) {
        await open('settings/' + page, page === 'extensions/hooks' ? '.settings-hooks' : '.view-head button');
        const find = `[...document.querySelectorAll('button')].find(e => e.textContent === '${button}')`;
        await until(`!!${find}`);
        await run(`${find}.click()`);
      } else await open('settings/' + page, group);
      await until(`!!document.querySelector('${group}')`);
      await run(`document.querySelector('${group}').scrollIntoView({block:'center'})`);
      const [x, y, valid] = await run(`(() => {
        const rail = document.querySelector('${group}'), inputs = [...rail.querySelectorAll('input')];
        const rect = rail.getBoundingClientRect(), last = inputs.at(-1).getBoundingClientRect();
        return [last.right - 12, last.top + 22, rect.right <= innerWidth && rect.right - last.right <= 4 &&
          inputs.every(e => e.offsetHeight >= 44 && e.offsetWidth >= 44 && e.nextElementSibling.offsetHeight === 26 && e.nextElementSibling.scrollWidth <= e.nextElementSibling.clientWidth)];
      })()`);
      assert.ok(valid, `${width}: ${label} fills its row with readable touch targets`);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(`document.querySelector('${group} label:last-child input').checked`);
      await run(`document.querySelector('${group} input:checked').focus()`);
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
      await until(`document.querySelector('${group} .seg__item--on input')?.matches(':focus-visible:checked') && !document.querySelector('${group} label:last-child input').checked`);
    }
    await open('chat/visual-test' + project, '.hooks-dock button');
    await run(`document.querySelector('.hooks-dock button').click()`);
    await until(`!!document.querySelector('.hooks-panel')`);
    await run(`[...document.querySelectorAll('.hooks-panel button')].find(e => e.textContent === 'New hook for this chat').click()`);
    await until(`!!document.querySelector('.hooks-panel .seg--fill')`);
    assert.ok(await run(`(() => {
      const rail = document.querySelector('.hooks-panel .seg--fill');
      return rail.scrollWidth === rail.clientWidth && rail.offsetHeight === 44;
    })()`), 'chat hook editor uses the same full-width choices');
    console.log(`PASS ${width}px: add target, Settings notes, MCP actions, four form controls and chat hook editor`);
  }
} finally {
  cdp?.close();
  await fetch(chrome + '/close/' + tab.id);
}
