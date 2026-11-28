'use strict';

// Live voice handlers (docs/features/live-voice.md).
//
//   GET /api/ai/realtime/models?projectDir=<abs>[&refresh=1]
//       -> { models: [{ id, provider, label, source: 'live' }],
//            providers, liveFailures, voices }
//       The realtime slice of every connected provider that has one (today:
//       Gemini rows answering `bidiGenerateContent`).
//
//   WebSocket /api/ai/realtime
//       One Live session. The browser speaks the mouaif protocol documented
//       in src/realtime.js; this file resolves the model and credential,
//       opens the provider's socket and relays between the two. Mounted from
//       the server's 'upgrade' event (src/http-server.js), behind the same
//       origin + session-cookie check as the inspector socket.
//
// Why a relay and not a token handed to the browser: the browser holds no
// provider credential anywhere in the app (docs/decisions.md section 10), and
// the relay is also where the session is priced and where a browser frame the
// provider should not see (a second `setup`) is dropped.

const {
  sendJSON,
  resolveModel,
  credentialForProvider,
  settings
} = require('./server-shared.js');
const realtime = require('./realtime.js');
const modelList = require('./modelList.js');
const usageMetrics = require('./usage.js');
const messagesStore = require('./messages.js');
const appEvents = require('./app-events.js');
const { connectionType, connectionIdOf } = require('./providerConnections.js');

const UNKNOWN_COST = Object.freeze({ input: 0, output: 0, total: 0, currency: 'USD', known: false });

// The browser has this long to send its `start` frame, and the provider this
// long to answer `setupComplete`, before the session is closed with a reason.
const START_TIMEOUT_MS = 10000;
const SETUP_TIMEOUT_MS = 15000;
// One browser frame: 100 ms of 16 kHz PCM16 is 3.2 KB, and a typed turn is
// capped at 8000 characters, so 256 KB leaves room without inviting abuse.
const MAX_CLIENT_FRAME = 256 * 1024;

let wsMod = null;
function loadWs() { return wsMod || (wsMod = require('ws')); }

let wss = null;
function realtimeWss() {
  if (!wss) wss = new (loadWs().WebSocketServer)({ noServer: true, perMessageDeflate: false, maxPayload: MAX_CLIENT_FRAME });
  return wss;
}

function realtimeConnections() {
  const app = settings.getApp();
  return (Array.isArray(app.providers) ? app.providers : [])
    .filter((p) => p && p.id && realtime.supportsRealtime(connectionType(p)));
}

async function handleRealtime(req, res, parsed) {
  const urlPath = parsed.pathname;
  if (urlPath === '/api/ai/realtime/models' && req.method === 'GET') {
    const projectDir = typeof parsed.query.projectDir === 'string' ? parsed.query.projectDir : '';
    try {
      settings.getResolved(projectDir || null);
    } catch (e) {
      return sendJSON(res, 422, { error: e.message, code: e.code || 'EBADPROJECT' });
    }
    const connectionIds = realtimeConnections().map((p) => p.id);
    const { list, failures } = await modelList.liveModelsForMany(connectionIds, {
      purpose: 'live',
      force: parsed.query.refresh === '1'
    });
    const models = list.map((m) => ({
      id: m.id,
      provider: m.provider,
      label: m.label || '',
      source: 'live'
    }));
    return sendJSON(res, 200, {
      models,
      providers: connectionIds,
      liveFailures: failures,
      voices: realtime.GEMINI_VOICES
    });
  }
  return false;
}

function sendEvent(ws, event) {
  const { WebSocket } = loadWs();
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(event)); } catch { /* closed under us */ }
}

function fail(ws, code, error) {
  sendEvent(ws, { type: 'error', code, error });
  try { ws.close(1011, code); } catch { /* already closed */ }
}

// openSession(start) -> { model, upstreamUrl, headers } — resolve everything
// the provider socket needs, or throw a typed error the browser can show.
function openSession(start) {
  if (!start.modelId) {
    const e = new Error('Pick a live model first.');
    e.code = 'EBADINPUT';
    throw e;
  }
  const model = resolveModel(start.modelId, start.projectDir, start.providerId);
  if (!realtime.supportsRealtime(model.provider)) {
    const e = new Error('Live voice is not available on ' + (model.provider || 'this provider') + ' connections.');
    e.code = 'ENOREALTIME';
    throw e;
  }
  const apiKey = credentialForProvider(connectionIdOf(model));
  if (!apiKey) {
    const e = new Error('This connection has no API key. Add one in Settings → Providers.');
    e.code = 'ENOAUTH';
    throw e;
  }
  return {
    model,
    upstreamUrl: realtime.geminiLiveUrl(model.baseUrl),
    headers: realtime.geminiLiveHeaders(apiKey)
  };
}

