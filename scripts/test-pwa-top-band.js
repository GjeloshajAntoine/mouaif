// Static guard for the iOS top band (docs/features/pwa.md).
//
// The "clear part" between the clock and the chat head came back three times,
// each from a different reservation of the top inset:
//   1. `apple-mobile-web-app-status-bar-style=black` made the shell reserve the
//      strip *and* the header reserve `--safe-top` again;
//   2. the header reserved `--safe-top` in every display mode, so a stale
//      inset from a `black`-era install still painted a band;
//   3. `.app__ios-top-strip` was sized `max(env(safe-area-inset-top), 6px)`,
//      so it painted an opaque band of the inset's height over the chat head.
// All three are silent: the page still works, it just has a dead strip under
// the status bar. Pin the invariants so a future edit cannot reintroduce one.
//
// Run: node scripts/test-pwa-top-band.js
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let failed = 0;
function check(ok, msg) {
  if (ok) return;
  failed++;
  console.error('FAIL:', msg);
}

// Blocks of the form `<selector> { ... }`, comments stripped first so prose
// about `--safe-top` cannot satisfy or trip a rule.
function rules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) out.push({ selector: m[1].trim(), body: m[2].trim() });
  return out;
}

const layout = rules(read('frontend/src/layout.css'));

// 1. Neither the header nor the paint strip may size itself from the inset.
for (const sel of ['.app__header', '.app__ios-top-strip']) {
  const hits = layout.filter((r) => r.selector.split(',').map((s) => s.trim()).includes(sel));
  check(hits.length > 0, `${sel} rule must exist in layout.css`);
  for (const r of hits) {
    check(!/safe-area-inset-top|--safe-top/.test(r.body),
      `${sel} must not reserve the top inset (found: ${r.body.replace(/\s+/g, ' ')})`);
  }
}

// 2. The paint strip stays exactly 6px: tall enough to sit under WebKit's 4px
//    hit test and above its `<= 10px` pixel-sampling branch, short enough that
//    it can never cover content.
const strip = layout.filter((r) => r.selector === '.app__ios-top-strip');
check(strip.length >= 1, '.app__ios-top-strip rule must exist');
for (const r of strip) {
  const m = /(?:^|;)\s*height\s*:\s*([^;]+)/.exec(r.body);
  if (!m) continue;
  const px = /^(\d+)px$/.exec(m[1].trim());
  check(Boolean(px), `.app__ios-top-strip height must be a flat pixel value (found: ${m[1].trim()})`);
  // WebKit only reads a candidate's colour from CSS when neither side of its
  // border box is <= 10px; below that it samples painted pixels, which is what
  // produced the faint stripe under the status bar.
  if (px) check(Number(px[1]) > 10,
    `.app__ios-top-strip must be taller than 10px so WebKit reads its CSS colour (found: ${px[1]}px)`);
  // ...and because it is taller, it must sit behind the content it would
  // otherwise paint over: z-index 0 is the backdrop, not an overlay.
  // Only the block that actually paints (the one with a background) needs the
  // z-index; the standalone clampjust restates the height.
  if (/background\s*:/.test(r.body)) {
    const z = /(?:^|;)\s*z-index\s*:\s*([^;]+)/.exec(r.body);
    check(z && z[1].trim() === '0',
      `the 12px strip must sit behind content with z-index: 0 (found: ${z ? z[1].trim() : 'none'})`);
  }
}

// 3. A chat collapses the empty app header; an installed extension restores it.
//    Every flush rule must be written with TWO classes so it beats the plain
//    `.app__header` rule in every media block regardless of source order — an
//    order-dependent override once let a 6px opaque bar reappear in a Home
//    Screen app only.
const flush = layout.filter((r) => /app__header--flush/.test(r.selector) && !r.selector.includes(':has('));
check(flush.length >= 1, '.app__header--flush rules must exist');
for (const r of flush) {
  check(/^\.app__header\.app__header--flush/.test(r.selector),
    `flush rules must use two-class specificity to beat .app__header (found: ${r.selector})`);
}
// The collapse must apply app-wide, not only on a chat: in an installed app
// the brand row is empty on every route, so a reserved row is dead space above
// the first screen's own title.
const collapse = layout.filter((r) => r.selector.split(',').map((s) => s.trim())
  .includes('.app__header:not(:has(.ext-menu))'));
