'use strict';

// End-to-end smoke test for src/promptProfiles.js. Exercises the public
// surface (PROFILES, isValidProfile, profileSystemMessage, describeProfile,
// listProfiles, resolveProfile) and the new /api/prompt-profiles
// endpoint that ships in src/index.js. Prints a pass/fail summary and
// exits non-zero on any failure.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

// Use a temp MOUAIF_HOME so the test never touches a real project file.
// Must be set BEFORE requiring any src module: settings.js captures the
// home at require time, so setting it below the requires would route the
// test's setProject/setApp writes through the real ~/.mouaif store.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-pp-test-'));
process.env.MOUAIF_HOME = TMP;

const pp = require('../src/promptProfiles.js');
const settings = require('../src/settings.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')); }
}

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch (e) { resolve({ status: res.statusCode, body: buf, parseError: e.message }); }
      });
    }).on('error', reject);
  });
}

async function main() {
  // 1) Module shape.
  check('exports PROFILES', pp.PROFILES && typeof pp.PROFILES === 'object');
  check('exports DEFAULT_PROFILE', pp.DEFAULT_PROFILE === 'average');
  check('PROFILES has 4 entries', Object.keys(pp.PROFILES).length === 4,
    'got: ' + Object.keys(pp.PROFILES).length);

  // 2) Each profile carries the documented fields.
  for (const id of ['very-small', 'average', 'extensive']) {
    const p = pp.PROFILES[id];
    check('PROFILES[' + id + '] has id', p && p.id === id);
    check('PROFILES[' + id + '] has label', typeof (p && p.label) === 'string' && p.label.length > 0);
    check('PROFILES[' + id + '] has description', typeof (p && p.description) === 'string' && p.description.length > 0);
    check('PROFILES[' + id + '] has summary', typeof (p && p.summary) === 'string' && p.summary.length > 0);
    check('PROFILES[' + id + '] has non-empty systemMessage',
      typeof (p && p.systemMessage) === 'string' && p.systemMessage.length > 0);
  }

  // 2b) The `chat` profile: empty system prompt, but otherwise a normal
  //     prompt-style value — it does not touch the chat's tool list.
  const chatP = pp.PROFILES['chat'];
  check('PROFILES[chat] exists with a label', chatP && chatP.id === 'chat' && chatP.label === 'Chat');
  check('PROFILES[chat] has an empty systemMessage', chatP && chatP.systemMessage === '');
  check('profileSystemMessage(chat) stays empty', pp.profileSystemMessage('chat') === '');

  // 3) The three profiles carry distinct messages (the "very-small" one
  //    is intentionally the shortest).
  const sizes = {
    'very-small': pp.PROFILES['very-small'].systemMessage.length,
    'average':    pp.PROFILES['average'].systemMessage.length,
    'extensive':  pp.PROFILES['extensive'].systemMessage.length
  };
  check('very-small < average',  sizes['very-small'] < sizes['average'],
    'very-small=' + sizes['very-small'] + ' average=' + sizes['average']);
  check('average < extensive',   sizes['average'] < sizes['extensive'],
    'average=' + sizes['average'] + ' extensive=' + sizes['extensive']);

  // Larger profiles extend the same rules instead of replacing them.
  const core = pp.profileSystemMessage('very-small');
  const average = pp.profileSystemMessage('average');
  const extensive = pp.profileSystemMessage('extensive');
  check('very-small stays compact', core.length < 2200, 'chars=' + core.length);
  check('average extends the complete compact core', average.startsWith(core + '\n\n'));
  for (const [id, text] of [['average', average], ['extensive', extensive]]) {
    check(id + ' keeps Git setup in authorized shell workflow', /Git isolation is a workflow.*authorized shell calls.*\.mouaif\/workspaces\/<name>.*committed HEAD.*unique branch/.test(text));
    check(id + ' inspects existing workspaces and preserves work', /inspect the original repository and existing workspace first/.test(text)
      && /never outside the project root unless asked/.test(text)
      && /never force\/reset a branch or run Git after a denied operation/.test(text));
  }
  check('extensive extends the complete average workflow', extensive.startsWith(average + '\n\n'));
  const sharedRules = [
    ['mobile-friendly answers', /read on a narrow screen.*Lead with the result/],
    ['code format', /fenced code blocks.*project-relative paths/],
    ['instruction priority', /instructions and conventions outrank these defaults/],
    ['safe autonomy', /reversible action.*stating the assumption briefly/],
    ['ask only when it matters', /Ask only when it changes what you do.*ambiguity that changes the code/],
    ['explicit authorization for risky actions', /approval first for destructive actions.*dependency installs.*pushes/],
    ['preserves unrelated work', /leave unrelated code untouched/],
    ['respects authorization gates', /Use only enabled tools; respect authorization/],
    ['denied operations cannot use another tool', /If denied, stop that operation even via other tools/],
    ['denial allows only clarification or permitted work', /If denied.*ask or do permitted work/],
    ['schema discovery', /omits its parameters.*discover_tool with that name/],
    ['directory tool selects existing folders', /change_working_folder selects an EXISTING directory and creates nothing/],
    ['directory tool never runs Git', /never runs Git, so prepare any new workspace or checkout under \.mouaif\/workspaces\/<name> with an authorized shell command first/],
    ['reset returns to the project folder', /or "" to return to the project folder/],
    ['preserves chosen working folders', /keep any folder the user selected/],
    ['inspect before editing', /Read the code, its callers, and its tests first/],
    ['root cause and minimal change', /Fix the cause, not the symptom.*smallest change that works/],
    ['exact edit blocks', /edit_file using an exact, unique oldText\/newText block/],
    ['non-interactive shell', /stdin is closed.*one-shot form.*heredoc or pipe/],
    ['fix introduced failures', /Read the failure before editing again.*fix what your change caused/],
    ['conditional progress reporting', /report_progress, when available, at the start.*status "running"/],
    ['honest progress completion', /status "completed" and current equal to total.*"failed" when blocked.*never mark unfinished work complete/i],
    ['evidence and privacy', /do not claim unverified results or expose secrets/]
  ];
  // `chat` is intentionally empty, so it carries none of the shared rules.
  for (const profile of pp.listProfiles().filter((p) => p.id !== 'chat')) {
    for (const [rule, pattern] of sharedRules) {
      check(profile.id + ' includes ' + rule, pattern.test(profile.systemMessage));
    }
  }
  for (const id of ['average', 'extensive']) {
    const message = pp.profileSystemMessage(id);
    check(id + ' explains exact edits', message.includes('exact, unique oldText/newText'));
    check(id + ' distinguishes implementation from review', message.includes('For a question or review, answer without editing unless asked'));
    check(id + ' reports unrun checks', message.includes('say which checks did not run'));
    check(id + ' supports progress-disabled projects', message.includes('instead of narrating'));
  }
  check('extensive includes concrete workflow examples', extensive.includes('Examples') && extensive.includes('Bug fix:') && extensive.includes('Blocked verification:'));
  // 4) isValidProfile.
  check('isValidProfile("average")',     pp.isValidProfile('average') === true);
  check('isValidProfile("very-small")',  pp.isValidProfile('very-small') === true);
  check('isValidProfile("extensive")',   pp.isValidProfile('extensive') === true);
  check('isValidProfile("huge") is false', pp.isValidProfile('huge') === false);
  check('isValidProfile(null) is false',   pp.isValidProfile(null) === false);
  check('isValidProfile(undefined) is false', pp.isValidProfile(undefined) === false);
  check('isValidProfile(42) is false',    pp.isValidProfile(42) === false);

  // 5) profileSystemMessage falls back to default on bad input.
  check('profileSystemMessage("average") matches PROFILES', pp.profileSystemMessage('average') === pp.PROFILES['average'].systemMessage);
  check('profileSystemMessage("garbage") returns default', pp.profileSystemMessage('garbage') === pp.PROFILES['average'].systemMessage);
  check('profileSystemMessage(null) returns default',      pp.profileSystemMessage(null) === pp.PROFILES['average'].systemMessage);

  // 6) describeProfile returns a copy and null on bad input.
  const d = pp.describeProfile('very-small');
  check('describeProfile("very-small") is a copy', d && d.id === 'very-small' && d !== pp.PROFILES['very-small']);
  check('describeProfile("nope") is null', pp.describeProfile('nope') === null);
  // Mutating the copy must not leak into the module.
  d.id = 'MUTATED';
  check('describeProfile copy is detached', pp.PROFILES['very-small'].id === 'very-small');

  // 7) listProfiles returns 3 entries with the expected ids.
  const list = pp.listProfiles();
  check('listProfiles length 4', list.length === 4);
  check('listProfiles has all ids',
    list.some(p => p.id === 'very-small') &&
    list.some(p => p.id === 'average') &&
    list.some(p => p.id === 'extensive') &&
    list.some(p => p.id === 'chat'));
  // Copies, not references.
  check('listProfiles entries are copies', list.every(p => p !== pp.PROFILES[p.id]));

  // 8) resolveProfile — chat.promptSize wins.
  const a = pp.resolveProfile({ chat: { promptSize: 'very-small' } });
  check('resolveProfile uses chat.promptSize',
    a && a.id === 'very-small',
    'got: ' + (a && a.id));
  check('resolveProfile returns systemMessage',
    typeof (a && a.systemMessage) === 'string' && a.systemMessage === pp.PROFILES['very-small'].systemMessage);

  // 9) resolveProfile — falls through to project when chat has no value.
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-pp-proj-'));
  // No project file, no app override -> 'average'.
  const b = pp.resolveProfile({ chat: {}, projectDir });
  check('resolveProfile falls through to default (no project, no app)',
    b && b.id === 'average',
    'got: ' + (b && b.id));

  // 10) resolveProfile — project.promptSize wins when chat has no value.
  settings.setProject(projectDir, { promptSize: 'extensive' });
  const c = pp.resolveProfile({ chat: {}, projectDir });
  check('resolveProfile uses project.promptSize',
    c && c.id === 'extensive',
    'got: ' + (c && c.id));

  // 11) resolveProfile — chat.promptSize overrides project.
  const d2 = pp.resolveProfile({ chat: { promptSize: 'very-small' }, projectDir });
  check('resolveProfile chat wins over project',
    d2 && d2.id === 'very-small',
    'got: ' + (d2 && d2.id));

  // 12) resolveProfile — invalid chat value falls through to project.
  const e = pp.resolveProfile({ chat: { promptSize: 'huge' }, projectDir });
  check('resolveProfile invalid chat value falls through to project',
    e && e.id === 'extensive',
    'got: ' + (e && e.id));

  // 13) resolveProfile — invalid chat and project falls through to default.
  settings.setProject(projectDir, { promptSize: 'garbage' });
  const f = pp.resolveProfile({ chat: { promptSize: 'huge' }, projectDir });
  check('resolveProfile invalid chat and project -> default',
    f && f.id === 'average',
    'got: ' + (f && f.id));

  // 14) resolveProfile — never throws, returns default on total garbage.
  let threw = null;
  try { pp.resolveProfile({ chat: 'not an object', projectDir: 42 }); }
  catch (err) { threw = err; }
  check('resolveProfile never throws on garbage input', threw === null,
    'threw: ' + (threw && threw.message));

  // 14b) reduceToolSpecs — the core §4 behavior: prompt size trims the
  // tool declaration sent upstream.
  const sampleSpecs = [{
    type: 'function',
    function: {
      name: 'shell',
      description: 'Run a shell command in the project directory.\nSecond line with more detail.',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] }
    }
  }];
  const full = pp.reduceToolSpecs(sampleSpecs, 'average');
  check('reduceToolSpecs average keeps full parameters',
    full[0].function.parameters && full[0].function.parameters.properties.cmd,
    'got: ' + JSON.stringify(full[0].function.parameters));
  check('reduceToolSpecs does not mutate the input',
    sampleSpecs[0].function.parameters.properties.cmd,
    'input was mutated');
  const ext = pp.reduceToolSpecs(sampleSpecs, 'extensive');
  check('reduceToolSpecs extensive keeps full parameters',
    ext[0].function.parameters && ext[0].function.parameters.properties.cmd,
    'got: ' + JSON.stringify(ext[0].function.parameters));
  const tiny = pp.reduceToolSpecs(sampleSpecs, 'very-small');
  check('reduceToolSpecs very-small exposes discover_tool plus one compact entry per tool',
    tiny.length === 1 + sampleSpecs.length &&
    tiny[0].function.name === 'discover_tool' &&
    tiny.slice(1).every(s => s.function.name === 'shell' || s.function.name === 'list_files'),
    'got: ' + JSON.stringify(tiny.map(s => s.function.name)));
  check('reduceToolSpecs very-small discover_tool lists tool names once, in the enum',
    tiny[0].function.parameters.properties.toolName.enum.indexOf('shell') !== -1 &&
    tiny[0].function.description.indexOf('shell') === -1,
    'got: ' + JSON.stringify(tiny[0].function));
  check('reduceToolSpecs very-small compact entries are schema-less',
    tiny.slice(1).every(s => !s.function.parameters),
    'got: ' + JSON.stringify(tiny.slice(1)));
  // The very-small tool list must be byte-stable across discovery: a
  // growing list would change the Anthropic cached prefix (system + tools)
  // between tool-loop requests and invalidate the warm cache every round.
  const tinyDiscovered = pp.reduceToolSpecs(sampleSpecs, 'very-small', { discoveredToolNames: new Set(['shell']) });
  check('reduceToolSpecs very-small list is byte-identical after discovery',
    JSON.stringify(tiny) === JSON.stringify(tinyDiscovered),
    'got before: ' + JSON.stringify(tiny.map(s => s.function.name)) +
    ' after: ' + JSON.stringify(tinyDiscovered.map(s => s.function.name)));
  const batch = require('../src/tools/groupCli.js').SPEC;
  const brief = pp.reduceToolSpecs([batch], 'very-small')[1].function;
  check('very-small keeps the opening sentence of a long declaration',
    brief.description.endsWith('.') && batch.function.description.startsWith(brief.description) &&
    brief.description.length < batch.function.description.length);
  for (const profile of ['average', 'extensive', 'chat']) {
    check(profile + ' keeps the complete batch declaration',
      JSON.stringify(pp.reduceToolSpecs([batch], profile)[0]) === JSON.stringify(batch));
  }
  const custom = 'Read the project instructions. ' + 'Keep this project-specific wording. '.repeat(5);
  const toolOverrides = { group_cli: { description: custom } };
  const reworded = require('../src/toolOverrides.js').applyToSpecs([batch], toolOverrides);
  check('very-small preserves project wording',
    pp.reduceToolSpecs(reworded, 'very-small', { toolOverrides })[1].function.description === custom);
  const mcp = { type: 'function', function: { name: 'mcp__test__external', description: custom } };
  check('very-small preserves MCP instructions', pp.reduceToolSpecs([mcp], 'very-small')[1].function.description === custom);
  const shallow = require('../src/tools/subagent.js').buildSpec([], { maxDepth: 1 });
  check('very-small retains delegation constraints',
    pp.reduceToolSpecs([shallow], 'very-small')[1].function.description.includes('cannot delegate further'));

  // Exercise the real follow-up request: discovery sends the complete spec in
  // a tool message, without changing the compact declarations on the wire.
  const originalFetch = global.fetch;
  const requests = [];
  try {
    global.fetch = async (_url, init) => {
      requests.push(JSON.parse(init.body));
      const delta = requests.length === 1 ? { tool_calls: [{ index: 0, id: 'discover', type: 'function',
        function: { name: 'discover_tool', arguments: JSON.stringify({ toolName: 'group_cli' }) } }] } : { content: 'Done' };
      return new Response('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    };
    await require('../src/ai-stream.js').streamChat({
      model: { id: 'fixture', provider: 'openai-compatible', baseUrl: 'http://fixture/v1' },
      projectDir, promptSize: 'very-small', enabledTools: ['group_cli'],
      messages: [{ role: 'user', content: 'Inspect the batch tool' }], onEvent: () => {}
    });
  } finally { global.fetch = originalFetch; }
  const sent = requests[0]?.tools?.find(t => t.function.name === 'group_cli');
  const message = requests[1]?.messages.find(m => m.role === 'tool');
  check('stream sends the same compact declaration before and after discovery',
    sent?.function.description === brief.description && JSON.stringify(requests[0].tools) === JSON.stringify(requests[1]?.tools));
  check('discover_tool returns the full description and schema',
    message && JSON.stringify(JSON.parse(message.content)) === JSON.stringify(batch.function));

  const workspaceSpec = require('../src/tools/mouaif.js').SPECS.change_working_folder;
  for (const profile of ['very-small', 'average', 'extensive', 'chat']) {
    const specs = pp.reduceToolSpecs([workspaceSpec], profile);
    const description = specs.find((spec) => spec.function.name === 'change_working_folder').function.description;
    check(profile + ' tool description says folders are never created', /never creates one/.test(description));
    check(profile + ' tool description requires an existing directory', /The folder must already exist/.test(description));
    check(profile + ' tool description points new workspaces at .mouaif/workspaces/<name>', /\.mouaif\/workspaces\/<name>/.test(description));
  }
  check('reduceToolSpecs invalid profile falls through to full',
    pp.reduceToolSpecs(sampleSpecs, 'huge')[0].function.parameters.properties.cmd,
    'unknown profile did not keep full specs');
  check('reduceToolSpecs empty input returns empty array',
    Array.isArray(pp.reduceToolSpecs([], 'average')) && pp.reduceToolSpecs([], 'average').length === 0,
    'did not return empty array');

  // 15) Exercise the real HTTP server on an ephemeral loopback port.
  // Never launch the CLI or connect to the host app's running server.
  const { createServer, destroyOpenSockets, DEFAULT_PORT } = require('../src/index.js');
  check('serve default port remains 5732', DEFAULT_PORT === 5732);
  const server = createServer(0);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const root = await get(port, '/');
    check('GET / serves the app shell', root.status === 200 && typeof root.body === 'string' && /<html/i.test(root.body));
    const r = await get(port, '/api/prompt-profiles');
    check('GET /api/prompt-profiles 200', r.status === 200, 'got: ' + r.status);
    check('GET /api/prompt-profiles has default', r.body && r.body.default === 'average');
    check('GET /api/prompt-profiles has 3 entries',
      r.body && Array.isArray(r.body.profiles) && r.body.profiles.length === 4,
      'got: ' + (r.body && r.body.profiles && r.body.profiles.length));
    check('GET /api/prompt-profiles entries carry id+label',
      r.body && r.body.profiles.every(p => p.id && p.label && p.description && p.summary));
    // The system message is exposed to the UI so a future preview pane
    // can show "this is what the model is being told". It is not a
    // secret — every other API client ships its system prompt in
    // plain text — but we do verify it is the same string the
    // server-side resolver returns.
    check('GET /api/prompt-profiles exposes systemMessage',
      r.body && r.body.profiles.every(p =>
        typeof p.systemMessage === 'string' && (p.systemMessage.length > 0 || p.id === 'chat') &&
        p.systemMessage === pp.PROFILES[p.id].systemMessage));
    // The `chat` profile is a plain prompt-style value: it must NOT change
    // a chat's tool list (that was the old behaviour being removed).
    const chats = require('../src/chats.js');
    const c1 = chats.createChat(projectDir, { promptSize: 'chat' });
    check('createChat(chat) keeps all tools', c1.promptSize === 'chat' && c1.tools == null,
    'tools=' + JSON.stringify(c1.tools));
    const c2 = chats.updateChat(projectDir, c1.id, { promptSize: 'average' });
    check('switching chat -> average keeps all tools', c2 && c2.promptSize === 'average' && c2.tools == null);
    const preview = await get(port, '/api/chats/' + c2.id + '/system-prompt?projectDir=' + encodeURIComponent(projectDir));
    check('chat prompt preview explains folder selection', preview.status === 200
    && preview.body.profile.systemMessage.includes('selects an EXISTING directory')
    && preview.body.profile.systemMessage.includes('creates nothing'));
    const c3 = chats.updateChat(projectDir, c2.id, { promptSize: 'chat' });
    check('switching to chat keeps all tools', c3 && c3.promptSize === 'chat' && c3.tools == null,
    'tools=' + JSON.stringify(c3 && c3.tools));
    const c4 = chats.createChat(projectDir, { promptSize: 'average' });
    check('other profiles keep all tools', c4.tools == null);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      destroyOpenSockets();
    });
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  // Cleanup
  try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Unexpected error:', e);
  process.exit(2);
});
