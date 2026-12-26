// Regression: the CLI modal's Tab must complete again after a killed
// full-screen program.
//
// A program that enters the alternate screen and is *killed* (`^C` in less,
// top, htop) never writes the sequence that leaves it. The screen latched
// "full-screen" forever, so the modal kept sending every key as raw bytes at a
// shell that was back at its prompt: Tab never completed anything — the bug
// this test pins down ("the Tab button does nothing").
//
// The shell's own bracketed-paste marker is the fix's signal: when bash prints
// its prompt again it is the line editor that owns stdin, so the screen is left
// alone. The test drives the real built app against a fixture API and asserts
// Tab completes *in the prompt* (nothing is written to the child), and that a
// genuine full-screen program still gets raw bytes.
//
// Real built app + isolated API fixture, no mouaif server restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { findChrome, createCdp } = require('./lib/capture-fixture.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chromePath = findChrome();
assert(chromePath, 'Chrome is required for this browser regression test');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-tab-ui-'));
const sockets = new Set();
let chrome, cdp;
let sse = null;
let seq = 0;
// Every command POSTed to the session, in order, as the server saw it.
const posts = [];
const json = (res, body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
// emit(...) — one `cli_output` frame on the /events channel, exactly the shape
// the server broadcasts (see src/server-handlers-tools.js).
const emit = (data, stream) => {
  if (!sse) return;
  seq += 1;
  sse.write('event: cli_output\ndata: ' + JSON.stringify({ id: 'cli_fixture', data, stream: stream || 'stdout', seq }) + '\n\n');
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const p = url.pathname;
  if (p === '/api/access/status') return json(res, { authenticated: true });
  if (p === '/api/tools/cli/session') return json(res, { id: 'cli_fixture', interactive: true, shell: 'bash', projectDir: '/fixture' });
  if (p === '/api/tools/cli/output') return json(res, { chunks: [], dropped: false });
  if (p === '/api/tools/cli/sessions') return json(res, { sessions: [] });
  if (p === '/api/tools/cli/command') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { posts.push(JSON.parse(body)); json(res, { ok: true }); });
    return;
  }
  if (p === '/api/files') {
    // The listing endpoint, one level deep, exactly as src/files.js answers:
    // `?dir=<project-relative>` picks the directory, and a directory entry is
    // `type: 'dir'`.
    const dir = url.searchParams.get('dir') || '';
    if (dir === 'src') return json(res, { relDir: 'src', entries: [{ name: 'components', type: 'dir' }, { name: 'index.js', type: 'file' }] });
    if (dir === 'frontend') return json(res, { relDir: 'frontend', entries: [{ name: 'build', type: 'dir' }, { name: 'dist', type: 'dir' }, { name: 'index.html', type: 'file' }, { name: 'vite.config.js', type: 'file' }, { name: 'vite-build.log', type: 'file' }] });
    if (dir === 'src/components') return json(res, { relDir: 'src/components', entries: [{ name: 'Chat.jsx', type: 'file' }, { name: 'cards.js', type: 'file' }] });
    if (dir) return json(res, { relDir: dir, entries: [] });
    return json(res, { relDir: '.', entries: [{ name: 'frontend', type: 'dir' }, { name: 'package.json', type: 'file' }, { name: 'src', type: 'dir' }] });
  }
  if (p.endsWith('/revision')) return json(res, { running: false, nextSeq: 1 });
  if (p.endsWith('/messages')) return json(res, { messages: [{ role: 'user', content: 'hi', seq: 0 }], nextSeq: 1, total: 1, hasMore: false, beforeSeq: 0 });
  if (p === '/api/chats/abcd1234') return json(res, { chat: { id: 'abcd1234', title: 'CLI fixture chat', providerId: 'fixture', modelId: 'fixture-model' } });
  if (p.endsWith('/system-prompt')) return json(res, { content: '', agentFilesAvailable: [] });
  if (p === '/api/chats') return json(res, { chats: [{ id: 'abcd1234', title: 'CLI fixture chat' }], total: 1 });
  if (p === '/api/ai/models') return json(res, { models: [{ id: 'fixture-model', provider: 'fixture' }] });
  if (p === '/api/ai/models/providers') return json(res, { providers: [{ id: 'fixture', type: 'openai-compatible', label: 'Fixture' }] });
  if (p === '/api/tools/authorization/pending') return json(res, { pending: [] });
  if (p.startsWith('/api/')) return json(res, { app: {}, projects: [], tools: [], servers: [], actions: [], prompts: [], agents: [], models: [] });
  if (p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': connected\n\n');
    sse = res;
    // A fresh pty shell announcing its prompt: bracketed paste on.
    emit('\x1b[?2004h');
    res.on('close', () => { if (sse === res) sse = null; });
    return;
  }
  const relative = p === '/' ? 'index.html' : p.slice(1);
  const file = path.resolve(root, 'frontend/dist', relative);
  if (!file.startsWith(path.join(root, 'frontend/dist') + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
  res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  chrome = spawn(chromePath, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + temp, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(temp, 'DevToolsActivePort');
  for (let i = 0; !fs.existsSync(portFile) && i < 100; i++) await sleep(50);
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  cdp = await createCdp(pages.find((page) => page.type === 'page').webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "try { if (!sessionStorage.getItem('__seeded')) { localStorage.setItem('mouaif.cli.textbox', '1'); sessionStorage.setItem('__seeded', '1'); } } catch {} window.__fixtureErrors=[]; window.addEventListener('error', e=>window.__fixtureErrors.push(e.message)); window.addEventListener('unhandledrejection', e=>window.__fixtureErrors.push(String(e.reason)));" });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const evaluate = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  // type(text) — put a line in the prompt exactly as typing does (the input
  // handler watches the field's own value, so the native setter + input event
  // is the faithful path).
  const type = (text) => evaluate(`(() => { const el = document.querySelector('.cli__prompt'); el.focus(); const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(text)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const value = () => evaluate("document.querySelector('.cli__prompt').value");
  const keysClass = () => evaluate("document.querySelector('.cli__keys')?.className");
  const hint = () => evaluate("document.querySelector('.cli__hint')?.textContent");
  // chips() — the suggestion row's labels, in order, as the user reads them.
  const chips = () => evaluate("[...document.querySelectorAll('.cli__suggest-chip')].map((c) => c.textContent)");
  // outText() — what the terminal screen shows.
  const outText = () => evaluate("document.querySelector('.cli__out')?.textContent || ''");
  // tap(label) — touch the on-screen key the way a finger does, so the test
  // goes through the same pointer/touch/mouse/click sequence a phone sends.
  const tapKey = async (label) => {
    const point = await evaluate(`(() => { const b = [...document.querySelectorAll('.cli__key')].find((x) => x.textContent === ${JSON.stringify(label)}); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y }] });
    await sleep(40);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(150);
  };

  await cdp.send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/#/chat/abcd1234?projectDir=%2Ffixture' });
  for (let i = 0; i < 100; i++) {
    if (await evaluate("!!document.querySelector('.file-toolbar__trigger')")) break;
    await sleep(50);
  }
  await evaluate("document.querySelector('.file-toolbar__trigger').click()");
  await sleep(200);
  await evaluate("[...document.querySelectorAll('.file-toolbar__menu-item')].find((b) => /Cli/.test(b.textContent)).click()");
  for (let i = 0; i < 100; i++) {
    if (await evaluate("!!document.querySelector('.cli__prompt')")) break;
    await sleep(50);
  }
  assert.equal(await evaluate("[...document.querySelectorAll('.cli__key')].length"), 12, 'collapsed by default: only the 12 primary swipeable keys render');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.cli__key--mod')].map((b) => b.textContent)"), ['Ctrl', 'Alt'], 'Ctrl and Alt are the toggles in the primary row');
  assert.equal(await evaluate("!!document.querySelector('.cli__key-expand') && document.querySelector('.cli__key-expand').getAttribute('aria-expanded') === 'false'"), true, 'pinned expand button starts collapsed');
  assert.equal(await evaluate("[...document.querySelectorAll('.cli__key')].every((b) => b.getBoundingClientRect().height <= 34)"), true, 'the keys are small buttons, not 44 px primary targets');

  // 1. Seed the session history with a command, sent to a shell-owned prompt.
  await type('npm run build');
  await evaluate("document.querySelector('.cli__prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))");
  await sleep(300);
  assert.equal(posts.length, 1, 'the seed command reached the session');
  assert.equal(posts[0].cmd, 'npm run build');

  // 2. A full-screen program takes the alternate screen, then dies without
  //    restoring it — the case that used to leave the latch on.
  emit('\x1b[?1049h\x1b[2J\x1b[1;1hhtop');
  await sleep(200);
  assert.equal(await keysClass(), 'cli__keys cli__keys--primary is-prompt', 'a full-screen program puts the rows in program mode');

  await type('y');
  await tapKey('Tab');
  assert.equal(posts.length, 2, 'while a program owns the screen, Tab writes its byte to the child');
  assert.equal(posts[1].cmd, '\t');
  assert.equal(posts[1].raw, true, 'the byte is a raw write, with no line terminator');
  assert.equal(await value(), 'y', 'and a key that writes a byte keeps the draft in the prompt');

  // 3. The program was killed: bash is back at its prompt and says so.
  emit('\x1b[?2004h$ ');
  await sleep(200);
  assert.equal(await keysClass(), 'cli__keys cli__keys--primary', 'the shell prompt leaves program mode');
  assert.equal(await hint(), 'Tab completes, ↑/↓ recall. Ctrl/Alt + a key sends a chord, ▾ shows more keys.');

  // 4. The fix: Tab completes in the prompt again, and writes nothing.
  const before = posts.length;
  await type('npm ru');
  await tapKey('Tab');
  assert.equal(await value(), 'npm run build', 'Tab completes in the prompt again after the killed program');
  assert.equal(posts.length, before, 'completion writes nothing to the child');

  await type('package');
  await tapKey('Tab');
  assert.equal(await value(), 'package.json', 'a project name still completes');
  await type('src');
  await tapKey('Tab');
  assert.equal(await value(), 'src/', 'a folder still completes with its slash');
  assert.equal(posts.length, before, 'no completion ever reaches the child');

  // 5. The exact case a phone user hits first: type a folder's name and press
  //    Tab to see what is in it. `frontend/` fetched nothing before, and a word
  //    ending in `/` was refused, so Tab was a dead end.
  await type('frontend');
  await tapKey('Tab');
  assert.equal(await value(), 'frontend/', 'Tab completes a folder name to the folder');
  await sleep(400); // the tap that lands on it lists it
  await type('frontend/vi');
  await tapKey('Tab');
  assert.equal(await value(), 'frontend/vite', 'several matches extend as far as they agree');
  await type('frontend/vite.c');
  await tapKey('Tab');
  assert.equal(await value(), 'frontend/vite.config.js', 'and a unique one completes inside the folder');
  assert.equal(posts.length, before, 'no completion ever reaches the child');

  // 5b. And the folder's contents are TAPPABLE — the notice must not be a dead
  //     end on a phone whose whole point is that you cannot type `ls`.
  await type('frontend/');
  await sleep(250);
  assert.deepEqual(await chips(), ['frontend/build/', 'frontend/dist/', 'frontend/index.html', 'frontend/vite.config.js', 'frontend/vite-build.log'], 'a named folder offers its contents as chips');
  // 5c. Every Tab puts its result in the PROMPT: the first tap at `frontend/`
  //     starts its contents, and each further tap moves to the next match.
  //     Nothing reaches the terminal's output and nothing is sent to the child.
  await tapKey('Tab');
  assert.equal(await value(), 'frontend/build/', 'a Tab puts the first match in the box');
  await tapKey('Tab');
  assert.equal(await value(), 'frontend/dist/', 'a second Tab moves to the next match');
  await tapKey('Tab');
  assert.equal(await value(), 'frontend/index.html', 'and the next one after that');
  assert.doesNotMatch(await outText(), /Tab —/, 'the match list is not written into the terminal output');
  assert.equal(posts.length, before, 'and nothing reaches the child');

  // The chip rewrites the whole line, command included.
  await type('ls frontend');
  await sleep(250);
  assert.deepEqual(await chips(), ['ls frontend/build/', 'ls frontend/dist/', 'ls frontend/index.html', 'ls frontend/vite.config.js', 'ls frontend/vite-build.log'], 'chips show the folder contents with the command kept');
  await evaluate("document.querySelector('.cli__suggest-chip').click()");
  await sleep(150);
  assert.equal(await value(), 'ls frontend/build/', 'tapping a chip fills the whole line, command and path');
  assert.equal(posts.length, before, 'a chip only rewrites the field — Enter is still the decision');

  // 6. Nested paths: Tab keeps going past the project's top level. Naming the
  //    folder is what lists it, so the next Tab completes inside it — the case
  //    the one-shot top-level listing could never answer.
  await type('src');
  await tapKey('Tab');
  assert.equal(await value(), 'src/', 'Tab completes the folder name to the folder');
  await sleep(400); // let src's listing land
  await type('src/comp');
  await tapKey('Tab');
  assert.equal(await value(), 'src/components/', 'a path inside a listed directory completes from its children');
  await sleep(400); // let src/components' listing land
  await type('src/components/Ch');
  await tapKey('Tab');
  assert.equal(await value(), 'src/components/Chat.jsx', 'and keeps walking deeper, one level per Tab');
  assert.equal(posts.length, before, 'nested completion writes nothing to the child either');

  // A path into a directory that was never listed changes nothing rather than
  // inventing a candidate from the wrong listing — and says so, instead of
  // leaving the user with a key that looks dead.
  await type('src/nothing');
  await tapKey('Tab');
  assert.equal(await value(), 'src/nothing', 'a path nothing matches is left alone');
  assert.match(await hint(), /No match here/, 'and the sheet explains why the Tab did nothing');

  // Typing is the answer to that notice, so the next keystroke clears it.
  await type('src/nothing else');
  assert.doesNotMatch(await hint(), /No match here/, 'typing clears the notice');

  // A blank line has nothing to complete, which is also worth saying.
  await type('');
  await tapKey('Tab');
  assert.match(await hint(), /Nothing to complete/, 'an empty line reports that there is nothing to complete');

  // Ctrl, Alt and Fn: toggles that turn the next letter or digit into the
  // control character, Meta chord or function key a phone keyboard cannot
  // produce. The character never reaches the command line — it is sent and
  // consumed.
  await type('');
  const beforeMod = posts.length;
  await tapKey('Ctrl');
  assert.equal(await evaluate("[...document.querySelectorAll('.cli__key')].find((b) => b.textContent === 'Ctrl').getAttribute('aria-pressed')"), 'true', 'tapping Ctrl arms it');
  assert.match(await hint(), /Ctrl armed/, 'and the sheet says what it is about to do');
  await type('c');
  await sleep(250);
  assert.equal(posts.length, beforeMod + 1, 'Ctrl + c writes one byte to the child');
  assert.equal(posts[posts.length - 1].cmd, '\x03', 'it is ETX');
  assert.equal(posts[posts.length - 1].raw, true, 'written raw, with no line terminator');
  assert.equal(await value(), '', 'and the letter is consumed, never left on the command line');
  assert.equal(await evaluate("[...document.querySelectorAll('.cli__key')].find((b) => b.textContent === 'Ctrl').getAttribute('aria-pressed')"), 'false', 'a spent modifier disarms itself');

  // Expand the key tray to access Fn, Home/End, ^D/^Z/^L, Del, Space, Paste,
  // and the extra shell symbols.
  await evaluate("document.querySelector('.cli__key-expand').click()");
  await sleep(150);
  assert.equal(await evaluate("document.querySelector('.cli__key-expand').getAttribute('aria-expanded')"), 'true', 'tapping ▾ expands the extra key tray');
  assert.equal(await evaluate("[...document.querySelectorAll('.cli__key')].length"), 28, 'all 28 keys are rendered when expanded');

  await tapKey('Fn');
  await type('2');
  await sleep(250);
  assert.equal(posts[posts.length - 1].cmd, '\x1bOQ', "Fn + 2 is F2's VT sequence");
  assert.equal(await value(), '', 'and the digit is consumed too');

  // 5. Direct mode: the header toggle turns the textbox off, and typing goes
  // straight to the shell, one change of the shadow field at a time.
  await evaluate("document.querySelector('.cli__mode').click()");
  await sleep(200);
  assert.equal(await evaluate("document.querySelector('.cli__mode').getAttribute('aria-pressed')"), 'false', 'the toggle turns the textbox off');
  assert.equal(await evaluate("localStorage.getItem('mouaif.cli.textbox')"), '0', 'and the choice is remembered');
  assert.equal(await evaluate("!!document.querySelector('.cli__direct') && !document.querySelector('.cli__prompt')"), true, 'the line field is replaced by the terminal input');
  const typeDirect = (text) => evaluate(`(() => { const el = document.querySelector('.cli__direct'); el.focus(); const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; set.call(el, el.value + ${JSON.stringify(text)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const backspaceDirect = () => evaluate("(() => { const el = document.querySelector('.cli__direct'); const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; set.call(el, el.value.slice(0, -1)); el.dispatchEvent(new Event('input', { bubbles: true })); })()");
  emit('\x1b[?2004h\r\nuser$ ');
  await sleep(150);
  let mark = posts.length;
  await typeDirect('l'); await sleep(120);
  await typeDirect('s'); await sleep(120);
  assert.deepEqual(posts.slice(mark).map((x) => [x.cmd, x.raw]), [['l', true], ['s', true]], 'each keystroke is written raw as it is typed');
  mark = posts.length;
  await backspaceDirect(); await sleep(120);
  assert.equal(posts[posts.length - 1].cmd, '\x7f', 'Backspace is DEL');
  await typeDirect('\n'); await sleep(120);
  assert.equal(posts[posts.length - 1].cmd, '\r', 'Enter is CR');
  assert.equal(await evaluate("document.querySelector('.cli__direct').value"), '  ', 'the shadow field resets after a line');
  await backspaceDirect(); await sleep(120);
  assert.equal(posts[posts.length - 1].cmd, '\x7f', 'Backspace on an empty line still reaches the shell');
  await evaluate("document.querySelector('.cli__direct').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
  await sleep(150);
  assert.equal(posts[posts.length - 1].cmd, '\x1b', 'Escape goes to the shell');
  assert.equal(await evaluate("!!document.querySelector('.cli__sheet')"), true, 'and does not close the sheet');
  assert.equal(await evaluate("!!document.querySelector('.cli__out .cli__cursor')"), true, 'the shell cursor is drawn on the screen');
  // Recalling a shorter command: bash rewrites the line and deletes the rest
  // with ESC[nP. The old line's tail used to stay on the screen.
  emit('\r\nuser$ echo a much longer command here');
  emit('\b'.repeat(31) + '\x1b[19Pls /tmp/none');
  await sleep(200);
  assert.equal((await outText()).trimEnd().split('\n').pop(), 'user$ ls /tmp/none', 'a recalled command leaves nothing of the old one');
  assert.equal(await evaluate("document.querySelector('.cli__out .cli__cursor').nextSibling"), null, 'and the cursor sits at the end of it');
  // A phone keyboard opening shrinks the screen; the line being typed must stay
  // in view above it, not slide under the keyboard.
  emit(Array.from({ length: 80 }, (_, i) => 'line ' + i).join('\r\n') + '\r\nuser$ ');
  await sleep(200);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  assert.equal(await evaluate("(() => { const out = document.querySelector('.cli__out').getBoundingClientRect(); const c = document.querySelector('.cli__out .cli__cursor').getBoundingClientRect(); return c.top >= out.top && c.bottom <= out.bottom + 1 && c.bottom <= window.innerHeight; })()"), true, 'the cursor line stays visible when the keyboard shrinks the screen');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  // Scrolled up to read: the keyboard opening and closing keeps the text that
  // was above it where it was — the view's distance from the end is unchanged.
  const fromBottom = () => evaluate("(() => { const o = document.querySelector('.cli__out'); return Math.round(o.scrollHeight - o.scrollTop - o.clientHeight); })()");
  await evaluate("(() => { const o = document.querySelector('.cli__out'); o.scrollTop = o.scrollHeight - o.clientHeight - 300; })()");
  await sleep(200);
  const readLevel = await fromBottom();
  assert.ok(Math.abs(readLevel - 300) <= 2, 'scrolled 300 px up from the end (' + readLevel + ')');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 420, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  assert.ok(Math.abs((await fromBottom()) - readLevel) <= 2, 'the keyboard opening keeps the scroll level');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  assert.ok(Math.abs((await fromBottom()) - readLevel) <= 2, 'and closing it comes back to the same place');

  await evaluate("document.querySelector('.cli__mode').click()");
  await sleep(200);
  assert.equal(await evaluate("!!document.querySelector('.cli__prompt') && !document.querySelector('.cli__direct')"), true, 'toggling back brings the textbox back');

  assert.deepEqual(await evaluate('window.__fixtureErrors'), [], 'no browser runtime errors');

  // 6. Stays inside a 360 px column, like every other UI surface.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(150);
  assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, 'no page overflow at 360 px');
  console.log('PASS CLI modal leaves program mode when the shell prompt returns, and Tab completes in the prompt, inside folders, and explains a Tab that cannot advance');
} finally {
  if (cdp) cdp.close();
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((resolve) => chrome.once('exit', resolve));
    chrome.kill('SIGTERM');
    await exited;
  }
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(temp, { recursive: true, force: true });
}
