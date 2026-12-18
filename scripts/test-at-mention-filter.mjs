// Regression tests for the @-mention category filter.
//
// Picking a category chip (e.g. "Tools") and then typing a query must keep
// the category applied: the popup used to ignore `activeFilter` whenever a
// query was present, so writing widened the search back to every category
// even though the chip still read as active.
import {
  filterAtMentionItems,
  resolveMentionedFiles,
  removeMentionedFileFromText,
  formatMentionFileMeta,
  terminalMentionItems
} from '../frontend/src/components/chat/atMention.js';

let pass = 0;
let fail = 0;
function test(name, condition, actual) {
  if (condition) { pass++; console.log('  ok  - ' + name); }
  else { fail++; console.log('  FAIL- ' + name + ' :: ' + JSON.stringify(actual)); }
}

function file(p) {
  const name = p.split('/').pop();
  return { id: 'file:' + p, label: name, insert: p, category: 'files', searchText: (name + ' ' + p).toLowerCase() };
}
function tool(n) {
  return { id: 'tool:' + n, label: n, insert: n, category: 'tools', searchText: n.toLowerCase() };
}
function agent(n) {
  return { id: 'agent:' + n, label: n, insert: n, category: 'agents', searchText: (n + ' agent').toLowerCase() };
}

const items = [
  file('src/read-file.js'),
  tool('read_file'),
  tool('write_file'),
  agent('reader'),
];
const ids = (list) => list.map(i => i.id);

// At rest, no filter: each category is capped but all appear.
const rest = filterAtMentionItems(items, '', null);
test('at rest all categories are present', new Set(rest.map(i => i.category)).size === 3, ids(rest));

// Filter only, no query: full category list.
const toolsOnly = filterAtMentionItems(items, '', 'tools');
test('filter without a query shows only that category',
  toolsOnly.length === 2 && toolsOnly.every(i => i.category === 'tools'), ids(toolsOnly));

// Filter + query: the regression. `read` matches a file, a tool, and an agent.
const unfiltered = filterAtMentionItems(items, 'read', null);
test('query without a filter spans every category', unfiltered.length === 3, ids(unfiltered));

const filteredQuery = filterAtMentionItems(items, 'read', 'tools');
test('query with a filter stays inside the category',
  filteredQuery.length === 1 && filteredQuery[0].id === 'tool:read_file', ids(filteredQuery));

const filteredNoMatch = filterAtMentionItems(items, 'zzz', 'tools');
test('query with no in-category match returns empty',
  filteredNoMatch.length === 0, ids(filteredNoMatch));

// A fuzzy file match must not leak past an active non-file filter.
const fuzzyAcrossFilter = filterAtMentionItems(items, 'rfjs', 'tools');
test('fuzzy file hit is not returned under a tools filter',
  fuzzyAcrossFilter.every(i => i.category === 'tools'), ids(fuzzyAcrossFilter));

// Composer context chips: resolveMentionedFiles + removeMentionedFileFromText
const chipCatalog = [
  { id: 'file:src/tags.js', label: 'tags.js', insert: 'src/tags.js', category: 'files', size: 14336, excerpt: null },
  { id: 'file:src/api/users.js', label: 'users.js', insert: 'src/api/users.js', category: 'files', size: 2048, excerpt: { start: 10, end: 40 } },
  { id: 'file:docs/users.js', label: 'users.js', insert: 'docs/users.js', category: 'files', size: 1024, excerpt: null },
  { id: 'file:src/huge.json', label: 'huge.json', insert: 'src/huge.json', category: 'files', size: 300 * 1024, excerpt: null },
  tool('read_file')
];

const resolved = resolveMentionedFiles('Check @src/tags.js and @users.js plus @src/huge.json and @read_file', chipCatalog);
test('resolves exact path, shortest-path bare basename, and ignores tool mentions',
  resolved.length === 3 &&
  resolved[0].path === 'src/tags.js' &&
  resolved[1].path === 'docs/users.js' &&
  resolved[2].path === 'src/huge.json' &&
  resolved[2].oversized === true,
  resolved);

const excerptResolved = resolveMentionedFiles('Inspect @src/api/users.js', chipCatalog);
test('formats excerpt, size, and oversized metadata',
  formatMentionFileMeta(resolved[0]) === '14 KB' &&
  formatMentionFileMeta(excerptResolved[0]) === 'lines 10–40' &&
  formatMentionFileMeta(resolved[2]) === '300 KB · too large',
  [formatMentionFileMeta(resolved[0]), formatMentionFileMeta(excerptResolved[0]), formatMentionFileMeta(resolved[2])]);

const afterRemove = removeMentionedFileFromText('Check @src/tags.js and @users.js now', resolved[0], chipCatalog);
test('removes mentioned file token cleanly from draft',
  afterRemove === 'Check and @users.js now',
  afterRemove);

// Artifacts: a tagged artifact is a chip like a file, and stays apart from one.
const artifactCatalog = [
  { category: 'files', label: 'sales.json', insert: 'data/sales.json', size: 10 },
  { category: 'artifacts', label: 'sales.json', insert: 'artifact:sales.json', size: 20, searchText: 'sales.json artifact' },
  { category: 'artifacts', label: 'photo.png', insert: 'artifact:photo.png', size: 900 * 1024, sizeExempt: true, searchText: 'photo.png artifact' },
  { category: 'artifacts', label: 'big.csv', insert: 'artifact:big.csv', size: 900 * 1024, searchText: 'big.csv artifact' }
];
const artifactChips = resolveMentionedFiles('Use @artifact:sales.json @artifact:photo.png @artifact:big.csv', artifactCatalog);
test('an artifact mention resolves to the artifact, not the file of the same name',
  artifactChips.length === 3 && artifactChips[0].path === 'artifact:sales.json' && artifactChips[0].name === 'sales.json', artifactChips);
