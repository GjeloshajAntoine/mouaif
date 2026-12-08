// Live-server smoke test for the PWA manifest, service worker, icons,
// and the index.html metadata. Stands up an in-process server on an
// ephemeral port, then asserts the contracts documented in
// docs/features/pwa.md: the manifest is reachable at /manifest.webmanifest
// with the right MIME, the SW is reachable at /sw.js with the
// Service-Worker-Allowed + no-cache headers, the index.html links to
// the manifest + apple-touch-icon, and the icons resolve. The app is
// served at the root / (no / prefix).
'use strict';

require('./lib/test-home.js').isolate('mouaif-pwa-');

const http = require('http');
const path = require('path');

const { createServer } = require('../src/index.js');

const server = createServer(0);
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  console.log('listening on', port);

  function req(method, urlPath) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: urlPath }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          // latin1 keeps the raw bytes intact for binary content
          // (icons). Buffers decoded as utf8 would fold high-bit
          // bytes into U+FFFD replacement characters and break the
          // PNG magic check below.
          const text = Buffer.concat(chunks).toString('latin1');
          resolve({ status: res.statusCode, headers: res.headers, body: text });
        });
      });
      r.on('error', reject);
      r.end();
    });
  }

  function assert(cond, msg) {
    if (!cond) { throw new Error('assertion failed: ' + msg); }
  }

  (async () => {
    try {
      // 1. GET / -> index.html with manifest + apple-touch-icon <link>s.
      const home = await req('GET', '/');
      assert(home.status === 200, 'home: status 200');
      assert(/<link rel="manifest"/i.test(home.body), 'home: <link rel="manifest"> present');
      assert(/href="\/manifest\.webmanifest"/i.test(home.body), 'home: manifest href');
      assert(/<link rel="apple-touch-icon"/i.test(home.body), 'home: <link rel="apple-touch-icon"> present');
      assert(/theme-color/i.test(home.body), 'home: theme-color meta present');
      assert(/name="apple-mobile-web-app-status-bar-style"\s+content="black"/i.test(home.body), 'home: opaque iOS status bar');
      const viewport = home.body.match(/<meta name="viewport" content="([^"]+)"/i)?.[1];
      assert(viewport?.includes('viewport-fit=cover'), 'home: default viewport stays edge-to-edge');
      assert(home.body.includes('<script src="/standalone-viewport.js"></script>'), 'home: viewport setup runs before rendering');
      const script = await req('GET', '/standalone-viewport.js');
      assert(script.status === 200 && /javascript/.test(script.headers['content-type']), 'viewport setup served as JavaScript');
      for (const standalone of [true, false, undefined]) {
      const meta = { content: viewport };
      require('node:vm').runInNewContext(script.body, {
      navigator: { standalone },
      document: { querySelector: () => meta },
      });
      const fit = standalone ? 'contain' : 'cover';
      assert(meta.content === viewport.replace('viewport-fit=cover', `viewport-fit=${fit}`),
      'home: only installed iOS opts out of edge-to-edge');
      }
      assert(/<title>mouaif<\/title>/i.test(home.body), 'home: title present');

      // 2. GET /manifest.webmanifest -> JSON-ish, correct MIME, must declare icons.
      const manifest = await req('GET', '/manifest.webmanifest');
      assert(manifest.status === 200, 'manifest: status 200');
      assert(/application\/manifest\+json/.test(manifest.headers['content-type'] || ''), 'manifest: content-type');
      const m = JSON.parse(manifest.body);
      assert(m.name === 'mouaif', 'manifest: name');
      assert(m.id === '/', 'manifest: stable same-origin app id');
      assert(m.start_url === '/', 'manifest: start_url');
      assert(m.scope === '/', 'manifest: scope');
      assert(m.display === 'standalone', 'manifest: display');
      assert(m.theme_color === '#111418', 'manifest: theme_color matches app palette');
      assert(Array.isArray(m.icons) && m.icons.length >= 3, 'manifest: at least 3 icons declared');
      for (const size of ['192x192', '512x512']) {
        const hit = m.icons.find((i) => i.sizes === size);
        assert(hit, 'manifest: contains a ' + size + ' icon');
        assert(/^\/icons\//.test(hit.src), 'manifest: icon src is absolute at the root (/icons/...)');
      }

      // 3. GET /sw.js -> JS body + Service-Worker-Allowed + no-cache.
      const sw = await req('GET', '/sw.js');
      assert(sw.status === 200, 'sw: status 200');
      assert(/javascript/i.test(sw.headers['content-type'] || ''), 'sw: javascript content-type');
      assert(sw.headers['service-worker-allowed'] === '/', 'sw: Service-Worker-Allowed: /');
      assert((sw.headers['cache-control'] || '').toLowerCase().indexOf('no-cache') >= 0, 'sw: Cache-Control: no-cache');
      // SW must include the precache list so the very first install
      // primes the cache.
      assert(sw.body.indexOf('install') >= 0, 'sw: install handler present');
      assert(sw.body.indexOf('fetch') >= 0, 'sw: fetch handler present');
      assert(sw.body.indexOf('activate') >= 0, 'sw: activate handler present');
      assert(sw.body.indexOf('CACHE_VERSION') >= 0, 'sw: hash baked in');
      assert((sw.body.match(/skipWaiting/g) || []).length === 1, 'sw: skipWaiting only runs after the user-approved update message');
      // SW must guard out /api/* (live data surface, must never be cached).
      assert(sw.body.indexOf('/api/') >= 0 || sw.body.indexOf('/api/') >= 0, 'sw: /api/ bypass present');
      assert(sw.body.indexOf("addEventListener('push'") >= 0, 'sw: push handler present');
      assert(sw.body.indexOf("addEventListener('notificationclick'") >= 0, 'sw: notification click handler present');
      assert(sw.body.indexOf('/api/tools/authorization/decision') >= 0, 'sw: notification actions submit decisions');
      assert(sw.body.indexOf('allow-once') >= 0, 'sw: allow-once action supported');
      assert(sw.body.indexOf('answer-') >= 0, 'sw: quick-answer action supported');
      assert(sw.body.indexOf('getNotifications') >= 0, 'sw: prunes old same-tag notifications before showing (iOS replace)');
      assert(sw.body.indexOf("postMessage({ type: 'NAVIGATE'") >= 0, 'sw: focuses the existing app window via NAVIGATE postMessage');

      // 4. Icon reachability + content-type. All three declared sizes.
      for (const rel of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png']) {
        const icon = await req('GET', rel);
        assert(icon.status === 200, rel + ': status 200');
        assert((icon.headers['content-type'] || '').indexOf('image/png') >= 0, rel + ': image/png');
        // PNG magic bytes.
        const buf = Buffer.from(icon.body, 'binary');
        assert(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47, rel + ': PNG magic');
      }

      // 5. Favicon endpoint returns the 32x32 PNG now.
      const fav = await req('GET', '/favicon.ico');
      assert(fav.status === 200, 'favicon: status 200');
      assert((fav.headers['content-type'] || '').indexOf('image/png') >= 0, 'favicon: image/png');

      // 6. Cache-Control headers on hashed assets: immutable.
      const cssReq = /<link rel="stylesheet"[^>]*href="([^"]+)"/.exec(home.body);
      assert(cssReq, 'home: css link present');
      const css = await req('GET', cssReq[1]);
      assert(css.status === 200, 'css: status 200');
      assert((css.headers['cache-control'] || '').toLowerCase().indexOf('immutable') >= 0, 'css: immutable Cache-Control');

      console.log('OK — PWA manifest, service worker, and icons all served correctly');
      server.close();
      process.exit(0);
    } catch (e) {
      console.error('FAIL:', e && e.stack || e);
      server.close();
      process.exit(1);
    }
  })();
});
