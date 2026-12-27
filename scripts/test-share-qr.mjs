// Unit test: the QR-first sharing helpers and the sheets that use them
// (docs/features/share-project.md).
//
// Two halves:
//   1. `frontend/src/qrShare.js` — the pure text helpers, plus a real round
//      trip of the drawn code: the path `qrRender.js` produces is painted back
//      into pixels and decoded with jsQR, the same trip a phone camera makes
//      (show → camera → decode).
//   2. The sheets, rendered to HTML with `preact-render-to-string`, so the
//      screen a user actually gets is checked: the Share sheet asks for a code
//      on open and never shows a scanner, the invite card carries the QR and
//      the number, the join sheet opens on the camera with no number field,
//      and the review step names the project before anything is added.
//
// Preact hooks need a real renderer, and Node cannot load `.jsx` or qrcode's
// CommonJS browser build, so the second half bundles a tiny harness with
// esbuild into temporary files next to the project, runs it, and removes them.
// When preact-render-to-string is not installed the helper half still runs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.join(__dirname, '..');
const COMPONENTS = path.join(ROOT, 'frontend', 'src', 'components');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('  ok   - ' + name);
}
async function testAsync(name, fn) {
  await fn();
  passed++;
  console.log('  ok   - ' + name);
}

// hasRenderer() — is preact-render-to-string installed in this checkout?
function hasRenderer() {
  try {
    require.resolve('preact-render-to-string', { paths: [ROOT] });
    return true;
  } catch { return false; }
}

// renderSheets() — render each piece to HTML in a bundled harness.
function renderSheets() {
  const entry = path.join(ROOT, '.qr-render-entry.jsx');
  const bundle = path.join(ROOT, '.qr-render-bundle.mjs');
  const harness = path.join(ROOT, '.qr-render-harness.mjs');
  // Bundle the optional renderer too. In a nested checkout it may resolve
  // from a parent node_modules; its external Preact imports must use the
  // same local instance as the sheets and their hooks.
  const source = `
    export { render } from 'preact-render-to-string';
    import { h } from 'preact';
    import { ShareSheet, CurrentInvite } from '${path.join(COMPONENTS, 'ShareSheet.jsx')}';
    import { JoinShareSheet, ReviewCard } from '${path.join(COMPONENTS, 'JoinShareSheet.jsx')}';
    import { shareState } from './frontend/src/api.js';
    export function renderShare() {
      return h(ShareSheet, { project: { name: 'Site', path: '/home/alice/site' }, onClose() {} });
    }
    export function renderInvite() {
      return h(CurrentInvite, {
        invite: { number: '481203765', expiresAt: Date.now() + 240000 },
        now: Date.now(), busy: false, onNew() {}, onCancel() {}
      });
    }
    export function renderJoin() {
      return h(JoinShareSheet, { onClose() {}, onAdded() {} });
    }
    export function renderReview(access) {
      const id = 'sha_12345678';
      shareState.value = { incoming: [{ id, status: 'pending', online: true, projectDir: '/home/alice/site', access }] };
      return h(ReviewCard, { offer: { shareId: id, code: 'ABCD-2345' }, onAccept() {}, onCancel() {} });
    }
  `;
  const runner = `
    import { render, renderShare, renderInvite, renderJoin, renderReview } from './.qr-render-bundle.mjs';
    process.stdout.write(JSON.stringify({
      share: render(renderShare()),
      invite: render(renderInvite()),
      joinScan: render(renderJoin()),
      review: render(renderReview('full')),
      unverified: render(renderReview('unknown'))
    }));
  `;
  try {
    fs.writeFileSync(entry, source);
    const { buildSync } = require('esbuild');
    buildSync({
      entryPoints: [entry], bundle: true, outfile: bundle, format: 'esm',
      platform: 'browser', jsx: 'automatic', jsxImportSource: 'preact',
      mainFields: ['browser', 'module', 'main'], logLevel: 'silent',
      external: ['preact', 'preact/hooks', 'preact/compat', '@preact/signals']
    });
    fs.writeFileSync(harness, runner);
    const out = execFileSync(process.execPath, [harness], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(out);
  } finally {
    for (const file of [entry, bundle, harness]) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
    }
  }
}

