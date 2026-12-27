'use strict';

// Chat + message REST handlers, including the SSE streaming loop
// (handleChatStream). Extracted from the original single-file
// http-server.js so no file stays above ~2 000 lines. Shared state
// (runningChats, runningChatCancels) and helpers live in
// src/server-shared.js.

const {
sendJSON,
qs,
readJsonOr400,
runningKey,
runningChats,
runningChatCancels,
resolveModel,
settings,
chats,
messages,
trace,
push,
usage,
promptProfiles,
prompts,
agentFiles,
agentSkills,
agentFeatures,
tags,
ai,
liveChat,
safeDecode
} = require('./server-shared.js');
const { resolveNotificationPrefs } = require('./notifications.js');
const { notifyAttention } = require('./attention-push.js');
const { supportsOpenAIToolLoop } = require('./providerShapes.js');
const { replaysThinkingBlocks } = require('./ai-endpoints.js');
const replayWire = require('./replayWire.js');


// resolveNotificationPrefs(saved) now lives in src/notifications.js so the
// access sign-in push and the chat streaming push resolve the same
// preferences (status, authorization, quickActions, and the login alert).
// See that module for the legacy-key fallbacks.


async function handleChats(req, res, parsed, sessionToken, lifecycle = {}) {
const urlPath = parsed.pathname;

  const method = req.method;
  const q = parsed.query || {};

  function chatError(e) {
    if (e && e.code === 'MOUAIF_PROJECT_PARSE_ERROR') return 422;
    if (e && e.code === 'EBADINPUT') return 400;
    return 500;
  }

  function readProjectDir(body) {
    const fromQuery = qs(q, 'projectDir');
    const fromBody = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    const dir = fromQuery || fromBody;
    if (!dir) return null;
    return dir;
  }

  // GET /api/chats?projectDir=<abs>[&offset=0&limit=20]
  if (urlPath === '/api/chats' && method === 'GET') {
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    const offset = Math.max(0, parseInt(typeof q.offset === 'string' ? q.offset : '0', 10) || 0);
    const limitRaw = parseInt(typeof q.limit === 'string' ? q.limit : '0', 10) || 0;
    const limit = limitRaw > 0 ? Math.min(limitRaw, 100) : 0;
    try {
      // `filter=draft|recurring|webhook|hooks` narrows the card to chats that hold a draft or
      // that have a recurring task; paging and `total` follow the filter.
      const filter = qs(q, 'filter');
      let scope = {};
      if (filter === 'draft') scope = { only: 'draft' };
      else if (filter === 'recurring') {
        scope = { only: 'ids', ids: require('./schedules.js').sharedStore().recurringChatIds(dir) };
      }
      else if (filter === 'webhook') {
        scope = { only: 'ids', ids: require('./webhooks.js').sharedStore().chatIds(dir) };
      }
      else if (filter === 'hooks') scope = { only: 'ids', ids: hookChatIds(dir) };
      const page = chats.listChats(dir, Object.assign({ offset, limit }, scope));
const total = limit > 0 ? chats.countChats(dir, scope) : page.length;
// Chat cost totals are persisted on chat metadata when cost-bearing
// messages are written. Listing chats never scans message_store.
// `messageCount` is a per-page bulk COUNT (one indexed GROUP BY), so the
// project card can flag a draft-only chat — persisted messages === 0 —
// without any N+1 query and without sending transcript text down.
//
// List rows are summaries (src/chatdb.js#LIST_COLUMNS): a chat's
// `draftSnippet` + `hasDraftImage` stand in for the `draft` and
// `draftAttachments` bodies, which can run to megabytes when a picture sits
// in the composer. The card only previews the draft, so the bodies stay in
// SQLite until a single-chat read (GET /api/chats/:id) asks for them.
const pageCounts = messages.projectMessageCounts(dir, page.map((c) => c.id));
// `recurring` marks the rows that have a pending recurring task (the row's icon).
const recurringIds = new Set(require('./schedules.js').sharedStore().recurringChatIds(dir));
// `webhook` marks the rows that have a webhook (docs/features/webhook-turns.md).
const webhookIds = webhookChatIds(dir);
// `hooks` marks the rows that have hooks of their own (docs/features/hooks.md).
const hookIds = new Set(hookChatIds(dir));
for (const c of page) {
if (runningChats.has(runningKey(dir, c.id))) c.running = true;
if (recurringIds.has(c.id)) c.recurring = true;
if (webhookIds.has(c.id)) c.webhook = true;
if (hookIds.has(c.id)) c.hooks = true;
c.messageCount = pageCounts[c.id] || 0;
}
      return sendJSON(res, 200, {
        chats: page,
        total,
        offset,
        limit: limit || page.length
      });
    } catch (e) {
      return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/search?projectDir=<abs>&q=<term>[&limit=20]
  //
  // The project card's magnifier. The term is matched against chat titles,
  // composer drafts, and persisted message text; the response is the same
  // chat-list summary rows with two extra fields (`matchField`, `snippet`).
  // A blank `q` is an empty result, not an error: clearing the field is how
  // the user leaves search, and it must not produce a failed request.
  if (urlPath === '/api/chats/search' && method === 'GET') {
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    const term = qs(q, 'q').trim();
    const limitRaw = parseInt(typeof q.limit === 'string' ? q.limit : '0', 10) || 0;
    const limit = limitRaw > 0 ? limitRaw : 20;
    try {
    const found = term ? chats.searchChats(dir, term, { limit }) : [];
    // Same enrichment the chat list applies (see the GET /api/chats branch):
    // the card infers "draft-only" from `messageCount`, and a search result
    // renders through that same path, so the fields must be present. One
    // bulk COUNT for the whole page, and the response-only liveness flag.
    const pageCounts = messages.projectMessageCounts(dir, found.map((c) => c.id));
    const recurringIds = new Set(require('./schedules.js').sharedStore().recurringChatIds(dir));
    const webhookIds = webhookChatIds(dir);
    const hookIds = new Set(hookChatIds(dir));
    for (const c of found) {
      if (runningChats.has(runningKey(dir, c.id))) c.running = true;
      if (recurringIds.has(c.id)) c.recurring = true;
      if (webhookIds.has(c.id)) c.webhook = true;
      if (hookIds.has(c.id)) c.hooks = true;
      c.messageCount = pageCounts[c.id] || 0;
    }
    return sendJSON(res, 200, { chats: found, query: term, total: found.length });
    } catch (e) {
    return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id?projectDir=<abs>
  let m = urlPath.match(/^\/api\/chats\/([^/]+)$/);
  if (m && method === 'GET') {
    const id = safeDecode(m[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      const chat = chats.getChat(dir, id);
      if (!chat) return sendJSON(res, 404, { error: 'Chat not found', id });
      // Response-only liveness marker (never persisted on the record).
      if (runningChats.has(runningKey(dir, id))) chat.running = true;
      return sendJSON(res, 200, { chat });
    } catch (e) {
      return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // POST /api/chats   body: { projectDir, title?, trace?, promptSize?, promptId? }
if (urlPath === '/api/chats' && method === 'POST') {
const body = await readJsonOr400(req, res);
if (!body) return;
const dir = readProjectDir(body);
if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
try {
if (body.promptId != null && body.promptId !== '') {
if (typeof body.promptId !== 'string' || !prompts.getPrompt(dir, body.promptId)) {
return sendJSON(res, 400, { error: 'Unknown promptId' });
}
}
// `promptSnapshot` is derived server-side from `promptId` (see
// chats.createChat). Never let a client post its own prompt text.
const safeCreate = Object.assign({}, body || {});
delete safeCreate.promptSnapshot;
const chat = chats.createChat(dir, safeCreate);
      try { require('./hookTurns.js').fireChatLifecycle('chat.create', { projectDir: dir, chatId: chat.id, title: chat.title }); } catch { /* non-fatal */ }
      return sendJSON(res, 201, { chat });
    } catch (e) {
      return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // PATCH /api/chats/:id   body: { projectDir, title?, trace?, promptSize?, draft?, draftAttachments? }
  m = urlPath.match(/^\/api\/chats\/([^/]+)$/);
  if (m && method === 'PATCH') {
    const id = safeDecode(m[1]);
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const dir = readProjectDir(body);
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    // Strip server-owned fields from the client patch. The generic
    // merge in updateChat absorbs every key, so without this a PATCH
    // could rewrite the chat's id, createdAt, or lastOpenedAt.
    // Internal callers (touchChat, titleChatFromPrompt) set those
    // fields intentionally and don't come through here.
    const safeBody = Object.assign({}, body || {});
    delete safeBody.id;
  delete safeBody.createdAt;
  delete safeBody.lastOpenedAt;
  // The pinned prompt snapshot is server-owned: it is derived from
  // `promptId` on create/PATCH so a client cannot forge prompt text, and it
  // is only ever written directly by the internal delete cascade
  // (chats.clearPromptId).
  delete safeBody.promptSnapshot;
  // Working folders are validated/created only by change_working_folder.
  delete safeBody.workingDir;
try {
if (safeBody.promptId != null && safeBody.promptId !== '') {
if (typeof safeBody.promptId !== 'string' || !prompts.getPrompt(dir, safeBody.promptId)) {
return sendJSON(res, 400, { error: 'Unknown promptId' });
}
}
  // Browser attachment writes include draftAttachmentsRevision (null
  // for an empty draft). Legacy callers can still PATCH without a token.
  const chat = chats.updateChat(dir, id, safeBody);
  if (!chat) return sendJSON(res, 404, { error: 'Chat not found', id });
  return sendJSON(res, 200, { chat });
  } catch (e) {
  if (e.code === 'EDRAFTCONFLICT') return sendJSON(res, 409, { error: e.message, code: e.code, chat: e.chat });
  return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // POST /api/chats/:id/touch   body: { projectDir }
  m = urlPath.match(/^\/api\/chats\/([^/]+)\/touch$/);
  if (m && method === 'POST') {
    const id = safeDecode(m[1]);
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const dir = readProjectDir(body);
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    try {
      require('./tools/authorization.js').clearGrants(dir, id);
      const chat = chats.touchChat(dir, id);
      if (!chat) return sendJSON(res, 404, { error: 'Chat not found', id });
      return sendJSON(res, 200, { chat });
    } catch (e) {
      return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // DELETE /api/chats/:id?projectDir=<abs>
  m = urlPath.match(/^\/api\/chats\/([^/]+)$/);
  if (m && method === 'DELETE') {
    const id = safeDecode(m[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      let doomedTitle = '';
      try { const c = chats.getChat(dir, id); doomedTitle = (c && c.title) || ''; } catch { /* unknown chat */ }
      const removed = chats.deleteChat(dir, id);
      if (!removed) return sendJSON(res, 404, { error: 'Chat not found', id });
      // A deleted chat's long-lived subagent scope is dropped: its still-
      // running background runs are cancelled and settle.
      try { require('./tools/subagent-orchestration.js').dropPersistentScope(dir, id); } catch { /* non-fatal */ }
      try { require('./hookTurns.js').fireChatLifecycle('chat.delete', { projectDir: dir, chatId: id, title: doomedTitle }); } catch { /* non-fatal */ }
      // Chat storage and trace export are independent. Deleting a chat
      // removes its transcript, but deliberately keeps the user-owned trace
      // file so it can remain committed with the project (decision §5).
      try { require('fs').rmSync(messages.messagesFilePath(dir, id), { force: true }); }
      catch { /* best-effort cleanup after the chat record is gone */ }
      // Clean up in-memory task state.
      try { require('./tools/task.js').clearChat(id); } catch { /* non-fatal */ }
      // The chat's webhook link dies with it.
      try {
        const hooks = require('./webhooks.js').sharedStore();
        const hook = hooks.forChat(dir, id);
        if (hook) hooks.remove(hook.id);
      } catch { /* non-fatal */ }
      // So do its own hooks (src/chatHooks.js) and its app context.
      try { require('./chatHooks.js').removeChat(dir, id); } catch { /* non-fatal */ }
      try { require('./app-context.js').clear(dir, id); } catch { /* non-fatal */ }
      return sendJSON(res, 200, { ok: true, removed: id });
    } catch (e) {
      return sendJSON(res, chatError(e), { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // ---- Per-chat messages -------------------------------------------
// GET /api/chats/:id/messages?projectDir=[&fromSeq=<seq>]      -> { messages, nextSeq, base }
// GET /api/chats/:id/messages?projectDir=[&limit=<n>[&beforeSeq=<seq>]] -> { messages, total, hasMore, nextSeq, base, beforeSeq }
//
// Two modes share one URL:
//
//   - Tail mode (the stream/recovery hot path): `fromSeq` is the next
//     persisted row the caller has not merged. Append-only — fetch rows
//     with seq >= fromSeq and avoid a full transcript transfer unless the
//     server cursor is behind the local cursor. `since` is a compatibility
//     alias.
//
//   - Window mode (chat backward pagination): `limit` returns only the
//     newest `limit` rows (the first page), and `beforeSeq` returns the
//     `limit` rows strictly below that seq (the previous page). This lets
//     a long transcript open fast with just the tail; older pages load on
//     demand as the user scrolls up. `total` and `hasMore` let the client
//     know when every older row has been reached.
const getMsgsMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/messages$/);
if (getMsgsMatch && method === 'GET') {
const id = safeDecode(getMsgsMatch[1]);
const dir = qs(q, 'projectDir');
if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
try {
const chat = chats.getChat(dir, id);
if (!chat) return sendJSON(res, 404, { error: 'Chat not found', id });
// Snapshot the aggregate alongside this response's cursor. All storage
// reads below are synchronous, so appends cannot interleave the snapshot.
const totalCost = chat.totalCost;
const rawFrom = typeof q.fromSeq === 'string' ? q.fromSeq : q.since;
const fromSeq = typeof rawFrom === 'string' ? parseInt(rawFrom, 10) : NaN;
const rawLimit = typeof q.limit === 'string' ? parseInt(q.limit, 10) : 0;
// Window mode is selected by an explicit `limit` (used by the chat
// pagination loader). It takes precedence over fromSeq so the two
// paths never conflict.
if (rawLimit > 0) {
const limit = Math.min(rawLimit, 200);
const beforeSeqRaw = typeof q.beforeSeq === 'string' ? parseInt(q.beforeSeq, 10) : NaN;
const beforeSeq = (isFinite(beforeSeqRaw) && beforeSeqRaw >= 0) ? beforeSeqRaw : Infinity;
const window = messages.listMessagesWindow(dir, id, { limit, beforeSeq });
const total = messages.getMessageCount(dir, id);
// hasMore: a full page AND the oldest returned row is not the first
// message. Because seq is contiguous from 0, an oldest seq of 0 means
// we already reached the very top.
const hasMore = window.length >= limit && window.length > 0 && window[0].seq > 0;
const nextBeforeSeq = hasMore && window.length ? window[0].seq : null;
return sendJSON(res, 200, {
messages: window,
total,
totalCost,
hasMore,
beforeSeq: nextBeforeSeq,
nextSeq: total,
base: total
});
}
if (isFinite(fromSeq) && fromSeq >= 0) {
const total = messages.getMessageCount(dir, id);
const tail = fromSeq < total ? messages.listMessagesFromSeq(dir, id, fromSeq) : [];
return sendJSON(res, 200, { messages: tail, nextSeq: total, base: total, totalCost });
}
const all = messages.listMessages(dir, id);
return sendJSON(res, 200, { messages: all, nextSeq: all.length, base: all.length, totalCost });
} catch (e) {
const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
}
}

  // GET /api/chats/:id/agent-rows?projectDir=&beforeSeq=<seq> -> { messages }
  // Subagent tool rows (and user-row markers) older than the loaded page,
  // for the agent network dock (src/chatdb.js listAgentRowsPage). The reply is
  // a projection of the graph, not the transcript: bounded row count newest
  // below `beforeSeq`, and an oversized `result.chat` body replaced by the
  // fields the dock reads (`truncated: true` when older rows exist).
  const agentRowsMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/agent-rows$/);
  if (agentRowsMatch && method === 'GET') {
    const id = safeDecode(agentRowsMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const before = typeof q.beforeSeq === 'string' ? parseInt(q.beforeSeq, 10) : NaN;
      const page = messages.listAgentRowsPage(dir, id, isFinite(before) ? before : undefined);
      return sendJSON(res, 200, { messages: page.rows, truncated: page.truncated });
    } catch (e) {
      return sendJSON(res, 500, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/messages/:seq/subagent-chat?projectDir= -> { chat, stored }
  //
  // The child transcript of one settled `subagent` result row, fetched when
  // the user opens that card. The body of the row no longer carries it: a
  // delegation's whole conversation is moved to `subagent_chat_store`
  // (src/subagent-chat-store.js), because inline it made a single
  // message_store row megabytes large and every transcript read paid for it.
  // The card is unchanged apart from where the turns come from.
  //
  // A row that has not been migrated yet still holds its turns inline; the
  // fallback below serves those, so the endpoint answers for every delegation
  // whether or not `migrateBatch` has reached it. `stored` says which side
  // answered, and an empty `chat` is a real answer (a run that produced no
  // transcript), not an error.
  const subagentChatMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/messages\/(\d+)\/subagent-chat$/);
  if (subagentChatMatch && method === 'GET') {
    const id = safeDecode(subagentChatMatch[1]);
    const seq = parseInt(subagentChatMatch[2], 10);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    if (!Number.isSafeInteger(seq) || seq < 0) return sendJSON(res, 400, { error: 'seq must be a non-negative integer' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const chatStore = require('./subagent-chat-store.js');
      let chat = chatStore.getSubagentChat(settings.getDb(), dir, id, seq);
      if (chat) return sendJSON(res, 200, { chat, stored: true });
      const row = messages.getMessageBySeq(dir, id, seq);
      if (!row || row.role !== 'tool') return sendJSON(res, 404, { error: 'Subagent message not found', seq });
      const inline = chatStore.extractSubagentChat(row.content);
      // `extractSubagentChat` re-serializes the array it found; parse it back
      // so the reply is the same shape whether the row was migrated or not.
      chat = inline ? JSON.parse(inline.chatJson) : [];
      return sendJSON(res, 200, { chat, stored: false });
    } catch (e) {
      return sendJSON(res, 500, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/revision?projectDir= -> { nextSeq, running }
  // Lightweight run state for the reconcile/recovery poll. `nextSeq` is
  // the append-only transcript cursor; if it is ahead of the client cursor,
  // the client fetches just `/messages?fromSeq=<localNextSeq>`.
  const revMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/revision$/);
  if (revMatch && method === 'GET') {
    const id = safeDecode(revMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const rev = messages.messageCursor(dir, id);
      rev.running = runningChats.has(runningKey(dir, id));
      return sendJSON(res, 200, rev);
    } catch (e) {
      const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/system-prompt?projectDir= -> { profile, agentFiles, skills, prompt, text }
  // Returns the effective system context for a chat as it will be sent
  // upstream: the resolved prompt-size profile system message, the
  // agent files (when enabled), and, if the chat references a custom
  // prompt, that prompt's content. The chat UI renders this as the
  // first (collapsible) message in the transcript so the user can see
  // what the model is being told, without the prompt-size picker having
  // to be a permanent fixture.
  const sysPromptMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/system-prompt$/);
  if (sysPromptMatch && method === 'GET') {
    const id = safeDecode(sysPromptMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      const chat = chats.getChat(dir, id);
      if (!chat) return sendJSON(res, 404, { error: 'chat not found' });
      let profile = null;
      try {
        const p = promptProfiles.resolveProfile({ chat, projectDir: dir });
        if (p) profile = { id: p.id, label: p.label, description: p.description, systemMessage: p.systemMessage };
      } catch { /* profile stays null; the stream would fall through too */ }
      let prompt = null;
      // The text comes from the chat's pinned snapshot (falling back to a
      // live lookup for older chats), so this preview shows exactly what
      // the stream would send. A prompt's preset was copied onto the chat
      // when it was created (chats.createChat), so the stored chat already
      // carries it; nothing is merged here.
      try {
      const resolved = prompts.resolveChatPrompt(dir, chat);
      if (resolved) {
      prompt = {
        id: chat.promptId || null,
        title: (chat.promptSnapshot && chat.promptSnapshot.title) || '',
        role: resolved.role,
        content: resolved.content,
        preset: resolved.preset || null
      };
      }
      } catch { /* custom prompt stays null */ }
      // The combined text mirrors the order handleChatStream uses:
      // profile system message first, then agent files, selected agent,
      // skills, then the custom prompt.
      const parts = [];
      if (profile && profile.systemMessage) parts.push(profile.systemMessage);
      let agentFilesList = null;
      let agentFilesEnabled = false;
      let agentFilesAvailable = [];
      let agentFileNames = [];
      try {
        agentFilesEnabled = agentFiles.resolveEnabled({ chat, projectDir: dir });
        agentFileNames = agentFiles.resolveFileNames({ chat, projectDir: dir });
        // Every discovered file is listed; `chatDisabled` marks the ones
        // this chat switched off, which the card can turn back on.
        const agentFilesOff = agentFiles.chatDisabledNames(chat);
        agentFilesAvailable = agentFiles.discover(dir, agentFileNames).map((f) => ({ name: f.name, size: f.size, chatDisabled: agentFilesOff.has(f.name) }));
        if (agentFilesEnabled) {
          agentFilesList = agentFiles.load(dir, agentFiles.resolveActiveFileNames({ chat, projectDir: dir }));
          for (const af of agentFilesList) parts.push(af.content);
        }
      } catch { /* agent files stay null */ }
      // Agents are subagent delegation targets only — never part of
      // the chat's system prompt. Skills are project instruction files.
      const skillState = agentSkills.resolve({ chat, projectDir: dir });
      const skillCatalog = agentSkills.catalogMessage(dir, chat);
      if (skillCatalog) parts.push(skillCatalog);
      try {
      const project = require('./settings.js').getProject(dir);
      let authz = null;
      try { authz = require('./tools/authorization.js').getAuthorization(dir, chat.id); } catch { /* safe default */ }
      let mcpServers = null;
      try { mcpServers = require('./mcp.js').listServers(dir); } catch { /* safe default */ }
      const featureMsg = agentFeatures.buildFeatureSummary({ chat, projectDir: dir, project, authz, mcpServers });
      if (featureMsg) parts.push(featureMsg);
      } catch { /* feature summary stays omitted */ }
      if (prompt && prompt.content) parts.push(prompt.content);
      // Also expose the project-level gate so the UI can render the
      // per-chat toggle as locked off when the project has it disabled.
      let projectAgentFiles = null;
      try {
        const project = require('./settings.js').getProject(dir);
        if (project && typeof project.agentFiles === 'boolean') projectAgentFiles = project.agentFiles;
      } catch { /* null */ }
      return sendJSON(res, 200, {
        profile,
        agentFiles: agentFilesList ? agentFilesList.map(m => ({ name: m.name })) : null,
        agentFilesEnabled,
        agentFilesAvailable,
        agentFileNames,
        projectAgentFiles,
        // `disabled` is the project lock (rendered locked with a reason);
        // `chatDisabled` is this chat's own per-skill opt-out, which the
        // transcript row can turn back on without touching the project.
        skills: skillState.skills.map((s) => ({
id: s.id,
name: s.name,
description: s.description,
enabled: skillState.enabled && !skillState.disabled.has(s.id),
disabled: skillState.projectDisabled.has(s.id),
chatDisabled: skillState.chatDisabled.has(s.id)
})),
        projectSkills: skillState.projectEnabled,
        // The family flag as the stream resolves it (chat toggle, then the
        // project lock and profile default), so the transcript card shows
        // what the model will actually get.
        skillsEnabled: skillState.enabled,
        prompt,
        text: parts.join('\n\n')
      });
    } catch (e) {
      const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/tool-preview?projectDir= -> { profile, tools }
  // Returns the tool-declaration state for the chat's resolved
  // prompt-size profile: which tools are advertised to the model and
  // in what shape (full spec vs. the very-small discover_tool flow).
  // The chat UI shows this as a temporary preview while
  // the chat is still empty, so the user sees the concrete effect of
  // the S/M/L switch on the tool budget before the first message.
  // The list comes from ai.collectToolSpecs, the same function the
  // stream calls (off-gates, share gate, tool wording, the chat's tool
  // filter), then promptProfiles.reduceToolSpecs applies the same
  // reduction — so the preview is always what the model gets.
  const toolPreviewMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/tool-preview$/);
  if (toolPreviewMatch && method === 'GET') {
    const id = safeDecode(toolPreviewMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      const chat = chats.getChat(dir, id);
      if (!chat) return sendJSON(res, 404, { error: 'chat not found' });
      // Resolve the profile id (chat -> project -> app -> 'average').
      let profileId = promptProfiles.DEFAULT_PROFILE;
      try {
        const p = promptProfiles.resolveProfile({ chat, projectDir: dir });
        if (p && p.id) profileId = p.id;
      } catch { /* fall through to default */ }
      const { visibleToolSpecs, toolOverrides } = ai.collectToolSpecs({
        projectDir: dir,
        chatId: id,
        chat,
        enabledTools: Array.isArray(chat.tools) ? chat.tools : null
      });
      // For very-small this is discover_tool plus one compact (name +
      // description, schema-less) entry per tool — a FIXED list, identical
      // on every tool-loop request, so the cached prefix stays byte-stable.
      let effective = visibleToolSpecs;
      try { effective = promptProfiles.reduceToolSpecs(visibleToolSpecs, profileId, { toolOverrides }); } catch { /* full specs */ }
      const reduced = profileId === 'very-small';
      const tools = (effective || []).map((s) => {
        const fn = (s && s.function) || {};
        const params = fn.parameters && fn.parameters.properties ? Object.keys(fn.parameters.properties) : [];
        return {
          name: fn.name || '',
          description: typeof fn.description === 'string' ? fn.description : '',
          // hasSchema reflects whether this advertised tool exposes
          // parameter names. For very-small only discover_tool's own
          // schema is present; the other entries are schema-less.
          hasSchema: params.length > 0,
          params
        };
      });
      return sendJSON(res, 200, {
        profile: profileId,
        reduced,
        count: tools.length,
        tools
      });
    } catch (e) {
      const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // POST /api/chats/:id/messages  body: { projectDir, role, content }
  // Append a message directly. The /messages/stream endpoint below
  // does the same internally for user / assistant messages; this
  // route is for manual edits and tests.
  if (getMsgsMatch && method === 'POST') {
    const id = safeDecode(getMsgsMatch[1]);
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const dir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const msg = messages.appendMessage(dir, id, { role: body.role, content: body.content, ts: body.ts, clientId: body.clientId });
      return sendJSON(res, 201, { message: msg });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
  }

  // DELETE /api/chats/:id/messages?projectDir= -> { ok, removed }
  if (getMsgsMatch && method === 'DELETE') {
    const id = safeDecode(getMsgsMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const removed = messages.clearMessages(dir, id);
return sendJSON(res, 200, { ok: true, removed });
    } catch (e) {
      const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  const exportTraceMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/trace\/export$/);
  if (exportTraceMatch && method === 'POST') {
    const id = safeDecode(exportTraceMatch[1]);
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const dir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const file = trace.exportMessages(dir, id, messages.listMessages(dir, id));
      return sendJSON(res, 200, { ok: true, path: file });
    } catch (e) {
      return sendJSON(res, e.code === 'EBADINPUT' ? 400 : 500, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // POST /api/chats/import  body: { projectDir, skipExisting?: bool }
  // Re-import chat metadata and messages from JSON files into the DB.
  if (urlPath === '/api/chats/import' && method === 'POST') {
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const dir = readProjectDir(body);
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    try {
      const chatdb = require('./chatdb.js');
      const result = chatdb.importFromJson(dir, { skipExisting: !!body.skipExisting });
      return sendJSON(res, 200, { ok: !result.errors.length, imported: result });
    } catch (e) {
      return sendJSON(res, 500, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/run?projectDir=            -> { run: {...} | null }
  // POST /api/chats/:id/run  { projectDir, action } -> { run: {...} }
  // The user's controls over a long-running run (docs/features/long-running-runs.md):
  // action is "pause", "resume" or "stop". Stop also cancels the streaming turn.
  const runMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/run$/);
  if (runMatch && (method === 'GET' || method === 'POST')) {
    const id = safeDecode(runMatch[1]);
    let dir;
    let body = null;
    if (method === 'POST') {
      body = await readJsonOr400(req, res);
      if (!body) return;
      dir = typeof body.projectDir === 'string' ? body.projectDir : '';
    } else dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const manager = require('./runs.js').sharedManager(lifecycle);
      if (method === 'GET') return sendJSON(res, 200, { run: manager.view(manager.get(dir, id)), scheduledRuns: messages.listScheduledRuns(dir, id).length });
      const action = body && body.action;
      if (!['pause', 'resume', 'stop'].includes(action)) return sendJSON(res, 400, { error: 'action must be pause, resume or stop' });
      return sendJSON(res, 200, { run: manager[action](dir, id) });
    } catch (e) {
      const status = e.code === 'ENOTARGET' ? 409 : e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : e.code === 'ESTORE' ? 503 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/runs?projectDir= -> { runs: [{ seq, ts, run, scheduleId }] }
  // The prompts a recurring task started in this chat, oldest first, so the
  // chat can list them and jump to any one (docs/features/scheduled-wakes.md).
  const runsMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/runs$/);
  if (runsMatch && method === 'GET') {
    const id = safeDecode(runsMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      return sendJSON(res, 200, { runs: messages.listScheduledRuns(dir, id) });
    } catch (e) {
      return sendJSON(res, e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // PUT /api/chats/:id/recurring  { projectDir, prompt } -> { prompt, run }
  // Change the prompt of the chat's recurring task. The next run sends the new
  // text; runs already in the chat are untouched (docs/features/scheduled-wakes.md).
  const recurringMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/recurring$/);
  if (recurringMatch && method === 'PUT') {
    const id = safeDecode(recurringMatch[1]);
    const body = await readJsonOr400(req, res);
    if (!body) return;
    const dir = typeof body.projectDir === 'string' ? body.projectDir : '';
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const schedules = require('./schedules.js');
    if (!prompt) return sendJSON(res, 400, { error: 'prompt must not be empty' });
    if (prompt.length > schedules.MAX_MESSAGE_CHARS) return sendJSON(res, 400, { error: 'prompt is longer than ' + schedules.MAX_MESSAGE_CHARS + ' characters' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const store = schedules.sharedStore();
      const task = store.recurring(dir, id);
      if (!task) return sendJSON(res, 409, { error: 'This chat has no recurring task', code: 'ENOTARGET' });
      store.setMessage(dir, id, task.id, prompt);
      const manager = require('./runs.js').sharedManager(lifecycle);
      manager.setRecurringGoal(dir, id, prompt);
      return sendJSON(res, 200, { prompt, run: manager.view(manager.get(dir, id)) });
    } catch (e) {
      const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : e.code === 'ESTORE' ? 503 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET|PUT|DELETE /api/chats/:id/webhook — the chat's webhook link and the
  // calls it received (docs/features/webhook-turns.md).
  //   GET    ?projectDir=                          -> { webhook, events }
  //   PUT    { projectDir, prompt?, method?, status?, rotate? } -> { webhook, events }
  //   DELETE ?projectDir=                          -> { ok, removed }
  const webhookMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/webhook$/);
  if (webhookMatch && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
    const id = safeDecode(webhookMatch[1]);
    const body = method === 'PUT' ? await readJsonOr400(req, res) : null;
    if (method === 'PUT' && !body) return;
    const dir = method === 'PUT' ? (typeof body.projectDir === 'string' ? body.projectDir : '') : qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir is required' });
    const webhooks = require('./webhooks.js');
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const store = webhooks.sharedStore();
      let hook = store.forChat(dir, id);
      if (method === 'DELETE') {
        if (hook) store.remove(hook.id);
        return sendJSON(res, 200, { ok: true, removed: !!hook });
      }
      if (method === 'PUT') {
        if (!hook) return sendJSON(res, 409, { error: 'This chat has no webhook', code: 'ENOTARGET' });
        const fields = {};
        if (body.prompt !== undefined) fields.prompt = webhooks.normalizePrompt(body.prompt);
        if (body.method !== undefined) fields.method = webhooks.normalizeMethod(body.method);
        if (body.status !== undefined) {
          if (body.status !== 'active' && body.status !== 'paused') return sendJSON(res, 400, { error: 'status must be active or paused' });
          fields.status = body.status;
        }
        if (body.rotate === true) fields.rotate = true;
        hook = store.update(hook.id, fields);
        // Resuming delivers the calls that waited while it was paused.
        if (fields.status === 'active') { try { webhooks.sharedDeliverer(lifecycle).kick(); } catch { /* the ticker will */ } }
      }
      if (!hook) return sendJSON(res, 200, { webhook: null, events: [] });
      const runs = messages.listWebhookRuns(dir, id);
      const events = store.events(hook.id, 50).map((e) => Object.assign(e, { seq: runs[e.id] ? runs[e.id].seq : null }));
      return sendJSON(res, 200, { webhook: webhooks.present(hook), events });
    } catch (e) {
      const status = e.code === 'EBADINPUT' ? 400 : e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : e.code === 'ESTORE' ? 503 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // GET /api/chats/:id/live?projectDir=  (SSE)
  // Per-chat live-replay stream. While a chat is running, a follower
  // client (another tab/device, or this UI returning to a running chat)
  // subscribes here and immediately receives the buffered transient tool
  // events (shell_output / subagent_event / progress_update) for the
  // in-flight run, then continues to receive them as they occur. The
  // stream closes with a `run_end` event when the run finishes. Requires
  // the chat to actually be running — a 404 prevents a client from
  // holding a dead connection waiting for content that will never come.
  const liveMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/live$/);
  if (liveMatch && method === 'GET') {
    const id = safeDecode(liveMatch[1]);
    const dir = qs(q, 'projectDir');
    if (!dir) return sendJSON(res, 400, { error: 'projectDir query param is required' });
    try {
      if (!chats.getChat(dir, id)) return sendJSON(res, 404, { error: 'Chat not found', id });
      const rk = runningKey(dir, id);
      if (!runningChats.has(rk)) return sendJSON(res, 404, { error: 'No live run for this chat', id });
      const fromLiveSeq = typeof q.fromLiveSeq === 'string' ? parseInt(q.fromLiveSeq, 10) : 0;
      return liveChat.addSubscriber(rk, req, res, {
      fromLiveSeq: isFinite(fromLiveSeq) && fromLiveSeq >= 0 ? fromLiveSeq : 0,
      runId: typeof q.runId === 'string' ? q.runId : ''
      });
    } catch (e) {
      const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
      return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
    }
  }

  // POST /api/chats/:id/messages/stream  body: { projectDir, modelId, content }
  // Appends the user message, calls ai.streamChat, streams the
  // response back as SSE, appends the assistant message on done, and
  // writes both events to the trace file (if the chat's trace flag
  // is on). One round-trip per user turn.
  const streamMatch = urlPath.match(/^\/api\/chats\/([^/]+)\/messages\/stream$/);
if (streamMatch && method === 'POST') {
return handleChatStream(req, res, streamMatch[1], sessionToken, lifecycle);
}
return sendJSON(res, 404, { error: 'Not found', scope: 'chats' });
}
// Ids of the project's chats that have hooks of their own; empty when the store is down.
function hookChatIds(dir) {
  try { return require('./chatHooks.js').chatIds(dir); } catch { return []; }
}
// Ids of the project's chats that have a webhook; empty when the store is down.
function webhookChatIds(dir) {
  try { return new Set(require('./webhooks.js').sharedStore().chatIds(dir)); } catch { return new Set(); }
}

// Handles POST /api/chats/:id/messages/stream. Splits out for clarity;
// the route table above stays compact.
async function handleChatStream(req, res, chatId, sessionToken, lifecycle = {}) {
  const body = await readJsonOr400(req, res);
  if (!body) return;
  return runChatStream(body, res, chatId, sessionToken, lifecycle);
}

// Start a normal persisted turn without an HTTP client. The same runner
// owns validation, busy/cancel state, authorization, live replay and errors.
// Resolve only after setup succeeds; later errors remain in the transcript.
// `sessionToken` lets a turn mouaif starts on behalf of a browser (a hook's
// follow-up) notify that browser like the turn before it.
function startChatTurn(body, lifecycle = {}, sessionToken = null) {
  return new Promise((resolve) => {
    let status = 0;
    const sink = {
      writeHead(code) {
        status = code;
        if (code === 200) resolve({ ok: true });
      },
      write() {},
      end(data) {
        if (status !== 200) {
          let error;
          try { error = JSON.parse(data); } catch { error = { error: 'Could not start chat' }; }
          resolve({ ...error, ok: false });
        }
      }
    };
    // `origin` marks a prompt the user did not send (a recurring task's run, an
    // agent's start_chat).
    // It is only honoured here, never from an HTTP request body.
    runChatStream(body, sink, body.chatId, sessionToken, lifecycle, { origin: body.origin, hookOrigin: body.hookOrigin }).catch((e) => {
      resolve({ ok: false, code: e.code || 'EINTERNAL', error: e.message || String(e) });
    });
  });
}

async function runChatStream(body, res, chatId, sessionToken, lifecycle = {}, internal = {}) {
  const _pushSessionId = push.sessionIdFromToken(sessionToken);
  const projectDir = body && typeof body.projectDir === 'string' ? body.projectDir : '';
  const modelId = body && typeof body.modelId === 'string' ? body.modelId : '';
  const providerId = body && typeof body.providerId === 'string' ? body.providerId : '';
  const content = body && typeof body.content === 'string' ? body.content : '';
  const attachments = messages.normalizeAttachments(body && body.attachments);
  const audioCount = Array.isArray(body?.attachments) ? body.attachments.filter(a => a?.type === 'audio').length : 0;
  if (audioCount !== attachments.filter(a => a.type === 'audio').length) {
    return sendJSON(res, 400, { error: 'Invalid or oversized WAV/MP3 attachment.', code: 'EBADINPUT' });
  }
  const thinkingLevel = body && typeof body.thinkingLevel === 'string' ? body.thinkingLevel : undefined;
  const maxOutputTokens = body && typeof body.maxOutputTokens === 'string' ? body.maxOutputTokens : '';
  if (!projectDir) return sendJSON(res, 400, { error: 'projectDir is required' });
  if (!modelId) return sendJSON(res, 400, { error: 'modelId is required' });
  if (!content && !attachments.length) return sendJSON(res, 400, { error: 'content or attachment is required' });

  let chat;
  try { chat = chats.getChat(projectDir, chatId); }
  catch (e) {
    const status = e.code === 'MOUAIF_PROJECT_PARSE_ERROR' ? 422 : 500;
    return sendJSON(res, status, { error: e.message, code: e.code || 'INTERNAL' });
  }
  if (!chat) return sendJSON(res, 404, { error: 'Chat not found', id: chatId });

  // A custom prompt's preset is not applied here: it was copied onto the
  // chat record when the chat was created from the prompt (see
  // chats.createChat), so `chat.tools`, `chat.agentFiles` and `chat.skills`
  // are already the settings the user sees in the Tools popup.

  // Reject a second concurrent stream on the same chat. Two in-flight
  // runs interleave appendMessage read-modify-writes and both append
  // assistant messages, corrupting transcript order.
  const runKey = runningKey(projectDir, chatId);
  if (runningChats.has(runKey)) {
    return sendJSON(res, 409, { error: 'A response is already streaming for this chat', code: 'EALREADY_RUNNING', id: chatId });
  }

  // Resolve the project model and hydrate it with its app-level provider
  // connection (credentials, base URL, and auth account).
  let model;
  try { model = resolveModel(modelId, projectDir, providerId); }
  catch (e) { return sendJSON(res, 400, { error: e.message, code: e.code, modelId, providerId: providerId || undefined }); }

  if (audioCount && !model.borrowed && !await require('./chatAudio').supportsAudio(model)) {
    return sendJSON(res, 400, { error: require('./chatAudio').unsupported, code: 'EUNSUPPORTED_AUDIO' });
  }

  // `prompt.submit` hooks (src/hooks.js, docs/features/hooks.md) run before
  // the prompt is saved: a block returns 409 EHOOK_BLOCKED and nothing is
  // written; context rides on the user row (and upstream, labelled as data).
  // `hookOrigin` says who sent it: the origin of a mouaif-started prompt, or
  // `app` for an MCP App message (internal only, never from a request body).
  const hookOrigin = { kind: internal.origin ? internal.origin.kind : (internal.hookOrigin === 'app' ? 'app' : 'user') };
  // The folder this chat's shell and file tools work in (src/chatWorkingFolder.js).
  // Hook events carry it as `cwd`, like every other chat-scoped hook call.
  let chatCwd = projectDir;
  try { chatCwd = require('./chatWorkingFolder.js').resolveForCall(projectDir, chatId); } catch { /* project folder */ }
  let promptHooks;
  try {
    const outcome = await require('./hooks.js').runHooks('prompt.submit',
      { content, attachments: attachments.length, origin: hookOrigin }, { projectDir, chatId, cwd: chatCwd });
    if (outcome.decision === 'block') {
      return sendJSON(res, 409, { error: outcome.reason, code: 'EHOOK_BLOCKED', hook: outcome.by || null, id: chatId });
    }
    if (outcome.notes.length || outcome.context) {
      promptHooks = { notes: outcome.notes };
      if (outcome.context) promptHooks.context = outcome.context;
    }
  } catch { /* a broken hook store never blocks a prompt */ }
  // Model context extension views set (src/app-context.js): the entries that
  // changed since last sent ride on this prompt, labelled like hook context.
  // They are marked sent only once the prompt row is stored (below).
  let appContextSent = null;
  try {
    const app = require('./app-context.js').snapshot(projectDir, chatId);
    if (app) {
      appContextSent = app.sent;
      promptHooks = promptHooks || { notes: [] };
      promptHooks.notes = (promptHooks.notes || []).concat(app.notes);
      promptHooks.context = promptHooks.context ? promptHooks.context + '\n' + app.context : app.context;
    }
  } catch { /* app context is best-effort */ }
  const sameModel = (!chat.modelId || chat.modelId === model.id) &&
    (!chat.providerId || chat.providerId === (model.providerId || model.provider));
  const manualThinking = thinkingLevel ?? (sameModel && chat.thinkingLevel || '');
  const requestPreferences = await require('./ai-stream').requestPreferences(projectDir, chatId, model, null, {
    thinkingLevel: manualThinking, maxOutputTokens: maxOutputTokens || chat.maxOutputTokens
  });
  // A hook can take seconds; another request may have started a run meanwhile.
  if (runningChats.has(runKey)) {
    return sendJSON(res, 409, { error: 'A response is already streaming for this chat', code: 'EALREADY_RUNNING', id: chatId });
  }

  // Append the user message and bump lastOpenedAt BEFORE streaming.
  // If this is the first prompt in a new/default-named chat, also
  // derive a human title from that prompt and persist it immediately.
  let userMsg;
  // The client's id for its unsaved user bubble; stored and echoed so the
  // UI swaps that bubble for this row by id (docs/features/chat-client-row-ids.md).
  const userClientId = messages.normalizeClientId(body && body.clientId) || messages.newClientId('u');
  // A retry of a failed turn (the error card's Retry, or the auto-retry)
  // re-runs the prompt that is already saved rather than storing it again;
  // each retry used to add another copy to the transcript and to the
  // history sent upstream.
  if (body && body.retry === true) {
    try {
      const retryOutcome = await require('./hooks.js').runHooks('turn.retry', {
        model: model.id,
        provider: model.provider,
        attempt: Number.isInteger(body.retryAttempt) ? body.retryAttempt : 1,
        code: typeof body.retryCode === 'string' ? body.retryCode : '',
        message: typeof body.retryMessage === 'string' ? body.retryMessage : '',
        origin: internal.origin || 'user'
      }, { projectDir, chatId, cwd: chatCwd, disabled: internal.noHooks });
      if (retryOutcome.decision === 'block') {
        return sendJSON(res, 403, { error: retryOutcome.reason || 'Retry blocked by hook', code: 'EHOOK_BLOCK', hook: retryOutcome.by || null });
      }
    } catch { /* best-effort */ }
    try {
      userMsg = messages.retryableUserRow(messages.listMessagesWindow(projectDir, chatId, { limit: 20 }), content, attachments.length) || undefined;
    } catch { userMsg = undefined; }
  }
  const reusedUserRow = !!userMsg;
  if (!userMsg) {
    try { userMsg = messages.appendMessage(projectDir, chatId, { role: 'user', content, attachments, clientId: userClientId, origin: internal.origin, hooks: promptHooks }); }
    catch (e) { return sendJSON(res, 400, { error: e.message }); }
  }
  if (appContextSent && !reusedUserRow) {
    try { require('./app-context.js').markSent(projectDir, chatId, appContextSent); } catch { /* best-effort */ }
  }
  // Read the full transcript once and reuse across the title-derivation
  // check and the upstream message assembly below. Two separate
  // listMessages() calls would read SQLite or the JSON file twice
  // for identical data (the user message was already appended above).
  const history = messages.listMessages(projectDir, chatId);
  try {
    if (history.filter(m => m && m.role === 'user').length === 1 && content) {
      const renamed = chats.titleChatFromPrompt(projectDir, chatId, content);
      if (renamed) chat = renamed;
    }
  } catch { /* non-fatal */ }
  try { chats.touchChat(projectDir, chatId); } catch { /* non-fatal */ }

  // Mark the chat as running for the lifetime of the SSE response so a
  // reloaded client re-enters its busy state and a second stream is
  // rejected (above). Registered only after every failable setup step
  // (model resolution, message append) so an early 4xx cannot leak the
  // marker; cleared at every exit below (normal, error, and throw).
  const runController = new AbortController();
  runningChats.add(runKey);
  runningChatCancels.set(runKey, runController);
  liveChat.ensureLiveChat(runKey);

  // Turn hooks (src/hookTurns.js): run beside the chat, never awaited.
  const hookTurns = require('./hookTurns.js');
  let hookCwd = projectDir;
  try { hookCwd = require('./chatWorkingFolder.js').resolveForCall(projectDir, chatId); } catch { /* project folder */ }
  const turnHookBase = { projectDir, chatId, cwd: hookCwd, origin: internal.origin || hookOrigin };
  const fireTurnError = (code, message, stopped) => { hookTurns.fireTurnError(Object.assign({ code, message, stopped }, turnHookBase)); };
  // model.change: the previous answer's model, from the stored history.
  let previousModel = '';
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (row && row.role === 'assistant' && typeof row.modelId === 'string' && row.modelId) { previousModel = row.modelId; break; }
  }
  hookTurns.fireModelChange(Object.assign({ from: previousModel, to: model.id, provider: model.providerId || providerId }, turnHookBase));
  hookTurns.fireTurnStart(Object.assign({ model: model.id, provider: model.providerId || providerId,
    thinkingLevel: requestPreferences.thinkingLevel || '' }, turnHookBase));
  let turnToolCount = 0;

  // Open SSE.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  res.write(': connected\n\n');

  // Host events for extension views (src/extension-host-tools.js): only
  // the events some active view declared, to this stream and its followers,
  // never buffered. Views drop args/results unless they may read the chat.
  const hostEventsWanted = (() => { try { return require('./extension-host-tools.js').hostEventsWanted(projectDir); } catch { return new Set(); } })();
  function hostEvent(event, payload) {
    if (!hostEventsWanted.has(event)) return;
    const data = Object.assign({ event, chatId }, payload);
    if (!res.writableEnded && !res.destroyed) {
      try { res.write('event: host_event\ndata: ' + JSON.stringify(data) + '\n\n'); } catch { /* socket closed */ }
    }
    liveChat.pushTransient(runKey, 'host_event', data);
  }
  const capJson = (v) => { try { const t = JSON.stringify(v); return t.length > 4096 ? t.slice(0, 4096) + '…' : t; } catch { return ''; } };
  if (previousModel && previousModel !== model.id) hostEvent('model.change', { from: previousModel, to: model.id });
  hostEvent('turn.start', { model: model.id });

  // What `prompt.submit` hooks did to this prompt, for the user bubble.
  if (promptHooks && !reusedUserRow) {
    try { res.write('event: prompt_hooks\ndata: ' + JSON.stringify({ clientId: userMsg.clientId, seq: userMsg.seq, hooks: promptHooks }) + '\n\n'); }
    catch { /* socket closed */ }
  }

  // Open the trace file. No-op writer if trace is off or the file
  // system is read-only.
  const traceStream = chat.trace ? trace.open(projectDir, chatId) : null;
  // The final round's finish reason, when a provider reports one: a reply
  // cut at the output limit or stopped by a filter would otherwise look
  // like a normal completion (see finishNotice below).
  let turnFinishReason = '';
  // How the run ended, carried on `run_end` so a follower reports a failed
  // turn as an error rather than "done".
  let liveOutcome = 'done';
  // Provider details for the failure, which the returned error may omit.
  let upstreamError = null;
  function emit(name, data) {
    if (name === 'error') liveOutcome = 'error';
    if (name === 'finish' && data && typeof data.reason === 'string') turnFinishReason = data.reason;
    if (name === 'tool_result') {
      turnToolCount++;
      hostEvent('tool.after', { tool: data && data.name, ok: !!(data && data.ok), callId: data && data.id,
        result: capJson(data && data.result) });
    }
    // Buffered events go into the replay buffer first so the owner's copy
    // can carry the same liveSeq a follower would see (see live-chat.js).
    let cursor = null;
    if (name === 'shell_output' || name === 'subagent_event'
    || name === 'authorization_required' || name === 'ask_user_required'
    // A shell review (src/shellReview.js) arrives while the call is still
    // pending, so it must be buffered with the approval prompt it belongs to.
    || name === 'shell_review') {
    // A nested tool_call prunes stale frames for its id BEFORE it is pushed,
    // so the call itself survives in the buffer; a nested tool_result prunes
    // after, dropping the settled call as before. Unwrap nested `subagent_event`
    // envelopes (depth >= 2) so grandchildren prune their own approval frames.
    let nestedKind = name === 'subagent_event' ? data?.kind : null;
    let nestedPayload = name === 'subagent_event' ? data?.data : null;
    while (nestedKind === 'subagent_event' && nestedPayload) {
    nestedKind = nestedPayload.kind;
    nestedPayload = nestedPayload.data;
    }
    const nestedId = nestedPayload?.id;
    if (nestedId && nestedKind === 'tool_call') liveChat.pruneLive(runKey, nestedId);
    cursor = liveChat.pushLive(runKey, name, data);
    if (nestedId && nestedKind === 'tool_result') liveChat.pruneLive(runKey, nestedId);
    } else if (name === 'progress_update') {
    // Latest-value, not a log: each frame carries the whole state. Coalesced
    // in the buffer so returning to a long run does not replay a progress
    // frame per tool round to draw a single card.
    cursor = liveChat.replaceLive(runKey, name, data, liveChat.progressKey(data));
    }
    // A disconnected owner doesn't end the turn or stop live followers.
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write('event: ' + name + '\ndata: ' + JSON.stringify(cursor ? Object.assign({}, data, cursor) : data) + '\n\n');
      } catch { /* socket closed */ }
    }
    if (traceStream) trace.write(traceStream, name, data);
    // Fan the remaining live events out to followers (live-chat.js).
    if (cursor) { /* buffered above */ } else if (name === 'tool_result') {
    liveChat.pruneLive(runKey, data && data.id);
    } else if (name === 'message' || name === 'reasoning') {
    // Assistant text deltas: fan out to followers WITHOUT buffering.
    // Previously these were written only to this response's socket, so a
    // returning tab or a second tab saw "streaming…" and no bubble until the
    // turn was persisted at the end. Not buffered because a turn emits one
    // per token — replaying the whole turn on every reconnect would cost more
    // than the deltas that follow the subscription, and would grow the buffer
    // without bound. `live_segment` (src/live-chat.js) covers the gap for a
    // follower that joins mid-turn.
    liveChat.pushTransient(runKey, name, data);
    } else if (name === 'usage_input') {
    // The round's usage, for the info line under a follower's live bubble.
    liveChat.setUsage(runKey, {
      modelId: model.id,
      promptTokens: Number(data && data.promptTokens),
      cacheReadTokens: Number(data && data.cacheReadTokens),
      cacheCreationTokens: Number(data && data.cacheCreationTokens)
    });
    } else if (name === 'usage_output') {
    liveChat.setUsage(runKey, { modelId: model.id, completionTokens: Number(data && data.completionTokens) });
    } else if (name === 'assistant_turn_end') {
    // The segment boundary. Broadcast as a live ROW so a follower can mark
    // its bubble final *and* adopt the seq the row was actually persisted
    // with — that is what lets the persisted copy reconcile onto the node the
    // follower already drew instead of appearing as a second bubble once the
    // message sync lands. Not buffered: the row is persisted immediately
    // above, so a late subscriber gets it from the transcript sync.
    //
    // The seq is the store's own value (the appendMessage return), never a
    // prediction: a process-local counter resets on restart and would then
    // collide with a real row's key — the follower would adopt the identity of
    // an older on-screen message, so the reconciler would either drop the new
    // bubble or move it to that older row's position. A textless segment
    // persists nothing, so `assistantSegmentSeq` stays null and the frame
    // carries no seq at all (the follower simply leaves its node unkeyed for
    // the next full rebuild to drop).
    liveChat.pushTransient(runKey, name, assistantSegmentSeq == null
    ? data
    : Object.assign({}, data, { seq: assistantSegmentSeq }));
    liveChat.setSegment(runKey, '', '');
    liveChat.setUsage(runKey, null);
    }
  }
  if (traceStream) {
    const event = trace.eventForMessage(userMsg);
    trace.write(traceStream, event.type, event.payload);
  }

  // Build the message list to send upstream: existing transcript + the
  // user message we just appended. The list is composed in this order
  // (each block is optional, but the profile block is always present):
  //   1. Prompt-size profile system message (decisions §4 prompt-size
  //      profiles). Resolved from chat.promptSize -> resolved project
  //      settings.promptSize -> 'average'. The profile carries the
  //      model identity + the default guidance. A missing or unknown
  //      value falls through to the default; this code never throws.
  //   2. Agent files (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md),
  //      when enabled for this chat. Each file rides as its own system
  //      message so the model sees the file boundary.
  //   3. Custom prompt (chat.promptId), if the chat references a
  //      project prompt. The custom prompt refines the profile — the
  //      instructions on each prompt say "where they do not conflict
  //      with the active profile".
  //   4. The transcript (user + assistant turns), with the brand-new
  //      user turn already appended by the appendMessage call above.
  const upstreamMessages = [];
  // Resolve the prompt-size profile once. Its id drives BOTH the system
  // message (below) and the tool-declaration reduction passed to
  // streamChat (decisions §4: very-small trims tool schemas).
  let resolvedProfileId = promptProfiles.DEFAULT_PROFILE;
  try {
    const profile = promptProfiles.resolveProfile({ chat, projectDir });
    if (profile) {
      if (profile.id) resolvedProfileId = profile.id;
      if (profile.systemMessage) {
        upstreamMessages.push({ role: 'system', content: profile.systemMessage });
      }
    }
  } catch { /* non-fatal; stream proceeds without a profile system message */ }
  // Resolve the per-project tool output profile (size + structure). The
  // resolved settings are defaults → app → project, so an unset project
  // gets the built-in `{ size: 'average', structure: 'full' }`. This
  // drives how much of each tool result the model sees on BOTH the live
  // tool loop (streamChat) and the reconstructed history (below).
  let resolvedToolOutput = null;
  try {
    resolvedToolOutput = settings.getResolved(projectDir).toolOutput;
  } catch { /* non-fatal; fall back to the defaults in toolFeedback */ }
  // Agent files (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md).
  // Injected after the profile but before tagged files and the custom
  // prompt, so they sit close to the identity block. Each file rides
  // as its own system message. A trace line records what was injected.
  try {
    if (agentFiles.resolveEnabled({ chat, projectDir })) {
      const names = agentFiles.resolveActiveFileNames({ chat, projectDir });
      const injected = agentFiles.load(projectDir, names);
      for (const m of injected) upstreamMessages.push({ role: m.role, content: m.content });
      if (traceStream && injected.length) {
        trace.write(traceStream, 'agent-files', {
          files: injected.map(m => m.name)
        });
      }
    }
  } catch { /* non-fatal; stream proceeds without agent files */ }
  // Agents are delegation targets for the `subagent` tool only — they
  // are never injected into the main chat stream (docs/features/agents.md).
  try {
    const catalog = agentSkills.catalogMessage(projectDir, chat);
    if (catalog) upstreamMessages.push({ role: 'system', content: catalog });
  } catch { /* non-fatal; stream proceeds without skills */ }

  // Agent features summary — a terse list of enabled features and their
  // authorization state in the current project. Tells the model what it
  // can do without the user having to guess or ask. The `list_features`
  // tool gives the full structured state.
  try {
    // Collect what we need for the feature summary.
    const project = require('./settings.js').getProject(projectDir);
    let authz = null;
    try { authz = require('./tools/authorization.js').getAuthorization(projectDir, chat.id); } catch { /* safe default */ }
    let mcpServers = null;
    try { mcpServers = require('./mcp.js').listServers(projectDir); } catch { /* safe default */ }
    const featureMsg = agentFeatures.buildFeatureSummary({ chat, projectDir, project, authz, mcpServers });
    if (featureMsg) {
      upstreamMessages.push({ role: 'system', content: featureMsg });
    }
  } catch { /* non-fatal; stream proceeds without feature summary */ }
  // What this prompt brings along: @-mentions, a changed artifact list, hook
  // context. It is sent right before (or inside) the user's message and stored
  // with that row, so later turns replay it in the same place. Ahead of the
  // transcript it changed the prefix on every such turn, and again on the next
  // one, and the provider re-read the whole chat uncached.
  const promptWire = { before: [] };
  // Tagged files (decisions §15). includeInChat entries ride as `system`,
  // after the profile but before the custom prompt and the transcript. A file
  // the user @-referenced in this message rides with the message instead. A
  // trace line records what was injected without re-reading disk on replay.
  try {
    const injected = tags.resolveForInjection(projectDir, {});
    for (const m of injected) upstreamMessages.push({ role: m.role, content: m.content });
    const always = new Set(injected.map(m => m.relPath));
    const referencedPaths = tags.parseReferences(projectDir, content);
    const referenced = !referencedPaths.length ? []
      : tags.resolveForInjection(projectDir, { referencedPaths }).filter(m => m.role === 'user');
    for (const m of referenced) {
      promptWire.before.push(always.has(m.relPath)
        ? '# File: ' + m.relPath + '\nThe user points at this file. Its content is in the project context above.'
        : m.content);
    }
    if (traceStream && (injected.length || referenced.length)) {
      trace.write(traceStream, 'tags', {
        files: injected.concat(referenced).map(m => ({ path: m.relPath, role: m.role }))
      });
    }
  } catch { /* non-fatal; stream proceeds without tagged files */ }
  // @artifact:<name> mentions (src/artifacts.js) attach for this turn, like a
  // mentioned file, and name the artifact when it could not be attached.
  try {
    let maxBytes;
    try { maxBytes = settings.getApp().fileTagMaxBytes; } catch { /* default applies */ }
    const mentioned = require('./artifacts.js').mentionMessages(projectDir, chatId, content, { maxBytes });
    if (mentioned.length) {
      for (const m of mentioned) promptWire.before.push(m.content);
      if (traceStream) trace.write(traceStream, 'artifacts', { files: mentioned.map(m => ({ path: m.relPath })) });
    }
  } catch { /* non-fatal; stream proceeds without artifacts */ }
  // @terminal (src/tools/cliSession.js): the user points the agent at their
  // open terminal; the note tells it to look with cli_read, which asks for access.
  try {
    const termMsg = require('./tools/cliSession.js').mentionMessage(projectDir, chatId, content);
    if (termMsg) {
      promptWire.before.push(termMsg.content);
      if (traceStream) trace.write(traceStream, 'terminal-mention', {});
    }
  } catch { /* non-fatal; stream proceeds without the terminal note */ }
  // The custom prompt, read from the chat's PINNED snapshot rather than
  // from the prompt store: a chat keeps the text it was attached with, so
  // editing a shared prompt never rewrites an existing chat. Chats written
  // before snapshots existed fall back to a live lookup by `promptId`
  // inside resolveChatPrompt (docs/features/custom-prompts.md).
  try {
    const resolved = prompts.resolveChatPrompt(projectDir, chat);
    if (resolved && resolved.content) {
      upstreamMessages.push({ role: resolved.role, content: resolved.content });
    }
  } catch { /* non-fatal; stream proceeds without the prompt */ }
  // Reconstruct only complete historical tool call/result pairs. An aborted
  // run can leave a persisted call with no result; strict OpenAI-compatible
  // providers reject that orphan on the next send with HTTP 400. The helper
  // also canonicalizes provider-specific call ids for cross-model resumes.
  // The OpenAI `/chat/completions` answer is shared with the advertisement
  // gate in src/ai-stream.js so the two cannot list different providers;
  // `codex`, `anthropic` and `gemini` are named here because they serialize the
  // pairs in their own shape (Responses function_call/function_call_output,
  // Messages tool_use/tool_result, generateContent functionCall/functionResponse).
  const supportsOpenAIToolHistory = supportsOpenAIToolLoop(model.provider)
    || ai.ENDPOINTS[model.provider]?.localOnly // Replay paired calls as CLI transcript context.
    || model.provider === 'codex'
    || model.provider === 'gemini'
    || model.provider === 'anthropic';
  let toolFeedbackMaxBytes;
  try { toolFeedbackMaxBytes = settings.getApp().toolFeedbackMaxBytes; } catch { /* default applies */ }
  const replayOptions = {
    includeTools: supportsOpenAIToolHistory,
    toolFeedbackMaxBytes,
    toolOutput: resolvedToolOutput,
    model: { provider: model.provider, id: model.id },
    thinkingBlocks: replaysThinkingBlocks(model),
    reasoningContent: model.provider === 'deepseek'
  };
  const context = messages.contextFromLastRun(history);
  let wire = new Map();
  try { wire = messages.listWire(projectDir, chatId); } catch { /* plain replay */ }
  // Say what the chat holds only when that changed since it was last said.
  const artifactsNow = agentFeatures.artifactsNote(projectDir, chatId);
  let artifactsSaid = '';
  for (const row of context) {
    const said = row.seq !== userMsg.seq && wire.get(row.seq);
    if (said && typeof said.artifacts === 'string') artifactsSaid = said.artifacts;
  }
  if (artifactsNow !== artifactsSaid) {
    promptWire.artifacts = artifactsNow;
    promptWire.before.unshift(artifactsNow || '[artifacts] none in this chat any more');
  }
  // A retried prompt replaces what it brought along the first time.
  wire.set(userMsg.seq, promptWire);
  upstreamMessages.push(...messages.reconstructUpstreamHistory(context, messages.upstreamContentForMessage, Object.assign({ wire }, replayOptions)));

  // `context.build` hooks run right before model dispatch so extensions and
  // hooks can inject ephemeral context for this turn without mutating the saved
  // transcript.
  // The tool names this turn advertises, for `context.build` hooks: the same
  // list the model gets (off-gates, share gate, wording, the chat's filter),
  // computed by the function the stream and the chat tool preview both use.
  let advertisedToolNames = [];
  try {
    const specs = ai.collectToolSpecs({
      projectDir,
      chatId,
      chat,
      enabledTools: Array.isArray(chat.tools) ? chat.tools : null,
      scheduledRun: !!(internal.origin && internal.origin.kind === 'schedule')
    }).visibleToolSpecs || [];
    advertisedToolNames = specs.map((s) => s && s.function && s.function.name).filter(Boolean);
  } catch { /* no tool list; the hook still runs */ }
  try {
    const hooksMod = require('./hooks.js');
    const ctxOutcome = await hooksMod.runHooks('context.build', {
      model: model.id,
      provider: model.provider,
      messageCount: upstreamMessages.length,
      toolNames: advertisedToolNames.slice(),
      origin: internal.origin || 'user'
    }, { projectDir, chatId, cwd: chatCwd, disabled: internal.noHooks });
    if (ctxOutcome.context) {
      promptWire.context = ctxOutcome.context;
      const last = upstreamMessages[upstreamMessages.length - 1];
      if (last && last.role === 'user') last.content = messages.withHookContext(last.content, { context: ctxOutcome.context });
      else upstreamMessages.push({ role: 'user', content: ctxOutcome.context });
    }
  } catch { /* best-effort */ }
  try {
    const keep = promptWire.before.length || promptWire.context;
    messages.saveWire(projectDir, chatId, [[userMsg.seq, keep ? promptWire : null]]);
  } catch { /* the turn still runs; the next one replays without it */ }

  let assistantContent = '';
  let assistantReasoning = '';
  let assistantMsg = null;
  // The seq of the segment row persisted at the last `assistant_turn_end`, or
  // null when that segment produced no text and nothing was written. The live
  // broadcast reads it so a follower adopts the row's REAL seq — the value the
  // store assigned — instead of a prediction. See the `assistant_turn_end`
  // emit branch.
  let assistantSegmentSeq = null;
  // Track the streaming window so the cost line (which is computed
  // server-side from the upstream's authoritative usage block) also
  // carries the streamingMs the chat UI needs for its tok/s counter.
  // (The chat UI independently tracks its own counter for live
  // updates; the server-side number is the fallback when the client
  // missed frames — e.g. when the tab was backgrounded.)
  //
  // The window is per ROUND (first delta → assistant_turn_end / done),
  // saved on the row that round produced next to that round's own
  // completionTokens. Pairing a whole-turn window with one round's
  // tokens (or the reverse) under- or over-reports tok/s, and the
  // tool-execution gaps between rounds are never counted.
  //
  // The round reader (src/ai-stream.js) measures the window itself and
  // reports it on the round's usage snapshot, because it sees deltas this
  // handler does not: OpenRouter text is buffered until the round ends,
  // and tool arguments or hidden thinking emit no event here. The window
  // tracked below is only the fallback for a round without a snapshot.
  let streamStartedAt = 0;   // set on first message/reasoning delta of a round
  // closeStreamWindow(roundUsage) -> ms of the round's streaming window,
  // and disarms the local one so the next round starts fresh.
  function closeStreamWindow(roundUsage) {
    const ms = streamStartedAt ? Date.now() - streamStartedAt : 0;
    streamStartedAt = 0;
    return roundUsage && roundUsage.streamingMs > 0 ? roundUsage.streamingMs : ms;
  }
  // roundUsageBlock(roundUsage) -> the usage block saved on a row.
  // `hiddenReasoningTokens` (reasoning counted in completionTokens but
  // never streamed) is kept so tok/s can leave those tokens out.
  function roundUsageBlock(roundUsage) {
    // `contextTokens` replaces a prompt count that adds up several requests
    // (CLI providers); null means the context size is not known.
    const promptTokens = roundUsage.contextTokens === undefined ? roundUsage.promptTokens : roundUsage.contextTokens;
    const block = { completionTokens: roundUsage.completionTokens };
    if (promptTokens != null) block.promptTokens = promptTokens;
    // Left out when the provider reported no count, which is not zero.
    if (roundUsage.cacheReadTokens != null) block.cacheReadTokens = roundUsage.cacheReadTokens;
    if (roundUsage.cacheCreationTokens != null) block.cacheCreationTokens = roundUsage.cacheCreationTokens;
    if (roundUsage.cacheDiagnostics) block.cacheDiagnostics = roundUsage.cacheDiagnostics;
    if (roundUsage.hiddenReasoningTokens > 0) block.hiddenReasoningTokens = roundUsage.hiddenReasoningTokens;
    return block;
  }
  // Per-round usage snapshots from ai.js. Each tool round's upstream
  // call reports its own prompt/completion tokens. When a round ends
  // with tool calls, the pending snapshot is attached to the segment
  // persisted at `assistant_turn_end`, giving it a cost. When the
  // turn ends without tool calls, the snapshot is redundant — the
  // `done` handler computes the final cost from aggregated usage.
  let pendingRoundUsage = null;
  // Usage of a round that wrote no text: it has no assistant row, so its
  // first tool call row carries it.
  let toolRoundUsage = null;
  // Where the current tool round's rows start, and the last row this turn saved.
  let roundFromSeq = userMsg.seq;
  let lastSavedSeq = userMsg.seq;
  // Running token/cost totals across all upstream rounds in this turn,
  // used by the status notification's usage row ("12.4K tok · $0.0312").
  // Fed by onRoundCommit (once per round), never by onRoundUsage snapshots.
  let turnTokens = 0;
  let turnCost = 0;
  let turnCostKnown = false;
  // Wall-clock start of this turn, for the status block's elapsed-time row.
  // Armed on the first streamed delta and cleared on turn end, so it measures
  // the model's work rather than the user's think time.
  let turnStartedAt = 0;
  // The most recent tool this turn ran, for the status block's activity row.
  // Reset each turn so it never leaks a tool name from the previous turn.
  let lastToolName = '';
  // Set when a recurring task's run calls skip_notification: it found nothing
  // relevant, so its completion push is left out. Errors still notify.
  let skipCompletionPush = false;
  // Cost already persisted on intermediate segments (assistant_turn_end).
  // The final message must carry only the REMAINING cost so the chat
  // total (segment costs + final cost) equals the true per-round sum —
  // otherwise segment completion tokens are billed twice (once on the
  // segment, once inside the final aggregate).
let persistedSegmentCost = 0;
// Nested subagents are separate billed model calls. ai-stream reports their
// fully resolved total independently so it can be added without pretending
// their tokens used the parent model's price. `liveDelegatedCost` tracks
// `usage_update` deltas as they arrive so a turn that throws or fails before
// `done` still knows what completed subagent rounds cost.
let delegatedCost = null;
// Set once the turn's delegated cost was saved (on `done` or a failure).
// A background subagent on the chat's persistent scope can keep running
// after that; its later `usage_update` deltas are added to the chat total
// directly, or they would never be billed.
let delegatedSettled = false;
let liveDelegatedCost = 0;
let liveDelegatedCostKnown = false;
function accumulateRoundUsage(roundUsage) {
    if (!roundUsage) return;
    turnTokens += (Number(roundUsage.promptTokens) || 0) + (Number(roundUsage.completionTokens) || 0);
    const segCost = computeSegmentCost(roundUsage);
    if (segCost && segCost.known) { turnCost += segCost.total; turnCostKnown = true; }
  }
  // The turn usage as the status block's usage row: token count plus price
  // when pricing is known ('12.4K tok · $0.0312'), or '' before any usage has
  // been reported. It rides the notification BODY — never the title, which the
  // OS shows in a fixed slot and clips first.
  function pushUsageLabel() {
    if (!turnTokens) return '';
    return usage.formatTokens(turnTokens) + ' tok' + (turnCostKnown ? ' · ' + usage.formatCost(turnCost) : '');
  }
  // Per-turn enrichment (cost + usage) is computed once on `done`
  // and reused for both the SSE emit and the persisted assistant
  // message. The chat UI's own live counter and the cost line
  // diverge slightly while the stream is in flight (the live counter
  // is per-delta; the cost line is final); that's intentional.
  let lastEnrichment = null;

  // Compute the cost for an intermediate segment from its round's
  // usage snapshot. Returns null when pricing is unavailable.
  function computeSegmentCost(roundUsage) {
    if (!roundUsage) return null;
    try {
      const app = settings.getApp();
      if (typeof roundUsage.providerCost === 'number' && isFinite(roundUsage.providerCost) && roundUsage.providerCost >= 0) {
        // OpenRouter reports a real input/output split under
        // cost_details; fall back to 0 when the round didn't carry it.
        const split = (v) => (typeof v === 'number' && isFinite(v) && v > 0) ? v : 0;
        return {
          known: true,
          input: split(roundUsage.providerCostInput),
          output: split(roundUsage.providerCostOutput),
          total: roundUsage.providerCost,
          currency: 'USD'
        };
      }
      const result = usage.computeCost({ model, usage: roundUsage, app });
      return { known: result.known, input: result.input, output: result.output, total: result.total, currency: result.currency };
    } catch { return null; }
  }

  // Built-in shell and file tools are always advertised. Their authorization
  // modes decide whether calls prompt, run automatically, or are disabled.
  const shellEnabled = true;
  const fileToolsEnabled = true;

  // App-level knobs (size caps etc.) are read once and passed through
  // to the file tool dispatcher. The dispatcher itself uses the
  // DEFAULT_* constants when these are missing, so passing the whole
  // app object is fine — only the file-tool keys are consulted.
  let appSettings = {};
  try { appSettings = settings.getApp() || {}; } catch { /* defaults apply */ }

  // Resolve the two-slot notification preferences (status, authorization)
  // plus quickActions. Current settings store the two-key shape directly;
  // older stores only had five booleans (progress/completion/errors and
  // askUser/toolAuthorization). Prefer the new keys when present, else
  // derive from the legacy keys. Mirrors normalizePreferences() in
  // frontend/src/components/SettingsNotifications.jsx.
  const notificationPrefs = resolveNotificationPrefs(appSettings.notifications);
  const chatUrl = `/#/chat/${chatId}?projectDir=${encodeURIComponent(projectDir)}`;
  // Exactly two notification channels exist per chat: one replaceable status
  // slot rendered with an ASCII bar, and one authorization/attention slot.
  const statusPushTag = 'chat-' + chatId + '-status';

  // statusBody(sub, percent, info) -> notification body for one device
  //
  // The whole status lives in the body, under the bar: the running message,
  // the position in the work, the turn usage, the elapsed time, the tool, and
  // the model. The notification TITLE stays the chat name — the OS shows it
  // in a fixed, narrow slot and clips it first, so the facts that used to ride
  // there are far more useful in the body, where a wider device simply shows
  // more of them (src/statusBar.js detailLines()).
  //
  // `info` is the fact object from report_progress / task, enriched with the
  // per-turn usage, start time, tool, and model; see statusInfo().
  function statusBody(sub, percent, info) {
    const plan = push.statusBar.planForSubscription(sub);
    return push.statusBar.composeStatusBody(plan, percent, info);
  }

  // statusInfo(data, extra) -> fact object for statusBody()
  //
  // Merges the stream event with this turn's context. Every field is
  // optional: a fact that is not known yet simply does not appear, so the
  // first update of a turn is just the bar and the message.
  function statusInfo(data, extra) {
    const o = extra || {};
    const modelName = model.label || model.id
      ? (((model.providerId || model.provider) ? (model.providerId || model.provider) + '/' : '') + (model.id || model.label || ''))
      : '';
    return {
      title: data && data.title ? String(data.title) : '',
      message: data && data.message ? String(data.message) : '',
      kind: o.kind || (data && data.kind) || '',
      status: data && data.status ? String(data.status) : '',
      current: data && data.current != null ? data.current : undefined,
      total: data && data.total != null ? data.total : undefined,
      // The activity row's parts. A tool the stream named wins over the last
      // tool this turn ran. The elapsed time stands on its own (it is useful
      // without a tool), so it does not depend on one.
      tool: o.tool || lastToolName || '',
      model: modelName,
      time: turnStartedAt ? Math.max(1, Math.round((Date.now() - turnStartedAt) / 1000)) + 's' : '',
      // The operation title is distinct from the chat name and is retained
      // as a fallback when a progress event has no useful message.
      usage: pushUsageLabel()
    };
  }

  // replyPreview(text) -> the assistant's message as notification text: markdown
  // marks dropped, whitespace collapsed, cut to what a notification can show.
  function replyPreview(text) {
    const plain = String(text || '')
      .replace(/```[^\n]*\n?/g, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+)/gm, '')
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return plain.length > 300 ? plain.slice(0, 299).trimEnd() + '…' : plain;
  }

  function hasRecurringTask() {
    // A recurring task's run and a webhook call's run: nobody's browser started them.
    if (internal.origin && (internal.origin.kind === 'schedule' || internal.origin.kind === 'webhook')) return true;
    try { return !!require('./schedules.js').sharedStore().recurring(projectDir, chatId); } catch { return false; }
  }

  function sendChatPush(kind, options = {}) {
    // `attention` hooks (src/hooks.js) may suppress a completion push.
    const hooksMod = require('./hooks.js');
    if (kind === 'completion' && !options.afterHooks && hooksMod.hasHooks('attention', { projectDir, chatId })) {
      const again = () => sendChatPush(kind, Object.assign({}, options, { afterHooks: true }));
      hooksMod.runHooks('attention', { origin: { kind: hookOrigin.kind }, kind: 'completion' }, { projectDir, chatId, cwd: projectDir })
        .then((o) => { if (!o.suppress) again(); }, again);
      return;
    }
    // A recurring run has no browser session; its completion and errors still
    // reach every subscribed device.
    const broadcast = !_pushSessionId && (kind === 'completion' || kind === 'error') && hasRecurringTask();
    if (!_pushSessionId && !broadcast) return;
    const preferenceKey = kind === 'ask_user' || kind === 'tool_authorization'
      ? 'authorization'
      : kind === 'completion' || kind === 'error' || kind === 'progress'
        ? 'status'
        : '';
    if (preferenceKey && notificationPrefs[preferenceKey] === false) return;
    const data = Object.assign({ kind, chatId, projectDir, url: chatUrl }, options.data || {});
    (broadcast ? push.sendPushToAll : (o) => push.sendPushToSession(_pushSessionId, o))({
      title: options.title || ((chat && chat.title) || 'mouaif'),
      body: options.body || '',
      bodyFor: options.bodyFor,
      chatId,
      projectDir,
      tag: options.tag || `chat-${chatId}-${kind}`,
      data,
      actions: options.actions,
      requireInteraction: options.requireInteraction === true
    });
  }

// formatStreamError(err) — one-line, user-facing summary of a
  // failed turn. Persisted as a system message and shown as the
  // chat's error bubble, so keep it short: code + message + the
  // first line of any upstream detail (provider error bodies can
  // run to a full HTML page — useless in a chat bubble).
  function formatStreamError(err) {
    if (!err || typeof err !== 'object') return 'Request failed';
    const code = err.code ? err.code + ': ' : '';
    const msg = err.message || 'Request failed';
    let detail = '';
    if (typeof err.detail === 'string' && err.detail) {
      detail = ' — ' + err.detail.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 1).join(' ').slice(0, 300);
    }
    return '⚠ ' + code + msg + detail;
  }

  // persistStreamError(err) — write the failure into the transcript
  // as a system message so it survives a reload and lands in the
  // chat history (errors belong in the chat, not just in a transient
  // status line). Kept best-effort: a read-only transcript must not
  // mask the original error.
  // Returns the row's clientId (or '' when nothing was saved) so the `error`
  // frame can carry it and the UI's error card is keyed to the saved row.
  function persistStreamError(err) {
    try {
      const row = messages.appendMessage(projectDir, chatId, {
        role: 'system', content: formatStreamError(err), clientId: messages.newClientId('e')
      });
      return (row && row.clientId) || '';
    } catch { return ''; }
  }

  // Keep the server-side chat run alive even if the browser tab or SSE
  // connection disappears. All stream writes are best-effort and the
  // transcript remains authoritative, so a reloaded client can catch up by
  // polling persisted messages instead of causing an upstream abort with
  // "client disconnected".

  // Compute the unpersisted billed cost accumulated before a turn failed or
  // aborted (completed parent rounds not yet saved on a segment, plus any
  // completed subagent rounds).
  function unpersistedBilledCost(resObj) {
    delegatedSettled = true;
    const del = resObj && typeof resObj.delegatedCost === 'number' && isFinite(resObj.delegatedCost) && resObj.delegatedCost >= 0
      ? resObj.delegatedCost
      : (liveDelegatedCostKnown ? liveDelegatedCost : null);
    if (!turnCostKnown && !(del != null && del > 0)) return null;
    const remaining = Math.max(0, (turnCostKnown ? turnCost : 0) + (del || 0) - persistedSegmentCost);
    return {
      known: true,
      input: 0,
      output: 0,
      total: remaining,
      currency: 'USD'
    };
  }

  let result;
  try {
    result = await ai.streamChat({
    model,
    messages: upstreamMessages,
    // Who sent the prompt, for hook `match.origin` on tool events.
    hookOrigin,
    projectDir,
    chatId, // Pass chatId for authorization gate
    // A recurring task's run may finish without a notification (skip_notification).
    scheduledRun: !!(internal.origin && internal.origin.kind === 'schedule'),
    shellEnabled,
    fileToolsEnabled,
    appSettings,
lifecycle,
promptSize: resolvedProfileId,

    toolOutput: resolvedToolOutput,
    thinkingLevel: manualThinking,
    requestPreferences,
    maxOutputTokens: maxOutputTokens || chat.maxOutputTokens || '',
    signal: runController.signal,
    // Chat-scoped orchestration: background subagents of this chat keep
    // running across turns and stay controllable from later turns.
    persistentScope: true,
    // Per-chat tool filter (decisions: chat.tools). null/undefined
    // means "all tools available to the project"; an array (even an
    // empty one) means "restrict to exactly these tool names". The
    // legacy fields above stay so existing API clients keep working.
    // Chat tool filter wins; otherwise all project tools are offered.
    enabledTools: Array.isArray(chat.tools) ? chat.tools : null,
    // Skill declarations and activation read the same chat as the
    // metadata catalog above.
    chat,
    // Per-round usage snapshot (one per upstream API call, including
    // tool rounds). Stashed so `assistant_turn_end` can attach cost
    // to the intermediate segment it persists.
    onRoundUsage: (roundUsage) => { pendingRoundUsage = roundUsage; },
    // The running turn totals (status notification usage row, subagent
    // remainder cost) fold in once per finished round. onRoundUsage is a
    // snapshot stream — Anthropic fires one cumulative snapshot per
    // message_delta — so summing it counted a round once per delta.
    onRoundCommit: (roundUsage) => { accumulateRoundUsage(roundUsage); },
    onToolRound: (round) => { messages.saveRoundWire(projectDir, chatId, roundFromSeq, round, replayOptions); },
    onEvent: (name, data, sent) => {
    // Results and approval notifications belong to the chat even when a
    // background subagent outlives this turn. Persist each result here,
    // independently of whether the turn can still deliver it over SSE.
    if (name === 'tool_result') {
      try {
      lastSavedSeq = messages.appendMessage(projectDir, chatId, {
        role: 'tool', phase: 'result', toolCallId: data.id || '', name: data.name || '',
        ok: !!data.ok, content: JSON.stringify(data.result || {}), hooks: data.hooks
      }).seq;
      } catch { /* non-fatal */ }
    } else if (name === 'usage_update' && delegatedSettled) {
      const late = data && data.cost;
      if (late && late.known && typeof late.total === 'number' && isFinite(late.total) && late.total > 0) {
        try { messages.addChatCost(projectDir, chatId, late.total); } catch { /* non-fatal */ }
      }
      return;
    } else if (name === 'authorization_required' || name === 'ask_user_required') {
      notifyAttention({ sessionId: _pushSessionId, projectDir, chatId, name, data, preferences: notificationPrefs, broadcast: hasRecurringTask(), origin: hookOrigin });
    }
    // The live run key is reused by the next turn. A late callback must
    // not write to the old response or publish into the next live run.
    if (runningChatCancels.get(runKey) !== runController) return;

    // The failed result that follows is saved and emitted once, with its row's
    // clientId. Forwarding this frame too would show a second error card.
    if (name === 'error') { upstreamError = data; return; }
    if (name === 'message' && typeof data.delta === 'string') {
      if (!streamStartedAt) streamStartedAt = Date.now();
      if (!turnStartedAt) turnStartedAt = streamStartedAt;
      assistantContent += data.delta;
      // Keep one current segment even before the first follower joins.
      // No per-token replay log: the strings are already accumulated here.
      liveChat.setSegment(runKey, assistantContent, assistantReasoning);
      emit(name, data);
      return;
      } else if (name === 'reasoning' && typeof data.delta === 'string') {
      if (!streamStartedAt) streamStartedAt = Date.now();
      if (!turnStartedAt) turnStartedAt = streamStartedAt;
      assistantReasoning += data.delta;
      liveChat.setSegment(runKey, assistantContent, assistantReasoning);
      emit(name, data);
      return;
      } else if (name === 'assistant_turn_end') {
        // A tool round is starting: fold the window that just ended into
        // the accumulator and clear the start marker. The next assistant
        // delta re-arms streamStartedAt.
        // The window is saved on the segment row itself (paired with
        // that round's completionTokens) so the row keeps its tok/s
        // after a reload.
        const segmentStreamingMs = closeStreamWindow(pendingRoundUsage);
        // Persist text produced before a tool call at its real transcript
        // position, then start a fresh segment for the post-tool response.
        // Attach the round's usage/cost so this segment shows its own
        // cost line in the chat UI.
        // The same numbers ride the SSE event so the live bubble can
        // render the round's real cost without waiting for reconciliation.
        let segmentCost = null;
        let segmentUsage;
        // The row the segment was persisted as, or null when it produced no
        // text and was not written. The `assistant_turn_end` broadcast sends
        // this row's real `seq` so a follower adopts the store's own identity
        // instead of predicting it (see the emit branch above).
        let segmentRow = null;
        if (assistantContent.trim() || assistantReasoning.trim()) {
        try {
        segmentCost = computeSegmentCost(pendingRoundUsage);
        if (segmentCost && segmentCost.known && typeof segmentCost.total === 'number') {
        persistedSegmentCost += segmentCost.total;
        }
        segmentUsage = pendingRoundUsage ? roundUsageBlock(pendingRoundUsage) : undefined;
        assistantMsg = messages.appendMessage(projectDir, chatId, {
        role: 'assistant', content: assistantContent, reasoning: assistantReasoning, modelId: model.id,
        usage: segmentUsage,
        cost: segmentCost || undefined,
        streamingMs: segmentStreamingMs > 0 ? segmentStreamingMs : undefined,
        clientId: messages.newClientId('a')
        });
        segmentRow = assistantMsg;
        if (traceStream && assistantMsg) {
        const event = trace.eventForMessage(assistantMsg);
        trace.write(traceStream, event.type, event.payload);
        }
        } catch { /* non-fatal */ }
        }
        // Hand the emitted seq to the `assistant_turn_end` live broadcast,
        // captured BEFORE the accumulator reset below. A segment that was not
        // persisted leaves it null, so the broadcast carries no seq at all.
        assistantSegmentSeq = segmentRow && typeof segmentRow.seq === 'number' ? segmentRow.seq : null;
        toolRoundUsage = !segmentRow && pendingRoundUsage ? roundUsageBlock(pendingRoundUsage) : null;
        roundFromSeq = assistantSegmentSeq ?? lastSavedSeq + 1;
        pendingRoundUsage = null;
        assistantContent = '';
        assistantReasoning = '';
        // Emit the enriched frame (cost + usage attached) and skip the
        // generic emit below so the client never sees a cost-less copy.
        // `clientId` names the saved segment row (absent when nothing was
        // saved); both the owner and live followers key their bubble by it.
        emit(name, Object.assign({}, data, {
        usage: segmentUsage,
        cost: segmentCost || undefined,
        streamingMs: segmentStreamingMs > 0 ? segmentStreamingMs : undefined,
        modelId: model.id,
        clientId: segmentRow && segmentRow.clientId ? segmentRow.clientId : undefined
        }));
        return;
      } else if (name === 'tool_call') {
        // Remember the tool for the status block's activity row: it names
        // what the model is doing, which is more useful in a progress
        // notification than a bare percentage.
        if (data && data.name) lastToolName = String(data.name);
        if (!turnStartedAt) turnStartedAt = Date.now();
        try {
          lastSavedSeq = messages.appendMessage(projectDir, chatId, {
            role: 'tool', phase: 'call', toolCallId: data.id || '', name: data.name || '',
            args: data.args || {}, content: JSON.stringify(data.args || {}),
            round: data.round || undefined,
            ...(toolRoundUsage ? { usage: toolRoundUsage, modelId: model.id } : {})
          }).seq;
          toolRoundUsage = null;
        } catch { /* non-fatal */ }
      } else if (name === 'tool_result') {
      // A recurring task's run that found nothing relevant asked to finish quietly.
      if (data && data.name === 'skip_notification' && data.ok) skipCompletionPush = true;
      } else if (name === 'progress_update') {
      // Updatable per-chat push notification for real-time progress.
      // Uses a stable tag so each new progress_update replaces the
      // previous OS notification for this chat (no notification spam).
      const pctNum = data.status === 'failed' ? null
      : data.status === 'completed' ? 100
      : data.current != null && data.total != null
      ? Math.round((Number(data.current) / Math.max(1, Number(data.total))) * 100)
      : null;
      const info = statusInfo(data);
      // Everything the status shows rides in the BODY, under the bar, as a
      // set of optional facts (src/statusBar.js detailLines()): the message,
      // the position in the work, the turn usage, the elapsed time, the
      // tool, and the model. The title stays just the chat name — it is the
      // slot the OS clips first, and a wider device shows more detail rows
      // without the title changing. A task update is one row of facts, not a
      // title row plus a separate task row.
      sendChatPush('progress', {
      title: (chat && chat.title) || 'mouaif',
      bodyFor: (sub) => statusBody(sub, pctNum, info),
      tag: statusPushTag,
      // The service worker draws the progress icon as a ring at this
      // percentage (red when the operation failed), so the icon moves with
      // the bar instead of staying the static app icon.
      data: { progress: pctNum, failed: data.status === 'failed' }
      });
      } else if (name === 'usage_update') {
      const updateCost = data && data.cost;
      if (updateCost && updateCost.known && typeof updateCost.total === 'number' && isFinite(updateCost.total) && updateCost.total > 0) {
      liveDelegatedCost += updateCost.total;
      liveDelegatedCostKnown = true;
      // Followers (a second tab, a page that came back to the running
      // chat) do not get the owner's usage_update frames, so their Total
      // stood still while a subagent ran. Hand them the turn's running
      // subagent cost as one latest-value frame; `done` folds it into the
      // saved final row, which they get from the sync after run_end.
      liveChat.replaceLatest(runKey, 'live_cost', { delegated: liveDelegatedCost });
      }
      } else if (name === 'done') {
      const info = statusInfo({ kind: 'complete', message: 'Response complete' });
      // A recurring chat's notification reads as the message the run wrote, so
      // you can tell what it found without opening the chat.
      const reply = hasRecurringTask() ? replyPreview(assistantContent) : '';
      if (!skipCompletionPush) sendChatPush('completion', {
      title: (chat && chat.title) || 'mouaif',
      ...(reply ? { body: reply } : { bodyFor: (sub) => statusBody(sub, 100, info) }),
      tag: statusPushTag
      });
        // Compute the enrichment once. `cost.known` is true when at
        // least one of the four pricing layers (model, app, builtin)
        // had a non-empty entry for this model id. We always emit
        // the enriched event so the UI can render `--` cleanly; the
        // `known: false` flag tells it not to show a dollar sign.
        let enriched = data;
        // The final row's own streaming window (first delta of the
        // last round → done). It pairs with the final round's
        // completionTokens persisted on the row below; the earlier
        // rounds' windows already live on their segment rows. Closed
        // outside the pricing `try` so a pricing error cannot drop it.
        const finalStreamingMs = closeStreamWindow(pendingRoundUsage);
        delegatedCost = data && typeof data.delegatedCost === 'number' && isFinite(data.delegatedCost) && data.delegatedCost >= 0
          ? data.delegatedCost
          : null;
        delegatedSettled = true;
        try {
          const app = settings.getApp();
          const providerCost = data && typeof data.providerCost === 'number' && isFinite(data.providerCost) && data.providerCost >= 0
            ? data.providerCost
            : null;
          const cost = providerCost == null
            ? usage.computeCost({ model, usage: data && data.usage, app })
            : { known: true, input: 0, output: 0, total: providerCost, currency: 'USD' };
          enriched = Object.assign({}, data, {
            cost: {
              known: cost.known,
              input: cost.input,
              output: cost.output,
              total: cost.total,
              currency: cost.currency
            },
            streamingMs: finalStreamingMs,
            modelId: model.id
          });
        } catch { /* keep data as-is on any pricing resolution error */ }
        // Cost and usage on the final row are REMAINDER values, not the
        // turn aggregate:
        //   - Intermediate segments (assistant_turn_end) already carry
        //     their own round's usage + cost.
        //   - `turnCost` accumulated EVERY round's real cost — including
        //     tool rounds that produced no text and would otherwise
        //     vanish from the chat total.
        //   - Charging the full aggregate here would double-bill the
        //     segment completion tokens; charging only this round's
        //     snapshot would drop the no-text rounds entirely.
        // So: final cost = parent turnCost + delegatedCost − persistedSegmentCost,
        // and the usage block shows this round's own footprint (the aggregate
        // stays on the SSE event's usage block for the live "Context"
        // display). The SAME remainder rides the SSE `done` cost so the
        // in-flight chat total (segments + live final) matches the
        // persisted total exactly — no jump on reload.
        const finalRoundUsage = pendingRoundUsage;
        pendingRoundUsage = null;
        let remainderCost = enriched.cost;
        if (turnCostKnown && delegatedCost != null && enriched.cost && enriched.cost.known) {
          const remaining = Math.max(0, turnCost + delegatedCost - persistedSegmentCost);
          remainderCost = {
            known: true,
            input: 0,
            output: 0,
            total: remaining,
            currency: (enriched.cost && enriched.cost.currency) || 'USD'
          };
          enriched = Object.assign({}, enriched, { cost: remainderCost });
        } else if (persistedSegmentCost > 0 && enriched.cost && enriched.cost.known) {
          // No exact split: the delegated part is unpriced. The cost above is
          // still the whole turn's, and the segments already carry their share.
          remainderCost = {
            known: true,
            input: 0,
            output: 0,
            total: Math.max(0, turnCostKnown ? turnCost - persistedSegmentCost : 0, enriched.cost.total - persistedSegmentCost),
            currency: enriched.cost.currency || 'USD'
          };
          enriched = Object.assign({}, enriched, { cost: remainderCost });
        }
        // The final round's own output count, paired with the round's
        // `streamingMs` so the client's tok/s matches the persisted row
        // (`usage` on this frame is the turn aggregate).
        if (finalRoundUsage && finalRoundUsage.completionTokens > 0) {
          enriched = Object.assign({}, enriched, {
            roundCompletionTokens: finalRoundUsage.completionTokens,
            roundHiddenReasoningTokens: finalRoundUsage.hiddenReasoningTokens > 0 ? finalRoundUsage.hiddenReasoningTokens : undefined
          });
        }
        lastEnrichment = enriched;
        // Persist the assistant message so a chat that is later
        // reopened renders the same numbers (decision §14 — the usage
        // block rides the message).
        if (assistantContent.trim() || assistantReasoning.trim()) {
          try {
            const persistUsage = finalRoundUsage ? roundUsageBlock(finalRoundUsage) : (data && data.usage);
            assistantMsg = messages.appendMessage(projectDir, chatId, {
              role: 'assistant',
              content: assistantContent,
              reasoning: assistantReasoning,
              usage: persistUsage,
              cost: remainderCost,
              // Without this round's own usage the row falls back to the
              // turn aggregate, which must not be paired with one
              // round's window: save no window, so no tok/s is shown.
              streamingMs: finalRoundUsage ? finalStreamingMs : undefined,
              modelId: enriched.modelId,
              clientId: messages.newClientId('a')
            });
            const blocks = sent && replayWire.slimBlocks(sent.anthropicBlocks);
            if (blocks) messages.saveWire(projectDir, chatId, [[assistantMsg.seq, { model: replayWire.modelKey(model), blocks }]]);
          } catch { /* non-fatal */ }
        }
        // The saved final row's id rides `done` so the UI keys its bubble by it.
        if (assistantMsg && assistantMsg.clientId) enriched = Object.assign({}, enriched, { clientId: assistantMsg.clientId });
        // A reply that ended for a reason other than completion gets a
        // note row after it, persisted like a turn error (⚠ marker) so it
        // survives a reload and stays out of the model's history.
        const notice = finishNotice(turnFinishReason);
        if (notice) {
          let noticeClientId = '';
          try {
            const row = messages.appendMessage(projectDir, chatId, { role: 'system', content: '\u26a0 ' + notice, clientId: messages.newClientId('e') });
            noticeClientId = (row && row.clientId) || '';
          } catch { /* best-effort */ }
          enriched = Object.assign({}, enriched, { notice: { reason: turnFinishReason, message: notice, clientId: noticeClientId || undefined } });
        }
        if (traceStream && assistantMsg) {
          const event = trace.eventForMessage(assistantMsg);
          trace.write(traceStream, event.type, event.payload);
        }
        // Close the final segment for followers too: tool rounds get their
        // boundary from ai-stream.js, the last segment does not, so without
        // this a follower dropped its live bubble at run_end and redrew it
        // from the poll (a flash and a scroll jump).
        if (assistantMsg) {
          liveChat.pushTransient(runKey, 'assistant_turn_end', {
            content: assistantContent, hasToolCalls: false,
            seq: typeof assistantMsg.seq === 'number' ? assistantMsg.seq : undefined,
            clientId: assistantMsg.clientId
          });
          liveChat.setSegment(runKey, '', '');
          liveChat.setUsage(runKey, null);
        }
        emit('done', enriched);
        hostEvent('turn.end', { toolCount: turnToolCount, text: (assistantContent || '').slice(0, 8192) });
        return;
      }
      emit(name, data);
    }
  });
  } catch (streamErr) {
  // A throw out of the streaming layer must still clear the running
  // marker or the chat would look busy forever after a reload.
  runningChats.delete(runKey);
  runningChatCancels.delete(runKey);
  if (traceStream) trace.close(traceStream);
  // Stop is a normal user action, not a failed provider turn. Some
  // providers throw a transport-specific error when their request is
  // aborted, so the AbortSignal is the authority here rather than the
  // error's code/message. Do not persist or emit an error: doing so
  // creates a red error card (and, after reconciliation, a duplicate
  // copy of the same card) for an intentional cancellation.
  if (runController.signal.aborted) {
  fireTurnError('EABORTED', 'stopped', true);
  if (assistantContent.trim() || assistantReasoning.trim()) {
  try {
    messages.appendMessage(projectDir, chatId, {
    role: 'assistant', content: assistantContent, reasoning: assistantReasoning,
    cost: unpersistedBilledCost(null) || undefined, modelId: model.id,
    clientId: messages.newClientId('a')
    });
  } catch { /* non-fatal */ }
  }
  liveChat.finishLiveChat(runKey, 'stopped');
  res.end();
  return;
  }
  const errPayload = { code: 'EINTERNAL', message: streamErr && streamErr.message ? streamErr.message : 'stream failed' };
  fireTurnError(errPayload.code, errPayload.message, false);
    const info = statusInfo({ kind: 'error', message: 'Error: ' + errPayload.message });
    // Capture the failure's context before resetting the completed turn.
    lastToolName = '';
    turnStartedAt = 0;
    const partialCost = unpersistedBilledCost(null);
    if (assistantContent.trim() || assistantReasoning.trim()) {
      try {
        messages.appendMessage(projectDir, chatId, {
          role: 'assistant',
          content: assistantContent,
          reasoning: assistantReasoning,
          cost: partialCost || undefined,
          modelId: model.id,
          clientId: messages.newClientId('a')
        });
      } catch { /* non-fatal */ }
    } else if (partialCost && partialCost.known && partialCost.total > 0) {
      try { messages.addChatCost(projectDir, chatId, partialCost.total); } catch { /* non-fatal */ }
    }
    const errClientId = persistStreamError(errPayload);
    if (errClientId) errPayload.clientId = errClientId;
    try { emit('error', errPayload); } catch { /* socket closed */ }
    liveChat.finishLiveChat(runKey, liveOutcome);
    sendChatPush('error', {
      title: (chat && chat.title) || 'mouaif',
      // An error is a fact set too: the message, then whatever usage and
      // context the turn had reached before it failed.
      bodyFor: (sub) => statusBody(sub, null, info),
      tag: statusPushTag
    });
    res.end();
    return;
  }

      if (!result.ok) {
        // Stop is a normal user action, not a failed provider turn. The
        // upstream may report that cancellation as `{ code: 'EABORTED' }`,
        // or a provider wrapper may return a different abort error; the
        // controller signal is authoritative. Persist any text produced
        // before Stop, but never write/emit an error row for the deliberate
        // cancellation. Otherwise the client renders a red card immediately
        // and reconciliation renders the persisted EUPSTREAM/EABORTED row a
        // second time.
        if (runController.signal.aborted) {
          fireTurnError('EABORTED', 'stopped', true);
          if (assistantContent.trim() || assistantReasoning.trim()) {
            try {
              messages.appendMessage(projectDir, chatId, {
                role: 'assistant',
                content: assistantContent,
                reasoning: assistantReasoning,
                usage: pendingRoundUsage ? roundUsageBlock(pendingRoundUsage) : undefined,
                cost: unpersistedBilledCost(result) || undefined,
                streamingMs: (pendingRoundUsage && closeStreamWindow(pendingRoundUsage)) || undefined,
                modelId: model.id,
                clientId: messages.newClientId('a')
              });
            } catch { /* non-fatal */ }
          } else {
            const partialCost = unpersistedBilledCost(result);
            if (partialCost && partialCost.known && partialCost.total > 0) {
              try { messages.addChatCost(projectDir, chatId, partialCost.total); } catch { /* non-fatal */ }
            }
          }
          if (traceStream) trace.close(traceStream);
          runningChats.delete(runKey);
          runningChatCancels.delete(runKey);
          lastToolName = '';
          turnStartedAt = 0;
          liveChat.finishLiveChat(runKey, 'stopped');
          res.end();
          return;
        }
        // Always surface the failure — even when the stream produced
  // partial content before dying. The old guard
  // (`!assistantContent && !assistantReasoning`) silently dropped
  // mid-turn failures: the client saw the socket close with no
  // `done` and no `error`, leaving the chat stuck on "streaming…"
  // with zero explanation. Persist any partial output first, then
  // the error itself, so the transcript shows exactly what the
  // model produced before the failure.
  const errPayload = Object.assign({ code: result.error.code || 'EUPSTREAM' }, upstreamError, result.error);
  fireTurnError(errPayload.code, errPayload.message || '', false);
    const partialCost = unpersistedBilledCost(result);
    if (assistantContent.trim() || assistantReasoning.trim()) {
      try {
        messages.appendMessage(projectDir, chatId, {
          role: 'assistant',
          content: assistantContent,
          reasoning: assistantReasoning,
          usage: pendingRoundUsage
            ? roundUsageBlock(pendingRoundUsage)
            : (result.usage && (result.usage.promptTokens || result.usage.completionTokens) ? result.usage : undefined),
          cost: partialCost || undefined,
          streamingMs: (pendingRoundUsage && closeStreamWindow(pendingRoundUsage)) || undefined,
          modelId: model.id,
          clientId: messages.newClientId('a')
        });
      } catch { /* non-fatal */ }
    } else if (partialCost && partialCost.known && partialCost.total > 0) {
      try { messages.addChatCost(projectDir, chatId, partialCost.total); } catch { /* non-fatal */ }
    }
    const errClientId = persistStreamError(errPayload);
    if (errClientId) errPayload.clientId = errClientId;
    emit('error', errPayload);
    const info = statusInfo({ kind: 'error', message: 'Error: ' + (errPayload.message || 'upstream error') });
    sendChatPush('error', {
      title: (chat && chat.title) || 'mouaif',
      bodyFor: (sub) => statusBody(sub, null, info),
      tag: statusPushTag
    });
  }
  if (traceStream) trace.close(traceStream);
  runningChats.delete(runKey);
  runningChatCancels.delete(runKey);
  // The turn is over, so its status facts stop applying to the next one.
  lastToolName = '';
  turnStartedAt = 0;
  liveChat.finishLiveChat(runKey, liveOutcome);
  // `turn.end` after the turn is saved and the chat is free; a hook may
  // start one follow-up turn (src/hookTurns.js).
  // The whole answer: `assistantContent` only holds the text after the last
  // tool call, so read every assistant row this turn saved. A long answer
  // keeps its end, where the model sums up.
  function turnAnswerText() {
    let text = assistantContent;
    try {
      const after = userMsg && typeof userMsg.seq === 'number' ? userMsg.seq : null;
      const rows = messages.listMessages(projectDir, chatId)
        .filter((m) => m && m.role === 'assistant' && (after === null || (typeof m.seq === 'number' && m.seq > after)) && m.content && m.content.trim());
      if (rows.length) text = rows.map((m) => m.content.trim()).join('\n\n');
    } catch { /* fall back to the last segment */ }
    const max = 16 * 1024;
    return text.length > max ? '…' + text.slice(text.length - max + 1) : text;
  }
  if (result && result.ok) {
    hookTurns.fireTurnEnd(Object.assign({
      modelId, providerId, sessionToken, lifecycle,
      text: turnAnswerText(),
      usage: lastEnrichment && lastEnrichment.usage ? lastEnrichment.usage : null,
      cost: turnCostKnown ? { total: turnCost + (delegatedCost || 0), currency: 'USD' } : null,
      toolCount: turnToolCount
    }, turnHookBase), {
      startTurn: (b, life, token) => startChatTurn(b, life, token),
      isRunning: () => runningChats.has(runKey)
    }).catch(() => {});
  }
  res.end();
}

module.exports = { handleChats, handleChatStream, startChatTurn };

// finishNotice(reason) -> string | '' — the transcript note for a reply that
// ended early. Providers name the same causes differently (OpenAI `length` /
// `content_filter`, Anthropic `max_tokens` / `refusal` / `pause_turn`,
// Gemini `MAX_TOKENS` / `SAFETY`); normal endings return ''.
function finishNotice(reason) {
  const r = String(reason || '');
  if (/^(length|max_tokens|max_output_tokens|MAX_TOKENS)$/.test(r)) {
    return 'ETRUNCATED: The reply was cut off at the output-token limit (' + r + '). Raise the chat\'s max output tokens, or ask the model to continue.';
  }
  if (r === 'refusal') return 'EREFUSAL: The model declined to continue this reply (refusal).';
  if (r === 'pause_turn') return 'EPAUSED: The provider paused this turn (pause_turn). Send a follow-up to let the model continue.';
  if (/^(content_filter|SAFETY|RECITATION|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY)$/.test(r)) {
    return 'EFILTERED: The provider\'s content filter stopped the reply (' + r + ').';
  }
  if (/^(MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|TOO_MANY_TOOL_CALLS|MISSING_THOUGHT_SIGNATURE)$/.test(r)) {
    return 'ETOOLCALL: The provider stopped the reply because of a tool call (' + r + '). Send a follow-up to try again.';
  }
  return '';
}
