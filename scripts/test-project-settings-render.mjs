// Render the real project settings component before and after loading.
// A Vite build cannot catch references to deleted state in render expressions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
// Strips imports and re-exports so a component file can be evaluated as a
// plain script in a vm context. `^export { a, b };` becomes an object literal
// statement referencing names the context may not define, so it is dropped
// whole (the same rule scripts/test-mouaif-tool-*.mjs use).
const stripModule = (text) => text
  .replace(/^import .*;$/gm, '')
  .replace(/^export \{.*?\};$/gms, '')
  .replace(/^export /gm, '');
const source = (file) => stripModule(fs.readFileSync(new URL('../frontend/src/components/' + file, import.meta.url), 'utf8'));
// The group model lives outside components/ (frontend/src/toolGroups.js), so
// it needs its own reader — and it has to be evaluated into the context before
// the tree, exactly as the bundler would resolve the import.
const modelSource = () => stripModule(fs.readFileSync(new URL('../frontend/src/toolGroups.js', import.meta.url), 'utf8'));
// A component referenced as `h(Name)` must be imported or declared in the same
// file. The render below strips the imports and injects the names it needs, so
// it cannot catch the opposite mistake: a name that renders on this page but is
// never imported at all (only reachable in a browser, where the module fails to
// evaluate and the section stays on its placeholder). That was the
// `ToolAuthSeg` bug in SettingsProject.jsx, so it gets a static check of its own.
function checkComponentReferences(file, src) {
  const imported = new Set();
  for (const m of src.matchAll(/^import\s+\{([^}]*)\}\s+from/gm)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop().trim();
      if (name) imported.add(name);
    }
  }
  const declared = new Set();
  for (const m of src.matchAll(/\b(?:function|class|const|let|var)\s+([A-Z][A-Za-z0-9_]*)/g)) declared.add(m[1]);
  // A destructuring binding can rename a capitalised local too:
  // `const [View = ProjectsView] = ROUTES[name]` binds `View`.
  for (const m of src.matchAll(/\b(?:const|let|var)\s*[[{]([^\]}]*)[\]}]\s*=/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/[=:]/)[0].trim();
      if (/^[A-Z]/.test(name)) declared.add(name);
    }
  }
  const used = new Set();
  for (const m of src.matchAll(/h\(\s*([A-Z][A-Za-z0-9_]*)\s*[,)]/g)) used.add(m[1]);
  const missing = [...used].filter((name) => !imported.has(name) && !declared.has(name));
  assert.deepEqual(missing, [], file + ' uses ' + missing.join(', ') + ' without importing it');
}

const componentsDir = new URL('../frontend/src/components/', import.meta.url);
for (const name of fs.readdirSync(componentsDir, { recursive: true })) {
  if (!/\.(jsx|js)$/.test(name)) continue;
  checkComponentReferences('frontend/src/components/' + name, fs.readFileSync(new URL(name, componentsDir), 'utf8'));
}

const projectDir = '/fixture/project & name';
const from = 'settings/projects';
const chatId = 'chat-1';

