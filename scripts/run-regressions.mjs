// Focused local checks only: no extra browser, preview or CLI server.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const suites = new Map([
  ['drafts', ['chat-draft-performance', 'chat-send-preparation', 'retry-restoration']],
  ['files', ['file-tools', 'file-editor', 'file-preview-safety']],
  ['search', ['chat-search-perf', 'chat-pagination', 'chat-pagination-drain']],
  ['mcp', ['mcp', 'mcp-ondemand', 'mcp-crash-midcall', 'mcp-http', 'mcp-stderr']]
]);
const requested = process.argv.slice(2);
const groups = requested.length ? [...new Set(requested)] : [...suites.keys()];
if (groups.some(group => !suites.has(group))) {
  console.error(`Usage: npm run test:regressions -- [${[...suites.keys()].join(' ')}]`);
  process.exit(2);
}

const run = promisify(execFile);
const queue = groups.flatMap(group => suites.get(group).map(name => ({ group, name })));
const total = queue.length;
const failed = new Set();
let passed = 0;
async function worker() {
  while (queue.length) {
    const { group, name } = queue.shift();
    const script = `scripts/test-${name}.js`;
    const home = await mkdtemp(join(tmpdir(), 'mouaif-regression-'));
    try {
      await run(process.execPath, [script], {
        cwd: new URL('../', import.meta.url),
        env: { ...process.env, MOUAIF_TEST: '1', MOUAIF_HOME: home },
        timeout: 90000,
        // Default 1 MiB truncates a passing verbose test into a false FAIL.
        maxBuffer: 16 * 1024 * 1024
      });
      passed++;
    } catch (error) {
      failed.add(group);
      const output = `${error.stdout || ''}\n${error.stderr || ''}`.trim();
      const failures = output.split('\n').filter(line => /^\s*(FAIL|AssertionError|Error:)/.test(line));
      console.error(`FAIL ${script}: ${(failures.join('\n') || output || error.message).slice(0, 600)}`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}
await Promise.all([worker(), worker()]);
console.log(`${passed}/${total} passed: ${groups.join(', ')}`);
if (failed.size) {
  console.error(`Retry: npm run test:regressions -- ${[...failed].join(' ')}`);
  process.exitCode = 1;
}
