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
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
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
  const targets = async (selector, minimum = 44) => {
    const sizes = await run(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.offsetWidth).map(e => [e.offsetWidth, e.offsetHeight])`);
    assert.ok(sizes.length && sizes.every(([w, h]) => w >= minimum && h >= minimum), `${selector}: ${JSON.stringify(sizes)}`);
  };
  // Measure the occupied row, not just its painted content. A 26px face
  // inside 9px margins still doubles the height of a one-line transcript row.
  const rowLimit = async (selector, max) => {
    const heights = await run(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.offsetWidth).map(e => {
      const s = getComputedStyle(e);
      return e.offsetHeight + parseFloat(s.marginTop) + parseFloat(s.marginBottom);
    })`);
    assert.ok(heights.length && heights.every(h => h > 0 && h <= max), `${selector}: ${heights} (max ${max})`);
  };
  // A minimum alone lets a 44px painted button replace a 26px one. Measure
  // the face, then hit-test the extra space above and below it on screen.
  const compact = async (selector, target = 44) => {
    await visible(selector);
    await run(`${one(selector)}.scrollIntoView({block:'center', inline:'nearest'})`);
    await wait(100);
    const result = await run(`(() => {
      const e = ${one(selector)}, r = e.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const edge = ${target} / 2 - 1;
      return { height: r.height, hits: [-edge, edge].every(dy => [-edge, edge].every(dx =>
        e.contains(document.elementFromPoint(x + dx, y + dy)))) };
    })()`);
    assert.ok(result.height === 26 && result.hits, `${selector}: ${JSON.stringify(result)}`);
  };
  const fits = async selector => {
    const overflow = await run(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.offsetWidth && e.scrollWidth > e.clientWidth + 1).map(e => [e.className,e.scrollWidth,e.clientWidth])`);
    assert.deepEqual(overflow, [], selector);
  };
  const filter = (selector, text) => run(`(() => { const e = ${one(selector)}; e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input',{bubbles:true})); })()`);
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
  // `node scripts/test-populated-ui.mjs 360-16` checks one layout, so the
  // four can be split over separate runs.
  const only = process.argv.slice(2);
  const layouts = [[360, 16], [430, 16], [360, 20], [1024, 16]].filter(l => !only.length || only.includes(l.join('-')));
  assert.ok(layouts.length, 'unknown layout ' + only);
  for (const [width, font] of layouts) {
    const mobile = width < 720;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, mobile, deviceScaleFactor: 1 });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    const press = mobile ? tap : click;
    await cdp.send('Page.navigate', { url: base + `?review=${width}-${font}#/chats` });
    await visible('.project-card__chat-title--draft');
    await run(`document.documentElement.style.fontSize = '${font}px'`);
    await visible('.project-card__chats-empty');
    await compact('.page-bar__add');
    await open('settings/projects', '.sprojects__row');
    await open('settings/providers', '.provider-row__health');
    await until(`document.querySelectorAll('.provider-row').length === 2`);
    for (const [page, selector] of [['agents', '[aria-label="Agents"] .prompt-row'],
      ['actions', '.prompt-row:nth-child(2)'], ['prompts', '.prompts__textarea'], ['mcp', '.mcp__row--off']]) {
      await open('settings/' + page + project, selector);
    }
    await visible('.mcp__row--errored .mcp__row-err');
    await fits('.mcp__row-name, .mcp__card-controls, .mcp__row-actions, .mcp__row-err');
    await compact('.mcp-hub__batch [aria-label="Refresh servers"]');
    await compact('.mcp__row--ready [aria-label="Refresh tools"]', 34);
    // Limits from the original populated phone layout, including wrapped actions.
    if (font === 16) await rowLimit('.mcp-hub__list-bar', 126);
    if (font === 16) await rowLimit('.mcp__row--ready', 144);
    await press('.mcp-hub__app-summary');
    await compact('.instant-mcp-app button[type=submit]');
    await press('.mcp-hub__app-summary');
    await filter('.mcp-hub__search', 'no-such-tool');
    await visible('.mcp__empty');
    await press('.mcp-hub__search-clear');
    await press('.mcp__row--ready .mcp__tools-toggle');
    await visible('.mcp__drawer-item');
    const permissions = async (scope, first) => {
      await until(`document.querySelectorAll('${scope} .seg').length === 5`);
      await targets(scope + ' input[type=radio]');
      await fits(`${scope}, ${scope} .seg, ${scope} .seg__pill`);
      await until(`Array.from(document.querySelectorAll('${scope} .seg__item--on input'), e => e.value).join(',') === '${first},off,allow,ask,inherit'`);
      assert.ok(await run(`[...document.querySelectorAll('${scope} .seg__pill')].every(e => e.offsetHeight === 22)`));
      if (font === 16) await rowLimit(scope + ':first-child', scope === '.mcp__drawer-item' ? 59 : 96);
    };
    await permissions('.mcp__drawer-item', 'inherit');
    await press('.mcp__drawer-item input[value=off]');
    await permissions('.mcp__drawer-item', 'off');
    await press('.mcp__row--ready .mcp__row-main');
    await visible('.mcp__tools-filter');
    await permissions('.mcp__tools-row', 'off');
    await press('.mcp__tools-row input[value=inherit]');
    await permissions('.mcp__tools-row', 'inherit');
    await filter('.mcp__tools-filter', 'lookup_');
    await until(`document.querySelectorAll('.mcp__tools-row').length === 1`);
    await fits('.mcp-edit, .mcp__tools-row, .mcp__tools-head');
    await open('settings/tags' + project, '.tags__badge--missing');
    await visible('.tags__row.is-binary');
    await targets('.tags__toggle, .tags__excerpt label');
    await rowLimit('.tags__virtual-slot', 156);
    await compact('.tags-view .page-bar .btn');
    const start = '[aria-label="Start line for src/greeting.js"]';
    assert.equal(await run(`${one(start)}.offsetHeight`), 26);
    await press(start);
    await run(`${one(start)}.value = '2'; ${one(start)}.dispatchEvent(new Event('change', { bubbles: true }))`);
    await until(`fetch('/api/projects/review/tags').then(r => r.json()).then(b => b.tags['src/greeting.js'].excerpt.start === 2)`);
    await compact('[aria-label="Remove tagging for missing.js"]');
    await compact('.tags__chip-x[aria-label^="Remove tag Mobile"]');
    await press('.tags__chip-x[aria-label^="Remove tag Mobile"]');
    await until(`document.querySelectorAll('.tags__chip').length === 6`);
    assert.ok(await run(`[...document.querySelectorAll('.tags__row')].every(e => e.scrollHeight <= e.clientHeight) &&
      [...document.querySelectorAll('.tags__controls')].every(e => e.scrollWidth <= e.clientWidth)`), 'tag controls are not clipped');
    await press('[aria-label="Remove tagging for missing.js"]');
    await until(`!document.querySelector('.tags__badge--missing') && document.querySelectorAll('.tags__chip').length === 5`);
    await run(`document.querySelector('.tags__list').scrollTop = 100000`);
    await until(`document.querySelector('.tags__list').innerText.includes('example-9.js') && document.querySelectorAll('.tags__row').length < 16`);

    await open('chat/review0' + project, 'button.tool-card__head');
    await visible('.chat-msg table');
    await until(`document.querySelectorAll('.chat-view__virtual-row').length < 60 && document.querySelector('.chat-view__usage-summary').textContent.includes('840')`);
    await visible('.tool-card--progress [role=progressbar][aria-valuenow="100"]');
    const rich = '.chat-view__rich-tool .tool-card__head[role=button]';
    const disclosureRows = '.chat-view__virtual-row:has(.tool-card__head.tap-target)';
    await rowLimit(disclosureRows, Math.ceil(font * .72 * 1.25) + 8);
    await press(rich);
    await visible('.chat-view__rich-tool .is-expanded .tool-card__body');
    await press(rich);
    await until(`!document.querySelector('.chat-view__rich-tool .is-expanded')`);
    await rowLimit(disclosureRows, Math.ceil(font * .72 * 1.25) + 8);
    await press('button.tool-card__head');
    await visible('.tool-card.is-expanded');
    await until(`document.querySelector('.tool-card.is-expanded').innerText.includes('Hello, world!')`);
    await press('button.tool-card__head');
    await until(`!document.querySelector('.tool-card.is-expanded')`);
    await press('.chat-view__chat-switcher-trigger');
    await visible('.chat-view__chat-switcher-item.is-current');
    await until(`document.querySelectorAll('.chat-view__chat-switcher-item').length > 1`);
    await rowLimit('.chat-view__chat-switcher-item', 40);
    await compact('.chat-view__chat-switcher-item.is-current', mobile ? 40 : 26);
    await compact('.chat-view__chat-switcher-item:last-of-type', mobile ? 40 : 26);
    await press('.chat-view__chat-switcher-trigger');
    await press('.tool-popup__trigger');
    await visible('.tool-popup__close');
    await compact('.tool-popup__close');
    await rowLimit('.tool-popup__head', 45);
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
      if (mobile && label !== 'Files') await targets(close);
      if (label === 'Files') {
        await compact('.fe__head [aria-label="Close"]', 26);
        await compact('[aria-label="Filter files"]', 30);
        await press('[aria-label="Edit folder path"]');
        await visible('.fe__path-input');
        await rowLimit('.fe__path-input', 26);

        // The desktop icon hit areas extend half a gap into the bar padding.
        await fits('.fe__head');
        assert.ok(await run(`(() => {
          const row = document.querySelector('.fe__path-row'), r = row.getBoundingClientRect();
          return [...row.querySelectorAll('button, input')].every(e => {
            const b = e.getBoundingClientRect();
            return b.width > 0 && b.left >= r.left && b.right <= r.right;
          });
        })()`), 'folder path and all actions fit the row');
        await press('[aria-label="Cancel path edit"]');
        await press('[aria-label="Filter files"]');
        await visible('.fe__filter-input');
        await rowLimit('.fe__filter-input', 26);
        await rowLimit('.fe__head', 98);
        await click('.fe__row:last-child');
        await visible('.fe__editor-host .cm-editor');
        assert.ok(await run(`document.querySelector('.fe__save-btn').disabled`));
      } else if (label === 'Artifacts') {
        await targets('.artifacts__scope input');
        await compact('.artifacts__actions .btn');
        await press('.artifacts__list li:first-child button');
        await visible('.artifacts__link');
        await fits('.artifacts__body, .artifacts__actions, .artifacts__actions .btn');
        await press('.artifacts__actions .btn--danger');
        await visible('.artifacts__confirm');
        await press('.artifacts__confirm button:first-child');
        await press('[aria-label="Back to all artifacts"]');
        await press('.artifacts__list li:nth-child(2) button');
        await visible('.artifacts__empty');
        await press('[aria-label="Back to all artifacts"]');
        await press('.artifacts__list li:last-child button');
        await until(`document.querySelector('.artifacts__body').innerText.includes('Open as app')`);
        await press('[aria-label="Back to all artifacts"]');
        await press('.artifacts__scope label:last-child input');
        await visible('.artifacts__empty:not([role=status])');
        await press('.artifacts__actions button:last-child');
        await visible('.artifacts__body button[type=submit]:disabled');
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
    // A schedule, webhook and open hooks used to push Close and the
    // composer below the viewport. The panels share one scroll region.
    await open('chats', '.project-card__chat-title--draft');
    await open('chat/review1' + project, '.hooks-dock');
    const stack = one('.chat-view__dock-panels');
    const hooks = '.hooks-dock button';
    const chatPanel = '.hooks-panel[aria-label^="This chat"]';
    for (const [toggle, panel] of [
      ['.run-dock--running [aria-label^="Show or edit"]', '.run-prompt'],
      ['.run-dock--running [aria-label^="Show the scheduled"]', '.run-list'],
      ['.webhook-dock[aria-label="Webhook"] [aria-expanded]', '.webhook-panel[aria-label="Webhook"]'],
      ['.project-hooks-bar [aria-expanded]', '.webhook-panel[aria-label^="Project hooks"]'],
      ['.app-context-bar [aria-expanded]', '.webhook-panel[aria-label="App context"]'],
      [hooks, chatPanel]
    ]) {
      await press(toggle);
      await visible(panel);
      await until(`(() => {
      const top = ${one(panel)}.getBoundingClientRect().top, box = ${stack}.getBoundingClientRect();
      return top >= box.top - 1 && top + 44 <= box.bottom;
      })()`);
      // The toggle (Close) sits above its panel and stays there while the
      // panel scrolls; it used to open far below, out of view.
      const pinned = `(() => {
      const bar = ${one(toggle)}.closest('.run-dock').getBoundingClientRect(), box = ${stack}.getBoundingClientRect();
      const b = ${one(toggle)}.getBoundingClientRect();
      return bar.top >= box.top - 1 && bar.bottom <= box.bottom && ${one(toggle)}.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      })()`;
      await until(pinned);
      assert.ok(await run(`${one(toggle)}.closest('.run-dock').getBoundingClientRect().bottom <= ${one(panel)}.getBoundingClientRect().top + 1`), toggle + ' is above its panel');
      await run(`${stack}.scrollTop += ${one(panel)}.offsetHeight / 2`);
      assert.ok(await run(pinned), toggle + ' leaves view while its panel scrolls: ' + await run(`JSON.stringify([${stack}, ${one(toggle)}.closest('.run-dock'), ${one(toggle)}, ${one(panel)}].map(e => { const r = e.getBoundingClientRect(); return [r.top, r.bottom, e.scrollTop]; }))`));
    }
    await fits('.chat-view__dock-panels, .webhook-panel, .hooks-panel .hook-card');
    await targets('.hooks-panel .run-dock__btn');
    // Rare actions stay behind More; what the hook does is always in view.
    const labels = `[...document.querySelectorAll('.hooks-panel .hook-card:first-child .run-dock__btn')].map(e => e.textContent).join()`;
    assert.equal(await run(labels), 'Pause,Edit,More');
    await press('.hooks-panel .hook-card:first-child [aria-expanded]');
    await until(labels + ` === 'Pause,Edit,More,Move to all chats,Move to project,Delete'`);
    await fits('.hooks-panel .hook-card');
    assert.deepEqual(await run(`[...${one(chatPanel)}.querySelectorAll('.hook-card:first-child :is(.hook-chip, .hooks-panel__code)')].map(e => e.textContent)`),
      ['Turn finished', 'added by the model', 'node scripts/review.js']);
    assert.deepEqual(await run(`[...${one(chatPanel)}.querySelectorAll('.hook-card:last-child .hook-chip')].map(e => e.textContent)`),
      ['Before a tool runs', 'Shell tools', '/git push.*--force/', 'paused', 'added by the model'], 'filters are highlighted');
    assert.equal(await run(`${one('.hooks-dock .run-dock__meta')}.textContent`), 'Listens on: Turn finished · Before a tool runs (Shell tools, /git push.*--force/)');
    await press('.hooks-panel .hook-card:first-child button:nth-child(2)');
    await visible('.hooks-panel .hook-edit');
    assert.ok(await run(`${stack}.scrollHeight > ${stack}.clientHeight &&
      ${one('.chat-view__transcript')}.clientHeight > 100 &&
      ${one('.chat-view__status-row')}.getBoundingClientRect().bottom <= innerHeight + 1`), 'chat and composer stay in view');
    await press('.hooks-panel .hook-edit__bar button:nth-child(3)');
    await until(`!document.querySelector('.hooks-panel .hook-edit')`);
    await press(hooks);
    await until(`!${one(chatPanel)}`);
    await run(`${stack}.scrollTop = ${stack}.scrollHeight`);
    await until(`${one('.app-context-bar button')}.getBoundingClientRect().bottom <= ${one('.chat-view__mic-btn')}.getBoundingClientRect().top`);
    for (const page of ['dictation', 'live-voice']) {
      await open('settings/' + page, '.dictation__target');
      await until(`document.querySelector('.dictation__target').textContent.includes('MobileAccessibility')`);
      assert.ok(await run(`document.querySelector('.dictation__target').scrollWidth <= document.querySelector('.dictation__target').clientWidth`), page);
    }
    await open('inspector', '.inspector__launch');
    await run(`document.querySelector('.inspector__setup-actions button:last-child')?.click()`);
    await click('.inspector__row-target-main');
    await visible('.inspector__browse');
    const styleTarget = Math.min(44, font * 2.25);
    if (mobile) await targets('.inspector__styles-empty :is(button,input)', styleTarget);
    await click('.inspector__browse');
    await visible('.inspector__styles-elem');
    await visible('.tnav__view');
    await rowLimit('.tnav__bar', 33);
    await rowLimit('.canvas-tree .tnav__row', 26);
    await compact('.canvas-tree .tnav__row.is-sel', 26);
    await compact('.inspector__styles-override', styleTarget);
    await visible('.canvas-property__controls');
    await fits('.canvas-property, .canvas-property__controls');
    if (mobile) await targets('.canvas-property > button:last-of-type, .canvas-property__controls button', styleTarget);
    // A long property can wrap at larger text sizes. Only the name, not
    // empty padding around the control, may make the row taller.
    await rowLimit('.canvas-property__controls', styleTarget);
    await fits('.canvas-property__name code');
    const noExtraSpace = `row.offsetHeight <= Math.max(${styleTarget}, row.querySelector('.canvas-property__name').offsetHeight) + 1`;
    assert.ok(await run(`[...document.querySelectorAll('.canvas-property')].every(row => ${noExtraSpace})`));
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
    if (mobile) await targets('.inspector__computed-list .inspector__decl-main', styleTarget);
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px, ${font}px type: populated settings, tags, chat, six file tools and Inspector`);
  }
} finally {
  cdp?.close();
  await fetch(chrome + '/close/' + tab.id);
}
