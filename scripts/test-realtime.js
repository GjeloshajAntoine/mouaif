'use strict';

// Live voice unit tests — the parts that are pure (docs/features/live-voice.md).
//
//   1. src/realtime.js — the Gemini Live frames both ways, the client-frame
//      filter, and the per-turn usage meter.
//   2. frontend/src/liveVoice.js — sample conversion, the transcript model,
//      the default model choice and the cost line.
//
// The socket relay itself is exercised against a mock Live endpoint in
// scripts/test-realtime-http.mjs.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const realtime = require('../src/realtime.js');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ok   - ' + name);
  } catch (err) {
    fail++;
    console.log('  FAIL - ' + name + ' :: ' + err.message.split('\n')[0]);
  }
}

async function loadFrontendModule(rel) {
  const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/^import .*;$/gm, '');
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

(async () => {
  // ---- 1. Server adapter --------------------------------------------------

  check('the Live URL follows the connection base URL, as a WebSocket', () => {
    const p = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
    assert.equal(realtime.geminiLiveUrl(''), 'wss://generativelanguage.googleapis.com' + p);
    assert.equal(realtime.geminiLiveUrl('https://proxy.example/'), 'wss://proxy.example' + p);
    assert.equal(realtime.geminiLiveUrl('http://127.0.0.1:9000/v1beta'), 'ws://127.0.0.1:9000' + p);
  });

  check('the key rides in a header, never the URL', () => {
    assert.deepEqual(realtime.geminiLiveHeaders('k'), { 'x-goog-api-key': 'k' });
    assert.ok(!realtime.geminiLiveUrl('').includes('key='));
  });

  check('setup asks for audio and both transcriptions', () => {
    assert.deepEqual(realtime.geminiSetup('models/gemini-live-2.5-flash'), {
      setup: {
        model: 'models/gemini-live-2.5-flash',
        generationConfig: { responseModalities: ['AUDIO'] },
        inputAudioTranscription: {},
        outputAudioTranscription: {}
      }
    });
  });

  check('setup carries a known voice and the instructions, and drops an unknown voice', () => {
    const s = realtime.geminiSetup('m', { voice: 'kore', instructions: '  Be brief.  ' }).setup;
    assert.deepEqual(s.generationConfig.speechConfig, { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } });
    assert.deepEqual(s.systemInstruction, { parts: [{ text: 'Be brief.' }] });
    assert.equal(realtime.geminiSetup('m', { voice: 'Nobody' }).setup.generationConfig.speechConfig, undefined);
  });

  check('mic audio is sent as base64 16 kHz PCM', () => {
    const f = realtime.geminiAudioFrame(Buffer.from([1, 2, 3, 4]));
    assert.deepEqual(f, { realtimeInput: { audio: { data: 'AQIDBA==', mimeType: 'audio/pcm;rate=16000' } } });
    assert.deepEqual(realtime.geminiAudioEndFrame(), { realtimeInput: { audioStreamEnd: true } });
  });

  check('a typed turn is a complete client turn', () => {
    assert.deepEqual(realtime.geminiTextFrame('hi'), {
      clientContent: { turns: [{ role: 'user', parts: [{ text: 'hi' }] }], turnComplete: true }
    });
  });

  check('one server message can carry transcripts, audio and the turn end', () => {
    const out = realtime.parseGeminiServerMessage({
      serverContent: {
        inputTranscription: { text: 'hello' },
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAEC' } }, { text: 'ignored' }] },
        outputTranscription: { text: 'hi there' },
        turnComplete: true
      },
      usageMetadata: { promptTokenCount: 10, responseTokenCount: 4, totalTokenCount: 14 }
    });
    assert.deepEqual(out.events, [
      { type: 'transcript', role: 'user', text: 'hello' },
      { type: 'transcript', role: 'model', text: 'hi there' },
      { type: 'turnComplete' }
    ]);
    assert.deepEqual(out.audio.map((b) => [...b]), [[0, 1, 2]]);
    assert.deepEqual(out.usage, { promptTokens: 10, completionTokens: 4 });
  });

  check('setupComplete, interruptions and goAway are recognised', () => {
    assert.equal(realtime.parseGeminiServerMessage({ setupComplete: {} }).setupComplete, true);
    assert.deepEqual(realtime.parseGeminiServerMessage({ serverContent: { interrupted: true } }).events, [{ type: 'interrupted' }]);
    assert.deepEqual(realtime.parseGeminiServerMessage({ goAway: { timeLeft: '10s' } }).events, [{ type: 'goAway', timeLeft: '10s' }]);
    assert.deepEqual(realtime.parseGeminiServerMessage(null).events, []);
  });

  check('a turn counts once however many usage reports it sends', () => {
    const m = realtime.createUsageMeter();
    m.observe({ promptTokens: 5, completionTokens: 1 });
    m.observe({ promptTokens: 10, completionTokens: 4 });
    assert.equal(m.completeTurn(), true);
    assert.deepEqual(m.snapshot(), { promptTokens: 10, completionTokens: 4 });
    m.observe({ promptTokens: 20, completionTokens: 2 });
    assert.deepEqual(m.snapshot(), { promptTokens: 30, completionTokens: 6 }, 'the turn in flight is in the snapshot');
    m.completeTurn();
    assert.equal(m.completeTurn(), false, 'a turn with no report adds nothing');
    assert.deepEqual(m.snapshot(), { promptTokens: 30, completionTokens: 6 });
  });

  check('client frames are validated, and anything else is dropped', () => {
    assert.deepEqual(realtime.parseClientFrame(JSON.stringify({ type: 'start', modelId: ' m ', providerId: 'gemini', voice: 'puck', extra: 1 })),
      { type: 'start', projectDir: '', chatId: '', modelId: 'm', providerId: 'gemini', instructions: '', voice: 'Puck' });
    assert.deepEqual(realtime.parseClientFrame('{"type":"text","text":" hi "}'), { type: 'text', text: 'hi' });
    assert.equal(realtime.parseClientFrame('{"type":"text","text":"  "}'), null);
    assert.equal(realtime.parseClientFrame('{"setup":{"model":"models/x"}}'), null, 'a raw provider frame is not forwarded');
    assert.equal(realtime.parseClientFrame('not json'), null);
    assert.deepEqual(realtime.parseClientFrame('{"type":"stop"}'), { type: 'stop' });
  });

  check('only Gemini connections can open a session', () => {
    assert.equal(realtime.supportsRealtime('gemini'), true);
    assert.equal(realtime.supportsRealtime('openai'), false);
  });

  // ---- 2. Browser helpers --------------------------------------------------

  const live = await loadFrontendModule('frontend/src/liveVoice.js');

  check('48 kHz float samples are averaged down to 16 kHz PCM16', () => {
    const input = new Float32Array([1, 1, 1, -1, -1, -1, 0.5, 0.5, 0.5, 0, 0]);
    const out = live.downsampleToPcm16(input, 48000, 16000);
    assert.deepEqual([...out], [32767, -32768, 16384]);
  });

  check('a 16 kHz source passes through, clamped', () => {
    assert.deepEqual([...live.downsampleToPcm16(new Float32Array([2, -2, 0]), 16000, 16000)], [32767, -32768, 0]);
  });

  check('model PCM16 becomes float samples', () => {
    const buf = new ArrayBuffer(5);
    const view = new DataView(buf);
    view.setInt16(0, 16384, true);
    view.setInt16(2, -32768, true);
    assert.deepEqual([...live.pcm16ToFloat32(buf)], [0.5, -1]);
  });

  check('transcript deltas join the open turn of the same speaker', () => {
    let t = [];
    t = live.appendTranscript(t, 'user', 'Hel');
    t = live.appendTranscript(t, 'user', 'lo');
    t = live.appendTranscript(t, 'model', 'Hi');
    t = live.closeTurns(t);
    t = live.appendTranscript(t, 'model', ' again');
    assert.deepEqual(t.map((x) => [x.role, x.text]), [['user', 'Hello'], ['model', 'Hi'], ['model', ' again']]);
    assert.deepEqual(new Set(t.map((x) => x.id)).size, 3, 'ids are unique');
    assert.equal(live.transcriptText(t), 'You: Hello\nModel: Hi\nModel: again');
    assert.equal(live.appendTranscript(t, 'system', 'x'), t, 'an unknown speaker is ignored');
  });

  check('the remembered model wins, a lone row is adopted, two rows ask', () => {
    const rows = [{ id: 'a', provider: 'gemini' }, { id: 'b', provider: 'gemini' }];
    assert.deepEqual(live.defaultLiveModel(rows, { modelId: 'b', providerId: 'gemini' }), { modelId: 'b', providerId: 'gemini' });
    assert.equal(live.defaultLiveModel(rows, { modelId: 'gone' }), null);
    assert.deepEqual(live.defaultLiveModel(rows.slice(0, 1), {}), { modelId: 'a', providerId: 'gemini' });
  });

  check('the cost line says -- for an unpriced session', () => {
    assert.equal(live.usageLine({ promptTokens: 10, completionTokens: 4 }, { known: false }), '10 in · 4 out tokens · cost --');
    assert.equal(live.usageLine({ promptTokens: 10 }, { known: true, total: 0.0012 }), '10 in tokens · cost $0.00120');
    assert.equal(live.usageLine(null), '');
  });

  check('the socket follows the page scheme', () => {
    assert.equal(live.realtimeUrl({ protocol: 'https:', host: 'x.example' }), 'wss://x.example/api/ai/realtime');
    assert.equal(live.realtimeUrl({ protocol: 'http:', host: '127.0.0.1:5732' }), 'ws://127.0.0.1:5732/api/ai/realtime');
  });

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exit(1);
})().catch((err) => {
  console.error('test-realtime crashed:', err);
  process.exit(1);
});
