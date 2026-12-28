# Test coverage guard

A meta-test that keeps every test file wired into an npm script, so tests cannot silently drift out of the npm scripts (and the default `npm test` that CI runs).

## Overview

`scripts/test-test-coverage.js` checks that every `scripts/test-*` file is executed by an npm script (a `node --check` / `node -c` syntax reference does not count), that no npm script claims a syntax check as a test, and that known-exempt files are tracked. It runs first in `npm test` and fails fast with an actionable message.

## Usage

```bash
npm test                          # run the default CI suite, guard first
node scripts/test-test-coverage.js # run the guard alone
npm run test:regressions          # run four focused local suites
npm run test:regressions -- drafts files  # select just these two
```

When the guard fails, it prints which test files are orphaned and what to do:

```
  FAIL - every test file on disk is referenced in package.json (or exempt) :: 3 test file(s) not wired into any npm script:
  scripts/test-new-feature.js

Add them to the "test" script (or a test:* group) in package.json,
or add them to EXEMPT in scripts/test-test-coverage.js with a reason.
```

## What it checks

The guard checks eight things:

| Check | What it catches |
|-------|-----------------|
| Every test file on disk is executed by an npm script | New tests that are only syntax-checked or never run |
| Every referenced test file exists on disk | Renamed/deleted files leaving dangling references |
| No `node --check` on a test file inside a `test:*` script | Syntax checks masquerading as behavioral tests |
| `test` script exists | Accidental deletion of the main test entry |
| `test` script runs ≥ 100 test files | Mass removal of tests from the suite |
| Helper fixture servers are not run directly as tests | Fixture servers (`test-mcp-server.js`, …) executed as standalone tests |
| Manual fixtures stay out of automatic test scripts | Tests hanging while waiting for a browser |
| MCP lifecycle checks run in the default suite | Dropping on-demand startup or HTTP approval coverage |

### Exempt files

Some test files legitimately cannot run in `npm test`. They are listed in the guard with a reason:

```js
// scripts/test-test-coverage.js
const HELPERS = new Set([
  'test-mcp-server.js',        // fixture server spawned by other tests
  'test-mcp-cancel-server.js',
  'test-mcp-names-server.js',
  'test-mcp-crash-server.js',
]);

const CHROME_TESTS = new Set([
  'test-direct-cdp.cjs',       // needs debug Chrome on :9222
  'test-inspector-cdp.cjs',
  'test-inspector-cdp-direct.cjs',
  'test-auth-model-picker.cjs',  // wired into npm run test:chrome
  'test-model-picker.cjs',
  'test-model-picker-chat.cjs',
]);

const MANUAL_TESTS = new Set([
  'test-mcp-ui.mjs',           // browser harness, prints URL for a human
  'test-dictation-ui.mjs',
  'test-flush-scroll-ui.mjs',
  'test-hidden-content-ui.mjs',
  'test-mcp-store-ui.mjs',
]);

const DOCKER_TESTS = new Set([
  'test-race.js',              // npm run test:race (needs the compose stack)
]);
```

References inside `node --check` / `node -c` commands (including the `lint` script) do not count as behavioral coverage.

## Behavior

`npm run test:regressions` runs the **drafts**, **files**, **search** and **mcp** groups with at most two scripts running at once. Pass one or more group names after `--` to narrow the run. The summary shows how many scripts passed. Each test's output is buffered up to 16 MiB, so a verbose passing test is not reported as a failure. Failures include a short diagnostic and a command to retry the affected groups.

This focused check does not start a browser or a listening app server. It supplements `npm test`, which also includes browser tests and server fixtures.

## Related

- [UI review in Docker](./ui-review-docker.md) — run `npm run test:review-ui` against the prepared review stack and existing debug Chrome.
