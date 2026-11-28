// Live voice relay test (docs/features/live-voice.md).
//
// A mock Gemini answers both halves of the feature on one port: the
// /v1beta/models catalog (HTTP) and the Live API (WebSocket). The test checks
// the catalog route keeps only `bidiGenerateContent` rows, then drives a whole
// session through `/api/ai/realtime`: the socket is refused without the
// browser session, the setup the provider receives, the key in a header, mic
// audio relayed as base64 PCM, model audio relayed back as binary, the
// transcripts, the per-turn usage, a typed turn, a browser frame the provider
// must not see, and a provider rejection reported in the provider's words.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-realtime-http-'));
process.env.MOUAIF_HOME = path.join(root, 'home');
process.env.MOUAIF_ALLOW_ANY_ROOT = '1';
const projectDir = path.join(root, 'project');
fs.mkdirSync(projectDir, { recursive: true });

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');

// ---- Mock Gemini ----------------------------------------------------------
const upstream = { frames: [], headers: null, path: '', rejectSetup: false };
const mock = http.createServer((req, res) => {
  if (req.url.startsWith('/v1beta/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      models: [
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-live-2.5-flash', displayName: 'Gemini Live', supportedGenerationMethods: ['bidiGenerateContent'] }
      ]
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
const mockWss = new WebSocketServer({ server: mock });
mockWss.on('connection', (ws, req) => {
  upstream.headers = req.headers;
  upstream.path = req.url;
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    upstream.frames.push(msg);
    if (msg.setup) {
      if (upstream.rejectSetup) { ws.close(1008, 'models/nope is not found for API version v1beta'); return; }
      ws.send(JSON.stringify({ setupComplete: {} }));
      return;
    }
    if (msg.realtimeInput && msg.realtimeInput.audio) {
      ws.send(JSON.stringify({ serverContent: { inputTranscription: { text: 'hello' } } }));
      ws.send(JSON.stringify({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from([9, 8, 7, 6]).toString('base64') } }] },
          outputTranscription: { text: 'hi there' }
        },
        usageMetadata: { promptTokenCount: 3, responseTokenCount: 1 }
      }));
      ws.send(JSON.stringify({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 12, responseTokenCount: 5 } }));
    }
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const mockBase = 'http://127.0.0.1:' + mock.address().port;

// ---- mouaif -----------------------------------------------------------------
const server = require('../src/index.js').createServer(0);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const wsBase = base.replace('http:', 'ws:');

async function request(endpoint, init) {
  const response = await fetch(base + endpoint, init);
  const text = await response.text();
  let body;
  try { body = JSON.parse(text || '{}'); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
}

// A same-origin browser request with a stale cookie is handed the current
// session cookie; that is the cookie a page's socket carries.
async function browserCookie() {
  const r = await fetch(base + '/api/settings', { headers: { Origin: base, Cookie: 'mouaif_session=stale' } });
  await r.text();
  const set = r.headers.get('set-cookie') || '';
  const m = /mouaif_session=([^;]+)/.exec(set);
  assert.ok(m, 'the session cookie is minted: ' + set);
  return 'mouaif_session=' + m[1];
}

// open(cookie) -> a client that records every frame it receives.
function open(cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + '/api/ai/realtime', { headers: { Origin: base, Cookie: cookie || '' } });
    const got = { events: [], audio: [], closed: null };
    const waiters = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) got.audio.push([...data]);
      else got.events.push(JSON.parse(data.toString()));
      for (const w of waiters.slice()) w();
    });
    ws.on('close', (code, reason) => { got.closed = { code, reason: reason.toString() }; for (const w of waiters.slice()) w(); });
    ws.on('open', () => resolve({ ws, got, until(pred, ms = 3000) {
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('timed out; got ' + JSON.stringify(got))), ms);
        const w = () => { if (pred(got)) { clearTimeout(t); waiters.splice(waiters.indexOf(w), 1); res(got); } };
        waiters.push(w);
        w();
      });
    } }));
    ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error('HTTP ' + res.statusCode), { status: res.statusCode })));
    ws.on('error', reject);
  });
}

