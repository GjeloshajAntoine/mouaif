'use strict';

// Streaming core for the AI client.
//
// Owns the multi-turn tool loop (streamChat), the single tool-call
// runner (runSingleToolCall), and the byte-stream helpers shared with
// the provider parsers (readSSE / parseSSEFrame / readNDJSON).
// Provider definitions, request builders and event parsers live in
// src/ai-endpoints.js; the public facade is src/ai.js.

const { providerFor, requireApiKey, fetchWithAuth, createParser, parseMiniMaxTextToolCalls, isOpenRouterAnthropicModel } = require('./ai-endpoints.js');
const { isDeepStrictEqual } = require('node:util');
const { supportsOpenAIToolLoop, isOpenAIShaped } = require('./providerShapes.js');
const { projectModelRecord, firstStringValue: firstStringArgument } = require('./util.js');
const toolFeedback = require('./toolFeedback.js');
const usageMetrics = require('./usage.js');
const toolOverridesMod = require('./toolOverrides.js');
const skipNotification = require('./tools/skipNotification.js');
const hooksMod = require('./hooks.js');
const { withHookContext } = require('./messages.js');
const { rawImageBlocks, toolResultImageParts, toolImageMessage } = require('./replayWire.js');

// ---- Streaming core ----------------------------------------------------

// Walks an SSE byte stream and yields {eventName, data} pairs.
// `stream` is a ReadableStream<Uint8Array> from fetch().
// `onChunk` runs for every raw chunk read, before any frame is parsed:
// the idle watchdog uses it, so SSE comment lines (gateway keep-alives
// such as OpenRouter's ": OPENROUTER PROCESSING") count as signs of life
// even though they never become events.
async function* readSSE(stream, onChunk) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  // SSE frames are separated by a blank line. The spec allows LF, CRLF,
  // and bare CR as line endings, and all three occur in the wild: Azure
  // OpenAI, Ollama's OpenAI-compatible mode, and many gateways emit CRLF,
  // and an old-style proxy can emit CR-only. Splitting on `\n\n` alone
  // would glue such frames into one giant frame with literal `\r` inside
  // the JSON, so every chunk would fail JSON.parse and stream as
  // `passthrough` (no visible text).
  //
  // CRLF must stay atomic: `(?:\r\n|\r|\n){2}` can backtrack and read the
  // CR and LF of one CRLF as two line endings, splitting a frame at every
  // CRLF. The negative lookahead makes a bare CR win only when it is not
  // followed by LF. A match ending in CR at the current buffer boundary is
  // ambiguous until the next chunk arrives, so leave it buffered; at EOF it
  // is a complete bare-CR line ending and the normalized tail is flushed.
  const FRAME_SEP = /(?:\r\n|\r(?!\n)|\n){2}/;
  const normalizeLineEndings = (text) => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for await (const chunk of stream) {
    if (onChunk) onChunk();
    buf += decoder.decode(chunk, { stream: true });
    let match;
    while ((match = FRAME_SEP.exec(buf)) !== null) {
      if (match.index + match[0].length === buf.length && buf.endsWith('\r')) break;
      const frame = normalizeLineEndings(buf.slice(0, match.index));
      // Consume exactly the separator that matched (2-4 chars), including
      // mixed forms such as "\n\r\n"; never rematch a fixed-width slice.
      buf = buf.slice(match.index + match[0].length);
      const ev = parseSSEFrame(frame);
      if (ev) yield ev;
    }
  }
  // Tail without trailing blank line.
  if (buf.trim()) {
    const ev = parseSSEFrame(normalizeLineEndings(buf));
    if (ev) yield ev;
  }
}

function parseSSEFrame(frame) {
  let eventName = 'message';
  const dataLines = [];
  for (const line of frame.split('\n')) {
    if (!line) continue;
    if (line.startsWith(':')) continue; // comment / heartbeat
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  }
  // No data lines -> comment-only / heartbeat / empty frame; skip.
  if (!dataLines.length) return null;
  return { eventName, data: dataLines.join('\n') };
}

// Walks an NDJSON byte stream and yields one parsed object per line.
async function* readNDJSON(stream, onChunk, strict = false) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  for await (const chunk of stream) {
    if (onChunk) onChunk();
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try { yield JSON.parse(line); }
      catch { if (strict) throw new Error('Invalid CLI response. Update the CLI and check its sign-in.'); }
    }
  }
  if (buf.trim()) {
    try { yield JSON.parse(buf); } catch { if (strict) throw new Error('Incomplete CLI response.'); }
  }
}

// ---- Single tool-call runner ---------------------------------------------
// Executes one tool call through the full native pipeline — circuit
// breaker, authorization gate, dispatch — emitting tool_call/tool_result
// events and appending the `tool` message to `cx.convo` (when provided).
// Shared by the streamChat tool loop and by POST /api/tools/subagent
// (direct @agent dispatch from the composer).
//
// cx = {
//   opts, onEvent, convo,               // streamChat closure (convo optional)
//   toolSpecs, promptProfilesMod, discoveredToolNames,
//   modelContentForTool,                // (name, exec) -> string
//   dispatchTool, firstStringArgument, toolResultImageParts, // helpers
//   getLastToolCallKey/setLastToolCallKey,
//   getRepeatedToolCallCount/setRepeatedToolCallCount, REPEATED_TOOL_CALL_LIMIT
// }
// The tools the server answers WITHOUT an approval card, because there is
// nothing for the user to approve: `report_progress` is a UI update and
// `list_features` is read-only metadata. A tool that is dispatched here
// wrongly never gets its `off` gate or its approval card, so
// scripts/test-tool-groups.mjs pins the set exactly: nothing else may be
// dispatched here. Both are read-only, and both still honor `off`.
const NO_PROMPT_TOOLS = new Set(['report_progress', 'list_features']);
// Tools that fire no hooks (src/hooks.js): the no-card tools above, skill
// activation and the quiet-finish marker have nothing to approve or police.
const HOOKLESS_TOOLS = new Set([...NO_PROMPT_TOOLS, 'activate_skill', skipNotification.NAME]);

// The context a hook process runs in: the chat's working folder as cwd.
// Resolved on first use: most tool calls run no hook, and this reads the chat.
function hookContextFor(opts) {
  let cwd;
  let resolved = false;
  return {
    projectDir: opts && opts.projectDir,
    chatId: opts && opts.chatId,
    get cwd() {
      if (!resolved) {
        resolved = true;
        cwd = opts && opts.projectDir;
        try { cwd = require('./chatWorkingFolder.js').resolveForCall(opts.projectDir, opts.chatId, opts.workspaceChatId); }
        catch { /* project folder */ }
      }
      return cwd;
    },
    nested: !!(opts && opts.nestedSubagent),
    signal: opts && opts.signal
  };
}

function hooksMeta(notes, context) {
  if (!notes.length && !context) return undefined;
  const meta = {};
  if (notes.length) meta.notes = notes;
  if (context) meta.context = context;
  return meta;
}

