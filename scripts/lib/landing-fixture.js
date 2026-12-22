'use strict';
// Fixture for the docs screenshot capture scripts.
//
// Everything a capture needs to look like a real working session — one fixed
// chat id, a transcript that is a genuine agentic run, seven connected
// providers, two project models and the Inspector's preview page. Kept in its
// own module because the capture script is plumbing; this is the content, and
// it is easier to keep honest when it lives in one place.

const fs = require('fs');
const path = require('path');

// Fixed so a re-capture writes the same deep link into the shot.
const CHAT_ID = '1f7c2a90';
const CHAT_TITLE = 'Fix task ordering after restart';

const PROVIDERS = [
  // Providers first, models second: a project model names the connection it
  // runs on, so a connection added afterwards would leave the seeded chats
  // pointing at a provider the app store does not list.
  { id: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-demo-not-a-real-key', auth: 'apikey' },
  { id: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-demo-not-a-real-key', auth: 'apikey' },
  { id: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'demo-not-a-real-key', auth: 'apikey' },
  { id: 'ollama', baseUrl: 'http://127.0.0.1:11434', auth: 'apikey' },
  { id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-demo-not-a-real-key', auth: 'apikey' },
  { id: 'mistral', baseUrl: 'https://api.mistral.ai/v1', apiKey: 'demo-not-a-real-key', auth: 'apikey' },
  { id: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk-demo-not-a-real-key', auth: 'apikey' }
];

const MODELS = [
  // The transcript chat runs on the newest Claude models so the captures show
  // what a current setup looks like. Both ids have a built-in price in
  // src/usage.js, so the per-turn cost line and Total are real totals.
  { id: 'claude-opus-5-5', provider: 'anthropic', label: 'Claude Opus 5.5', contextWindow: 1000000 },
  { id: 'claude-sonnet-5-5', provider: 'anthropic', label: 'Claude Sonnet 5.5', contextWindow: 1000000 },
  // The Dictate page (`#/dictation`) lists the project's *transcription* slice,
  // which is a different question from the chat slice: a model id that says it
  // transcribes (`whisper-*`) is what makes the page show a picked model
  // instead of an empty picker. It is a project record like any other — the
  // page reads the same list — and the capture never transcribes with it.
  { id: 'whisper-1', provider: 'openai-compatible', label: 'Whisper 1', contextWindow: 0 }
];

// installProviders(settings, overrides)
//
// Writes the fixture's provider connections. `overrides` maps a provider id to
// fields that replace the shipped ones — the capture script points the
// OpenAI-compatible connection at its own local stub, because a docs build must
// not put a placeholder key on the wire to a third-party endpoint.
function installProviders(settings, overrides) {
  const providers = PROVIDERS.map((p) => {
    const patch = overrides && overrides[p.id];
    return patch ? Object.assign({}, p, patch) : Object.assign({}, p);
  });
  settings.setApp({ providers });
}

// Chats the project card shows alongside the seeded one. Titles and drafts
// only: the card is a list, and the costs come from the seeded transcript.
const EXTRA_CHATS = [
  { title: 'Add a done toggle to the board', draft: '' },
  { title: 'Review the restart fix', draft: '' },
  { title: 'Cache the task list for one request', draft: 'Reuse the loaded rows instead of re-querying per task.' },
  { title: 'Explain the store module', draft: '' },
  { title: 'Add a test for empty boards', draft: '' },
  { title: 'Tidy the board styles on mobile', draft: '' },
  { title: 'Bump dependencies', draft: '' }
];

// The second project on the Chats tab: a couple of plain chats, no transcript.
function seedSecondProject(projectDir, chats) {
  for (const title of ['Add rate limiting to /login', 'Document the REST endpoints']) {
    chats.createChat(projectDir, { title });
  }
}

function installProjectModels(projectDir) {
  const settings = require('../../src/settings.js');
  settings.setProject(projectDir, { models: MODELS });
}

// makeGitDirty(projectDir) — leave the fixture with one staged and one
// unstaged change, so a capture of the Git sheet shows the working state a
// user actually opens it on rather than a clean tree. Applied only by the shot
// that needs it (`before` hook), so no other frame sees a modified checkout.
function makeGitDirty(projectDir) {
  const { execFileSync } = require('child_process');
  const fs = require('fs');
  const path = require('path');
  try {
    // Staged: a real edit to the README.
    fs.appendFileSync(path.join(projectDir, 'README.md'), '\nTasks keep their order across a restart.\n');
    execFileSync('git', ['add', 'README.md'], { cwd: projectDir, stdio: 'ignore' });
    // Unstaged: a comment explaining the fix the seeded run made.
    fs.appendFileSync(path.join(projectDir, 'src/store.js'),
      '\n// ORDER BY position, not id: the ids are strings, so "10" sorts before "9".\n');
  } catch { /* a missing git binary must not fail the capture */ }
}

// seedSubagentAuthorization(projectDir, chatId) -> { callId }
//
// Park a `subagent` call on the authorization gate and mark the chat as
// running, so the chat view's pending-auth poll mounts the approval card —
// with its per-run model + thinking pickers — on the next open. This is the
// state a real run pauses in while it waits for the user, produced through
// the same gate a live call uses rather than a hand-built DOM fixture.
//
// `subagent` defaults to `ask`, so `authorize` parks the call and returns a
// pending wait. The wait is left unsettled and rejected on cleanup; nothing
// in the capture process needs it to resolve.
function seedSubagentAuthorization(projectDir, chatId) {
  const authz = require('../../src/tools/authorization.js');
  const core = require('../../src/server-shared.js');
  const callId = 'call_demo_subagent';
  authz.authorize({
    projectDir,
    chatId,
    callId,
    tool: 'subagent',
    summary: 'Audit src/store.js for the restart-ordering bug',
    args: {
      task: 'Audit src/store.js for the restart-ordering bug',
      context: 'The task board loses its ordering after a restart.'
    }
  }).then((r) => {
    // A prompt is what this fixture wants. A resolved decision would mean a
    // stale grant leaked in, but the capture must not fail over it.
    if (r && r.wait && typeof r.wait.catch === 'function') r.wait.catch(() => {});
  }).catch(() => { /* capture must not fail if the gate refuses to prompt */ });
  core.runningChats.add(core.runningKey(projectDir, chatId));
  return { callId };
}

// clearSubagentAuthorization(projectDir, chatId, callId)
//
// Undo seedSubagentAuthorization so a later shot of the same chat (the
// transcript capture) sees it as an ordinary settled run again: the parked
// wait is answered with a deny and the chat stops reporting as running.
function clearSubagentAuthorization(projectDir, chatId, callId) {
  const authz = require('../../src/tools/authorization.js');
  const core = require('../../src/server-shared.js');
  try { authz.recordDecision(projectDir, chatId, callId, 'deny'); } catch { /* already settled */ }
  core.runningChats.delete(core.runningKey(projectDir, chatId));
}

// seedChats(projectDir, chats, messages) -> { chatId, emptyChatId }
//
// `chatId` carries the transcript, `emptyChatId` is the brand-new chat the
// tools capture opens: no messages at all, so the transcript renders its
// header block (setup control, system prompt, the tools card) on its own —
// which is the whole point of that shot.
function seedChats(projectDir, chats, messages) {
  for (const extra of EXTRA_CHATS) {
    const chat = chats.createChat(projectDir, { title: extra.title });
    if (extra.draft) chats.updateChat(projectDir, chat.id, { draft: extra.draft });
  }
  const main = chats.createChat(projectDir, { title: CHAT_TITLE });
  for (const row of transcript()) messages.appendMessage(projectDir, main.id, row);
  chats.updateChat(projectDir, main.id, {
    modelId: 'claude-opus-5-5',
    providerId: 'anthropic',
    draft: 'Now add a done toggle to the board view.'
  });
  const empty = chats.createChat(projectDir, { title: 'New chat' });
  chats.updateChat(projectDir, empty.id, {
    modelId: 'claude-opus-5-5',
    providerId: 'anthropic'
  });
  chats.recomputeProjectTotalCost(projectDir);
  return { chatId: main.id, emptyChatId: empty.id };
}

// ---- transcript ---------------------------------------------------------

const SRC_TASKS = [
  "'use strict';",
  '',
  'const tasks = new Map();',
  '',
  'function addTask(title) {',
  '  const id = String(tasks.size + 1);',
  '  tasks.set(id, { id, title, done: false });',
  '  return tasks.get(id);',
  '}',
  '',
  'module.exports = { addTask, tasks };'
].join('\n');

const TEST_OUT = [
  '> demo-app@1.0.0 test',
  '> node --test',
  '',
  '✔ addTask keeps insertion order (2.1ms)',
  '✔ tasks survive a restart (11.4ms)',
  '✔ ordering after restart matches insertion order (3.2ms)',
  '',
  'tests 3',
  'pass 3',
  'fail 0'
].join('\n');

let clock = 14 * 3600 + 2 * 60 + 11;
function ts(step = 5) {
  clock += step;
  const pad = (v) => String(v).padStart(2, '0');
  return `2026-09-17T${pad(Math.floor(clock / 3600))}:${pad(Math.floor((clock % 3600) / 60))}:${pad(clock % 60)}.000Z`;
}

const usage = (p, c) => ({ promptTokens: p, completionTokens: c, cacheReadTokens: 0, cacheCreationTokens: 0 });
const cost = (i, o) => ({ known: true, input: i, output: o, total: +(i + o).toFixed(6), currency: 'USD' });
const j = (o) => JSON.stringify(o);

// transcript() -> message rows, in order.
//
// The tool rows carry the JSON shape the matching tool actually returns
// (`read_file` / `search_files` / `write_file` / `shell`), because the
// transcript renders each card from that payload — a paraphrased result would
// paint a different card than a live run does.
function transcript() {
  clock = 14 * 3600 + 2 * 60 + 11;
  const rows = [
    { role: 'user', content: 'The task board loses its ordering after a restart. Find out why and fix it.' },
    {
      role: 'assistant',
      content: "I'll read the store first, then check what happens to the order on load.",
      reasoning: 'Two places can reorder: the in-memory Map, and whatever rebuilds it on load. Read the store before changing anything.',
      usage: usage(3140, 96), cost: cost(0.01256, 0.00192), modelId: 'claude-opus-5-5', streamingMs: 1840
    },
    {
      role: 'tool', phase: 'call', toolCallId: 'call_demo_read', name: 'read_file',
      args: { path: 'src/tasks.js' }, ok: true, content: j({ path: 'src/tasks.js' })
    },
    {
      role: 'tool', phase: 'result', toolCallId: 'call_demo_read', name: 'read_file', ok: true,
      content: j({
        path: 'src/tasks.js', relPath: 'src/tasks.js', startLine: 1, endLine: 12,
        totalLines: 12, lines: 12, chars: SRC_TASKS.length, body: SRC_TASKS
      })
    },
    {
      role: 'assistant',
      content: 'Tasks live in a `Map`, so the order in memory is insertion order. Something rebuilding that map on load must sort it. Let me find the query.',
      usage: usage(3412, 88), cost: cost(0.01365, 0.00176), modelId: 'claude-opus-5-5', streamingMs: 1520
    },
    {
      role: 'tool', phase: 'call', toolCallId: 'call_demo_search', name: 'search_files',
      args: { query: 'SELECT id, title', path: 'src' }, ok: true,
      content: j({ query: 'SELECT id, title', path: 'src' })
    },
    {
      role: 'tool', phase: 'result', toolCallId: 'call_demo_search', name: 'search_files', ok: true,
      content: j({
        query: 'SELECT id, title', path: 'src', matchCount: 2, filesScanned: 6, truncated: false,
        matches: [
          { path: 'src/store.js', line: 7, text: "    'SELECT id, title, done FROM tasks ORDER BY id'" },
          { path: 'src/store.test.js', line: 5, text: "test('ordering after restart matches insertion order', () => {" }
        ]
      })
    },
    {
      role: 'assistant',
      content: 'Found it: `src/store.js` sorts by `id`, and the ids are strings — so `"10"` lands before `"9"` as soon as a board has more than nine tasks. I\'ll read that file before changing it.',
      usage: usage(3624, 104), cost: cost(0.01450, 0.00208), modelId: 'claude-opus-5-5', streamingMs: 1990
    },
    {
      role: 'tool', phase: 'call', toolCallId: 'call_demo_read2', name: 'read_file',
      args: { path: 'src/store.js', startLine: 1, endLine: 12 }, ok: true,
      content: j({ path: 'src/store.js' })
    },
    {
      role: 'tool', phase: 'result', toolCallId: 'call_demo_read2', name: 'read_file', ok: true,
      content: j({
        path: 'src/store.js', relPath: 'src/store.js', startLine: 1, endLine: 12, totalLines: 15,
        lines: 12, chars: 412,
        body: [
          "'use strict';",
          '',
          "const { addTask, tasks } = require('./tasks.js');",
          '',
          'function load(db) {',
          '  const rows = db.prepare(',
          "    'SELECT id, title, done FROM tasks ORDER BY id'",
          '  ).all();',
          '  for (const row of rows) tasks.set(row.id, row);',
          '  return rows;',
          '}'
        ].join('\n')
      })
    },
    {
      role: 'tool', phase: 'call', toolCallId: 'call_demo_write', name: 'write_file',
      args: { path: 'src/store.js', content: "    'SELECT id, title, done FROM tasks ORDER BY position'" },
      ok: true, content: j({ path: 'src/store.js' })
    },
    {
      role: 'tool', phase: 'result', toolCallId: 'call_demo_write', name: 'write_file', ok: true,
      content: j({ path: 'src/store.js', relPath: 'src/store.js', chars: 51, bytesWritten: 51, lines: 1, kind: 'text' })
    },
    {
      role: 'tool', phase: 'call', toolCallId: 'call_demo_shell', name: 'shell',
      args: { cmd: 'npm test' }, ok: true, content: j({ cmd: 'npm test' })
    },
    {
      role: 'tool', phase: 'result', toolCallId: 'call_demo_shell', name: 'shell', ok: true,
      content: j({ identity: 'npm test', exitCode: 0, durationMs: 2410, stdout: TEST_OUT, stderr: '' })
    },
    {
      role: 'assistant',
      content: 'All three tests pass, including the restart-ordering case. The board keeps insertion order now; the fix is one line in `src/store.js`.',
      usage: usage(3980, 121), cost: cost(0.01592, 0.00242), modelId: 'claude-opus-5-5', streamingMs: 2410
    }
  ];
  return rows.map((row) => ({ ...row, ts: ts() }));
}

// ---- the Inspector's target page ---------------------------------------

const PREVIEW_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>demo-app — task board</title>
  <style>
    :root { color-scheme: light; font: 16px/1.45 system-ui, -apple-system, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; background: #f6f7fb; color: #1c1f26; }
    header { padding: 20px 18px 10px; }
    h1 { margin: 0 0 4px; font-size: 1.35rem; letter-spacing: -0.01em; }
    .meta { margin: 0; color: #667085; font-size: 0.85rem; }
    main { padding: 0 18px 28px; display: grid; gap: 10px; }
    .card { display: flex; align-items: center; gap: 12px; padding: 14px; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.08); }
    .card--done .title { text-decoration: line-through; color: #98a2b3; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: #eab308; flex: none; }
    .card--done .dot { background: #22c55e; }
    .title { margin: 0; font-weight: 600; }
    .id { margin-left: auto; color: #98a2b3; font-variant-numeric: tabular-nums; }
    footer { padding: 0 18px 28px; color: #98a2b3; font-size: 0.8rem; }
  </style>
</head>
<body>
  <header>
    <h1>Task board</h1>
    <p class="meta">demo-app · 5 tasks · insertion order</p>
  </header>
  <main>
    <article class="card card--done"><span class="dot"></span><p class="title">Wire up the SQLite store</p><span class="id">#1</span></article>
    <article class="card card--done"><span class="dot"></span><p class="title">Add the restart path</p><span class="id">#2</span></article>
    <article class="card"><span class="dot"></span><p class="title">Order tasks by position</p><span class="id">#3</span></article>
    <article class="card"><span class="dot"></span><p class="title">Add a done toggle to the board</p><span class="id">#4</span></article>
    <article class="card"><span class="dot"></span><p class="title">Cover ordering with a test</p><span class="id">#5</span></article>
  </main>
  <footer>Rendered from src/store.js — one row per task.</footer>
</body>
</html>
`;

function writePreviewPage(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), PREVIEW_HTML);
}

// ---- showcase chats (newer features) -------------------------------------
//
// seedShowcase(projectDir, chats, messages) -> { networkChatId, recurringChatId }
//
// Two more chats for the landing captures of newer features:
//   - a delegation run (a lead agent that hands work to a reviewer and a
//     tester, the tester handing on to a fuzzer), which the agent network
//     dock draws as a graph from the persisted rows;
//   - a recurring task (every weekday at 09:00) whose chat keeps the report
//     each run wrote as chat artifacts.
function seedShowcase(projectDir, chats, messages) {
  const sub = (id, agent, task, text, chat) => ([
    { role: 'tool', phase: 'call', toolCallId: id, name: 'subagent', args: { agent, task }, content: j({ agent, task }) },
    { role: 'tool', phase: 'result', toolCallId: id, name: 'subagent', ok: true,
      content: j({ ok: true, agent, model: { id: 'claude-sonnet-5-5' }, text, chat: chat || [{ role: 'user', content: task }, { role: 'assistant', content: text }] }) }
  ]);
  const net = chats.createChat(projectDir, { title: 'Release check for v2.4' });
  const netRows = [
    { role: 'user', content: 'Get v2.4 ready to ship: review the diff, run the full test matrix and fuzz the parser.' },
    { role: 'assistant', content: 'Splitting this three ways: a reviewer on the diff, a tester on the matrix, and the tester hands the parser to a fuzzer.',
      usage: usage(5210, 140), cost: cost(0.02084, 0.0028), modelId: 'claude-opus-5-5', streamingMs: 2100 },
    ...sub('call_net_review', 'reviewer', 'Review the v2.4 diff for regressions', 'Two nits, no blockers. The migration is reversible.'),
    ...sub('call_net_test', 'tester', 'Run the test matrix on Node 20, 22 and 24', '312 tests pass on all three. Fuzzer found nothing in 50k inputs.', [
      { role: 'user', content: 'Run the test matrix on Node 20, 22 and 24' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_net_fuzz', function: { name: 'subagent', arguments: j({ agent: 'fuzzer', task: 'Fuzz src/parser.js for 50k inputs' }) } }] },
      { role: 'tool', tool_call_id: 'call_net_fuzz', name: 'subagent', content: j({ agent: 'fuzzer', text: 'No crashes in 50,000 inputs.' }) },
      { role: 'assistant', content: '312 tests pass on all three. Fuzzer found nothing in 50k inputs.' }
    ]),
    ...sub('call_net_docs', 'writer', 'Draft the v2.4 release notes', 'Release notes drafted in CHANGELOG.md.'),
    { role: 'assistant', content: 'v2.4 is ready: review clean, 312/312 tests on three Node versions, no fuzzer crashes, and the release notes are drafted.',
      usage: usage(6120, 96), cost: cost(0.02448, 0.00192), modelId: 'claude-opus-5-5', streamingMs: 1700 }
  ];
  for (const row of netRows) messages.appendMessage(projectDir, net.id, row);
  chats.updateChat(projectDir, net.id, { modelId: 'claude-opus-5-5', providerId: 'anthropic' });

  const rec = chats.createChat(projectDir, { title: 'Morning dependency report' });
  const recRows = [
    { role: 'user', content: 'Every weekday at 9, check for outdated or vulnerable dependencies and save a short report.' },
    { role: 'tool', phase: 'call', toolCallId: 'call_rec_sched', name: 'schedule_wake',
      args: { message: 'Check outdated and vulnerable dependencies; save the report as deps-report.md', time: '09:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
      content: j({ time: '09:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }) },
    { role: 'tool', phase: 'result', toolCallId: 'call_rec_sched', name: 'schedule_wake', ok: true,
      content: j({ ok: true, repeat: 'weekdays at 09:00' }) },
    { role: 'assistant', content: 'Scheduled: every weekday at 09:00 I will check the dependencies and save **deps-report.md** in this chat.',
      usage: usage(2410, 62), cost: cost(0.00964, 0.00124), modelId: 'claude-opus-5-5', streamingMs: 900 },
    { role: 'user', content: 'Check outdated and vulnerable dependencies; save the report as deps-report.md' },
    { role: 'assistant', content: '3 packages are behind, none vulnerable. `esbuild` has a minor update worth taking. Report saved as @deps-report.md.',
      usage: usage(4020, 118), cost: cost(0.01608, 0.00236), modelId: 'claude-opus-5-5', streamingMs: 1600 }
  ];
  for (const row of recRows) messages.appendMessage(projectDir, rec.id, row);
  chats.updateChat(projectDir, rec.id, { modelId: 'claude-opus-5-5', providerId: 'anthropic' });
  try {
    const artifacts = require('../../src/artifacts.js');
    artifacts.save(projectDir, rec.id, 'deps-report.md', Buffer.from('# Dependencies — weekday report\n\n| Package | Current | Latest |\n| --- | --- | --- |\n| esbuild | 0.23.0 | 0.24.2 |\n| preact | 10.24.1 | 10.25.0 |\n| vitest | 2.1.1 | 2.1.4 |\n\nNo known vulnerabilities.\n'), { mimeType: 'text/markdown', description: 'Latest dependency report' });
    artifacts.save(projectDir, rec.id, 'outdated.json', Buffer.from(j({ esbuild: ['0.23.0', '0.24.2'], preact: ['10.24.1', '10.25.0'], vitest: ['2.1.1', '2.1.4'] })), { mimeType: 'application/json', description: 'Raw npm outdated output' });
  } catch (e) { console.error('[shots] artifacts seed failed: ' + e.message); }
  // Through the real schedule_wake tool, so the chat gets its recurring
  // run (the dock above the composer) exactly as a live call makes it.
  const scheduled = require('../../src/tools/schedule.js').runScheduleTool('schedule_wake', {
    message: 'Check outdated and vulnerable dependencies; save the report as deps-report.md',
    time: '09:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'], timezone: 'Europe/Brussels'
  }, { projectDir, chatId: rec.id });
  return { networkChatId: net.id, recurringChatId: rec.id, scheduled };
}

// seedChatApps(projectDir, chats, messages) -> chatId
//
// A chat holding two on-the-fly apps: a transparent inline one that stays in
// its place, then a framed one, which the chat pins at the bottom.
function seedChatApps(projectDir, chats, messages) {
  const artifacts = require('../../src/artifacts.js');
  const chat = chats.createChat(projectDir, { title: 'Sprint status' });
  const say = (role, content) => messages.appendMessage(projectDir, chat.id, role === 'user' ? { role, content }
    : { role, content, usage: usage(3120, 64), cost: cost(0.01248, 0.00128), modelId: 'claude-opus-5-5', streamingMs: 1100 });
  const app = (callId, name, filename, inline, source) => {
    artifacts.save(projectDir, chat.id, filename, Buffer.from(source), { mimeType: 'text/html', description: name });
    const args = { name, filename, inline, source };
    messages.appendMessage(projectDir, chat.id, { role: 'tool', phase: 'call', toolCallId: callId, name: 'show_chat_app', args, content: j(args) });
    messages.appendMessage(projectDir, chat.id, { role: 'tool', phase: 'result', toolCallId: callId, name: 'show_chat_app', ok: true,
      content: j({ ok: true, name, path: 'artifact:' + filename, inline }) });
  };
  const page = (css, body) => '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>'
    + 'body{margin:0;font:15px system-ui}' + css + '</style></head><body>' + body + '</body></html>';
  say('user', 'How far along is the sprint? Then give me a checklist I can tick off here.');
  app('call_app_progress', 'Sprint progress', 'progress.html', true, page(
    ':root{color-scheme:dark}body{color:#c9d4e8;padding:8px 2px}i{display:block;height:8px;margin-top:8px;border-radius:4px;background:linear-gradient(90deg,#5fd38d 60%,#2a3650 60%)}',
    '3 of 5 tasks done<i></i>'));
  say('assistant', 'Three of five tasks are done. Here is the checklist for the rest.');
  app('call_app_checklist', 'Checklist', 'checklist.html', false, page(
    'body{background:#fff;color:#1d2330;padding:12px 16px}label{display:flex;gap:12px;align-items:center;min-height:44px}input{width:20px;height:20px}',
    '<label><input type="checkbox" checked>Order tasks by position</label><label><input type="checkbox">Add a done toggle</label><label><input type="checkbox">Cover ordering with a test</label>'));
  chats.updateChat(projectDir, chat.id, { modelId: 'claude-opus-5-5', providerId: 'anthropic' });
  return chat.id;
}

// The docked extension for the extension capture: a release checklist that
// sits above the composer of every chat (slot `chat.dock`).
const SHOWCASE_EXTENSION = {
  mouaifExtension: 1,
  id: 'release-checklist',
  name: 'Release checklist',
  version: '1.0.0',
  description: 'A small checklist docked above the composer while you ship.',
  permissions: ['chat.read'],
  ui: [{ id: 'dock', slot: 'chat.dock', title: 'Release checklist',
    html: '<!doctype html><meta charset=utf-8><style>body{font:14px system-ui;margin:0;padding:8px 12px;color:#1d2330;background:#fff}li{list-style:none;margin:6px 0}b{color:#1a8a4a}i{color:#c27c00;font-style:normal}</style><ul style="padding:0;margin:0"><li><b>✓</b> Diff reviewed</li><li><b>✓</b> Tests on Node 20 / 22 / 24</li><li><b>✓</b> Parser fuzzed</li><li><i>●</i> Tag v2.4 and publish</li></ul>' }]
};

module.exports = {
  seedShowcase,
  seedChatApps,
  SHOWCASE_EXTENSION,
  CHAT_ID,
  CHAT_TITLE,
  PROVIDERS,
  MODELS,
  installProviders,
  seedChats,
  seedSecondProject,
  installProjectModels,
  seedSubagentAuthorization,
  clearSubagentAuthorization,
  makeGitDirty,
  transcript,
  writePreviewPage
};