'use strict';
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const chats = require('./chats.js');
const messages = require('./messages.js');
const mcp = require('./mcp.js');
const apps = require('./mcp-apps.js');
const authz = require('./tools/authorization.js');
const { sendJSON, readJsonOr400, expectedOrigin, runningChats, runningKey } = require('./server-shared.js');
const { buildPolicy, createSandboxService } = require('./mcp-apps-sandbox.js');
const { pickEncoding } = require('./server-web-static.js');
const { err } = require('./util.js');

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const COMPRESS_MOUNT_FROM = 16 * 1024;

// A single-file view carries the MCP Apps SDK inline (about 420 KB) because it
// has no network to fetch it with, so its mount response is worth compressing.
async function sendMount(req, res, data) {
  const json = JSON.stringify(data);
  const encoding = Buffer.byteLength(json) >= COMPRESS_MOUNT_FROM ? pickEncoding(req, '.json') : null;
  if (!encoding) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(json);
    return;
  }
  const body = encoding === 'br'
    ? await brotli(json, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_LGWIN]: 20 } })
    : await gzip(json, { level: 6 });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': encoding, Vary: 'Accept-Encoding' });
  res.end(body);
}

function createMcpAppsHost(lifecycle = {}) {
  const sandbox = createSandboxService();
  const mounts = new Map();
  const messageLimits = new Map(); // project/chat scoped; remount cannot bypass rate limits
  function dispose(id, abandoned) {
    const mount = mounts.get(id) || abandoned;
    if (!mount) return;
    mounts.delete(id);
    sandbox.revoke(mount.ticket.token);
    for (const request of mount.requests.values()) {
      request.controller.abort();
      try { authz.recordDecision(mount.projectDir, mount.chatId, request.callId, 'deny'); } catch { /* not pending */ }
    }
  }
  // A lost browser DELETE must not leave a capability or approval alive.
  // Host polling renews a short lease; absolute expiry is never renewed.
  const timer = setInterval(() => {
    for (const mount of mounts.values()) {
      try { validate(mount); } catch { /* validate revokes invalid mounts */ }
    }
    for (const [key, limit] of messageLimits) if (!limit.busy && limit.at < Date.now() - 60000) messageLimits.delete(key);
  }, 5000);
  timer.unref();

  // An extension surface (docs/features/extensions.md) stays valid while its
  // extension is active here, its chat (if any) exists and, for a ui://
  // surface, its server session and resource are the ones it mounted.
  function validateSurface(mount) {
    const found = require('./extensions.js').surface(mount.projectDir, mount.extensionId, mount.surfaceId);
    if (!found) throw err('EMCP_APP_GONE', 'The extension was turned off or changed');
    // Identical markup or resource URIs can belong to a different owner or
    // permission grant. Never carry capabilities across that boundary.
    const permissions = found.ext.permissions;
    const sameGrant = permissions.length === mount.permissions.length && permissions.every((p, i) => p === mount.permissions[i]);
    if (found.scope !== mount.scope || found.revision !== mount.revision || !sameGrant) throw err('EMCP_APP_STALE', 'The extension changed; reload');
    if (mount.chatId && !chats.getChat(mount.projectDir, mount.chatId)) throw err('EMCP_APP_GONE', 'Chat was removed');
    if (!mount.uri) {
      if (found.ui.html !== mount.html) throw err('EMCP_APP_STALE', 'The extension changed; reload');
      return null;
    }
    if (found.ui.resourceUri !== mount.uri || found.serverSlug !== mount.serverSlug) throw err('EMCP_APP_STALE', 'The extension changed; reload');
    const server = mcp.listServers(mount.projectDir).find(s => s.id === mount.serverId && s.slug === mount.serverSlug);
    const session = mcp._sessions.get(mount.projectDir + '::' + mount.serverId);
    if (!server || session !== mount.session || session?.status !== 'ready') throw err('EMCP_APP_GONE', 'The extension’s server disconnected');
    if (session.appResourceEpoch !== mount.epoch) throw err('EMCP_APP_STALE', 'The extension’s view changed; reload');
    for (const request of mount.requests.values()) {
      if (request.done || request.controller.signal.aborted || !request.tool) continue;
      const target = session.tools.find(t => t.name === request.tool.name);
      if (!target || !apps.toolVisibleTo(target, 'app')
        || authz.effectiveConfig(mount.projectDir, mcp.composedToolName(server.slug, request.tool.name), mount.chatId).mode === 'off') {
        throw err('ETOOL_DISABLED', 'A requested tool was disabled or removed');
      }
    }
    return session;
  }

  function validate(mount) {
    try {
      if (!mount || mounts.get(mount.id) !== mount || mount.expires <= Date.now() || mount.lease <= Date.now()) {
        throw err('EMCP_APP_GONE', 'MCP App was closed or expired');
      }
      if (mount.kind === 'surface') return validateSurface(mount);
      if (!chats.getChat(mount.projectDir, mount.chatId)) throw err('EMCP_APP_GONE', 'Chat was removed');
      if (mount.creationTool) {
        if (authz.effectiveConfig(mount.projectDir, mount.creationTool, mount.chatId).mode === 'off') {
          throw err('ETOOL_DISABLED', 'MCP App source tool is disabled');
        }
        return null;
      }
      const server = mcp.listServers(mount.projectDir).find(s => s.id === mount.serverId && s.slug === mount.serverSlug);
      const session = mcp._sessions.get(mount.projectDir + '::' + mount.serverId);
      if (!server || session !== mount.session || session?.status !== 'ready') throw err('EMCP_APP_GONE', 'MCP App server disconnected');
      if (authz.effectiveConfig(mount.projectDir, mount.sourceTool, mount.chatId).mode === 'off') {
        throw err('ETOOL_DISABLED', 'MCP App source tool is disabled');
      }
      const tool = session.tools.find(t => mcp.composedToolName(server.slug, t.name) === mount.sourceTool);
      if (!apps.toolVisibleTo(tool, 'model') || tool?._meta?.ui?.resourceUri !== mount.uri) {
        throw err('EMCP_APP_STALE', 'MCP App source tool changed; reload');
      }
      if (session.appResourceEpoch !== mount.epoch) throw err('EMCP_APP_STALE', 'MCP App resource changed; reload');
      for (const request of mount.requests.values()) {
      if (request.done || request.controller.signal.aborted) continue;
      const target = session.tools.find(t => t.name === request.tool.name);
      if (!target || !apps.toolVisibleTo(target, 'app')
      || authz.effectiveConfig(mount.projectDir, mcp.composedToolName(server.slug, request.tool.name), mount.chatId).mode === 'off') {
      throw err('ETOOL_DISABLED', 'MCP App requested tool was disabled or removed');
      }
      }
      return session;
    } catch (error) {
      // Authorization may finish after disposal; clear any late prompt too.
      if (mount) dispose(mount.id, mount);
      throw error;
    }
  }

  // mountSurface(body, origin) — an extension's UI in a slot (dock, sheet,
  // settings page, tool renderer, project card). The view is resolved from the
  // extension registry by id, never from a URI or HTML the browser sends.
  async function mountSurface(body, origin) {
    const { projectDir, chatId, extensionId, surfaceId } = body;
    if (typeof projectDir !== 'string' || !projectDir || typeof extensionId !== 'string' || typeof surfaceId !== 'string') {
      throw err('EBADINPUT', 'projectDir, extensionId and surfaceId are required');
    }
    if (chatId !== undefined && chatId !== null && typeof chatId !== 'string') throw err('EBADINPUT', 'chatId must be a string');
    const extensions = require('./extensions.js');
    const found = extensions.surface(projectDir, extensionId, surfaceId);
    if (!found) throw err('EMCP_NOTFOUND', 'This extension view is not available here (off, not trusted or removed)');
    if (extensions.CHAT_SLOTS.includes(found.ui.slot) && !chatId) throw err('EBADINPUT', 'This view lives in a chat; chatId is required');
    if (chatId && !chats.getChat(projectDir, chatId)) throw err('EMCP_NOTFOUND', 'Chat not found');
    // A tool renderer shows one persisted call: its arguments and result come
    // from the transcript, and the call's tool must match the renderer.
    let callArgs = {};
    let callResult = { content: [], structuredContent: { mouaif: { type: 'mounted', slot: found.ui.slot } } };
    let callId = null;
    let messageSeq = null;
    if (found.ui.slot === 'chat.list.action') {
      // One chat of the list: its id and title (no messages; chat.recent reads them).
      const chat = chats.getChat(projectDir, chatId);
      const info = { type: 'chat', slot: found.ui.slot, chatId, title: (chat && chat.title) || '' };
      callResult = { content: [], structuredContent: { mouaif: info } };
    } else if (found.ui.slot === 'message.action') {
      // One saved message: its role must match; the text only with chat.read.
      const seq = Number(body.messageSeq);
      if (!Number.isSafeInteger(seq)) throw err('EBADINPUT', 'messageSeq is required for a message action');
      const row = messages.getMessageBySeq(projectDir, chatId, seq);
      if (!row || (row.role !== 'user' && row.role !== 'assistant')) throw err('EMCP_NOTFOUND', 'Message not found');
      if (row.role !== found.ui.match.role) throw err('EMCP_VISIBILITY', 'This action does not handle ' + row.role + ' messages');
      messageSeq = seq;
      const info = { type: 'message', slot: found.ui.slot, role: row.role, messageSeq: seq };
      if (found.ext.permissions.includes('chat.read')) {
        const text = String(row.content || '');
        info.text = text.length > 32 * 1024 ? text.slice(0, 32 * 1024) + '…' : text;
      }
      callResult = { content: info.text !== undefined ? [{ type: 'text', text: info.text }] : [], structuredContent: { mouaif: info } };
    } else if (found.ui.slot === 'tool.renderer') {
      if (typeof body.callId !== 'string' || !body.callId) throw err('EBADINPUT', 'callId is required for a tool renderer');
      const rows = messages.listMessages(projectDir, chatId);
      const call = rows.find(r => r.role === 'tool' && r.phase === 'call' && r.toolCallId === body.callId);
      const result = rows.find(r => r.role === 'tool' && r.phase === 'result' && r.toolCallId === body.callId);
      if (!call || !result) throw err('EMCP_NOTFOUND', 'Completed tool call not found');
      if (!require('./hooks.js')._toolMatches(found.ui.match.tool, String(call.name || ''))) {
        throw err('EMCP_VISIBILITY', 'This renderer does not handle ' + call.name);
      }
      callId = body.callId;
      callArgs = call.args && typeof call.args === 'object' ? call.args : {};
      let parsed;
      try { parsed = JSON.parse(result.content); } catch { parsed = undefined; }
      // MCP results pass through; a native tool's JSON becomes structuredContent.
      callResult = parsed && Array.isArray(parsed.content) ? parsed
        : { content: [{ type: 'text', text: String(result.content || '') }], ...(parsed && typeof parsed === 'object' ? { structuredContent: parsed } : {}) };
    }
    let html;
    let policy;
    let server = null;
    let session = null;
    let epoch;
    if (found.ui.html) {
      // The same bundled MCP Apps SDK as an on-the-fly app (window.mouaifApp,
      // connected): a view without network still speaks the protocol.
      html = require('./instant-mcp-apps.js').renderHtml(found.ui.html, 'html', found.ext.name + ' · ' + found.ui.title);
      // A single-file view gets no network, like an on-the-fly app.
      policy = buildPolicy({ csp: { connectDomains: [], resourceDomains: [] } }, origin);
    } else {
      server = mcp.listServers(projectDir).find(s => s.slug === found.serverSlug);
      if (!server) throw err('EMCP_NOTFOUND', 'The extension’s MCP server is not set up');
      session = mcp._sessions.get(projectDir + '::' + server.id);
      if (!session || session.status !== 'ready') {
        await mcp.startServer(projectDir, server.id);
        session = mcp._sessions.get(projectDir + '::' + server.id);
      }
      if (!session || session.status !== 'ready') throw err('EMCP_NOSESSION', 'The extension’s MCP server did not start');
      epoch = session.appResourceEpoch;
      const resource = await mcp.readAppResource(projectDir, server.id, found.ui.resourceUri, { refresh: true, declaredByExtension: true });
      if (epoch !== session.appResourceEpoch) throw err('EMCP_APP_STALE', 'The extension’s view changed during mount; retry');
      html = resource.text;
      policy = buildPolicy(resource._meta.ui, origin);
    }
    if (mounts.size >= 64) throw err('EMCP_APP_LIMIT', 'Too many open MCP Apps');
    const ticket = await sandbox.issue(origin, policy);
    if (mounts.size >= 64) {
      sandbox.revoke(ticket.token);
      throw err('EMCP_APP_LIMIT', 'Too many open MCP Apps');
    }
    const id = crypto.randomBytes(24).toString('base64url');
    const mount = { id, kind: 'surface', hostOrigin: origin, projectDir, chatId: chatId || null,
      extensionId, surfaceId, slot: found.ui.slot, scope: found.scope, revision: found.revision,
      permissions: found.ext.permissions.slice(), events: (found.ui.events || []).slice(),
      serverId: server ? server.id : null, serverSlug: server ? server.slug : null, session, uri: found.ui.resourceUri || null,
      html: found.ui.html || null, epoch, callId, messageSeq,
      title: found.ext.name + ' · ' + found.ui.title, ticket,
      expires: Date.now() + 30 * 60 * 1000, lease: Date.now() + 20000, requests: new Map() };
    mounts.set(id, mount);
    validate(mount);
    sandbox.bind(ticket.token, () => { validate(mount); });
    return { enabled: true, id, url: ticket.url, origin: ticket.origin, title: mount.title, html, csp: policy.csp, permissions: {},
      arguments: callArgs, result: callResult,
      surface: { extensionId, surfaceId, slot: mount.slot, title: found.ui.title, extensionName: found.ext.name,
        permissions: mount.permissions, events: mount.events, hasServer: !!server } };
  }

  async function handle(req, res, parsed, publicOrigin) {
    try {
    const sandboxMatch = parsed.pathname.match(/^\/api\/mcp\/apps\/sandbox\/([A-Za-z0-9_-]+)$/);
    if (sandboxMatch) {
      return sandbox.handleProxy(req, res, sandboxMatch[1]);
    }
    const origin = expectedOrigin(req, publicOrigin);
    // Keep no-Origin CLI calls, but reject browser cross-site/no-Origin
    // traffic and opaque frames. The ordinary access gate still applies.
    if (!origin || (req.headers.origin !== undefined && req.headers.origin !== origin)
      || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin' && req.headers['sec-fetch-site'] !== 'none')) {
      return sendJSON(res, 403, { error: 'MCP App host origin mismatch', code: 'EORIGIN' });
    }
    const deleting = req.method === 'DELETE' && /^\/api\/mcp\/apps\/[A-Za-z0-9_-]+$/.test(parsed.pathname);
    if (req.method !== 'POST' && !deleting) return sendJSON(res, 405, { error: 'Unsupported App method', code: 'EBADINPUT' });
    const body = await readJsonOr400(req, res);
      if (!body) return;
      if (parsed.pathname === '/api/mcp/apps/mount' && req.method === 'POST' && body.extensionId !== undefined) {
        return await sendMount(req, res, await mountSurface(body, origin));
      }
      if (parsed.pathname === '/api/mcp/apps/mount' && req.method === 'POST') {
        const { projectDir, chatId, callId } = body;
        if (typeof projectDir !== 'string' || typeof chatId !== 'string' || typeof callId !== 'string') throw err('EBADINPUT', 'projectDir, chatId and callId are required');
        if (!chats.getChat(projectDir, chatId)) throw err('EMCP_NOTFOUND', 'Chat not found');
        // The frame identity and original tool input/result come from persisted
        // transcript rows, never server IDs or HTML supplied by the browser.
        const rows = messages.listMessages(projectDir, chatId);
        const call = rows.find(r => r.role === 'tool' && r.phase === 'call' && r.toolCallId === callId);
        const result = rows.find(r => r.role === 'tool' && r.phase === 'result' && r.toolCallId === callId);
        if (!call || !result) throw err('EMCP_NOTFOUND', 'Completed tool call not found');
        if (call.name === 'show_chat_app' || call.name === 'create_mcp_app') {
        let created;
        try { created = JSON.parse(result.content); } catch { /* invalid result */ }
        if (created?.ok !== true || !created.path || created.chatId) return sendJSON(res, 200, { enabled: false });
        if (authz.effectiveConfig(projectDir, call.name, chatId).mode === 'off') throw err('ETOOL_DISABLED', 'MCP tool is disabled');
        const instantApps = require('./instant-mcp-apps.js');
        const artifacts = require('./artifacts.js');
        let app;
        try { app = instantApps.readAppSource(projectDir, chatId, created.path); }
        catch (e) {
          if (e.code === 'ENOENT' || e.code === 'ENOTFOUND') throw err('EMCP_NOTFOUND', 'This app’s file was renamed or deleted');
          throw e;
        }
        const { source, kind } = app;
        const appName = created.name || created.server?.name || call.args?.name || 'On-the-fly app';
        // Read the revision before the data, so a write in between still reloads.
        const ownName = created.path.startsWith(artifacts.LINK_PREFIX) ? artifacts.checkName(created.path) : null;
        const watched = [...(ownName ? [ownName] : []), ...(kind === 'html' ? artifacts.listLinks(source) : [])];
        const revision = watched.length ? artifacts.revision(projectDir, chatId, watched) : null;
        const html = instantApps.renderHtml(source, kind, appName, { link: linked => artifacts.resolveLinks(projectDir, chatId, linked) });
        const policy = buildPolicy({ csp: { connectDomains: [], resourceDomains: [] } }, origin);
        if (mounts.size >= 64) throw err('EMCP_APP_LIMIT', 'Too many open MCP Apps');
        const ticket = await sandbox.issue(origin, policy);
        if (mounts.size >= 64) {
        sandbox.revoke(ticket.token);
        throw err('EMCP_APP_LIMIT', 'Too many open MCP Apps');
        }
        const id = crypto.randomBytes(24).toString('base64url');
        const mount = { id, hostOrigin: origin, projectDir, chatId, creationTool: call.name, watched,
        title: appName, ticket, expires: Date.now() + 30 * 60 * 1000, lease: Date.now() + 20000, requests: new Map() };
        mounts.set(id, mount);
        validate(mount);
        sandbox.bind(ticket.token, () => { validate(mount); });
        return await sendMount(req, res, { enabled: true, id, url: ticket.url, origin: ticket.origin,
        title: mount.title, html, csp: policy.csp, permissions: {},
        arguments: {}, result: created, revision, inline: created.inline === true });
        }
        let parsedTool = mcp.parseServerSlugAndToolName(call.name);
        if (!parsedTool) throw err('EBADINPUT', 'Not an MCP tool call');
        const sourceTool = mcp.composedToolName(parsedTool.serverSlug, parsedTool.toolName);
        const server = mcp.listServers(projectDir).find(s => s.slug === parsedTool.serverSlug);
        if (!server) throw err('EMCP_NOTFOUND', 'MCP server not found');
        if (authz.effectiveConfig(projectDir, call.name, chatId).mode === 'off'
        || authz.effectiveConfig(projectDir, sourceTool, chatId).mode === 'off') throw err('ETOOL_DISABLED', 'MCP tool is disabled');
        // Do not silently start stopped servers merely to render old results.
        const session = mcp._sessions.get(projectDir + '::' + server.id);
        const tool = session?.tools.find(t => mcp.composedToolName(server.slug, t.name) === sourceTool);
        const uri = tool?._meta?.ui?.resourceUri;
        if (!uri || !apps.toolVisibleTo(tool, 'model')) return sendJSON(res, 200, { enabled: false });
        const epoch = session.appResourceEpoch;
        const resource = await mcp.readAppResource(projectDir, server.id, uri, { refresh: true });
        if (epoch !== session.appResourceEpoch) throw err('EMCP_APP_STALE', 'MCP App changed during mount; retry');
        const policy = buildPolicy(resource._meta.ui, origin);
        if (mounts.size >= 64) throw err('EMCP_APP_LIMIT', 'Too many open MCP Apps');
        const ticket = await sandbox.issue(origin, policy);
        if (mounts.size >= 64) {
          sandbox.revoke(ticket.token);
          throw err('EMCP_APP_LIMIT', 'Too many open MCP Apps');
        }
        const id = crypto.randomBytes(24).toString('base64url');
        let toolResult;
        try { toolResult = JSON.parse(result.content); } catch { toolResult = { content: [{ type: 'text', text: result.content }] }; }
        const mount = { id, hostOrigin: origin, projectDir, chatId, serverId: server.id, serverSlug: server.slug, uri, session, sourceTool,
        epoch, title: server.name + ' — ' + tool.name, ticket,
        expires: Date.now() + 30 * 60 * 1000, lease: Date.now() + 20000, requests: new Map() };
        mounts.set(id, mount);
        validate(mount); // resource read / listener startup may race revocation
        sandbox.bind(ticket.token, () => { validate(mount); });
        return await sendMount(req, res, { enabled: true, id, url: ticket.url, origin: ticket.origin,
          title: mount.title, html: resource.text, csp: policy.csp, permissions: {},
          arguments: call.args || {}, result: toolResult,
          // The spec's "no border + background" request: show it inline.
          inline: resource._meta?.ui?.prefersBorder === false });
      }
      const match = parsed.pathname.match(/^\/api\/mcp\/apps\/([A-Za-z0-9_-]+)(?:\/(call|status|cancel|message|host|context))?$/);
      if (!match) return sendJSON(res, 404, { error: 'Not found' });
      const id = match[1];
      const mount = mounts.get(id);
      if (mount && mount.hostOrigin !== origin) return sendJSON(res, 403, { error: 'MCP App mount origin mismatch', code: 'EORIGIN' });
      if (req.method === 'DELETE') { dispose(id); return sendJSON(res, 200, { ok: true }); }
      const session = validate(mount);
      if (match[2] === 'status') {
      mount.lease = Date.now() + 20000;
      // An app with artifacts learns here that its file or data changed.
      if (mount.watched?.length) {
        return sendJSON(res, 200, { ok: true, revision: require('./artifacts.js').revision(mount.projectDir, mount.chatId, mount.watched) });
      }
      return sendJSON(res, 200, { ok: true });
      }
      // ui/update-model-context from an extension view with model.context (src/app-context.js).
      if (match[2] === 'context' && req.method === 'POST') {
        if (mount.kind !== 'surface' || !mount.permissions.includes('model.context')) {
          throw err('EMCP_VISIBILITY', 'This view may not give the model context');
        }
        if (!mount.chatId) throw err('EBADINPUT', 'Model context belongs to a chat');
        if (body.projectDir !== undefined || body.chatId !== undefined || body.modelId !== undefined) throw err('EBADINPUT', 'A view cannot select a chat or model');
        return sendJSON(res, 200, require('./app-context.js').set({ projectDir: mount.projectDir, chatId: mount.chatId,
          extensionId: mount.extensionId, surfaceId: mount.surfaceId, title: mount.title }, body));
      }
      // mouaif/* host tools: extension views only, permission-checked (src/extension-host-tools.js).
      if (match[2] === 'host' && req.method === 'POST') {
        return sendJSON(res, 200, require('./extension-host-tools.js').runHostTool(mount, body.name, body.arguments));
      }
      if (match[2] === 'message' && req.method === 'POST') {
        // ui/message is app-authored USER text, never assistant/system authority.
        // Only acknowledge acceptance; no conversation or AI response is returned.
        if (body.role !== 'user' || !Array.isArray(body.content) || !body.content.length || body.content.length > 16
          || body.content.some(block => !block || block.type !== 'text' || typeof block.text !== 'string')) {
          throw err('EBADINPUT', 'MCP App messages support user text only');
        }
        const text = body.content.map(block => block.text).join('\n');
        if (!text.trim() || Buffer.byteLength(text, 'utf8') > 16384) throw err('EBADINPUT', 'MCP App message must be non-empty and at most 16 KiB');
        if (body.projectDir !== undefined || body.chatId !== undefined || body.modelId !== undefined || body.providerId !== undefined) {
          throw err('EBADINPUT', 'MCP App cannot select a chat or model');
        }
        // An extension view sends messages only with the chat.message permission, and only in a chat.
        if (mount.kind === 'surface' && (!mount.chatId || !mount.permissions.includes('chat.message'))) {
          throw err('EMCP_VISIBILITY', 'This extension may not send messages in the chat');
        }
        const chat = chats.getChat(mount.projectDir, mount.chatId);
        if (!chat.modelId) throw err('EBADINPUT', 'Select a chat model before sending an App message');
        if (runningChats.has(runningKey(mount.projectDir, mount.chatId))) throw err('EALREADY_RUNNING', 'Wait for the current response to finish');
        const key = mount.projectDir + '::' + mount.chatId;
        const now = Date.now();
        const limit = messageLimits.get(key);
        if (limit?.busy || (limit && now - limit.at < 5000)) throw err('EMCP_APP_LIMIT', 'Wait before sending another App message');
        const reservation = { busy: true, at: now };
        messageLimits.set(key, reservation);
        try {
          const started = await require('./server-handlers-chats.js').startChatTurn({
            projectDir: mount.projectDir, chatId: mount.chatId,
            providerId: chat.providerId || '', modelId: chat.modelId,
            thinkingLevel: chat.thinkingLevel || '', maxOutputTokens: chat.maxOutputTokens || '',
            content: '[MCP App: ' + mount.title + ']\n' + text,
            hookOrigin: 'app'
          }, lifecycle);
          if (!started.ok) throw err(started.code || 'EMCP_APP_MESSAGE', started.error || 'Could not start chat');
          return sendJSON(res, 200, {});
        } finally { reservation.busy = false; }
      }
      if (match[2] === 'cancel') {
        const request = mount.requests.get(body.requestId);
        if (request) {
          request.controller.abort(); request.done = true;
          try { authz.recordDecision(mount.projectDir, mount.chatId, request.callId, 'deny'); } catch { /* not pending */ }
        }
        return sendJSON(res, 200, { ok: true });
      }
      if (match[2] !== 'call' || req.method !== 'POST') throw err('EBADINPUT', 'Unsupported App operation');
      if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.requestId)) throw err('EBADINPUT', 'requestId is required');
      if (!session) throw err('EMCP_VISIBILITY', 'Tool is not app-callable on this server');
      // Own-server calls are authorized in a chat (approval cards live there).
      if (mount.kind === 'surface' && !mount.chatId) throw err('EMCP_VISIBILITY', 'This view has no chat; it can call its server only from a chat');
      let request = mount.requests.get(body.requestId);
      if (!request) {
        if (mount.requests.size >= 64) throw err('EMCP_APP_LIMIT', 'MCP App call limit reached; reload');
        const tool = session.tools.find(t => t.name === body.name);
        if (!tool || !apps.toolVisibleTo(tool, 'app')) throw err('EMCP_VISIBILITY', 'Tool is not app-callable on this server');
        if (!body.arguments || typeof body.arguments !== 'object' || Array.isArray(body.arguments)) throw err('EBADINPUT', 'arguments must be an object');
        request = { tool, args: body.arguments, callId: 'mcp_app_' + crypto.randomBytes(12).toString('hex'), controller: new AbortController(), busy: false, done: false };
        mount.requests.set(body.requestId, request);
      }
      const currentTool = session.tools.find(t => t.name === request.tool.name);
      if (!currentTool || !apps.toolVisibleTo(currentTool, 'app')) {
        dispose(id);
        throw err('EMCP_VISIBILITY', 'Tool is no longer app-callable on this server');
      }
      if (request.tool.name !== body.name || JSON.stringify(request.args) !== JSON.stringify(body.arguments)) throw err('EBADINPUT', 'Cannot change a pending App call');
      if (request.busy || request.done || request.controller.signal.aborted) throw err('EMCP_APP_GONE', 'App call already executing, completed or cancelled');
      request.busy = true;
      try {
        const toolName = mcp.composedToolName(mount.serverSlug, request.tool.name);
        const authorization = await authz.authorize({ projectDir: mount.projectDir, chatId: mount.chatId,
          callId: request.callId, tool: toolName, args: request.args, flow: 'retry',
          summary: 'MCP App ' + mount.title + ': ' + JSON.stringify(request.args).slice(0, 2048) });
        validate(mount);
        if (request.controller.signal.aborted) {
          try { authz.recordDecision(mount.projectDir, mount.chatId, request.callId, 'deny'); } catch { /* not pending */ }
          throw err('EMCP_APP_GONE', 'App call was cancelled');
        }
        if (authorization.decision === 'prompt') {
          return sendJSON(res, 409, { code: 'EAUTH_REQUIRED', request: authz.listPending(mount.projectDir, mount.chatId).find(p => p.callId === request.callId) });
        }
        validate(mount);
        const onGone = () => { if (!res.writableEnded) request.controller.abort(); };
        res.on('close', onGone);
        try {
          const out = await mcp.callTool(mount.projectDir, mount.serverSlug, request.tool.name, request.args,
            { caller: 'app', signal: request.controller.signal });
          validate(mount); // never return a late result to a revoked view
          return sendJSON(res, 200, out);
        } finally {
          request.done = true; res.off('close', onGone);
        }
      } finally { request.busy = false; }
    } catch (e) {
      const status = ['ETOOL_DISABLED', 'EDENIED', 'EMCP_VISIBILITY'].includes(e.code) ? 403
        : e.code === 'EBADINPUT' ? 400 : e.code === 'EMCP_NOTFOUND' ? 404 : 409;
      return sendJSON(res, status, { error: e.message, code: e.code || 'EMCP_APP' });
    }
  }
  async function close() { clearInterval(timer); messageLimits.clear(); for (const id of mounts.keys()) dispose(id); sandbox.close(); }
  return { handle, close, sandbox, mounts };
}
module.exports = { createMcpAppsHost };
