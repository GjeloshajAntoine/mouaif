'use strict';

// Only rearrange the already-authorized declarations. Names stay globally
// unique so dispatch and persisted calls still use the local tool identity.
const eager = new Set(['shell', 'read_file', 'write_file', 'edit_file', 'list_files', 'search_files',
  'ask_user', 'report_progress', 'activate_skill', 'skip_notification', 'subagent']);
const families = new Map(require('./toolGroups').groups().flatMap(g => g.tools.map(name => [name, g.id.replace(/-/g, '_')])));

function family(name) {
  const server = /^mcp__([a-zA-Z0-9_-]+?)__/.exec(name)?.[1];
  return server ? `mcp_${server}`.slice(0, 64) : families.get(name) || 'utilities';
}

function arrange(body) {
  const tools = body.tools;
  if (tools.length < 12 || tools.some(t => t.name === 'discover_tool')) return;
  const direct = [], groups = new Map(), membership = new Map();
  for (const tool of tools) {
    if (eager.has(tool.name)) { direct.push(tool); continue; }
    const name = family(tool.name);
    if (!groups.has(name)) groups.set(name, { type: 'namespace', name, description: `${name} tools`, tools: [] });
    groups.get(name).tools.push({ ...tool, defer_loading: true });
    membership.set(tool.name, name);
  }
  if (!groups.size) return;
  body.tools = [...direct, { type: 'tool_search' }, ...groups.values()];
  for (const item of body.input) {
    if (item.type === 'function_call' && membership.has(item.name)) item.namespace = membership.get(item.name);
  }
}

// Retry only a rejected declaration, before any stream or tool execution.
async function flattenRejected(body, response) {
  if (response.status !== 400 || !body.tools?.some(t => t.type === 'tool_search')) return null;
  let text;
  try { text = await response.clone().text(); } catch { return null; }
  if (!/tool_search|defer_loading|namespace|unsupported tool type|"param"\s*:\s*"tools(?:\[|\")/i.test(text)) return null;
  const tools = body.tools.flatMap(tool => {
    if (tool.type === 'tool_search') return [];
    if (tool.type !== 'namespace') return [tool];
    return tool.tools.map(({ defer_loading, ...fn }) => fn);
  });
  const input = body.input.map(({ namespace, ...item }) => item);
  return { ...body, tools, input };
}

module.exports = { arrange, flattenRejected };
