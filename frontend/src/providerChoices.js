// mouaif web — what you can pick when adding a provider, and the plain rules
// the form applies to it. No DOM and no imports, so scripts/test-provider-choices.mjs
// can run it directly.
//
// These are fixed server executables, not commands supplied by the user.
// A CLI connection is stored as 'apikey' without a key; mouaif never signs in.
export const CLI_PROVIDERS = [
  { id: 'claude-cli', label: 'Claude Code', binary: 'claude' },
  { id: 'codex-cli', label: 'Codex CLI', binary: 'codex' },
  { id: 'gemini-cli', label: 'Gemini CLI', binary: 'gemini' },
  { id: 'copilot-cli', label: 'GitHub Copilot CLI', binary: 'copilot' }
].map((provider) => ({
  ...provider,
  hint: `Saving lets mouaif run ${provider.binary} on the server using the CLI’s existing sign-in and billing. Tools follow mouaif permissions. In the chat model picker, select this provider and choose “default” (CLI default) or enter a native model ID in search.`
}));

export function cliProvider(type) {
  return CLI_PROVIDERS.find((p) => p.id === type);
}

// A choice is one way to connect, not one provider type. OpenAI, LM Studio and
// llama.cpp are presets of `openai-compatible`. `type` must be a SETTINGS_PROVIDERS id.
//
//   key        the route segment: #/settings/providers/new/<key>
//   auth       how this choice connects: 'apikey' or 'oauth'
//   baseUrl    the URL to start from, when it isn't the type's default
//   urlFirst   the URL is yours to give, so it comes before everything else
//   urlRequired  saving without a URL is refused
//   local      a server you run yourself: its key is optional and tucked away
//   presetName the saved name when you don't give one, for a preset whose type
//              label wouldn't identify it
export const PROVIDER_CHOICE_GROUPS = [
  {
    title: 'Sign in with an account',
    choices: [
    { key: 'codex-sign-in', type: 'codex', auth: 'oauth', label: 'ChatGPT', detail: 'GPT models with your ChatGPT plan', hint: 'Official Sign in with ChatGPT. Plan usage requires your explicit consent; API billing is never enabled automatically.' },
    { key: 'openrouter-sign-in', type: 'openrouter', auth: 'oauth', label: 'OpenRouter', detail: 'One account, many models', hint: 'Sign in with OpenRouter. It creates a key for mouaif, so there is nothing to paste.' }
    ]
  },
  {
    title: 'Paste an API key',
    choices: [
      { key: 'openai', type: 'openai-compatible', auth: 'apikey', label: 'OpenAI', detail: 'GPT models', presetName: 'OpenAI', baseUrl: 'https://api.openai.com/v1', hint: 'Paste an API key from platform.openai.com.' },
      { key: 'anthropic', type: 'anthropic', auth: 'apikey', label: 'Anthropic', detail: 'Claude models, billed per use', hint: 'Paste an API key from console.anthropic.com.' },
      { key: 'gemini', type: 'gemini', auth: 'apikey', label: 'Google Gemini', detail: 'Gemini models' },
      { key: 'openrouter', type: 'openrouter', auth: 'apikey', label: 'OpenRouter', detail: 'One key, many models', hint: 'Paste an API key from openrouter.ai.' },
      { key: 'mistral', type: 'mistral', auth: 'apikey', label: 'Mistral', detail: 'Mistral models' },
      { key: 'groq', type: 'groq', auth: 'apikey', label: 'Groq', detail: 'Fast open models' },
      { key: 'deepseek', type: 'deepseek', auth: 'apikey', label: 'DeepSeek', detail: 'DeepSeek models' },
      { key: 'azure', type: 'azure', auth: 'apikey', label: 'Azure OpenAI', detail: 'Your own Azure deployment', urlFirst: true, urlRequired: true },
      { key: 'openai-compatible', type: 'openai-compatible', auth: 'apikey', label: 'Another OpenAI-compatible service', detail: 'Together, or any OpenAI-shaped API', baseUrl: '', urlFirst: true, urlRequired: true, hint: 'Enter the service\'s API address and its key.' }
    ]
  },
  {
    title: 'Run on your own server',
    choices: [
      { key: 'ollama', type: 'ollama', auth: 'apikey', label: 'Ollama', detail: 'No key needed', urlFirst: true, urlRequired: true, local: true },
      { key: 'lm-studio', type: 'openai-compatible', auth: 'apikey', label: 'LM Studio', detail: 'No key needed', presetName: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', urlFirst: true, urlRequired: true, local: true },
      { key: 'llama-cpp', type: 'openai-compatible', auth: 'apikey', label: 'llama.cpp', detail: 'No key needed', presetName: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1', urlFirst: true, urlRequired: true, local: true }
    ]
  },
  {
    title: 'Use a CLI on the server',
    choices: CLI_PROVIDERS.map(({ id, label, hint }) => ({
      key: id, type: id, auth: 'apikey', label, presetName: label, hint,
      detail: 'Existing CLI sign-in · mouaif tools and approvals'
    }))
  }
];

const LOCAL_HINT = 'Start the server first. Use its address as seen from the computer running mouaif.';

export function providerChoice(key) {
  for (const group of PROVIDER_CHOICE_GROUPS) {
    const found = group.choices.find((choice) => choice.key === key);
    if (found) return found.local && !found.hint ? { ...found, hint: LOCAL_HINT } : found;
  }
  return null;
}

// keyIsRequired(type, baseUrl) — must this connection have an API key? An
// OpenAI-compatible connection only needs one for OpenAI itself: another address
// may be a local server, and if it does want a key the connection check says so.
export function keyIsRequired(type, baseUrl) {
  if (type === 'ollama' || type === 'codex' || cliProvider(type)) return false;
  if (type !== 'openai-compatible') return true;
  try { return new URL(baseUrl).hostname === 'api.openai.com'; } catch { return false; }
}

// baseUrlProblem(value, { required }) — what's wrong with a base URL, or '' when
// nothing is. `new URL()` accepts some template text, so placeholders are caught
// first: a saved `https://<resource>…` can never connect.
export function baseUrlProblem(value, { required = false } = {}) {
  const url = String(value || '').trim();
  if (!url) return required ? 'Enter the API address.' : '';
  if (/[<>]/.test(url)) return 'Replace the parts in <angle brackets> with your own names.';
  try {
    const { protocol } = new URL(url);
    if (protocol === 'http:' || protocol === 'https:') return '';
  } catch { /* falls through to the message below */ }
  return 'Enter a full address starting with http:// or https://.';
}

// healthWithoutAsking(connection) — the answer when asking the server wouldn't
// tell us anything, or null. Listing models is how a connection gets tested, but
// Anthropic's list is built in and OpenRouter's is public.
const LIST_IGNORES_THE_KEY = new Set(['anthropic', 'openrouter']);

export function healthWithoutAsking(connection) {
  const type = connection.type || connection.id;
  const usesKey = connection.auth !== 'oauth';
  if (type === 'github-copilot') {
    return { state: 'error', text: 'Sign-in disabled', detail: 'Saved accounts are not used. Choose another provider for your chats.' };
  }
  if (type === 'codex') {
    // checkConnection() supplements this with the server's codexAccounts
    // status. Never infer official v2 validity or plan consent from a name.
    if (connection.codexStatus) {
      const status = connection.codexStatus;
      return status.usable ? null : { state: 'error', text: status.label, detail: status.state === 'consent'
        ? 'Enable ChatGPT plan usage, or use a separately billed OpenAI API key.'
        : 'Reauthenticate with ChatGPT or import a protected credential file. This legacy account is not used.' };
    }
    return null;
  }
  if (!usesKey && type === 'anthropic') {
    return { state: 'error', text: 'Needs an API key', detail: 'Replace Claude sign-in with a separately billed Anthropic API key.' };
  }
  if (usesKey && !connection.hasApiKey && keyIsRequired(type, connection.baseUrl)) {
    return { state: 'error', text: 'Needs an API key', detail: 'Paste a key to use this provider.' };
  }
  if (LIST_IGNORES_THE_KEY.has(type)) {
    return { state: 'unknown', text: 'Saved · can\'t be tested', detail: 'This provider can\'t be tested from here. Send a message to confirm it works.' };
  }
  return null;
}

// connectionHealth(status, body, connection) — reads one answer from
// GET /api/ai/models/live as { state, text, detail }.
//   state  'ok', 'unknown' (couldn't tell, not a failure) or 'error'
//   text   a few words for the provider list
//   detail what the server said, for the form
export function connectionHealth(status, body, connection = {}) {
  const { auth = 'apikey', hasApiKey = false } = connection;
  const cli = cliProvider(connection.type || connection.id);
  if (cli) {
    // The catalog checks the binary, not the CLI's credentials or model access.
    if (status === 200) return {
      state: 'unknown', text: 'CLI found · sign-in not checked',
      detail: 'Send a text message to confirm access.'
    };
    return {
      state: 'error',
      text: body?.code === 'EUNREACHABLE' ? `${cli.binary} not found on the server` : 'Could not check CLI',
      detail: body?.error || ''
    };
  }
  if (status === 200) {
    const count = Array.isArray(body && body.models) ? body.models.length : 0;
    return { state: 'ok', text: 'Connected · ' + count + (count === 1 ? ' model' : ' models'), detail: '' };
  }
  const code = body && body.code;
  const detail = (body && body.error) || '';
  const fail = (text) => ({ state: 'error', text, detail });
  const missing = auth === 'oauth' ? 'Needs sign-in' : 'Needs an API key';
  if (code === 'ENO_LIST') return { state: 'unknown', text: 'Saved · can\'t be tested', detail: 'This provider can\'t be tested from here. Send a message to confirm it works.' };
  if (code === 'ENO_APIKEY') return { state: 'error', text: missing, detail: '' };
  if (code === 'EUNREACHABLE') return fail('Can\'t reach the server');
  if (code === 'ETIMEOUT') return fail('No answer from the server');
  const upstream = body && body.upstreamStatus;
  if (upstream === 401 || upstream === 403) {
    if (auth === 'oauth') return fail('Sign-in rejected');
    return fail(hasApiKey ? 'API key rejected' : 'Needs an API key');
  }
  if (upstream === 404) return fail('Nothing found at this address');
  return fail('Provider error' + (upstream || status ? ' (HTTP ' + (upstream || status) + ')' : ''));
}

// uniqueName(name, taken) — `name`, or `name 2`, `name 3`… when it's in use, so a
// second LM Studio doesn't read the same as the first in every model picker.
export function uniqueName(name, taken) {
  const used = new Set(taken);
  if (!used.has(name)) return name;
  let n = 2;
  while (used.has(name + ' ' + n)) n += 1;
  return name + ' ' + n;
}
