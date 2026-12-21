'use strict';

// Native headless clients, not shell commands. Each invocation gets a fresh
// workspace and a plain-text transcript; no CLI session crosses chat boundaries.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { registerLiveChild, clearLiveChild } = require('./tools/shell.js');

const clients = {
  'claude-cli': {
    binary: 'claude', label: 'Claude Code', env: ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'],
    args: ['--print', '--safe-mode', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
  },
  'codex-cli': {
    binary: 'codex', label: 'Codex CLI', env: ['CODEX_HOME'],
    args: ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
      '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
      '-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false', '-c', 'features.multi_agent=false']
  },
  'gemini-cli': {
    binary: 'gemini', label: 'Gemini CLI', env: ['GEMINI_CLI_HOME', 'GOOGLE_CLOUD_PROJECT'],
    args: ['--output-format', 'stream-json', '--extensions', 'none', '--allowed-mcp-server-names', '', '--approval-mode', 'default']
  },
  'copilot-cli': {
    binary: 'copilot', label: 'GitHub Copilot CLI', env: ['COPILOT_HOME', 'COPILOT_CACHE_HOME', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
    args: ['--available-tools=', '--disable-builtin-mcps', '--disable-mcp-server=computer-use', '--no-custom-instructions',
      '--no-ask-user', '--no-auto-update', '--sync-session=off', '--output-format=json', '--stream=on']
  }
};

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// Catalog checks do not start an agent, test a login or spend a request.
async function executable(binary) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === 'win32' ? binary + '.exe' : binary);
    try {
      await fs.promises.access(file, fs.constants.X_OK);
      if ((await fs.promises.stat(file)).isFile()) return file;
    } catch { /* try the next PATH entry */ }
  }
  throw failure('EUNREACHABLE', `Install ${binary} on the mouaif server and make it executable on the server’s PATH.`);
}

function buildRequest(model, messages) {
  const { provider, id } = model;
  if (model.borrowed || !Object.hasOwn(clients, provider)) throw failure('ECLILOCAL', 'CLI providers are local only.');
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/+\[\]-]{0,199}$/.test(id)) {
    throw failure('EBADMODEL', 'Choose default or a valid CLI model ID.');
  }
  const args = [...clients[provider].args];
  if (id !== 'default') args.push('--model', id);
  if (provider === 'codex-cli') args.push('-');
  const turns = messages.map(({ role, content }) => {
    const parts = Array.isArray(content) ? content : [{ type: 'text', text: content }];
    if (parts.some(p => p?.type !== 'text' || typeof p.text !== 'string')) {
      throw failure('EBADINPUT', 'CLI providers support text only. Choose a different provider for attachments.');
    }
    return { role, text: parts.map(p => p.text).join('\n') };
  });
  // Avoid CLI slash commands and @file expansion, including in history. JSON
  // quoting separates user-supplied role labels from the actual message roles.
  const prompt = 'Continue this conversation. Reply to the latest user in plain text or Markdown. No tools are available.\n'
    + JSON.stringify(turns).replaceAll('@', '\\u0040');
  if (Buffer.byteLength(prompt) > 8 * 1024 * 1024) throw failure('ETOOLARGE', 'CLI prompt exceeds 8 MiB. Shorten the chat.');
  return { provider, args, prompt };
}

function environment(client, cwd) {
  // Keep the OS user's normal login and keychain. Do not copy unrelated
  // server secrets, API keys, auto-approval flags or Node preload options.
  const env = { PWD: cwd, NO_COLOR: '1' };
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP',
    'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', ...client.env]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

async function prepare(provider, file, options, signal) {
  if (provider === 'gemini-cli') {
    // Gemini reads cached login from HOME but tool registration is controlled
    // by workspace settings. Trust only this new private directory.
    const dir = path.join(options.cwd, '.gemini');
    await fs.promises.mkdir(dir);
    await fs.promises.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
      tools: { core: [], discoveryCommand: '', callCommand: '' }, skills: { enabled: false },
      hooksConfig: { enabled: false }, mcp: { serverCommand: '' }, advanced: { ignoreLocalEnv: true }
    }));
    options.env.GEMINI_CLI_TRUST_WORKSPACE = 'true';
  }
  if (provider === 'copilot-cli') {
    // Older builds interpret an empty tool allowlist as ALL tools.
    const { stdout } = await promisify(execFile)(file, ['--version'], {
    ...options, signal, timeout: 10000, maxBuffer: 16384, killSignal: 'SIGKILL'
    }).catch(error => {
    if (error.name === 'AbortError') throw error;
    throw new Error('Cannot check GitHub Copilot CLI version. Install 1.0.115 or newer.');
    });
    const version = stdout.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
    if (!version || +version[1] < 1 || (+version[1] === 1 && +version[2] === 0 && +version[3] < 115)) {
      throw new Error('Update GitHub Copilot CLI to 1.0.115 or newer for text-only mode.');
    }
  }
}