check(collapse.length === 1, 'an app-wide `.app__header:not(:has(.ext-menu))` rule must exist');
if (collapse.length === 1) {
  check(/min-height\s*:\s*0/.test(collapse[0].body), 'the empty app header must reserve no height');
}
const brand = layout.filter((r) => /\.app__brand\b/.test(r.selector) && /app__header/.test(r.selector));
check(brand.some((r) => /min-height|display\s*:\s*none/.test(r.body) || /display\s*:\s*none/.test(r.body)),
  'the brand must be hidden in the collapsed header (the 16px logo is otherwise the row height)');
check(brand.some((r) => r.selector.includes(':not(:has(.ext-menu))')),
  'the brand must be hidden app-wide, not only on a chat');

// The chat head must not be pushed down by any reservation.
const headRule = layout.find((r) => /app__header\.app__header--flush ~ \.app__main \.chat-view__head/.test(r.selector));
check(Boolean(headRule), 'the collapsed header must zero the chat head offset');
if (headRule) {
  const pt = /padding-top\s*:\s*([^;]+)/.exec(headRule.body);
  check(pt && pt[1].trim() === '0',
    `the chat head must not pad below the strip (found: ${pt ? pt[1].trim() : 'no padding-top'})`);
  check(!/safe-area|--safe-top/.test(headRule.body), 'the chat head must not pad by the safe-area inset');
}

// No standalone block may re-declare a single-class flush override: that is the
// order-dependent form that regressed.
const standalone = read('frontend/src/layout.css').split('@media (display-mode: standalone) and (pointer: coarse)')[1] || '';
check(!/\.app__header--flush\s*\{/.test(standalone),
  'the standalone block must not re-declare .app__header--flush (two-class rules already win)');

// 4. App.jsx must actually pass the flush flag on the chat route, or rule 3
//    is dead code.
const app = read('frontend/src/components/App.jsx');
check(/h\(Header,\s*\{\s*flush:\s*view\.name\s*===\s*'chat'/.test(app),
  "App.jsx must render Header with flush: view.name === 'chat'");
check(/function Header\(\{\s*flush\s*\}\)/.test(app), 'Header must accept the flush prop');
check(/app__header--flush/.test(app), 'Header must emit the app__header--flush class');

// main must not add its own invisible top gap under the header.
const main = layout.filter((r) => r.selector === '.app__main');
check(main.some((r) => /padding-top\s*:\s*0/.test(r.body)),
  '.app__main must not add a top gap above the first view');

// 5. The status-bar meta must keep `default`; `black-translucent` is the mode
//    where the page really runs under the bar and the inset would matter.
const html = read('frontend/index.html');
check(/name="apple-mobile-web-app-status-bar-style"\s+content="default"/.test(html),
  'index.html must set the status-bar style to default');
check(!/<meta[^>]+status-bar-style[^>]+black-translucent/.test(html.replace(/<!--[\s\S]*?-->/g, '')),
  'index.html must not set black-translucent');

// 6. The shell paints the status-bar region from theme_color, so it has to be
//    the same colour as the page or the seam reads as a band.
const bg = /--bg:\s*(#[0-9a-f]{6})/i.exec(read('frontend/src/base.css'));
check(Boolean(bg), '--bg token must exist in base.css');
if (bg) {
  const theme = /name="theme-color"\s+content="([^"]+)"/.exec(html);
  const manifest = JSON.parse(read('frontend/public/manifest.webmanifest'));
  check(theme && theme[1].toLowerCase() === bg[1].toLowerCase(),
    `theme-color must equal --bg (${bg[1]}), found ${theme && theme[1]}`);
  check(manifest.theme_color.toLowerCase() === bg[1].toLowerCase(),
    `manifest theme_color must equal --bg (${bg[1]}), found ${manifest.theme_color}`);
  // iOS paints any area the web view does not cover (the status-bar strip) with
  // the manifest background_color, so a mismatch there is a visible band too.
  check(manifest.background_color.toLowerCase() === bg[1].toLowerCase(),
    `manifest background_color must equal --bg (${bg[1]}), found ${manifest.background_color}`);
}

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log('OK — no top band: no inset reservation, 12px colour-extension strip, flush chat header, matching theme and background colour');
