import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

// Regression test: one Off/Ask/Allow tap = exactly ONE authorization write.
//
// The bug: the chat tools card, the composer tool popup, and their MCP
// twins fired two un-awaited PUTs per tap — an `onClear` that removed the
// chat's override, then the real pick. Both responses overwrite the whole
// auth view when they land, so on a slow connection the clear response
// arrived last and snapped the segment back to the project mode: the
// control "blinked and didn't work", and an impatient re-tap fought the
// in-flight writes. The endpoint replaces the entry outright, so the clear
// write was always redundant.
//
// What must hold now:
//   1. a Tap on ToolAuthSeg calls onPick exactly once — no onClear hook;
//   2. the same for McpAuthSeg (per-server and shared flavours);
//   3. mode changes preserve patterns and Ask reactivates them;
//   4. the chat call sites no longer pass onClear, so the hook's
//      _saveToolAuth/_saveMcpAuth are the single writers per tap;
//   5. the hook serializes writes and reloads persisted state on failure.

const transformSource = async (relPath) => {
  const source = await readFile(new URL('../' + relPath, import.meta.url), 'utf8');
  const replaced = source
    .replace('../../toolGroups.js', new URL('../frontend/src/toolGroups.js', import.meta.url).href)
    .replace("import { h } from 'preact';", 'const h = (type, props, ...children) => ({ type, props, children });')
    .replace("import { fetchJson } from '../../api.js';", 'const fetchJson = async () => ({ status: 200, body: {} });');
  const transformed = await transform(replaced, { loader: 'jsx', format: 'esm' });
  return transformed.code;
};

const { ToolAuthSeg, McpAuthSeg, AGENT_TOOL_MODES, AGENT_ASK_USER_MODES, AGENT_UNDISCOVERED_MODES } = await import('data:text/javascript;base64,' + Buffer.from(await transformSource('frontend/src/components/settings/toolAuth.js')).toString('base64'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  -- ' + detail : '')); }
}

// Collect every vnode in a tree, including nested children.
const nodes = (node) => (typeof node !== 'object' || !node ? [] : [node, ...(node.children || []).flat(Infinity).flatMap(nodes)]);
const radios = (tree) => nodes(tree.type === ToolAuthSeg ? ToolAuthSeg(tree.props) : tree)
  .filter((n) => n.type === 'input' && n.props && n.props.type === 'radio');
const radioFor = (tree, label) => radios(tree).find((n) => n.props.value === label);

// ---- 1. ToolAuthSeg: one pick, no separate clear -----------------------
{
  const calls = [];
  const tree = ToolAuthSeg({
    tool: 'shell', mode: 'ask', allowlist: ['^ls$'], namePrefix: 't',
    onPick: (mode, allowlist) => calls.push({ mode, allowlist })
  });

  check('ToolAuthSeg renders one radio per mode', radios(tree).length === 3, String(radios(tree).length));
  {
    const src = await readFile(new URL('../frontend/src/components/settings/toolAuth.js', import.meta.url), 'utf8');
    // No `onClear` prop destructured or invoked — only comments may mention it.
    check('ToolAuthSeg no longer destructures or calls an onClear hook',
      !/onClear\s*[,})]/.test(src) && !/if \(onClear\)/.test(src));
  }

  // Allow leaves the patterns stored but inactive.
  calls.length = 0;
  radioFor(tree, 'allow').props.onChange();
  check('Allow fires exactly one write', calls.length === 1, JSON.stringify(calls));
  check('Allow keeps the allowlist', calls[0] && calls[0].mode === 'allow' && calls[0].allowlist[0] === '^ls$', JSON.stringify(calls[0]));

  // A tap on Off fires exactly one pick and KEEPS the allowlist.
  calls.length = 0;
  radioFor(tree, 'off').props.onChange();
  check('Off fires exactly one write', calls.length === 1, JSON.stringify(calls));
  check('Off keeps the allowlist', calls[0] && calls[0].mode === 'off' && calls[0].allowlist[0] === '^ls$', JSON.stringify(calls[0]));

  // A tap on Ask fires exactly one pick and keeps the allowlist.
  calls.length = 0;
  radioFor(tree, 'ask').props.onChange();
  check('Ask fires exactly one write', calls.length === 1, JSON.stringify(calls));
  check('Ask restores the allowlist', calls[0] && calls[0].mode === 'allowlist' && calls[0].allowlist[0] === '^ls$', JSON.stringify(calls[0]));
}

