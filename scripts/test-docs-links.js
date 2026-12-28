// Regression test for the static docs build (scripts/build-docs.js).
//
// GitHub Pages serves only docs/, so every relative link on a published page
// must resolve to a file the build writes. Links to repository files outside
// the site (src/, scripts/, .github/, …) must go to GitHub, maintainer pages
// must not be linked from a public build, and public pages must not cite
// decision numbers that only exist in the unpublished decisions log.
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(__dirname, 'build-docs.js');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    process.stdout.write('ok   ' + name + '\n');
  } catch (err) {
    failed++;
    process.stdout.write('FAIL ' + name + '\n  ' + (err && err.message) + '\n');
  }
}

function build(extraArgs) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-docs-test-'));
  const res = spawnSync('node', [BUILD, '--out', out].concat(extraArgs), { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, 'build failed: ' + res.stderr);
  return { out, stderr: res.stderr };
}

function htmlFiles(dir) {
  const files = [];
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name);
    if (fs.statSync(abs).isDirectory()) files.push(...htmlFiles(abs));
    else if (name.endsWith('.html')) files.push(abs);
  }
  return files;
}

function brokenLocalLinks(root) {
  const bad = [];
  for (const file of htmlFiles(root)) {
    const html = fs.readFileSync(file, 'utf8');
    for (const m of html.matchAll(/(?:href|src)="([^"#?]+)[^"]*"/g)) {
      const url = m[1];
      if (/^(https?:|mailto:|data:|\/\/)/.test(url)) continue;
      if (!fs.existsSync(path.resolve(path.dirname(file), url))) {
        bad.push(path.relative(root, file) + ' -> ' + url);
      }
    }
  }
  return bad;
}

// A local href/src file can exist while its #fragment points at nothing:
// checking only the path would pass a dead in-page or cross-page anchor.
function brokenLocalFragments(root) {
  const bad = [];
  const idsByFile = new Map();
  const idsOf = (file) => {
    if (!idsByFile.has(file)) {
      const html = fs.readFileSync(file, 'utf8');
      idsByFile.set(file, new Set(
        [...html.matchAll(/\b(?:id|name)="([^"]+)"/g)].map((m) => m[1])
      ));
    }
    return idsByFile.get(file);
  };
  for (const file of htmlFiles(root)) {
    const html = fs.readFileSync(file, 'utf8');
    for (const m of html.matchAll(/href="([^"]*)"/g)) {
      const href = m[1];
      if (!href.includes('#') || /^(https?:|mailto:|data:|\/\/)/.test(href)) continue;
      const hash = href.slice(href.indexOf('#') + 1);
      if (!hash) continue;
      const beforeHash = href.slice(0, href.indexOf('#')).split('?')[0];
      const target = beforeHash ? path.resolve(path.dirname(file), beforeHash) : file;
      if (!fs.existsSync(target) || !/\.html$/.test(target)) continue;
      let fragment;
      try { fragment = decodeURIComponent(hash); } catch { fragment = hash; }
      if (!idsOf(target).has(fragment)) {
        bad.push(path.relative(root, file) + ' -> ' + href);
      }
    }
  }
  return bad;
}

const pub = build([]);
const internal = build(['--with-internal']);