function createView(project, catalog = [], { saveStatus = 200, saveError = '', authorization = { tools: {}, mcp: {} }, servers = [] } = {}) {
  const states = [];
  let cursor = 0, first = true, nodes = [], effects = [];
  const requests = [];
  const context = vm.createContext({
    URLSearchParams, TextEncoder, setTimeout, clearTimeout,
    activeProject: { value: { dir: '' } }, setActiveProject() {},
    Fragment: 'fragment', Icon: 'icon', ToolTree: 'tool-tree', McpAuthSeg: 'mcp-auth',
// The shared per-tool authorization control and its helpers. The
// component files are evaluated with their imports stripped, so the
// names they reference have to exist on the context.
ToolAuthSeg: 'auth-seg',
// The real choice lists (the settings tree asserts which one a row gets:
// the three-way segment, or the two-way one for the binary ask_user leaf).
TOOL_MODE_CHOICES: [{ value: 'off', label: 'Off' }, { value: 'ask', label: 'Ask' }, { value: 'allow', label: 'Allow' }],
ASK_USER_MODE_CHOICES: [{ value: 'off', label: 'Off' }, { value: 'ask', label: 'Ask' }],
segMode: (mode) => (mode === 'allowlist' ? 'ask' : mode),
    ToolViewEditor: 'tool-view-editor',
    AgentFileList: 'agent-file-list',
    AgentFilePicker: 'file-picker', WebpreviewModal: 'preview-modal', PreviewUrlPrompt: 'preview-prompt',
    useState: (initial) => {
      const i = cursor++;
      if (first) states[i] = typeof initial === 'function' ? initial() : initial;
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
    },
    useRef: (initial) => {
    const i = cursor++;
    if (first) states[i] = { current: initial };
    return states[i];
    },
    useEffect: (effect) => { effects.push(effect); },
    h: (tag, attrs, ...children) => { const node = { tag, attrs: attrs || {}, children }; nodes.push(node); return node; },
    fetchJson: async (url, init) => {
      if (init?.method === 'PUT') {
      const patch = JSON.parse(init.body);
      requests.push(patch);
      if (saveError) throw new Error(saveError);
      if (saveStatus !== 200) return { status: saveStatus, body: {} };
      if (url === '/api/tools/authorization') {
      Object.assign(authorization.tools, patch.tools);
      for (const key of ['servers', 'tools']) {
      for (const [name, entry] of Object.entries(patch.mcp?.[key] || {})) {
        authorization.mcp[key] ||= {};
        if (entry == null) delete authorization.mcp[key][name];
        else authorization.mcp[key][name] = entry;
      }
      }
      return { status: 200, body: authorization };
      }
      const { projectDir: scope, unset = [], ...values } = patch;
      assert.equal(scope, projectDir);
      project = { ...project, ...values };
      for (const key of unset) delete project[key];
      return { status: 200, body: { project } };
      }
      assert.equal(init?.method, undefined, 'render/load must not write settings');
      requests.push(url);
      const endpoint = new URL(url, 'http://fixture').pathname;
      const bodies = {
        '/api/settings/project': { project, path: projectDir + '/.mouaif.json' },
        '/api/settings/resolved': { resolved: { toolOutput: project.toolOutput } },
        '/api/tools/authorization': authorization,
        '/api/tools/list': { tools: catalog },
        '/api/mcp/servers': { servers },
        '/api/prompts': { prompts: [] },
        '/api/agents': { agents: [{ name: 'Search', modelId: '' }] }
      };
      assert.ok(endpoint in bodies, 'unexpected settings dependency: ' + endpoint);
      return { status: 200, body: bodies[endpoint] };
    }
  });
  const PROJECT_NAV = source('settings/projectNavigation.js');
  vm.runInContext(PROJECT_NAV, context);
  const AGENT_NAV = source('settings/agentNavigation.js');
  vm.runInContext(AGENT_NAV, context);
  vm.runInContext(modelSource(), context);
  // The simplified tool view helpers (frontend/src/toolView.js), outside components/ too.
  vm.runInContext(stripModule(fs.readFileSync(new URL('../frontend/src/toolView.js', import.meta.url), 'utf8')), context);
  vm.runInContext(source('ToolTree.jsx'), context);
  vm.runInContext(source('settingsProjectUi.js'), context);
  vm.runInContext(source('SettingsProject.jsx'), context);
  function render(page = 'main') {
    cursor = 0; nodes = []; effects = [];
    context.SettingsProjectView({ projectDir, chatId, from, page });
    first = false;
    return nodes;
  }
  async function load() {
    effects.forEach(effect => effect());
    for (let i = 0; i < 30; i++) {
      if (states.some(state => state?.text === 'loaded')) return;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('Project settings failed to load');
  }
  return { render, load, requests, agentEditorPath: context.agentEditorPath, agentBackPath: context.agentBackPath, agentQuery: context.agentQuery };
}

for (const [project, summary] of [
  [{}, ''], [{ hideFileContent: null }, ''], [{ hideFileContent: {} }, ''],
  [{ hideFileContent: [] }, ''],
  [{ hideFileContent: [{ path: 'a.txt', ranges: [{ start: 1, end: 1 }] }] }, '1 file'],
  [{ hideFileContent: [{ path: 'a.txt', ranges: [{ start: 1, end: 1 }] }, { path: 'b.txt', ranges: [{ start: 2, end: 3 }] }] }, '2 files']
]) {
  const view = createView(project);
  const before = view.render();
  assert.ok(before.some(node => node.tag === 'h2' && node.children.includes('Project settings')));
  await view.load();
  const after = view.render();
  const link = after.find(node => node.attrs['aria-label'] === 'Hide file content');
  assert.ok(link, 'parent page includes hidden-content navigation');
  // The drill-down keeps the chat and the origin it was opened from, so a
  // round-trip through a sub-page can return to the chat/chat list instead
  // of degrading to the Settings root.
  assert.equal(link.attrs.href, '#/settings/project/hide?projectDir=' + encodeURIComponent(projectDir)
    + '&chatId=' + encodeURIComponent(chatId) + '&from=' + encodeURIComponent(from));
  const detail = link.children.find(node => node.attrs?.class === 'group__row-detail');
  assert.equal(detail.children[0], summary);
  assert.equal(view.requests.some(url => url.includes('/hide-file-content')), false, 'summary reuses loaded project settings');
  for (const [page, title] of [['output', 'File tool options'], ['preview', 'Web preview'], ['agentFiles', 'Agent files'], ['technical', 'Technical details']]) {
    const nodes = view.render(page);
    assert.ok(nodes.some(node => node.tag === 'h2' && node.children.includes(title)));
    // Every sub-page's Back arrow returns to project settings, carrying the
    // chat and origin with it.
    const back = nodes.find(node => node.attrs.class === 'view-back');
    assert.equal(back.attrs.href, '#/settings/project?projectDir=' + encodeURIComponent(projectDir)
      + '&chatId=' + encodeURIComponent(chatId) + '&from=' + encodeURIComponent(from), page + ' back link');
    assert.equal(back.attrs['aria-label'], 'Back to project settings');
  }
  // With a chat in context the project page's own Back arrow returns to it.
  const mainBack = view.render().find(node => node.attrs.class === 'view-back');
  assert.equal(mainBack.attrs['aria-label'], 'Back to chat');
  assert.equal(mainBack.attrs.href, '#/chat/' + chatId + '?projectDir=' + encodeURIComponent(projectDir));

  // The Agents card links into the agent editor. Those hrefs go through the
  // shared `agentEditorPath`, which the render above evaluates — asserting the
  // value is what stops the helper from being swapped for a hand-built string
  // (the links carry `returnTo=project`, so the editor's Back comes here).
  const agents = after;
  const agentScope = { projectDir, chatId, from, returnTo: 'project' };
  const defaultLink = agents.find(node => node.attrs.href === '#/' + view.agentEditorPath('_default', agentScope));
  assert.ok(defaultLink, 'the default-subagent link uses the shared path helper');
  const namedLink = agents.find(node => node.attrs.href === '#/' + view.agentEditorPath('Search', agentScope));
  assert.ok(namedLink, 'a named agent link uses the shared path helper');
  // The editor must be told how to come back, or its Back degrades to the
  // Settings root instead of this page. `agentBackPath` drops `returnTo` from
  // the query it re-emits (the path itself is the answer to "where to").
  assert.equal(view.agentBackPath(agentScope), 'settings/project?' + view.agentQuery(Object.assign({}, agentScope, { returnTo: '' })), 'the agent editor returns to project settings');
}
const actionView = createView({}, [
  { name: 'list_chats', kind: 'native', source: 'chats' },
  { name: 'delete_chat', kind: 'native', source: 'chats' },
  { name: 'get_settings', kind: 'native', source: 'mouaif' }
]);
actionView.render();
await actionView.load();
let tree = actionView.render().find((node) => typeof node.attrs.onToggleTool === 'function');
tree.attrs.onToggleTool('chats', 'list_chats', false);
await new Promise(resolve => setImmediate(resolve));
tree = actionView.render().find((node) => typeof node.attrs.onToggleTool === 'function');
const actionRows = tree.attrs.groups.filter((g) => ['chats', 'mouaif-settings'].includes(g.id));
assert.equal(actionRows.flatMap((g) => g.tools).filter((t) => t.checked).length, 2, 'project checkbox only disables its tool');
assert.equal(actionRows[0].tools[0].checked, false);
assert.equal(actionRows[1].checked, true, 'other category remains selected');
assert.ok(actionView.requests.some((request) => request.tools?.list_chats?.mode === 'off'), 'action mode is saved independently');

const rawView = createView({ promptSize: 'extensive', name: 'keep me', tools: { shell: { mode: 'ask' } } });
rawView.render(); await rawView.load();
for (const edited of [{ name: 'keep me' }, {}]) {
  rawView.render('technical').find((n) => n.attrs.id === 'sp-project-editor').attrs.onInput({ target: { value: JSON.stringify(edited) } });
  await rawView.render('technical').find((n) => n.tag === 'button' && n.children.includes('Save file')).attrs.onClick();
  assert.deepEqual(JSON.parse(rawView.render('technical').find((n) => n.attrs.id === 'sp-project-editor').attrs.value), edited, 'removed raw keys stay removed after reload');
}
assert.deepEqual(rawView.requests.filter((r) => r.unset).map((r) => r.unset), [['promptSize', 'tools'], ['name']]);
for (const failure of [{ saveStatus: 503 }, { saveError: 'network unavailable' }]) {
  const view = createView({ name: 'original' }, [], failure);
  view.render(); await view.load();
  view.render('technical').find((n) => n.attrs.id === 'sp-project-editor').attrs.onInput({ target: { value: '{}' } });
  await view.render('technical').find((n) => n.tag === 'button' && n.children.includes('Save file')).attrs.onClick();
  assert.equal(view.render('technical').find((n) => n.tag === 'button' && n.children.includes('Save file')).attrs.disabled, false, 'failed raw saves can be retried');
  assert.equal(view.render('technical').find((n) => n.attrs.id === 'sp-project-editor').attrs.value, '{}', 'failure keeps editor contents');
}

const outputView = createView({ toolOutput: { size: 'full', structure: 'json' } });
outputView.render(); await outputView.load();
const outputControl = (view, id) => view.render('output').find((n) => n.attrs.id === id);
assert.equal(outputControl(outputView, 'sp-output-size').attrs.value, 'full', 'stored sizes remain selected');
assert.equal(outputControl(outputView, 'sp-output-size').children[0].length, 4, 'all backend sizes are available');
for (const size of ['very-small', 'average', 'full', 'extensive']) {
  await outputControl(outputView, 'sp-output-size').attrs.onChange({ target: { value: size } });
  assert.deepEqual(outputView.requests.filter((r) => r.toolOutput).at(-1).toolOutput, { size, structure: 'json' }, 'size edits preserve layout');
  assert.equal(outputControl(outputView, 'sp-output-size').attrs.value, size);
}
await outputControl(outputView, 'sp-output-structure').attrs.onChange({ target: { value: 'tree' } });
assert.deepEqual(outputView.requests.filter((r) => r.toolOutput).at(-1).toolOutput, { size: 'extensive', structure: 'tree' }, 'layout edits preserve size');
for (const failure of [{ saveStatus: 503 }, { saveError: 'network unavailable' }]) {
  const view = createView({ toolOutput: { size: 'full', structure: 'json' } }, [], failure);
  view.render(); await view.load();
  await outputControl(view, 'sp-output-size').attrs.onChange({ target: { value: 'average' } });
  assert.equal(outputControl(view, 'sp-output-size').attrs.value, 'full', 'failed output saves preserve size');
  assert.equal(outputControl(view, 'sp-output-structure').attrs.value, 'json');
  assert.equal(outputControl(view, 'sp-output-size').attrs.disabled, false, 'output saves remain retryable');
}

const permissionCatalog = [
  { name: 'shell', kind: 'native', source: 'shell' },
  { name: 'read_file', kind: 'native', source: 'files' },
  { name: 'write_file', kind: 'native', source: 'files' },
  { name: 'ask_user', kind: 'native', source: 'chats' },
  { name: 'task', kind: 'native', source: 'chats' },
  { name: 'report_progress', kind: 'native', source: 'chats' },
  { name: 'webpreview', kind: 'native', source: 'chats' },
  { name: 'list_chats', kind: 'native', source: 'chats' },
  { name: 'mcp__fixture__read', kind: 'mcp', source: 'fixture' }
];
const treeFor = (view) => view.render().find((node) => typeof node.attrs.onToggleTool === 'function');
for (const failure of [{ saveStatus: 503 }, { saveError: 'network unavailable' }]) {
  const view = createView({}, permissionCatalog, { ...failure, servers: [{ id: 'fixture', slug: 'fixture' }] });
  view.render(); await view.load();
  for (const [groupId, toolId] of [['shell', 'shell'], ['files', 'read_file'], ['chats', 'list_chats'], ['chats', 'ask_user'], ['mcp-fixture', 'mcp__fixture__read']]) {
    treeFor(view).attrs.onToggleTool(groupId, toolId, false);
    await new Promise(resolve => setImmediate(resolve));
    const group = treeFor(view).attrs.groups.find((g) => g.id === groupId);
    assert.equal(group.tools.find((t) => t.id === toolId).checked, true, 'failed leaf save preserves ' + toolId);
    assert.ok(group.extra?.children[0].includes(failure.saveError || 'HTTP 503'), 'failed save is visible for ' + toolId);
  }
  for (const groupId of ['shell', 'files', 'chats', 'mcp-fixture']) {
    treeFor(view).attrs.onToggleGroup(groupId, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(treeFor(view).attrs.groups.find((g) => g.id === groupId).checked, true, 'failed group save preserves ' + groupId);
  }
}
// Ask user / Task are chats leaves now: one row (Chats) covers both, and the
// binary leaf narrows to Off / Ask on its own row while its family row keeps
// the three-way segment.
const binaryView = createView({}, permissionCatalog);
binaryView.render(); await binaryView.load();
const chatsRow = treeFor(binaryView).attrs.groups.find((g) => g.id === 'chats');
assert.ok(chatsRow, 'the chats family renders its own row');
assert.equal(chatsRow.control.attrs.modes.length, 3, 'the family row keeps Off / Ask / Allow');
const askLeaf = chatsRow.tools.find((t) => t.id === 'ask_user');
assert.equal(askLeaf.control.attrs.modes.length, 2, 'the ask_user leaf narrows to Off / Ask');
assert.equal(chatsRow.tools.find((t) => t.id === 'task').control.attrs.modes.length, 3, 'a sibling leaf keeps all three');
assert.equal(binaryView.render().find((n) => typeof n.attrs.onToggleTool === 'function').attrs.groups.find((g) => g.id === 'ask_user'), undefined, 'Ask user is no longer a row of its own');
const launchView = createView({}, ['subagent', 'subagent_send'].map((name) => ({ name, kind: 'native', source: 'subagent' })), {
  authorization: { tools: { subagents: { mode: 'ask', allowlist: ['family'] }, subagent_send: { mode: 'ask', allowlist: ['own'] } }, mcp: {} }
});
launchView.render(); await launchView.load();
const launchRow = treeFor(launchView).attrs.groups.find((g) => g.id === 'subagent');
const launch = launchRow.tools.find((t) => t.id === 'subagent');
assert.notEqual(launch.control.attrs.namePrefix, launchRow.control.attrs.namePrefix, 'separate radio groups');
await launch.control.attrs.onPick('off', []);
await launchRow.control.attrs.onPick('allow');
assert.deepEqual(launchView.requests.filter((r) => r.tools).map((r) => r.tools), [
  { subagent: { mode: 'off', allowlist: [] } }, { subagents: { mode: 'allow', allowlist: ['family'] } }
], 'family picks leave launch and sibling overrides untouched');
const queued = createView({}, permissionCatalog);
queued.render(); await queued.load();
let queuedTree = treeFor(queued);
queuedTree.attrs.onToggleGroup('shell', false);
queuedTree.attrs.onToggleGroup('shell', true);
await new Promise(resolve => setImmediate(resolve));
assert.equal(treeFor(queued).attrs.groups.find((g) => g.id === 'shell').checked, true, 'rapid saves finish in tap order');
assert.deepEqual(queued.requests.filter((r) => r.tools?.shell).map((r) => r.tools.shell.mode), ['off', 'ask']);

// Group checkbox reflects child leaf overrides, and stopped MCP servers keep
// their cached child tools in project settings.
const stoppedServerView = createView({}, [
  { name: 'read_file', kind: 'native', source: 'files', description: 'Read a file.' },
  { name: 'write_file', kind: 'native', source: 'files', description: 'Write a file.' }
], {
  servers: [{ id: 'stopped-srv', slug: 'stopped_srv', status: 'stopped', tools: [{ name: 'ping', description: 'Ping tool.' }, { name: 'pong', description: 'Pong tool.' }] }]
});
stoppedServerView.render(); await stoppedServerView.load();
let stTree = treeFor(stoppedServerView);
let filesGroup = stTree.attrs.groups.find((g) => g.id === 'files');
assert.equal(filesGroup.checked, true);
stTree.attrs.onToggleTool('files', 'read_file', false);
await new Promise(resolve => setImmediate(resolve));
filesGroup = treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'files');
assert.equal(filesGroup.checked, false, 'partial child selection unchecks group (ToolTree renders indeterminate)');
stTree = treeFor(stoppedServerView);
stTree.attrs.onToggleTool('files', 'write_file', false);
await new Promise(resolve => setImmediate(resolve));
filesGroup = treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'files');
assert.equal(filesGroup.checked, false, 'all children off unchecks the parent group');
assert.ok(filesGroup.tools.every((t) => !t.checked));

