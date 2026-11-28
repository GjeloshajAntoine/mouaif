'use strict';

// Live voice — the realtime (Live API) protocol adapter.
//
// A Live session is one WebSocket the browser opens on mouaif
// (`/api/ai/realtime`, src/server-handlers-realtime.js) and one the server
// opens on the provider. The browser never speaks the provider's protocol and
// never holds its credential (docs/decisions.md section 10): it speaks the
// small mouaif protocol below, and this module translates both directions.
//
// Browser -> mouaif
//   text frame   { type: 'start', projectDir, modelId, providerId,
//                  instructions?, voice? }            first frame, once
//   binary frame raw PCM16 mono little-endian at INPUT_SAMPLE_RATE (mic)
//   text frame   { type: 'text', text }               a typed user turn
//   text frame   { type: 'audioEnd' }                 the mic was paused
//   text frame   { type: 'stop' }                     end the session
//
// mouaif -> browser
//   text frame   { type: 'ready', model: { id, provider } }
//   binary frame raw PCM16 mono little-endian at OUTPUT_SAMPLE_RATE (voice)
//   text frame   { type: 'transcript', role: 'user' | 'model', text }  (delta)
//   text frame   { type: 'interrupted' }   the user spoke over the model
//   text frame   { type: 'turnComplete' }
//   text frame   { type: 'usage', usage, cost }        running session totals
//   text frame   { type: 'goAway', timeLeft }          the provider will close
//   text frame   { type: 'error', code, error }
//
// Only Gemini has a realtime slice today (ENDPOINTS.gemini.listLiveModels),
// so only Gemini has an adapter. Everything here is pure, so it is asserted
// byte-for-byte in scripts/test-realtime.js.

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;

// The provider types that can open a Live session. A connection of any other
// type is refused before a socket is opened upstream.
const REALTIME_PROVIDERS = Object.freeze(['gemini']);

// The prebuilt voices the Live API names. '' is the model's own default.
const GEMINI_VOICES = Object.freeze(['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr']);

const GEMINI_LIVE_PATH = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com';

// MAX_INSTRUCTIONS — a system instruction is a few sentences; the cap keeps a
// pasted file from being sent upstream on every session.
const MAX_INSTRUCTIONS = 4000;

function supportsRealtime(providerType) {
  return REALTIME_PROVIDERS.includes(providerType);
}

// geminiLiveUrl(baseUrl) — the Live endpoint for a connection. The connection's
// base URL wins (a proxy or regional host), exactly as for chat and the model
// list, with its scheme turned into the WebSocket one.
function geminiLiveUrl(baseUrl) {
  const raw = String(baseUrl || '').trim() || GEMINI_DEFAULT_BASE;
  const root = raw.replace(/\/+$/, '').replace(/\/v1(beta|alpha)?$/, '');
  const ws = root.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return ws + GEMINI_LIVE_PATH;
}

// geminiLiveHeaders(apiKey) — the key rides in a header, never in the URL, so
// it cannot end up in an access log or an error message that quotes the URL.
function geminiLiveHeaders(apiKey) {
  return apiKey ? { 'x-goog-api-key': apiKey } : {};
}

function cleanVoice(voice) {
  const v = typeof voice === 'string' ? voice.trim() : '';
  return GEMINI_VOICES.find((name) => name.toLowerCase() === v.toLowerCase()) || '';
}

function cleanInstructions(text) {
  return typeof text === 'string' ? text.trim().slice(0, MAX_INSTRUCTIONS) : '';
}

// geminiSetup(modelId, opts) — the first frame of a session. Both
// transcriptions are always on: they are what the page shows, and what the
// user can hand to a chat afterwards.
function geminiSetup(modelId, opts) {
  const o = opts || {};
  const id = String(modelId || '').replace(/^models\//, '');
  const generationConfig = { responseModalities: ['AUDIO'] };
  const voice = cleanVoice(o.voice);
  if (voice) {
    generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } };
  }
  const setup = {
    model: 'models/' + id,
    generationConfig,
    inputAudioTranscription: {},
    outputAudioTranscription: {}
  };
  const instructions = cleanInstructions(o.instructions);
  if (instructions) setup.systemInstruction = { parts: [{ text: instructions }] };
  return { setup };
}

function geminiAudioFrame(pcm) {
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  return {
    realtimeInput: {
      audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=' + INPUT_SAMPLE_RATE }
    }
  };
}

function geminiAudioEndFrame() {
  return { realtimeInput: { audioStreamEnd: true } };
}

function geminiTextFrame(text) {
  return {
    clientContent: {
      turns: [{ role: 'user', parts: [{ text: String(text || '') }] }],
      turnComplete: true
    }
  };
}

// geminiHistoryFrame(messages) -> clientContent frame | null
// Seed a Live session with recent user/assistant text turns from an existing
// chat so the model has conversation context. Capped to the last 24 turns and
// 16000 chars total so setup stays fast.
function geminiHistoryFrame(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  const turns = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0 && turns.length < 24; i--) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = typeof m.content === 'string' ? m.content.trim() : '';
    if (!text) continue;
    if (chars + text.length > 16000 && turns.length > 0) break;
    chars += text.length;
    turns.unshift({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: text.slice(0, 4000) }]
    });
  }
  if (!turns.length) return null;
  return { clientContent: { turns, turnComplete: false } };
}