// upstreamCloseReason(code, reason) — the provider closes a rejected setup
// with a policy code and a sentence ("models/x is not found for API version
// v1beta…"); that sentence is the most useful thing the user can be shown.
function upstreamCloseReason(code, reason) {
  const text = reason && reason.toString ? reason.toString() : '';
  if (text) return text;
  return 'The provider closed the session (code ' + code + ').';
}

function runSession(browserWs) {
  const { WebSocket } = loadWs();
  let upstream = null;
  let model = null;
  let ready = false;
  let closed = false;
  let chatContext = null; // { projectDir, chatId } when bound to a chat
  let pendingUserText = '';
  let pendingModelText = '';
  const meter = realtime.createUsageMeter();

  // Persist completed turns into the bound chat transcript (when chatId is
  // provided) and emit chat_rows / chat_cost events so open tabs stay in sync.
  function persistTurn(usage, cost) {
    if (!chatContext || !chatContext.projectDir || !chatContext.chatId) return;
    const { projectDir, chatId } = chatContext;
    const userText = pendingUserText.replace(/\s+/g, ' ').trim();
    const modelText = pendingModelText.replace(/\s+/g, ' ').trim();
    pendingUserText = '';
    pendingModelText = '';
    const saved = [];
    try {
      if (userText) {
        const row = messagesStore.appendMessage(projectDir, chatId, { role: 'user', content: userText });
        if (row) saved.push(row);
      }
      if (modelText) {
        const meta = { role: 'assistant', content: modelText, modelId: model && model.id ? model.id : undefined };
        if (usage && (usage.promptTokens || usage.completionTokens)) meta.usage = usage;
        if (cost && cost.known && Number.isFinite(cost.total)) meta.cost = cost;
        const row = messagesStore.appendMessage(projectDir, chatId, meta);
        if (row) saved.push(row);
      }
      if (saved.length) {
        sendEvent(browserWs, { type: 'saved', messages: saved });
        if (typeof appEvents.notifyChatRows === 'function') appEvents.notifyChatRows(projectDir, chatId);
      }
      if (cost && cost.known && Number.isFinite(cost.total) && cost.total > 0 && !modelText) {
        messagesStore.addChatCost(projectDir, chatId, cost.total);
      }
    } catch { /* chat may have been deleted; keep the live audio running */ }
  }

  // A refused upgrade fires 'unexpected-response', then 'error', then
  // 'close': the browser is told the first, most specific reason only.
  function failOnce(code, error) {
    if (closed) return;
    closed = true;
    fail(browserWs, code, error);
    closeUpstream();
  }

  const startTimer = setTimeout(() => {
    if (!model) failOnce('ETIMEOUT', 'The session was not started in time.');
  }, START_TIMEOUT_MS);
  let setupTimer = null;

  function closeUpstream() {
    if (upstream && upstream.readyState !== WebSocket.CLOSED) {
      try { upstream.close(1000, 'browser closed'); } catch { /* ignore */ }
    }
  }

  function costOf(usage) {
    try { return usageMetrics.computeCost({ model, usage, app: settings.getApp() }); }
    catch { return UNKNOWN_COST; }
  }

  function sendUpstream(frame) {
    if (!ready || !upstream || upstream.readyState !== WebSocket.OPEN) return;
    try { upstream.send(JSON.stringify(frame)); } catch { /* closed under us */ }
  }

  function onUpstreamMessage(data) {
    let obj;
    try { obj = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); }
    catch { return; }
    if (obj && obj.error) {
      failOnce('EUPSTREAM', String(obj.error.message || obj.error));
      return;
    }
    const parsed = realtime.parseGeminiServerMessage(obj);
    if (parsed.setupComplete && !ready) {
    ready = true;
    clearTimeout(setupTimer);
    // Seed the Live session with recent chat history when bound to a chat.
    if (chatContext && chatContext.projectDir && chatContext.chatId) {
      try {
      const hist = messagesStore.listMessages(chatContext.projectDir, chatContext.chatId);
      const frame = realtime.geminiHistoryFrame(hist);
      if (frame) sendUpstream(frame);
      } catch { /* ignore history read failure */ }
    }
    sendEvent(browserWs, { type: 'ready', model: { id: model.id, provider: connectionIdOf(model) } });
    }
    for (const pcm of parsed.audio) {
    if (browserWs.readyState !== WebSocket.OPEN) break;
    try { browserWs.send(pcm, { binary: true }); } catch { /* closed under us */ }
    }
    meter.observe(parsed.usage);
    for (const event of parsed.events) {
    if (event.type === 'transcript') {
      if (event.role === 'user') pendingUserText += event.text;
      else if (event.role === 'model') pendingModelText += event.text;
    }
    sendEvent(browserWs, event);
    if (event.type === 'turnComplete') {
      let turnUsage = null;
      let turnCost = null;
      if (meter.completeTurn()) {
      const usage = meter.snapshot();
      turnUsage = usage;
      turnCost = costOf(usage);
      sendEvent(browserWs, { type: 'usage', usage, cost: turnCost });
      }
      persistTurn(turnUsage, turnCost);
    }
    }
  }

  function begin(start) {
    let session;
    try {
      session = openSession(start);
    } catch (e) {
      failOnce(e.code || 'EBADMODEL', e.message);
      return;
    }
    model = session.model;
    if (start.projectDir && start.chatId) {
    chatContext = { projectDir: start.projectDir, chatId: start.chatId };
    }
    try {
      upstream = new (loadWs().WebSocket)(session.upstreamUrl, { headers: session.headers, perMessageDeflate: false });
    } catch (e) {
      failOnce('EUNREACHABLE', 'Could not reach the provider: ' + (e && e.message ? e.message : e));
      return;
    }
    setupTimer = setTimeout(() => {
      if (!ready) {
        failOnce('ETIMEOUT', 'The provider did not open the session within ' + Math.round(SETUP_TIMEOUT_MS / 1000) + 's.');
        closeUpstream();
      }
    }, SETUP_TIMEOUT_MS);
    upstream.on('open', () => {
      try {
        upstream.send(JSON.stringify(realtime.geminiSetup(model.id, { instructions: start.instructions, voice: start.voice })));
      } catch { /* the close handler reports it */ }
    });
    upstream.on('message', onUpstreamMessage);
    upstream.on('unexpected-response', (_req, res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let msg = 'The provider refused the session (HTTP ' + res.statusCode + ').';
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body && body.error && body.error.message) msg = body.error.message;
        } catch { /* keep the status line */ }
        const code = res.statusCode === 401 || res.statusCode === 403 ? 'ENOAUTH' : 'EUPSTREAM';
        failOnce(code, msg);
        // A handled 'unexpected-response' leaves the socket half-open.
        try { upstream.terminate(); } catch { /* ignore */ }
      });
    });
    upstream.on('error', (e) => {
      if (!closed) failOnce('EUNREACHABLE', 'Could not reach the provider: ' + (e && e.message ? e.message : e));
    });
    upstream.on('close', (code, reason) => {
      clearTimeout(setupTimer);
      if (closed) return;
      if (code === 1000 && ready) {
        closed = true;
        try { browserWs.close(1000, 'provider closed'); } catch { /* ignore */ }
        return;
      }
      failOnce(ready ? 'ECLOSED' : 'EUPSTREAM', upstreamCloseReason(code, reason));
    });
  }

  browserWs.on('message', (data, isBinary) => {
    if (isBinary) {
      // Mic audio. Ignored until the provider has accepted the setup: the
      // client waits for `ready` before it opens the microphone anyway.
      if (ready) sendUpstream(realtime.geminiAudioFrame(data));
      return;
    }
    const frame = realtime.parseClientFrame(data);
    if (!frame) return;
    if (frame.type === 'start') {
      if (model) return;
      clearTimeout(startTimer);
      begin(frame);
      return;
    }
    if (frame.type === 'text') {
    if (chatContext) pendingUserText += (pendingUserText ? ' ' : '') + frame.text;
    sendUpstream(realtime.geminiTextFrame(frame.text));
    }
    else if (frame.type === 'audioEnd') sendUpstream(realtime.geminiAudioEndFrame());
    else if (frame.type === 'stop') {
      closed = true;
      closeUpstream();
      try { browserWs.close(1000, 'stopped'); } catch { /* ignore */ }
    }
  });

  browserWs.on('close', () => {
    closed = true;
    clearTimeout(startTimer);
    clearTimeout(setupTimer);
    closeUpstream();
  });
  browserWs.on('error', () => {
    closed = true;
    closeUpstream();
  });
}

// handleRealtimeUpgrade(req, socket, head) — called by the server's 'upgrade'
// handler once the origin and session cookie have been checked.
function handleRealtimeUpgrade(req, socket, head) {
  realtimeWss().handleUpgrade(req, socket, head, (ws) => runSession(ws));
}

module.exports = { handleRealtime, handleRealtimeUpgrade };