// ---- 2. McpAuthSeg: per-server and shared -----------------------------
{
  const saved = [];
  const perServer = McpAuthSeg({
    name: 'git', slug: 'git', servers: {}, shared: { mode: 'ask' },
    namePrefix: 'm', onSave: (patch) => saved.push(patch)
  });
  check('McpAuthSeg delegates rendering to ToolAuthSeg', perServer.type === ToolAuthSeg);
  check('McpAuthSeg renders one radio per mode', radios(perServer).length === 3);
  saved.length = 0;
  radioFor(perServer, 'allow').props.onChange();
  check('MCP per-server Allow fires exactly one write',
    saved.length === 1 && saved[0].servers && saved[0].servers.git && saved[0].servers.git.mode === 'allow',
    JSON.stringify(saved));
  check('MCP per-server write carries no null (clear) entry',
    !saved.some((p) => p.servers && p.servers.git === null), JSON.stringify(saved));

  const chatShared = McpAuthSeg({
    name: 'git', slug: 'git', servers: { git: { mode: 'off', source: 'project-server' } },
    shared: { mode: 'allow', source: 'chat' }
  });
  check('chat shared gate beats project server Off on the server row', radioFor(chatShared, 'allow').props.checked);
  const sharedSaved = [];
  const shared = McpAuthSeg({
    name: 'Any MCP', slug: null, servers: {}, shared: { mode: 'ask' },
    namePrefix: 'm2', onSave: (patch) => sharedSaved.push(patch)
  });
  radioFor(shared, 'off').props.onChange();
  check('MCP shared-flavour pick writes { mode } once',
    sharedSaved.length === 1 && sharedSaved[0].mode === 'off', JSON.stringify(sharedSaved));

  // Ask over an existing allowlist persists the allowlist mode.
  const withList = [];
  const listed = McpAuthSeg({
    name: 'git', slug: 'git', servers: { git: { mode: 'allowlist', allowlist: ['^x$'] } }, shared: { mode: 'ask' },
    namePrefix: 'm3', onSave: (patch) => withList.push(patch)
  });
  radioFor(listed, 'ask').props.onChange();
  check('Ask over an allowlist persists allowlist mode',
    withList.length === 1 && withList[0].servers.git.mode === 'allowlist', JSON.stringify(withList));
}

// A project-level tool override is distinct from a server override.
for (const namePrefix of ['mcp-drawer', 'mcp-edit-tool']) {
  const saved = [];
  const composedName = 'mcp__catalog__lookup';
  const tool = (entry) => McpAuthSeg({ composedName, namePrefix,
    shared: { tools: { [composedName]: entry } }, onSave: patch => saved.push(patch) });
  assert.deepEqual(radios(tool()).map(r => r.props.value), ['inherit', 'off', 'ask', 'allow']);
  assert.ok(radioFor(tool(), 'inherit').props.checked);
  assert.ok(radioFor(tool({ mode: 'allowlist' }), 'ask').props.checked);
  radioFor(tool({ mode: 'off', allowlist: ['^x$'] }), 'ask').props.onChange();
  radioFor(tool({ mode: 'allow' }), 'inherit').props.onChange();
  assert.deepEqual(saved, [{ tools: { [composedName]: { mode: 'allowlist' } } }, { tools: { [composedName]: null } }]);
}

// Agent-specific choices must use the same radio and single-write behavior.
{
  const picks = [];
  const agent = (mode, modes = AGENT_TOOL_MODES, namePrefix = 'agent-leaf') => ToolAuthSeg({
    tool: 'subagent', mode, modes, namePrefix, onPick: value => picks.push(value)
  });
  const values = tree => radios(tree).map(r => r.props.value);
  const leaf = agent('inherit');
  assert.deepEqual(values(leaf), ['inherit', 'off', 'ask', 'allow']);
  assert.deepEqual(values(agent('off', AGENT_ASK_USER_MODES)), ['inherit', 'off', 'ask']);
  assert.deepEqual(values(agent('off', AGENT_UNDISCOVERED_MODES)), ['inherit', 'off']);
  const group = agent('mixed', AGENT_TOOL_MODES, 'agent-group');
  check('Mixed is a status, not a fifth option', !radios(group).some(r => r.props.checked) && values(group).length === 4);
  check('Subagent group and launch tool are independent', radios(group)[0].props.name !== radios(leaf)[0].props.name);
  check('Inherit is initially selected', radioFor(leaf, 'inherit').props.checked);
  for (const r of radios(leaf)) r.props.onChange();
  assert.deepEqual(picks, ['inherit', 'off', 'ask', 'allow']);
}

