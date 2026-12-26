// Agent access to the user's terminal (docs/features/background-terminal.md,
// "Agent access"): per-chat grants, the history cutoff, cli_send's agent
// marker and prompt wait, the typing guard, revoke, idle expiry, and the
// POST /api/tools/cli/share route.
'use strict';

require('./lib/no-shell-history.js');
require('./lib/test-home.js').isolate('mouaif-cli-agent-');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-cli-agent-')));
fs.writeFileSync(path.join(projDir, '.mouaif.json'), JSON.stringify({ name: 'cli-agent-test' }, null, 2) + '\n');
const settings = require('../src/settings.js');
settings.setProject(projDir, { chats: [] });

const tools = require('../src/server-handlers-tools.js');
const access = require('../src/tools/cliSession.js');
const { buildApprovalDetails } = require('../src/toolApproval.js');
const { createServer } = require('../src/index.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const opts = (chatId, extra) => Object.assign({ projectDir: projDir, chatId }, extra || {});

// ---- unit: plain text --------------------------------------------------------
check('escape codes are removed', access.toPlainText('\x1b[31mred\x1b[0m \x1b]0;title\x07ok') === 'red ok');
check('CRLF folds and a redrawn line keeps its last state', access.toPlainText('a\r\n10%\r50%\r100%\nb') === 'a\n100%\nb');
check('a command line edited in place reads as it was sent',
  access.toPlainText('$ ls /tmp/none' + '\b'.repeat(12) + 'echo a much longer command here' + '\b'.repeat(31) + '\x1b[19Pls /tmp/none\r\n') === '$ ls /tmp/none\n');
check('a deleted character is gone', access.toPlainText('$ lsx\b\x1b[K -l') === '$ ls -l');
check('two-byte escapes leave no letter behind', access.toPlainText('\x1b=\x1b>\x1b7a\x1b8\x1bMb\x1b(B') === 'ab');
check('@terminal is found as a word', access.mentionsTerminal('look at @terminal, please') && access.mentionsTerminal('@terminal')
  && !access.mentionsTerminal('a@terminal') && !access.mentionsTerminal('@terminals') && !access.mentionsTerminal('terminal'));
check('no @terminal, no note', access.mentionMessage(projDir, 'chatA', 'hello') === null);
check('raw keys preview as names', access.previewInput('\u0003', true) === '^C' && access.previewInput('ls', false) === 'ls');

(async () => {
  try {
    // ---- no terminal ---------------------------------------------------------
    const none = access.accessCheck(projDir, 'chatA', 'cli_read');
    check('no terminal: answered at once, no card', !!none.error && none.error.result.code === 'ENOSESSION');
    const noneNote = access.mentionMessage(projDir, 'chatA', '@terminal why?');
    check('@terminal with no terminal open says to open Cli', noneNote && noneNote.role === 'user' && /No terminal is open/.test(noneNote.content));

    // ---- a live session with a fake event stream ------------------------------
    const session = tools.ensureCliSession(projDir);
    const frames = [];
    session._streamAttached = true;
    tools.attachCliStream(session, (event, data) => frames.push(data));
    const outText = () => tools.readCliBuffer(session, 0).chunks.filter((c) => c.stream === 'stdout' || c.stream === 'stderr').map((c) => c.data).join('');
    const waitFor = async (re) => { for (let i = 0; i < 50 && !re.test(outText()); i++) await sleep(100); return re.test(outText()); };

    tools.writeCliCommand(session, 'echo BEFORE_$((20+1))');
    check('user output before any grant', await waitFor(/BEFORE_21/));

    const openNote = access.mentionMessage(projDir, 'chatA', 'what failed? @terminal');
    check('@terminal on an open terminal sends the agent to cli_read', openNote && /It is open/.test(openNote.content) && /no access yet/.test(openNote.content) && /cli_read/.test(openNote.content));

    const reqA = access.accessCheck(projDir, 'chatA', 'cli_read');
    check('a chat without access is asked (read)', !!reqA.request && reqA.request.need === 'read' && reqA.request.current === null);
    const details = buildApprovalDetails({ tool: 'cli_send', args: { input: 'ls' }, projectDir: projDir, chatId: 'chatA' });
    check('approval details carry the access request', details.cliAccess && details.cliAccess.need === 'write');
    check('card text names the reason and the first input',
      /Answer the prompt/.test(access.describeRequest('cli_send', { input: 'y', raw: true, reason: 'Answer the prompt' }, { need: 'write', current: null, shell: 'sh', projectDir: projDir }))
      && /First input: y/.test(access.describeRequest('cli_send', { input: 'y', raw: true }, { need: 'write', current: null, shell: 'sh', projectDir: projDir })));

    // Approved on the card: read only, no earlier output.
    const r1 = await access.runCliTool('cli_read', {}, opts('chatA', { cliGrant: { level: 'read', history: false } }));
    check('@terminal after a grant says the chat can read it', /can already read it/.test(access.mentionMessage(projDir, 'chatA', '@terminal').content));
    check('read grant recorded from the card answer', r1.ok && access.grantFor(session, 'chatA').level === 'read');
    check('earlier output stays private', !/BEFORE_21/.test(r1.result.output), JSON.stringify(r1.result.output));
    check('grant change reaches open sheets', frames.some((f) => f.stream === 'meta' && f.meta.kind === 'grants' && f.meta.grants.some((g) => g.chatId === 'chatA')));
    check('reading needs no further card', access.accessCheck(projDir, 'chatA', 'cli_read').ok === true);
    check('typing with read access asks again', access.accessCheck(projDir, 'chatA', 'cli_send').request.current === 'read');
    check('access is per chat', !!access.accessCheck(projDir, 'chatB', 'cli_read').request);

    const denied = await access.runCliTool('cli_send', { input: 'echo nope' }, opts('chatA'));
    check('send with read access is refused', !denied.ok && denied.result.code === 'ENOT_GRANTED');

    // Upgraded on a second card: read and type.
    const before = frames.length;
    const s1 = await access.runCliTool('cli_send', { input: 'echo AFTER_$((1+1))', timeoutMs: 8000 }, opts('chatA', { cliGrant: { level: 'write', history: false } }));
    check('send returns the command output', s1.ok && /AFTER_2/.test(s1.result.output), JSON.stringify(s1.result));
    check('send reports why it returned', ['prompt', 'settled'].includes(s1.result.state), s1.result.state);
    const mine = frames.slice(before);
    const markerAt = mine.findIndex((f) => f.stream === 'agent');
    const echoAt = mine.findIndex((f) => f.stream === 'stdout' && /AFTER/.test(f.data));
    check('agent marker precedes the echo', markerAt !== -1 && echoAt > markerAt, 'marker ' + markerAt + ' echo ' + echoAt);
    check('agent marker names the chat and input', markerAt !== -1 && mine[markerAt].meta.chatId === 'chatA' && /AFTER/.test(mine[markerAt].meta.input) && mine[markerAt].data === '');
    check('level change keeps the history cutoff', !/BEFORE_21/.test((await access.runCliTool('cli_read', {}, opts('chatA'))).result.output));

    // Typing guard.
    session.lastUserInputAt = Date.now();
    const t0 = Date.now();
    const s2 = await access.runCliTool('cli_send', { input: 'echo GUARD', timeoutMs: 5000 }, opts('chatA'));
    check('send waits for the user to stop typing', s2.ok && Date.now() - t0 >= access.USER_QUIET_MS - 50, (Date.now() - t0) + 'ms');
    check('the wait is shown then cleared', frames.some((f) => f.meta && f.meta.kind === 'waiting' && f.meta.waiting === true)
      && frames.filter((f) => f.meta && f.meta.kind === 'waiting').pop().meta.waiting === false);

    // Raw keys return at once.
    const s3 = await access.runCliTool('cli_send', { input: '\u0003', raw: true }, opts('chatA'));
    check('raw keys do not wait', s3.ok && s3.result.state === 'sent' && s3.result.input === '^C');

    // History included.
    const h = await access.runCliTool('cli_read', {}, opts('chatB', { cliGrant: { level: 'read', history: true } }));
    check('earlier output when the user included it', /BEFORE_21/.test(h.result.output));

    // Revoke one chat, then idle expiry for the other.
    access.revoke(session, 'chatA');
    check('revoke removes only that chat', !access.grantFor(session, 'chatA') && !!access.grantFor(session, 'chatB'));
    const gone = await access.runCliTool('cli_read', {}, opts('chatA'));
    check('a revoked chat is refused', !gone.ok && gone.result.code === 'ENOT_GRANTED');
    access.grantFor(session, 'chatB').lastUsedAt = Date.now() - access.GRANT_IDLE_MS - 1;
    check('an idle grant expires', access.grantFor(session, 'chatB') === null && access.publicGrants(session).length === 0);

    // ---- http: the share route -----------------------------------------------
    const server = createServer(0);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const req = (method, url, body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { 'Content-Type': 'application/json' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let p; try { p = JSON.parse(t); } catch { p = t; } resolve({ status: res.statusCode, body: p }); });
      });
      r.on('error', reject);
      if (body != null) r.write(JSON.stringify(body));
      r.end();
    });
    try {
      const bad = await req('POST', '/api/tools/cli/share', { projectDir: projDir, level: 'write' });
      check('granting needs a chat', bad.status === 400);
      const ok = await req('POST', '/api/tools/cli/share', { projectDir: projDir, chatId: 'chatC', level: 'write', history: true });
      check('share grants access', ok.status === 200 && ok.body.agentGrants.some((g) => g.chatId === 'chatC' && g.level === 'write' && g.history === true));
      const sess = await req('GET', '/api/tools/cli/session?projectDir=' + encodeURIComponent(projDir));
      check('session reports its grants', Array.isArray(sess.body.agentGrants) && sess.body.agentGrants.length === 1);
      const list = await req('GET', '/api/tools/cli/sessions?projectDir=' + encodeURIComponent(projDir));
      check('sessions list reports grants (File menu badge)', list.body.sessions[0].agentGrants.length === 1);
      const off = await req('POST', '/api/tools/cli/share', { projectDir: projDir, level: 'off' });
      check('off without a chat revokes every grant', off.status === 200 && off.body.agentGrants.length === 0);
      await req('POST', '/api/tools/cli/command', { projectDir: projDir, cmd: 'true' });
      check('user input is timed for the typing guard', Date.now() - session.lastUserInputAt < 2000);
      await req('POST', '/api/tools/cli/close', { projectDir: projDir });
      const after = await req('POST', '/api/tools/cli/share', { projectDir: projDir, chatId: 'chatC', level: 'read' });
      check('no terminal: share is 404', after.status === 404);
    } finally { server.close(); }
  } catch (e) {
    failed++;
    console.log('FAIL  unexpected error  ' + ((e && e.stack) || e));
  } finally {
    try { tools.closeCliSession(projDir); } catch { /* gone */ }
    console.log(passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
  }
})();
