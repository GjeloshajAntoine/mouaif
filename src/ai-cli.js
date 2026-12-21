'use strict';

// Command-backed AI provider.
//
// A `cli` connection names an executable and its declarative chat models in
// app settings. mouaif starts that executable only when a chat uses one of
// those models: opening Settings, refreshing a catalog, or searching models
// never runs it. The executable receives one JSON request on stdin and writes
// NDJSON events to stdout. There is no shell between the saved argv and the
// child, so quotes and shell metacharacters in arguments stay literal.
//
// This is a local provider with the OpenAI-shaped tool contract. It has no
// transcription/image/realtime slices, account balance, or borrowed
// (shared-project) execution. The ordinary stream loop still owns parsing,
// tool approvals, usage accounting, cancellation and persistence.

const { spawn } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { registerLiveChild, clearLiveChild } = require('./tools/shell.js');

const MAX_COMMAND_LENGTH = 4096;
const MAX_MODELS = 50;
const MAX_MODEL_ID = 200;
const MAX_LABEL = 200;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 5000;

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

// parseCommand(text) -> { file, args }.
//
// A small argv lexer, not a shell: whitespace separates words, single and
// double quotes group them, and backslash escapes the next character outside
// single quotes. It supports the usual `node ./adapter.js --model "local model"`
// form without evaluating `$()`, redirects, pipes, globs or substitutions.
// Empty quotes produce an empty argument; an unfinished quote or trailing
// escape is a configuration error rather than a command with a different
// meaning.
function parseCommand(text) {
  const input = String(text == null ? '' : text);
  if (!input.trim()) throw typed('EBADINPUT', 'Enter the command that provides this model.');
  if (input.length > MAX_COMMAND_LENGTH) throw typed('EBADINPUT', 'Command must be at most ' + MAX_COMMAND_LENGTH + ' characters.');
  if (input.includes('\0')) throw typed('EBADINPUT', 'Command contains a null byte.');
  const words = [];
  let word = '';
  let started = false;
  let quote = '';
  let escaped = false;
  for (const char of input) {
    if (escaped) { word += char; started = true; escaped = false; continue; }
    // Backslash escapes on POSIX. Windows paths keep their separators;
    // quotes still group arguments containing spaces.
    if (char === '\\' && quote !== "'" && process.platform !== 'win32') {
    escaped = true;
    started = true;
    continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
      started = true;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (/\s/.test(char)) {
      if (started) { words.push(word); word = ''; started = false; }
      continue;
    }
    word += char;
    started = true;
  }
  if (escaped) throw typed('EBADINPUT', 'Command ends with an unfinished escape.');
  if (quote) throw typed('EBADINPUT', 'Command has an unclosed quote.');
  if (started) words.push(word);
  if (!words.length || !words[0]) throw typed('EBADINPUT', 'Enter an executable before its arguments.');
  return { file: words[0], args: words.slice(1) };
}

function cleanModel(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw typed('EBADINPUT', 'Model ' + (index + 1) + ' must be an object.');
  }
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  if (!id || id.length > MAX_MODEL_ID || /[\r\n\0]/.test(id)) {
    throw typed('EBADINPUT', 'Each model needs an id of 1–' + MAX_MODEL_ID + ' characters on one line.');
  }
  const out = { id };
  if (row.label !== undefined) {
    if (typeof row.label !== 'string' || row.label.length > MAX_LABEL || /[\r\n\0]/.test(row.label)) {
      throw typed('EBADINPUT', 'Model "' + id + '" needs a label of at most ' + MAX_LABEL + ' characters on one line.');
    }
    if (row.label.trim()) out.label = row.label.trim();
  }
  if (row.contextWindow !== undefined) {
    if (!Number.isSafeInteger(row.contextWindow) || row.contextWindow <= 0) {
      throw typed('EBADINPUT', 'Model "' + id + '" needs a positive whole-number context window.');
    }
    out.contextWindow = row.contextWindow;
  }
  return out;
}

// normalizeModels(value) -> declarative catalog rows. The connection owns
// these rows; project models still select them by id and connection id.
function normalizeModels(value) {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) throw typed('EBADINPUT', 'CLI models must be a list.');
  if (value.length > MAX_MODELS) throw typed('EBADINPUT', 'A CLI connection can declare at most ' + MAX_MODELS + ' models.');
  const models = value.map(cleanModel);
  const ids = new Set();
  for (const model of models) {
    if (ids.has(model.id)) throw typed('EBADINPUT', 'Duplicate CLI model id: ' + model.id);
    ids.add(model.id);
  }
  return models;
}

