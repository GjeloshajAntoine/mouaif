// Capture the chat header long-press panel at phone and tablet widths, with
// elements added, so the layout can be reviewed as an image. Harness only.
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
const out = process.argv[2] || '/tmp/header-tray.png';

const bundle = await build({
  absWorkingDir: root,
  entryPoints: { mockup: 'scripts/header-tray-mockup/main.js' },
  bundle: true, write: false, format: 'iife', target: 'es2020', jsxFactory: 'h'
});
const js = Buffer.from(bundle.outputFiles[0].contents).toString('utf8');
const css = ['frontend/src/base.css', 'frontend/src/layout.css', 'frontend/src/forms.css', 'frontend/src/chat-view.css']
  .map((rel) => fs.readFileSync(path.join(root, rel), 'utf8')).join('\n');
const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`;

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + '/';

const width = Number(process.env.W || 390);
const height = Number(process.env.H || 560);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-header-shot-'));
const port = await freePort();
const chrome = spawn(findChrome(), ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
  '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=' + port, 'about:blank'], { stdio: 'ignore' });
let cdp;
try {
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      const page = list.find((t) => t.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    if (!wsUrl) await new Promise((r) => setTimeout(r, 100));
  }
  cdp = await createCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width < 700 });
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url });
  await loaded;
  for (let i = 0; i < 100; i++) {
    const r = await cdp.send('Runtime.evaluate', { expression: `!!document.querySelector('.chat-header-tray')`, returnByValue: true });
    if (r.result.value) break;
    await new Promise((r2) => setTimeout(r2, 50));
  }
  // Add two elements through the panel's own ＋ buttons so the shot shows the
  // header with them placed, plus the tray's remaining chips.
  for (const id of ['newchat', 'trace']) {
    await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('[data-tray-el="${id}"] .chat-header-tray__add').click()`,
      returnByValue: true
    });
    await new Promise((r) => setTimeout(r, 60));
  }
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('wrote ' + out + ' (' + width + 'x' + height + ')');
} finally {
  if (cdp) cdp.close();
  chrome.kill('SIGKILL');
  await new Promise((r) => server.close(r));
  fs.rmSync(profile, { recursive: true, force: true });
}
