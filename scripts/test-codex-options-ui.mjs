// Run against the rebuilt UI review stack and existing debug Chrome only.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createCdp } from './lib/capture-fixture.js';
import { populateReviewTab } from './fixtures/populated-ui.mjs';
import fields from '../src/model-fields.js';
import codex from '../src/ai-codex.js';

const [model] = codex.parseCatalog({ models: [{ slug: 'fixture', visibility: 'list',
  input_modalities: ['text', 'image', 'audio'], supports_image_detail_original: true,
  supported_reasoning_levels: [{ effort: 'max' }, { effort: 'persistent' }],
  service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }], support_verbosity: true }] });
const preferences = { fields: fields.describe('codex', model), scopes: ['chat', 'project', 'app'],
  meta: { catalogLoaded: true, catalogHints: { ...model.catalogHints, inputs: model.inputModalities } } };
function fixture(row, prefs) {
  const previous = window.fetch;
  window.fetch = async (input, init) => {
    const path = new URL(input.url || input, location.href).pathname;
    if (path === '/api/model-preferences') return Response.json(prefs);
    if (path === '/api/ai/models/live') return Response.json({ models: [row] });
    const res = await previous(input, init);
    if (path === '/api/ai/models/providers') return Response.json({ providers: [{ id: 'review', type: 'codex', name: 'Test' }] });
    if (path === '/api/ai/models') return Response.json({ models: [{ ...row, provider: 'review' }] });
    if (path === '/api/chats/review0') {
      const body = await res.json();
      body.chat.modelId = row.id;
      return Response.json(body);
    }
    return res;
  };
}
const chrome = 'http://127.0.0.1:9222/json';
const tab = await (await fetch(chrome + '/new?about:blank', { method: 'PUT' })).json();
let cdp;
try {
  cdp = await createCdp(tab.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${populateReviewTab})();(${fixture})(${JSON.stringify(model)},${JSON.stringify(preferences)})` });
  const run = async expression => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw Error(exceptionDetails.exception.description);
    return result.value;
  };
  const click = async selector => {
    for (let i = 0; i < 60; i++) {
      if (await run(`(() => { const el = document.querySelector('${selector}'); if (el?.offsetWidth) { el.click(); return true; } })()`)) return;
      await wait(100);
    }
    assert.fail(`${selector}: ${await run('document.body.innerText.slice(-320)')}`);
  };
  for (const width of [360, 430]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, mobile: true, deviceScaleFactor: 1 });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:5732/?width=${width}#/chat/review0?projectDir=%2Fworkspace%2Fexample` });
    await click('.mp--chat .mp__trigger');
    await click('[aria-label^="Model options for fixture"]');
    await click('.mo__catalog summary');
    assert.ok(await run(`document.querySelector('.mo__catalog').innerText.includes('Ultrafast')`));
    assert.ok(await run(`document.querySelector('.mo__catalog').innerText.includes('Persistent') && !document.querySelector('.mo option[value="persistent"]') && !!document.querySelector('.mo option[value="max"]')`));
    assert.ok(await run(`document.querySelector('.mo__body').scrollWidth <= document.querySelector('.mo__body').clientWidth`));
    assert.ok(await run(`[...document.querySelectorAll('.mo select')].every(e => e.offsetHeight >= 44)`));
    await run(`for (const value of ['ultrafast', 'original']) { const e = document.querySelector('.mo option[value="'+value+'"]').parentElement; e.value = value; e.dispatchEvent(new Event('change', {bubbles:true})); }`);
    await wait(100);
    assert.ok(await run(`!document.querySelector('.mo .btn--primary').disabled`));
    assert.ok(await run(`document.querySelector('.chat-view__image-input').accept.includes('audio/mpeg')`));
    console.log('PASS Codex picker and audio input at', width);
  }
} finally {
  cdp?.close();
  await fetch(chrome + '/close/' + tab.id);
}
