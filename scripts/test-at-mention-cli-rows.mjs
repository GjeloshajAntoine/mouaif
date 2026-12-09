// Regression test: the @ popup's CLI rows must reflect the terminals the Cli
// sheet shows.
//
// Bug it guards: the live set was read with Promise.all over two routes
// (/api/tools/cli/sessions and /api/tools/cli/jobs). When either request failed
// the catch treated *both* as empty, so the popup rendered "No terminal open"
// while the Cli sheet — which reads the same sessions route on its own — showed
// a working shell. Each route is now read independently.
//
// It also guards the two earlier regressions in the same code path: the row was
// gated on cli_read being in the tool catalog (blank until /api/tools/list
// landed), and a running background command was not counted as a terminal.
//
// Run: node scripts/test-at-mention-cli-rows.mjs

// The module is a browser ES module: it touches document/window at import time
// and reads the tool catalog through fetchJson. This harness stubs just enough
// of both to run the real buildItems path.
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  createElement() {
    return {
      className: '', style: {}, textContent: '', hidden: false, children: [],
      appendChild() {}, addEventListener() {}, setAttribute() {},
      querySelector() { return null; }
    };
  },
  createTextNode(t) { return { t }; }
};
globalThis.window = { addEventListener() {} };

let sessions = [];
let jobs = [];
let jobsFails = false;
let sessionsFail = false;

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/api/tools/cli/jobs')) {
    if (jobsFails) throw new Error('jobs endpoint down');
    return reply({ jobs });
  }
  if (u.includes('/api/tools/cli/sessions')) {
    if (sessionsFail) throw new Error('sessions endpoint down');
    return reply({ sessions });
  }
  const body = u.includes('/projects/registered') ? { projects: [{ id: 'p1', path: '/tmp/proj' }] }
    : u.includes('/tags/scan') ? { files: [] }
      : u.includes('/tags') ? { tags: {} }
        : u.includes('/artifacts') ? { artifacts: [] }
          : u.includes('/api/actions') ? { actions: [] }
            : u.includes('/api/agents') ? { agents: [] }
              : {};
  return reply(body);
};

function reply(body) {
  return { status: 200, text: async () => JSON.stringify(body) };
}

const mod = await import('../frontend/src/components/chat/atMention.js');

const textarea = {
  value: '', selectionStart: 0,
  addEventListener() {}, removeEventListener() {}, focus() {},
  dispatchEvent() {}, contains() { return false; }
};
const popup = {
  hidden: true, innerHTML: '',
  appendChild() {}, addEventListener() {}, contains() { return false; }
};
// Deliberately an EMPTY catalog: the CLI row must not depend on it.
const state = {
  props: { projectDir: '/tmp/proj', chatId: 'c1' },
  tools: { catalog: [] },
  chat: { modelId: 'm', providerId: 'p' }
};

let pass = 0;
let fail = 0;
function check(name, condition, actual) {
  if (condition) { pass++; console.log('  ok  - ' + name); }
  else { fail++; console.log('  FAIL- ' + name + ' :: ' + JSON.stringify(actual)); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cliRows = () => mod.filterAtMentionItems(mod.getAtMentionItems(), '', 'cli').map(i => i.subtitle);

mod.mountAtMention(textarea, popup, state, null);
await sleep(300);

check('no shell: the CLI row says so', /No terminal open/.test(cliRows()[0] || ''), cliRows());

// A shell is open, but the background-jobs route is broken. The session route
// still answers, so the row must show the shell.
sessions = [{ id: 's1', shell: 'bash', running: true }];
jobsFails = true;
mod.refreshAtMentionItems();
await sleep(400);
check('a failing jobs lookup still shows the open shell',
  /bash/.test(cliRows()[0] || ''), cliRows());

// And the mirror image: jobs answer, sessions are broken.
jobsFails = false;
sessionsFail = true;
jobs = [{ jobId: 'job-1', state: 'running', cmd: 'npm run build' }];
mod.refreshAtMentionItems();
await sleep(400);
check('a failing sessions lookup still shows a running background command',
  /background command/.test(cliRows()[0] || ''), cliRows());

// Both healthy: one row each, shell first.
sessionsFail = false;
mod.refreshAtMentionItems();
await sleep(400);
const two = cliRows();
check('shell and running job are separate rows',
  two.length === 2 && /bash/.test(two[0]) && /background command/.test(two[1]), two);

// A finished job is not an open terminal.
jobs = [{ jobId: 'job-2', state: 'completed', cmd: 'old thing' }];
sessions = [];
mod.refreshAtMentionItems();
await sleep(400);
check('a finished background command does not count', /No terminal open/.test(cliRows()[0] || ''), cliRows());

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