async function runSingleToolCall(c, cx) {
  const { opts, onEvent, convo, toolSpecs, visibleToolSpecs, promptProfilesMod, discoveredToolNames, modelContentForTool } = cx;
  // Direct REST calls need the same dispatcher closure and advertised tool
  // surface as model calls; the single-call path makes no parent request.
  if (typeof cx.dispatchTool !== 'function') {
    const out = await streamChat(Object.assign({}, opts, {
    messages: [{ role: 'user', content: '' }], onEvent, singleToolCall: c
    }));
    if (out && out.exec) return out;
    const result = { error: out && out.error || { code: 'ESUBAGENT', message: 'Tool dispatch failed' } };
    return { exec: { ok: false, result, content: JSON.stringify(result) } };
  }
  const dispatchTool = cx.dispatchTool;
  const firstStringArgument = cx.firstStringArgument;
  const toolResultImageParts = cx.toolResultImageParts;
  let args = {};
  if (c.arguments) {
    try { args = JSON.parse(c.arguments); }
    catch { args = { __raw: c.arguments }; }
  }
  if (cx.toolOverrides) args = toolOverridesMod.restoreArgs(c.name, args, cx.toolOverrides);
  let exec;
  let callEmitted = false;
  // Reject forged parent controls before creating a nested approval wait.
  // Group members may still call subagent_send to message teammates in their own group.
  if (opts?.nestedSubagent && (c.name === 'subagent' || (require('./tools/subagent-orchestration.js').PARENT_TOOLS.includes(c.name) && !(c.name === 'subagent_send' && opts.orchestrationScope?.owner?.groupId))) && !opts.orchestrationScope?.owner) {
    const result = { error: { code: 'EPARENT_ONLY', message: 'only the delegating parent can control runs' } };
    onEvent('tool_call', { id: c.id || null, name: c.name, args });
    onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result });
    if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: JSON.stringify(result) });
    return { exec: { ok: false, result, content: JSON.stringify(result) }, imageParts: [] };
  }
  // Reject scope escapes/self/ancestor targets before creating approvals.
  if (opts?.orchestrationScope && require('./tools/subagent-orchestration.js').PARENT_TOOLS.includes(c.name)) {
    try { opts.orchestrationScope.validateControl(c.name, args, opts.orchestrationAuthor); }
    catch (e) {
      const result = { error: { code: e.code || 'EPARENT_ONLY', message: e.message } };
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result });
      if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: JSON.stringify(result) });
      return { exec: { ok: false, result, content: JSON.stringify(result) }, imageParts: [] };
    }
  }
  // A recurring task's run asking to finish without a notification
  // (src/tools/skipNotification.js). It belongs to the turn, so it skips the
  // chat's tool filter, and it has no approval card: a card would notify.
  if (c.name === skipNotification.NAME && opts?.scheduledRun && !opts?.nestedSubagent) {
    const exec = skipNotification.run(args);
    onEvent('tool_call', { id: c.id || null, name: c.name, args });
    onEvent('tool_result', { id: c.id || null, name: c.name, ok: true, result: exec.result });
    if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: exec.content });
    return { exec, imageParts: [] };
  }
  // Enforce the advertised tool surface against forged calls before approval
  // or side effects. A tool unchecked in the chat's tool filter (or outside a
  // subagent's inherited allowlist) is not advertised and may not execute.
  // Direct composer invocations (`opts.singleToolCall`) and `activate_skill`
  // (which is governed by the Skills switches rather than the tool allowlist)
  // bypass the tool filter. So does a tool the CLI provider runs itself
  // (`opts.runNative`): its model option is what turns it on.
  if (!opts?.singleToolCall && !opts?.runNative && c.name !== 'activate_skill') {
    if (opts?.nestedSubagent && ((Array.isArray(opts.enabledTools) && !toolListed(opts.enabledTools, c.name)) || inheritedOff(opts, c.name))) {
      const result = { error: { code: 'ETOOL_DISABLED', message: 'tool is outside the inherited child surface' } };
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result });
      if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: JSON.stringify(result) });
      return { exec: { ok: false, result, content: JSON.stringify(result) }, imageParts: [] };
    }
    if (!opts?.nestedSubagent && Array.isArray(opts?.enabledTools)
      && !(promptProfilesMod && c.name === promptProfilesMod.DISCOVER_TOOL_NAME)
      && !toolListed(opts.enabledTools, c.name)) {
      const result = { ok: false, code: 'ETOOL_DISABLED', reason: 'tool is disabled for this chat' };
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result });
      if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: JSON.stringify(result) });
      return { exec: { ok: false, result, content: JSON.stringify(result) }, imageParts: [] };
    }
  }
  // Hooks (src/hooks.js, docs/features/hooks.md). `tool.before` runs after the
  // forged-call and tool-surface checks above and before the circuit breaker
  // and the approval gate. A hook can block the call, force the approval card
  // or rewrite the arguments; the gate then judges the rewritten call.
  const hookNotes = [];
  let hookContext = '';
  // tool.after `redact` rules: applied to what the model sees, never to the
  // stored result or the card (src/hooks.js redactForModel).
  let hookRedact = null;
  let hookAsk = null;
  const hooksApply = !opts?.hooksDisabled && !HOOKLESS_TOOLS.has(c.name)
    && !(promptProfilesMod && c.name === promptProfilesMod.DISCOVER_TOOL_NAME);
  const hookCtx = hooksApply ? hookContextFor(opts) : null;
  if (hooksApply) {
    let before;
    try {
      before = await hooksMod.runHooks('tool.before', { tool: c.name, args, callId: c.id || null, origin: opts && opts.hookOrigin }, hookCtx);
    } catch (e) {
      before = { decision: 'continue', notes: [{ hook: '?', event: 'tool.before', decision: 'error', error: e.message }] };
    }
    hookNotes.push(...before.notes);
    if (before.context) hookContext = before.context;
    let blockReason = before.decision === 'block' ? before.reason : null;
    if (before.args) {
      args = before.args;
      // Rewritten arguments face the same orchestration checks as the original.
      if (opts?.orchestrationScope && require('./tools/subagent-orchestration.js').PARENT_TOOLS.includes(c.name)) {
        try { opts.orchestrationScope.validateControl(c.name, args, opts.orchestrationAuthor); }
        catch (e) { blockReason = blockReason || ('Arguments changed by a hook were rejected: ' + e.message); }
      }
    }
    if (blockReason) {
      const result = { ok: false, code: 'EHOOK_BLOCKED', reason: blockReason, hook: before.by || null };
      const blocked = { ok: false, result, content: JSON.stringify(result) };
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result, hooks: hooksMeta(hookNotes, '') });
      if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: modelContentForTool(c.name, blocked) });
      return { exec: blocked, imageParts: [] };
    }
    if (before.decision === 'ask') hookAsk = { reason: before.reason, hook: before.by || null };
  }
  // Shared project (src/share-gate.js): a request forwarded from another
  // mouaif may not run what its share does not allow, whatever the project's
  // own tool settings say.
  {
    const denied = require('./share-gate.js').toolDenied(c.name, args);
    if (denied) {
      const result = { ok: false, code: 'ETOOL_DISABLED', reason: denied };
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result });
      if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name: c.name, content: JSON.stringify(result) });
      return { exec: { ok: false, result, content: JSON.stringify(result) }, imageParts: [] };
    }
  }
  // Captured when the authorization gate resolves a prompt for an
  // `ask_user` call. The runner reads it to fold the user's
  // structured answer into the `tool` message it returns.
  let callOptsAnswerPayload = null;
  // Captured when the authorization gate resolves a prompt for a
  // `subagent` call whose card carried a user-picked model. The
  // payload is { modelOverride: { providerId, modelId } }; the
  // subagent dispatcher resolves it to a hydrated model so the
  // delegated run executes on the chosen model for this call only.
  let callOptsModelOverride = null;
  // Captured from the same authorization payload: a per-run thinking
  // level the user picked on the approval card (this call only).
  let callOptsThinkingLevel = null;
  // Captured from the same payload for `hook_create`: the scope the user
  // picked on the card ('chat' or 'app'); the runner can only lower the
  // model's request with it (src/tools/hooks.js).
  let callOptsHookScope = null;
  // Set when this call asked for access to the user's terminal and the user
  // allowed it: { level: 'read' | 'write', history } (src/tools/cliSession.js).
  let callOptsCliGrant = null;
  const pushToolMessage = (name, content) => {
    if (convo) convo.push({ role: 'tool', tool_call_id: c.id || undefined, name, content });
  };
  // Refuse the fourth identical call, but give the model a chance to
  // recover. Keep the refusal stable so repeated refusals also trip the
  // turn-level guard instead of looking like a different result each time.
  const callKey = c.name + '\n' + (c.arguments || '');
  const polling = POLL_TOOLS.has(c.name) && !args.message;
  if (!polling && callKey === cx.getLastToolCallKey()) {
    cx.setRepeatedToolCallCount(cx.getRepeatedToolCallCount() + 1);
  } else {
    cx.setLastToolCallKey(callKey);
    cx.setRepeatedToolCallCount(0);
  }
  const loopLimit = typeof cx.REPEATED_TOOL_CALL_LIMIT === 'number' ? cx.REPEATED_TOOL_CALL_LIMIT : 3;
  if (cx.getRepeatedToolCallCount() >= loopLimit) {
    const r = {
      error: {
        code: 'ELOOP',
        message: 'Repeated ' + c.name + ' call with identical arguments refused. Do not retry it — change the arguments or answer the user in plain text.'
      }
    };
    exec = { ok: false, content: JSON.stringify(r), result: r };
    onEvent('tool_call', { id: c.id || null, name: c.name, args });
    callEmitted = true;
    onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result: exec.result });
    pushToolMessage(c.name, modelContentForTool(c.name, exec));
    return { exec, imageParts: [] };
  }
  try {
    // The tools the server answers WITHOUT an approval card: a UI progress
    // update and read-only feature metadata. Their `off` visibility gate
    // still applies — `list_features` is a leaf of the `mouaif` family, so
    // its `off` resolves through the family gate or its own override.
    const agentMode = opts?.nestedSubagent ? opts.agentToolModes?.[c.name] : undefined;
    if (NO_PROMPT_TOOLS.has(c.name) && agentMode !== 'ask') {
      try {
        const authGate = require('./tools/authorization.js');
        const cfg = authGate.effectiveConfig(opts && opts.projectDir, c.name, opts && opts.chatId);
        if (cfg && cfg.mode === 'off') {
          exec = { ok: false, content: JSON.stringify({ ok: false, code: 'ETOOL_DISABLED', reason: 'tool is disabled' }), result: { ok: false, code: 'ETOOL_DISABLED', reason: 'tool is disabled' } };
        }
      } catch { /* unreadable authorization state: keep compatibility path */ }
      // Emit the running card before dispatch so the tool's own live event
      // (a progress_update) can attach to the same call id.
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      callEmitted = true;
      if (!exec) exec = await dispatchTool(c.name, args, Object.assign({}, opts, { callId: c.id || null }));
    } else if (opts?.runNative) {
      // Turning the model option on is the permission: no card. A hook that
      // wants one cannot get it here, so the call is refused.
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      callEmitted = true;
      if (hookAsk) {
        const result = { ok: false, code: 'EHOOK_BLOCKED', reason: 'The hook asks for approval, which this tool does not support.', hook: hookAsk.hook };
        exec = { ok: false, content: JSON.stringify(result), result };
      } else exec = await dispatchTool(c.name, args, opts);
    } else if (c.name === 'activate_skill') {
      // Activation is a read-only lookup constrained to the enum of enabled,
      // project-contained skills, so it does not require a separate approval.
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      callEmitted = true;
      exec = await dispatchTool(c.name, args, Object.assign({}, opts, { callId: c.id || null }));
    } else if (promptProfilesMod && c.name === promptProfilesMod.DISCOVER_TOOL_NAME) {
    const requested = args && (args.toolName || args.name || args.tool);
    const spec = (visibleToolSpecs || toolSpecs || []).find(s => s && s.function && s.function.name === requested);
      if (!spec) {
        exec = {
          ok: false,
          content: JSON.stringify({ error: { code: 'EUNKNOWN_TOOL', message: 'Unknown tool: ' + requested } }),
          result: { error: { code: 'EUNKNOWN_TOOL', message: 'Unknown tool: ' + requested } }
        };
      } else {
        if (discoveredToolNames) discoveredToolNames.add(requested);
        const fn = spec.function || {};
        exec = {
          ok: true,
          content: JSON.stringify({ name: fn.name, description: fn.description, parameters: fn.parameters }),
          result: { name: fn.name, description: fn.description, parameters: fn.parameters }
        };
      }
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      callEmitted = true;
    } else {
      const authGate = require('./tools/authorization.js');
      // The summary shown on the "Authorization required" card and
      // matched against the file-tool allowlist needs the right
      // argument per tool family. For shell it's the command; for
      // the file tools it's the path (with the optional query /
      // content as a hint, when relevant).
      let summary;
      let workingFolderDestination;
      if (c.name === 'shell') summary = (args && args.cmd) || '';
      else if (c.name === 'subagent') summary = (args && args.task) || '';
      else if (c.name === 'group_cli') {
      // One line per command so the approval card shows the whole batch,
      // not just its first entry — the user is approving every command.
      const commands = args && Array.isArray(args.commands) ? args.commands : [];
      summary = commands.map((entry, index) => {
      const cmd = entry && (typeof entry.cmd === 'string' ? entry.cmd : entry.command);
      const background = args.async === true || entry && entry.async === true;
      return (index + 1) + '. ' + (typeof cmd === 'string' && cmd.trim() ? cmd.trim() : '(missing cmd)')
        + (background ? '  [background]' : '');
      }).join('\n');
      }
      else if (c.name === 'change_working_folder') {
      const prepared = require('./chatWorkingFolder.js').prepareChange(opts.projectDir, opts.chatId, args, opts.workspaceChatId);
      summary = prepared.summary;
      workingFolderDestination = prepared.destination;
      }
      else if (c.name === 'webpreview') {
      // Show the URL the model wants to open so the user can tell
      // at a glance which site it'll preview — beats the generic
      // first-arg fallback because every webpreview call has a
      // `url` argument anyway.
      summary = (args && args.url) || '';
      }
      else if (c.name === 'subagent_group_create') {
      const members = Array.isArray(args && args.members) ? args.members.map((m) => m && m.memberId).filter(Boolean).join(', ') : '';
      summary = [args && args.name, args && args.objective, members ? 'members: ' + members : ''].filter(Boolean).join(' — ');
      }
      else if (c.name === 'subagent_group_update') {
      summary = [args && args.action, args && args.name, args && args.contract].filter(Boolean).join(': ');
      }
      else if (c.name === 'subagent_publish') {
      summary = [args && args.name, args && args.summary].filter(Boolean).join(': ');
      }
      else if (c.name === 'subagent_decision') {
      summary = [args && args.name, args && args.proposal].filter(Boolean).join(': ');
      }
      else if (c.name === 'subagent_conflict') {
      summary = [args && args.name, args && args.summary].filter(Boolean).join(': ');
      }
      else if (c.name === 'subagent_send') {
      summary = [args && args.callId, args && args.message].filter(Boolean).join(': ');
      }
      else if (c.name === 'subagent_read') {
      summary = (args && args.name) || 'all shared notes';
      }
      else if (c.name === 'schedule_wake') {
      summary = [args && (args.in ? 'in ' + args.in : args.at ? 'at ' + args.at : ''), args && args.every ? 'every ' + args.every : '', args && args.time ? 'daily at ' + args.time : '', args && args.message].filter(Boolean).join(' \u2014 ');
      }
      else if (c.name === 'schedule_cancel') {
      summary = (args && args.id) || '';
      }
      else if (c.name === 'schedule_list') {
      summary = 'pending wake-ups';
      }
      else if (c.name === 'webhook_create') {
      summary = [args && args.method ? String(args.method).toUpperCase() : 'POST', args && args.prompt].filter(Boolean).join(' \u2014 ');
      }
      else if (c.name === 'webhook_status') {
      summary = 'webhook';
      }
      else if (c.name === 'webhook_delete') {
      summary = 'webhook';
      }
      else if (c.name === 'subagent_status') {
      summary = (args && args.callId) || 'all workers';
      }
      else if (c.name === 'subagent_group_status') {
      summary = (args && args.groupId) || 'all worker groups';
      }
      else if (authGate.FILE_TOOL_NAMES.has(c.name)) {
      if (c.name === 'group_read' || c.name === 'group_edit') {
      const items = args && args[c.name === 'group_read' ? 'files' : 'edits'];
      summary = Array.isArray(items) ? items.map((item) => item && (item.path || item.file) || '?').join(', ') : '';
      } else {
      summary = (args && (args.path || args.file)) || (args && args.query) || '';
      }
      } else if (String(c.name).startsWith('mcp__')) {
        // MCP allowlists (shared or per-server/per-tool) match
        // against "<composedName> <firstStringArg>" so a pattern
        // can pin either the tool itself (^mcp__fs__read_file$)
        // or the resource it touches (^mcp__fs__read_file src/).
        const first = firstStringArgument(args);
        summary = first ? (c.name + ' ' + first) : c.name;
      } else {
        summary = firstStringArgument(args);
      }
      // update_settings writes to permission keys (tools, mcp, auth state)
      // always reach the user, even when the tool itself is `allow`.
      let forcePrompt = false;
      if (c.name === 'update_settings') {
        const keys = require('./tools/mouaif.js').permissionKeysTouched(args);
        if (keys.length) { forcePrompt = true; summary = 'permission keys: ' + keys.join(', '); }
      }
      if (c.name === 'show_chat_app' || c.name === 'create_mcp_app') {
      // Creating or updating an interactive app in the chat card always prompts
      // the user even when the family or tool is Allow. The request-only draft
      // and agent-to-app message delivery have no file or server side effects.
      // A relink changes only which of this chat's artifacts the app reads, so
      // it follows the tool's ordinary permission.
      forcePrompt = args.request === undefined && args.message === undefined && args.relink === undefined;
      summary = args.request !== undefined
      ? 'Prepare development draft: ' + (args.name || 'On-the-fly app')
      : args.relink !== undefined
      ? 'Change the data an MCP App reads: ' + (args.path || '') + ' ' + JSON.stringify(args.relink).slice(0, 200)
      : args.message !== undefined
      ? 'Send message to MCP App (' + (args.name || 'On-the-fly app') + '): ' + String(args.message).slice(0, 200)
      : (args.path !== undefined && args.source !== undefined
      ? 'Update and reload local MCP App in this chat: '
      : 'Create and open local MCP App in this chat: ') + (args.name || 'On-the-fly app')
      + '\nSource: ' + (args.path || args.filename || '(missing filename)')
      + '\nNo installs, Node execution of app source, MCP server registration or permission changes.';
      }
      // The user's own terminal (cli_read / cli_send): a chat without access
      // gets a forced card asking for it, whatever the tool's permission; a
      // chat with access goes through the permission as usual. No terminal
      // open: answered at once, nothing to ask about.
      let cliAccessRequest = null;
      if (c.name === 'cli_read' || c.name === 'cli_send') {
        const cliAccess = require('./tools/cliSession.js');
        const access = cliAccess.accessCheck(opts && opts.projectDir, opts && opts.chatId, c.name);
        if (access.error) {
          exec = access.error;
          onEvent('tool_call', { id: c.id || null, name: c.name, args });
          callEmitted = true;
          onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result: exec.result });
          pushToolMessage(c.name, modelContentForTool(c.name, exec));
          return { exec, imageParts: [] };
        }
        if (access.request) {
          cliAccessRequest = access.request;
          forcePrompt = true;
          summary = cliAccess.describeRequest(c.name, args, access.request);
        } else {
          summary = c.name === 'cli_send'
            ? 'Type in your terminal: ' + cliAccess.previewInput(args && args.input, !!(args && args.raw))
            : 'Read your terminal output';
        }
      }
      // Exporting an artifact or attachment creates a file in the project:
      // family Allow must not stand in for the file tools' own permission.
      let authImages;
      if (c.name === 'export_artifact') {
        forcePrompt = true;
        if (typeof args?.imageRef === 'string') {
          authImages = require('./chatImages.js').describeChatImages(opts?.projectDir, opts?.chatId, [args.imageRef]);
          summary = 'Write a copy of chat image ' + (authImages[0]?.name || args.imageRef) + ' to ' + args.path;
        } else {
          summary = 'Write a copy of artifact ' + (args && args.name) + ' to ' + (args && args.path);
        }
      }
      // hook_create always reaches the user, even for Allow and session
      // grants: a hook persists and runs code on later turns. A malformed
      // request is answered at once, without a card (src/tools/hooks.js).
      if (c.name === 'hook_create') {
        forcePrompt = true;
        try { summary = require('./tools/hooks.js').describe(args).text; }
        catch (e) {
          const r = { ok: false, code: e.code || 'EBADINPUT', error: { code: e.code || 'EBADINPUT', message: e.message } };
          exec = { ok: false, content: JSON.stringify(r), result: r };
          onEvent('tool_call', { id: c.id || null, name: c.name, args });
          callEmitted = true;
          onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result: exec.result });
          pushToolMessage(c.name, modelContentForTool(c.name, exec));
          return { exec, imageParts: [] };
        }
      }
      // A delegation that shares chat images names them on the approval
      // card (metadata only), so the user sees what leaves the chat.
      if (c.name === 'subagent' && args && Array.isArray(args.images) && args.images.length) {
      try { authImages = require('./chatImages.js').describeChatImages(opts && opts.projectDir, opts && opts.chatId, args.images); }
      catch { authImages = undefined; }
      }
  let subagentModel;
  if (c.name === 'subagent') {
  try {
  const selection = require('./agents.js').subagentModelForCall(
  opts && opts.projectDir, opts && opts.chatId, args && typeof args.agent === 'string' ? args.agent.trim() : '', opts && opts.model, null,
  { nested: !!(opts && opts.nestedSubagent), requested: requestedSubagentModel(args) });
  subagentModel = { providerId: require('./providerConnections.js').connectionIdOf(selection.model), modelId: selection.model.id, source: selection.source };
  } catch (e) { subagentModel = { error: e.message }; }
  }
  if (opts && opts.signal && opts.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'EABORTED' });
      const subagentGrant = subagentGrantScopes(opts);
      const authResult = await authGate.authorize({
      forcePrompt: forcePrompt || !!hookAsk,
      // Saved agent modes override ordinary prompts, not disabled tools or
      // mandatory approvals. Inherit still follows live chat changes.
      agentMode,
      inheritAsk: !!(opts && opts.nestedSubagent),
      grantScopes: subagentGrant.scopes,
      subagent: subagentGrant.subagent,
      signal: opts && opts.signal,
      images: authImages,
      subagentModel,
        projectDir: opts && opts.projectDir,
        chatId: opts && opts.chatId,
        tool: c.name,
        callId: c.id,
        cmd: args && args.cmd,
        shell: args && args.shell,
        path: args && args.path,
        query: args && args.query,
        summary,
        timeoutMs: args && args.timeoutMs,
        args,
        workspaceChatId: opts && opts.workspaceChatId
      });
      // The gate returns the timeout it resolved against the project's
      // `defaultTimeoutMs` / `maxTimeoutMs`. That value — never the raw
      // model-supplied one — is what the runner must use and what the
      // approval card must show: the model cannot raise its own ceiling
      // by asking for a longer timeout.
      const clampedTimeoutMs = Number.isFinite(authResult && authResult.timeoutMs)
        ? authResult.timeoutMs
        : (args && args.timeoutMs);

      // `ask_user` rides a separate UI card (question + options +
      // free-form "extra" textbox). The same authorization gate is
      // reused so the audit log, session grants, and `off` /
      // `allow-always` semantics work the same as for the other
      // tools. The dedicated `ask_user_required` event carries the
      // validated question payload so the chat UI can render the
      // right component without parsing `args` itself.
      let askUserPayload = null;
      if (c.name === 'ask_user') {
        try {
          const askMod = require('./tools/ask.js');
          askUserPayload = askMod.validateArgs(args);
        } catch (e) {
          // The model fed us a bad question (too many options,
          // duplicate value, missing label, ...). Surface the
          // validation error directly as a tool_result so the
          // model can self-correct on the next turn; do NOT block
          // the gate on a user prompt, because the bug is on the
          // model side, not the user side.
          const r = { error: { code: e.code || 'EBADINPUT', message: e.message } };
          exec = { ok: false, content: JSON.stringify(r), result: r };
          onEvent('tool_call', { id: c.id || null, name: c.name, args });
          callEmitted = true;
          onEvent('tool_result', { id: c.id || null, name: c.name, ok: false, result: exec.result });
          pushToolMessage(c.name, modelContentForTool(c.name, exec));
          return { exec, imageParts: [] };
        }
      }

      if (authResult.decision === 'prompt') {
      if (c.name === 'ask_user' && askUserPayload) {
      onEvent('ask_user_required', {
        chatId: opts && opts.chatId,
        callId: c.id,
        tool: c.name,
        question: askUserPayload.question,
        options: askUserPayload.options,
        multiSelect: askUserPayload.multiSelect,
        presets: askUserPayload.presets,
        projectDir: opts && opts.projectDir
      });
      } else {
      // Shell review (docs/features/shell-review.md). Started only when the
      // call actually prompts for approval, so an auto-allowed or
      // allowlisted shell call never pays for a reviewer nobody is asked
      // to read. The request is fired and not awaited; `authorization_required`
      // mounts the card immediately and `shell_review` fills its review
      // section when the answer lands.
      //
      // Only `mode: 'always'` reaches this line (startReview returns null
      // otherwise); nested subagent calls are skipped because their approval
      // card belongs to the parent's subagent card, which has no review
      // section, and a delegated reviewer's own budget is the parent's.
      if ((c.name === 'shell' || c.name === 'group_cli') && !opts.nestedSubagent) {
      try {
      require('./shellReview.js').startReview({
      projectDir: opts && opts.projectDir,
      chatId: opts && opts.chatId,
      callId: c.id,
      cmd: (args && args.cmd) || summary,
      cwd: (() => {
      try { return require('./chatWorkingFolder.js').resolveForCall(opts.projectDir, opts.chatId, opts.workspaceChatId); }
      catch { return opts && opts.projectDir; }
      })(),
      fallbackModel: opts && opts.model,
      signal: opts && opts.signal,
      onEvent
      });
      } catch { /* a reviewer that cannot start never blocks a command */ }
      }
      onEvent('authorization_required', {
        chatId: opts && opts.chatId,
        callId: c.id,
        tool: c.name,
        cmd: args && args.cmd,
        path: args && args.path,
        query: args && args.query,
        summary,
        details: Object.assign(require('./toolApproval.js').buildApprovalDetails({
        tool: c.name, args, projectDir: opts.projectDir, chatId: opts.chatId, workspaceChatId: opts.workspaceChatId
        }), hookNotes.length ? { hooks: { ask: hookAsk, notes: hookNotes } } : {}),
        images: authImages,
        subagentModel,
        subagent: subagentGrant.subagent,
        timeoutMs: clampedTimeoutMs,
        projectDir: opts && opts.projectDir
        });
      }
        // Capture the resolved value (allow, payload, ...) so the
        // `ask_user` runner can read the user's structured answer.
        // For every other tool the payload is undefined and the
        // runner ignores it.
        const authDecision = await authResult.wait;
        // An access card answered without a picker (an older page): grant
        // what the call needed, without earlier output.
        if (cliAccessRequest && !(authDecision && authDecision.payload)) callOptsCliGrant = { level: cliAccessRequest.need, history: false };
        if (authDecision && authDecision.payload) {
          if (c.name === 'ask_user') {
            callOptsAnswerPayload = authDecision.payload;
          } else if (cliAccessRequest) {
            const p = authDecision.payload;
            callOptsCliGrant = { level: p.cliAccess === 'write' || p.cliAccess === 'read' ? p.cliAccess : cliAccessRequest.need, history: p.cliHistory === true };
          } else if (c.name === 'hook_create') {
            if (authDecision.payload.hookScope === 'chat' || authDecision.payload.hookScope === 'app') {
              callOptsHookScope = authDecision.payload.hookScope;
            }
          } else if (c.name === 'subagent') {
            if (authDecision.payload.modelOverride) {
              // The authorization card let the user pick a model for
              // this delegated run. Hand it to the subagent dispatcher,
              // which resolves it to a hydrated model and runs the
              // nested call on it (per-call override, never persisted).
              callOptsModelOverride = authDecision.payload.modelOverride;
            }
            if (typeof authDecision.payload.thinkingLevel === 'string') {
              // Per-run thinking level chosen on the same card.
              callOptsThinkingLevel = authDecision.payload.thinkingLevel;
            }
          }
        }
      }
      if (opts && opts.signal && opts.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'EABORTED' });
      // Only announce a running tool after authorization has completed.
      // Previously the UI showed "tool call — running" while the server
      // was actually blocked waiting for an authorization decision. If the
      // authorization card was missed or the page reloaded, the transcript
      // appeared permanently stuck on a tool call with no messages.
      onEvent('tool_call', { id: c.id || null, name: c.name, args });
      callEmitted = true;
      exec = await dispatchTool(c.name, args, Object.assign({}, opts, { callId: c.id || null, toolTimeoutMs: clampedTimeoutMs, answerPayload: callOptsAnswerPayload, modelOverride: callOptsModelOverride, thinkingLevel: callOptsThinkingLevel, hookScope: callOptsHookScope, cliGrant: callOptsCliGrant, workingFolderDestination }));
    }
  } catch (e) {
    // Denied/disabled/error calls still need a call card immediately
    // before their result so persisted history remains a valid pair.
    if (!callEmitted) onEvent('tool_call', { id: c.id || null, name: c.name, args });
    if (e.code === 'EDENIED') {
      // For `ask_user` we want the runner to produce a
      // `cancelled: true` result so the model can decide what to
      // do next (fall back to a free-form chat, stop, ask a
      // different question, ...). For every other tool a deny
      // stays a plain EDENIED stub.
      if (c.name === 'ask_user') {
        exec = await dispatchTool('ask_user', args, Object.assign({}, opts, { callId: c.id || null, answerPayload: { cancelled: true } }));
      } else {
        exec = { ok: false, content: JSON.stringify({ ok: false, code: 'EDENIED', reason: 'user denied' }), result: { ok: false, code: 'EDENIED', reason: 'user denied' } };
      }
    } else if (e.code === 'ETOOL_DISABLED') {
      exec = { ok: false, content: JSON.stringify({ ok: false, code: 'ETOOL_DISABLED', reason: 'tool is disabled' }), result: { ok: false, code: 'ETOOL_DISABLED', reason: 'tool is disabled' } };
    } else {
      exec = { ok: false, content: JSON.stringify({ ok: false, error: e.message }), result: { ok: false, error: e.message } };
    }
  }

  // A waited-for subagent's `subagent.end` hooks already ran; show them on its
  // card and give the model what they added.
  if (exec && exec.subagentEnd) {
    hookNotes.push(...exec.subagentEnd.notes);
    if (exec.subagentEnd.context) hookContext = hookContext ? hookContext + '\n' + exec.subagentEnd.context : exec.subagentEnd.context;
  }
  // `tool.after`: may add context for the model, never change the result. A
  // background run's result lands later, outside this call, so it has none.
  if (hooksApply && !exec.backgroundPending && !(opts && opts.signal && opts.signal.aborted)) {
    try {
      const after = await hooksMod.runHooks('tool.after', {
        tool: c.name, args, ok: !!exec.ok, result: exec.result, callId: c.id || null, origin: opts && opts.hookOrigin
      }, hookCtx);
      hookNotes.push(...after.notes);
      if (after.redact && after.redact.length) hookRedact = after.redact;
      if (after.context) hookContext = hookContext ? hookContext + '\n' + after.context : after.context;
    } catch (e) {
      hookNotes.push({ hook: '?', event: 'tool.after', decision: 'error', error: e.message });
    }
  }
  let modelContent = modelContentForTool(c.name, exec);
  let redactedFor = null;
  if (hookRedact) {
    const red = await hooksMod.redactForModel(modelContent, hookRedact);
    modelContent = red.content;
    redactedFor = { by: [...new Set(hookRedact.map((r) => r.hook))], withheld: red.withheld };
  }
  const resultHooks = hooksMeta(hookNotes, hookContext);
  // The stored row keeps the original result for the card; the redacted copy
  // rides along so a later turn replays exactly what the model saw.
  if (resultHooks && redactedFor) {
    resultHooks.redacted = redactedFor;
    resultHooks.modelContent = typeof modelContent === 'string' ? modelContent : JSON.stringify(modelContent);
  }
  if (!exec.backgroundPending) onEvent('tool_result', { id: c.id || null, name: c.name, ok: exec.ok, result: exec.result, hooks: resultHooks });

  pushToolMessage(c.name, withHookContext(modelContent, resultHooks));
  // webpreview screenshots are rendered for the user in the preview dock. The
  // model only receives the compact JSON result and can call the tool again to
  // reload the page; it does not receive or inspect the image bytes.
  const imageParts = c.name === 'webpreview' ? [] : toolResultImageParts(exec && exec.result);
  return { exec, imageParts };
}

// ---- OpenAI prompt-cache routing key ----------------------------------
// OpenAI-family endpoints cache prompt prefixes automatically, but they only
// serve a warm cache when consecutive requests of one conversation reach the
// same machine. `prompt_cache_key` is the documented routing hint for that.
//
// The key must be identical for every request of one chat — every tool round
// and every follow-up turn — and different between chats, which makes the
// chat id exactly the right source. A request with no chat (a one-shot
// /api/chat call) returns null, and the builder then omits the field: there
// is no conversation worth keeping warm. The builder decides which providers
// accept the field (see ai-endpoints.js → PROMPT_CACHE_KEY_PROVIDERS).
function promptCacheKeyFor(opts) {
  const chatId = opts && opts.chatId;
  if (!chatId) return null;
  const key = 'mouaif-' + String(chatId);
  // Defensive cap so a hand-set or future id shape can never produce an
  // oversized field. Truncation keeps the prefix, so distinct ids stay
  // distinct.
  return key.length > 64 ? key.slice(0, 64) : key;
}

// reminderFoldsIntoSystemPrefix(model) — would a system-role message added
// mid-turn end up in the prompt's cached prefix? Only OpenAI-shaped
// providers keep system messages where they stand in the conversation;
// Anthropic, Gemini and Codex fold all of them into one system block at the
// head of the request, and OpenRouter does the same when it forwards a Claude
// model. Unknown providers count as folding, the cache-safe answer.
function reminderFoldsIntoSystemPrefix(model) {
  if (!model || !isOpenAIShaped(model.provider)) return true;
  return isOpenRouterAnthropicModel(model);
}

// addReasoningDetails(list, chunks) — join OpenRouter's streamed
// `reasoning_details` into the blocks they are pieces of: text or summary
// pieces of one block follow each other, and its signature comes last.
function addReasoningDetails(list, chunks) {
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    const last = list[list.length - 1];
    const field = chunk.type === 'reasoning.text' ? 'text' : chunk.type === 'reasoning.summary' ? 'summary' : '';
    if (field && last && last.type === chunk.type && last.index === chunk.index) {
      const joined = (last[field] || '') + (chunk[field] || '');
      for (const [key, value] of Object.entries(chunk)) if (value != null) last[key] = value;
      last[field] = joined;
    } else {
      list.push({ ...chunk });
    }
  }
}

const POLL_TOOLS = new Set(['subagent_status', 'subagent_messages', 'subagent_group_status', 'subagent_read']);

