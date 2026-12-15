// Browser regression: a progress card sits at its own place in the
// conversation, in the MOUNTED transcript.
//
// The chat renders through the virtualized `TranscriptView` (state.messages →
// normalizeTranscriptRows → TranscriptRowView). `updateProgressCard` used to
// build a DOM card and append it to the transcript element, which put it AFTER
// the virtual spacer — i.e. below every conversation row. Every progress bar
// therefore piled up at the bottom of the chat, detached from the call it
// reported on, and a new one appeared per reconnect.
//
// This fixture mounts the real TranscriptView with the real stylesheet and
// asserts:
//   1. a `report_progress` row renders as a progress card inside its own
//      virtual row, between the rows that surround it in the conversation;
//   2. no progress card ends up outside the virtual spacer;
//   3. a live `progress_update` frame moves the bar on that row (through
//      liveTailStore), and does not add a second card;
//   4. the settled result keeps the same single card and its final level.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { findChrome, createCdp, freePort } = require('./lib/capture-fixture.js');

const contents = `
import { h, render } from 'preact';
import { useState, useRef } from 'preact/hooks';
import { TranscriptView } from './frontend/src/components/chat/TranscriptView.jsx';
import { createLiveTailStore } from './frontend/src/components/chat/transcriptModel.js';
import './frontend/src/style.css';

const liveTailStore = createLiveTailStore();
import { handleSubagentStreamEvent } from './frontend/src/components/chat/transcript.js';
const scrollRef = { current: null };
const chatRefs = { transcript: scrollRef, liveTailStore, _suspendScrollPin: true };
const messages = [
  { role: 'user', seq: 1, content: 'Build the project', ts: new Date().toISOString() },
  { role: 'tool', phase: 'call', toolCallId: 'p1', name: 'report_progress', seq: 2,
    args: { title: 'Building project', current: 1, total: 4, status: 'running', message: 'Compiling' } },
  { role: 'tool', phase: 'result', toolCallId: 'p1', name: 'report_progress', seq: 3, ok: true,
    content: JSON.stringify({ title: 'Building project', current: 2, total: 4, status: 'running', message: 'Linking' }) },
  { role: 'assistant', seq: 4, content: 'First answer', modelId: 'fixture', ts: new Date().toISOString() },
  { role: 'tool', phase: 'call', toolCallId: 'p2', name: 'report_progress', seq: 5,
    args: { title: 'Running tests', current: 0, total: 2, status: 'running' } },
  { role: 'tool', phase: 'result', toolCallId: 'p2', name: 'report_progress', seq: 6, ok: true,
    content: JSON.stringify({ title: 'Running tests', current: 2, total: 2, status: 'completed', message: 'All green' }) },
  // A third report with no result yet: the in-flight case a live frame drives.
  { role: 'tool', phase: 'call', toolCallId: 'p3', name: 'report_progress', seq: 7,
    args: { title: 'Packaging', current: 1, total: 4, status: 'running' } }
];

function Fixture() {
  const [msgs, setMessages] = useState(messages);
  window.setMessages = setMessages;
  return h(TranscriptView, {
    chatRefs,
    messages: msgs,
    defaultModelId: 'fixture',
    scrollRef,
    liveTailStore
  });
}
render(h(Fixture), document.getElementById('root'));

window.fixture = {
  frame: (eventName, data) => handleSubagentStreamEvent({ eventName }, { parentCallId: 'parent', ...data }, chatRefs),
  liveTailStore,
  scrollRef,
  cards: () => Array.from(document.querySelectorAll('.tool-card--progress')),
  rows: () => Array.from(document.querySelectorAll('.chat-view__virtual-row')),
  outside: () => Array.from(document.querySelectorAll('.chat-view__transcript > .tool-card--progress'))
};
window.ready = true;
`;

const bundle = await build({
  stdin: { contents, resolveDir: process.cwd(), loader: 'jsx' },
  bundle: true, write: false, outdir: '/tmp/mouaif-progress-row',
  format: 'esm',
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' }
});
const files = Object.fromEntries(bundle.outputFiles.map((file) => [
  file.path.endsWith('.css') ? '/app.css' : '/app.js', file.text
]));