try {
  const saved = await request('/api/settings/app', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providers: [{ id: 'gemini', baseUrl: mockBase, apiKey: 'live-key', auth: 'apikey' }] })
  });
  assert.equal(saved.status, 200);

  // ---- Catalog -------------------------------------------------------------
  const catalog = await request('/api/ai/realtime/models?projectDir=' + encodeURIComponent(projectDir));
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  assert.deepEqual(catalog.body.models.map((m) => m.id), ['gemini-live-2.5-flash'], 'only bidiGenerateContent rows');
  assert.deepEqual(catalog.body.providers, ['gemini']);
  assert.ok(catalog.body.voices.includes('Puck'));

  // ---- The socket needs the browser session ----------------------------------
  await assert.rejects(open(''), (e) => e.status === 403, 'no cookie, no session');
  const cookie = await browserCookie();

  // ---- A session ---------------------------------------------------------------
  const c = await open(cookie);
  c.ws.send(JSON.stringify({ type: 'start', projectDir, modelId: 'gemini-live-2.5-flash', providerId: 'gemini', voice: 'Kore', instructions: 'Be brief.' }));
  await c.until((g) => g.events.some((e) => e.type === 'ready'));
  assert.deepEqual(c.got.events[0], { type: 'ready', model: { id: 'gemini-live-2.5-flash', provider: 'gemini' } });
  assert.equal(upstream.headers['x-goog-api-key'], 'live-key', 'the key is a header');
  assert.ok(!upstream.path.includes('live-key'), 'and not in the URL');
  assert.equal(upstream.path, '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
  assert.deepEqual(upstream.frames[0].setup.model, 'models/gemini-live-2.5-flash');
  assert.equal(upstream.frames[0].setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
  assert.deepEqual(upstream.frames[0].setup.systemInstruction, { parts: [{ text: 'Be brief.' }] });

  // A raw provider frame from the browser is dropped, not forwarded.
  c.ws.send(JSON.stringify({ setup: { model: 'models/other' } }));
  c.ws.send(Buffer.from([1, 0, 2, 0]));
  await c.until((g) => g.events.some((e) => e.type === 'usage'));
  assert.equal(upstream.frames.filter((f) => f.setup).length, 1, 'one setup only');
  assert.deepEqual(upstream.frames[1], { realtimeInput: { audio: { data: Buffer.from([1, 0, 2, 0]).toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  assert.deepEqual(c.got.audio, [[9, 8, 7, 6]], 'model audio arrives as binary PCM');
  const kinds = c.got.events.map((e) => e.type);
  assert.deepEqual(kinds, ['ready', 'transcript', 'transcript', 'turnComplete', 'usage']);
  assert.deepEqual(c.got.events[1], { type: 'transcript', role: 'user', text: 'hello' });
  assert.deepEqual(c.got.events[2], { type: 'transcript', role: 'model', text: 'hi there' });
  const usage = c.got.events[4];
  assert.deepEqual(usage.usage, { promptTokens: 12, completionTokens: 5 }, 'the newest report of the turn, counted once');
  assert.equal(typeof usage.cost.known, 'boolean');

  c.ws.send(JSON.stringify({ type: 'text', text: 'typed' }));
  c.ws.send(JSON.stringify({ type: 'audioEnd' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(upstream.frames.slice(-2), [
    { clientContent: { turns: [{ role: 'user', parts: [{ text: 'typed' }] }], turnComplete: true } },
    { realtimeInput: { audioStreamEnd: true } }
  ]);
  c.ws.send(JSON.stringify({ type: 'stop' }));
  await c.until((g) => g.closed);
  assert.equal(c.got.closed.code, 1000);

  // ---- Failures are reported in the provider's words -------------------------------
  upstream.rejectSetup = true;
  const r = await open(cookie);
  r.ws.send(JSON.stringify({ type: 'start', projectDir, modelId: 'nope', providerId: 'gemini' }));
  await r.until((g) => g.closed);
  const err = r.got.events.find((e) => e.type === 'error');
  assert.equal(err.code, 'EUPSTREAM');
  assert.match(err.error, /not found for API version/);

  // A connection that is not Gemini cannot open a session.
  await request('/api/settings/app', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providers: [{ id: 'gemini', baseUrl: mockBase, apiKey: 'live-key', auth: 'apikey' }, { id: 'openai-compatible', baseUrl: mockBase + '/v1', apiKey: 'x', auth: 'apikey' }] })
  });
  const o = await open(cookie);
  o.ws.send(JSON.stringify({ type: 'start', projectDir, modelId: 'gpt-realtime', providerId: 'openai-compatible' }));
  await o.until((g) => g.closed);
  assert.equal(o.got.events[0].code, 'ENOREALTIME');

  console.log('PASS live voice: catalog slice, session auth, setup, relay both ways, usage, typed turn, provider errors');
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  for (const client of mockWss.clients) client.terminate();
  mock.closeAllConnections();
  await new Promise((resolve) => mock.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
}
