'use strict';

// Meta-test: the published documentation site matches the Markdown sources.
//
// GitHub Pages serves the site from `master` / `docs`, and Pages never runs
// our build — the generated HTML is committed next to the Markdown. So a doc
// edit that skips the publish step leaves the live site describing the old
// behaviour, with nothing to catch it: `scripts/test-docs-links.js` reads the
// rendered HTML, so it happily validates a page that has silently gone stale.
//
// That is not hypothetical. `docs/features/tool-groups.md` kept a "Web
// preview" group row for six commits after the tool moved into the Chats
// family, and `docs/features/docker-race-test.html` was never generated at
// all — its page was absent from the site from the commit that added it.
//
// `node scripts/publish-docs.js --check` builds the public site in a temp dir
// and diffs it against `docs/`. This runs that check, so `npm test` fails on
// drift instead of leaving it for whoever next runs the publish step.
//
// Skipped when there is no reason to expect the committed site to be current:
// a source tarball (no `docs/`), or a checkout where the docs were never
// published (no generated pages at all).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const FEATURES = path.join(DOCS, 'features');

// Exercise orphan detection against an isolated fixture. The publisher derives
// its repository from its own location, so copy it beside a fixture builder
// rather than adding generated files to the real docs/ tree.
function testGeneratedOrphans() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-docs-publish-'));
  try {
    const scripts = path.join(fixture, 'scripts');
    const docs = path.join(fixture, 'docs');
    fs.mkdirSync(path.join(scripts), { recursive: true });
    fs.mkdirSync(path.join(docs, 'features', 'images'), { recursive: true });
    fs.mkdirSync(path.join(docs, 'assets', 'nested'), { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, 'scripts', 'publish-docs.js'),
      path.join(scripts, 'publish-docs.js')
    );

    const write = (rel, contents) => {
      const file = path.join(docs, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    };
    write('index.html', 'index');
    write('documentation.html', 'documentation');
    write('.nojekyll', '');
    write('README.md', 'source markdown');
    write('assets/site.css', 'css');
    write('assets/nested/keep.txt', 'expected nested asset');
    write('features/guide.html', 'guide');
    write('features/guide.md', 'source markdown');
    write('features/images/guide.png', 'source image');

    // A controlled build keeps this regression test fast and lets it include
    // a nested generated asset, which the real builder does not currently emit.
    const builder = path.join(scripts, 'build-docs.js');
    const writeBuilder = (includeDocumentation) => {
      const documentation = includeDocumentation
        ? "fs.writeFileSync(path.join(out, 'documentation.html'), 'documentation');"
        : '';
      fs.writeFileSync(builder, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const out = process.argv[process.argv.indexOf('--out') + 1];
fs.mkdirSync(path.join(out, 'assets', 'nested'), { recursive: true });
fs.mkdirSync(path.join(out, 'features'), { recursive: true });
fs.writeFileSync(path.join(out, 'index.html'), 'index');
${documentation}
fs.writeFileSync(path.join(out, '.nojekyll'), '');
fs.writeFileSync(path.join(out, 'assets', 'site.css'), 'css');
fs.writeFileSync(path.join(out, 'assets', 'nested', 'keep.txt'), 'expected nested asset');
fs.writeFileSync(path.join(out, 'features', 'guide.html'), 'guide');
`);
    };
    writeBuilder(true);

    const check = () => {
      const run = spawnSync(
        process.execPath,
        [path.join(scripts, 'publish-docs.js'), '--check'],
        { cwd: fixture, encoding: 'utf8', timeout: 30000 }
      );
      return { status: run.status, output: (run.stdout || '') + (run.stderr || '') };
    };

    const clean = check();
    assert.equal(clean.status, 0, 'clean fixture should pass:\n' + clean.output);
    assert.doesNotMatch(clean.output, /orphan docs\//,
      'Markdown and source images must not be reported as generated orphans');

    writeBuilder(false);
    const rootOrphan = check();
    assert.equal(rootOrphan.status, 1, 'an orphan root output should fail');
    assert.match(rootOrphan.output, /orphan docs\/documentation\.html/);
    writeBuilder(true);

    write('assets/orphan.css', 'orphan');
    write('assets/nested/orphan.txt', 'orphan');
    const assetOrphans = check();
    assert.equal(assetOrphans.status, 1, 'orphan assets should fail');
    assert.match(assetOrphans.output, /orphan docs\/assets\/orphan\.css/);
    assert.match(assetOrphans.output, /orphan docs\/assets\/nested\/orphan\.txt/);

    console.log('docs publish: generated root and recursive asset orphan checks passed');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

testGeneratedOrphans();

function countHtml(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.html')).length;
  } catch {
    return 0;
  }
}

const published = countHtml(FEATURES);

if (!fs.existsSync(path.join(DOCS, 'index.html')) || published === 0) {
  console.log('docs publish: skipped — docs/ has no generated site to keep in sync');
} else {
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'publish-docs.js'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    // The check builds the whole site; a cold run is a few seconds.
    timeout: 180000
  });
  const output = (run.stdout || '') + (run.stderr || '');
  assert.equal(run.status, 0,
    'docs/ is out of date with the Markdown sources — run `npm run docs:publish` and commit the result.\n' + output.trim());
  console.log('docs publish: the committed site matches the Markdown sources (' + published + ' feature pages)');
}
