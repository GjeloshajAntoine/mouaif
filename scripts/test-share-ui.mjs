// Run with the rebuilt compose.ui-review.yaml app and existing debug Chrome.
// Only the test tab sees these offers. No pairing or camera device is needed.
import { connectPage } from './lib/perf-cdp.mjs';

function fixture() {
  const fetchReal = window.fetch.bind(window);
  const project = { id: 'example', path: '/workspace/example', name: 'Example' };
  const state = { enabled: true, incoming: [], outgoing: [], addresses: [] };
  const mock = window.shareTest = { state, invites: [], cancels: [], joins: [], accepts: [] };
  window.fetch = async (url, init = {}) => {
    if (url === '/api/projects/registered') return Response.json({ projects: [project] });
    if (typeof url !== 'string' || !url.startsWith('/api/share/')) return fetchReal(url, init);
    const body = JSON.parse(init.body || '{}');
    const fail = () => Response.json({ error: 'Test failure' }, { status: 503 });
    const expiresAt = Date.now() + 900000;
    switch (url.slice('/api/share/'.length)) {
      case 'state': return mock.offline ? fail() : Response.json(state);
      case 'invite':
        mock.invites.push(body.access);
        if (!mock.signal) return fail();
        return Response.json({ number: body.access === 'full' ? '444555666' : '111222333', expiresAt });
      case 'cancel':
        mock.cancels.push(body.number);
        return mock.rejectCancel ? fail() : Response.json({ ok: true });
      case 'shares': {
        const peer = { address: body.address, online: true, paired: false, codeExpires: expiresAt };
        const share = { ...body, peer, peerId: 'peer', id: 'manual01', status: 'pending' };
        state.outgoing = [share];
        return Response.json({ share, code: { code: 'ABCD-2345', expiresAt } }, { status: 201 });
      }
      case 'shares/manual01/code':
        state.outgoing[0].peer.codeExpires = expiresAt;
        return Response.json({ code: { code: 'WXYZ-6789', expiresAt } });
      case 'join':
        mock.joins.push(body.number);
        if (body.number === '123456789') return fail();
        state.incoming = [{ id: 'incoming', status: 'pending', online: true, projectDir: '/test', access: 'full', machine: 'Owner', needsCode: true }];
        mock.offline = true;
        return Response.json({ shareId: 'incoming', code: 'ABCD-2345' });
      case 'shares/incoming/accept':
        mock.accepts.push(body.code);
        return fail();
      default: return fail();
    }
  };
  navigator.mediaDevices.getUserMedia = async () => {
    const canvas = document.createElement('canvas');
    const stream = canvas.captureStream(5);
    canvas.getContext('2d').fillRect(0, 0, 300, 150);
    mock.track = stream.getVideoTracks()[0];
    return stream;
  };
}

