// Inspector CDP (Chrome DevTools Protocol) connection helpers
// Manages the WebSocket connection, command dispatch, and event listeners.

// A page that stops answering (an open alert(), a breakpoint, a frozen or crashed
// renderer) never replies, and a command without a deadline left the panel that
// sent it busy for good. Pass 0 for a call that may legitimately take longer.
const DEFAULT_TIMEOUT_MS = 15000;

export function createCdpConnection() {
  const wsRef = { current: null };
  const lastProxyError = { current: null };
  const cmdId = { current: 1 };
  const pending = new Map();
  const listeners = new Map();

  function cdpSend(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('not connected'));
    const id = cmdId.current++;
    const msg = JSON.stringify({ id, method, params: params || {} });
    return new Promise((resolve, reject) => {
      const slot = { resolve, reject, timer: null };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        slot.timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          const error = new Error(method + ' timed out');
          error.code = 'ETIMEDOUT';
          reject(error);
        }, timeoutMs);
      }
      pending.set(id, slot);
      try { ws.send(msg); }
      catch (e) {
        pending.delete(id);
        if (slot.timer) clearTimeout(slot.timer);
        reject(e);
      }
    });
  }

  function cdpOn(eventName, handler) {
    let set = listeners.get(eventName);
    if (!set) { set = new Set(); listeners.set(eventName, set); }
    set.add(handler);
    return () => set.delete(handler);
  }

  function wsOnMessage(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); }
    catch { return; }
    if (typeof msg.id === 'number') {
      const slot = pending.get(msg.id);
      if (slot) {
        pending.delete(msg.id);
        if (slot.timer) clearTimeout(slot.timer);
        if (msg.error) slot.reject(Object.assign(new Error(msg.error.message || 'CDP error'), { code: msg.error.code }));
        else slot.resolve(msg.result || {});
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const set = listeners.get(msg.method);
      if (set) for (const fn of set) { try { fn(msg.params || {}); } catch { /* ignore handler errors */ } }
    }
  }

  function rejectPending() {
    for (const slot of pending.values()) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(new Error('disconnected'));
    }
    pending.clear();
  }

  function disconnect() {
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try { ws.close(1000, 'client disconnect'); } catch { /* ignore */ }
    }
    rejectPending();
    listeners.clear();
  }

  function connect(debuggerUrl, targetId) {
    if (wsRef.current) disconnect();
    const host = encodeURIComponent(debuggerUrl);
    const tid = encodeURIComponent(targetId);
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const proxyUrl = proto + '//' + window.location.host + '/api/inspector/proxy?host=' + host + '&targetId=' + tid;
    let ws;
    try { ws = new WebSocket(proxyUrl); }
    catch (e) { return { error: 'WebSocket open failed: ' + (e.message || e) }; }
    wsRef.current = ws;
    ws.addEventListener('message', wsOnMessage);
    // Surface the server's typed error body when the proxy rejects the
    // upgrade (e.g. "target not found"). The raw WebSocket error event
    // carries no message, so without this the UI can only say "WebSocket
    // error". The proxy writes a small JSON body before closing, which we
    // read as a text message on the erroring socket.
    ws.addEventListener('error', () => {
      // Nothing useful in the event itself; the server's body arrives as
      // a text frame or via the close reason. See close handler below.
    });
    ws.addEventListener('close', (ev) => {
      if (wsRef.current !== ws) return;
      // No answer can arrive on a closed socket: settle what is still waiting.
      rejectPending();
      if (ev && typeof ev.reason === 'string' && ev.reason && ev.reason !== 'client disconnect') {
        wsRef.current = null;
        lastProxyError.current = ev.reason;
      }
    });
    return { ws, cdpSend, cdpOn, disconnect: () => disconnect() };
  }

  return { wsRef, cdpSend, cdpOn, connect, disconnect, pending, listeners, cmdId, lastProxyError };
}