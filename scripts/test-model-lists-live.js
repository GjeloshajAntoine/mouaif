'use strict';

// Smoke test for the live /api/ai/models/live HTTP route. Requires a
// running mouaif server on 127.0.0.1:5732 (booted separately). Verifies
// the route surface (200 on the curated Copilot path, 400 on unknown
// provider, 502 with code EUPSTREAM on a missing-key Gemini call,
// cached:true on a second call) without assuming any real network
// calls succeed. The per-provider parser tests live in
// scripts/test-model-lists.js.

const http = require('http');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (detail ? '  ' + detail : '')); }
}

function get(urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 5732, path: urlPath }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch (e) { resolve({ status: res.statusCode, body: buf }); }
      });
    }).on('error', reject);
  });
}

async function main() {
  // 1) Unknown provider -> 400.
  const r400 = await get('/api/ai/models/live?provider=does-not-exist');
  check('unknown provider -> 400', r400.status === 400);
  check('unknown provider -> { error, provider }', r400.body && r400.body.error && r400.body.provider === 'does-not-exist');

  // 2) Disabled subscriptions cannot use a cached catalog. Codex without an
  // official v2 credential also fails closed, but its status is validation-
  // dependent rather than the retired blanket device-flow response.
  const copilot = await get('/api/ai/models/live?provider=github-copilot');
  check('github-copilot: disabled', copilot.status === 410 && copilot.body.code === 'EPROVIDER_DISABLED');
  const codex = await get('/api/ai/models/live?provider=codex');
  check('codex: missing official credential fails closed', codex.status !== 200 && codex.status !== 404);
  // 3) Retain cache coverage using the API-key provider's curated list.
  const catalog = await get('/api/ai/models/live?provider=anthropic&_bust=1');
  check('anthropic: curated catalog', catalog.status === 200 && catalog.body.models.length > 0);
  const cached = await get('/api/ai/models/live?provider=anthropic');
  check('anthropic: cached', cached.body.cached === true);

  // 4) Gemini: no key in this test env -> 400 ENO_APIKEY (a missing
  //    key is a client config issue, not an upstream 502). The
  //    server detects "no cred" + 401/403 from the upstream and
  //    surfaces a typed error so the chat UI can show "add API key
  //    in Settings → Providers" instead of a generic 502.
  const gem = await get('/api/ai/models/live?provider=gemini');
  check('gemini (no key): 400', gem.status === 400,
    'body=' + JSON.stringify(gem.body).slice(0, 200));
  check('gemini (no key): code ENO_APIKEY', gem.body && gem.body.code === 'ENO_APIKEY',
    'body=' + JSON.stringify(gem.body).slice(0, 200));
  check('gemini (no key): provider echoed', gem.body && gem.body.provider === 'gemini',
    'body=' + JSON.stringify(gem.body).slice(0, 200));

  // 4b) Ollama not running -> 503 EUNREACHABLE (local server down,
  //     not a bad gateway). The 503 vs 502 distinction is what the
  //     chat UI branches on.
  const oll = await get('/api/ai/models/live?provider=ollama');
  check('ollama (not running): 503', oll.status === 503,
    'body=' + JSON.stringify(oll.body).slice(0, 200));
  check('ollama (not running): code EUNREACHABLE', oll.body && oll.body.code === 'EUNREACHABLE',
    'body=' + JSON.stringify(oll.body).slice(0, 200));

  // 5) OpenRouter: 200 + data list (no key needed for the public list).
  const ort = await get('/api/ai/models/live?provider=openrouter');
  check('openrouter: 200', ort.status === 200);
  check('openrouter: models array, many entries',
    Array.isArray(ort.body && ort.body.models) && ort.body.models.length > 50,
    'got: ' + ((ort.body && ort.body.models || []).length));
  check('openrouter: at least one model with provider-shaped id',
    (ort.body.models || []).some((m) => /^[a-z0-9-]+\/[a-z0-9.-]+/i.test(m.id)));

  console.log('---');
  console.log('passed: ' + passed);
  console.log('failed: ' + failed);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
