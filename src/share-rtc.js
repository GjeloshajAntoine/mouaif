'use strict';

// Direct path for a share connection (docs/agent/plans/remote-access.md, phase 3).
//
// src/share.js speaks one WebSocket between two mouaifs: control messages as
// text, src/share-mux.js frames as binary. When both ends can reach each other,
// the same two kinds of message ride a WebRTC data channel instead, end to end,
// and a public mouaif only forwards the SDP that opens it.
//
// Two roles, one function:
//
//   initiator   opens the data channel and sends the offer, once the other side
//               says it is listening
//   responder   answers; its peer connection announces the channel
//
// negotiate() resolves with a ws-like object (`send`, `on('message')`, `ping`,
// `close`, `terminate`, `readyState`), so src/share.js registers it exactly like
// a WebSocket and never learns what carries the frames. It is already open when
// it resolves; the parent does not need an 'open' event.
//
// Data channel framing (one datachannel message per frame):
//
//   byte 0     type (0 binary data, 1 text data, 2 ping, 3 pong) | 0x80 = last chunk
//   bytes 1-   payload
//
// A message bigger than CHUNK is split into frames and reassembled by the
// receiver: SCTP refuses messages over the negotiated maximum (64 KiB), and
// src/share.js hands over mux frames up to 256 KiB.
//
// Signalling (JSON, one message per signal.send(), relayed verbatim by the
// mouaif in between):
//
//   responder -> initiator   { t: 'rtc-ready' }               listeners attached
//   initiator -> responder   { t: 'rtc-offer', sdp }
//   responder -> initiator   { t: 'rtc-answer', sdp }
//   either                   { t: 'rtc-error', code, message }
//
// The 'rtc-ready' hop exists because the broker may forward the initiator's
// first signal before the responder has attached its listener: the responder
// speaks first, from inside negotiate(), so nothing is ever lost. ICE does not
// trickle: gathering is waited for, so each description carries its candidates
// and one exchange sets the path up (no third party is contacted unless the
// operator configured one, see iceServers()).
//
// The socket only carries the setup. The parent closes the signalling socket
// once negotiate() resolves, and nothing here depends on it afterwards: the
// only callback kept is the adapter's own close. Messages that arrive before
// the parent attached its 'message' listener are held (bounded) and delivered
// in order as soon as it does.

const { EventEmitter } = require('node:events');

const LABEL = 'mouaif-share';
// One datachannel message, header included. Well under the 64 KiB SCTP limit.
const CHUNK = 16 * 1024;
const MAX_CHUNK = CHUNK - 1;
// A reassembled message may not grow past this (src/share.js forwards up to
// 16 MiB payloads); a peer that streams more than that is cut off.
const MAX_MESSAGE = 16 * 1024 * 1024;
// Messages that arrive before the parent attached a listener are held; the
// parent attaches one synchronously, so these are only a safety net.
const MAX_EARLY = 256;
const MAX_EARLY_BYTES = MAX_MESSAGE;
// How long a graceful close may take before the peer connection is dropped.
const CLOSE_GRACE_MS = 2000;
const DEFAULT_NEGOTIATE_MS = 30_000;
// The broker pairs both sides before it forwards a signal, so the responder's
// 'ready' almost always reaches an initiator that is already listening. This
// only covers a relay that forwarded it first: after this long with nothing at
// all, the initiator offers anyway.
const READY_GRACE_MS = 1500;

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

const F_DATA = 0;
const F_TEXT = 1;
const F_PING = 2;
const F_PONG = 3;
const F_LAST = 0x80;

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

let rtcMod = null;
// werift is pure JavaScript but heavy, so it is only loaded where a direct path
// is actually attempted.
function loadRtc() {
  if (!rtcMod) rtcMod = require('werift');
  return rtcMod;
}

// ---- ICE configuration ----------------------------------------------------------------

// The operator may name STUN / TURN servers as a JSON array in
// MOUAIF_ICE_SERVERS, either `["stun:host:3478"]` or
// `[{ "urls": "turn:host:3478", "username": "u", "credential": "c" }]`.
function iceServers() {
  const raw = String(process.env.MOUAIF_ICE_SERVERS || '').trim();
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    console.warn('[mouaif] share: MOUAIF_ICE_SERVERS is not JSON, ignoring it');
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn('[mouaif] share: MOUAIF_ICE_SERVERS must be a JSON array of STUN / TURN entries');
    return [];
  }
  const out = [];
  for (const entry of parsed) {
    if (typeof entry === 'string') {
      const url = entry.trim();
      if (/^(stuns?|turns?):/i.test(url)) out.push({ urls: url });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const urls = entry.urls || entry.url;
    if (!urls) continue;
    const server = { urls };
    if (typeof entry.username === 'string') server.username = entry.username;
    if (typeof entry.credential === 'string') server.credential = entry.credential;
    out.push(server);
  }
  return out;
}

