'use strict';

// A tool a CLI provider runs itself: Claude Code's web search. The chat shows
// it like any other tool, but the CLI does the work
// (src/cli-native-permissions.js) and its model option is what allows it.
const NAME = 'cli_native_web_search';
const CLI_TOOL = 'WebSearch';

// The arguments the user is shown are the ones the CLI is told to run.
function argsOf(input) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const args = {};
  if (typeof value.query === 'string') args.query = value.query.slice(0, 2000);
  for (const key of ['allowed_domains', 'blocked_domains']) {
    if (!Array.isArray(value[key])) continue;
    args[key] = value[key].filter(item => typeof item === 'string').slice(0, 50).map(item => item.slice(0, 500));
  }
  return args;
}

module.exports = { NAME, CLI_TOOL, argsOf };