(async () => {
  const q = await import('../frontend/src/qrShare.js');
  const draw = await import('../frontend/src/qrRender.js');
  const jsQR = (await import('jsqr')).default;

  // ---- The number ------------------------------------------------------
  test('nine digits pass, anything else is refused', () => {
    assert.equal(q.normalizeInviteNumber('123456789'), '123456789');
    assert.equal(q.normalizeInviteNumber('123 456 789'), '123456789');
    assert.equal(q.normalizeInviteNumber('123-456-789'), '123456789');
    assert.equal(q.normalizeInviteNumber('12345678'), '');
    assert.equal(q.normalizeInviteNumber('1234567890'), '');
    assert.equal(q.normalizeInviteNumber(''), '');
    assert.equal(q.normalizeInviteNumber(undefined), '');
  });

  test('digits are grouped in threes for reading aloud', () => {
    assert.equal(q.formatInviteNumber('123456789'), '123 456 789');
    assert.equal(q.formatInviteNumber('1234'), '123 4');
    assert.equal(q.formatInviteNumber('12'), '12');
  });

  test('a scan yields the number from a bare code, a link or stray text', () => {
    assert.equal(q.numberFromScan('123456789'), '123456789');
    assert.equal(q.numberFromScan('https://mouaif.example.com/#/join?n=123456789'), '123456789');
    assert.equal(q.numberFromScan('mouaif 123 456 789'), '123456789');
    assert.equal(q.numberFromScan('not a code at all'), '');
    assert.equal(q.numberFromScan(''), '');
  });

  test('expiry reads in minutes, then seconds, then expired', () => {
    const now = Date.now();
    assert.equal(q.inviteExpiryText(now + 12 * 60000, now), 'expires in 12 min');
    assert.equal(q.inviteExpiryText(now + 40000, now), 'expires in 40 s');
    assert.equal(q.inviteExpiryText(now - 1, now), 'expired');
  });

  test('countdown is mm:ss and goes empty at zero', () => {
    const now = 1000000;
    assert.equal(q.inviteCountdown(now + 245000, now), '4:05');
    assert.equal(q.inviteCountdown(now + 9000, now), '0:09');
    assert.equal(q.inviteCountdown(now, now), '');
  });

  test('access labels use the two stored levels only', () => {
    assert.equal(q.accessLabel('files'), 'Files only');
    assert.equal(q.accessLabel('full'), 'Files and shell');
    assert.equal(q.accessLabel(''), 'Files only');
  });

  test('the QR payload is the bare number, which a scan reads back', () => {
    assert.equal(q.invitePayload('481 203 765'), '481203765');
    assert.equal(q.numberFromScan(q.invitePayload('481203765')), '481203765');
  });

  // ---- The drawn code, decoded ----------------------------------------
  test('the drawn QR decodes back to the number (pixels → jsQR)', () => {
    const number = '481203765';
    const qr = draw.qrPathData(q.invitePayload(number));
    assert.ok(qr.size > 20 && qr.path.length > 100, 'a path and a viewBox came back');
    const scale = 8;
    const dim = qr.size * scale;
    const img = new Uint8ClampedArray(dim * dim * 4).fill(255);
    const run = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
    let m;
    while ((m = run.exec(qr.path))) {
      const x = Number(m[1]);
      const y = Number(m[2]);
      const w = Number(m[3]);
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < w * scale; dx++) {
          const i = ((y * scale + dy) * dim + (x * scale + dx)) * 4;
          img[i] = 0; img[i + 1] = 0; img[i + 2] = 0; img[i + 3] = 255;
        }
      }
    }
    const found = jsQR(img, dim, dim, { inversionAttempts: 'dontInvert' });
    assert.ok(found, 'jsQR found the code drawn from the path');
    assert.equal(q.numberFromScan(found.data), number);
  });

  // ---- The sheets, as HTML --------------------------------------------
  if (!hasRenderer()) {
    console.log('  skip - the sheets themselves (install preact-render-to-string to render them here)');
    console.log('share qr: ' + passed + ' passed');
    return;
  }

  await testAsync('the Share sheet asks for a code on open, and never scans', () => {
    const { share } = renderSheets();
    assert.match(share, /Making a code/, 'it asks for the invite as soon as it opens');
    assert.match(share, /<details class="share-sheet__fallback"><summary>Share by address instead/, 'the address form is offered, collapsed, without waiting for a failed invite');
    assert.ok(share.indexOf('Making a code') < share.indexOf('Share by address instead'), 'and it comes after the code');
    assert.doesNotMatch(share, /type="url"/, 'no address field on the first screen');
    assert.doesNotMatch(share, /join__video/, 'sharing never shows a scanner');
  });

  await testAsync('the invite card carries the code and the number in threes', () => {
    const { invite } = renderSheets();
    // The code itself is drawn after mount (QrCode's effect), so the server
    // render carries its container and its drawing placeholder; the pixels are
    // asserted by the decode test above.
    assert.match(invite, /qrsh__qr/, 'the code has its own white card');
    assert.match(invite, /Drawing/, 'and says it is being drawn');
    assert.match(invite, /481 203 765/, 'the number reads as groups of three');
    assert.match(invite, /Code expires in 4:0/, 'and says how long it lasts');
    assert.match(invite, /New code/, 'a fresh code can be asked for');
    assert.match(invite, /Stop showing/, 'and the shown one withdrawn');
    assert.match(invite, /Join shared project/, 'the other side is told where to go');
  });

  await testAsync('the join sheet opens on the camera, with no number field', () => {
    const { joinScan } = renderSheets();
    assert.match(joinScan, /join__video/, 'the camera preview is in the sheet');
    assert.match(joinScan, /Starting the camera/, 'and says what it is doing');
    assert.doesNotMatch(joinScan, /join__input/, 'typing is not offered before the camera fails');
    assert.match(joinScan, /Scan code/, 'the sheet is named for what it does');
  });

  await testAsync('the review step names the project before anything is added', () => {
    const { review, unverified } = renderSheets();
    assert.match(review, /Files and shell/);
    assert.match(review, /\/home\/alice\/site/);
    assert.doesNotMatch(unverified, /Add project|Files only/);
    assert.match(unverified, /Refresh details/);
    assert.match(review, /Add this project/, 'it asks first');
    assert.match(review, /Add project/, 'and the action is explicit');
    assert.match(review, /Not now/, 'cancelling is offered beside it');
  });

  console.log('share qr: ' + passed + ' passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
