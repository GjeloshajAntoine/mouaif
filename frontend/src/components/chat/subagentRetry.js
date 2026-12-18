import { coerceToolResult, isSubagentTool } from './tools.js';

export function subagentFailure(result) {
  const error = result?.error;
  if (!error || error.code === 'EABORTED' || result.code === 'EABORTED' || result.state === 'cancelled') return null;
  return typeof error === 'string' ? { message: error } : error;
}

// A fresh delegation, not a replay of the original user message. Don't copy
// provider error bodies or turn-local group handles into the user's prompt.
export function subagentRetryPrompt(args) {
  if (typeof args?.task !== 'string' || !args.task.trim()) return '';
  const lines = ['The subagent call failed. Run it again with the subagent tool, using the same task:', '', args.task.trim()];
  for (const [field, label] of [['context', 'Context:\n'], ['agent', 'Use agent: '], ['name', 'Name: '],
    ['instructions', 'Instructions:\n'], ['providerId', 'Provider: '], ['modelId', 'Model: ']]) {
    if (typeof args[field] === 'string' && args[field].trim()) lines.push('', label + args[field].trim());
  }
  if (Array.isArray(args.images) && args.images.length) lines.push('', 'Image refs: ' + JSON.stringify(args.images));
  return lines.join('\n');
}

// Saved rows retain toolEvents even when the much larger chat array is
// loaded lazily. Prefer one representation, never count both copies.
export function nestedFailures(result, depth = 1) {
  if (depth > 64) return [];
  const calls = new Map();
  const results = new Map();
  const call = (id, name, args) => {
    if (isSubagentTool(name)) calls.set(id, coerceToolResult(args));
  };
  const settle = (id, name, raw) => {
    if (isSubagentTool(name)) results.set(id, coerceToolResult(raw));
  };
  if (Array.isArray(result?.chat)) {
    for (const turn of result.chat) {
      if (turn?.role === 'tool') settle(turn.tool_call_id, turn.name, turn.content);
      if (!Array.isArray(turn?.tool_calls)) continue;
      for (const tc of turn.tool_calls) {
        if (!tc) continue;
        const fn = tc.function || tc;
        call(tc.id || fn.id, fn.name, fn.arguments ?? tc.args);
      }
    }
  } else if (Array.isArray(result?.toolEvents)) {
    for (const event of result.toolEvents) {
      const { name, data } = event || {};
      if (name === 'tool_call') call(data?.id, data?.name, data?.args);
      if (name === 'tool_result') settle(data?.id, data?.name, data?.result);
    }
  }
  const failures = [];
  for (const [id, child] of results) {
    const error = subagentFailure(child);
    if (error) failures.push({ id, error, args: calls.get(id) });
    failures.push(...nestedFailures(child, depth + 1));
  }
  return failures;
}

// Use message identity, not mounted cards: the virtual list can unmount
// both the last user bubble and a settled subagent while the model writes.
export function latestSubagentFailures(messages) {
  const calls = new Map();
  const results = new Map();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') break;
    if (m.role !== 'tool' || !isSubagentTool(m.name)) continue;
    if (m.phase === 'call') calls.set(m.toolCallId, m.args);
    if (m.phase === 'result' && !results.has(m.toolCallId)) results.set(m.toolCallId, m);
  }
  const failures = [];
  for (const [id, m] of results) {
    const r = coerceToolResult(m.content);
    const add = (error, args, nestedId) => {
      const prompt = error && subagentRetryPrompt(args);
      if (prompt) failures.push({ id, nestedId, message: error.message || error.code, prompt });
    };
    add(subagentFailure(r), calls.get(id) || m.args);
    for (const child of nestedFailures(r)) add(child.error, child.args, child.id);
  }
  return failures.reverse();
}
