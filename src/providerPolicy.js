'use strict';

// Keep legacy connection IDs for history and removal. Never silently reroute a
// subscription to a separately billed API, even when a key is also present.
function providerProblem(type, auth) {
  if (type === 'anthropic' && auth === 'oauth') return 'Claude subscription sign-in is disabled. Edit this connection and save an Anthropic API key.';
  // Official ChatGPT v2 credentials are validated by chatgptCredentials and
  // the public Responses adapter. The retired device flow stays blocked at
  // its removed routes; legacy rows fail closed during credential parsing.
  if (type === 'codex' && auth !== 'oauth') return 'ChatGPT requires official Sign in with ChatGPT. Use OpenAI with an API key for separate API billing.';
  if (type === 'github-copilot') return 'GitHub Copilot is disabled. Select a different provider connection.';
  return null;
}

function checkProvider(type, auth) {
  const message = providerProblem(type, auth);
  if (message) throw Object.assign(new Error(message), { code: 'EPROVIDER_DISABLED' });
}

module.exports = { providerProblem, checkProvider };
