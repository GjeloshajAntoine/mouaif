'use strict';

// Smoke test for src/tools/files.js.
//
// Covers the same shape the other tool test scripts use (assert +
// pass/fail tally). No test framework — a single script that exits 0
// on full pass, 1 on any failure.

const fs = require('fs');
const os = require('os');
const path = require('path');

const files = require('../src/tools/files.js');

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, label) {
  if (cond) { passed++; }
  else { failed++; failures.push(label); console.error('FAIL', label); }
}

function deepEqual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'mouaif-file-tools-'));
}

function writeFile(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

(async function main() {
  // ---- globToRegExp -----------------------------------------------
  assert(files.globToRegExp('*.js') instanceof RegExp, 'globToRegExp returns a RegExp');
  assert(files.globToRegExp('*.js').test('foo.js'), 'glob * matches stem.js');
  assert(!files.globToRegExp('*.js').test('foo.ts'), 'glob *.js does not match foo.ts');
  assert(files.globToRegExp('**/*.js').test('a/b/c.js'), 'glob **/*.js matches deep paths');
  assert(files.globToRegExp('src/**/*.test.js').test('src/x/foo.test.js'), 'glob src/**/*.test.js matches');
  assert(!files.globToRegExp('src/**/*.test.js').test('lib/x/foo.test.js'), 'glob src/**/*.test.js is anchored to src/');
  assert(files.globToRegExp('README.md').test('README.md'), 'glob literal matches');
  assert(files.globToRegExp('README.md').test('readme.md'), 'glob is case-insensitive so a model need not guess project casing');
  assert(files.globToRegExp('readme.md').test('README.md'), 'glob is case-insensitive in both directions');
  // Bare (non-glob) patterns are directory-or-file prefixes: `src` matches
  // every file under src/ (the `/**` suffix is implied), so a model that
  // asks to "list src" gets an answer instead of nothing.
  assert(files.globToRegExp('src').test('src/index.js'), 'bare glob src matches a file under src');
  assert(files.globToRegExp('src').test('src/utils/new.js'), 'bare glob src matches nested files too');
  assert(files.globToRegExp('src').test('other.js') === false, 'bare glob src does not match outside src');
  assert(files.globToRegExp('src/index.js').test('src/index.js'), 'bare glob with a full file path matches it');

  // ---- SPEC shape ------------------------------------------------
  assert(files.SPECS.read_file.function.name === 'read_file', 'read_file spec name');
  assert(files.SPECS.list_files.function.name === 'list_files', 'list_files spec name');
  assert(files.SPECS.search_files.function.name === 'search_files', 'search_files spec name');
  assert(files.SPECS.write_file.function.name === 'write_file', 'write_file spec name');
  assert(files.SPECS.edit_file.function.name === 'edit_file', 'edit_file spec name');
  for (const n of files.FILE_TOOL_NAMES) {
    const s = files.SPECS[n];
    assert(s && s.type === 'function' && s.function && s.function.parameters && s.function.parameters.type === 'object', n + ' has OpenAI shape');
    // read_file, search_files, write_file require at least one arg;
    // list_files takes an optional pattern only.
    if (n !== 'list_files') {
      assert(Array.isArray(s.function.parameters.required) && s.function.parameters.required.length >= 1, n + ' has required[]');
    } else {
      assert(!s.function.parameters.required || s.function.parameters.required.length === 0, n + ' has empty required[]');
    }
  }
  assert(files.isFileToolName('read_file'), 'isFileToolName(read_file) true');
  assert(files.isFileToolName('edit_file'), 'isFileToolName(edit_file) true');
  assert(!files.isFileToolName('shell'), 'isFileToolName(shell) false');
  assert(!files.isFileToolName('mcp__x__y'), 'isFileToolName(mcp__x__y) false');

  // ---- resolveSandbox --------------------------------------------
  const root = tmpdir('ft-');
  const realRoot = fs.realpathSync(root);
  assert(files.resolveSandbox(root) === realRoot, 'resolveSandbox returns realpath');
  let threw = null;
  try { files.resolveSandbox(path.join(root, 'no-such-dir')); } catch (e) { threw = e; }
  assert(threw && threw.code === 'ENOENT', 'resolveSandbox throws ENOENT on missing dir');
  threw = null;
  try { files.resolveSandbox(''); } catch (e) { threw = e; }
  assert(threw && threw.code === 'EBADINPUT', 'resolveSandbox throws EBADINPUT on empty');

  // ---- runFileTool: read_file ------------------------------------
  const fileA = path.join(root, 'src', 'index.js');
  writeFile(fileA, 'one\ntwo\nthree\nfour\nfive\n');
  const r1 = await files.runFileTool('read_file', { projectDir: root, args: { path: 'src/index.js' } });
  assert(r1.ok === true, 'read_file ok');
  assert(r1.result.relPath === 'src/index.js', 'read_file relPath normalized');
  assert(r1.content.includes('# File: src/index.js'), 'read_file content has file header');
  assert(r1.content.includes('three'), 'read_file content has body');

  // Slice.
  const r1s = await files.runFileTool('read_file', { projectDir: root, args: { path: 'src/index.js', startLine: 2, endLine: 4 } });
  assert(r1s.ok === true, 'read_file slice ok');
  assert(r1s.result.startLine === 2 && r1s.result.endLine === 4, 'read_file slice line range');
  assert(r1s.result.body.split('\n').length === 3, 'read_file slice body has 3 lines');
  assert(!r1s.content.includes('one\n'), 'read_file slice excludes line 1');

  // ETOOL_CAP on whole-file large read (line cap).
  const big = path.join(root, 'big.js');
  writeFile(big, ('x\n').repeat(files.DEFAULT_READ_MAX_LINES + 1));
  const r1c = await files.runFileTool('read_file', { projectDir: root, args: { path: 'big.js' } });
  assert(r1c.ok === false && r1c.result.error.code === 'ETOOL_CAP', 'read_file ETOOL_CAP on oversized whole-file read');
  const r1cs = await files.runFileTool('read_file', { projectDir: root, args: { path: 'big.js', startLine: 1, endLine: 1 } });
  assert(r1cs.ok === true, 'read_file slice bypasses ETOOL_CAP');
  assert(files.SPECS.read_file.function.description.includes('both startLine and endLine'), 'read_file documents paired bounds');
  for (const bound of [{ startLine: 2 }, { endLine: 2 }]) {
    const one = await files.runFileTool('read_file', { projectDir: root, args: { path: 'big.js', ...bound } });
    assert(!one.ok && one.result.error.code === 'ETOOL_CAP', 'one bound still uses the whole-file line cap');
  }
  assert(!/chars scanned/.test(files.SPECS.search_files.function.description), 'no scan budget promised for matched text');

  // Outside project.
  const r1o = await files.runFileTool('read_file', { projectDir: root, args: { path: '../outside.js' } });
  assert(r1o.ok === false && r1o.result.error.code === 'EOUTSIDE_PROJECT', 'read_file EOUTSIDE_PROJECT on ..');
  const r1a = await files.runFileTool('read_file', { projectDir: root, args: { path: '/etc/hosts' } });
  assert(r1a.ok === false && r1a.result.error.code === 'EOUTSIDE_PROJECT', 'read_file EOUTSIDE_PROJECT on absolute outside');
  // A name that merely starts with `..` is inside the project.
  writeFile(path.join(root, '..notes.md'), 'dots');
  const r1d = await files.runFileTool('read_file', { projectDir: root, args: { path: '..notes.md' } });
  assert(r1d.ok === true && r1d.result.body === 'dots', 'read_file reads a ..-prefixed file name');
  const r1dw = await files.runFileTool('write_file', { projectDir: root, args: { path: '...draft/x.md', content: 'x' } });
  assert(r1dw.ok === true, 'write_file writes under a ...-prefixed folder');
  for (const self of ['.', './', root]) {
    const r1r = await files.runFileTool('read_file', { projectDir: root, args: { path: self } });
    assert(r1r.ok === false && r1r.result.error.code === 'ENOTFILE', 'read_file calls ' + JSON.stringify(self) + ' the project folder, not an escape');
  }
  const r1ws = await files.runFileTool('read_file', { projectDir: root, args: { path: ' ..notes.md\n' } });
  assert(r1ws.ok === true && r1ws.result.relPath === '..notes.md', 'read_file trims spaces and a newline around the path');
  const r1ww = await files.runFileTool('write_file', { projectDir: root, args: { path: 'trimmed.md\n', content: 't' } });
  assert(r1ww.ok === true && fs.existsSync(path.join(root, 'trimmed.md')) && !fs.existsSync(path.join(root, 'trimmed.md\n')), 'write_file does not put a trailing newline in the file name');
  writeFile(path.join(root, 'spaced.md '), 'real');
  const r1wr = await files.runFileTool('read_file', { projectDir: root, args: { path: 'spaced.md ' } });
  assert(r1wr.ok === true && r1wr.result.body === 'real', 'read_file keeps a trailing space that is really in the name');
  fs.rmSync(path.join(root, 'trimmed.md'));
  fs.rmSync(path.join(root, 'spaced.md '));
  const r1rw = await files.runFileTool('write_file', { projectDir: root, args: { path: '.', content: 'x' } });
  assert(r1rw.ok === false && r1rw.result.error.code === 'ENOTFILE', 'write_file refuses the project folder as not a file');
  fs.rmSync(path.join(root, '..notes.md'));
  fs.rmSync(path.join(root, '...draft'), { recursive: true });

  // A project opened through a symlink: the model is told the alias path, and
  // an absolute path through it names a file inside the project.
  const aliasDir = tmpdir('mouaif-file-tools-alias-');
  const alias = path.join(aliasDir, 'proj');
  fs.symlinkSync(root, alias, 'dir');
  const r1l = await files.runFileTool('read_file', { projectDir: alias, args: { path: path.join(alias, 'src', 'index.js') } });
  assert(r1l.ok === true && r1l.result.relPath === 'src/index.js', 'read_file accepts an absolute path through the project symlink alias');
  const r1lw = await files.runFileTool('write_file', { projectDir: alias, args: { path: path.join(alias, 'alias-new', 'n.md'), content: 'n' } });
  assert(r1lw.ok === true && fs.readFileSync(path.join(root, 'alias-new', 'n.md'), 'utf8') === 'n', 'write_file creates a new file through the project symlink alias');
  fs.rmSync(path.join(root, 'alias-new'), { recursive: true });
  const outsideDir = tmpdir('mouaif-file-tools-out-');
  writeFile(path.join(outsideDir, 'secret.txt'), 'secret');
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(root, 'leak.txt'));
  const r1ll = await files.runFileTool('read_file', { projectDir: alias, args: { path: path.join(alias, 'leak.txt') } });
  assert(r1ll.ok === false && r1ll.result.error.code === 'EOUTSIDE_PROJECT', 'read_file still refuses an in-project symlink leading out, named through the alias');
  fs.rmSync(path.join(root, 'leak.txt'));
  fs.rmSync(aliasDir, { recursive: true, force: true });

  // A dangling symlink is not a missing name: writing to it creates its
  // target, so the target is what must stay inside the project.
  fs.symlinkSync(path.join(outsideDir, 'planted.txt'), path.join(root, 'dangling-out'));
  const r1dl = await files.runFileTool('write_file', { projectDir: root, args: { path: 'dangling-out', content: 'x' } });
  assert(r1dl.ok === false && r1dl.result.error.code === 'EOUTSIDE_PROJECT', 'write_file refuses a dangling symlink leading out');
  assert(!fs.existsSync(path.join(outsideDir, 'planted.txt')), 'write_file creates nothing outside through a dangling symlink');
  fs.symlinkSync(path.join(outsideDir, 'gone'), path.join(root, 'dangling-dir'));
  const r1dd = await files.runFileTool('write_file', { projectDir: root, args: { path: 'dangling-dir/sub/f.txt', content: 'x' } });
  assert(r1dd.ok === false && r1dd.result.error.code === 'EOUTSIDE_PROJECT', 'write_file refuses a new path below a dangling symlink leading out');
  assert(!fs.existsSync(path.join(outsideDir, 'gone')), 'write_file creates no folder outside through a dangling symlink');
  fs.symlinkSync('dangling-target.md', path.join(root, 'dangling-in'));
  const r1di = await files.runFileTool('write_file', { projectDir: root, args: { path: 'dangling-in', content: 'in' } });
  assert(r1di.ok === true && fs.readFileSync(path.join(root, 'dangling-target.md'), 'utf8') === 'in', 'write_file still writes through a dangling symlink that stays inside');
  fs.symlinkSync('loop-b', path.join(root, 'loop-a'));
  fs.symlinkSync('loop-a', path.join(root, 'loop-b'));
  const r1lp = await files.runFileTool('write_file', { projectDir: root, args: { path: 'loop-a', content: 'x' } });
  assert(r1lp.ok === false && r1lp.result.error.code === 'ELOOP', 'write_file refuses a symlink loop');
  for (const name of ['dangling-out', 'dangling-dir', 'dangling-in', 'dangling-target.md', 'loop-a', 'loop-b']) fs.rmSync(path.join(root, name));
  fs.rmSync(outsideDir, { recursive: true, force: true });

  // ---- runFileTool: list_files -----------------------------------
  writeFile(path.join(root, 'src', 'a.js'), 'a');
  writeFile(path.join(root, 'src', 'b.ts'), 'b');
  writeFile(path.join(root, 'src', 'c.css'), 'c');
  writeFile(path.join(root, 'README.md'), '# hi');
  writeFile(path.join(root, 'node_modules', 'lib', 'd.js'), 'd');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  writeFile(path.join(root, '.git', 'HEAD'), 'ref: ...');
  writeFile(path.join(root, '.next', 'cache.js'), 'cache');

  const r2 = await files.runFileTool('list_files', { projectDir: root, args: {} });
  assert(r2.ok === true, 'list_files ok');
  const paths = r2.result.entries.map((e) => e.path).sort();
  assert(paths.indexOf('src/a.js') >= 0, 'list_files includes src/a.js');
  const recursive = async pattern => (await files.runFileTool('list_files', { projectDir: root, args: { pattern } })).result.entries.map(entry => entry.path);
  assert((await recursive('**/a.js')).includes('src/a.js'), 'recursive glob finds nested filenames');
  assert((await recursive('src/**/a.js')).includes('src/a.js'), 'recursive glob allows zero directories');
  assert(!(await recursive('**/ME.md')).includes('README.md'), 'recursive glob rejects partial filenames');
  assert(paths.indexOf('src/b.ts') >= 0, 'list_files includes src/b.ts');
  assert(paths.indexOf('README.md') >= 0, 'list_files includes README.md');
  assert(paths.indexOf('.next/cache.js') >= 0, 'list_files includes .next');
  assert(paths.indexOf('node_modules/lib/d.js') === -1, 'list_files skips node_modules');
  assert(paths.indexOf('.git/HEAD') === -1, 'list_files skips .git');

  // Glob pattern.
  const r2g = await files.runFileTool('list_files', { projectDir: root, args: { pattern: 'src/*.js' } });
  assert(r2g.ok === true, 'list_files glob ok');
  const gp = r2g.result.entries.map((e) => e.path);
  assert(gp.indexOf('src/a.js') >= 0 && gp.indexOf('src/b.ts') === -1, 'list_files src/*.js matches only .js');
  // Bare directory pattern: `src` (no `/**`) implies the subtree, so a
  // model that says "list src" gets the files rather than an empty list.
  const r2b = await files.runFileTool('list_files', { projectDir: root, args: { pattern: 'src' } });
  assert(r2b.ok === true, 'list_files bare-dir pattern ok');
  const bp = r2b.result.entries.map((e) => e.path);
  assert(bp.indexOf('src/a.js') >= 0 && bp.indexOf('src/b.ts') >= 0, 'list_files bare `src` lists the subtree');
  assert(bp.indexOf('README.md') === -1, 'list_files bare `src` does not leak outside src');

  // Scope: "." is the whole project, and a pattern that starts inside a
  // skipped folder lists that folder (only the unscoped walk skips it).
  const listed = async (pattern) => {
    const r = await files.runFileTool('list_files', { projectDir: root, args: { pattern } });
    return r.ok ? r.result.entries.map((e) => e.path) : r.result.error.code;
  };
  for (const dot of ['.', './', root]) {
    const lp = await listed(dot);
    assert(Array.isArray(lp) && lp.indexOf('src/a.js') >= 0 && lp.indexOf('README.md') >= 0, 'list_files ' + JSON.stringify(dot === root ? '<root abs>' : dot) + ' lists the whole project');
  }
  writeFile(path.join(root, 'node_modules', 'lib', 'node_modules', 'inner', 'e.js'), 'e');
  assert(deepEqual(await listed('node_modules/lib'), ['node_modules/lib/d.js']), 'list_files names a skipped folder and lists it, still skipping nested node_modules');
  assert(deepEqual(await listed('node_modules/lib/**/*.js'), ['node_modules/lib/d.js']), 'list_files glob starting inside a skipped folder lists it');
  assert(deepEqual(await listed('node_modules/lib/d.js'), ['node_modules/lib/d.js']), 'list_files names one file inside a skipped folder');
  assert((await listed('**/d.js')).length === 0, 'list_files unscoped glob still skips node_modules');
  const srcJs = (lp) => Array.isArray(lp) && lp.indexOf('src/a.js') >= 0 && lp.every((x) => /^src\/[^/]+\.js$/.test(x));
  assert(srcJs(await listed('./src/*.js')), 'list_files drops a leading ./ from a glob');
  assert(srcJs(await listed(path.join(root, 'src', '*.js'))), 'list_files accepts an absolute glob inside the project');
  assert(await listed('../elsewhere') === 'EOUTSIDE_PROJECT', 'list_files refuses a relative path outside the project');
  assert(await listed('/etc/*.conf') === 'EOUTSIDE_PROJECT', 'list_files refuses an absolute glob outside the project');
  fs.rmSync(path.join(root, 'node_modules', 'lib', 'node_modules'), { recursive: true });

  // Text files without a known extension are listed (search_files finds them
  // too); binaries are not.
  const plainNames = ['Dockerfile', 'Makefile', 'LICENSE', '.gitignore', '.env.example', 'go.mod', 'yarn.lock', 'data.csv', 'main.tf'];
  const plainDir = path.join(root, 'plain');
  for (const n of plainNames) writeFile(path.join(plainDir, n), 'text ' + n + '\n');
  fs.writeFileSync(path.join(plainDir, 'blob.unknown'), Buffer.from([0x50, 0x4b, 0x00, 0x00, 0x01]));
  fs.writeFileSync(path.join(plainDir, 'font.woff2'), Buffer.from('wOF2 looks like text but is a font'));
  const plainListed = await listed('plain');
  assert(plainNames.every((n) => plainListed.indexOf('plain/' + n) >= 0), 'list_files lists extensionless and unknown-extension text files');
  assert(plainListed.indexOf('plain/blob.unknown') === -1, 'list_files skips an unknown-extension binary');
  assert(plainListed.indexOf('plain/font.woff2') === -1, 'list_files skips a known binary extension without reading it');
  fs.rmSync(plainDir, { recursive: true });


  // Empty pattern.
  const r2z = await files.runFileTool('list_files', { projectDir: root, args: { pattern: '   ' } });
  assert(r2z.ok === true && r2z.result.pattern === '', 'list_files blank pattern treated as no filter');

  // ---- runFileTool: toolOutput layout formats --------------------
  // tree (default): indented hierarchy, directories printed once with a
  // trailing slash and files nested two spaces deeper.
  const lgTree = await files.runFileTool('list_files', { projectDir: root, args: { pattern: 'src/*.js' }, toolOutput: { structure: 'tree' } });
  assert(/\nsrc\/\n  a\.js/.test(lgTree.content), 'tree layout: indented dir + nested file');
  // json: the structured result verbatim.
  const lgJson = await files.runFileTool('list_files', { projectDir: root, args: { pattern: 'src/*.js' }, toolOutput: { structure: 'json' } });
  const lgParsed = JSON.parse(lgJson.content);
  assert(Array.isArray(lgParsed.entries) && lgParsed.entries.some((e) => e.path === 'src/a.js'), 'json layout: parseable entries with full paths');
  // No toolOutput at all resolves to the tree layout.
  const lgDefault = await files.runFileTool('list_files', { projectDir: root, args: { pattern: 'src/*.js' } });
  assert(/\nsrc\/\n  a\.js/.test(lgDefault.content), 'no toolOutput falls back to the tree layout');
  // legacy/invalid structures fall back to tree.
  for (const legacy of ['grouped', 'full', 'concise', 'bogus']) {
    const lgLegacy = await files.runFileTool('list_files', { projectDir: root, args: { pattern: 'src/*.js' }, toolOutput: { structure: legacy } });
    assert(/\nsrc\/\n  a\.js/.test(lgLegacy.content), 'legacy structure "' + legacy + '" falls back to tree');
    assert(!lgLegacy.content.includes('# src/'), 'legacy structure "' + legacy + '" no longer prints a directory header');
  }

  // ---- runFileTool: search_files ---------------------------------
  writeFile(path.join(root, 'src', 'auth.js'), 'export function login() {}\nexport const TOKEN = "x";\n');
  writeFile(path.join(root, 'src', 'logout.js'), 'export function logout() {}\n');
  const r3 = await files.runFileTool('search_files', { projectDir: root, args: { query: 'function (login|logout)' } });
  assert(r3.ok === true, 'search_files ok');
  const r3p = r3.result.matches.map((m) => m.path + ':' + m.line);
  assert(r3p.some((s) => s.startsWith('src/auth.js:1')), 'search_files finds auth.js:1');
  assert(r3p.some((s) => s.startsWith('src/logout.js:1')), 'search_files finds logout.js:1');
  assert(r3.result.filesScanned === 2, 'search_files filesScanned counts the matched files');

  // search_files layouts: json parses; tree indents matches under the path.
  const r3j = await files.runFileTool('search_files', { projectDir: root, args: { query: 'function (login|logout)' }, toolOutput: { structure: 'json' } });
  assert(Array.isArray(JSON.parse(r3j.content).matches), 'search_files json layout parseable');
  const r3t = await files.runFileTool('search_files', { projectDir: root, args: { query: 'function (login|logout)' }, toolOutput: { structure: 'tree' } });
  assert(/\nsrc\//.test(r3t.content) && /\n {4}1: /.test(r3t.content), 'search_files tree layout indents matches');

  // Path filter (directory and single file).
  const r3d = await files.runFileTool('search_files', { projectDir: root, args: { query: 'function (login|logout)', path: 'src' } });
  assert(r3d.ok === true, 'search_files directory path filter ok');
  assert(r3d.result.matches.some((m) => m.path === 'src/auth.js'), 'search_files directory path includes auth.js');
  assert(r3d.result.matches.some((m) => m.path === 'src/logout.js'), 'search_files directory path includes logout.js');
  const r3dot = await files.runFileTool('search_files', { projectDir: root, args: { query: 'TOKEN', path: '.' } });
  assert(r3dot.ok === true && r3dot.result.filesScanned === 1, 'search_files dot path means whole project');
  const r3f = await files.runFileTool('search_files', { projectDir: root, args: { query: 'TOKEN', path: 'src/auth.js' } });
  assert(r3f.ok === true, 'search_files path filter ok');
  assert(r3f.result.matches.length === 1, 'search_files path filter narrows to one file');
  assert(r3f.result.matches[0].path === 'src/auth.js', 'search_files path filter result is the file');
  // A missing / partial directory path is treated as a subtree prefix
  // instead of silently returning zero matches: `src/util` (typo or a dir
  // not created yet) still searches everything under the nearest existing
  // ancestor `src`.
  const r3sub = await files.runFileTool('search_files', { projectDir: root, args: { query: 'function (login|logout)', path: 'src/util' } });
  assert(r3sub.ok === true, 'search_files missing-dir subtree path ok');
  assert(r3sub.result.matches.length > 0, 'search_files missing-dir subtree still finds matches');

  // Bad regex.
  const r3b = await files.runFileTool('search_files', { projectDir: root, args: { query: '(' } });
  assert(r3b.ok === false && r3b.result.error.code === 'EBADINPUT', 'search_files bad regex -> EBADINPUT');

  // Missing query.
  const r3m = await files.runFileTool('search_files', { projectDir: root, args: {} });
  assert(r3m.ok === false && r3m.result.error.code === 'EBADINPUT', 'search_files missing query -> EBADINPUT');

  // ---- runFileTool: write_file -----------------------------------
  const newFile = path.join(root, 'src', 'utils', 'new.js');
  const w1 = await files.runFileTool('write_file', { projectDir: root, args: { path: 'src/utils/new.js', content: 'export const x = 1;\n' } });
  assert(w1.ok === true, 'write_file ok');
  assert(fs.existsSync(newFile), 'write_file created file on disk');
  assert(fs.readFileSync(newFile, 'utf8') === 'export const x = 1;\n', 'write_file content matches');

  // Overwrite.
  const w2 = await files.runFileTool('write_file', { projectDir: root, args: { path: 'src/utils/new.js', content: 'replaced\n' } });
  assert(w2.ok === true, 'write_file overwrite ok');
  assert(fs.readFileSync(newFile, 'utf8') === 'replaced\n', 'write_file overwrite content matches');

  // edit_file performs an exact replacement rather than interpreting a
  // one-line patch as the complete file body.
  const e1 = await files.runFileTool('edit_file', { projectDir: root, args: { file: 'src/utils/new.js', oldText: 'replaced', newText: 'edited' } });
  assert(e1.ok === true, 'edit_file alias ok');
  assert(fs.readFileSync(newFile, 'utf8') === 'edited\n', 'edit_file alias overwrites content');
  const beforeBadEdit = fs.readFileSync(newFile, 'utf8');
  const e2 = await files.runFileTool('edit_file', { projectDir: root, args: { file: 'src/utils/new.js', content: 'dangerous partial body' } });
  assert(e2.ok === false && e2.result.error.code === 'EBADINPUT', 'edit_file rejects write_file-style content');
  assert(fs.readFileSync(newFile, 'utf8') === beforeBadEdit, 'rejected edit_file leaves file unchanged');
  const e3 = await files.runFileTool('edit_file', { projectDir: root, args: { path: 'src/utils/new.js', oldText: 'missing', newText: 'x' } });
  assert(e3.ok === false && e3.result.error.code === 'ENO_MATCH', 'edit_file rejects missing oldText');

  // An ASCII match must not silently transcode unrelated Latin-1 bytes.
  const encodingFile = path.join(root, 'encoding.txt');
  const latin1 = Buffer.from('status=old\r\ncafé\r\n', 'latin1');
  writeFile(encodingFile, latin1);
  const encodingEdit = { projectDir: root, args: { path: 'encoding.txt', oldText: 'old', newText: 'new' } };
  const invalidEncoding = await files.runFileTool('edit_file', encodingEdit);
  assert(!invalidEncoding.ok && invalidEncoding.result.error.code === 'EENCODING', 'edit_file refuses invalid UTF-8');
  assert(fs.readFileSync(encodingFile).equals(latin1), 'edit_file leaves non-UTF-8 bytes intact');

  // A real U+FFFD in valid UTF-8 is not a decoding failure.
  writeFile(encodingFile, '\uFEFFstatus=old\r\ncafé\uFFFD\r\n');
  const validEncoding = await files.runFileTool('edit_file', encodingEdit);
  assert(validEncoding.ok && fs.readFileSync(encodingFile).equals(Buffer.from('\uFEFFstatus=new\r\ncafé\uFFFD\r\n')),
    'edit_file preserves UTF-8 BOM, accented text and a literal replacement character');

  // Helpful hint on ENO_MATCH.
  const hintFile = path.join(root, 'hint.js');
  writeFile(hintFile, 'function alpha() {\n  const x = 1;\n  const y = 2;\n  return x + y;\n}\n');
  const eHint = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'hint.js', oldText: 'function alpha() {\n  const x = 1;\n  const y = 99;\n  return x + y;\n}', newText: 'function beta() {}' }
  });
  assert(eHint.ok === false && eHint.result.error.code === 'ENO_MATCH', 'edit_file ENO_MATCH when content differs');
  assert(eHint.result.error.message.includes('Closest match found around lines'), 'edit_file surfaces closest matching lines hint');

  // Line-trimmed matching (agent sends block with differing indentation / surrounding blank lines).
  const trimFile = path.join(root, 'trim.js');
  writeFile(trimFile, '  function testIndent() {\n    const a = 1;\n    const b = 2;\n    return a + b;\n  }\n');
  const eTrim = await files.runFileTool('edit_file', {
    projectDir: root,
    args: {
      path: 'trim.js',
      oldText: '\nfunction testIndent() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n',
      newText: 'function testIndent() {\n  return 42;\n}'
    }
  });
  assert(eTrim.ok === true, 'edit_file matches block despite indentation and blank line padding');
  assert(fs.readFileSync(trimFile, 'utf8').includes('return 42;'), 'edit_file applied trimmed replacement');

  // Formatter-tolerant matching accepts harmless wrapping, blank lines, and
  // punctuation spacing while preserving the unique-match safety rule.
  const layoutFile = path.join(root, 'layout.js');
  writeFile(layoutFile, [
    'function toggleSettingsGroup(groupId, checked) {',
    "  if (groupId === 'shell') pickShellMode(mode);",
    '',
    "  else if (groupId === 'files') {",
    '    const names = toolsCatalog',
    "      .filter((tool) => tool && tool.kind === 'native')",
    '      .map((tool) => tool.name);',
    '    pickFileGroupMode(names, mode);',
    '  }',
    '}',
    ''
  ].join('\n'));
  const eLayout = await files.runFileTool('edit_file', {
    projectDir: root,
    args: {
      path: 'layout.js',
      oldText: "function toggleSettingsGroup(groupId, checked) {\nif (groupId==='shell') pickShellMode(mode);\nelse if (groupId === 'files') {\nconst names=toolsCatalog.filter((tool)=>tool && tool.kind === 'native').map((tool)=>tool.name);\npickFileGroupMode(names,mode);\n}\n}",
      newText: 'function toggleSettingsGroup() {\n  return true;\n}'
    }
  });
  assert(eLayout.ok === true, 'edit_file matches formatter-only layout differences');
  assert(fs.readFileSync(layoutFile, 'utf8') === 'function toggleSettingsGroup() {\n  return true;\n}\n', 'edit_file replaces the full layout-tolerant span');

  const changedCodeFile = path.join(root, 'changed-code.js');
  writeFile(changedCodeFile, 'const total = one + two;\n');
  const eChangedCode = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'changed-code.js', oldText: 'const total = one - two;', newText: 'const total = 0;' }
  });
  assert(eChangedCode.ok === false && eChangedCode.result.error.code === 'ENO_MATCH', 'edit_file does not ignore changed punctuation');

  const changedStringFile = path.join(root, 'changed-string.js');
  writeFile(changedStringFile, "const label = 'two words';\n");
  const eChangedString = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'changed-string.js', oldText: "const label = 'twowords';", newText: "const label = 'fixed';" }
  });
  assert(eChangedString.ok === false && eChangedString.result.error.code === 'ENO_MATCH', 'edit_file preserves meaningful string whitespace');

  writeFile(path.join(root, 'duplicate.txt'), 'same\nsame\n');
  const e4 = await files.runFileTool('edit_file', { projectDir: root, args: { path: 'duplicate.txt', oldText: 'same', newText: 'x' } });
  assert(e4.ok === false && e4.result.error.code === 'EMULTI_MATCH', 'edit_file rejects ambiguous oldText');

  // Line-ending differences are not meaningful patch differences. A model
  // commonly sends JSON strings with LF even when the checked-out file uses
  // CRLF; edit_file must match them and preserve the file's convention.
  const crlfFile = path.join(root, 'crlf.js');
  writeFile(crlfFile, 'function oldName() {\r\n  const one = 1;\r\n  const two = 2;\r\n  return one + two;\r\n}\r\n');
  const e5 = await files.runFileTool('edit_file', {
    projectDir: root,
    args: {
      path: 'crlf.js',
      oldText: 'function oldName() {\n  const one = 1;\n  const two = 2;\n  return one + two;\n}',
      newText: 'function newName() {\n  return 3;\n}'
    }
  });
  const crlfEdited = fs.readFileSync(crlfFile, 'utf8');
  assert(e5.ok === true, 'edit_file matches LF oldText against a CRLF file');
  assert(crlfEdited === 'function newName() {\r\n  return 3;\r\n}\r\n', 'edit_file preserves CRLF in replacement text');
  assert(!/(^|[^\r])\n/.test(crlfEdited), 'edit_file does not introduce bare LF into a CRLF file');

  const lfFile = path.join(root, 'lf.js');
  writeFile(lfFile, 'alpha\nbeta\ngamma\n');
  const e6 = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'lf.js', oldText: 'alpha\r\nbeta', newText: 'one\r\ntwo' }
  });
  assert(e6.ok === true, 'edit_file matches CRLF oldText against an LF file');
  assert(fs.readFileSync(lfFile, 'utf8') === 'one\ntwo\ngamma\n', 'edit_file preserves LF in replacement text');

  writeFile(path.join(root, 'duplicate-eol.txt'), 'same\r\nblock\r\nsame\nblock\n');
  const e7 = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'duplicate-eol.txt', oldText: 'same\nblock', newText: 'x' }
  });
  assert(e7.ok === false && e7.result.error.code === 'EMULTI_MATCH', 'edit_file detects duplicates across line-ending styles');
  // Re-indentation: a line-aligned block (whole function on its own lines,
  // top level) matched with different leading whitespace lands at the file's
  // indentation depth, not the caller's. Matching still runs on trimmed lines.
  const indentFile = path.join(root, 'indent.js');
  writeFile(indentFile, 'function alpha() {\n  const one = 1;\n  const two = 2;\n  return one + two;\n}\n');
  const eIndent = await files.runFileTool('edit_file', {
    projectDir: root,
    args: {
      path: 'indent.js',
      oldText: 'function alpha() {\nconst one = 1;\nconst two = 2;\nreturn one + two;\n}',
      newText: 'function alpha() {\n  return 42;\n}'
    }
  });
  const indentAfter = fs.readFileSync(indentFile, 'utf8');
  assert(eIndent.ok === true, 'edit_file re-indents a line-aligned replacement');
  assert(indentAfter.includes('  return 42;'), 'edit_file re-indents interior body to the file depth');
  assert(indentAfter.endsWith('}\n'), 'edit_file keeps the re-indented closing brace at the matched top-level depth');

  // Escape-normalized matching: a model that JSON-escapes its block (oldText
  // and newText both carry literal \\n) still lands the edit.
  const escFile = path.join(root, 'esc.js');
  writeFile(escFile, 'alpha\nbeta\ngamma\n');
  const eEsc = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'esc.js', oldText: 'alpha\\nbeta', newText: 'one\\ntwo' }
  });
  assert(eEsc.ok === true, 'edit_file applies an escape-normalized block');
  assert(fs.readFileSync(escFile, 'utf8') === 'one\ntwo\ngamma\n', 'edit_file unescapes both the matched span and the replacement');

  // No regression: a genuine content mismatch (not whitespace/escaping) still
  // fails with ENO_MATCH rather than auto-applying a near-miss.
  const strictFile = path.join(root, 'strict.js');
  writeFile(strictFile, 'const total = one + two;\n');
  const eStrict = await files.runFileTool('edit_file', {
    projectDir: root,
    args: { path: 'strict.js', oldText: 'const total = one - two;', newText: 'const total = 0;' }
  });
  assert(eStrict.ok === false && eStrict.result.error.code === 'ENO_MATCH', 'edit_file still rejects genuinely changed code');


  // Outside project.
  const w3 = await files.runFileTool('write_file', { projectDir: root, args: { path: '../escape.js', content: 'x' } });
  assert(w3.ok === false && w3.result.error.code === 'EOUTSIDE_PROJECT', 'write_file EOUTSIDE_PROJECT on ..');

  // ETOOL_CAP on oversized write.
  const big2 = 'x'.repeat(files.DEFAULT_WRITE_MAX_BYTES + 1);
  const w4 = await files.runFileTool('write_file', { projectDir: root, args: { path: 'src/huge.js', content: big2 } });
  assert(w4.ok === false && w4.result.error.code === 'ETOOL_CAP', 'write_file ETOOL_CAP on oversized content');

  // Unknown tool name.
  const u = await files.runFileTool('mystery', { projectDir: root, args: {} });
  assert(u.ok === false && u.result.error.code === 'EUNKNOWN_TOOL', 'unknown file tool -> EUNKNOWN_TOOL');

  // ---- runFileTool: ENOENT for missing file ----------------------
  // A missing path inside the project: the realpath path walks up to
  // the existing parent and returns the joined path, so the runner
  // reaches the read step and gets a clean ENOENT from fsp.stat.
  const miss = await files.runFileTool('read_file', { projectDir: root, args: { path: 'src/no-such-file.js' } });
  assert(miss.ok === false, 'read_file missing path -> !ok');
  assert(miss.result && miss.result.error && miss.result.error.code === 'ENOENT', 'read_file missing path -> ENOENT (not EOUTSIDE_PROJECT)');

  // ---- Settings caps (fileReadMaxLines) --------------------------
  const root2 = tmpdir('ft2-');
  writeFile(path.join(root2, 'big.js'), Array(101).join('x\n'));
  const wSet = await files.runFileTool('read_file', {
    projectDir: root2,
    args: { path: 'big.js' },
    settings: { fileReadMaxLines: 50 }
  });
  assert(wSet.ok === false && wSet.result.error.code === 'ETOOL_CAP', 'read_file respects fileReadMaxLines override');

  // ---- read_file: images -------------------------------------------
  // A 1x1 PNG. The tool must hand back the picture (a `content` block with
  // the base64 payload) instead of decoding pixels to text, and the
  // model-facing string must stay a small header.
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
  const root3 = tmpdir('ft3-');
  writeFile(path.join(root3, 'assets', 'shot.png'), PNG);
  writeFile(path.join(root3, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFile(path.join(root3, 'notes.txt'), 'hello\n');

  const rImg = await files.runFileTool('read_file', { projectDir: root3, args: { path: 'assets/shot.png' } });
  assert(rImg.ok === true, 'read_file image ok');
  assert(rImg.result.kind === 'image', 'read_file image result is flagged kind=image');
  assert(rImg.result.mimeType === 'image/png', 'read_file image mimeType from the extension');
  assert(rImg.result.bytes === PNG.length, 'read_file image bytes');
  assert(Array.isArray(rImg.result.content) && rImg.result.content.length === 1
    && rImg.result.content[0].type === 'image' && rImg.result.content[0].mimeType === 'image/png',
    'read_file image returns one MCP-shaped image content block');
  assert(Buffer.from(rImg.result.content[0].data, 'base64').equals(PNG), 'the attached bytes are the file bytes');
  assert(rImg.content.startsWith('# File: assets/shot.png\n# Kind: image (image/png, ' + PNG.length + ' bytes)'),
    'read_file image model-facing header names the mime type and size');
  assert(!rImg.content.includes(PNG.toString('base64').slice(0, 24)), 'the base64 never rides in the model-facing text');

  // Line slicing is meaningless for a picture; the image result stands.
  const rImgSlice = await files.runFileTool('read_file', { projectDir: root3, args: { path: 'assets/shot.png', startLine: 1, endLine: 2 } });
  assert(rImgSlice.ok === true && rImgSlice.result.kind === 'image', 'an image ignores startLine/endLine');

  // `.svg` is text in the tool (its markup is what a model can use).
  const rSvg = await files.runFileTool('read_file', { projectDir: root3, args: { path: 'logo.svg' } });
  assert(rSvg.ok === true && !rSvg.result.kind && rSvg.result.body.includes('<svg'), 'read_file keeps .svg on the text path');

  // Size cap.
  const rImgCap = await files.runFileTool('read_file', {
    projectDir: root3,
    args: { path: 'assets/shot.png' },
    settings: { fileReadMaxImageBytes: 10 }
  });
  assert(rImgCap.ok === false && rImgCap.result.error.code === 'ETOOL_CAP', 'read_file image respects fileReadMaxImageBytes');
  assert(files.DEFAULT_READ_MAX_IMAGE_BYTES === 4 * 1024 * 1024, 'read_file image default cap is 4 MB');

  // Path safety is unchanged for images.
  const rImgOut = await files.runFileTool('read_file', { projectDir: root3, args: { path: '../shot.png' } });
  assert(rImgOut.ok === false && rImgOut.result.error.code === 'EOUTSIDE_PROJECT', 'read_file image EOUTSIDE_PROJECT');

  // list_files now surfaces pictures so the model can find one to open.
  const rList3 = await files.runFileTool('list_files', { projectDir: root3, args: {} });
  const paths3 = rList3.result.entries.map((e) => e.path);
  assert(paths3.indexOf('assets/shot.png') >= 0, 'list_files includes image files');
  const pngEntry = rList3.result.entries.find((e) => e.path === 'assets/shot.png');
  assert(pngEntry && pngEntry.image === true, 'list_files flags image entries');
  assert(rList3.content.includes('  shot.png (image)'), 'list_files text marks image rows');
  assert(!rList3.content.includes('<all text files>'), 'list_files header no longer claims text-only');

  const rListPng = await files.runFileTool('list_files', { projectDir: root3, args: { pattern: '**/*.png' } });
  assert(rListPng.result.entries.length === 1 && rListPng.result.entries[0].path === 'assets/shot.png',
    'list_files glob can target images');

  // ---- End --------------------------------------------------------
  console.log('---');
  console.log('file tools: ' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) {
    console.log('failures:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
  }
})().catch((e) => {
  console.error('test crashed:', e);
  process.exit(1);
});