function normalizeConnection(connection) {
  const out = { ...connection };
  if (out.command !== undefined) {
    if (typeof out.command !== 'string') throw typed('EBADINPUT', 'command must be a string');
    out.command = out.command.trim();
    if (out.command) parseCommand(out.command);
    else delete out.command;
  }
  if (out.models !== undefined) out.models = normalizeModels(out.models);
  return out;
}

function catalogFor(connection) {
  try { return normalizeModels(connection && connection.models); }
  catch { return []; }
}

function buildRequest(model, messages, stream, specs) {
  if (model.borrowed) {
    throw typed('ECLILOCAL', 'CLI providers run only on the computer where they are configured; shared projects cannot borrow them.');
  }
  const command = parseCommand(model.command);
  const body = {
    version: 1,
    model: model.id,
    stream: stream !== false,
    messages,
    ...(model.cwd ? { cwd: model.cwd } : {}),
    ...(Array.isArray(specs) && specs.length ? { tools: specs } : {})
  };
  return { command, body, streamFormat: 'ndjson' };
}

function finiteCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

// parseEvent(_eventName, line) -> normalized stream events.
//
// Accepted output rows:
//   {"type":"message","delta":"text"}       (or {"delta":"text"})
//   {"type":"reasoning","delta":"text"}
//   {"type":"done","usage":{"promptTokens":1,"completionTokens":2}}
//   {"type":"error","code":"E...","message":"..."}
//   {"type":"tool_call","id":"call_1","name":"read_file","arguments":{"path":"a.js"}}
// OpenAI-shaped `choices[0].delta` content/tool-call rows and Ollama-shaped
// `message.content` rows are accepted too, which makes small adapters around
// existing CLIs easy. Tool arguments may be an object or a JSON string.
function* parseEvent(_eventName, line, state) {
  if (!line || !String(line).trim()) return;
  let row;
  try { row = JSON.parse(line); }
  catch { throw typed('EBADCLIJSON', 'CLI provider returned a line that is not valid JSON.'); }
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw typed('EBADCLIJSON', 'CLI provider events must be JSON objects.');
  }
  if (row.error) {
    const detail = typeof row.error === 'object' ? row.error : { message: String(row.error) };
    yield { name: 'error', data: {
      code: typeof detail.code === 'string' && detail.code ? detail.code : 'EUPSTREAM',
      message: typeof detail.message === 'string' && detail.message ? detail.message : 'CLI provider failed.'
    } };
    return;
  }
  const type = typeof row.type === 'string' ? row.type : '';
  if (type === 'error') {
    yield { name: 'error', data: {
      code: typeof row.code === 'string' && row.code ? row.code : 'EUPSTREAM',
      message: typeof row.message === 'string' && row.message ? row.message : 'CLI provider failed.'
    } };
    return;
  }
  if (type === 'done' || row.done === true) {
    if (row.message && typeof row.message.content === 'string' && row.message.content) {
      yield { name: 'message', data: { delta: row.message.content } };
    }
    if (row.message && typeof row.message.thinking === 'string' && row.message.thinking) {
      yield { name: 'reasoning', data: { delta: row.message.thinking } };
    }
    const usage = row.usage && typeof row.usage === 'object' ? row.usage : row;
    yield { name: 'done', data: { usage: {
      promptTokens: finiteCount(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? usage.prompt_eval_count),
      completionTokens: finiteCount(usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? usage.eval_count),
      ...(finiteCount(usage.cacheReadTokens ?? usage.cached_tokens) > 0
        ? { cacheReadTokens: finiteCount(usage.cacheReadTokens ?? usage.cached_tokens) } : {}),
      ...(finiteCount(usage.cacheCreationTokens) > 0 ? { cacheCreationTokens: finiteCount(usage.cacheCreationTokens) } : {}),
      ...(finiteCount(usage.reasoningTokens) > 0 ? { reasoningTokens: finiteCount(usage.reasoningTokens) } : {})
    } } };
    if (typeof row.reason === 'string' && row.reason) yield { name: 'finish', data: { reason: row.reason } };
    return;
  }
  if (type === 'finish') {
    if (typeof row.reason === 'string' && row.reason) yield { name: 'finish', data: { reason: row.reason } };
    return;
  }
  const choiceDelta = Array.isArray(row.choices) && row.choices[0] && row.choices[0].delta;
  const toolCalls = type === 'tool_call' ? [row]
    : Array.isArray(row.tool_calls) ? row.tool_calls
      : choiceDelta && Array.isArray(choiceDelta.tool_calls) ? choiceDelta.tool_calls : [];
  for (let index = 0; index < toolCalls.length; index++) {
    const toolCall = toolCalls[index];
    if (!toolCall || typeof toolCall !== 'object') throw typed('EBADCLIJSON', 'CLI provider tool call must be an object.');
    const fn = toolCall.function && typeof toolCall.function === 'object' ? toolCall.function : toolCall;
    const key = Number.isInteger(toolCall.index) ? toolCall.index : index;
    const previous = state && state.toolCalls instanceof Map ? state.toolCalls.get(key) : null;
    const name = typeof fn.name === 'string' && fn.name ? fn.name : previous && previous.name || '';
    if (!name) throw typed('EBADCLIJSON', 'CLI provider tool call is missing a function name.');
    let args = fn.arguments !== undefined ? fn.arguments : '';
    if (typeof args !== 'string') {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw typed('EBADCLIJSON', 'CLI provider tool call "' + name + '" arguments must be an object.');
    }
    args = JSON.stringify(args);
    }
    const complete = type === 'tool_call' || Array.isArray(row.tool_calls) || !choiceDelta;
    if (complete) {
    try {
      const parsed = args.trim() ? JSON.parse(args) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      args = JSON.stringify(parsed);
    } catch {
      throw typed('EBADCLIJSON', 'CLI provider tool call "' + name + '" has invalid JSON arguments.');
    }
    }
    if (state && state.toolCalls instanceof Map) {
    state.toolCalls.set(key, {
      id: typeof toolCall.id === 'string' ? toolCall.id : previous && previous.id,
      name,
      arguments: complete ? args : (previous && previous.arguments || '') + args
    });
    }
    yield { name: 'tool_call_delta', data: {
    index: key,
    id: typeof toolCall.id === 'string' && toolCall.id ? toolCall.id : previous && previous.id,
    function: { name, arguments: args }
    } };
  }
  const delta = type === 'reasoning' ? row.delta
    : typeof row.delta === 'string' ? row.delta
      : row.message && typeof row.message.content === 'string' ? row.message.content
        : choiceDelta && typeof choiceDelta.content === 'string' ? choiceDelta.content : '';
  if (typeof delta === 'string' && delta) {
    yield { name: type === 'reasoning' ? 'reasoning' : 'message', data: { delta } };
  }
  if (row.message && typeof row.message.thinking === 'string' && row.message.thinking) {
    yield { name: 'reasoning', data: { delta: row.message.thinking } };
  }
  if (choiceDelta && typeof choiceDelta.reasoning_content === 'string' && choiceDelta.reasoning_content) {
    yield { name: 'reasoning', data: { delta: choiceDelta.reasoning_content } };
  }
  const choice = Array.isArray(row.choices) && row.choices[0];
  if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
    yield { name: 'finish', data: { reason: choice.finish_reason } };
  } else if (toolCalls.length) {
    yield { name: 'finish', data: { reason: 'tool_calls' } };
  }
}