// Comparing the two screens alone would miss a shared settings override
// that enlarged both lists and left the chat tool tree compact.
const settingsCss = await readFile(new URL('../frontend/src/settings.css', import.meta.url), 'utf8');
check('Settings uses the original tool tree sizing on phones',
  !/\.settings-project__tools-tree\s+\.(?:tool-tree|seg)(?:\b|__)/.test(settingsCss));

// Keep the shared control wired into the actual permission editors.
for (const [file, component] of [
  ['SettingsAgents.jsx', 'ToolAuthSeg'], ['SettingsProject.jsx', 'ToolAuthSeg'],
  ['chat/cards.js', 'ToolAuthSeg'], ['chat/ToolPopup.jsx', 'ToolAuthSeg'],
  ['SettingsMcp.jsx', 'McpAuthSeg'], ['SettingsMcpEdit.jsx', 'McpAuthSeg']
]) {
  const source = await readFile(new URL('../frontend/src/components/' + file, import.meta.url), 'utf8');
  check(file + ' renders ' + component, source.includes('h(' + component + ','));
  if (file === 'SettingsAgents.jsx' || file === 'SettingsProject.jsx') {
    check(file + ' uses the shared settings tree container', source.includes("class: 'settings-project__tools-tree'"));
  }
  if (file === 'SettingsAgents.jsx') {
    const css = await readFile(new URL('../frontend/src/components/settings/agents.css', import.meta.url), 'utf8');
    check('Agent CSS does not override shared tool rows or segments', !/\.(?:tool-tree|seg)(?:\b|__)/.test(css));
    for (const row of ['group', 'tool']) {
      check(row + ' permission uses the shared segment', source.includes(row + '.control = h(ToolAuthSeg,'));
    }
  }
}

// ---- 3. Chat call sites are single-writer -----------------------------
{
  const cards = await readFile(new URL('../frontend/src/components/chat/cards.js', import.meta.url), 'utf8');
  const popup = await readFile(new URL('../frontend/src/components/chat/ToolPopup.jsx', import.meta.url), 'utf8');
  check('cards.js passes no onClear to the segments', !/onClear\s*:/.test(cards));
  check('ToolPopup.jsx passes no onClear to the segments', !/onClear\s*:/.test(popup));
  check('cards.js wires the native pick through _saveToolAuth once',
    (cards.match(/_saveToolAuth\(toolName, mode, allowlist\)/g) || []).length === 1);
  check('ToolPopup wires the native pick through onSave once',
    (popup.match(/onSave\(toolName, mode, allowlist\)/g) || []).length === 1);
}

// ---- 4. The hook guards against out-of-order responses ----------------
{
  const hook = await readFile(new URL('../frontend/src/components/chat/useChatState.js', import.meta.url), 'utf8');
  const state = { props: { projectDir: 'project', chatId: 'chat' } };
  const calls = [];
  const applied = [];
  let finish;
  const first = new Promise((resolve) => { finish = resolve; });
  const writers = hook.slice(hook.indexOf('function queueAuthWrite('), hook.indexOf('// Start an MCP server on demand'));
  const install = new Function('state', 'saveChatToolAuthorization', 'saveChatMcpAuthorization', 'fetchJson', 'applyChatAuthResponse', `
    const { projectDir, chatId } = state.props;
    const refs = {}, status = {}, chatAuthUrl = () => 'reload', setAuthStamp = () => {}, refreshSystemPrompt = () => {};
    ${writers}
  `);
  install(state, () => { calls.push('native'); return first; },
    async () => { calls.push('mcp'); return { status: 500 }; },
    async () => { calls.push('reload'); return { status: 200, body: 'persisted' }; },
    (body) => applied.push(body));
  const a = state._saveToolAuth('shell', 'allow');
  const b = state._saveMcpAuth({ shared: { mode: 'ask' } });
  await Promise.resolve();
  assert.deepEqual(calls, ['native']);
  finish({ status: 200, body: 'older' });
  assert.deepEqual(await Promise.all([a, b]), [true, false]);
  assert.deepEqual(calls, ['native', 'mcp', 'reload']);
  assert.deepEqual(applied, ['persisted']);
  assert.equal(await state._saveToolAuth('shell', 'ask'), true);
  assert.deepEqual(applied, ['persisted', 'older']);
  check('failed selection propagates to pickThrough', /const onToggleToolGroup[^]*?return ok;\s*}, \[updateChatBound\]/.test(hook));
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
