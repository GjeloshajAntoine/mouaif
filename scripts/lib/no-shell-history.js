'use strict';

// Require this first in a test that opens a terminal session. The shell there
// is a real interactive one, so it would save the test's commands to the
// developer's own history.
//
//   bash  an empty HISTFILE saves nothing.
//   zsh   macOS sets HISTFILE in /etc/zshrc, after the environment, but puts it
//         in ZDOTDIR: a throwaway one. Its empty .zshrc keeps zsh from starting
//         its new-user wizard.
//   fish  an empty fish_history saves nothing.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-test-shell-'));
fs.writeFileSync(path.join(dir, '.zshrc'), '');
Object.assign(process.env, { HISTFILE: '', ZDOTDIR: dir, fish_history: '' });
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