// Check only the current turn's completed tool rounds. The other end of a
// share can also run this on the wire history, even with an older host.
// Compare model-visible results, not provider call IDs or token counts.
function toolLoopError(messages) {
  const rounds = [];
  let end = messages.length;
  const copies = 4;
  const maxPeriod = 4;
  while (rounds.length < copies * maxPeriod) {
    let start = end;
    while (start && messages[start - 1]?.role === 'tool') start--;
    const assistant = messages[start - 1];
    const calls = assistant?.tool_calls;
    if (start === end || assistant?.role !== 'assistant' || !Array.isArray(calls) || calls.length !== end - start) break;
    const results = new Map();
    for (let j = start; j < end; j++) results.set(messages[j].tool_call_id, messages[j].content);
    const round = [];
    for (const call of calls) {
      const name = call?.function?.name;
      let content = results.get(call?.id);
      if (!name || typeof content !== 'string') return null;
      // Successful subagent observations have their own polling budget.
      if (POLL_TOOLS.has(name) && !content.startsWith('{"error":') && !content.startsWith('{"ok":false')) return null;
      // Older hosts include a changing retry count in each refusal.
      if (content.startsWith('{"error":{"code":"ELOOP",')) content = 'ELOOP';
      if (name === 'shell') content = content.replace(/"durationMs":\d+/, '"durationMs":0');
      let args = call.function.arguments;
      try { args = JSON.parse(args); } catch { /* compare malformed arguments as sent */ }
      round.push([name, args, content]);
    }
    rounds.push(round);
    end = start - 1;
    // A different result breaks the match; a user message or image ends the scan.
    if (rounds.length % copies === 0) {
      const period = rounds.length / copies;
      if (rounds.every((key, j) => isDeepStrictEqual(key, rounds[j % period]))) {
        return { code: 'ELOOP', message: 'Stopped after the same tool calls returned unchanged results four times. Review the last tool results and try a different approach.' };
      }
    }
  }
  return null;
}

// buildUpstreamRequest(model, messages, specs, requestOpts) — the provider
// request for one turn: the provider's buildRequest, plus the OpenAI tool
// list for the providers that take it in the body. Shared by the local path
// and by the adding mouaif serving a borrowed call (src/share.js), so both
// build exactly the same request.
function buildUpstreamRequest(model, messages, specs, requestOpts, build) {
  const loop = toolLoopError(messages);
  if (loop) throw Object.assign(new Error(loop.message), { code: loop.code });
  if (model.provider !== 'codex' && require('./chatAudio').hasAudio(messages)) {
    throw Object.assign(new Error(require('./chatAudio').unsupported), { code: 'EUNSUPPORTED_AUDIO' });
  }
  const builder = build || providerFor(model).buildRequest;
  if (!builder) throw Object.assign(new Error('No builder for ' + model.provider), { code: 'EUNKNOWN_PROVIDER' });
  // Capability checks also apply after one-run overrides and on borrowed calls.
  const requestModel = require('./model-fields').withRequestCapabilities(model);
  const req = builder(requestModel, messages, true, specs, requestOpts);
  // Which connections carry the OpenAI `/chat/completions` tool contract. The
  // answer lives in src/providerShapes.js so this gate and the
  // history-reconstruction mirror in src/server-handlers-chats.js cannot
  // drift. Codex (Responses) and Anthropic (Messages) are excluded because
  // their own builders convert the specs; Codex receives them as an argument
  // to buildRequest, Anthropic's accumulator is set up in runUpstreamTurn.
  if (supportsOpenAIToolLoop(model.provider) && specs && specs.length && !req.expectsImage) {
    const builderBody = req.body;
    if (builderBody && typeof builderBody === 'object') builderBody.tools = specs;
  }
  return req;
}

// rootSubagentLimits(projectDir) -> { maxDepth }
//
// The delegation budgets of a root turn, read from the resolved settings.
// Writes are validated (src/content/service.js), but a project file can be
// edited by hand, and every streamChat call builds a root scope — the shell
// reviewer and title generation too. So an unreadable or invalid stored value
// never fails the turn: that field runs on its default and one warning per
// distinct bad value is logged.
// agentLimits(projectDir, name) -> the launched agent's own subagent limits
// { maxNesting, maxRuns } (the default subagent's when `name`
// is empty); a field it does not set is undefined. An unknown agent reads as
// unset; the launch reports it later.
function agentLimits(projectDir, name) {
  try {
    const agents = require('./agents.js');
    const agent = name ? agents.get(projectDir, name) : agents.getDefault(projectDir);
    return agent ? { maxNesting: agent.maxNesting, maxRuns: agent.maxRuns } : {};
  } catch { return {}; }
}

// onTheFlyAgent(args) -> { name, instructions } | { error }
//
// A subagent defined in the call itself rather than saved in Settings:
// `name` labels the run (card, status rows, Agents graph) and `instructions`
// replace the default subagent's persona for this run. Neither is stored.
// `instructions` with a saved `agent` is refused: the saved agent already
// brings its persona, and silently dropping either one would run the wrong
// role.
const ON_THE_FLY_NAME_MAX = 64;
// requestedSubagentModel(args) -> { providerId, modelId } | null
//
// The model the calling model asked for in a subagent call. Only shape is
// checked here (strings, trimmed); pairing and resolution happen in
// agents.resolveSubagentModel, and the connection lookup at dispatch.
function requestedSubagentModel(args) {
  if (!args) return null;
  const pick = (v) => (typeof v === 'string' ? v.trim() : '');
  const providerId = pick(args.providerId);
  const modelId = pick(args.modelId);
  return providerId || modelId ? { providerId, modelId } : null;
}

function onTheFlyAgent(args) {
  const bad = (message) => ({ error: { code: 'EBADINPUT', message } });
  const out = { name: '', instructions: '' };
  if (args.name !== undefined) {
    if (typeof args.name !== 'string') return bad('name must be a string');
    out.name = args.name.replace(/\s+/g, ' ').trim();
    if (out.name.length > ON_THE_FLY_NAME_MAX) return bad('name must be at most ' + ON_THE_FLY_NAME_MAX + ' characters');
  }
  if (args.instructions !== undefined) {
    if (typeof args.instructions !== 'string') return bad('instructions must be a string');
    out.instructions = args.instructions.trim();
    const max = require('./agents.js').MAX_BYTES;
    if (Buffer.byteLength(out.instructions, 'utf8') > max) return bad('instructions must be at most ' + max + ' bytes');
    if (out.instructions && typeof args.agent === 'string' && args.agent.trim()) {
      return bad('instructions are for a subagent made on the fly; the saved agent "' + args.agent.trim() + '" already has its own. Omit agent, or omit instructions.');
    }
  }
  return out;
}

// subagentGrantScopes(opts) -> { scopes, subagent }
//
// For a call made inside a subagent: the author ids of its run and every
// ancestor run (own first), which key the approval grants made on a
// subagent's card, plus what the card names. Empty for the main agent.
// inheritedOff(opts, name) -> true when the chat's CURRENT permission for this
// tool is off. A subagent shares its chat's id, so this is the permission the
// main agent sees too; a subagent started before the change follows it.
function inheritedOff(opts, name) {
  if (!opts.projectDir) return false;
  try { return require('./tools/authorization.js').effectiveConfig(opts.projectDir, name, opts.chatId).mode === 'off'; }
  catch { return false; }
}

function subagentGrantScopes(opts) {
  const scopes = [];
  let run = opts && opts.nestedSubagent && opts.orchestrationScope ? opts.orchestrationScope.owner : null;
  const own = run;
  for (; run; run = run.scope && run.scope.owner) if (run.author) scopes.push(run.author);
  return {
    scopes,
    subagent: own ? { callId: own.callId, agent: own.agent || null, name: own.name || null, depth: own.depth || 1 } : undefined
  };
}

const warnedSubagentLimits = new Set();
const NESTED_RETRY_DELAY_MS = 2000;

// isTransientUpstreamFailure(result) -> true for a round that failed before
// any output streamed, with a network error or an HTTP 429 / 5xx.
function isTransientUpstreamFailure(result) {
  if (!result || result.ok || !result.beforeStream || !result.error) return false;
  const { code, status, retryable } = result.error;
  if (typeof retryable === 'boolean') return retryable;
  if (code === 'ENETWORK') return true;
  return code === 'EUPSTREAM' && (status === 429 || status >= 500);
}

function rootSubagentLimits(projectDir) {
  const { resolveLimits, DEFAULT_LIMITS, LIMIT_RANGES } = require('./tools/subagent-limits.js');
  let stored;
  try { stored = require('./settings.js').getResolved(projectDir).subagentLimits; }
  catch { return { ...DEFAULT_LIMITS }; }
  const { limits, invalid } = resolveLimits(stored);
  if (invalid.length) {
    const detail = invalid.map((i) => i.name + ' = ' + JSON.stringify(i.value) + ' (using ' + JSON.stringify(i.fallback) + ')').join(', ');
    const key = (projectDir || '') + '\n' + detail;
    if (!warnedSubagentLimits.has(key)) {
      if (warnedSubagentLimits.size >= 256) warnedSubagentLimits.clear();
      warnedSubagentLimits.add(key);
      console.warn('[mouaif] invalid subagentLimits in the settings of ' + (projectDir || 'the app') + ': ' + detail
        + '. Each limit must be an integer: '
        + Object.keys(LIMIT_RANGES).map((n) => n + ' ' + '≥ ' + LIMIT_RANGES[n].min).join(', ') + '.');
    }
  }
  return limits;
}

async function streamChat(opts) {
  opts = opts || {};
  const orchestration = require('./tools/subagent-orchestration.js');
  if (opts.orchestrationScope) {
    // A nested run reuses its parent's scope; only the root turn owns one.
    return await streamChatInScope(Object.assign({}, opts, { orchestrationScope: opts.orchestrationScope }));
  }
  // A root turn of a real chat runs on the chat's long-lived scope when the
  // caller opted in (the chat stream handler does), so background subagents
  // survive turn end and stay controllable from later turns of the same chat.
  // Every other caller (direct @agent dispatch, /api/ai/chat, the shell
  // reviewer, tests) gets a turn-local scope that is finished below.
  const persistent = !!(opts.persistentScope && opts.projectDir && opts.chatId);
  const scope = persistent
    ? orchestration.persistentScope(opts.projectDir, opts.chatId, rootSubagentLimits(opts.projectDir))
    : new orchestration.Scope(opts.projectDir, opts.chatId, opts.signal, rootSubagentLimits(opts.projectDir));
  if (persistent) scope.observations = 0;
  try {
    return await streamChatInScope(Object.assign({}, opts, { orchestrationScope: scope }));
  } finally {
    // Only a turn-local root is finished here; the chat's persistent scope
    // stays open across turns and is dropped with the chat or on shutdown.
    if (!persistent) await scope.finish();
  }
}

// toolListed(list, name) -> boolean
//
// Whether a per-chat tool allowlist (`chat.tools`, a subagent's inherited
// list) covers a tool. Names match exactly; `mcp__<slug>__*` covers every
// tool of that MCP server, which is what the Tools card and a prompt preset
// store for a server whose tools are not cached yet.
function toolListed(list, name) {
  if (!Array.isArray(list) || typeof name !== 'string') return false;
  if (list.includes(name)) return true;
  if (!name.startsWith('mcp__')) return false;
  const cut = name.indexOf('__', 5);
  return cut > 5 && list.includes(name.slice(0, cut + 2) + '*');
}

// ---- Tool specs advertised to the model ------------------------------
// Three sources feed the `tools` field of the outgoing request:
//   1. The native `shell` tool (src/tools/shell.js), always present.
//   2. The native `report_progress` tool (src/tools/progress.js), always present.
//   3. The native `subagent` tool (src/tools/subagent.js), always present.
//   4. The native `ask_user` tool (src/tools/ask.js), always present.
//      Lets the model pause and ask the user a structured question
//      with a list of options (2+, no cap). The user always has a
//      free-form "extra" textbox alongside their pick, so the answer
//      is never constrained to the offered options. See
//      docs/features/ask-user-tool.md.
//   5. The native file tools (read_file / list_files / search_files /
//      write_file, src/tools/files.js), always present. Authorization
//      decides whether a call prompts, runs, or is rejected. These cover
//      "read this file / find where X is used / patch a small file"
//      loop without requiring an MCP server.
//   6. MCP-discovered tools (decision §18), which use the
//      mcp__<serverSlug>__<toolName> name convention.
// Tool calling and the multi-turn loop are wired for the OpenAI-
// compatible tool shape (openai-compatible + github-copilot + openrouter)
// and for Anthropic's native tool_use shape (buildAnthropicRequest
// converts the specs and the parser emits tool_call_delta for tool_use
// blocks). Other providers stream normally and never see a `tools`
// field, so their happy path is unchanged.
//
// collectToolSpecs(opts) -> { toolSpecs, visibleToolSpecs, toolOverrides }
//
// `toolSpecs` is every spec the turn may run (after the off-gates, the share
// gate and the project tool wording); `visibleToolSpecs` is what the model is
// advertised after the per-chat filter (`opts.enabledTools`). The chat tool
// preview (GET /api/chats/:id/tool-preview) calls this too, so it lists
// exactly what the stream sends.
function collectToolSpecs(opts) {
  const orchestration = require('./tools/subagent-orchestration.js');
  const scope = opts.orchestrationScope;
  const toolSpecs = [];
  try { toolSpecs.push(require('./tools/shell.js').SPEC); }
  catch { /* shell tool module unavailable; skip */ }
  try { toolSpecs.push(require('./tools/progress.js').SPEC); }
  catch { /* progress tool module unavailable; skip */ }
  try {
    const sub = require('./tools/subagent.js');
    // Enumerate the project's agent names in the `agent` parameter
    // description so the model knows exactly what it can delegate to.
    let agentNames = [];
    try {
      if (opts && opts.projectDir) agentNames = require('./agents.js').list(opts.projectDir).map((a) => a.name);
    } catch { /* no agents */ }
    // The description states the depth budget this turn runs with and,
    // for a chat whose scope outlives the turn, that background handles stay
    // valid in later turns. A caller without a scope (the chat tool preview)
    // reads the depth from the settings, as a root turn would.
    const maxDepth = scope ? (scope.owner?.depthCap ?? scope.root.limits.maxDepth) : rootSubagentLimits(opts && opts.projectDir).maxDepth;
    const persistent = !!(scope && !scope.owner && scope.persistent);
    toolSpecs.push(sub.buildSpec ? sub.buildSpec(agentNames, { maxDepth, persistent }) : sub.SPEC);
    // Every number the orchestration schemas name (observation budget, member
    // and text limits) comes from the turn's limits, so a setting change
    // updates the advertised bound too. A caller without a scope reads the
    // settings like a root turn.
    // Convert with the same limits the turn runs on, so the mod-message bounds
    // match the schemas advertised to the model.
    const limits = scope ? scope.root.limits : rootSubagentLimits(opts && opts.projectDir);
    toolSpecs.push(...orchestration.buildSpecs(limits));
  }
  catch { /* subagent tool module unavailable; skip */ }
  try { toolSpecs.push(require('./tools/ask.js').SPEC); }
  catch { /* ask_user tool module unavailable; skip */ }
  try { toolSpecs.push(require('./agentFeatures.js').LIST_FEATURES_SPEC); }
  catch { /* list_features tool module unavailable; skip */ }
  try { toolSpecs.push(require('./tools/task.js').SPEC); }
catch { /* task tool module unavailable; skip */ }
try { toolSpecs.push(require('./tools/restart.js').SPEC); }
catch { /* restart tool module unavailable; skip */ }
try { toolSpecs.push(require('./tools/groupCli.js').SPEC); } catch { /* unavailable */ }
try { toolSpecs.push(...Object.values(require('./tools/cliSession.js').SPECS)); }
catch { /* cliSession tools module unavailable; skip */ }
try { toolSpecs.push(...Object.values(require('./tools/schedule.js').SPECS)); }
catch { /* schedule tools module unavailable; skip */ }
try { toolSpecs.push(...Object.values(require('./tools/webhook.js').SPECS)); }
catch { /* webhook tools module unavailable; skip */ }
// hook_create / hook_list / hook_delete manage the chat's hooks; subagents get none.
if (!(opts && opts.nestedSubagent)) {
  try { toolSpecs.push(...Object.values(require('./tools/hooks.js').SPECS)); }
  catch { /* hook tools module unavailable; skip */ }
}
// Ordinary native tools for chats, attachments, settings and projects.
try { toolSpecs.push(...Object.values(require('./tools/mouaif.js').SPECS)); }
catch { /* mouaif tool module unavailable; skip */ }
try {
const skillSpec = require('./agentSkills.js').buildSpec(opts && opts.projectDir, opts && opts.chat);

    if (skillSpec) toolSpecs.push(skillSpec);
  } catch { /* skills unavailable; skip */ }
  try {
    const ft = require('./tools/files.js');
    for (const name of ft.FILE_TOOL_NAMES) toolSpecs.push(ft.SPECS[name]);
  } catch { /* file tools module unavailable; skip */ }
  // Native web-preview tool: opens a URL in the debug Chrome and
  // returns a small JPEG thumbnail. Same CDP bridge as the Inspector
  // tab, gated by the project-level `webpreview` authorization mode.
  try { toolSpecs.push(require('./tools/webpreview.js').SPEC); }
  catch { /* webpreview module unavailable; skip */ }
  try {
    if (opts && opts.projectDir) {
      const mcpMod = require('./mcp.js');
      const specs = mcpMod.listComposedToolSpecs(opts.projectDir);
      if (specs && specs.length) {
        for (const s of specs) {
          toolSpecs.push({
            type: 'function',
            function: { name: s.name, description: s.description, parameters: s.parameters }
          });
        }
      }
    }
  } catch { /* mcp module not loaded or project dir invalid; fall through without MCP tools */ }

  // Tools in `off` authorization mode are dropped from the advertised
  // set: a hidden tool costs zero prompt tokens and the model cannot
  // waste turns calling something that would fail with ETOOL_DISABLED.
  // authorize() still rejects `off` calls at execution time as
  // defense-in-depth (e.g. a hand-crafted REST call or a stale spec
  // name kept in a chat's tool filter). File tools resolve through
  // their `file` family name; MCP tools resolve per tool / per server
  // through the layered .mcp.json authorization block.
  try {
    if (opts && opts.projectDir) {
      const authz = require('./tools/authorization.js');
      const authState = authz.getAuthorization(opts.projectDir, opts && opts.chatId);
      for (const family of authz.NATIVE_TOOLS) {
      const cfg = authState.tools[family];
      if (cfg && cfg.mode === 'off') {
      const hidden = authz.familyTools(family);
      for (let i = toolSpecs.length - 1; i >= 0; i--) {
        const spec = toolSpecs[i];
        if (spec && spec.function && hidden.has(spec.function.name)) toolSpecs.splice(i, 1);
      }
      }
      }
      // Per-leaf file overrides: a single file operation can carry its own
      // `off` (e.g. tools.read_file.mode = "off") while the `file` family
      // stays enabled. The family loop above only fires when the family
      // itself is `off`, so resolve each file-tool spec through
      // effectiveConfig to honor the leaf. Without this the leaf was still
      // advertised even though the execution gate rejects it with
      // ETOOL_DISABLED — the model paid tokens for a tool it could never
      // use. A family-level `off` still hides every leaf (the loop above
      // runs first and drops them all).
      for (let i = toolSpecs.length - 1; i >= 0; i--) {
      const spec = toolSpecs[i];
      if (!spec || !spec.function || !authz.FAMILY_TOOLS.has(spec.function.name)) continue;
      const cfg = authz.effectiveConfig(opts.projectDir, spec.function.name, opts && opts.chatId);
      if (cfg && cfg.mode === 'off') toolSpecs.splice(i, 1);
      }
      // MCP tools resolve through the layered gate (per-tool →
      // per-server → shared, see authorization.mcpLayeredConfig): an
      // `off` at any level hides exactly the mcp__<slug>__<tool> specs
      // it covers — one server, or one tool — at zero prompt-token
      // cost. Execution still rejects forged calls with ETOOL_DISABLED
      // through authorize().
      for (let i = toolSpecs.length - 1; i >= 0; i--) {
      const spec = toolSpecs[i];
      if (!spec || !spec.function || !String(spec.function.name).startsWith('mcp__')) continue;
      const cfg = authz.effectiveConfig(opts.projectDir, spec.function.name, opts && opts.chatId);
      if (cfg && cfg.mode === 'off') toolSpecs.splice(i, 1);
      }
    }
  } catch { /* authorization state unreadable; keep every tool advertised */ }
  // A shared project used from another mouaif: tools the share does not
  // allow (shell on a files-only share, app-wide tools on any share) are not
  // advertised. runSingleToolCall refuses forged calls the same way.
  try {
    const shareGate = require('./share-gate.js');
    if (shareGate.currentCaller()) {
      for (let i = toolSpecs.length - 1; i >= 0; i--) {
        const name = toolSpecs[i] && toolSpecs[i].function && toolSpecs[i].function.name;
        if (name && shareGate.toolDenied(name, {})) toolSpecs.splice(i, 1);
      }
    }
  } catch { /* share gate unavailable; execution still checks */ }

  // Per-chat tool filter. opts.enabledTools === null / undefined:
  //   legacy behavior — every collected spec is advertised. An array
  //   (even empty): restrict ordinary tools to those names. Skill activation
  //   is governed by the separate Skills switches, not this tool allowlist.
  //   Unknown names are dropped silently so a stale chat (a tool that was renamed
  //   or whose MCP server was stopped) does not fail the request.
  //   The array is captured here once — the chat UI persists the
  //   same set on the chat record, so we don't need to re-read it.
  // Nested controls are excluded independently of allowlists, including
  // forged tool calls (the dispatcher checks the role again).
  if (opts.nestedSubagent && scope.owner && scope.owner.depth >= (scope.owner.depthCap ?? scope.root.limits.maxDepth)) {
    for (let i = toolSpecs.length - 1; i >= 0; i--) {
      const name = toolSpecs[i]?.function?.name;
      if (name === 'subagent' || (orchestration.PARENT_TOOLS.includes(name) && !(name === 'subagent_send' && scope.owner.groupId))) toolSpecs.splice(i, 1);
    }
  }
  // `opts.noTools` — a caller that must not be given a tool surface at all.
  // Used by the shell reviewer (src/shellReview.js): it answers one question
  // about one command, so a tool call would be a way to act instead of answer.
  // Emptying the collected list here (after every off-gate has run, before the
  // per-chat filter) means the request carries no `tools` field at all.
  if (opts && opts.noTools) toolSpecs.length = 0;
  // Project tool wording (src/toolOverrides.js): the model is advertised the
  // re-worded copies, and runSingleToolCall renames a call's fields back to
  // the originals before anything dispatches. A direct composer invocation
  // (`singleToolCall`) already speaks original names, so it restores nothing.
  const toolOverrides = opts && opts.projectDir && !opts.singleToolCall
    ? toolOverridesMod.prune(toolSpecs, toolOverridesMod.overridesFor(opts.projectDir))
    : {};
  if (Object.keys(toolOverrides).length) {
    const reworded = toolOverridesMod.applyToSpecs(toolSpecs, toolOverrides);
    toolSpecs.splice(0, toolSpecs.length, ...reworded);
  }
  let visibleToolSpecs = toolSpecs;
  if (opts && Array.isArray(opts.enabledTools)) {
    const allow = opts.enabledTools.map((n) => String(n));
    visibleToolSpecs = toolSpecs.filter((s) => s && s.function
    && (toolListed(allow, s.function.name) || (!opts.nestedSubagent && s.function.name === 'activate_skill')));
  }
  // A recurring task's run may finish without a notification. The tool is
  // the turn's own, so it is added after the chat's filter and never inherited
  // by a subagent.
  if (opts && opts.scheduledRun && !opts.nestedSubagent && !opts.noTools && !opts.singleToolCall) {
    visibleToolSpecs = [...visibleToolSpecs, skipNotification.SPEC];
  }
  return { toolSpecs, visibleToolSpecs, toolOverrides };
}

