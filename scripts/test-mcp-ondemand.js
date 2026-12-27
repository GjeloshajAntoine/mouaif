'use strict';
// Focussed test: on-demand start of a stopped-but-enabled MCP server on
// callTool, and refusal to start one with auth mode `off`.
const path = require('path');
const fs = require('fs');
const os = require('os');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-od-test-'));
process.env.MOUAIF_HOME = path.join(TMP, 'home');
const mcp = require('../src/mcp.js');
const authz = require('../src/tools/authorization.js');
const projectDir = fs.mkdtempSync(path.join(TMP, 'project-'));
let passed=0, failed=0;
const check=(n,c,d)=>{ if(c){passed++;console.log('PASS '+n);} else {failed++;console.log('FAIL '+n+(d?'  '+d:''));} };

async function main() {
  mcp.addServer(projectDir, { scope: mcp.PROJECT_SCOPE, name: 'Echo', command: process.execPath, args: [path.resolve('scripts/test-mcp-server.js')] });
  const s0 = mcp.listServers(projectDir);
  check('server stopped before start', s0[0].status === 'stopped');
  check('enabled true by default (ask)', s0[0].enabled === true);
  const { slug, id } = s0[0];
  const pending = ['first', 'second'].map(text => mcp.callTool(projectDir, slug, 'echo', { text }));
  const controller = new AbortController();
  const cancelled = mcp.callTool(projectDir, slug, 'echo', { text: 'cancelled' }, { signal: controller.signal })
    .then(() => 'unexpected success', error => error.code);
  controller.abort();
  const outcome = await Promise.race([cancelled, new Promise(resolve => setImmediate(() => resolve('still waiting')))]);
  check('Stop releases only its caller before the handshake finishes', outcome === 'EABORTED', outcome);
  const [first, second] = await Promise.all(pending);
  check('first call returns after on-demand start', first.ok && first.content[0].text === 'first');
  check('concurrent call waits for discovery and receives its own result', second.ok && second.content[0].text === 'second');
  const s1 = mcp.listServers(projectDir);
  check('server ready after on-demand call', s1[0].status === 'ready');

  // Disable via auth off; stop it first.
  await mcp.stopServer(projectDir, id);
  authz.setAuthorization(projectDir, { mcp: { servers: { [slug]: { mode: 'off' } } } });
  check('disabled server reports enabled=false', mcp.listServers(projectDir)[0].enabled === false);
  let code = '';
  try { await mcp.callTool(projectDir, slug, 'echo', { text: 'x' }); }
  catch (e) { code = e.code; }
  check('disabled callTool throws ETOOL_DISABLED', code === 'ETOOL_DISABLED', 'code=' + code);
  const st = mcp.listServers(projectDir)[0].status;
  check('disabled server stayed stopped', st === 'stopped', st);

  console.log(failed ? failed+' FAILED, '+passed+' passed' : passed+' passed');
  process.exitCode = failed ? 1 : 0;
}
main().finally(async () => {
  await mcp.stopAll();
  require('../src/settings.js').close();
  fs.rmSync(TMP, { recursive: true, force: true });
});