function abortError() {
  return Object.assign(new Error('aborted'), { name: 'AbortError', code: 'EABORTED' });
}

// fetchCli(model, req, { signal }) -> fetch()-shaped Response.
//
// The child gets a new process group on POSIX. Abort and output-limit failures
// kill the whole group, so an adapter cannot leave its own children running.
// stdout becomes a Web ReadableStream; stderr is bounded and used only when
// the process cannot provide a usable response.
async function fetchCli(model, req, { signal } = {}) {
  if (signal && signal.aborted) throw abortError();
  const input = Buffer.from(JSON.stringify(req.body));
  const child = spawn(req.command.file, req.command.args, {
    cwd: model.cwd && typeof model.cwd === 'string' ? model.cwd : undefined,
    env: { ...process.env, MOUAIF_PROVIDER: 'cli', MOUAIF_MODEL_ID: String(model.id || '') },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32'
  });
  registerLiveChild(child);

  let stderr = '';
  let stderrBytes = 0;
  let outputBytes = 0;
  let failure = null;
  let killTimer = null;
  let stdoutEnded = false;
  let childClosed = false;
  let exitCode = null;
  let exitSignal = null;
  let cleanedUp = false;
  const killTree = (signalName) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signalName);
      else child.kill(signalName);
    } catch { /* already gone */ }
  };
  const stop = (error) => {
    if (cleanedUp) return;
    if (!failure) failure = error;
    output.destroy(failure);
    killTree('SIGTERM');
    if (!killTimer) {
      killTimer = setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS);
      if (killTimer.unref) killTimer.unref();
    }
  };
  const onAbort = () => stop(abortError());
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  child.stderr.on('data', (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes <= MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
  });

  // Split stdout into NDJSON lines with normal stream backpressure. Every
  // emitted line ends in LF, including a final unterminated line, so the
  // existing NDJSON reader never has to guess at a record boundary.
  let pending = Buffer.alloc(0);
  const output = new Transform({
    transform(chunk, _encoding, callback) {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        const error = typed('ETOOLARGE', 'CLI provider output exceeded ' + (MAX_OUTPUT_BYTES / 1024 / 1024) + ' MiB.');
        stop(error);
        callback(error);
        return;
      }
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let newline;
      while ((newline = pending.indexOf(0x0a)) !== -1) {
        if (newline > MAX_LINE_BYTES) {
          const error = typed('ETOOLARGE', 'CLI provider event exceeded ' + (MAX_LINE_BYTES / 1024) + ' KiB.');
          stop(error);
          callback(error);
          return;
        }
        this.push(pending.subarray(0, newline + 1));
        pending = pending.subarray(newline + 1);
      }
      if (pending.length > MAX_LINE_BYTES) {
        const error = typed('ETOOLARGE', 'CLI provider event exceeded ' + (MAX_LINE_BYTES / 1024) + ' KiB.');
        stop(error);
        callback(error);
        return;
      }
      callback();
    },
    flush(callback) {
      if (pending.length > MAX_LINE_BYTES) {
        const error = typed('ETOOLARGE', 'CLI provider event exceeded ' + (MAX_LINE_BYTES / 1024) + ' KiB.');
        stop(error);
        callback(error);
        return;
      }
      if (pending.length) this.push(Buffer.concat([pending, Buffer.from('\n')]));
      pending = Buffer.alloc(0);
      callback();
    }
  });
  output.on('error', (error) => { if (!failure) failure = error; });
  child.stdout.on('data', (chunk) => {
    if (!output.write(chunk)) child.stdout.pause();
  });
  output.on('drain', () => child.stdout.resume());
  child.stdout.on('error', (error) => stop(error));

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearLiveChild(child);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (killTimer) clearTimeout(killTimer);
  };
  // The process close, not stdout EOF, is the terminal boundary. stdout can
  // end first; flushing then would hide a nonzero exit and its stderr.
  const finish = () => {
    if (!stdoutEnded || !childClosed || cleanedUp) return;
    cleanup();
    if (failure) { output.destroy(failure); return; }
    if (exitCode !== 0 || exitSignal) {
      const detail = stderr.trim().slice(0, 2000);
      output.destroy(typed('EUPSTREAM', 'CLI provider exited with ' + (exitSignal || 'code ' + exitCode) + (detail ? ': ' + detail : '.')));
      return;
    }
    output.end();
  };
  child.stdout.on('end', () => { stdoutEnded = true; finish(); });
  child.once('error', (error) => {
    if (!failure) failure = typed('EUNREACHABLE', 'Could not start CLI provider: ' + error.message);
    childClosed = true;
    stdoutEnded = true;
    finish();
  });
  child.once('close', (code, signalName) => {
    childClosed = true;
    exitCode = code;
    exitSignal = signalName;
    // A spawn error can prevent stdout from ever opening.
    if (!child.stdout) stdoutEnded = true;
    finish();
  });

  child.stdin.on('error', () => { /* close/error reports the useful failure */ });
  child.stdin.end(input);

  // A Response-like head is returned immediately; process start and protocol
  // failures travel through body reads into the existing stream error mapper.
  const body = Readable.toWeb(output);
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body,
    // The shared reader calls this after EOF and on parser errors: Node's
    // async iterator does not invoke an overridden web-stream cancel method.
    cancel: (reason) => {
      stop(reason instanceof Error ? reason : abortError());
      return body.cancel(reason).catch(() => {});
    },
    text: async () => new Response(body).text(),
    json: async () => new Response(body).json()
  };
}

module.exports = {
  MAX_COMMAND_LENGTH,
  MAX_MODELS,
  MAX_LINE_BYTES,
  MAX_OUTPUT_BYTES,
  parseCommand,
  normalizeModels,
  normalizeConnection,
  catalogFor,
  buildRequest,
  parseEvent,
  createParser() {
    const state = { toolCalls: new Map() };
    function* parse(eventName, line) {
      yield* parseEvent(eventName, line, state);
    }
    parse.finish = () => null;
    return parse;
  },
  fetchCli
};