// geminiUsage(metadata) -> { promptTokens, completionTokens } | null
// The same field names the chat path maps (src/ai-endpoints.js), plus the Live
// API's own `responseTokenCount`.
function geminiUsage(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const promptTokens = num(metadata.promptTokenCount);
  const completionTokens = num(metadata.responseTokenCount) || num(metadata.candidatesTokenCount);
  const cacheReadTokens = num(metadata.cachedContentTokenCount);
  if (!promptTokens && !completionTokens) return null;
  const usage = { promptTokens, completionTokens };
  if (cacheReadTokens) usage.cacheReadTokens = cacheReadTokens;
  return usage;
}

// parseGeminiServerMessage(obj) -> { events, audio, usage }
//   events  mouaif protocol frames (objects) for the browser, in order
//   audio   Buffers of PCM16 at OUTPUT_SAMPLE_RATE, in order
//   usage   the message's usage report, mapped, or null
//
// One upstream message can carry several things at once (audio and a
// transcript delta and turnComplete), so the result is lists rather than a
// single tagged value.
function parseGeminiServerMessage(obj) {
  const out = { events: [], audio: [], usage: null, setupComplete: false };
  if (!obj || typeof obj !== 'object') return out;
  if (obj.setupComplete) out.setupComplete = true;
  const content = obj.serverContent;
  if (content && typeof content === 'object') {
    if (content.inputTranscription && typeof content.inputTranscription.text === 'string' && content.inputTranscription.text) {
      out.events.push({ type: 'transcript', role: 'user', text: content.inputTranscription.text });
    }
    const parts = content.modelTurn && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
    for (const part of parts) {
      const inline = part && part.inlineData;
      if (inline && typeof inline.data === 'string' && /^audio\//i.test(inline.mimeType || 'audio/pcm')) {
        const buf = Buffer.from(inline.data, 'base64');
        if (buf.length) out.audio.push(buf);
      }
    }
    if (content.outputTranscription && typeof content.outputTranscription.text === 'string' && content.outputTranscription.text) {
      out.events.push({ type: 'transcript', role: 'model', text: content.outputTranscription.text });
    }
    if (content.interrupted) out.events.push({ type: 'interrupted' });
    if (content.turnComplete) out.events.push({ type: 'turnComplete' });
  }
  if (obj.goAway) {
    out.events.push({ type: 'goAway', timeLeft: String(obj.goAway.timeLeft || '') });
  }
  out.usage = geminiUsage(obj.usageMetadata);
  return out;
}

// createUsageMeter() — session totals from per-message reports.
//
// The Live API reports usage per turn, but whether a turn sends one report or
// several running ones is not something the client should bet money on. So the
// newest report of the *current* turn is held and only folded into the total
// when the turn completes: one report or ten, a turn counts once.
function createUsageMeter() {
  const total = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 };
  let pending = null;
  return {
    observe(usage) { if (usage) pending = usage; },
    completeTurn() {
      if (!pending) return false;
      total.promptTokens += pending.promptTokens || 0;
      total.completionTokens += pending.completionTokens || 0;
      total.cacheReadTokens += pending.cacheReadTokens || 0;
      pending = null;
      return true;
    },
    // The settled total plus the turn in flight, for a session that closes
    // mid-turn (its tokens are still billed).
    snapshot() {
      const p = pending || {};
      const snap = {
        promptTokens: total.promptTokens + (p.promptTokens || 0),
        completionTokens: total.completionTokens + (p.completionTokens || 0)
      };
      const cached = total.cacheReadTokens + (p.cacheReadTokens || 0);
      if (cached) snap.cacheReadTokens = cached;
      return snap;
    }
  };
}

// parseClientFrame(text) -> { type, ... } | null — a browser text frame,
// validated. Anything unrecognised is dropped rather than forwarded: the
// browser does not get to send the provider arbitrary frames (a second
// `setup`, say) through the server's credential.
function parseClientFrame(text) {
  let obj;
  try { obj = JSON.parse(String(text)); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  switch (obj.type) {
    case 'start':
    return {
      type: 'start',
      projectDir: typeof obj.projectDir === 'string' ? obj.projectDir : '',
      chatId: typeof obj.chatId === 'string' ? obj.chatId.trim() : '',
      modelId: typeof obj.modelId === 'string' ? obj.modelId.trim() : '',
      providerId: typeof obj.providerId === 'string' ? obj.providerId.trim() : '',
      instructions: cleanInstructions(obj.instructions),
      voice: cleanVoice(obj.voice)
    };
    case 'text': {
      const t = typeof obj.text === 'string' ? obj.text.trim() : '';
      return t ? { type: 'text', text: t.slice(0, 8000) } : null;
    }
    case 'audioEnd':
    case 'stop':
      return { type: obj.type };
    default:
      return null;
  }
}

module.exports = {
  INPUT_SAMPLE_RATE,
  OUTPUT_SAMPLE_RATE,
  REALTIME_PROVIDERS,
  GEMINI_VOICES,
  MAX_INSTRUCTIONS,
  supportsRealtime,
  geminiLiveUrl,
  geminiLiveHeaders,
  geminiSetup,
  geminiAudioFrame,
  geminiAudioEndFrame,
  geminiTextFrame,
  geminiHistoryFrame,
  geminiUsage,
  parseGeminiServerMessage,
  createUsageMeter,
  parseClientFrame
};
