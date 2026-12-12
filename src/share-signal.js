'use strict';

// Trusted, private rendezvous server. No database or project traffic.
const { WebSocketServer } = require('ws');
const crypto = require('node:crypto');

function start(options) {
  const server = new WebSocketServer({ ...options, maxPayload: 65536 });
  const waiting = new Map();
  const attempts = new Map();
  const reset = setInterval(() => attempts.clear(), 60000);
  server.on('close', () => clearInterval(reset));
  server.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress;
    if (req.headers.origin || server.clients.size > 512 || (attempts.get(ip) || 0) >= 60) return ws.close(1008);
    attempts.set(ip, (attempts.get(ip) || 0) + 1);
    let room, peer, pub, traffic = 0;
    const timeout = setTimeout(() => ws.terminate(), 5000);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(timeout);
      if (waiting.get(room)?.ws === ws) waiting.delete(room);
    });
    ws.on('message', data => {
      traffic += data.length + 1;
      if (traffic > 262144) return ws.terminate();
      if (peer) return peer.send(data.toString());
      if (room) return ws.terminate();
      let m;
      try { m = JSON.parse(data); } catch { return ws.terminate(); }
      if (!m || typeof m.pub !== 'string' || m.pub.length !== 60) return ws.terminate();
      pub = m.pub;
      room = m.room;
      if (m.action === 'invite') {
        do { room = String(crypto.randomInt(100000000, 1000000000)); } while (waiting.has(room));
      } else if (typeof room !== 'string' || !/^(?:\d{9}|r[\w-]{43})$/.test(room)) return ws.terminate();
      if (m.action === 'invite' || (m.action === 'listen' && room.startsWith('r'))) {
        if (waiting.has(room)) return ws.close(1008);
        waiting.set(room, { ws, pub, pair(other) { peer = other; clearTimeout(timeout); } });
        clearTimeout(timeout);
        ws.send(JSON.stringify({ waiting: room }));
        return;
      }
      const target = waiting.get(room);
      if (m.action !== 'join' || !target || target.ws.readyState !== 1 || target.pub === pub) return ws.close(1008);
      waiting.delete(room);
      clearTimeout(timeout);
      peer = target.ws;
      target.pair(ws);
      peer.send(JSON.stringify({ paired: pub }));
      ws.send(JSON.stringify({ paired: target.pub }));
    });
  });
  return server;
}
module.exports = { start };
if (require.main === module) start({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 5733) });
