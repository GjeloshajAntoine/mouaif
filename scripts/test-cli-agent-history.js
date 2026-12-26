// cli_send keeps the agent's commands out of the user's shell history, and
// changes nothing it sends to a program. Runs bash, or the shell named in
// TEST_SHELL (`TEST_SHELL=/bin/zsh`), with a throwaway HOME, so the developer's
// own history is never touched.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shell = process.env.TEST_SHELL || '/bin/bash';
if (process.platform === 'win32' || !fs.existsSync(shell)) {
  console.log('SKIP  needs ' + shell);
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-history-'));
const histFile = path.join(root, '.history');
// zsh saves nothing until SAVEHIST is set.
fs.writeFileSync(path.join(root, '.zshrc'), 'HISTSIZE=100\nSAVEHIST=100\n');
delete process.env.HISTCONTROL;
Object.assign(process.env, { HOME: root, MOUAIF_HOME: root, SHELL: shell, HISTFILE: histFile, ZDOTDIR: root });

const tools = require('../src/server-handlers-tools.js');
const access = require('../src/tools/cliSession.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const session = tools.ensureCliSession(root);
  try {
    tools.attachCliStream(session, () => {});
    const outText = () => tools.readCliBuffer(session, 0).chunks.map((c) => c.data).join('');
    const waitFor = async (fn) => { for (let i = 0; i < 80 && !fn(); i++) await sleep(100); return fn(); };
    const send = (input) => access.runCliTool('cli_send', { input, timeoutMs: 8000 },
      { projectDir: root, chatId: 'chatA', cliGrant: { level: 'write', history: false } });

    check('the shell reaches its prompt', await waitFor(() => session.lineEditor !== false && outText() && session.child.shellInForeground()), JSON.stringify(outText()));
    tools.writeCliCommand(session, 'echo USER_$((1+1))');
    await waitFor(() => /USER_2/.test(outText()));
    await sleep(200);
    const ran = await send('echo AGENT_$((2+2))');
    check('the agent command runs', ran.ok && /AGENT_4/.test(ran.result.output), ran.content);

    // `cat` echoes its input back: what it gets must be what the agent sent.
    tools.writeCliCommand(session, 'cat > got.txt');
    check('a running program is told from the shell', await waitFor(() => !session.child.shellInForeground()));
    await access.runCliTool('cli_send', { input: 'exact', wait: 'none' },
      { projectDir: root, chatId: 'chatA', cliGrant: { level: 'write', history: false } });
    const got = path.join(root, 'got.txt');
    await waitFor(() => fs.existsSync(got) && fs.readFileSync(got, 'utf8').includes('\n'));
    check('input to a program is sent unchanged', fs.readFileSync(got, 'utf8') === 'exact\n', JSON.stringify(fs.readFileSync(got, 'utf8')));
    tools.writeCliCommand(session, '\x04', true);
    await waitFor(() => session.child.shellInForeground());

    tools.writeCliCommand(session, 'exit');
    await waitFor(() => fs.existsSync(histFile) && session.exited);
    const saved = fs.existsSync(histFile) ? fs.readFileSync(histFile, 'utf8') : '';
    check('what the user typed is in the history', /^echo USER_/m.test(saved), JSON.stringify(saved));
    check('what the agent typed is not', !!saved && !/AGENT_/.test(saved), JSON.stringify(saved));
  } catch (e) {
    check('no exception', false, e.stack);
  } finally {
    tools.closeCliSession(root);
    await sleep(200);
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
