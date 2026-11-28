// mouaif web — Live voice helpers (docs/features/live-voice.md)
//
// The pure half of the Live voice page: audio sample conversion, the
// conversation transcript, the session clock and the catalog read. The page
// (components/LiveVoicePage.jsx) owns the microphone, the speakers and the
// socket; everything that can be decided from values alone lives here so
// scripts/test-realtime.js can assert it without a browser.
//
// The wire protocol is documented in src/realtime.js. In short: the browser
// sends PCM16 mono at INPUT_RATE as binary frames and receives PCM16 mono at
// OUTPUT_RATE the same way; everything else is a small JSON text frame.
import { fetchJson } from './api.js';

export const INPUT_RATE = 16000;
export const OUTPUT_RATE = 24000;
// The mic is sent in 100 ms frames: small enough that the model hears the
// user without a lag, large enough not to flood the socket with tiny frames.
export const FRAME_SAMPLES = INPUT_RATE / 10;
// A session stops itself after this long. A Live session is billed while it
// is open, and a forgotten tab should not keep a microphone and a bill open.
export const MAX_SESSION_MS = 10 * 60 * 1000;
// App-level settings key, like `dictation`.
export const LIVE_VOICE_KEY = 'liveVoice';

// downsampleToPcm16(input, fromRate, toRate) -> Int16Array
//
// The capture AudioContext runs at the device rate (44.1 or 48 kHz; asking
// for 16 kHz is refused by some browsers once a mic is attached), so the
// samples are averaged down to the rate the provider takes. Averaging each
// output sample's window is a cheap low-pass: it keeps speech intelligible
// without the aliasing plain decimation adds.
export function downsampleToPcm16(input, fromRate, toRate) {
  const src = input || new Float32Array(0);
  const target = toRate || INPUT_RATE;
  const ratio = fromRate > target ? fromRate / target : 1;
  const length = Math.floor(src.length / ratio);
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(src.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += src[j];
    const v = end > start ? sum / (end - start) : 0;
    const clamped = Math.max(-1, Math.min(1, v));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}

// pcm16ToFloat32(buffer) -> Float32Array — one binary frame of model speech,
// ready for an AudioBuffer. An odd trailing byte (never sent, but cheap to
// survive) is ignored.
export function pcm16ToFloat32(buffer) {
  const bytes = buffer instanceof ArrayBuffer ? buffer : (buffer && buffer.buffer) || new ArrayBuffer(0);
  const count = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes, 0, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

// rmsLevel(samples) -> 0..1, for the input meter.
export function rmsLevel(samples) {
  if (!samples || !samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.min(1, Math.sqrt(sum / samples.length) * Math.SQRT2);
}

// appendTranscript(turns, role, text) -> turns
//
// Transcripts arrive as deltas. A delta continues the newest turn when that
// turn has the same speaker and is still open; otherwise it starts a turn.
// `closeTurns` marks every turn finished at turnComplete, so the next words
// from the same speaker start a fresh line rather than running on.
export function appendTranscript(turns, role, text) {
  const list = Array.isArray(turns) ? turns : [];
  if (!text || (role !== 'user' && role !== 'model')) return list;
  const last = list[list.length - 1];
  if (last && last.role === role && !last.done) {
    return list.slice(0, -1).concat([{ ...last, text: last.text + text }]);
  }
  return list.concat([{ id: list.length ? list[list.length - 1].id + 1 : 1, role, text, done: false }]);
}

export function closeTurns(turns) {
  const list = Array.isArray(turns) ? turns : [];
  return list.some((t) => !t.done) ? list.map((t) => (t.done ? t : { ...t, done: true })) : list;
}

// transcriptText(turns) -> the conversation as plain text, one line per turn,
// for Copy and the chat hand-off. Whitespace the transcription adds around
// deltas is collapsed.
export function transcriptText(turns) {
  return (Array.isArray(turns) ? turns : [])
    .map((t) => ({ role: t.role, text: String(t.text || '').replace(/\s+/g, ' ').trim() }))
    .filter((t) => t.text)
    .map((t) => (t.role === 'user' ? 'You: ' : 'Model: ') + t.text)
    .join('\n');
}

// realtimeUrl(loc) -> the session socket on this origin.
export function realtimeUrl(loc) {
  const l = loc || (typeof location !== 'undefined' ? location : { protocol: 'http:', host: 'localhost' });
  return (l.protocol === 'https:' ? 'wss://' : 'ws://') + l.host + '/api/ai/realtime';
}

// defaultLiveModel(rows, saved) -> { modelId, providerId } | null
// The remembered model if it is still offered, else a lone row; with two or
// more the picker asks, as on the dictation page.
export function defaultLiveModel(rows, saved) {
  const list = Array.isArray(rows) ? rows : [];
  const s = saved || {};
  if (s.modelId) {
    const hit = list.find((m) => m.id === s.modelId && (!s.providerId || m.provider === s.providerId));
    if (hit) return { modelId: hit.id, providerId: hit.provider || '' };
  }
  if (list.length === 1) return { modelId: list[0].id, providerId: list[0].provider || '' };
  return null;
}

// sessionPhaseLabel(phase) — the record button's words.
export function sessionPhaseLabel(phase) {
  switch (phase) {
    case 'connecting': return 'Connecting…';
    case 'live': return 'End session';
    case 'closing': return 'Ending…';
    default: return 'Start talking';
  }
}

// usageLine(usage, cost) — the session's running total, `--` when unknown
// (docs/decisions.md §14: unknown is not free).
export function usageLine(usage, cost) {
  if (!usage) return '';
  const parts = [];
  if (usage.promptTokens) parts.push(usage.promptTokens + ' in');
  if (usage.completionTokens) parts.push(usage.completionTokens + ' out');
  const tokens = parts.length ? parts.join(' · ') + ' tokens' : 'no tokens reported';
  const money = cost && cost.known && Number.isFinite(cost.total)
    ? '$' + (cost.total < 0.01 ? cost.total.toFixed(5) : cost.total.toFixed(4))
    : '--';
  return tokens + ' · cost ' + money;
}

// errorText(event) — a server `error` frame as the sentence the page shows.
export function errorText(event) {
  const e = event || {};
  const msg = typeof e.error === 'string' && e.error ? e.error : 'The live session failed.';
  if (e.code === 'ENOAUTH') return msg + ' Check the connection in Settings → Providers.';
  return msg;
}

// loadLiveModels(projectDir, opts) -> { models, providers, liveFailures, voices }
export async function loadLiveModels(projectDir, opts) {
  const q = new URLSearchParams();
  if (projectDir) q.set('projectDir', projectDir);
  if (opts && opts.refresh) q.set('refresh', '1');
  const r = await fetchJson('/api/ai/realtime/models?' + q.toString());
  if (r.status !== 200) {
    throw new Error((r.body && r.body.error) || ('HTTP ' + r.status));
  }
  const b = r.body || {};
  return {
    models: Array.isArray(b.models) ? b.models : [],
    providers: Array.isArray(b.providers) ? b.providers : [],
    liveFailures: Array.isArray(b.liveFailures) ? b.liveFailures : [],
    voices: Array.isArray(b.voices) ? b.voices : []
  };
}
