'use strict';

// Claude Code's `--permission-prompt-tool stdio` transport. The CLI prints a
// `can_use_tool` request and waits for the answer on standard input. Each one
// becomes a mouaif tool call that needs no approval: `invoke` runs hooks and
// shows the card, and running it means letting the CLI go ahead, then waiting
// for the result the CLI prints.
const { randomUUID } = require('node:crypto');
const { NAME, CLI_TOOL, argsOf } = require('./cli-native-tools.js');

const aborted = () => Object.assign(new Error('aborted'), { code: 'EABORTED' });

function textOf(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map(p => (p?.type === 'text' ? p.text : '')).filter(Boolean).join('\n');
}

function open({ invoke, signal, write }) {
  const lifetime = new AbortController();
  const calls = new Map(); // tool_use_id -> { requestId, abort, settle, done }

  const reply = (requestId, response) => {
    if (!lifetime.signal.aborted) write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  };

  function start({ request_id: requestId, request }) {
    const { tool_name: tool, tool_use_id: toolUseID, input } = request;
    const deny = message => reply(requestId, { behavior: 'deny', message, toolUseID });
    // Without an ID its result could never be matched. Anything but the one
    // tool this option turns on is refused.
    if (tool !== CLI_TOOL || typeof toolUseID !== 'string' || !toolUseID || calls.has(toolUseID)) {
      deny('This tool is not enabled in mouaif.');
      return;
    }
    const cancel = new AbortController();
    const abort = AbortSignal.any([...(signal ? [signal] : []), lifetime.signal, cancel.signal]);
    let allowed = false;
    const entry = { requestId, abort: () => cancel.abort() };
    const run = args => new Promise((resolve, reject) => {
      if (abort.aborted) { reject(aborted()); return; }
      abort.addEventListener('abort', () => reject(aborted()), { once: true });
      entry.settle = resolve;
      allowed = true;
      reply(requestId, { behavior: 'allow', updatedInput: argsOf(args), toolUseID });
    });
    const call = { id: 'cli_' + randomUUID(), name: NAME, arguments: JSON.stringify(argsOf(input)) };
    calls.set(toolUseID, entry);
    entry.done = Promise.resolve().then(() => invoke(call, abort, run))
      .then(({ text }) => { if (!allowed) deny(text); }, () => { if (!allowed) deny('The web search could not be run.'); })
      .finally(() => calls.delete(toolUseID));
  }

  return {
    // True for a row this transport consumed; the parser gets the others.
    // Requests are not awaited: the CLI may ask for several at once, and each
    // result arrives on the same stream.
    async handle(row) {
      if (row?.type === 'control_request' && row.request?.subtype === 'can_use_tool') {
        start(row);
        return true;
      }
      if (row?.type === 'control_cancel_request') {
        for (const entry of calls.values()) if (entry.requestId === row.request_id) entry.abort();
        return true;
      }
      if (row?.type === 'user' && Array.isArray(row.message?.content)) {
        for (const part of row.message.content) {
          const entry = part?.type === 'tool_result' && calls.get(part.tool_use_id);
          if (!entry?.settle) continue;
          const ok = !part.is_error;
          const result = { content: [{ type: 'text', text: textOf(part.content) }], isError: !ok };
          entry.settle({ ok, content: JSON.stringify(result), result });
          // The card is complete before any text that follows it.
          await entry.done;
        }
      }
      return false;
    },
    async close() {
      const pending = [...calls.values()].map(entry => entry.done);
      lifetime.abort();
      await Promise.all(pending);
    }
  };
}

module.exports = { open };