function peerConfig() {
  return {
    iceServers: iceServers(),
    // werift falls back to stun.l.google.com when it has no server. A share must
    // not tell a third party who is connected to whom unless the operator asked
    // for a STUN / TURN server in MOUAIF_ICE_SERVERS.
    iceUseDefaultStunServer: false,
    // Wait for the gathering: each description then carries its candidates, so
    // one offer / answer exchange is enough and the relay stays simple.
    iceGatheringCompletion: 'blocking',
    // Two mouaifs on one machine still meet on loopback, which is not an
    // enumerated interface address.
    iceAdditionalHostAddresses: ['127.0.0.1']
  };
}

function negotiateTimeoutMs() {
  const raw = Number(process.env.MOUAIF_RTC_NEGOTIATE_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.min(raw, 10 * 60_000);
  return DEFAULT_NEGOTIATE_MS;
}

// ---- ws-like adapter -------------------------------------------------------------------

// What src/share.js expects from a WebSocket, over an ordered reliable data
// channel: readyState, send, on('message' | 'pong' | 'close' | 'error'), ping,
// close, terminate.
class DataChannelSocket extends EventEmitter {
  constructor({ pc, channel, subscriptions, pending }) {
    super();
    this.pc = pc;
    this.channel = channel;
    this.readyState = OPEN;
    this._subs = subscriptions || [];
    this._parts = [];
    this._pendingBytes = 0;
    this._early = [];
    this._earlyBytes = 0;
    this._closeTimer = null;
    this._closeCode = 1000;
    this._closeReason = '';
    this._localClose = false;
    this._closeEmitted = false;
    // The parent attaches its listener right after negotiate() resolves, so
    // anything that already arrived waits for it instead of being dropped.
    this.on('newListener', (name) => {
      if (name === 'message' && this._early.length) queueMicrotask(() => this._flushEarly());
    });
    for (const raw of pending || []) this._receive(raw);
  }

  _flushEarly() {
    if (!this._early.length || this.listenerCount('message') === 0) return;
    const queued = this._early;
    this._early = [];
    this._earlyBytes = 0;
    for (const [data, isBinary] of queued) this.emit('message', data, isBinary);
  }

  // Delivered in order, even across the moment the parent attaches its
  // listener: a message held back is never overtaken by a later one.
  _deliver(data, isBinary) {
    if (!this._early.length && this.listenerCount('message') > 0) {
      this.emit('message', data, isBinary);
      return;
    }
    this._earlyBytes += Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data));
    if (this._early.length >= MAX_EARLY || this._earlyBytes > MAX_EARLY_BYTES) {
      this._teardown(1009, 'too many unread messages');
      return;
    }
    this._early.push([data, isBinary]);
    if (this.listenerCount('message') > 0) queueMicrotask(() => this._flushEarly());
  }

  // One datachannel message. The receiver reassembles split messages before it
  // hands them over, so the parent sees exactly what send() was given.
  _receive(raw) {
    if (this._closeEmitted) return;
    let buf;
    if (typeof raw === 'string') buf = Buffer.from(raw, 'utf8');
    else if (Buffer.isBuffer(raw)) buf = raw;
    else if (raw instanceof Uint8Array) buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    else buf = Buffer.from(raw);
    if (!buf.length) return;
    const head = buf[0];
    const type = head & 0x7f;
    if (type === F_PING) { this._sendFrame(F_PONG); return; }
    if (type === F_PONG) { this.emit('pong'); return; }
    if (type !== F_DATA && type !== F_TEXT) { this._failed(typed('EPROTO', 'Unknown direct-path frame')); return; }
    const payload = buf.subarray(1);
    if (this._pendingBytes + payload.length > MAX_MESSAGE) {
      this._failed(typed('EPROTO', 'Direct-path message too large'));
      return;
    }
    this._parts.push(payload);
    this._pendingBytes += payload.length;
    if (!(head & F_LAST)) return;
    const body = this._parts.length === 1 ? this._parts[0] : Buffer.concat(this._parts, this._pendingBytes);
    this._parts = [];
    this._pendingBytes = 0;
    if (type === F_TEXT) this._deliver(body.toString('utf8'), false);
    else this._deliver(Buffer.from(body), true);
  }

  _sendFrame(type, payload) {
    if (this.readyState !== OPEN) return false;
    const body = payload || Buffer.alloc(0);
    const frame = Buffer.allocUnsafe(1 + body.length);
    frame[0] = type;
    body.copy(frame, 1);
    try { this.channel.send(frame); return true; } catch { return false; }
  }

  send(data) {
    if (this.readyState !== OPEN) throw typed('ESHARE_OFFLINE', 'share connection closed');
    const text = typeof data === 'string';
    const body = text ? Buffer.from(data, 'utf8')
      : Buffer.isBuffer(data) ? data
        : data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(data);
    const kind = text ? F_TEXT : F_DATA;
    if (!body.length) {
      if (!this._sendFrame(kind | F_LAST)) throw typed('ESHARE_OFFLINE', 'share connection closed');
      return;
    }
    for (let at = 0; at < body.length; at += MAX_CHUNK) {
      const part = body.subarray(at, Math.min(body.length, at + MAX_CHUNK));
      const frame = Buffer.allocUnsafe(1 + part.length);
      frame[0] = kind | (at + part.length >= body.length ? F_LAST : 0);
      part.copy(frame, 1);
      try { this.channel.send(frame); } catch (e) {
        throw typed('ESHARE_OFFLINE', 'share connection closed: ' + e.message);
      }
    }
  }

  ping() {
    if (this.readyState !== OPEN) throw typed('ESHARE_OFFLINE', 'share connection closed');
    this._sendFrame(F_PING);
  }

  // Graceful: the channel is closed and 'close' follows once it is down (or
  // after a grace period), like a WebSocket closing handshake.
  close(code, reason) {
    if (this._closeEmitted || this.readyState === CLOSING) return;
    this.readyState = CLOSING;
    // The peer connection going down is what finishes this close, so the code
    // this side asked for is the one both ends report.
    this._closeCode = Number.isFinite(code) ? code : 1000;
    this._closeReason = String(reason || '');
    this._localClose = true;
    try { this.channel.close(); } catch { /* gone */ }
    this._closeTimer = setTimeout(() => this._teardown(this._closeCode, this._closeReason), CLOSE_GRACE_MS);
    this._closeTimer.unref();
  }

  terminate() {
    this._teardown(1006, 'terminated');
  }

  // The peer or the transport closed it: no grace, it is already down.
  _remoteClosing() {
    if (this.readyState === OPEN) this.readyState = CLOSING;
  }

  _remoteClosed() {
    // This side asked for the close: its own code stands for both ends.
    if (this._localClose) { this._teardown(this._closeCode, this._closeReason); return; }
    // The other side closed the channel gracefully, or the path dropped. A
    // WebSocket cannot tell those apart either: the peer's reason does not
    // travel over SCTP, so a clean close without a request from here is 1000.
    this._teardown(this.readyState === CLOSING ? 1000 : 1006, 'direct path closed');
  }

  // A frame this side cannot make sense of: it is not the socket's problem, so
  // an 'error' event is optional (src/share.js listens for one) and the close
  // is never silent.
  _failed(error) {
    if (this.listenerCount('error') > 0) this.emit('error', error);
    this._teardown(error.code === 'EPROTO' ? 1002 : 1006, error.message);
  }

  _teardown(code, reason) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.readyState = CLOSED;
    if (this._closeTimer) { clearTimeout(this._closeTimer); this._closeTimer = null; }
    this._parts = [];
    this._pendingBytes = 0;
    this._early = [];
    this._earlyBytes = 0;
    for (const un of this._subs.splice(0)) { try { un(); } catch { /* already gone */ } }
    try { this.channel.close(); } catch { /* gone */ }
    try { this.pc.close(); } catch { /* gone */ }
    this.emit('close', code || 1000, Buffer.from(String(reason || '')));
  }
}

