'use strict';

const crypto = require('node:crypto');
const store = require('./share-store');
const invites = new Map();
const sessions = new Set();
const ttl = 900000;
const error = message => Object.assign(new Error(message), { status: 409, code: 'ESHARE_INVITE' });

// The signaling service is trusted for first introductions only. Pin the
// advertised identity in the signed share handshake, including on reconnect.
function rendezvous(action, room, signal, waiting, expected) {
  const url = process.env.MOUAIF_SHARE_SIGNAL;
  if (!url) return require('./share-local').local(action, room, signal, waiting, expected, store.identity().publicKey);
  const ws = new (require('ws'))(url, { handshakeTimeout: 5000, maxPayload: 65536 });
  sessions.add(ws);
  return new Promise((resolve, reject) => {
    const abort = () => ws.terminate();
    const timer = setTimeout(abort, action === 'join' ? 45000 : ttl);
    signal.addEventListener('abort', abort, { once: true });
    ws.on('error', abort);
    ws.on('close', () => {
      sessions.delete(ws);
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      reject(error('Could not connect. Check the invitation and signaling service, or use a manual address.'));
    });
    ws.on('open', () => ws.send(JSON.stringify({ action, room, pub: store.identity().publicKey })));
    ws.on('message', function receive(data) {
      let m;
      try { m = JSON.parse(data); } catch { return abort(); }
      if (m?.waiting === room && action === 'listen') return;
      if (action === 'invite' && !room && /^\d{9}$/.test(m?.waiting)) {
        room = String(m.waiting);
        return waiting(room);
      }
      if (!room || typeof m?.paired !== 'string' || (expected && expected !== m.paired)) return abort();
      ws.off('message', receive);
      require('./share-rtc').negotiate(action !== 'join', ws, signal).then(socket => {
        if (signal.aborted || ws.readyState !== 1) socket.terminate();
        else resolve({ socket, pub: m.paired });
      }, reject).finally(() => ws.close());
    });
  });
}

function reconnect(peer) {
  const outgoing = peer.direction === 'out';
  const keys = [store.identity().publicKey, peer.publicKey];
  if (!outgoing) keys.reverse();
  const room = 'r' + crypto.createHash('sha256').update(keys.join(':')).digest('base64url');
  return rendezvous(outgoing ? 'listen' : 'join', room, AbortSignal.timeout(60000), null, peer.publicKey);
}

async function handle(action, body, { offer, receive, stop }) {
  const number = String(body.number || '');
  if (action === 'cancel') {
    invites.get(number)?.cancel();
    return { ok: true };
  }
  if (action === 'join') {
    if (!/^\d{9}$/.test(number)) throw error('Enter nine digits.');
    const { socket, pub } = await rendezvous('join', number, AbortSignal.timeout(45000));
    return receive(socket, pub);
  }
  if (!require('./projects').listProjects().some(p => p.path === body.projectDir)) throw error('Only registered projects can be shared.');
  if (invites.size >= 16) throw error('Cancel an existing invitation first.');
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    let entry;
    rendezvous('invite', null, controller.signal, id => {
      entry = { cancel() {
        controller.abort();
        clearTimeout(entry.timer);
        invites.delete(id);
        if (entry.shareId && store.getShare(entry.shareId)?.status === 'pending') stop(entry.shareId);
      } };
      entry.timer = setTimeout(entry.cancel, ttl).unref();
      invites.set(id, entry);
      resolve({ number: id, expiresAt: Date.now() + ttl });
    }).then(async ({ socket, pub }) => {
      if (controller.signal.aborted) return socket.terminate();
      try { await offer(socket, pub, body, entry); }
      catch (e) { socket.terminate(); throw e; }
    }).catch(e => { entry?.cancel(); reject(e); });
  });
}

function close() {
  require('./share-local').close();
  for (const entry of invites.values()) entry.cancel();
  for (const ws of sessions) ws.terminate();
}
module.exports = { handle, reconnect, close };
