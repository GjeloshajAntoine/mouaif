// Display helpers only: authorization continues to be owned by the server.
const TITLES = {
  shell: 'Run command', group_cli: 'Run commands', subagent: 'Delegate task',
  read_file: 'Read file', list_files: 'List files', search_files: 'Search files', write_file: 'Write file', edit_file: 'Edit file',
  group_read: 'Read files', group_edit: 'Edit files', list_chats: 'List chats', get_chat: 'Read chat', create_chat: 'Create chat',
  update_chat: 'Update chat', change_working_folder: 'Change working folder', search_models: 'Search models', start_chat: 'Start chat',
  delete_chat: 'Delete chat', search_chats: 'Search chats', attach_chat_image: 'Attach image', list_artifacts: 'List artifacts', read_artifact: 'Read artifact', save_artifact: 'Save artifact', delete_artifact: 'Delete artifact', export_artifact: 'Export artifact', list_chat_attachments: 'List chat images',
  get_settings: 'Read settings', update_settings: 'Change settings', list_projects: 'List projects', get_app_info: 'Read app info',
  restart_app: 'Restart app', cli_read: 'Read your terminal', cli_send: 'Type in your terminal', schedule_wake: 'Schedule a wake-up', schedule_list: 'List wake-ups', schedule_cancel: 'Cancel wake-up', webhook_create: 'Create a webhook', webhook_status: 'Read the webhook', webhook_delete: 'Delete the webhook', hook_create: 'Add a hook', hook_list: 'List hooks', hook_delete: 'Delete a hook', run_start: 'Start a long-running run', run_status: 'Read run status', run_end: 'End the run', show_chat_app: 'Show Chat App', create_mcp_app: 'Create MCP App', task: 'Update tasks', webpreview: 'Open preview',
  subagent_messages: 'Read worker messages', subagent_status: 'Check worker', subagent_stop: 'Stop worker', subagent_send: 'Message worker',
  subagent_group_create: 'Create worker group', subagent_group_update: 'Update worker group', subagent_publish: 'Share note',
  subagent_read: 'Read shared note', subagent_group_status: 'Check worker group', subagent_decision: 'Propose group decision', subagent_conflict: 'Report group conflict'
};
const SECRET = /api.?key|authorization|password|secret|token|cookie|credential/i;
function redacted(value, depth = 0, budget = { nodes: 0, chars: 60000 }) {
  if (depth > 6 || ++budget.nodes > 2000 || budget.chars <= 0) return '[detail capped]';
  if (typeof value === 'string') {
    const cap = Math.min(12000, budget.chars); budget.chars -= Math.min(value.length, cap);
    return value.length > cap ? value.slice(0, cap) + '\n[preview capped]' : value;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redacted(item, depth + 1, budget))
    .concat(value.length > 50 ? ['[additional items capped]'] : []);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    return Object.fromEntries(entries.slice(0, 60).map(([key, item]) =>
      [key, SECRET.test(key) ? '[redacted]' : redacted(item, depth + 1, budget)])
      .concat(entries.length > 60 ? [['[preview]', 'additional fields capped']] : []));
  }
  return value;
}
function compactValue(v) {
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
const CHAT_TARGET_TOOLS = new Set(['get_chat', 'update_chat', 'change_working_folder', 'start_chat', 'delete_chat', 'attach_chat_image', 'list_chat_attachments']);
export function approvalTitle(request) {
  const args = request.details?.args || request.args || {};
  if ((request.tool === 'show_chat_app' || request.tool === 'create_mcp_app') && args.request !== undefined) return 'Prepare app draft';
  if ((request.tool === 'show_chat_app' || request.tool === 'create_mcp_app') && args.message !== undefined) return 'Message Chat App';
  if ((request.tool === 'show_chat_app' || request.tool === 'create_mcp_app') && args.relink !== undefined) return 'Change Chat App data';
  if ((request.tool === 'show_chat_app' || request.tool === 'create_mcp_app') && args.path !== undefined && args.source !== undefined) return 'Update Chat App';
  // The first terminal call in a chat asks for access, not for this one call.
  if (request.details?.cliAccess) return 'Use your terminal';
  if (request.tool === 'task') return ({ list: 'List tasks', create: 'Create task', update_progress: 'Update task', complete: 'Complete task' })[args.action] || 'Manage task';
  if (request.tool === 'subagent_group_update') return ({ approve: 'Approve group decision', reject: 'Reject group decision', arbitrate: 'Arbitrate group conflict', cancel: 'Cancel worker group' })[args.action] || 'Update worker group';
  if (request.tool === 'export_artifact' && args.imageRef !== undefined) return 'Export chat image';
  if (request.tool === 'subagent_read' && !args.name) return 'List shared notes';
  if (request.tool === 'subagent_status' && !args.callId) return 'Check all workers';
  if (request.tool === 'subagent_group_status' && !args.groupId) return 'Check worker groups';
  const count = args.edits?.length || (request.tool === 'group_read' && args.files?.length) || args.commands?.length || (request.tool === 'subagent_group_create' && args.members?.length);
  const title = TITLES[request.tool] || request.tool.replace(/^mcp__/, '').replace(/__/g, ' · ').replace(/_/g, ' ');
  return count ? title + ' (' + count + ')' : title;
}
function shortGroupId(id) {
  const s = String(id || '');
  return /^group-[0-9a-f]{8}-/i.test(s) ? s.slice(0, 14) + '…' : s;
}
export function approvalText(request) {
  const details = request.details || {};
  const args = redacted(details.args || request.args) || {};
  const tool = request.tool || '';
  const lines = [];
  if (tool === 'cli_read' || tool === 'cli_send') {
    // The server's description: the reason, the terminal, the first input
    // (src/tools/cliSession.js describeRequest), or the one input to send.
    lines.push(request.summary || '');
  } else if (tool === 'hook_create') {
    // The server's own description: what runs, when, where, the command or
    // script verbatim, and that it persists (src/tools/hooks.js describe()).
    lines.push(request.summary || '');
  } else if (tool === 'shell') {
    lines.push(args.cmd || request.cmd || request.summary || '');
  } else if (tool === 'group_cli' && Array.isArray(args.commands)) {
    lines.push(args.commands.map((entry, i) => !entry || typeof entry !== 'object' ? String(entry)
      : (i + 1) + '. ' + (entry.cmd || entry.command || '(missing command)') + (entry.async || args.async ? ' [background]' : '')).join('\n'));
  } else if (tool === 'edit_file') {
    if (args.path || args.file) lines.push(String(args.path || args.file));
    lines.push('- ' + String(args.oldText || '') + '\n+ ' + String(args.newText || ''));
  } else if (tool === 'write_file') {
    const tag = details.fileExists === true ? ' (overwrite)' : details.fileExists === false ? ' (new file)' : '';
    lines.push(String(args.path || args.file || '') + tag);
    if (args.content) lines.push(String(args.content));
  } else if (tool === 'read_file') {
    const range = args.startLine != null || args.endLine != null ? ' :' + (args.startLine || 1) + '-' + (args.endLine || 'end') : '';
    lines.push(String(args.path || args.file || '') + range);
  } else if (tool === 'search_files') {
    lines.push([args.path, args.query].filter(Boolean).join(': ') + (args.include ? ' (' + args.include + ')' : ''));
  } else if (tool === 'list_files') {
    lines.push(args.pattern || 'all files');
  } else  if (tool === 'group_read' || tool === 'group_edit') {
    const list = args[tool === 'group_read' ? 'files' : 'edits'] || [];
    lines.push(list.map(x => {
      if (!x) return '?';
      const p = x.path || x.file || '?';
      return tool === 'group_edit' && (x.oldText != null || x.newText != null)
        ? p + '\n- ' + String(x.oldText || '') + '\n+ ' + String(x.newText || '')
        : p;
    }).join('\n'));
  } else if (tool === 'export_artifact' && args.imageRef !== undefined) {
    const image = request.images?.[0];
    lines.push((image?.name || args.imageRef) + (image?.missing ? ' (missing)' : '') + ' → ' + args.path);
    if (image?.name) lines.push(args.imageRef);
  } else if (tool === 'delete_chat') {
    const t = details.targetChat;
    lines.push('Delete "' + (t ? t.title + '" (' + t.id + ')' : (args.chatId || 'chat') + '"') + ' permanently');
  } else if (tool === 'change_working_folder') {
    lines.push('Chat: ' + (args.chatId || details.targetChat?.id || 'current') + ' → ' + (details.workingDirectory || request.projectDir || '.') + ' (' + (args.directory || '.') + ')');
  } else if (tool === 'subagent') {
    const meta = [args.name ? String(args.name) : '', args.agent ? '@' + args.agent : '', args.memberId ? 'member: ' + args.memberId : '', args.groupId ? shortGroupId(args.groupId) : '', args.background ? 'background' : ''].filter(Boolean).join(' · ');
    if (meta) lines.push(meta);
    // On-the-fly instructions are the run's persona: show them before it starts.
    if (typeof args.instructions === 'string' && args.instructions.trim()) lines.push('Instructions: ' + args.instructions.trim());
    lines.push(args.task || request.summary || '');
  } else if (tool === 'subagent_group_create') {
    lines.push((args.name ? args.name + ' — ' : '') + (args.objective || ''));
    for (const m of (Array.isArray(args.members) ? args.members : [])) {
      if (!m || typeof m !== 'object') continue;
      const deps = Array.isArray(m.dependsOn) && m.dependsOn.length ? ' (after ' + m.dependsOn.join(', ') + ')' : '';
      const owns = Array.isArray(m.owns) && m.owns.length ? ' [' + m.owns.join(', ') + ']' : '';
      lines.push('• ' + (m.memberId || '?') + ': ' + (m.role || '') + deps + owns);
    }
  } else if (tool === 'subagent_group_update') {
    lines.push([args.action ? args.action.toUpperCase() : '', args.name, args.groupId ? '(' + shortGroupId(args.groupId) + ')' : ''].filter(Boolean).join(' '));
    if (args.contract) lines.push(String(args.contract));
  } else if (tool === 'subagent_group_status') {
    lines.push(args.groupId ? 'Group ' + shortGroupId(args.groupId) : 'All active worker groups');
  } else if (tool === 'subagent_status') {
    lines.push(args.callId ? 'Worker ' + args.callId : 'All active workers');
  } else if (tool === 'subagent_messages') {
    const range = [args.since ? 'since #' + args.since : '', args.limit ? 'limit ' + args.limit : ''].filter(Boolean).join(', ');
    lines.push('Worker ' + (args.callId || '?') + (range ? ' (' + range + ')' : ''));
  } else if (tool === 'subagent_send') {
    lines.push('To ' + (args.callId || 'worker') + ': ' + (args.message || ''));
  } else if (tool === 'subagent_stop') {
    lines.push('Stop worker ' + (args.callId || ''));
  } else if (tool === 'subagent_publish') {
    lines.push((args.name ? args.name + ': ' : '') + (args.summary || ''));
    if (Array.isArray(args.files) && args.files.length) lines.push('Files: ' + args.files.join(', '));
  } else if (tool === 'subagent_read') {
    lines.push(args.name ? 'Note: ' + args.name : 'List all shared notes');
  } else if (tool === 'subagent_decision') {
    lines.push((args.name || 'decision') + (args.groupId ? ' (' + shortGroupId(args.groupId) + ')' : '') + ': ' + (args.proposal || ''));
  } else if (tool === 'subagent_conflict') {
    const who = Array.isArray(args.members) && args.members.length ? ' [' + args.members.join(', ') + ']' : '';
    lines.push((args.name || 'conflict') + who + (args.groupId ? ' (' + shortGroupId(args.groupId) + ')' : '') + ': ' + (args.summary || ''));
  } else if (tool === 'webpreview') {
    lines.push([args.url || request.summary, args.viewport, args.mode].filter(Boolean).join(' · '));
  } else {
    if (details.targetChat && CHAT_TARGET_TOOLS.has(tool)) {
      lines.push('Chat: ' + details.targetChat.title + ' (' + details.targetChat.id + ')');
    }
    const entries = Object.entries(args).filter(([k, v]) => v !== undefined && !(k === 'chatId' && details.targetChat?.id === v));
    if (entries.length) lines.push(entries.map(([k, v]) => k + ': ' + compactValue(v)).join(' · '));
    else if (request.summary || request.cmd) lines.push(request.summary || request.cmd);
    if (details.before) lines.push('before: ' + compactValue(redacted(details.before)));
  }
  if (details.workingDirectory && request.projectDir && details.workingDirectory !== request.projectDir && tool !== 'change_working_folder') {
    lines.push('cwd: ' + details.workingDirectory);
  }
  const out = lines.filter(Boolean).join('\n');
  return out || 'No arguments.';
}
export function permissionExplanation(request, familyMembers = []) {
  const members = request.details?.permissionScope || (familyMembers.length ? familyMembers : [request.tool]);
  return 'Session: ' + request.tool + ' · Always: ' + members.join(', ');
}
