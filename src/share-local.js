'use strict';

const dgram = require('node:dgram');
const tls = require('node:tls');
const crypto = require('node:crypto');
const os = require('node:os');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const group = '239.255.57.32';
const port = 5734;
const active = new Set();
const options = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ECDHE-PSK-CHACHA20-POLY1305' };

// Discover endpoints only. Never put the invitation or a verifier in multicast.
function local(action, room, signal, waiting, expected, pub) {
  const host = action !== 'join';
  room ||= String(crypto.randomInt(100000000, 1000000000));
  const psk = Buffer.from(room);
  const interfaces = Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && i.cidr);
  const networks = new net.BlockList();
  for (const i of interfaces) networks.addSubnet(i.cidr.split('/')[0], Number(i.cidr.split('/')[1]));
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: host });
  const query = 'mouaif/1 ' + crypto.randomBytes(12).toString('hex');
  const sockets = new Set(), seen = new Set();
  let server, poll, chosen, attempts = 0;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(stop, host ? 900000 : 5000);
    function stop() {
      if (!active.delete(stop)) return;
      clearTimeout(timer);
      clearInterval(poll);
      signal.removeEventListener('abort', stop);
      try { udp.close(); } catch { /* not bound */ }
      server?.close();
      for (const s of sockets) s.destroy();
      reject(Object.assign(new Error('Local invitation unavailable. Check the number and that both servers are on the same LAN.'), { status: 409, code: 'ESHARE_INVITE' }));
    }
    active.add(stop);
    signal.addEventListener('abort', stop, { once: true });
    udp.on('error', stop);
    function track(s) {
      sockets.add(s);
      s.on('error', () => s.destroy());
      s.once('close', () => sockets.delete(s));
      s.setTimeout(4000, () => s.destroy());
    }
    function connected(s) {
      if (chosen || !active.has(stop)) return s.destroy();
      chosen = s;
      if (host) track(s); // The server connection event tracks the underlying TCP socket.
      clearTimeout(timer);
      clearInterval(poll);
      s.setTimeout(45000);
      const channel = new EventEmitter();
      channel.send = text => s.write(text + '\n');
      s.on('close', () => { channel.emit('close'); stop(); });
      channel.send(pub);
      let buffer = '', peer;
      s.setEncoding('utf8');
      s.on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 131072) return s.destroy();
        while (buffer.includes('\n')) {
          const end = buffer.indexOf('\n');
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (peer) channel.emit('message', line);
          else {
            if (line.length !== 60 || (expected && expected !== line)) return s.destroy();
            peer = line;
            require('./share-rtc').negotiate(host, channel, signal).then(socket => {
              if (!active.has(stop)) socket.terminate();
              else resolve({ socket, pub: peer });
            }, reject).finally(stop);
          }
        }
      });
    }
    if (host) {
      server = tls.createServer({ ...options, handshakeTimeout: 4000, pskCallback: () => psk }, connected);
      server.on('connection', s => {
        if (!networks.check(s.remoteAddress) || ++attempts > 100 || chosen) return s.destroy();
        track(s);
      });
      server.on('error', stop);
      server.listen(0, '0.0.0.0', () => {
        const address = server.address();
        if (!address) return;
        udp.on('message', (data, from) => {
          if (!chosen && networks.check(from.address) && /^mouaif\/1 [a-f0-9]{24}$/.test(String(data))) {
            udp.send(data + ':' + address.port, from.port, from.address, () => {});
          }
        });
        udp.bind(port, () => {
          let joined = false;
          for (const i of interfaces) {
            try { udp.addMembership(group, i.address); joined = true; } catch { /* unavailable interface */ }
          }
          if (!joined) return stop();
          waiting?.(room);
        });
      });
    } else {
      udp.on('message', (data, from) => {
        const reply = String(data);
        if (chosen || !reply.startsWith(query + ':') || !networks.check(from.address)) return;
        const target = Number(reply.slice(query.length + 1));
        const key = from.address + ':' + target;
        if (!Number.isInteger(target) || target < 1024 || target > 65535 || seen.has(key) || seen.size >= 32) return;
        seen.add(key);
        // TLS authenticates both endpoints by PSK, not X.509 certificates.
        const s = tls.connect({ ...options, host: from.address, port: target, rejectUnauthorized: false,
          pskCallback: () => ({ identity: 'mouaif', psk }) }, () => connected(s));
        track(s);
      });
      udp.bind(0, () => {
        udp.setMulticastTTL(1);
        function probe() {
          for (const i of interfaces) {
            try { udp.setMulticastInterface(i.address); udp.send(query, port, group, () => {}); } catch { /* interface down */ }
          }
        }
        poll = setInterval(probe, 1000);
        probe();
      });
    }
  });
}
module.exports = { local, close() { for (const stop of active) stop(); } };
