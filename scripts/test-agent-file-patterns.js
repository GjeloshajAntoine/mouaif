'use strict';
// Agent file name patterns (src/agentFiles.js): `*`, `?` and `**` in the
// "File names to look for" list match project files, skip build/VCS
// folders, never climb out of the project, stop at MAX_MATCHES, and feed
// the chat's per-file opt-outs with real file paths.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-afpat-home-'));
process.env.MOUAIF_HOME = TMP_HOME;

const settings = require('../src/settings.js');
const agentFiles = require('../src/agentFiles.js');

let passed = 0;
let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + '  got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-afpat-proj-'));
for (const f of ['AGENTS.md', 'docs/A.md', 'docs/B.md', 'docs/sub/C.md', 'docs/x.txt', 'pkg/a/AGENTS.md', 'node_modules/x/AGENTS.md', '.git/AGENTS.md']) {
  fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), '# ' + f + '\n');
}
const names = (list) => agentFiles.discover(dir, list).map((f) => f.name);

try {
  check('plain name still works', names(['AGENTS.md']), ['AGENTS.md']);
  check('* stays in one folder', names(['docs/*.md']), ['docs/A.md', 'docs/B.md']);
  check('**/ also matches the root, skips node_modules and .git', names(['**/AGENTS.md']), ['AGENTS.md', 'pkg/a/AGENTS.md']);
  check('** spans folders', names(['docs/**/*.md']), ['docs/A.md', 'docs/B.md', 'docs/sub/C.md']);
  check('? matches one character', names(['d?cs/A.md']), ['docs/A.md']);
  check('a file found twice is listed once', names(['AGENTS.md', '**/AGENTS.md']), ['AGENTS.md', 'pkg/a/AGENTS.md']);
  check('.. never leaves the project', names(['../*', '../**/*.md']), []);
  check('no match is empty', names(['nope/*.md']), []);

  for (let i = 0; i < agentFiles.MAX_MATCHES + 5; i++) fs.writeFileSync(path.join(dir, 'docs', 'many-' + String(i).padStart(2, '0') + '.txt'), 'x');
  check('a pattern stops at MAX_MATCHES', names(['docs/many-*.txt']).length, agentFiles.MAX_MATCHES);

  check('match() maps each line to what it finds',
    agentFiles.match(dir, ['CLAUDE.md', 'docs/*.md']),
    { 'CLAUDE.md': [], 'docs/*.md': [{ name: 'docs/A.md', size: 12 }, { name: 'docs/B.md', size: 12 }] });

  settings.setProject(dir, { agentFiles: true, agentFileNames: ['AGENTS.md', 'docs/*.md'] });
  const chat = { disabledAgentFiles: ['docs/B.md'] };
  check('chat opt-outs apply to matched files', agentFiles.resolveActiveFileNames({ chat, projectDir: dir }), ['AGENTS.md', 'docs/A.md']);
  check('load injects the matched files', agentFiles.load(dir, agentFiles.resolveActiveFileNames({ chat, projectDir: dir })).map((f) => f.name), ['AGENTS.md', 'docs/A.md']);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