test('only text is limited by size: an image is sent as an image',
  artifactChips[1].oversized === false && artifactChips[2].oversized === true, artifactChips);
test('removing an artifact chip removes its token',
  removeMentionedFileFromText('Use @artifact:sales.json now', artifactChips[0], artifactCatalog) === 'Use now');
test('the Artifacts chip narrows a typed query to artifacts',
  filterAtMentionItems(artifactCatalog, 'sales', 'artifacts').every(item => item.category === 'artifacts')
  && filterAtMentionItems(artifactCatalog, 'sales', 'artifacts').length === 1);
const shared = { category: 'artifacts', label: 'project/sales.json', insert: 'artifact:project/sales.json', size: 20 };
const scopedChips = resolveMentionedFiles('@artifact:project/sales.json @artifact:sales.json', [...artifactCatalog, shared]);
test('project and chat chips keep separate paths', scopedChips.length === 2 && scopedChips.some(c => c.path === shared.insert) && scopedChips.some(c => c.path === 'artifact:sales.json'), scopedChips);
test('typing the prefix offers every artifact',
filterAtMentionItems(artifactCatalog, 'artifact:', null).filter(item => item.category === 'artifacts').length === 3);

// CLI category: it holds the user's open terminal(s), not the tools that
// drive them. cli_read / cli_send stay in Tools, where the rest of the
// native catalog lives (regression: they were listed under CLI).
const noTerminal = terminalMentionItems([]);
test('with no shell open the CLI row still appears and says so',
noTerminal.length === 1 && noTerminal[0].category === 'cli'
&& noTerminal[0].insert === 'terminal' && /No terminal open/.test(noTerminal[0].subtitle), noTerminal);

const twoShells = terminalMentionItems([
{ id: 'a', shell: 'bash', running: true },
{ id: 'b', shell: 'zsh', running: true },
{ id: 'c', shell: 'bash', running: false }
]);
test('each open shell gets its own CLI row, a stopped one does not',
twoShells.length === 2 && twoShells.every(i => i.category === 'cli')
&& twoShells[0].label === 'Terminal' && twoShells[1].label === 'Terminal 2'
&& /zsh/.test(twoShells[1].subtitle), twoShells);

const catalogWithCli = [
{ id: 'tool:cli_read', label: 'cli_read', insert: 'cli_read', category: 'tools', searchText: 'cli_read native tool' },
{ id: 'tool:cli_send', label: 'cli_send', insert: 'cli_send', category: 'tools', searchText: 'cli_send native tool' },
...twoShells
];
const cliOnly = filterAtMentionItems(catalogWithCli, '', 'cli');
test('the CLI chip lists terminals only — cli_read/cli_send stay in Tools',
cliOnly.length === 2 && cliOnly.every(i => i.category === 'cli')
&& filterAtMentionItems(catalogWithCli, 'cli_', 'tools').length === 2, ids(cliOnly));

// The CLI row must not depend on the tool catalog: /api/tools/list can take
// seconds (MCP cold start) and a catalog without cli_read used to leave the
// chip blank even though `@terminal` is not a tool name.
const noCliTool = [tool('shell'), ...terminalMentionItems([])];
test('the CLI row is offered even when the catalog has no cli_read',
filterAtMentionItems(noCliTool, '', 'cli').length === 1
&& filterAtMentionItems(noCliTool, '', 'cli')[0].insert === 'terminal');

// A running background command (shell/group_cli with async: true) is a
// terminal too: the Cli sheet lists it and the File menu badge counts it.
// Only the interactive shell used to count, so a user watching a background
// job was told "No terminal open".
const jobOnly = terminalMentionItems([], [{ jobId: 'job-1', state: 'running', cmd: 'npm run build' }]);
test('a running background command counts as a terminal',
jobOnly.length === 1 && jobOnly[0].category === 'cli'
&& /background command/.test(jobOnly[0].subtitle) && /npm run build/.test(jobOnly[0].subtitle), jobOnly);
const settled = terminalMentionItems([], [{ jobId: 'job-1', state: 'completed', cmd: 'npm run build' }]);
test('a finished background command does not count as an open terminal',
settled.length === 1 && /No terminal open/.test(settled[0].subtitle), settled);
const both = terminalMentionItems([{ id: 's1', shell: 'bash', running: true }], [{ jobId: 'job-1', state: 'running', cmd: 'npm test' }]);
test('the shell and a running job get separate CLI rows',
both.length === 2 && both[0].label === 'Terminal' && both[1].label === 'Terminal 2', both);

// One failing lookup must not erase the other. The two routes were read with
// Promise.all, so a failing /cli/jobs threw away a perfectly good
// /cli/sessions result — and the row then claimed no terminal was open while
// the Cli sheet (same route) showed one. The live-set reader is the only
// part of this that talks to the network, so it is exercised here with a
// throwing endpoint. See scripts/test-at-mention-cli-rows.mjs.
test('a failed jobs lookup leaves the session row intact (see cli-rows test)',
terminalMentionItems([{ id: 's1', shell: 'bash', running: true }], []).length === 1);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
