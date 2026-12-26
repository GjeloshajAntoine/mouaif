// Exercise the built Docker UI in one tab of the existing debug Chrome.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createCdp } from './lib/capture-fixture.js';
import { populateReviewTab } from './fixtures/populated-ui.mjs';

const chrome = 'http://127.0.0.1:9222/json';
const base = 'http://127.0.0.1:5732/';
const project = '?projectDir=%2Fworkspace%2Fexample';
const tab = await (await fetch(chrome + '/new?about:blank', { method: 'PUT' })).json();
let cdp;
try {
  cdp = await createCdp(tab.webSocketDebuggerUrl);
  const errors = [];
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => errors.push(e.exception?.description || e.text));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${populateReviewTab})()` });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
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
    assert.fail(`${await run('location.hash')}: ${expression} ${errors.join('\n')} ${await run('document.body.innerText.slice(0, 400)')}`);
  };
  const one = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const visible = selector => until(`!!${one(selector)}?.getClientRects().length`);
  const open = async (path, selector) => {
    await run(`location.hash = ${JSON.stringify('#/' + path)}`);
    await visible(selector);
    await until(`location.hash === ${JSON.stringify('#/' + path)}`);
    assert.ok(await run(`document.querySelector('.app__main > section:not([hidden])').scrollWidth <= innerWidth`), path);
  };
  const targets = async selector => {
    const sizes = await run(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.offsetWidth).map(e => [e.offsetWidth, e.offsetHeight])`);
    assert.ok(sizes.length && sizes.every(([w, h]) => w >= 44 && h >= 44), `${selector}: ${JSON.stringify(sizes)}`);
  };
  const click = async selector => {
    await visible(selector);
    await run(`${one(selector)}.click()`);
  };
  const tap = async selector => {
    await visible(selector);
    await run(`${one(selector)}.scrollIntoView({block:'center', inline:'nearest'})`);
    await wait(100);
    const point = await run(`(() => {
      const e = ${one(selector)}, r = e.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return e.contains(document.elementFromPoint(x, y)) && {x, y};
    })()`);
    assert.ok(point, `Obstructed: ${selector}`);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  for (const [width, font] of [[360, 16], [430, 16], [360, 20], [1024, 16]]) {
    const mobile = width < 720;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, mobile, deviceScaleFactor: 1 });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    const press = mobile ? tap : click;
    await cdp.send('Page.navigate', { url: base + `?review=${width}-${font}#/chats` });
    await visible('.project-card__chat-title--draft');
    await run(`document.documentElement.style.fontSize = '${font}px'`);
    await visible('.project-card__chats-empty');
    await open('settings/projects', '.sprojects__row');
    await open('settings/providers', '.provider-row__health');
    await until(`document.querySelectorAll('.provider-row').length === 2`);
    for (const [page, selector] of [['agents', '[aria-label="Agents"] .prompt-row'],
      ['actions', '.prompt-row:nth-child(2)'], ['prompts', '.prompts__textarea'], ['mcp', '.mcp__row--off']]) {
      await open('settings/' + page + project, selector);
    }
    if (mobile) await targets('.mcp-hub__batch button');
    await open('settings/tags' + project, '.tags__badge--missing');
    await visible('.tags__row.is-binary');
    await targets('.tags__row-head button, .tags__toggle, .tags__excerpt-num');
    assert.ok(await run(`[...document.querySelectorAll('.tags__row')].every(e => e.scrollHeight <= e.clientHeight) &&
      [...document.querySelectorAll('.tags__controls')].every(e => e.scrollWidth <= e.clientWidth)`), 'tag controls are not clipped');
    await press('[aria-label="Remove tagging for missing.js"]');
    await until(`!document.querySelector('.tags__badge--missing') && document.querySelectorAll('.tags__chip').length === 2`);
    await run(`document.querySelector('.tags__list').scrollTop = 100000`);
    await until(`document.querySelector('.tags__list').innerText.includes('example-9.js') && document.querySelectorAll('.tags__row').length < 16`);

    await open('chat/review0' + project, 'button.tool-card__head');
    await visible('.chat-msg table');
    await until(`document.querySelectorAll('.chat-view__virtual-row').length < 60 && document.querySelector('.chat-view__usage-summary').textContent.includes('840')`);
    if (mobile) await targets('button.tool-card__head');
    await press('button.tool-card__head');
    await visible('.tool-card.is-expanded');
    await until(`document.querySelector('.tool-card.is-expanded').innerText.includes('Hello, world!')`);
    await press('button.tool-card__head');
    await until(`!document.querySelector('.tool-card.is-expanded')`);
    await press('.chat-view__chat-switcher-trigger');
    await visible('.chat-view__chat-switcher-item.is-current');
    await targets('.chat-view__chat-switcher-item');
    await press('.chat-view__chat-switcher-trigger');
    await press('.tool-popup__trigger');
    await visible('.tool-popup__close');
    await targets('.tool-popup__close');
    await press('.tool-popup__close');
    for (const [label, selector] of [['Files', '.fe__row'], ['Artifacts', '.artifacts__row'],
      ['Preview', '.wp__prompt-input'], ['Screen capture', '.capture__segments'], ['Git', '.gm__file-toggle'], ['Cli', '.cli__key-expand']]) {
      await press('.file-toolbar__trigger');
      await visible('.file-toolbar__menu');
      const index = await run(`[...document.querySelectorAll('.file-toolbar__menu > *')].findIndex(e => e.textContent.includes('${label}'))`);
      assert.notEqual(index, -1, label);
      await press(`.file-toolbar__menu > :nth-child(${index + 1})`);
      await visible(selector);
      const close = '[role="dialog"] [aria-label^="Close"]';
      if (mobile) await targets(close);
      if (label === 'Files') {
        if (mobile) await targets('.fe__head button');
        await press('[aria-label="Filter files"]');
        await visible('.fe__filter-input');
        if (mobile) await targets('.fe__filter-input');
        await click('.fe__row:last-child');
        await visible('.fe__editor-host .cm-editor');
        assert.ok(await run(`document.querySelector('.fe__save-btn').disabled`));
      } else if (label === 'Artifacts') {
        await press('.artifacts__scope label:last-child input');
        await visible('.artifacts__empty');
      } else if (label === 'Git') {
        await press(selector);
        await visible('.gm__diff');
      } else if (label === 'Screen capture') {
        await press('.capture__segments button:last-child');
        await visible('.capture__segments button:last-child[aria-pressed=true]');
      } else if (label === 'Cli') {
        await press(selector);
        await visible('.cli__keys-drawer');
      }
      await press(close);
      await until(`!document.querySelector('[role="dialog"]')`);
    }
    for (const page of ['dictation', 'live-voice']) {
      await open('settings/' + page, '.dictation__target');
      await until(`document.querySelector('.dictation__target').textContent.includes('MobileAccessibility')`);
      assert.ok(await run(`document.querySelector('.dictation__target').scrollWidth <= document.querySelector('.dictation__target').clientWidth`), page);
    }
    await open('inspector', '.inspector__launch');
    await run(`document.querySelector('.inspector__setup-actions button:last-child')?.click()`);
    await click('.inspector__row-target-main');
    await visible('.inspector__browse');
    if (mobile) await targets('.inspector__styles-empty :is(button,input)');
    await click('.inspector__browse');
    await visible('.inspector__styles-elem');
    await visible('.tnav__view');
    if (mobile) await targets('.tnav__view, .tnav__row, button.tnav__crumb, .inspector__styles-override');
    await click('.inspector__styles-override[aria-haspopup=dialog]');
    await visible('.inspector__addprop-btn');
    await targets('.inspector__addprop-btn');
    await press('.inspector__addprop-btn');
    await visible('.inspector__edit-input');
    await visible('.inspector__helpers');
    await press('.inspector__edit-navbtn');
    await visible('.inspector__addprop-search');
    await press('.inspector__edit-navbtn');
    await until(`!document.querySelector('.inspector__edit-sheet')`);
    await click('[data-view=rules]');
    await visible('.inspector__rule-actions [aria-haspopup=dialog]');
    await click('.inspector__rule-actions button:first-child');
    await visible('.rule-editor');
    await until(`document.activeElement?.getAttribute('aria-label') === 'CSS property'`);
    await click('.rule-editor-buttons button:last-child');
    await click('[data-view=computed]');
    await click('.inspector__computed-filter:last-child');
    await visible('.inspector__computed-list .inspector__decl-main');
    if (mobile) await targets('.inspector__computed-list .inspector__decl-main');
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px, ${font}px type: populated settings, tags, chat, six file tools and Inspector`);
  }
} finally {
  cdp?.close();
  await fetch(chrome + '/close/' + tab.id);
}