async function exercise() {
  const q = s => document.querySelector(s);
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent === text);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const wait = async (fn, ms = 4000) => {
    const until = Date.now() + ms;
    while (!fn()) {
      check(Date.now() < until, 'Timed out: ' + fn);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  };
  const enter = (selector, value) => {
    const input = q(selector);
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const fit = selector => {
    const el = q(selector);
    check(el.scrollWidth <= el.clientWidth + 1, selector + ' overflows');
  };
  const mock = window.shareTest;
  q('[aria-label="Project options"]').click();
  await wait(() => button('Share project…')?.offsetWidth);
  button('Share project…').click();
  await wait(() => q('.share-sheet__fallback'));
  q('.share-sheet__fallback summary').click();
  for (const address of ['mouaif.example.com', '192.168.1.20:5732']) {
    enter('#share-address', address);
    check(q('#share-address').checkValidity(), 'Rejected ' + address);
  }
  await Promise.resolve();
  q('.share-sheet__form').requestSubmit();
  await wait(() => q('.share-sheet__code-value')?.textContent === 'ABCD-2345');
  check(mock.state.outgoing[0].peer.address === '192.168.1.20:5732', 'Wrong address');
  button('New pairing code').click();
  await wait(() => q('.share-sheet__code-value')?.textContent === 'WXYZ-6789');
  fit('.share-sheet');
  mock.signal = true;
  const level = value => q(`input[name="share-access-new"][value="${value}"]`);
  level('full').click();
  await wait(() => q('.share-invite__number')?.textContent === '444 555 666');
  check(q('.share-sheet__fallback #share-address'), 'Address form hidden while a code is shown');
  mock.rejectCancel = true;
  level('files').click();
  await wait(() => q('.share-sheet__warn'));
  check(level('full').checked && !level('files').checked, 'Failed switch changed the radio selection');
  button('Stop showing').click();
  await new Promise(requestAnimationFrame);
  await wait(() => mock.cancels.length === 2 && !level('files').disabled);
  check(!q('.share-sheet__status').textContent && mock.invites.length === 2, 'False withdrawal or replacement');
  q('.share-sheet__close').click();
  await new Promise(requestAnimationFrame);
  await wait(() => mock.cancels.length === 3 && !level('files').disabled);
  mock.rejectCancel = false;
  level('files').click();
  await wait(() => q('.share-invite__number')?.textContent === '111 222 333');
  check(mock.cancels.every(n => n === '444555666'), 'Lost original number');
  button('Stop showing').click();
  await wait(() => q('.share-sheet__status')?.textContent === 'Code withdrawn.');
  q('.share-sheet__close').click();
  await wait(() => !q('.share-sheet'));
  location.hash = '#/projects/shared';
  await wait(() => q('.shared-in__link'));
  q('.shared-in__link').click();
  await wait(() => q('#shared-in-number'));
  enter('#shared-in-number', '123456789');
  await wait(() => !button('Use this number').disabled);
  button('Use this number').click();
  await wait(() => q('.join__error'));
  button('Scan with the camera instead').click();
  await wait(() => q('.join__stage')?.dataset.phase === 'scanning');
  check(!q('#join-number') && mock.joins.length === 1, 'Replayed initial number');
  await wait(() => q('.join__hint') && q('#join-number'), 18000);
  fit('.join__sheet');
  enter('#join-number', '987654321');
  await wait(() => !button('Use this number').disabled);
  button('Use this number').click();
  await wait(() => button('Refresh details'));
  check(mock.track.readyState === 'ended', 'Camera still active');
  check(!button('Add project') && !q('.join__review').textContent.includes('Files only'), 'Guessed access');
  mock.offline = false;
  button('Refresh details').click();
  await wait(() => button('Add project') && !button('Add project').disabled);
  check(q('.join__review').textContent.includes('Files and shell'), 'Access missing');
  fit('.join__sheet');
  button('Add project').click();
  await wait(() => q('.join__review .join__error'));
  button('Not now').click();
  await wait(() => !q('.join__sheet'));
  check(mock.joins.join() === '123456789,987654321' && mock.accepts.join() === 'ABCD-2345', 'Repeated or lost invitation');
  return innerWidth;
}

const chrome = 'http://127.0.0.1:9222/json';
const tab = await (await fetch(chrome + '/new?about:blank', { method: 'PUT' })).json();
try {
  const page = await connectPage(tab.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Network.setBypassServiceWorker', { bypass: true });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${fixture})()` });
  for (const width of [360, 430]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 830, mobile: true, deviceScaleFactor: 1 });
    await page.send('Page.navigate', { url: `http://127.0.0.1:5732/?share-test=${width}#/projects` });
    const result = await page.evaluate(`(async () => {
      for (let i=0; i<100 && !document.querySelector('.project-card__menu-btn'); i++) await new Promise(r=>setTimeout(r,60));
      return (${exercise})();
    })()`);
    console.log(`share UI at ${result}px: pairing, withdrawal, review, retries and slow scan passed`);
  }
} finally {
  await fetch(chrome + '/close/' + tab.id);
}