const server = http.createServer((req, res) => {
  if (files[req.url]) {
    res.writeHead(200, { 'Content-Type': req.url.endsWith('.css') ? 'text/css' : 'text/javascript' });
    res.end(files[req.url]);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<link rel="stylesheet" href="/app.css"></head>'
    + '<body><div id="root" style="height:100dvh"></div><script type="module" src="/app.js"></script></body></html>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

let chrome, cdp, profile;
try {
  const binary = findChrome();
  assert.ok(binary, 'Chrome is required for the progress-row regression');
  const port = await freePort();
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-progress-row-'));
  chrome = spawn(binary, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  let page;
  for (let i = 0; i < 100; i++) {
    try {
      page = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find((p) => p.type === 'page');
    } catch { /* not up yet */ }
    if (page) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(page, 'Chrome started');
  cdp = await createCdp(page.webSocketDebuggerUrl);
  const evaluate = async (expression) => {
    const out = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (out.exceptionDetails) throw Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result.value;
  };
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/' });
  for (let i = 0; i < 100 && !(await evaluate('!!window.ready')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(await evaluate('!!window.ready'), true, 'fixture loaded');
  await new Promise((resolve) => setTimeout(resolve, 300));

  // 1 + 2. Placement: each progress card lives inside the virtual row of its
  // own call, and nothing sits outside the virtual spacer.
  const placed = await evaluate(`(() => {
    const cards = fixture.cards();
    const rows = fixture.rows();
    return {
      cardCount: cards.length,
      outside: fixture.outside().length,
      rowKeys: rows.map(r => r.dataset.rowKey),
      cardRows: cards.map(c => {
        const row = c.closest('.chat-view__virtual-row');
        return row ? row.dataset.rowKey : null;
      }),
      order: cards.map(c => c.querySelector('.tool-card__name').textContent),
      percents: cards.map(c => c.querySelector('.tool-card__progress-pct').textContent),
      inSpacer: cards.every(c => !!c.closest('.chat-view__virtual-spacer'))
    };
  })()`);
  assert.equal(placed.cardCount, 3, 'one progress card per report_progress call');
  assert.equal(placed.outside, 0, 'no progress card is appended outside the virtual spacer');
  assert.equal(placed.inSpacer, true, 'every progress card is inside the virtual list');
  assert.deepEqual(placed.cardRows, ['tool:p1', 'tool:p2', 'tool:p3'], 'each card belongs to its own call row');
  assert.deepEqual(placed.order, ['Building project', 'Running tests', 'Packaging'], 'cards keep conversation order');
  assert.deepEqual(placed.percents, ['50%', '100%', '25%'], 'a completed report is 100%');

  // 3. A live frame moves the bar on the in-flight row and adds no card.
  const live = await evaluate(`(() => {
    const before = fixture.cards().length;
    fixture.liveTailStore.updateProgress('p3', { title: 'Packaging', current: 3, total: 4, status: 'running', message: 'Writing archive' });
    return new Promise(resolve => setTimeout(() => resolve({
      before,
      after: fixture.cards().length,
      outside: fixture.outside().length,
      percent: document.querySelector('[data-row-key="tool:p3"] .tool-card__progress-pct').textContent,
      message: document.querySelector('[data-row-key="tool:p3"] .tool-card__progress-msg').textContent,
      stillFirst: document.querySelector('[data-row-key="tool:p1"] .tool-card__progress-pct').textContent
    }), 120));
  })()`);
  assert.equal(live.after, live.before, 'a live frame does not add a progress card');
  assert.equal(live.outside, 0, 'still nothing outside the virtual spacer');
  assert.equal(live.percent, '75%', 'the live frame moves the bar on its own row');
  assert.equal(live.message, 'Writing archive', 'and its message line');
  assert.equal(live.stillFirst, '50%', 'a settled row is untouched by another call\'s frame');

  // 4. A settled result keeps one card and shows the final level.
  const settled = await evaluate(`(() => {
    fixture.liveTailStore.updateProgress('p3', { title: 'Packaging', current: 4, total: 4, status: 'completed', message: 'Packaged' });
    return new Promise(resolve => setTimeout(() => resolve({
      count: fixture.cards().length,
      percent: document.querySelector('[data-row-key="tool:p3"] .tool-card__progress-pct').textContent,
      status: document.querySelector('[data-row-key="tool:p3"] .tool-card--progress').dataset.status
    }), 120));
  })()`);
  assert.equal(settled.count, 3, 'completion does not duplicate the card');
  assert.equal(settled.percent, '100%');
  assert.equal(settled.status, 'completed');

  const delegates = await evaluate(`(async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 100));
    const call = { role: 'tool', phase: 'call', name: 'subagent', toolCallId: 'parent', args: { task: 'read' }, seq: 8 };
    const child = { name: 'subagent', id: 'child', args: { task: 'check' } };
    const receipt = { background: true, state: 'running' };
    setMessages(m => [...m, call, { ...call, phase: 'result', content: receipt, seq: 9 },
      { role: 'user', content: 'later', seq: 10 }]);
    fixture.frame('tool_call', child);
    await tick();
    const card = document.querySelector('[data-tool-id="parent"]');
    card.querySelector('.tool-card__head').click();
    const live = card.querySelector('.tool-card__subagent-live');
    const nested = live.querySelector('[data-nested-tool-id="child"]');
    fixture.frame('tool_call', child);
    fixture.frame('tool_result', { ...child, result: receipt, ok: true });
    fixture.frame('message', { delta: 'after child' });
    fixture.liveTailStore.appendDelta('parent text');
    await tick();
    const pinned = fixture.rows().at(-1).contains(card) && live.lastElementChild === nested;
    fixture.frame('tool_result', { ...child, result: { text: 'done' }, ok: true });
    const returned = live.firstElementChild === nested && live.children.length === 2;
    fixture.liveTailStore.clearSegment();
    setMessages(m => [...m, { ...call, phase: 'result', content: { text: 'finished' }, seq: 11, ok: true }]);
    await tick();
    return [pinned, returned, card.isConnected, card.classList.contains('is-expanded'),
      fixture.rows().at(-2).contains(card), card.textContent.includes('finished')];
  })()`);
  assert.deepEqual(delegates, Array(6).fill(true), 'delegate and nested child retain identity and restore ordering');
  // Rejection supersedes any buffered level. Without a level the ordinary
  // card must actually show the error and have a working disclosure.
  const rejected = await evaluate(`(async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 100));
    const call = { role: 'tool', phase: 'call', name: 'report_progress', toolCallId: 'p4',
      args: { title: 'Rejected report', current: 1, total: 0 }, seq: 12 };
    setMessages(m => [...m, call, { ...call, phase: 'result', seq: 13, ok: false,
      content: JSON.stringify({ ok: false, error: 'Invalid report total' }) }]);
    await tick();
    const card = document.querySelector('[data-tool-id="p4"]');
    const head = card.querySelector('.tool-card__head');
    const body = card.querySelector('.tool-card__body');
    const state = () => [head.getAttribute('aria-expanded'), body.hidden];
    const initial = state();
    fixture.liveTailStore.updateProgress('p4', { current: 1, total: 2 });
    await tick();
    head.click();
    await tick();
    const folded = state();
    head.click();
    await tick();
    return [initial, folded, state(), body.isConnected && body.textContent.includes('Invalid report total')];
  })()`);
  assert.deepEqual(rejected, [['true', false], ['false', true], ['true', false], true],
    'rejected progress reports show the validation error and can be folded and reopened');
  console.log('PASS mounted progress and nested delegate transitions (390px)');
} finally {
  if (cdp) cdp.close();
  if (chrome) {
    const exited = new Promise((resolve) => chrome.once('exit', resolve));
    chrome.kill();
    await exited;
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
}