// Resolve against the hydrated connection, not its adapter type. Keep the
// result separate from the catalog model and from a parent's effective values.
async function requestPreferences(projectDir, chatId, model, agent, manual = {}) {
  // Only the provider machine can resolve saved options and capabilities.
  // The host contributes manual controls, never its own preference rows.
  if (model.borrowed) return require('./model-preferences').resolve([], {}, manual, agent).effective;
  const providerId = require('./providerConnections.js').connectionIdOf(model);
  const preferences = require('./model-preferences');
  const saved = preferences.read(projectDir, chatId, providerId, model.id);
  const needsCatalog = Object.values(saved).some(layer => Object.keys(layer).length) ||
    ['verbosity', 'summary', 'temperature'].some(key => agent?.[key] != null);
  const options = require('./model-fields');
  // Legacy custom thinking and token limits alone never cause catalog traffic.
  if (needsCatalog) await options.warm(providerId);
  const fields = needsCatalog ? options.fields(providerId, model.id) : [];
  return preferences.resolve(fields, saved, manual, agent).effective;
}

function applyPreferences(model, preferences, approvedThinking) {
  Object.assign(model, preferences);
  // Approval is the only layer above saved chat settings. A deliberately
  // empty approval requests provider default, unlike an empty header (inherit).
  if (typeof approvedThinking === 'string') {
    if (approvedThinking) model.thinkingLevel = approvedThinking;
    else delete model.thinkingLevel;
  }
}