async function* output({ provider, args, prompt }, signal) {
  const client = clients[provider];
  const file = await executable(client.binary);
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mouaif-ai-'));
  try {
    const options = { cwd, env: environment(client, cwd), windowsHide: true, shell: false };
    await prepare(provider, file, options, signal);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const group = process.platform !== 'win32';
    const child = spawn(file, args, { ...options, detached: group });
    registerLiveChild(child);
    let closed = false;
    let timer;
    let spawnError;
    let stderr = '';
    child.once('error', e => { spawnError = e; });
    const exit = new Promise(resolve => child.once('close', code => {
      closed = true;
      clearTimeout(timer);
      clearLiveChild(child);
      resolve(code);
    }));
    function kill(sig) {
      if (closed || !child.pid) return;
      try { if (group) process.kill(-child.pid, sig); else child.kill(sig); } catch { /* already stopped */ }
    }
    function stop() {
      if (closed || timer) return;
      kill('SIGTERM');
      timer = setTimeout(() => kill('SIGKILL'), 1500);
      child.stdout.destroy();
    }
    signal.addEventListener('abort', stop, { once: true });
    try {
      child.stderr.on('data', chunk => { if (stderr.length < 2048) stderr += chunk.toString().slice(0, 2048); });
      child.stdin.on('error', () => { /* early exit: prefer the CLI error */ });
      child.stdin.end(prompt);
      let bytes = 0;
      for await (const chunk of child.stdout) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) throw new Error('CLI output exceeds 16 MiB.');
        yield chunk;
      }
      const code = await exit;
      if (spawnError) throw spawnError;
      if (code !== 0) {
        // Never forward raw stderr: CLI diagnostics can include secrets.
        const reason = /unknown option|unexpected argument|unrecognized argument/i.test(stderr)
          ? 'Update the CLI to the latest version.' : `Check ${client.binary} sign-in and model access on the server.`;
        throw new Error(`${client.label} exited (${code ?? 'signal'}). ${reason}`);
      }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      await exit;
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    }
  } finally {
    await fs.promises.rm(cwd, { recursive: true, force: true });
  }
}

// Each CLI emits its own JSON lines. Never replay a final assistant snapshot
// after its streamed deltas, or treat a user echo or tool event as a reply.
function createParser(provider) {
  let received = false;
  let finished = false;
  function* parse(_event, line) {
    const row = JSON.parse(line);
    const { type, data, item, event } = row;
    if (type === 'tool_use' || type === 'tool_result' || type === 'tool.execution_start' || data?.toolRequests?.length
    || event?.content_block?.type === 'tool_use' || row.message?.content?.some?.(p => p.type === 'tool_use')
    || ['command_execution', 'file_change', 'mcp_tool_call', 'tool_call'].includes(item?.type)) {
    throw new Error(`${clients[provider].label} reported tool use in a text-only chat. Check the CLI configuration.`);
    }
    let delta;
    let usage;
    let error;
    if (type === 'error' && row.severity !== 'warning') error = row.message || row.error?.message || 'CLI request failed';
    if (provider === 'claude-cli') {
      if (type === 'stream_event' && event?.delta?.type === 'text_delta') delta = event.delta.text;
      if (type === 'assistant' && !received && !row.error) {
        delta = row.message?.content?.filter(p => p.type === 'text').map(p => p.text).join('');
      }
      if (type === 'result') {
        if (row.is_error || row.subtype !== 'success') error = row.result || row.errors?.[0] || 'Claude failed';
        if (!received) delta = row.result;
        usage = row.usage || {};
      }
    } else if (provider === 'codex-cli') {
      if (type === 'item.completed' && item?.type === 'agent_message') delta = item.text;
      if (type === 'turn.failed') error = row.error?.message || 'Codex failed';
      if (type === 'turn.completed') usage = row.usage || {};
    } else if (provider === 'gemini-cli') {
      if (type === 'message' && row.role === 'assistant') delta = row.content;
      if (type === 'result') {
        if (row.status !== 'success') error = row.error?.message || 'Gemini failed';
        usage = row.stats || {};
      }
    } else if (provider === 'copilot-cli') {
      if (type === 'assistant.message_delta') delta = data?.deltaContent;
      if (type === 'assistant.message' && !received) delta = data?.content;
      if (type === 'session.error') error = data?.message || 'Copilot failed';
      if (type === 'result') {
        if (row.exitCode !== 0) error = 'Copilot failed. Check sign-in and model access.';
        usage = row.usage || {};
      }
    }
    if (error) throw new Error(`${clients[provider].label}: ${String(error).slice(0, 1000)}`);
    if (typeof delta === 'string' && delta) {
      received = true;
      yield { name: 'message', data: { delta } };
    }
    if (usage) {
      finished = true;
      const cacheReadTokens = Number(usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? usage.cached ?? usage.cacheReadTokens) || 0;
      const cacheCreationTokens = Number(usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens) || 0;
      const input = Number(usage.input_tokens ?? usage.inputTokens) || 0;
      yield { name: 'done', data: { usage: {
        promptTokens: provider === 'claude-cli' ? input + cacheReadTokens + cacheCreationTokens : input,
        completionTokens: Number(usage.output_tokens ?? usage.outputTokens) || 0,
        reasoningTokens: Number(usage.reasoning_output_tokens) || 0, cacheReadTokens, cacheCreationTokens
      } } };
    }
  }
  parse.finish = () => finished && received ? null : {
    code: 'EUPSTREAM', message: `${clients[provider].label} returned no complete text response. Check CLI version, sign-in and model access.`
  };
  return parse;
}

const endpoints = {};
const builders = {};
const parsers = {};
for (const [provider, client] of Object.entries(clients)) {
  endpoints[provider] = {
    localOnly: true, keyOptional: true, preserveOrder: true, streamFormat: 'ndjson',
    openStream: async (req, signal) => ({ ok: true, body: output(req, signal) }),
    listModels: async () => {
      await executable(client.binary);
      return [{ id: 'default', label: `${client.label} · CLI default`, inputModalities: ['text'], outputModalities: ['text'] }];
    },
    listTranscriptionModels: async () => [], listImageModels: async () => [], listLiveModels: async () => []
  };
  builders[provider] = buildRequest;
  parsers[provider] = (name, line) => createParser(provider)(name, line);
}

module.exports = { endpoints, builders, parsers, createParser };