try {
  check('public build: no link warnings', () => {
    assert.ok(!/links to missing/.test(pub.stderr), pub.stderr);
  });

  check('internal build: no link warnings', () => {
    assert.ok(!/links to missing/.test(internal.stderr), internal.stderr);
  });

  check('public build: every relative href/src resolves', () => {
    const bad = brokenLocalLinks(pub.out);
    assert.deepStrictEqual(bad.slice(0, 10), [], bad.length + ' broken link(s)');
  });

  check('internal build: every relative href/src resolves', () => {
    const bad = brokenLocalLinks(internal.out);
    assert.deepStrictEqual(bad.slice(0, 10), [], bad.length + ' broken link(s)');
  });

  check('public build: every local #fragment resolves', () => {
    const bad = brokenLocalFragments(pub.out);
    assert.deepStrictEqual(bad.slice(0, 10), [], bad.length + ' broken fragment(s)');
  });

  check('internal build: every local #fragment resolves', () => {
    const bad = brokenLocalFragments(internal.out);
    assert.deepStrictEqual(bad.slice(0, 10), [], bad.length + ' broken fragment(s)');
  });

  check('public build: writes no maintainer pages', () => {
    assert.ok(!fs.existsSync(path.join(pub.out, 'decisions.html')));
    assert.ok(!fs.existsSync(path.join(pub.out, 'agent')));
  });

  check('public build: no link to a maintainer page', () => {
    for (const file of htmlFiles(pub.out)) {
      const html = fs.readFileSync(file, 'utf8');
      assert.ok(!/href="[^"]*(decisions|agent-notes)\.html/.test(html), path.relative(pub.out, file));
      assert.ok(!/href="(\.\.\/)*agent\//.test(html), path.relative(pub.out, file));
    }
  });

  check('public build: source-file links point at GitHub', () => {
    const html = fs.readFileSync(path.join(pub.out, 'features', 'docs-site.html'), 'utf8');
    assert.match(html, /href="https:\/\/github\.com\/[^/"]+\/[^/"]+\/blob\/master\/scripts\/build-docs\.js"/);
  });

  check('public feature pages cite no decision numbers', () => {
    const dir = path.join(ROOT, 'docs', 'features');
    const offenders = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.md') && !f.startsWith('_') && f !== 'docs-site.md')
      .filter((f) => /decisions\.md|decisions? §|§\d/i.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepStrictEqual(offenders, []);
  });

  check('public feature pages have no Implementation notes section', () => {
    // Implementation notes live in docs/agent/features/<slug>.md, which is
    // never published; a public page carries the user-facing surface only.
    const dir = path.join(ROOT, 'docs', 'features');
    const offenders = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.md') && !f.startsWith('_'))
      .filter((f) => /^## Implementation notes\s*$/m.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepStrictEqual(offenders, []);
  });

  check('merged pages leave a redirect at their old URL', () => {
    for (const [from, slug, anchor] of [['auth', 'providers', null],
      ['access-authentication', 'authentication', null]]) {
      const html = fs.readFileSync(path.join(pub.out, 'features', from + '.html'), 'utf8');
      const want = slug + '.html' + (anchor ? '#' + anchor : '');
      assert.ok(html.includes('url=' + want), from + '.html does not redirect to ' + want);
      const target = fs.readFileSync(path.join(pub.out, 'features', slug + '.html'), 'utf8');
      if (anchor) assert.ok(target.includes('id="' + anchor + '"'), slug + '.html has no #' + anchor);
    }
  });

  check('every public guide is in the top navigation', () => {
    const html = fs.readFileSync(path.join(pub.out, 'documentation.html'), 'utf8');
    const nav = html.slice(html.indexOf('<nav class="topnav"'), html.indexOf('</nav>'));
    for (const slug of ['getting-started', 'cli-commands', 'authentication', 'app-abilities', 'draft-craft']) {
      assert.ok(nav.includes('href="features/' + slug + '.html"'), slug + ' missing from the top nav');
    }
  });

  check('the landing page bar has no brand row and no extra gap under it', () => {
    // The landing page shows "mouaif" as the hero H1 right under the bar, so
    // its bar is the link row alone (topnav--minimal); every other page keeps
    // the brand, the only place the site name appears there.
    const landing = fs.readFileSync(path.join(pub.out, 'index.html'), 'utf8');
    const nav = landing.slice(landing.indexOf('<nav class="topnav'), landing.indexOf('</nav>'));
    assert.ok(nav.includes('topnav--minimal'), 'landing nav is not the minimal bar');
    assert.ok(!nav.includes('topnav-brand'), 'landing nav still renders the brand row');
    const guide = fs.readFileSync(path.join(pub.out, 'documentation.html'), 'utf8');
    const guideNav = guide.slice(guide.indexOf('<nav class="topnav"'), guide.indexOf('</nav>'));
    assert.ok(guideNav.includes('topnav-brand'), 'guide pages lost the brand row');
    // Two spacings stacked between the bar and the hero: the shared .main
    // padding plus the hero's own. Only the hero's should remain.
    const css = fs.readFileSync(path.join(pub.out, 'assets', 'site.css'), 'utf8');
    assert.match(css, /\.site--full \.main \{[^}]*padding: 0;/, 'landing main still carries page padding');
  });

  check('the landing page ends with the at-a-glance block', () => {
    // The screenshot hero stays untouched; the plain summary is added below
    // the existing sections, last on the page.
    const landing = fs.readFileSync(path.join(pub.out, 'index.html'), 'utf8');
    const glance = landing.indexOf('<section class="section" id="at-a-glance">');
    assert.ok(glance > landing.indexOf('id="abilities"'), 'at-a-glance is not after the abilities section');
    for (const line of [
    'Runs on your machine',
    'No account, no cloud',
    'Phone first, for real',
    'Nothing runs unnamed',
    'Your repo stays yours'
    ]) {
    assert.ok(landing.slice(glance).includes(line), 'at-a-glance is missing: ' + line);
    }
  });

  check('the landing page gives every screen its own titled section', () => {
    const landing = fs.readFileSync(path.join(pub.out, 'index.html'), 'utf8');
    assert.ok(landing.includes('<section class="section" id="screens">'), 'no #screens section');
    const sections = [...landing.matchAll(/<section class="screen(?: screen--flip)?" id="([^"]+)">([\s\S]*?)<\/section>/g)];
    assert.ok(sections.length >= 8, 'found ' + sections.length + ' screen sections');
    for (const [tag, id, inner] of sections) {
      assert.ok(/<h2>[^<]+<\/h2>/.test(inner), id + ' has no H2 title');
      assert.ok(/<p>[^<]+<\/p>/.test(inner), id + ' has no description paragraph');
      assert.match(inner, /<img src="features\/images\/landing\/[^"]+\.png"/, id + ' has no capture');
    }
    // Both layouts must exist: the flip is what alternates the capture sides.
    assert.ok(sections.some((s) => s[0].includes('screen--flip')), 'no flipped screen section');
    assert.ok(sections.some((s) => !s[0].includes('screen--flip')), 'no unflipped screen section');
    for (const id of ['chat', 'terminal', 'git', 'editor', 'draft-craft', 'approvals', 'subagent-images', 'inspector', 'chats', 'providers', 'agent-network', 'recurring', 'artifacts', 'extensions', 'themes']) {
    assert.ok(sections.some((s) => s[1] === id), 'no screen section for ' + id);
    }
    // The old bare grid is gone; its rules would leave the sections unstyled.
    const css = fs.readFileSync(path.join(pub.out, 'assets', 'site.css'), 'utf8');
    assert.ok(!/\.shot-row\b/.test(css), 'site.css still carries the retired .shot-row rules');
    assert.match(css, /\.screen--flip \{/, 'site.css has no .screen--flip rule');
  });

  check('presentation documents explicit subagent images with a capture', () => {
    const landing = fs.readFileSync(path.join(pub.out, 'index.html'), 'utf8');
    const section = /id="subagent-images">([\s\S]*?)<\/section>/.exec(landing);
    assert.ok(section, 'missing image-sharing presentation section');
    assert.ok(section[1].includes('nothing transfers by default'));
    assert.ok(section[1].includes('features/images/landing/subagent-images.png'));
    for (const slug of ['app-abilities', 'subagent-image-generation']) {
      const guide = fs.readFileSync(path.join(pub.out, 'features', slug + '.html'), 'utf8');
      assert.ok(guide.includes('images/landing/subagent-images.png'), slug + ' needs the capture');
      assert.ok(/never (forwarded|transfer)|never forwarded|No images transfer/i.test(guide), slug + ' must explain opt-in sharing');
    }
    const png = fs.readFileSync(path.join(pub.out, 'features/images/landing/subagent-images.png'));
    assert.equal(png.readUInt32BE(16), 780, 'retina phone capture width');
    assert.equal(png.readUInt32BE(20), 1400, 'retina phone capture height');
  });

  check('guide card summaries do not end on a dangling colon', () => {
    const html = fs.readFileSync(path.join(pub.out, 'documentation.html'), 'utf8');
    const blurbs = [...html.matchAll(/<a class="feature-card"[^>]*>[\s\S]*?<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    assert.ok(blurbs.length >= 4, 'found ' + blurbs.length + ' cards');
    for (const b of blurbs) assert.ok(!/:\s*$/.test(b), 'card ends with a colon: ' + b);
  });

  check('every page carries a link-preview og:url', () => {
    for (const file of htmlFiles(pub.out)) {
      const html = fs.readFileSync(file, 'utf8');
      // The tiny forwarding pages for a merged slug carry a canonical only.
      if (/http-equiv="refresh"/.test(html)) continue;
      const m = /<meta property="og:url" content="([^"]+)"/.exec(html);
      assert.ok(m, path.relative(pub.out, file) + ' has no og:url');
      assert.match(m[1], /^https:\/\/[^/]+\/[^"]+\.html$/, path.relative(pub.out, file));
    }
  });

  check('the landing page previews the first landing capture', () => {
    const html = fs.readFileSync(path.join(pub.out, 'index.html'), 'utf8');
    const img = /<meta property="og:image" content="([^"]+)"/.exec(html);
    assert.ok(img, 'landing page has no og:image');
    assert.match(img[1], /^https:\/\/[^"]+\/features\/images\/landing\/chat-tools\.png$/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
    // The declared size must be the real PNG size, read without decoding it.
    const png = fs.readFileSync(path.join(ROOT, 'docs', 'features', 'images', 'landing', 'chat-tools.png'));
    const w = /<meta property="og:image:width" content="(\d+)"/.exec(html);
    const h = /<meta property="og:image:height" content="(\d+)"/.exec(html);
    assert.ok(w && h, 'og:image size is not declared');
    assert.strictEqual(Number(w[1]), png.readUInt32BE(16), 'og:image:width');
    assert.strictEqual(Number(h[1]), png.readUInt32BE(20), 'og:image:height');
  });

  check('a feature page previews its own first image', () => {
    const inspector = fs.readFileSync(path.join(pub.out, 'features', 'inspector.html'), 'utf8');
    assert.match(inspector, /og:image" content="https:\/\/[^"]+\/features\/images\/inspector\/mobile-360-all-on\.png"/);
    const draft = fs.readFileSync(path.join(pub.out, 'features', 'draft-craft.html'), 'utf8');
    assert.match(draft, /og:image" content="https:\/\/[^"]+\/features\/images\/draft-craft\/annotator-canvas-360\.png"/);
  });

  check('a page with no image advertises no preview image', () => {
    const html = fs.readFileSync(path.join(pub.out, 'features', 'getting-started.html'), 'utf8');
    assert.ok(!/property="og:image"/.test(html), 'getting-started.html declares an og:image');
    assert.ok(/property="og:url"/.test(html), 'getting-started.html lost its og:url');
  });

  check('inline code keeps a literal [text](url) as text', () => {
    const html = fs.readFileSync(path.join(pub.out, 'features', 'markdown-renderer.html'), 'utf8');
    assert.match(html, /<code>\[text\]\(url\)<\/code>/);
  });

  check('a double-backtick span can hold a single backtick', () => {
    const html = fs.readFileSync(path.join(pub.out, 'features', 'at-mention.html'), 'utf8');
    assert.match(html, /<code>@mcp__fs__read:path=`\/etc\/my file`<\/code>/);
  });

  check('the feature reference lists every indexed feature page', () => {
    // mouaif-features.md is the page users hand to an AI agent so it can look
    // up what the app does. A feature page missing from it is invisible to
    // that agent, so it must track the docs/README.md index.
    const slugs = (file, pattern) => new Set([...fs.readFileSync(file, 'utf8')
    .matchAll(pattern)].map((m) => m[1]));
    // The index writes features/<slug>.md; the reference page links its own
    // siblings as bare <slug>.md. Maintainer pages (decisions, agent notes)
    // are never part of the reference.
    const indexed = slugs(path.join(ROOT, 'docs', 'README.md'),
    /\]\(features\/([a-z0-9-]+)\.md(?:#[a-z0-9-]+)?\)/g);
    const listed = slugs(path.join(ROOT, 'docs', 'features', 'mouaif-features.md'),
    /\]\((?:features\/)?([a-z0-9-]+)\.md(?:#[a-z0-9-]+)?\)/g);
    const missing = [...indexed].filter((s) => s !== 'mouaif-features' && !listed.has(s)).sort();
    assert.deepStrictEqual(missing, [], missing.length + ' feature page(s) missing from the reference');
  });
} finally {
  fs.rmSync(pub.out, { recursive: true, force: true });
  fs.rmSync(internal.out, { recursive: true, force: true });
}

if (failed) {
  process.stdout.write(failed + ' check(s) failed\n');
  process.exit(1);
}
process.stdout.write('all docs link checks passed\n');