// ---- Signalling / negotiation ------------------------------------------------------------

function off(target, event, handler) {
  try {
    if (typeof target.removeListener === 'function') target.removeListener(event, handler);
    else if (typeof target.off === 'function') target.off(event, handler);
  } catch { /* gone */ }
}

// The SDP text of a description. `setLocalDescription()` hands back werift's
// SessionDescription, whose SDP lives in the local description or `toSdp()`.
function sdpOf(description, pc) {
  const candidates = [
    description && description.sdp,
    description && typeof description.toSdp === 'function' && description.toSdp().sdp,
    description && typeof description.toJSON === 'function' && description.toJSON().sdp,
    pc.localDescription && pc.localDescription.sdp
  ];
  for (const sdp of candidates) if (typeof sdp === 'string' && sdp) return sdp;
  return '';
}

// Open a direct path to the mouaif on the other end of `signal`.
//
//   initiator    true on the side that offers (the one that would otherwise open
//                the WebSocket: the sharing machine)
//   signal       the paired signalling socket relayed by the broker; it must
//                already be open. Used for `ready` / `offer` / `answer` only,
//                and never again once this resolves.
//   abortSignal  optional, gives up the attempt when it fires
//
// Resolves an open ws-like adapter (see DataChannelSocket) or rejects with a
// typed error (`code`), including 'ERTC_ABORTED' (name 'AbortError') on abort.
async function negotiate(initiator, signal, abortSignal) {
  if (!signal || typeof signal.send !== 'function' || typeof signal.on !== 'function') {
    throw typed('ERTC_SIGNAL', 'negotiate() needs an open signalling socket');
  }
  const { RTCPeerConnection } = loadRtc();

  const pc = new RTCPeerConnection(peerConfig());
  const send = (msg) => {
    try { signal.send(JSON.stringify(msg)); return true; } catch { return false; }
  };

  // Declared before the executor so cleanup() can always reach them.
  let onSignalMessage = null;
  let onSignalGone = null;
  let onAbort = null;

  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    let channel = null;
    let offerSent = false;
    let readyTimer = null;
    let deadline = null;
    let detached = false;
    const received = [];   // frames that arrived before the adapter existed
    const subs = [];       // werift subscriptions to release with the adapter

    function detachSignalling() {
      if (detached) return;
      detached = true;
      off(signal, 'message', onSignalMessage);
      off(signal, 'close', onSignalGone);
      off(signal, 'error', onSignalGone);
      // The parent closes this socket now, and a socket that errors with no
      // 'error' listener would throw out of the event loop. Keep one.
      if (typeof signal.on === 'function' && typeof signal.listenerCount === 'function'
        && signal.listenerCount('error') === 0) {
        try { signal.on('error', () => { /* the parent closed it */ }); } catch { /* gone */ }
      }
      try {
        if (abortSignal && onAbort && typeof abortSignal.removeEventListener === 'function') {
          abortSignal.removeEventListener('abort', onAbort);
        }
      } catch { /* gone */ }
    }

    function closePeer() {
      for (const un of subs.splice(0)) { try { un(); } catch { /* gone */ } }
      try { pc.close(); } catch { /* gone */ }
    }

    function fail(error, tellPeer) {
      if (settled) return;
      settled = true;
      clearReadyTimer();
      if (deadline) { clearTimeout(deadline); deadline = null; }
      detachSignalling();
      if (tellPeer) send({ t: 'rtc-error', code: error.code || 'ERTC_FAILED', message: String(error.message || '').slice(0, 500) });
      closePeer();
      reject(error);
    }

    function done() {
      if (settled || !channel) return;
      settled = true;
      clearReadyTimer();
      if (deadline) { clearTimeout(deadline); deadline = null; }
      // Nothing after this depends on the signalling socket: the parent may
      // close it as soon as we resolve.
      detachSignalling();
      socket = new DataChannelSocket({ pc, channel, subscriptions: subs.splice(0), pending: received.splice(0) });
      resolve(socket);
    }

    function run(fn) {
      try {
        const p = fn();
        if (p && typeof p.catch === 'function') p.catch((e) => fail(typed(e && e.code || 'ERTC_FAILED', (e && e.message) || 'The direct path failed')));
      } catch (e) {
        fail(typed(e && e.code || 'ERTC_FAILED', (e && e.message) || 'The direct path failed'));
      }
    }

    function watch(channel_) {
      channel = channel_;
      const msgSub = channel.onMessage.subscribe((data) => {
        if (socket) socket._receive(data);
        else received.push(data);
      });
      subs.push(() => { try { msgSub.unSubscribe(); } catch { /* gone */ } });
      const stateSub = channel.stateChange.subscribe((state) => {
        if (state === 'open') { done(); return; }
        if (state === 'closing') { if (socket) socket._remoteClosing(); return; }
        if (state === 'closed') {
          if (socket) socket._remoteClosed();
          else fail(typed('ERTC_FAILED', 'The direct path closed before it opened'));
        }
      });
      subs.push(() => { try { stateSub.unSubscribe(); } catch { /* gone */ } });
      // The channel may already be open by the time it reaches us.
      if (channel_.readyState === 'open') done();
    }

    function clearReadyTimer() {
      if (!readyTimer) return;
      clearTimeout(readyTimer);
      readyTimer = null;
    }

    async function sendOffer() {
      if (offerSent || settled) return;
      offerSent = true;
      clearReadyTimer();
      watch(pc.createDataChannel(LABEL, { ordered: true }));
      const offer = await pc.setLocalDescription();
      send({ t: 'rtc-offer', sdp: sdpOf(offer, pc) });
    }

    async function onOffer(msg) {
      if (initiator || settled) return;
      if (typeof msg.sdp !== 'string' || !msg.sdp) throw typed('EPROTO', 'The other mouaif sent an offer without an SDP');
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const answer = await pc.setLocalDescription();
      send({ t: 'rtc-answer', sdp: sdpOf(answer, pc) });
    }

    async function onAnswer(msg) {
      if (!initiator || settled) return;
      if (typeof msg.sdp !== 'string' || !msg.sdp) throw typed('EPROTO', 'The other mouaif sent an answer without an SDP');
      await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    }

    onSignalMessage = (raw) => {
      if (settled) return;
      if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw) && typeof raw.t === 'string') {
        // A caller may hand us an already parsed object; tolerate both.
        return handleSignal(raw);
      }
      let msg;
      try { msg = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch {
        fail(typed('EPROTO', 'Bad signalling message from the other mouaif'));
        return;
      }
      handleSignal(msg);
    };

    function handleSignal(msg) {
      if (!msg || typeof msg !== 'object') return;
      // The broker pairs both sides before it forwards any signal, and each
      // side calls negotiate() on the spot, so a 'ready' cannot arrive before
      // the listeners below exist: the initiator offers on the first one.
      if (msg.t === 'rtc-ready') { if (initiator) run(sendOffer); return; }
      if (msg.t === 'rtc-offer') { run(() => onOffer(msg)); return; }
      if (msg.t === 'rtc-answer') { run(() => onAnswer(msg)); return; }
      if (msg.t === 'rtc-error') {
        fail(typed(msg.code || 'ERTC_FAILED', String(msg.message || 'The other mouaif could not open a direct path')));
      }
    }

    onSignalGone = () => {
      // The caller's abort usually terminates the socket, so ask the signal
      // which one it was.
      if (abortSignal && abortSignal.aborted) { onAbort(); return; }
      fail(typed('ERTC_SIGNAL', 'The signalling connection closed before the direct path came up'));
    };

    onAbort = () => {
      const error = typed('ERTC_ABORTED', 'The direct path was cancelled');
      error.name = 'AbortError';
      fail(error, !settled);
    };

    const connSub = pc.connectionStateChange.subscribe((state) => {
      if (state !== 'failed' && state !== 'closed') return;
      if (socket) socket._remoteClosed();
      else fail(typed('ERTC_FAILED', 'The direct path ' + state));
    });
    subs.push(() => { try { connSub.unSubscribe(); } catch { /* gone */ } });

    if (!initiator) {
      // Attach before the remote description, or the channel announcement is lost.
      const dcSub = pc.onDataChannel.subscribe((dc) => { if (!channel) watch(dc); });
      subs.push(() => { try { dcSub.unSubscribe(); } catch { /* gone */ } });
    }

    // Listeners first: the responder answers the offer that follows, and the
    // initiator's first message can never arrive before this line.
    signal.on('message', onSignalMessage);
    if (typeof signal.on === 'function') {
      signal.on('close', onSignalGone);
      signal.on('error', onSignalGone);
    }

    if (abortSignal) {
      if (abortSignal.aborted) { onAbort(); return; }
      if (typeof abortSignal.addEventListener === 'function') {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    // Not unref'd on purpose: while the negotiation is pending, this timer is
    // what guarantees the promise settles.
    deadline = setTimeout(() => fail(typed('ERTC_TIMEOUT', 'The direct path did not come up in time')), negotiateTimeoutMs());

    // The responder speaks first so the broker may forward the initiator's
    // first signal at any point without losing it. Both sides attach their
    // listeners before anything travels, and the initiator offers on the
    // 'ready' it receives; the grace timer is the safety net for a 'ready'
    // that a relay forwarded before this call.
    if (!initiator) send({ t: 'rtc-ready' });
    else {
      readyTimer = setTimeout(() => {
        readyTimer = null;
        if (!offerSent && !settled) run(sendOffer);
      }, READY_GRACE_MS);
      readyTimer.unref();
    }
  });
}

module.exports = {
  negotiate,
  LABEL,
  CHUNK,
  DataChannelSocket,
  iceServers,
  peerConfig
};