async function streamChatInScope(opts) {
  const { messages, signal, onEvent, onRoundUsage, onRoundCommit, thinkingLevel, maxOutputTokens } = opts || {};
  // The request builders read per-run fields (thinkingLevel,
  // maxOutputTokens) off the model record, so each run works on its own
  // shallow copy: the caller's object is shared with the chat, with
  // subagents that inherit it and with the shell reviewer, and writing onto
  // it leaked one run's thinking level into the next.
  const model = opts && opts.model && typeof opts.model === 'object' ? Object.assign({}, opts.model) : (opts && opts.model);
  const orchestration = require('./tools/subagent-orchestration.js');
  const scope = opts.orchestrationScope;
  if (!model || !model.provider) {
    return { ok: false, error: { code: 'EBADMODEL', message: 'Missing model.provider' } };
  }
  if (!Array.isArray(messages) || !messages.length) {
    return { ok: false, error: { code: 'EBADINPUT', message: 'messages must be a non-empty array' } };
  }
  if (typeof onEvent !== 'function') {
    return { ok: false, error: { code: 'EBADINPUT', message: 'onEvent must be a function' } };
  }
  // Pass thinking level and max output tokens down to the request builders
  // so they can inject provider-specific fields (reasoning_effort, thinking
  // budget, max_completion_tokens, max_tokens, etc.).
  const audio = require('./chatAudio');
  if (!model.borrowed && audio.hasAudio(messages) && !await audio.supportsAudio(model)) {
    return { ok: false, error: { code: 'EUNSUPPORTED_AUDIO', message: audio.unsupported } };
  }
  const manualThinking = thinkingLevel ?? model.thinkingLevel;
  const preferences = opts.requestPreferences || await requestPreferences(
    opts.projectDir, opts.chatId, model, opts.preferenceAgent, { thinkingLevel: manualThinking, maxOutputTokens });
  applyPreferences(model, preferences, opts.approvedThinking);

  let def, build, parse;
  try {
    const adapter = providerFor(model);
    def = adapter.endpoint;
    // requireApiKey is async on the OAuth path (proactive refresh);
    // sync-fast on the API-key path. We always `await` it here.
    // A borrowed model (a shared project used through the mouaif it was
    // added on) has no credential here: the adding mouaif resolves its own
    // when it builds the request (src/share.js → serveBorrow).
    if (!model.borrowed) await requireApiKey(model, def);
    build = adapter.buildRequest;
    parse = adapter.parseEvent;
  } catch (e) {
    return { ok: false, error: { code: e.code || 'EBADMODEL', message: e.message } };
  }
  if (!build || !parse) {
    return { ok: false, error: { code: 'EUNKNOWN_PROVIDER', message: 'No builder/parser for ' + model.provider } };
  }

  // ---- Tool specs advertised to the model (see collectToolSpecs) ----
  const { toolSpecs, visibleToolSpecs, toolOverrides } = collectToolSpecs(opts);
  let flatTools = false;

  // Shrink the tool declaration according to the active prompt-size
  // profile (decisions §4). For very-small, the list is compact (name +
  // description, no schemas) but FIXED for the whole turn — it must not
  // grow between tool-loop requests, because Anthropic's cached prefix
  // (system + tools) would change and the warm cache would be
  // invalidated on every round. average/extensive send the full specs
  // from the start. `discoveredToolNames` is retained for the
  // discover_tool dispatcher (it decides what the tool returns), but it
  // no longer changes the advertised tool list.
  const discoveredToolNames = new Set();
  let promptProfilesMod = null;
  try { promptProfilesMod = require('./promptProfiles.js'); } catch { /* optional */ }

  // The multi-turn tool loop. `convo` is the working message array; it
  // grows by one assistant (tool-call) message + N tool-result messages
  // each iteration the model asks for tools. The model decides when its
  // task is complete; tool use is not cut off after an arbitrary count.
  const convo = messages.slice();
  if (opts.projectDir && opts.chatId) {
    const current = require('./chats.js').getChat(opts.projectDir, opts.chatId);
    const currentFolder = current && current.workingDir && (opts.workspaceChatId
    ? require('./chatWorkingFolder.js').resolveForCall(opts.projectDir, opts.chatId, opts.workspaceChatId)
    : current.workingDir);
    if (currentFolder) {
    convo.unshift({ role: 'system', content: 'Chat working folder: ' + currentFolder
        + '\nShell and file paths are relative to this folder. Chat storage, settings and permissions remain in the original project: ' + opts.projectDir });
    }
  }
  const usage = { promptTokens: 0, completionTokens: 0 };
  const billedRounds = [];
  const generatedImages = [];
  // Anthropic prompt-cache totals across all tool rounds in this turn.
  // Filled by commitRoundUsage() from the per-round trackers; folded into
  // the final `done` usage block so the server and chat UI can price the
  // cached tokens at the discounted rate.
  const usageCache = { readTokens: 0, creationTokens: 0 };
  const delegatedUsage = { promptTokens: 0, completionTokens: 0, count: 0, costCount: 0 };
  let providerCost = null;
  let delegatedProviderCost = null;
  let completedToolRound = false;
  let emptyPostToolRetries = 0;
  const FINAL_ANSWER_RETRIES = 2;
  // Identical-call circuit breaker state (enforced in runOneCall below).
  // The loop has no fixed turn limit, so a model retrying the exact
  // same failing call (e.g. an interactive command that exits
  // immediately) would otherwise spin forever.
  let lastToolCallKey = null;
  let repeatedToolCallCount = 0;
  const REPEATED_TOOL_CALL_LIMIT = 3;
  const NO_FINAL_RESPONSE = 'Tool execution finished, but the model did not provide a final response. Review the tool results above before retrying.';

  function modelContentForTool(name, exec) {
    return toolFeedback.compactToolFeedback({
      name,
      content: exec && exec.content,
      result: exec && exec.result,
      maxBytes: opts && opts.appSettings && opts.appSettings.toolFeedbackMaxBytes,
      toolOutput: opts && opts.toolOutput
    });
  }

  function executeCall(call, options, emit, history) {
    return runSingleToolCall(call, {
      opts: options, onEvent: emit, convo: history, toolSpecs, visibleToolSpecs, toolOverrides,
      promptProfilesMod, discoveredToolNames, modelContentForTool,
      dispatchTool, firstStringArgument, toolResultImageParts,
      getLastToolCallKey: () => lastToolCallKey,
      setLastToolCallKey: (key) => { lastToolCallKey = key; },
      getRepeatedToolCallCount: () => repeatedToolCallCount,
      setRepeatedToolCallCount: (count) => { repeatedToolCallCount = count; },
      REPEATED_TOOL_CALL_LIMIT
    });
  }

  if (opts.singleToolCall) return executeCall(opts.singleToolCall, opts, onEvent, null);

  // A root turn of a real chat runs on the chat's long-lived scope, whose
  // background runs outlive the turn; only a turn-local root is settled at
  // turn end. `finishTurn()` is the per-turn settlement point: billing and
  // cancellation for turn-local roots, nothing for persistent ones.
  const persistentRoot = !scope.owner && scope.persistent === true;
  const finishTurn = () => (persistentRoot ? Promise.resolve() : scope.finish());
  // In a nested run, "the turn ended" must not stop a background child on a
  // persistent chat scope: only the run's own abort signal counts.
  const runSignalAborted = () => (persistentRoot && opts.nestedSubagent ? false : !!(signal && signal.aborted));

  const drainSteering = () => {
    if (!opts.orchestrationAuthor) return;
    for (const message of (scope.parentScope || scope).drain(opts.orchestrationAuthor)) convo.push({ role: 'user', content: 'Parent steering: ' + message });
  };

  while (true) {
    // A nested background run on a persistent chat scope keeps running after
    // the parent turn ended: only its own abort signal stops it here.
    if (runSignalAborted()) break;
    if (signal && signal.aborted) {
      await finishTurn();
      return { ok: false, error: { code: 'EABORTED', message: 'aborted' }, usage: usageWithDelegated(), providerCost: totalProviderCost(), delegatedCost: delegatedCostTotal(), totalCost: totalRunCost() };
    }
    drainSteering();
    let effectiveToolSpecs = visibleToolSpecs;
    try {
      effectiveToolSpecs = promptProfilesMod
        ? promptProfilesMod.reduceToolSpecs(visibleToolSpecs, opts && opts.promptSize, { discoveredToolNames, toolOverrides })
        : visibleToolSpecs;
    } catch { /* non-fatal; fall back to the per-chat filtered set */ }
    const release = opts.nestedSubagent ? await scope.acquire(signal) : () => {};
    let result;
    try {
      result = await runUpstreamTurn(convo, effectiveToolSpecs);
      // A subagent has no Retry button: one transient failure would throw
      // away every round it already ran. Retry once, but only a failure that
      // happened before the reply streamed (nothing was forwarded yet, so the
      // retry cannot duplicate output) and only a transient one. A background
      // run on a chat's persistent scope also retries after its turn ended:
      // its signal is the run's own, not the turn's.
      if (opts.nestedSubagent && isTransientUpstreamFailure(result) && !(runSignalAborted())) {
      await new Promise((resolve) => setTimeout(resolve, NESTED_RETRY_DELAY_MS));
      const scopeStillActive = !scope.owner || scope.accepts(scope.owner);
      if (!runSignalAborted() && scopeStillActive) {
        drainSteering();
        result = await runUpstreamTurn(convo, effectiveToolSpecs);
      }
      }
    }
    finally { release(); }
    if (!result.ok) {
    await finishTurn();
    return { ok: false, error: result.error, usage: usageWithDelegated(), providerCost: totalProviderCost(), delegatedCost: delegatedCostTotal(), totalCost: totalRunCost() };
    }

    const calls = result.toolCalls;
    if (!calls || !calls.length) {
      // Some OpenAI-compatible models end the first follow-up request with
      // `stop` but no content after receiving a tool result. Treat that as
      // an incomplete exchange rather than a successful empty answer. A
      // short system reminder reliably gets the model to summarize the tool
      // output, while the retry cap prevents a silent model from looping.
      if (completedToolRound && !String(result.assistantText || '').trim() && !result.images.length && emptyPostToolRetries < FINAL_ANSWER_RETRIES) {
        emptyPostToolRetries++;
        // Anthropic, Gemini and Codex fold every system-role message into
        // one system block at the head of the prompt, and Claude through
        // OpenRouter is folded the same way upstream (and its cache
        // breakpoint sits on the LAST system message). A mid-conversation
        // system reminder there would change the cached prefix and
        // invalidate the warm cache for the rest of the chat. Ride it as a
        // user message instead; the system block stays byte-identical.
        convo.push({
          role: reminderFoldsIntoSystemPrefix(model) ? 'user' : 'system',
          content: 'Your previous response was empty. Return the final user-facing answer now. Do not call a tool and do not return an empty response.'
        });
        continue;
      }
      if (completedToolRound && !String(result.assistantText || '').trim() && !result.images.length) {
        onEvent('message', {
          delta: NO_FINAL_RESPONSE
        });
      }
      // No tool calls this turn -> the assistant is done. Emit the
      // final `done` with the accumulated usage and return. Parent
      // prompt tokens stay last-round-wins, but delegated subagent
      // requests are separate upstream calls and must be added so the
      // chat's total usage/cost matches what providers billed.
      // A turn-local handle cannot outlive its parent turn: settle
      // cancellation and final delegated billing before the parent emits
      // done/persists cost. A chat's persistent scope keeps its background
      // runs across turns, so nothing is settled here for it.
      await finishTurn();
      const finalUsage = usageWithDelegated();
      const finalProviderCost = totalProviderCost();
      const finalDelegatedCost = delegatedCostTotal();
      const finalTotalCost = totalRunCost();
      // Third argument: server-side only, never part of the frame.
      onEvent('done', { usage: finalUsage, providerCost: finalProviderCost, delegatedCost: finalDelegatedCost },
        result.anthropicBlocks ? { anthropicBlocks: result.anthropicBlocks } : undefined);
      return { ok: true, usage: finalUsage, providerCost: finalProviderCost, delegatedCost: finalDelegatedCost, totalCost: finalTotalCost,
      ...(generatedImages.length ? { content: generatedImages } : {}) };
    }

    for (const c of calls) {
      if (!c.id) c.id = 'call_' + Math.random().toString(36).slice(2, 12);
      if (opts.orchestrationAuthor) c.id = opts.orchestrationAuthor + '_' + c.id;
    }

    // The model asked for tools. Append the assistant's tool-call
    // message (OpenAI shape) so the follow-up request has the context.
    const roundStart = convo.length;
    convo.push({
      role: 'assistant',
      content: result.assistantText || null,
      tool_calls: calls.map(c => ({
        id: c.id || undefined,
        type: 'function',
        function: { name: c.name, arguments: c.arguments || '{}' },
        // Gemini only: the call goes back with the signature it came with.
        ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {})
      })),
      // DeepSeek and OpenRouter want the round's reasoning back too.
      ...(model.provider === 'deepseek' ? { reasoning_content: result.reasoningText } : {}),
      ...(result.reasoningDetails ? { reasoning_details: result.reasoningDetails } : {}),
      // Anthropic only: the round's thinking blocks with their
      // signatures, which the next request must send back unchanged
      // (src/ai-endpoints.js openAIMessageToAnthropic).
      ...(result.anthropicBlocks ? { anthropicBlocks: result.anthropicBlocks } : {})
    });

    // Close the streamed assistant segment before tool cards are emitted.
    // A model may send explanatory text and then request a tool; without an
    // explicit boundary the browser keeps one live bubble above the tool
    // cards and appends the post-tool answer back into that old bubble.
    onEvent('assistant_turn_end', { content: result.assistantText || '', hasToolCalls: true });

    // Execute each call, emit tool_call + tool_result, and append the
    // `tool` result message the upstream needs on the next turn.
    // Image blocks are also attached as native vision message parts after
    // all required tool messages have been added.
    //
    // Parallelism: when every call in this turn is a `subagent`, run them
    // concurrently — subagents are read-mostly nested chats, so the model
    // can fan out independent research/analysis tasks in one turn. Mixed
    // batches (subagent + file/shell/MCP) stay sequential so ordering
    // guarantees hold for tools with side effects. The authorization
    // session is keyed by callId and the UI routes nested events by
    // parentCallId, so concurrent subagents prompt and render correctly.
    const runParallel = calls.length > 1 && calls.every((c) => c.name === 'subagent');
    const postToolImageMessages = [];
    const roundImages = [];
    // Single-call runner shared with POST /api/tools/subagent (direct
    // @agent dispatch from the composer). Closure state: convo (tool
    // messages), call-key circuit breaker, delegated-usage counters,
    // and the discoveredToolNames set for the very-small profile.
    // Every call card of this round carries the same `round` key (the id of
    // the round's first call). It is stored on the call row, so a reloaded
    // chat rebuilds the round as the ONE assistant message it was sent as
    // (src/messages.js reconstructUpstreamHistory) and the provider's
    // prompt cache still matches.
    const roundKey = calls.length > 1 && calls[0].id ? String(calls[0].id) : '';
    const roundEvent = roundKey
      ? (name, data) => onEvent(name, name === 'tool_call' ? Object.assign({}, data, { round: roundKey }) : data)
      : onEvent;
    const runOneCall = async (c) => {
      const out = await executeCall(c, opts, roundEvent, convo);
      const imageParts = out && out.imageParts;
      if (imageParts && imageParts.length) {
        postToolImageMessages.push(toolImageMessage(c.name, imageParts));
        roundImages.push({ id: c.id, parts: imageParts });
      }
      return out.exec;
    };
    if (runParallel) {
      // Concurrent subagent fan-out. `convo` and `postToolImageMessages`
      // are appended from each async worker; ordering of the tool
      // messages in the follow-up request doesn't carry semantics (each
      // is matched by tool_call_id), so completion order is fine.
      await Promise.all(calls.map((c) => runOneCall(c)));
    } else {
      for (const c of calls) await runOneCall(c);
    }
    // What the next request will hold for this round, so the chat can store
    // what its rows alone would not replay (src/replayWire.js).
    if (typeof opts.onToolRound === 'function' && !opts.nestedSubagent) {
      try {
        opts.onToolRound({ assistant: convo[roundStart], tools: convo.slice(roundStart + 1).filter((m) => m.role === 'tool'), images: roundImages });
      } catch { /* a replay hint must not fail the turn */ }
    }
    if (postToolImageMessages.length) convo.push(...postToolImageMessages);
    completedToolRound = true;
    emptyPostToolRetries = 0;
    // Loop: request again with the tool results in context.
  }

  // A nested background run on a persistent chat scope was aborted (its own
  // signal, e.g. subagent_stop or scope shutdown) after the parent turn had
  // already ended: settle it as cancelled without emitting a turn result.
  await finishTurn();
  return { ok: false, error: { code: 'EABORTED', message: 'aborted' }, usage: usageWithDelegated(), providerCost: totalProviderCost(), delegatedCost: delegatedCostTotal(), totalCost: totalRunCost() };

  // ---- One upstream request (stream + accumulate) --------------------
  // Performs a single request/response against the provider, streaming
  // `message` deltas through onEvent as they arrive. Returns
  //   { ok: true, assistantText, toolCalls: [{ id, name, arguments }] }
  // or { ok: false, error }. `done` is NOT emitted here — the caller
  // decides when the whole exchange is finished.
  async function runUpstreamTurn(convoMessages, specs) {
  // Terminal parser state belongs to one upstream response, not the whole
  // multi-round tool loop. A completed tool round must not make a later
  // truncated response look successful.
  // The headless client owns its model loop. Only expose tools in a real
  // chat, not in utility prompts (review, titles, summaries, etc.).
  const inChat = def.localOnly && opts.projectDir && opts.chatId && !opts.noTools;
  const nativeSearch = inChat && model.provider === 'claude-cli' && model.nativeWebSearch === true;
  const cliTools = inChat && (visibleToolSpecs.length || nativeSearch) ? { specs: visibleToolSpecs, invoke: invokeCliTool } : null;
  // Outside a chat the option does nothing, like every other tool.
  const requestModel = def.localOnly && !nativeSearch ? { ...model, nativeWebSearch: undefined } : model;
  const turnParser = createParser(model.provider, !!cliTools);
  const finishParser = typeof turnParser.finish === 'function' ? turnParser.finish : null;
  // A borrowed model's request is built on the adding mouaif, with its own
  // credentials, from the same provider-neutral inputs (src/share.js).
  // `req` is then filled from the response head: the parsing below only
  // needs its responseFormat / expectsImage.
  let req = null;
  if (model.borrowed) {
    const error = toolLoopError(convoMessages);
    if (error) return { ok: false, error };
  } else {
    try { req = buildUpstreamRequest(requestModel, convoMessages, specs, { promptCacheKey: promptCacheKeyFor(opts), flatTools }, build); }
    catch (e) { return { ok: false, error: { code: e.code || 'EBADINPUT', message: e.message } }; }
  }
  // Anthropic streams a tool_use block's arguments as input_json_delta
  // frames across multiple SSE events. The parser generator is re-created
  // for every frame, so the tool_use accumulator lives here — one map per
  // upstream turn, shared by every parser call of that turn. Other
  // providers pass the accumulator-less parser through untouched.
  const anthropicToolAcc = model.provider === 'anthropic' ? new Map() : null;
  const parseTurn = (eventName, data) => anthropicToolAcc
    ? parse(eventName, data, anthropicToolAcc)
    : turnParser(eventName, data);
  // Idle watchdog on the upstream request. The provider can accept the
  // socket and then go silent (dead gateway, stalled network, overloaded
  // model): without a deadline the server waits forever, the chat shows
  // "streaming…" permanently, and the running marker wedges the chat
  // (every retry gets 409 EALREADY_RUNNING). The timer resets on every
  // chunk read from the socket (keep-alive comments included), so a
  // slow-but-chatty model never trips it — only a
  // genuinely silent one does. UPSTREAM_IDLE_MS covers the quiet gap
  // before the first token too (models can "think" for a long time
  // before emitting anything).
  const UPSTREAM_IDLE_MS = def.idleMs || 180000; // 3 min of total silence = stuck
  const upstreamCtl = new AbortController();
  let idleTimer = null;
  let waitingForTool = 0; // CLI tool calls in progress
  let toolWaitStartedAt = 0;
  const resetIdle = () => {
    if (waitingForTool) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      try { upstreamCtl.abort(new Error('provider idle timeout')); } catch { /* already settled */ }
    }, UPSTREAM_IDLE_MS);
  };
  resetIdle();
  const stopIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
  // An outer signal (client disconnect) aborts the same request.
  let outerAbort = null;
  if (signal) {
    outerAbort = () => { try { upstreamCtl.abort(signal.reason || new Error('client disconnected')); } catch { /* already settled */ } };
    if (signal.aborted) outerAbort();
    else signal.addEventListener('abort', outerAbort, { once: true });
  }
  let upstream = await (model.borrowed
    ? require('./share.js').borrowFetch({
      model, messages: convoMessages, specs, signal: upstreamCtl.signal,
      chatId: opts.chatId, agent: opts.preferenceAgent, approvedThinking: opts.approvedThinking,
      requestOpts: { promptCacheKey: promptCacheKeyFor(opts) }
    })
    : def.openStream ? def.openStream(req, upstreamCtl.signal, cliTools)
    : fetchWithAuth(model, req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: upstreamCtl.signal
    })).catch((e) => {
    return { __networkError: e };
  });
  for (let retry = 0; retry < 2 && model.provider === 'codex' && req && upstream?.status === 400; retry++) {
    const flat = await require('./codex-discovery').flattenRejected(req.body, upstream);
    if (flat) flatTools = true;
    const body = flat || await require('./ai-codex.js').withoutDiagnostics(req.body, upstream);
    if (!body) break;
    req.body = body;
    upstream = await fetchWithAuth(model, req.url, {
    method: 'POST', headers: req.headers, body: JSON.stringify(body), signal: upstreamCtl.signal
    }).catch((e) => ({ __networkError: e }));
  }
  if (model.borrowed && upstream && !upstream.__networkError) {
    const meta = upstream.meta || {};
    req = { responseFormat: meta.responseFormat || undefined, expectsImage: !!meta.expectsImage, streamFormat: meta.streamFormat || null };
    // The adding mouaif's price for this model, so the chat's cost line on
    // this machine matches what was billed there.
    // The run works on a copy of the model (see streamChatInScope), and the
    // chat handler prices the turn with the record it passed in, so the
    // borrowed pricing goes on both.
    if (meta.pricing && typeof meta.pricing === 'object' && !model.pricing) {
      model.pricing = meta.pricing;
      if (opts.model && typeof opts.model === 'object' && !opts.model.pricing) opts.model.pricing = meta.pricing;
    }
  }

  if (upstream && upstream.__networkError) {
    stopIdle();
    if (signal && outerAbort) signal.removeEventListener('abort', outerAbort);
    const e = upstream.__networkError;
    // The adding mouaif refused or lost a borrowed call: say so plainly.
    if (e && e.borrowed && e.name !== 'AbortError') {
      return { ok: false, error: { code: e.code || 'EBORROW', message: e.message } };
    }
    if (e && (e.code === 'ESHARE_OFFLINE')) return { ok: false, error: { code: e.code, message: e.message } };
    if (e && e.name === 'AbortError') {
      const idle = upstreamCtl.signal.reason && upstreamCtl.signal.reason.message === 'provider idle timeout';
      const clientGone = signal && signal.aborted;
      if (clientGone) return { ok: false, error: { code: 'EABORTED', message: 'aborted' } };
      if (idle) return { ok: false, error: { code: 'ETIMEOUT', message: 'Provider sent nothing for ' + Math.round(UPSTREAM_IDLE_MS / 60000) + ' minutes — the request was cancelled. Try again.' } };
      return { ok: false, error: { code: 'EABORTED', message: 'aborted' } };
    }
    return { ok: false, error: { code: 'ENETWORK', message: e.message || 'network error' }, beforeStream: true };
  }
  if (!upstream.ok) {
    stopIdle();
    if (signal && outerAbort) signal.removeEventListener('abort', outerAbort);
    if (model.provider === 'codex') {
    // Error.message is non-enumerable. Keep it in the serialized chat error,
    // but never send the full provider response to the transcript.
    const { message, upstreamBody, detail, ...fields } = await require('./ai-codex.js').responseError(
      upstream, 'ChatGPT request failed (HTTP ' + upstream.status + ').');
    return { ok: false, error: { ...fields, message }, beforeStream: true };
    }
    let detail = '';
    try { detail = await upstream.text(); } catch { /* ignore */ }
    return {
      ok: false,
      error: {
        code: 'EUPSTREAM',
        message: 'Upstream ' + upstream.status + ' ' + upstream.statusText,
        status: upstream.status,
        detail: detail.slice(0, 2000)
      },
      beforeStream: true
    };
  }

  // Stream -> normalize -> onEvent. Assistant text and any tool-call
  // deltas are accumulated locally; the caller (the tool loop) decides
  // what to do with them. `done` is NOT emitted here.
  let sawError = null;
  let assistantText = '';
  let reasoningText = '';
  const images = [];
  let ranCliTool = false;

  // `runNative(args)`: set for a tool the CLI runs itself; lets it go ahead
  // and returns its result. Only these can overlap.
  async function invokeCliTool(call, toolSignal, runNative) {
    // MCP calls happen while the CLI is still streaming. Pause its watchdog
    // during the approval wait and execution; the tool has its own timeout.
    if (!waitingForTool++) toolWaitStartedAt = Date.now();
    ranCliTool = true;
    stopIdle();
    try {
      onEvent('assistant_turn_end', { content: assistantText, hasToolCalls: true });
      assistantText = '';
      turnParser.nextSegment();
      const history = [];
      const { exec, imageParts } = await executeCall(call, { ...opts, signal: toolSignal, runNative }, onEvent, history);
      // The runner's model-facing message includes compaction and hook
      // redactions. Never substitute the unredacted UI result here.
      const content = history.at(-1)?.content;
      const text = typeof content === 'string' ? content : JSON.stringify(content ?? { ok: exec.ok });
      return { ok: exec.ok, text, imageParts };
    } finally {
      // The CLI reports one usage total for its whole run, so tok/s spans
      // every segment. Leave out approval waits and tool execution.
      if (!--waitingForTool) {
        if (roundStreamStartedAt) roundStreamStartedAt += Date.now() - toolWaitStartedAt;
        if (!upstreamCtl.signal.aborted) resetIdle();
      }
    }
  }
  // OpenAI tool-call accumulator. Deltas arrive split across frames;
  // we assemble by `index`. The accumulator lives only for the
  // duration of one turn.
  const toolAcc = new Map(); // index -> { id, name, arguments }
  // Deltas without a numeric `index` (some gateways omit it) are keyed by
  // call id instead, so parallel calls stay separate.
  let unindexedSlot = null;
  let unindexedCount = 0;
  // The round's finish reason (normalized by the parsers), and Anthropic's
  // content blocks in streamed order for replay in the next tool round.
  let finishReason = '';
  const assistantBlocks = [];
  const reasoningDetails = []; // OpenRouter
  // Per-round usage trackers. OpenAI-shaped providers report usage once
  // on the final chunk (with stream_options.include_usage), but some
  // compatible gateways stamp a running total on every chunk. Summing
  // those would double-count, so the round's LAST non-zero report is
  // committed once by commitRoundUsage() when the stream ends. Across
  // tool rounds, completion tokens and cost are genuinely new and do sum.
  let roundPromptTokens = null;
  let roundCompletionTokens = null;
  // Set by CLI providers, whose promptTokens add up several model requests:
  // the last request's own prompt, or null when that is not known. The price
  // uses promptTokens; the context size uses this.
  let roundContextTokens;
  // Anthropic prompt-cache metrics. `cache_read_input_tokens` are tokens
  // served from the provider's prompt cache (billed at ~10% of the input
  // rate); `cache_creation_input_tokens` are the tokens written into the
  // cache on this request (billed at 1.25× the input rate). They flow from
  // message_start (parseAnthropicSSE → usage_input) into the per-round
  // trackers so per-segment cost and the final turn cost can price them
  // correctly instead of charging everything at the full input rate.
  // null = the provider reported no count, which is not the same as zero.
  let roundCacheReadTokens = null;
  let roundCacheCreationTokens = null;
  let roundCacheDiagnostics = null;
  const cacheCount = (value, current) => (typeof value === 'number' && isFinite(value) && (value > 0 || (value === 0 && current === null)) ? value : current);
  let roundProviderCost = null;
  let roundProviderCostInput = null;
  let roundProviderCostOutput = null;
  let roundUsageCommitted = false;
  // The round's tok/s window, measured here because this reader sees every
  // upstream delta: buffered OpenRouter text, tool-call arguments and
  // hidden thinking never reach the chat handler as they arrive.
  let roundStreamStartedAt = 0;
  let roundSawReasoning = false;
  let roundReasoningTokens = null;
  // roundSpeed() -> { streamingMs, hiddenReasoningTokens } for the round so
  // far. `streamingMs` runs from the first upstream delta to now.
  // `hiddenReasoningTokens` are reasoning tokens the provider counted in
  // completionTokens without streaming any reasoning text: they were
  // generated before the window opened, so the rate must not count them.
  function roundSpeed() {
    const completion = roundCompletionTokens || 0;
    const hidden = !roundSawReasoning && roundReasoningTokens > 0 && roundReasoningTokens < completion
      ? roundReasoningTokens
      : 0;
    return {
      streamingMs: roundStreamStartedAt ? Date.now() - roundStreamStartedAt : 0,
      hiddenReasoningTokens: hidden
    };
  }
  const stream = upstream.body;
  const isNDJSON = (model.borrowed ? req.streamFormat : def.streamFormat) === 'ndjson';
  try {
    if (req.responseFormat === 'json') {
    // Dedicated image APIs are one-shot JSON, not SSE. Keep the same
    // cancellation, error normalization, and round billing as chat calls.
    // The body is read chunk by chunk so a large image that is still
    // arriving keeps the idle watchdog quiet.
    const decoder = new TextDecoder('utf-8');
    let text = '';
    if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
      for await (const chunk of stream) { resetIdle(); text += decoder.decode(chunk, { stream: true }); }
      text += decoder.decode();
    } else {
      text = await upstream.text();
    }
    let parsed;
    try { parsed = JSON.parse(text); }
    catch { throw new Error('Provider returned invalid JSON'); }
    for (const ev of parseTurn('', JSON.stringify(parsed))) apply(ev);
    } else if (isNDJSON) {
    // resetIdle runs per chunk read: any upstream byte proves the
    // provider is alive.
    for await (const obj of readNDJSON(stream, resetIdle, def.localOnly)) {
        for (const ev of parseTurn('', JSON.stringify(obj))) {
          apply(ev);
        }
      }
    } else {
      for await (const ev of readSSE(stream, resetIdle)) {
        for (const out of parseTurn(ev.eventName, ev.data)) {
          apply(out);
        }
      }
    }
  } catch (e) {
    stopIdle();
    if (signal && outerAbort) signal.removeEventListener('abort', outerAbort);
    // A stream that dies after Anthropic's message_start (Stop, an idle
    // timeout, a dropped connection) was already billed for its input,
    // including the prompt-cache write. Fold what the round reported into
    // the turn so the failed turn's usage and cost still count it.
    commitRoundUsage();
    if (e && e.name === 'AbortError') {
      const idle = upstreamCtl.signal.reason && upstreamCtl.signal.reason.message === 'provider idle timeout';
      const clientGone = signal && signal.aborted;
      if (!clientGone && idle) {
        onEvent('error', { code: 'ETIMEOUT', message: 'Provider went silent mid-stream — the request was cancelled. Try again.' });
        return { ok: false, error: { code: 'ETIMEOUT', message: 'Provider went silent mid-stream — the request was cancelled. Try again.' } };
      }
      if (!clientGone) onEvent('error', { code: 'EABORTED', message: 'aborted' });
      return { ok: false, error: { code: 'EABORTED', message: 'aborted' } };
    }
    const message = (turnParser.lastError && turnParser.lastError()) || e.message || 'stream error';
    onEvent('error', { code: 'EUPSTREAM', message });
    return { ok: false, error: { code: 'EUPSTREAM', message } };
  }
  stopIdle();
  if (signal && outerAbort) signal.removeEventListener('abort', outerAbort);

  // Commit the round's usage exactly once. Providers that stamp usage
  // on every chunk (not just the final one) would otherwise have their
  // running totals summed into the turn aggregate (double-count). The
  // last non-zero report of the round wins — see apply()'s `done`.
  commitRoundUsage();

  if (sawError) return { ok: false, error: sawError };
  // Some providers (official ChatGPT Responses) define success only by an
  // explicit terminal event. Ask their per-turn parser after EOF; other
  // providers retain the existing EOF behavior.
  if (finishParser) {
    const terminalError = finishParser();
    if (terminalError) {
      onEvent('error', terminalError);
      return { ok: false, error: terminalError };
    }
  }
  // Unlike the API tool loop, never ask a CLI again for closing text: a new
  // run could repeat the actions this one already completed.
  if (ranCliTool && !assistantText.trim()) apply({ name: 'message', data: { delta: NO_FINAL_RESPONSE } });
  // A reply cut at the output limit while writing a tool call carries
  // half-written arguments. Dispatching it would run the tool with
  // `{ __raw: … }` (or `{}` once replayed to Anthropic), so the round
  // fails with a clear error instead.
  if (/^(length|max_tokens|max_output_tokens|MAX_TOKENS)$/.test(finishReason) && [...toolAcc.values()].some((tc) => tc && tc.name)) {
    const error = { code: 'ETRUNCATED', message: 'The reply hit the output-token limit while writing a tool call, so the call was not run. Raise the chat\'s max output tokens and retry.' };
    onEvent('error', error);
    return { ok: false, error };
  }
  if (req.expectsImage && !images.length) {
    return { ok: false, error: { code: 'ENO_IMAGE', message: 'The image provider returned no image (possibly filtered). No artwork was generated.' } };
  }

  // Collapse the accumulator into an ordered list of tool calls.
  const toolCalls = [];
  for (const tc of toolAcc.values()) {
    if (tc.name) toolCalls.push({ id: tc.id, name: tc.name, arguments: tc.arguments, ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}) });
  }
  // MiniMax/OpenRouter compatibility: if no native OpenAI tool call was
  // emitted, recover calls serialized into assistant text. OpenRouter text is
  // buffered for one turn so private sentinels never flash in the browser.
  if (!toolCalls.length && model.provider === 'openrouter') {
    const compat = parseMiniMaxTextToolCalls(assistantText);
    if (compat.calls.length) {
      assistantText = compat.text;
      toolCalls.push(...compat.calls);
    }
  }
  if (model.provider === 'openrouter') {
    // Reasoning already streamed live as it arrived (see apply()).
    // Only the assistant text is buffered for MiniMax tool-call
    // compatibility; replaying it here would duplicate every thinking
    // delta the client already rendered.
    if (assistantText) onEvent('message', { delta: assistantText });
  }
  return { ok: true, assistantText, toolCalls, images, reasoningText,
    ...(model.provider === 'openrouter' && reasoningDetails.length ? { reasoningDetails } : {}),
    ...(assistantBlocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking') ? { anthropicBlocks: assistantBlocks } : {}) };

  function apply(ev) {
    if (!roundStreamStartedAt && (ev.name === 'message' || ev.name === 'reasoning' || ev.name === 'tool_call_delta'
      || ev.name === 'image' || ev.name === 'stream_start')) {
      roundStreamStartedAt = Date.now();
    }
    if (ev.name === 'image') {
      if (images.some((image) => image.data === ev.data.data && image.mimeType === ev.data.mimeType)) return;
      if (generatedImages.length >= 8) { sawError = { code: 'ETOOLARGE', message: 'Provider returned more than eight generated images.' }; return; }
      images.push(ev.data);
      generatedImages.push(ev.data);
      onEvent('image', ev.data);
    }
    else if (ev.name === 'message') {
      if (ev.data && typeof ev.data.delta === 'string') assistantText += ev.data.delta;
      // OpenRouter is buffered until the turn completes because MiniMax may
      // serialize a tool call across several ordinary content deltas.
      if (model.provider !== 'openrouter') onEvent('message', ev.data);
    }
    else if (ev.name === 'reasoning') {
      if (ev.data && typeof ev.data.delta === 'string') reasoningText += ev.data.delta;
      if (ev.data && typeof ev.data.delta === 'string' && ev.data.delta) roundSawReasoning = true;
      // Reasoning deltas stream live for every provider, OpenRouter
      // included. Unlike `content`, reasoning text never carries a
      // MiniMax-style serialized tool call, so there is no compat
      // reason to buffer it — streaming keeps the client's
      // "Thinking…" block filling in real time instead of popping
      // in as one burst at turn end.
      onEvent('reasoning', ev.data);
    }
    else if (ev.name === 'done') {
      // Record the round's usage into per-round trackers; committed once
      // by commitRoundUsage() when the stream ends. Do NOT emit `done`
      // here — the outer tool loop owns the single final `done` after
      // the whole exchange (all tool round-trips) has completed.
      //
      // promptTokens: the last report wins. Every round-trip re-sends the
      // full conversation, so summing would double-count the context on
      // tool-heavy turns (N rounds × full convo). The final round's
      // prompt is the accurate footprint.
      // completionTokens / providerCost: summed ACROSS rounds (each
      // round's output is genuinely new) but last-wins WITHIN a round,
      // so a provider that stamps running totals on intermediate chunks
      // is not double-counted.
      if (ev.data && ev.data.usage) {
      const p = Number(ev.data.usage.promptTokens);
      const c = Number(ev.data.usage.completionTokens);
      const cr = Number(ev.data.usage.cacheReadTokens);
      const cc = Number(ev.data.usage.cacheCreationTokens);
      // Only overwrite when the provider actually reported a count;
      // a 0/absent value must not clobber a real number.
      if (isFinite(p) && p > 0) roundPromptTokens = p;
      if (isFinite(c) && c > 0) roundCompletionTokens = c;
      roundContextTokens = ev.data.usage.contextTokens;
      const context = roundContextTokens === undefined ? p : Number(roundContextTokens);
      roundCacheReadTokens = cacheCount(ev.data.usage.cacheReadTokens, roundCacheReadTokens);
      roundCacheCreationTokens = cacheCount(ev.data.usage.cacheCreationTokens, roundCacheCreationTokens);
      if (ev.data.usage.cacheDiagnostics) roundCacheDiagnostics = ev.data.usage.cacheDiagnostics;
      if (ev.data.responseId && model.provider === 'codex') require('./ai-codex.js').rememberResponse(req && req.body, ev.data.responseId);
      const rt = Number(ev.data.usage.reasoningTokens);
      if (isFinite(rt) && rt > 0) roundReasoningTokens = rt;
      // Surface the round's prompt footprint so the chat UI can
      // refresh its context-usage line mid-exchange (tool rounds).
      // Anthropic already streams usage_input/usage_output; this
      // covers OpenAI-shaped providers that only report on `done`.
      if (isFinite(context) && context > 0) {
      const inputPayload = { promptTokens: context };
      if (isFinite(cr) && cr > 0) inputPayload.cacheReadTokens = cr;
      if (isFinite(cc) && cc > 0) inputPayload.cacheCreationTokens = cc;
      onEvent('usage_input', inputPayload);
      }
      }
      const cost = ev.data && ev.data.providerCost;
      if (typeof cost === 'number' && isFinite(cost) && cost >= 0) {
        roundProviderCost = cost;
        // firstFiniteNumberOrNull leaves absent fields null; keep "no
        // breakdown reported" distinct from a genuine $0 so the split
        // doesn't masquerade as known.
        const norm = (v) => (typeof v === 'number' && isFinite(v) && v > 0) ? v : null;
        roundProviderCostInput = norm(ev.data && ev.data.providerCostInput);
        roundProviderCostOutput = norm(ev.data && ev.data.providerCostOutput);
      }
    } else if (ev.name === 'usage_input') {
      const p = Number(ev.data && ev.data.promptTokens);
      // Anthropic reports this once at message_start; last wins so the
      // final round's prompt (the full conversation footprint) prevails.
      if (isFinite(p) && p > 0) roundPromptTokens = p;
      // Cache metrics ride the same message_start frame. The last non-zero
      // report wins (mirrors the prompt-token rule); a 0/absent value must
      // not clobber a real number already recorded this round.
      roundCacheReadTokens = cacheCount(ev.data && ev.data.cacheReadTokens, roundCacheReadTokens);
      roundCacheCreationTokens = cacheCount(ev.data && ev.data.cacheCreationTokens, roundCacheCreationTokens);
      onEvent('usage_input', ev.data);
    } else if (ev.name === 'usage_output') {
      const c = Number(ev.data && ev.data.completionTokens);
      if (isFinite(c) && c > 0) roundCompletionTokens = c;
      onEvent('usage_output', ev.data);
      // Anthropic does not put usage on its `done` frame; the output
      // count arrives on `message_delta` and the input count on
      // `message_start`. Emit the round snapshot here so per-round cost
      // reaches intermediate segments for Anthropic too. Anthropic's
      // deltas are cumulative, so fire per delta — the server keeps the
      // last (richest) value. The trackers are intentionally NOT
      // committed here; the end-of-stream commitRoundUsage() folds the
      // final values into the turn aggregate exactly once.
      if (typeof onRoundUsage === 'function') {
        try {
          if ((roundPromptTokens || 0) > 0 || (roundCompletionTokens || 0) > 0) {
            onRoundUsage({
              promptTokens: roundPromptTokens || 0,
              completionTokens: roundCompletionTokens || 0,
              cacheReadTokens: roundCacheReadTokens,
              cacheCreationTokens: roundCacheCreationTokens,
              ...roundSpeed(),
              providerCost: null,
              providerCostInput: null,
              providerCostOutput: null
            });
            // The round has a snapshot; commitRoundUsage() must not
            // emit a duplicate when it folds the aggregates.
            roundUsageCommitted = true;
          }
        } catch { /* listener errors must not abort the stream */ }
      }
    } else if (ev.name === 'finish') {
      if (ev.data && typeof ev.data.reason === 'string') finishReason = ev.data.reason;
      // The tool-call finish reason is handled by the outer loop
      // (it emits tool_call / tool_result). Pass through only the
      // non-tool finish reasons so the UI can show them.
      if (!(ev.data && ev.data.reason === 'tool_calls')) {
        onEvent('finish', ev.data);
      }
    } else if (ev.name === 'assistant_block') {
      if (ev.data && typeof ev.data === 'object') assistantBlocks.push(ev.data);
    } else if (ev.name === 'reasoning_details') {
      addReasoningDetails(reasoningDetails, ev.data);
    } else if (ev.name === 'tool_call_delta') {
      // OpenAI streams tool calls as a list of deltas. Accumulate
      // by `index`. The first delta carries the `id`; subsequent
      // deltas fill in `function.name` (sometimes) and
      // `function.arguments` (a JSON string we concatenate).
      const d = ev.data;
      let idx;
      if (typeof d.index === 'number') idx = d.index;
      else {
        // No index: a delta naming a new call id opens a new call; one
        // without an id continues the call in progress.
        const current = unindexedSlot === null ? null : toolAcc.get(unindexedSlot);
        if (unindexedSlot === null || (d.id && current && current.id && current.id !== d.id)) {
          unindexedSlot = 'u' + (unindexedCount++);
        }
        idx = unindexedSlot;
      }
      let cur = toolAcc.get(idx);
      if (!cur) { cur = { id: null, name: '', arguments: '' }; toolAcc.set(idx, cur); }
      if (d.id) cur.id = d.id;
      if (d.thoughtSignature) cur.thoughtSignature = d.thoughtSignature;
      if (d.function) {
        if (typeof d.function.name === 'string' && d.function.name) cur.name = d.function.name;
        if (typeof d.function.arguments === 'string') cur.arguments += d.function.arguments;
      }
    } else if (ev.name === 'error') {
      sawError = { code: ev.data.code || 'EUPSTREAM', message: ev.data.message || 'upstream error' };
      onEvent('error', ev.data);
    } else if (ev.name === 'passthrough') {
      onEvent('passthrough', ev.data);
    }
  }

  // Fold the round's latest usage report into the turn aggregate. The
  // trackers are consumed, so each report is added exactly once: a
  // provider that stamps usage on every chunk overwrites the pending
  // value (last-wins) instead of accumulating it. Anthropic commits per
  // `usage_output` delta; the end-of-stream call is then a no-op and the
  // real commit for providers that report on `done` (OpenAI-shaped,
  // Ollama). The per-round snapshot for segment costing is emitted once
  // per round, carrying the most recent numbers.
  function commitRoundUsage() {
    const promptTokens = roundPromptTokens || 0;
    const completionTokens = roundCompletionTokens || 0;
    const hasUsage = promptTokens > 0 || completionTokens > 0;
    const hasCost = typeof roundProviderCost === 'number' && isFinite(roundProviderCost) && roundProviderCost >= 0;
    if (!hasUsage && !hasCost) return;
    const speed = roundSpeed();
    const context = roundContextTokens === undefined ? {} : { contextTokens: roundContextTokens };
    if (promptTokens > 0) usage.promptTokens = roundContextTokens === undefined ? promptTokens : (roundContextTokens || 0);
    billedRounds.push({ promptTokens, completionTokens,
    cacheReadTokens: roundCacheReadTokens, cacheCreationTokens: roundCacheCreationTokens });
    if (completionTokens > 0) usage.completionTokens = (usage.completionTokens || 0) + completionTokens;
    if (roundCacheReadTokens) usageCache.readTokens += roundCacheReadTokens;
    if (roundCacheCreationTokens) usageCache.creationTokens += roundCacheCreationTokens;
    if (hasCost) providerCost = (providerCost || 0) + roundProviderCost;
    if (!roundUsageCommitted && hasUsage && typeof onRoundUsage === 'function') {
      try {
        onRoundUsage({
          promptTokens,
          ...context,
          completionTokens,
          cacheReadTokens: roundCacheReadTokens,
          cacheCreationTokens: roundCacheCreationTokens,
          ...(roundCacheDiagnostics ? { cacheDiagnostics: roundCacheDiagnostics } : {}),
          ...speed,
          providerCost: hasCost ? roundProviderCost : null,
          providerCostInput: roundProviderCostInput,
          providerCostOutput: roundProviderCostOutput
        });
      } catch { /* listener errors must not abort the stream */ }
    }
    if (typeof onRoundCommit === 'function') {
    // Fires exactly once per round — when the round's upstream stream has
    // ended — with the round's final token/cost snapshot. Unlike
    // onRoundUsage (a snapshot stream that providers reporting usage per
    // delta fire several times per round), this is a per-round boundary:
    // the subagent dispatcher bills each nested round the moment it
    // finishes so the parent chat's running total grows while the
    // delegated run is still working.
    try {
      onRoundCommit({
      promptTokens,
      ...context,
      completionTokens,
      cacheReadTokens: roundCacheReadTokens || 0,
      cacheCreationTokens: roundCacheCreationTokens || 0,
      providerCost: hasCost ? roundProviderCost : null,
      providerCostInput: roundProviderCostInput,
      providerCostOutput: roundProviderCostOutput
      });
    } catch { /* listener errors must not abort the stream */ }
    }
    roundUsageCommitted = true;
    roundPromptTokens = null;
    roundContextTokens = undefined;
    roundCompletionTokens = null;
    roundCacheReadTokens = null;
    roundCacheCreationTokens = null;
    roundProviderCost = null;
    roundProviderCostInput = null;
    roundProviderCostOutput = null;
  }
  } // end runUpstreamTurn

  function usageWithDelegated(includeDelegated = true) {
    const u = {
      promptTokens: (usage.promptTokens || 0) + (includeDelegated ? (delegatedUsage.promptTokens || 0) : 0),
      completionTokens: (usage.completionTokens || 0) + (includeDelegated ? (delegatedUsage.completionTokens || 0) : 0)
    };
    // Cache totals are Anthropic-only and carry no delegated counterpart
    // (subagents may run on a different provider), so include them only
    // when the parent turn actually reported some.
    if (usageCache.readTokens || usageCache.creationTokens) {
      u.cacheReadTokens = usageCache.readTokens;
      u.cacheCreationTokens = usageCache.creationTokens;
    }
    return u;
  }

  function parentProviderCost() {
    return (typeof providerCost === 'number' && isFinite(providerCost) && providerCost >= 0) ? providerCost : null;
  }
  function delegatedCostTotal() {
    if (!delegatedUsage.count) return delegatedProviderCost || 0;
    return delegatedUsage.costCount === delegatedUsage.count ? delegatedProviderCost : null;
  }
  function totalProviderCost() {
    const parent = parentProviderCost();
    const delegated = delegatedCostTotal();
    // Keep this legacy aggregate for callers that consume providerCost. New
    // callers can use delegatedCost/totalCost to avoid pricing nested tokens
    // with the parent model when only one side has provider-reported billing.
    if (parent == null || delegated == null) return null;
    return parent + delegated;
  }
  function parentCostTotal() {
    const exact = parentProviderCost();
    if (exact != null) return exact;
    try {
      const app = opts && opts.appSettings ? opts.appSettings : require('./settings.js').getApp();
      // Long-prompt thresholds apply independently to each upstream request.
      let total = 0;
      for (const round of billedRounds.length ? billedRounds : [usage]) {
      const estimate = usageMetrics.computeCost({ model, usage: round, app });
      if (!estimate.known) return null;
      total += estimate.total;
      }
      return total;
    } catch { return null; }
  }
  function totalRunCost() {
    const parent = parentCostTotal();
    const delegated = delegatedCostTotal();
    return parent == null || delegated == null ? null : parent + delegated;
  }
  function delegatedCostForResult(result) {
    // An explicit null/undefined means "unknown", not $0: Number(null) is
    // 0, so the old form counted a subagent whose cost could not be
    // determined as an exact zero and silently dragged the run's known-cost
    // guard into "known", understating the total.
    const total = result && result.totalCost != null ? Number(result.totalCost) : NaN;
    if (isFinite(total) && total >= 0) return total;
    const exact = result && result.providerCost != null ? Number(result.providerCost) : NaN;
    if (isFinite(exact) && exact >= 0) return exact;
    if (!result || !result.model || !result.usage) return null;
    try {
      const app = opts && opts.appSettings ? opts.appSettings : require('./settings.js').getApp();
      const estimate = usageMetrics.computeCost({ model: result.model, usage: result.usage, app });
      return estimate && estimate.known ? estimate.total : null;
    } catch { return null; }
  }
  // reportDelegatedUsage(report)
  //
  // A nested subagent is one or more *separate* billed upstream calls, so
  // its tokens and cost ride on top of the parent turn. Reports arrive as
  // deltas and are folded in as they land:
  //
  //   - every nested round that finishes reports its own increment (see the
  //     `subagent` branch of dispatchTool), so the chat's live "Total" pill
  //     grows while the delegated run is still working instead of jumping
  //     when the whole run returns;
  //   - the completion report (report.complete) commits the run's `count` —
  //     and `costCount` when the run's cost is known — and adds only the
  //     cost the round reports did not already cover. Only a run that
  //     actually returned is counted; a delegated run that failed mid-way
  //     keeps the cost its finished rounds already reported (those tokens
  //     were really billed and are already on screen) without entering the
  //     counts, mirroring the pre-existing rule that a failed subagent is
  //     not a priced unit.
  //
  // `delegatedCostTotal()` requires one known-cost report per counted run,
  // so the counters are only touched on completion: a run in flight must
  // not make the aggregate look "known" while rounds are still unbilled.
  //
  // `report.callId` (optional) is the parent `subagent` call's id. It rides
  // the emitted `usage_update` so the chat can attribute the increment to
  // the card the user is watching, not just the chat-wide total.
  function reportDelegatedUsage(report) {
    if (!report) return;
    if (typeof opts.onDelegatedUsage === 'function') opts.onDelegatedUsage(report);
    const promptTokens = Number(report.promptTokens);
    const completionTokens = Number(report.completionTokens);
    if (isFinite(promptTokens) && promptTokens > 0) delegatedUsage.promptTokens += promptTokens;
    if (isFinite(completionTokens) && completionTokens > 0) delegatedUsage.completionTokens += completionTokens;
    // Subtracting running totals leaves float dust (4e-16); that is not a cost.
    const cost = (typeof report.cost === 'number' && isFinite(report.cost) && report.cost > 1e-12) ? report.cost : null;
    if (cost != null) {
      delegatedProviderCost = (delegatedProviderCost || 0) + cost;
      // Surface the increment to the SSE stream so the chat's "Total"
      // pill updates immediately. The wire shape matches the persisted
      // `cost` block on assistant messages
      // ({ known, total, input, output, currency }) so the client can
      // drop it into the live running total with no extra plumbing. The
      // final `done` event folds the same number into the parent
      // remainder; the client clears the running delta at that point so
      // nothing is double-counted.
      // `callId` names the subagent card this delta belongs to, so the chat
      // can draw the running figure on that card's head instead of only
      // folding it into the chat-wide "Total" pill. A run whose caller did
      // not pass a call id still bills; the client simply has no card to
      // label and keeps the old Total-only behaviour.
      onEvent('usage_update', {
        cost: {
          known: true,
          total: cost,
          input: 0,
          output: 0,
          currency: 'USD'
        },
        source: 'subagent',
        modelId: report.modelId,
        callId: report.callId || undefined
      });
    }
    if (report.complete && report.ok) {
      delegatedUsage.count++;
      if (report.costKnown) delegatedUsage.costCount++;
    }
  }

  // ---- Tool dispatcher -----------------------------------------------
  // Routes one tool call to its runner and returns
  //   { ok, content, result } where `content` is the string fed back
  //   to the model as the `tool` message, and `result` is the richer
  //   object surfaced to the chat UI in the tool_result SSE event.
  async function dispatchTool(name, args, callOpts) {
    // Run by the CLI provider that asked for it, never by mouaif.
    if (name === require('./cli-native-tools.js').NAME) {
      if (typeof callOpts?.runNative === 'function') return callOpts.runNative(args);
      const result = { ok: false, code: 'ENATIVE_ONLY', error: 'Only Claude Code can run this search, with Native web search on.' };
      return { ok: false, content: JSON.stringify(result), result };
    }
    // Resolve on every call: a folder change takes effect within this turn,
    // including delegated tools. Never replace projectDir for permissions,
    // settings, MCP connections, attachments inventory or chat persistence.
    let workingDir;
    if (name === 'shell' || name === 'group_cli' || name === 'subagent' || name === 'subagent_publish' || require('./tools/files.js').isFileToolName(name)) {
      try { workingDir = require('./chatWorkingFolder.js').resolveForCall(callOpts.projectDir, callOpts.chatId, callOpts.workspaceChatId); }
      catch (e) {
        const result = name === 'subagent'
        ? { error: { code: e.code || 'EBADPATH', message: e.message } }
        : { ok: false, code: e.code || 'EBADPATH', error: e.message };
        return { ok: false, content: JSON.stringify(result), result };
      }
      }
      // Native shell tool.
    if (name === 'shell') {
      let out;
      try {
        const shell = require('./tools/shell.js');
        const parentOnEvent = callOpts && callOpts.onEvent;
        const callId = callOpts && callOpts.callId;
        out = await shell.runShell({
          projectDir: workingDir,
          ownerProjectDir: callOpts.projectDir,
          chatId: callOpts.chatId,
          invocationId: callOpts.workspaceChatId,
          async: args && args.async,
          signal: callOpts.signal,
          cmd: args && args.cmd,
          shell: args && args.shell,
          // Clamped by the authorization gate against the project's
          // maxTimeoutMs. Falls back to the model's request only when the
          // gate returned no value (it always does, so this is defensive).
          timeoutMs: (callOpts && callOpts.toolTimeoutMs != null) ? callOpts.toolTimeoutMs : (args && args.timeoutMs),
          // Stream decoded output chunks to the chat UI while the
          // command is still running so the tool card shows a live
          // preview instead of a silent spinner.
          onOutput: typeof parentOnEvent === 'function'
            ? (stream, delta) => {
              try {
                parentOnEvent('shell_output', { id: callId || null, stream, delta });
                // Inside a subagent run, re-emit under the nested event
                // name so the chunk lands in the parent subagent card
                // instead of a standalone transcript card.
                if (callOpts && callOpts.nestedSubagent) {
                  parentOnEvent('subagent_event', {
                    parentCallId: callOpts.callId || null,
                    kind: 'shell_output',
                    data: { id: callId || null, stream, delta }
                  });
                }
              } catch { /* best-effort */ }
            }
            : null
        });
      } catch (e) {
        out = { ok: false, error: e.message || String(e), code: 'ESHELL' };
      }
      // The first tool message line tells the model which software and
      // which shell ran the command (the spec description says the same
      // thing up front; the per-call line survives prompt compaction).
      const identity = (out && out.identity) || 'mouaif shell';
      return { ok: !!out.ok, content: '# ' + identity + '\n' + JSON.stringify(out), result: out };
    }

    if (name === 'activate_skill') {
      try {
        return require('./agentSkills.js').activate(callOpts && callOpts.projectDir, opts && opts.chat, args && args.name);
      } catch (e) {
        return { ok: false, content: JSON.stringify({ error: e.message, code: e.code || 'ENO_SKILL' }), result: { error: e.message, code: e.code || 'ENO_SKILL' } };
      }
    }

    // Ordinary native app tools share business runners, like file tools.
    if (require('./tools/appToolNames.js').TOOL_NAMES.includes(name)) {
      let mod;
      try { mod = require('./tools/mouaif.js'); }
      catch (e) {
        const r = { error: { code: 'EMODULE', message: 'mouaif tool module unavailable: ' + (e.message || e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
    return await mod.runAppTool(name, args, callOpts || {});
    }

    // Native task tool. Manages structured tasks with subtasks, progress
    // tracking, and completion. Tasks are in-memory per chat (do not
    // survive a server restart).
    if (name === 'task') {
      try {
        const taskMod = require('./tools/task.js');
        const validated = taskMod.validateArgs(args);
        const out = taskMod.dispatchTask(callOpts && callOpts.chatId, validated);
        // Surface task progress changes as a progress_update event so the
        // frontend progress card and the per-chat updatable status push
        // notification show the current task title and count — the same
        // notification slot the report_progress tool uses. Creation is
        // skipped: a fresh task
        // always starts at 0%, which would be a noise notification.
        if (out && out.ok && out.result && out.result.task
          && (out.result.action === 'progress_updated' || out.result.action === 'completed')
          && callOpts && typeof callOpts.onEvent === 'function') {
          const t = out.result.task;
          const completed = out.result.action === 'completed';
          callOpts.onEvent('progress_update', {
            callId: (callOpts && callOpts.callId) || null,
            kind: 'task',
            title: t.title || 'Task',
            current: typeof t.current === 'number' ? t.current : 0,
            total: typeof t.total === 'number' ? t.total : 100,
            status: completed ? 'completed' : 'running',
            message: completed
              ? 'Task complete'
              : ((typeof t.current === 'number' && typeof t.total === 'number')
                  ? t.current + ' of ' + t.total
                  : '')
          });
        }
        return out;
      } catch (e) {
        const r = { error: { code: e.code || 'ETASK', message: e.message || String(e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
    }

    // Native app restart tool. Authorization is handled by the shared gate;
  // this dispatcher schedules the graceful relaunch after its result has had
  // time to flush through the current chat stream.
  if (name === 'restart_app') {
  try {
  return require('./tools/restart.js').runRestart(args, {
  lifecycle: callOpts && callOpts.lifecycle
  });
  } catch (e) {
  const r = { error: { code: e.code || 'ERESTART', message: e.message || String(e) } };
  return { ok: false, content: JSON.stringify(r), result: r };
  }
  }
  // Native grouped CLI tool: many shell commands in one call, entries in
  // order, an entry with `async: true` started in the background. It shares
  // the single shell runner, so an entry behaves exactly like a `shell` call
  // (same sandbox, same timeout clamp, same output cap) and the live
  // `shell_output` preview streams per entry with its index attached.
  if (name === 'group_cli') {
  try {
  const groupCli = require('./tools/groupCli.js');
  const parentOnEvent = callOpts && callOpts.onEvent;
  const callId = callOpts && callOpts.callId;
  const out = await groupCli.runGroupCli({
  projectDir: workingDir,
  ownerProjectDir: callOpts && callOpts.projectDir,
  chatId: callOpts && callOpts.chatId,
  invocationId: callOpts && callOpts.workspaceChatId,
  args,
  signal: callOpts && callOpts.signal,
  // Clamped by the authorization gate against the project's
  // maxTimeoutMs: it is the whole batch's budget, not one command's.
  toolTimeoutMs: (callOpts && callOpts.toolTimeoutMs != null) ? callOpts.toolTimeoutMs : (args && args.timeoutMs),
  onOutput: typeof parentOnEvent === 'function'
  ? (stream, delta, entry) => {
    try {
    parentOnEvent('shell_output', { id: callId || null, stream, delta, index: entry && entry.index, label: entry && entry.label, cmd: entry && entry.cmd });
    if (callOpts && callOpts.nestedSubagent) {
      parentOnEvent('subagent_event', {
      parentCallId: callOpts.callId || null,
      kind: 'shell_output',
      data: { id: callId || null, stream, delta, index: entry && entry.index, label: entry && entry.label, cmd: entry && entry.cmd }
      });
    }
    } catch { /* preview is best-effort */ }
  }
  : null
  });
  return {
  ok: out.failedCount === 0,
  content: '# mouaif group_cli · ' + groupCli.formatGroupCliResult(out),
  result: out
  };
  } catch (e) {
  const code = e.code || 'EGROUPCLI';
  const r = { ok: false, code, error: { code, message: e.message || String(e) } };
  return { ok: false, content: JSON.stringify(r), result: r };
  }
  }
  // Native interactive CLI handoff tools: read/write the user's open CLI when shared.
  if (require('./tools/cliSession.js').NAMES.includes(name)) {
    return await require('./tools/cliSession.js').runCliTool(name, args, callOpts || {});
  }
  // Native schedule tools: queue, list and cancel wake-ups for this chat.
  if (require('./tools/schedule.js').NAMES.includes(name)) {
    return await require('./tools/schedule.js').runScheduleTool(name, args, callOpts || {});
  }
  // Native webhook tools: give this chat a link that starts a turn when called.
  if (require('./tools/webhook.js').NAMES.includes(name)) {
    return await require('./tools/webhook.js').runWebhookTool(name, args, callOpts || {});
  }
  // Native hook tools: the chat's hooks (src/tools/hooks.js).
  if (require('./tools/hooks.js').NAMES.includes(name)) {
    return await require('./tools/hooks.js').runHookTool(name, args, callOpts || {});
  }
  // Native subagent tool. It delegates to the same model with the same
  // inherited project tool surface, including MCP. Rooted local-parent scopes
  // permit recursive delegation within the shared depth/admission budgets.
    // Authorization uses the parent chat id so the existing chat popup/card is
    // reused for any nested tool or MCP call that needs approval.
    if (orchestration.TOOL_NAMES.includes(name)) {
    try {
    const result = scope.dispatch(name, args || {}, opts.orchestrationAuthor, workingDir);
      return { ok: true, result, content: JSON.stringify(result) };
    } catch (e) {
      const result = { error: { code: e.code || 'EBADINPUT', message: e.message } };
      return { ok: false, result, content: JSON.stringify(result) };
    }
    }
    if (name === 'subagent') {
    if (opts.nestedSubagent && !scope.owner) {
    const result = { error: { code: 'EPARENT_ONLY', message: 'nested delegation requires a rooted local parent scope' } };
    return { ok: false, result, content: JSON.stringify(result) };
    }
    if (args.background !== undefined && typeof args.background !== 'boolean') {
      const result = { error: { code: 'EBADINPUT', message: 'background must be boolean' } };
      return { ok: false, result, content: JSON.stringify(result) };
    }
    if (typeof args.task !== 'string' || !args.task.trim() || ((args.groupId !== undefined || args.memberId !== undefined) && args.background !== true)) {
    const result = { error: { code: 'EBADINPUT', message: 'task is required; group members must use background:true' } };
    return { ok: false, result, content: JSON.stringify(result) };
    }
    // `name` and `instructions` define a subagent on the fly: a label and a
    // persona for this run only. Without them a model wanting a named worker
    // reached for a saved agent from Settings and ran with its persona.
    const onTheFly = onTheFlyAgent(args);
    if (onTheFly.error) {
      const result = { error: onTheFly.error };
      return { ok: false, result, content: JSON.stringify(result) };
    }
    const id = callOpts.callId || require('node:crypto').randomUUID();
    let row;
    try {
    row = scope.start(id, args.agent, (run) => runDelegation(run), (exec) => {
    // A background run on a chat's persistent scope outlives this turn.
    // Its final result still rides this onEvent: the chat stream handler
    // persists the tool_result row independently of SSE delivery, so the
    // call card settles on the next reconcile instead of staying on
    // "running" forever.
    if (args.background) onEvent('tool_result', { id, name: 'subagent', ok: exec.ok, result: exec.result, hooks: exec.subagentEnd ? hooksMeta(exec.subagentEnd.notes, exec.subagentEnd.context || '') : undefined });
    }, { name: onTheFly.name, groupId: args.groupId, memberId: args.memberId, workspace: workingDir, agentLimits: agentLimits(opts.projectDir, args.agent), onEnd: (ended, exec, state) => {
      const hookCtx = hookContextFor(callOpts);
      // subagent.end fires at every depth: its payload carries `depth`.
      hookCtx.nested = false;
      hookCtx.disabled = !!callOpts.hooksDisabled;
      // A cancelled run's hook runs on its own, past the turn that is ending.
      if (state === 'cancelled') hookCtx.signal = null;
      return require('./hookTurns.js').fireSubagentEnd(hookCtx, { row: ended, exec, state, task: args.task, background: args.background === true, origin: callOpts.hookOrigin });
    } });
    } catch (e) {
    const result = { error: { code: e.code || 'EBADINPUT', message: e.message } };
    return { ok: false, result, content: JSON.stringify(result) };
    }
    if (!args.background) return row.promise;
    const persistent = persistentRoot;
    const result = { callId: id, rootId: row.rootId, parentCallId: row.parentCallId, depth: row.depth, background: true, state: row.state, groupId: row.groupId || null, memberId: row.memberId || null,
    nextSuggested: persistent
      ? 'Use subagent_status/messages, explicit subagent_send or stop — the handle stays valid in later turns of this chat until the run settles or is stopped. Avoid tight polling.'
      : 'Use immediate subagent_status/messages, explicit subagent_send or stop. Avoid tight polling; unfinished children cancel at turn end.' };
    return { ok: true, backgroundPending: true, result, content: JSON.stringify(result) };

    async function runDelegation(run) {
    const signal = run.controller.signal;
    const onEvent = (eventName, data) => {
    // A background run on a chat's persistent scope outlives its turn: keep
    // recording its lines and forwarding events even after the starting turn
    // ended; the stream handler persists the final result when it lands.
    // `accepts` already covers the persistent root (no turn signal), so this
    // guard only stops runs that were stopped or whose scope closed.
    if (!scope.accepts(run)) return;
    if (eventName === 'subagent_event') {
    scope.event(run, data.kind, data.data);
    if (data.kind === 'start') run.modelId = data.data?.model?.id || null;
    } else if (eventName === 'progress_update' && (!data?.parentCallId || data.parentCallId === run.callId)) scope.event(run, eventName, data);
    opts.onEvent(eventName, data);
    };
    const task = args && typeof args.task === 'string' ? args.task.trim() : '';
      let context = args && typeof args.context === 'string' ? args.context.trim() : '';
      if (run.groupId) {
      const group = scope.groups.get(run.groupId);
      const member = group.members.get(run.memberId);
      context += '\n\nCooperative group metadata (not file authorization): ' + JSON.stringify({ groupId: group.groupId, objective: group.objective, memberId: member.memberId, role: member.role, owns: member.owns, workspaceClaim: member.workspace, dependsOn: member.dependsOn });
      context += '\nYour local parent approves your group contracts. You may delegate to children within inherited root budgets and coordinate your own child groups. Escalate conflicts upward; never auto-merge, obtain consensus or roll back.';
      }
      const agentName = args && typeof args.agent === 'string' ? args.agent.trim() : '';
      if (!task) {
        const r = { error: { code: 'EBADINPUT', message: 'task is required' } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      let inputImages;
      try {
      if (opts.nestedSubagent && (args.images || []).some((ref) => !(opts.allowedImageRefs || []).includes(ref))) throw Object.assign(new Error('image is outside the inherited attachment selection'), { code: 'EDENIED' });
      inputImages = require('./chatImages.js').resolveChatImages(callOpts && callOpts.projectDir, callOpts && callOpts.chatId, args && args.images);
      } catch (e) {
      const r = { error: { code: e.code || 'EBADINPUT', message: e.message } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      // Resolve the requested agent persona (if any). Agents are
      // named subagent personas from .mouaif.json — an unknown name is
      // a hard, typed error so the model can retry with a valid one
      // instead of silently delegating to a generic subagent.
      let agentTools = null;
      let agentToolModes = opts.agentToolModes;
      // Inherit the original identity, never a parent's resolved preferences.
      let nestedModel = Object.assign({}, opts.model);
      let preferenceAgent = null;
      const nestedMessages = [];
      // Per-call model override chosen on the authorization card.
      // { providerId, modelId } — the user explicitly picked a model
      // while approving this call, so it wins over the agent's pin
      // and the chat's model. Resolved to a hydrated model below.
      const chosenModel = (callOpts && callOpts.modelOverride && typeof callOpts.modelOverride === 'object')
        ? callOpts.modelOverride
        : null;
      if (chosenModel && (!chosenModel.providerId || !chosenModel.modelId)) {
        const r = { error: { code: 'EBADINPUT', message: 'Model override must set providerId and modelId' } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      // No `agent` argument: run the project's default subagent config
      // (Settings → Project → Agents → Default subagent). Its fields are
      // all optional; unset ones fall back to the built-in persona and
      // the chat's model / thinking / tool surface.
      let defaultAgent = null;
      if (!agentName && callOpts && callOpts.projectDir) {
        try { defaultAgent = require('./agents.js').getDefault(callOpts.projectDir); }
        catch { defaultAgent = null; }
      }
      if (agentName || defaultAgent) {
        if (agentName && (!callOpts || !callOpts.projectDir)) {
          const r = { error: { code: 'EUNKNOWN_AGENT', message: 'No project context to resolve agent "' + agentName + '"', available: [] } };
          return { ok: false, content: JSON.stringify(r), result: r };
        }
        let agent = null;
        let available = [];
        let agentMod = null;
        try {
          agentMod = require('./agents.js');
          if (agentName) {
            const all = agentMod.list(callOpts.projectDir);
            available = all.map((a) => a.name);
            agent = all.find((a) => a.name === agentName) || null;
          } else {
            agent = defaultAgent;
          }
        } catch { /* fall through to typed error */ }
        if (!agent) {
          const r = { error: { code: 'EUNKNOWN_AGENT', message: 'Unknown agent "' + agentName + '"', available } };
          return { ok: false, content: JSON.stringify(r), result: r };
        }
        // Plain string content: OpenAI-shaped providers take it verbatim
        // (a block array with `cache_control` is rejected by strict ones),
        // and the Anthropic and OpenRouter-Claude builders add the system
        // cache breakpoint themselves.
        nestedMessages.push({ role: 'system', content: onTheFly.instructions || (agent.isDefault ? agent.effectiveContent : agent.content) });
        agentTools = Array.isArray(agent.tools) && agent.tools.length ? agent.tools : null;
        if (agent.toolModes) agentToolModes = { ...agentToolModes, ...agent.toolModes };
        preferenceAgent = agent;
      } else {
        nestedMessages.push({ role: 'system', content: onTheFly.instructions || require('./agents.js').DEFAULT_CONTENT });
      }
      // Hydrate only the winning identity. Project records contribute safe
      // selection metadata, never the URL/credential of the app connection.
      try {
      const selection = require('./agents.js').subagentModelForCall(
      callOpts && callOpts.projectDir, callOpts && callOpts.chatId, agentName, model, chosenModel,
      { nested: !!opts.nestedSubagent, requested: requestedSubagentModel(args) });
      // 'chat model' and 'parent model' both mean "the model of the call that
      // launches this subagent": nestedModel is already a copy of it, with
      // its connection (or its borrowed marker) intact, so there is nothing
      // to hydrate. A nested launch that names no agent always lands here.
      const inherited = selection.source === 'chat model' || selection.source === 'parent model';
      if (!inherited && model && model.borrowed) {
      // A shared project used from the mouaif it was added on: an agent's
      // pinned model is borrowed too. The adding mouaif checks that it
      // offers it and resolves its image API from its own catalog.
      const rec = selection.model;
      const type = require('./share.js').borrowedType(rec.provider);
      if (!type) {
        const r = { error: { code: 'EUNKNOWN_PROVIDER', message: 'Unknown provider: ' + rec.provider } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      nestedModel = Object.assign({}, projectModelRecord(rec), {
        provider: type, providerId: rec.provider, auth: 'borrowed', borrowed: model.borrowed
      });
      } else if (!inherited) {
      const rec = selection.model;
      const { findConnection, hydrateModel } = require('./providerConnections.js');
      const connection = findConnection(rec.provider);
      if (!connection) {
        const r = { error: { code: 'EPROVIDER_NOT_FOUND', message: 'No provider connection for "' + rec.provider + '"' } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      nestedModel = hydrateModel(connection, rec);
      nestedModel.auth = connection.auth || 'apikey';
      }
      } catch (e) {
      const r = { error: { code: e.code || 'EUNKNOWN_MODEL', message: e.message || String(e) } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      // Live agent pins store identity only. Resolve their image API and
      // modalities from the same cached catalog the picker used. Do not let
      // catalog metadata replace the app connection's credential or URL.
      if ((agentName || defaultAgent || chosenModel || requestedSubagentModel(args)) && nestedModel.provider === 'openrouter'
      && !nestedModel.imageEndpoint && !nestedModel.borrowed) {
      try {
      const connectionId = require('./providerConnections.js').connectionIdOf(nestedModel);
      const catalog = await require('./modelList.js').liveModelsFor(connectionId, { purpose: 'image' });
      let entry = catalog.models.find((m) => m.id === nestedModel.id);
      if (!entry && !Array.isArray(nestedModel.outputModalities)) {
        const chatCatalog = await require('./modelList.js').liveModelsFor(connectionId);
        entry = chatCatalog.models.find((m) => m.id === nestedModel.id);
      }
      if (entry) nestedModel = { ...nestedModel, ...projectModelRecord(entry), provider: nestedModel.provider };
      } catch (e) {
      if (Array.isArray(nestedModel.outputModalities) && nestedModel.outputModalities.includes('image')) {
        const r = { error: { code: e.code || 'EUPSTREAM', message: 'Cannot resolve image model API: ' + e.message } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      }
      }
      nestedMessages.push({
      role: 'user',
      content: inputImages.length ? [
      { type: 'text', text: context ? ('Task:\n' + task + '\n\nContext:\n' + context) : task },
      ...inputImages.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } }))
      ] : (context ? ('Task:\n' + task + '\n\nContext:\n' + context) : task)
      });
      const { connectionIdOf } = require('./providerConnections.js');
      const sameModel = nestedModel.id === model.id && connectionIdOf(nestedModel) === connectionIdOf(model);
      if (preferenceAgent && ((preferenceAgent.modelId && preferenceAgent.modelId !== nestedModel.id) ||
          (preferenceAgent.providerId && preferenceAgent.providerId !== connectionIdOf(nestedModel)))) {
        preferenceAgent = null;
      }
      // ---- live delegated billing ---------------------------------------
      // A delegated run is several separate billed upstream calls. Billing
      // it only when the whole run returns leaves the chat's live "Total"
      // frozen for the entire subagent — which, with tool-using subagents,
      // can be a long time. So every nested round reports its own increment
      // the moment it finishes, and the completion below only adds what the
      // round reports did not cover.
      //
      // `mirror` reproduces the nested run's own usage aggregation (see
      // commitRoundUsage: prompt tokens are last-round-wins because every
      // round re-sends the conversation, while completion, cache and
      // provider-reported cost accumulate), so `nestedCostSoFar()` is
      // exactly the cost the nested run reports when it returns.
      // `forwarded` tracks what has already been handed to the parent, so
      // the deltas can never bill a round twice.
      const nestedModelRef = nestedModel && nestedModel.id
        ? { id: nestedModel.id, pricing: nestedModel.pricing }
        : null;
      const mirror = {
      lastPromptTokens: 0,
      billedPromptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      providerCost: null
      };
      const forwarded = { promptTokens: 0, completionTokens: 0, cost: 0 };
      let runCostKnown = false;
      let descendantCost = 0;
      let ownPromptForwarded = 0;

      // Cost of the nested run as reported so far, resolved the same way
      // the completion path resolves it: provider-reported cost when a
      // round carried one, otherwise an estimate priced with the nested
      // model across all billed rounds. Null while pricing is unknown.
      function nestedCostSoFar() {
      const usageSoFar = {
      promptTokens: mirror.billedPromptTokens || mirror.lastPromptTokens,
      completionTokens: mirror.completionTokens
      };
      if (mirror.cacheReadTokens) usageSoFar.cacheReadTokens = mirror.cacheReadTokens;
      if (mirror.cacheCreationTokens) usageSoFar.cacheCreationTokens = mirror.cacheCreationTokens;
      return delegatedCostForResult({
      ok: true,
      model: nestedModelRef,
      providerCost: mirror.providerCost,
      usage: usageSoFar
      });
      }

      // One nested round finished (streamChat's onRoundCommit): mirror its
      // usage and forward the increments to the parent's delegated totals,
      // which also updates the chat UI's running total.
      function forwardNestedRound(round) {
      if (!round || run.finalized) return;
      const promptTokens = Number(round.promptTokens);
      const completionTokens = Number(round.completionTokens);
      if (isFinite(promptTokens) && promptTokens > 0) {
      const contextTokens = round.contextTokens === undefined ? promptTokens : Number(round.contextTokens);
      if (contextTokens > 0) mirror.lastPromptTokens = contextTokens;
      mirror.billedPromptTokens += promptTokens;
      }
        if (isFinite(completionTokens) && completionTokens > 0) mirror.completionTokens += completionTokens;
        mirror.cacheReadTokens += Number(round.cacheReadTokens) || 0;
        mirror.cacheCreationTokens += Number(round.cacheCreationTokens) || 0;
        // `providerCost: null` means "no provider-reported cost", NOT $0 —
        // Number(null) is 0, which would look like a real (free) price and
        // shadow the estimate for every round.
        const roundCost = round.providerCost == null ? NaN : Number(round.providerCost);
        if (isFinite(roundCost) && roundCost >= 0) mirror.providerCost = (mirror.providerCost || 0) + roundCost;
        const promptDelta = Math.max(0, mirror.lastPromptTokens - ownPromptForwarded);
        ownPromptForwarded += promptDelta;
        const completionDelta = isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0;
        const ownCost = nestedCostSoFar();
        const costSoFar = ownCost == null ? null : ownCost + descendantCost;
        if (costSoFar != null) runCostKnown = true;
        const costDelta = costSoFar == null ? 0 : Math.max(0, costSoFar - forwarded.cost);
        forwarded.promptTokens += promptDelta;
        forwarded.completionTokens += completionDelta;
        if (costSoFar != null && costSoFar > forwarded.cost) forwarded.cost = costSoFar;
        reportDelegatedUsage({
        promptTokens: promptDelta,
        completionTokens: completionDelta,
        cost: costDelta,
        modelId: nestedModelRef ? nestedModelRef.id : undefined,
        callId: (callOpts && callOpts.callId) || undefined
        });
        // Absolute, replay-safe card context size for returning tabs: the
        // card's "model · context N" line follows the run instead of appearing
        // only when it settles. Only what is new goes on the frame — the model
        // is already the run's `start` frame, and the card merges the two. The
        // ordinary usage_update above remains the chat-total billing delta.
        if ((costSoFar != null || mirror.lastPromptTokens > 0) && typeof onEvent === 'function') {
        const cardUsage = {};
        if (costSoFar != null) cardUsage.totalCost = forwarded.cost;
        if (mirror.lastPromptTokens > 0) cardUsage.usage = { promptTokens: mirror.lastPromptTokens };
        onEvent('subagent_event', {
        parentCallId: (callOpts && callOpts.callId) || null,
        kind: 'usage_update',
        data: cardUsage
        });
        }
      }

      // Recursive launches run on the executing parent's model. A launch that
      // names no agent and asks for no model already inherited it above
      // (subagentModelForCall), so what reaches this check is a requested
      // model, or a named agent whose pin (or the chat/project subagent default
      // it falls back to) selects another model: that needs the user's
      // explicit choice on the approval card.
      if (opts.nestedSubagent && !chosenModel && !sameModel) {
        const r = { error: { code: 'EDENIED', message: 'a subagent launched by a subagent cannot switch to a different model (requested or agent pin); explicit user override on the approval card required' } };
        return { ok: false, result: r, content: JSON.stringify(r) };
      }
      const nestedEvents = [];
      // Inherit the actually advertised surface, including skill activation
      // controlled independently of the parent's ordinary tool selection.
      // Off removes the tool from this run and therefore every descendant.
      // A later Allow cannot restore a tool absent from the parent surface.
      let nestedEnabled = visibleToolSpecs
      .map((spec) => spec && spec.function && spec.function.name)
      .filter((name) => name && agentToolModes?.[name] !== 'off');
      // An agent's tool allowlist restricts the nested call's surface.
      // Agent tool entries can be exact tool names (e.g. "shell") or MCP
      // server slugs (e.g. "mcp__fs") which should allow every tool from
      // that server (mcp__fs__read_file, mcp__fs__write_file, ...).
      if (agentTools) {
        const allow = new Set(agentTools);
        nestedEnabled = nestedEnabled.filter((toolName) => {
          if (allow.has(toolName)) return true;
          // Prefix match for MCP server slugs: "mcp__fs" allows
          // "mcp__fs__read_file", "mcp__fs__write_file", etc.
          for (const prefix of allow) {
            if (prefix.startsWith('mcp__') && toolName.startsWith(prefix + '__')) return true;
          }
          return false;
        });
      }
      if (!scope.accepts(run)) {
        const r = { error: { code: 'EABORTED', message: 'delegated run is no longer active' } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      // The resolved instructions are already known before the first
      // upstream request. Send them through the buffered nested channel,
      // not a top-level message (which would pollute the parent transcript).
      if (typeof onEvent === 'function') {
      onEvent('subagent_event', {
      parentCallId: (callOpts && callOpts.callId) || null,
      kind: 'start',
      data: { chat: nestedMessages, agent: agentName || undefined, name: onTheFly.name || undefined, model: nestedModelRef }
      });
      }
      // Local tools use a per-run folder; every chat-scoped subsystem keeps
      // the real parent chat id. Never fall back to the project when the
      // selected folder is missing: delegation must fail before tools run.
      let parentRoot;
      try {
      parentRoot = require('./chatWorkingFolder.js').resolveForCall(callOpts.projectDir, callOpts.chatId, callOpts.workspaceChatId);
      } catch (e) {
      const r = { error: { code: e.code || 'EBADPATH', message: e.message } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      run.workspace = parentRoot;
      if (run.groupId) scope.groups.member(run.groupId, run.memberId).member.actualWorkspace = parentRoot;
      const runWorkspace = require('./chatWorkingFolder.js').registerRun(parentRoot, {
      root: parentRoot, current: parentRoot
      }, callOpts && callOpts.chatId);
      let nested;
      try {
        nested = await streamChat({
      model: nestedModel,
      preferenceAgent,
      thinkingLevel: sameModel ? manualThinking : undefined,
      approvedThinking: callOpts && callOpts.thinkingLevel,
      messages: nestedMessages,
      signal,
      projectDir: callOpts && callOpts.projectDir,
      // Chat identity stays real for permissions, approvals and app tools.
      // Only folder resolution/change consumes the separate run identity.
      chatId: callOpts && callOpts.chatId,
      workspaceChatId: runWorkspace.chatId,
      // Inherit the parent's effective skill gates and per-skill opt-outs.
      chat: callOpts && callOpts.chat,
      appSettings: callOpts && callOpts.appSettings,
lifecycle: callOpts && callOpts.lifecycle,
promptSize: callOpts && callOpts.promptSize,

        toolOutput: callOpts && callOpts.toolOutput,
        enabledTools: nestedEnabled,
        agentToolModes,
        // Per-round billing for the live delegated cost (see above).
        onRoundCommit: forwardNestedRound,
        onDelegatedUsage: (report) => {
        if (run.finalized) return;
        const promptTokens = Math.max(0, Number(report.promptTokens) || 0);
        const completionTokens = Math.max(0, Number(report.completionTokens) || 0);
        const cost = Math.max(0, Number(report.cost) || 0);
        forwarded.promptTokens += promptTokens; forwarded.completionTokens += completionTokens; forwarded.cost += cost;
        descendantCost += cost;
        reportDelegatedUsage({ promptTokens, completionTokens, cost, callId: run.callId, modelId: report.modelId });
        },
        // Marker the shell dispatcher reads to re-emit live output
        // chunks as subagent_event so they render inside this card.
        nestedSubagent: true,
        orchestrationScope: scope.child(run),
        orchestrationAuthor: run.author,
        allowedImageRefs: Array.isArray(args.images) ? args.images.slice() : [],
        onEvent: (eventName, data) => {
        // Keep recording nested events after the starting turn ends, so
        // polling and the final result still reflect the work. The chat
        // stream handler decides which events can still go over SSE.
        if (!scope.accepts(run) && !(persistentRoot && eventName === 'tool_result')) return;
        nestedEvents.push({ name: eventName, data });
        if (typeof onEvent !== 'function') return;
          // Authorization (and ask_user) still ride the normal event
          // so the parent chat popup/card handles the nested
          // approval. The `parentTool` tag tells the chat UI to
          // route the card into the subagent's live container.
          if (eventName === 'authorization_required' || eventName === 'ask_user_required') {
            onEvent(eventName, Object.assign({}, data, { parentTool: 'subagent' }));
            return;
          }
          // Forward nested progress to the parent as-is. `report_progress`
          // and `task` progress updates from a subagent must still reach
          // the parent's push layer (sendChatPush 'progress' + the per-chat
          // updatable notification) and the transcript progress card.
          // `progress_update` never gets persisted by the parent, so it is
          // safe to reuse the event name directly (no transcript corruption,
          // unlike tool_call / tool_result / message below).
          // `parentCallId` names the subagent card the update belongs to, so
          // the chat UI draws the bar on the nested tool row inside that card
          // instead of as a detached top-level progress card.
          if (eventName === 'progress_update') {
          onEvent('progress_update', Object.assign({}, data, {
          parentCallId: (callOpts && callOpts.callId) || null
          }));
          return;
          }
          // Forward nested progress under a distinct event name. The
          // parent's SSE layer persists every `tool_call` / `tool_result`
          // / `message` it sees, so reusing those names would corrupt
          // the transcript with the subagent's internal turns.
          if (eventName === 'subagent_event' || eventName === 'tool_call' || eventName === 'tool_result' || eventName === 'message' || eventName === 'image'
          || eventName === 'reasoning' || eventName === 'assistant_turn_end' || eventName === 'error') {
            onEvent('subagent_event', {
              parentCallId: (callOpts && callOpts.callId) || null,
              kind: eventName,
              data
            });
          }
        }
        });
      } finally {
        // Drop the run's folder registration as soon as it settles, so a long
        // session does not accumulate one entry per delegation. The run's id
        // is used nowhere else, so this is the only cleanup it needs.
        require('./chatWorkingFolder.js').clearRun(runWorkspace.runId);
      }
      let text = '';
      const nestedToolEvents = [];
      for (const ev of nestedEvents) {
        if (ev.name === 'message' && ev.data && typeof ev.data.delta === 'string') text += ev.data.delta;
        else if (ev.name === 'tool_call' || ev.name === 'tool_result' || ev.name === 'authorization_required') nestedToolEvents.push(ev);
      }
      // Rebuild the nested transcript in event order. Keep each reply and
      // reasoning segment alongside its calls instead of merging every
      // answer into one final bubble after all the tool results.
      const chat = nestedMessages.slice();
      // Image blocks produced by the subagent's own tool calls (a read_file
      // image, an MCP image result). Accumulated here so the delegated
      // result can carry the pixels back up to the parent — see below where
      // they are set on `r.content`, which the parent's line-387
      // toolResultImageParts(exec.result) then attaches as a vision message.
      const nestedImageParts = [];
      {
      let pendingCalls = [];
      let segmentText = '';
      let segmentReasoning = '';
      let segmentImages = [];
      const flushSegment = () => {
      if (!pendingCalls.length && !segmentText && !segmentReasoning && !segmentImages.length) return;
      const turn = {
      role: 'assistant',
      content: segmentText || null
      };
      if (segmentReasoning) turn.reasoning = segmentReasoning;
      if (segmentImages.length) turn.images = segmentImages;
      if (pendingCalls.length) turn.tool_calls = pendingCalls.map((c) => ({
      id: c.id || undefined,
      type: 'function',
      function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args || {}) }
      }));
      chat.push(turn);
      pendingCalls = [];
      segmentText = '';
      segmentReasoning = '';
      segmentImages = [];
      };
      for (const ev of nestedEvents) {
      const d = ev.data || {};
      if (ev.name === 'image') {
      if (pendingCalls.length) flushSegment();
      // Store the pixels once, on r.content. The nested turn keeps a
      // pointer so the settled card renders it in place without a second
      // base64 copy in the persisted row.
      segmentImages.push({ type: 'image', mimeType: d.mimeType, contentIndex: nestedImageParts.length });
      nestedImageParts.push(d);
      } else if (ev.name === 'message' && typeof d.delta === 'string') {
      if (pendingCalls.length) flushSegment();
      segmentText += d.delta;
      } else if (ev.name === 'reasoning' && typeof d.delta === 'string') {
      if (pendingCalls.length) flushSegment();
      segmentReasoning += d.delta;
      } else if (ev.name === 'assistant_turn_end') {
      if (pendingCalls.length) flushSegment();
      } else if (ev.name === 'tool_call') {
      pendingCalls.push({ id: d.id, name: d.name, args: d.args });
      } else if (ev.name === 'tool_result') {
      flushSegment();
      chat.push({
        role: 'tool',
        tool_call_id: d.id || undefined,
        name: d.name,
        content: typeof d.result === 'string' ? d.result : JSON.stringify(d.result)
      });
      // webpreview's screenshot is a user-only preview (see line ~387);
      // never forward it as a model vision part.
      if (d.name !== 'webpreview') {
        for (const block of rawImageBlocks(d.result)) nestedImageParts.push(block);
      }
      }
      }
      flushSegment();
      }
      const r = {
      ok: !!(nested && nested.ok), text, chat, toolEvents: nestedToolEvents,
      // Cache reads span all own rounds; promptTokens tracks context instead.
      usage: nested && nested.usage ? { ...nested.usage, billedPromptTokens: mirror.billedPromptTokens } : null,
      providerCost: nested && nested.providerCost != null ? nested.providerCost : mirror.providerCost,
      totalCost: nested && nested.totalCost != null ? nested.totalCost : (runCostKnown ? forwarded.cost : null),
      model: nestedModelRef
      };
      if (!r.ok) {
        r.error = nested && nested.error ? Object.assign({}, nested.error) : { code: 'ESUBAGENT', message: 'subagent failed' };
        // The nested error text is written for a person ("Try again", "raise
        // the chat's max output tokens"). Tell the parent model what it can do.
        if (r.error.code !== 'EABORTED') {
          r.error.hint = r.error.code === 'ETRUNCATED'
            ? 'The subagent ran out of output tokens while writing a tool call. Call subagent again with a smaller, more focused task.'
            : 'The subagent failed before finishing; its partial work is in `chat`. You may call subagent again (narrow the task if it was large) or continue without it.';
        }
      }
      // Record WHICH agent ran, when one was named. The name is not derivable
      // from the nested transcript (an agent's system message is its
      // instructions, not its name), and only the delegated call knows it, so
      // it has to ride the result payload or the chat card cannot say which
      // agent answered. Omitted entirely for a generic delegation.
      if (agentName) r.agent = agentName;
      if (onTheFly.name) r.name = onTheFly.name;
      // Carry the subagent's generated pictures on the result `content`, in
      // the same `{ type:'image', data, mimeType }` shape read_file's image
      // path and MCP image results emit, so
      // the parent's toolResultImageParts(exec.result) (line ~387) attaches
      // them as a vision message and postToolImageMessages paints the
      // delegated artwork for the main agent. Without this the pixels lived
      // only in the nested transcript and the main agent never saw them.
      if (nestedImageParts.length) r.content = nestedImageParts;
      // Commit the run. The round reports above already billed every nested
      // round, so this only adds what they missed — a run whose rounds
      // never reported usage, or a cost estimate that only became
      // resolvable from the full result — and marks the run as counted so
      // delegatedCostTotal() can be known again.
      if (run.finalized) return { ok: false, result: { error: { code: 'EABORTED', message: 'run already finalized' } } };
      const finalCost = delegatedCostForResult(r);
      reportDelegatedUsage({ promptTokens: Math.max(0, (r.usage?.promptTokens || 0) - forwarded.promptTokens), completionTokens: Math.max(0, (r.usage?.completionTokens || 0) - forwarded.completionTokens) });
      if (finalCost != null) {
        runCostKnown = true;
        if (finalCost > forwarded.cost) {
          reportDelegatedUsage({
            cost: finalCost - forwarded.cost,
            modelId: nestedModelRef ? nestedModelRef.id : undefined,
            callId: (callOpts && callOpts.callId) || undefined
          });
          forwarded.cost = finalCost;
        }
      }
      reportDelegatedUsage({ complete: true, ok: !!(nested && nested.ok), costKnown: runCostKnown });
      return { ok: !!(nested && nested.ok), content: JSON.stringify(r), result: r };
      }
    }

    // Native ask_user tool. The runner is a thin shim: it folds the
    // user's structured answer (carried on callOpts.answerPayload, set
    // by the authorization gate above) into a { ok, content, result }
    // triple the AI client returns to the model. The actual user
    // interaction rides the `ask_user_required` SSE event; the chat
    // UI is the only thing that ever sees the question payload.
    if (name === 'ask_user') {
      let askMod;
      try { askMod = require('./tools/ask.js'); }
      catch (e) {
        const r = { error: { code: 'EMODULE', message: 'ask_user tool module unavailable: ' + (e.message || e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      let validated;
      try { validated = askMod.validateArgs(args); }
      catch (e) {
        const r = { error: { code: e.code || 'EBADINPUT', message: e.message } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      // The deny path passes { cancelled: true } explicitly. Any other
      // missing payload means the gate resolved without prompting — a
      // bug, not a user dismissal — so surface it as an internal error
      // the model can report instead of a silent "cancelled".
      const payload = (callOpts && callOpts.answerPayload);
      if (!payload) {
        const r = { error: { code: 'ENOANSWER', message: 'ask_user resolved without a user answer; the question was not shown or the session was stale. Ask the user again.' } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      const validValues = new Set(validated.options.map((option) => option.value));
      const hasChoice = Object.prototype.hasOwnProperty.call(payload, 'choice');
      let choice = '';
      if (Array.isArray(payload.choice)) {
      if (!validated.multiSelect || payload.choice.some((value) => typeof value !== 'string' || !validValues.has(value))) {
      const r = { error: { code: 'EBADINPUT', message: 'ask_user choice must contain only valid option values' } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      choice = Array.from(new Set(payload.choice));
      } else if (typeof payload.choice === 'string') {
      if (payload.choice && !validValues.has(payload.choice)) {
      const r = { error: { code: 'EBADINPUT', message: 'ask_user choice must match an option value' } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      choice = payload.choice;
      } else if (hasChoice && payload.choice != null) {
      const r = { error: { code: 'EBADINPUT', message: 'ask_user choice must be a string or array' } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      const extra = askMod.clampExtra(payload && typeof payload.extra === 'string' ? payload.extra : '');
      const cancelled = !!(payload && payload.cancelled);
      if (!cancelled && !choice && !extra) {
      const r = { error: { code: 'EBADINPUT', message: 'ask_user answer must select a valid option or include a note' } };
      return { ok: false, content: JSON.stringify(r), result: r };
      }
      const out = askMod.buildResult({
        choice,
        extra,
        options: validated.options,
        multiSelect: validated.multiSelect,
        cancelled
      });
      return { ok: out.ok, content: out.content, result: out.result };
    }

    // Native list_features tool — returns the full structured feature
    // state for the current project and chat. Read-only metadata: it never
    // shows an approval card, but the `mouaif` family's `off` (or its own
    // leaf override) hides it and is enforced here too, so a hand-crafted
    // REST call cannot read state a disabled tool must not answer.
    if (name === 'list_features') {
    let af;
    try { af = require('./agentFeatures.js'); }
    catch (e) {
      const r = { error: { code: 'EMODULE', message: 'agentFeatures module unavailable: ' + (e.message || e) } };
      return { ok: false, content: JSON.stringify(r), result: r };
    }
    return await af.dispatchListFeatures(args, {
      projectDir: callOpts && callOpts.projectDir,
      chatId: callOpts && callOpts.chatId,
      chat: callOpts && callOpts.chat
    });
    }

    // Native report_progress tool — validates args, emits a
    // progress_update SSE event so the frontend can show a live
    // progress bar, and returns the structured data to the model.
    if (name === 'report_progress') {
      let progMod;
      try { progMod = require('./tools/progress.js'); }
      catch (e) {
        const r = { error: { code: 'EMODULE', message: 'report_progress tool module unavailable: ' + (e.message || e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      let validated;
      try { validated = progMod.validateArgs(args); }
      catch (e) {
        const r = { error: { code: e.code || 'EBADINPUT', message: e.message } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      // Emit progress_update SSE event for the frontend.
      if (callOpts && callOpts.onEvent && typeof callOpts.onEvent === 'function') {
        callOpts.onEvent('progress_update', {
          callId: (callOpts && callOpts.callId) || null,
          title: validated.title,
          current: validated.current,
          total: validated.total,
          status: validated.status,
          message: validated.message || ''
        });
      }
      return progMod.buildResult(validated);
    }

    // Native file operations, including grouped reads and edits, share
    // the same path-safety, size-cap and authorization story.
    if (require('./tools/files.js').isFileToolName(name)) {
      let ft;
      try { ft = require('./tools/files.js'); }
      catch (e) {
        const r = { error: { code: 'EMODULE', message: 'file tools module unavailable: ' + (e.message || e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      return await ft.runFileTool(name, {
      projectDir: workingDir,
      settingsProjectDir: callOpts && callOpts.projectDir,
      chatId: callOpts && callOpts.chatId,
      args,
      signal: callOpts && callOpts.signal,
      settings: callOpts && callOpts.appSettings,
      toolOutput: callOpts && callOpts.toolOutput
      });
    }

    // Native web-preview tool: opens a URL in the debug Chrome and
    // returns a small JPEG screenshot of what is on the page. The
    // chat UI renders it as a thumbnail card; tapping the card
    // opens a full-screen modal with a close button. Authorize is
    // handled by the dispatch gate above (it treats `webpreview` as
    // a native family like the others), so the runner does not see
    // a denial again — it just runs.
    if (name === 'webpreview') {
      let wp;
      try { wp = require('./tools/webpreview.js'); }
      catch (e) {
        const r = { error: { code: 'EMODULE', message: 'webpreview tool module unavailable: ' + (e.message || e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      try {
const out = await wp.runWebpreview({
url: args && args.url,
viewport: args && args.viewport,
mode: args && args.mode,
title: args && args.title,
signal: callOpts && callOpts.signal
});
require('./previewLinks.js').recordFromResult(callOpts && callOpts.projectDir, out);
return out;
} catch (e) {
const r = { error: { code: 'EWEBPREVIEW', message: e.message || String(e) } };
return { ok: false, content: JSON.stringify(r), result: r };
}
    }

    // MCP tools (mcp__<serverSlug>__<toolName>).
    if (callOpts && callOpts.projectDir) {
      let mcpMod;
      try { mcpMod = require('./mcp.js'); }
      catch (e) {
        const r = { error: { code: 'EMODULE', message: 'MCP module unavailable: ' + (e.message || e) } };
        return { ok: false, content: JSON.stringify(r), result: r };
      }
      const parsed = mcpMod.parseServerSlugAndToolName(name);
if (parsed) {
let error = null;
let out;
try {
out = await mcpMod.callTool(callOpts.projectDir, parsed.serverSlug, parsed.toolName, args, {
  // Stop cancels the call (and the SDK sends notifications/cancelled).
  // The request timeout comes from the MCP authorization block inside
  // callTool, not callOpts.toolTimeoutMs: the gate's 30 s default is a
  // shell default and would silently halve the MCP 60 s default.
  signal: callOpts.signal
});
} catch (e) {
error = {
code: (e && e.code) || 'EMCP_RPC',
message: (e && e.message) || String(e)
};
if (e && e.serverSlug) error.serverSlug = e.serverSlug;
if (e && e.toolName) error.toolName = e.toolName;
      out = { ok: false, content: [{ type: 'text', text: 'MCP error: ' + (error.message || error.code) }], isError: true };
    }
    // MCP servers may report an error as a normal result with isError=true.
    // Give that path the same typed envelope as a thrown transport/RPC error.
    if (!out.ok && !error) {
      const text = Array.isArray(out.content)
        ? out.content.find((block) => block && block.type === 'text' && block.text)
        : null;
      error = {
        code: 'EMCP_RPC',
        message: (text && text.text) || 'MCP tool failed',
        serverSlug: parsed.serverSlug,
        toolName: parsed.toolName
      };
    }
    const result = {
      content: out.content,
      isError: !!out.isError,
      serverSlug: parsed.serverSlug,
      toolName: parsed.toolName
    };
    if (error) result.error = error;
return { ok: !!out.ok, content: JSON.stringify(result), result };
}
    }

    // Unknown tool.
    const r = { error: { code: 'EUNKNOWN_TOOL', message: 'Unknown tool: ' + name } };
    return { ok: false, content: JSON.stringify(r), result: r };
  }
} // end streamChat

module.exports = {
  requestPreferences,
  applyPreferences,
  streamChat,
  // the advertised tool list; also read by the chat tool preview
  collectToolSpecs,
  requestedSubagentModel,
  // the per-chat allowlist matcher, exported for tests
  toolListed,
  runSingleToolCall,
  // The read-only tools the loop answers without an approval card, so
  // scripts/test-tool-groups.mjs can assert no other tool skips the gate.
  NO_PROMPT_TOOLS,
  // byte-stream helpers, re-exported for tests through src/ai.js
  parseSSEFrame,
  readSSE,
  readNDJSON,
  // OpenAI prompt-cache routing key derivation, exported for tests
  promptCacheKeyFor,
  reminderFoldsIntoSystemPrefix,
  // one turn's provider request; also used by the adding mouaif of a shared
  // project to serve a borrowed call (src/share.js)
  buildUpstreamRequest
};