const mcpGroup = treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'mcp-stopped_srv');
assert.ok(mcpGroup, 'stopped MCP server group renders');
assert.equal(mcpGroup.tools.length, 2, 'stopped MCP server falls back to cached server.tools');
assert.equal(mcpGroup.tools[0].id, 'mcp__stopped_srv__ping');
assert.equal(mcpGroup.checked, true);
treeFor(stoppedServerView).attrs.onToggleTool('mcp-stopped_srv', 'mcp__stopped_srv__ping', false);
treeFor(stoppedServerView).attrs.onToggleTool('mcp-stopped_srv', 'mcp__stopped_srv__pong', false);
await new Promise(resolve => setImmediate(resolve));
assert.equal(treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'mcp-stopped_srv').checked, false, 'MCP group unchecks when all children are off');
treeFor(stoppedServerView).attrs.onToggleGroup('mcp-stopped_srv', true);
await new Promise(resolve => setImmediate(resolve));
assert.ok(treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'mcp-stopped_srv').tools.every((t) => t.checked), 're-checking MCP group clears per-tool off overrides');

// Family off unchecks every child leaf, and checking a single leaf of an Off
// family or Off MCP server enables only that leaf while keeping siblings off.
treeFor(stoppedServerView).attrs.onToggleGroup('files', false);
await new Promise(resolve => setImmediate(resolve));
filesGroup = treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'files');
assert.equal(filesGroup.checked, false, 'family off unchecks the group');
assert.ok(filesGroup.tools.every((t) => !t.checked), 'family off unchecks every child leaf');
treeFor(stoppedServerView).attrs.onToggleTool('files', 'read_file', true);
await new Promise(resolve => setImmediate(resolve));
filesGroup = treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'files');
assert.equal(filesGroup.tools.find((t) => t.id === 'read_file').checked, true, 'checked leaf turns on');
assert.equal(filesGroup.tools.find((t) => t.id === 'write_file').checked, false, 'sibling leaf stays off when family was off');
assert.equal(filesGroup.checked, false, 'group stays half-checked when only one leaf is turned on');

treeFor(stoppedServerView).attrs.onToggleGroup('mcp-stopped_srv', false);
await new Promise(resolve => setImmediate(resolve));
assert.ok(treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'mcp-stopped_srv').tools.every((t) => !t.checked), 'MCP server off unchecks every child');
treeFor(stoppedServerView).attrs.onToggleTool('mcp-stopped_srv', 'mcp__stopped_srv__ping', true);
await new Promise(resolve => setImmediate(resolve));
const mcpAfterSingle = treeFor(stoppedServerView).attrs.groups.find((g) => g.id === 'mcp-stopped_srv');
assert.equal(mcpAfterSingle.tools.find((t) => t.id === 'mcp__stopped_srv__ping').checked, true, 'checked MCP leaf turns on');
assert.equal(mcpAfterSingle.tools.find((t) => t.id === 'mcp__stopped_srv__pong').checked, false, 'sibling MCP leaf stays off when server was off');

console.log('PASS project settings renders, confirmed permission saves, failure recovery, scoped links and Back targets');
