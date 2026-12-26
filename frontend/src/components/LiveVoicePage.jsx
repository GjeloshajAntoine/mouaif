// mouaif web — LiveVoiceView (the `#/settings/live-voice` page)
//
// A spoken conversation with a realtime model (Gemini Live): pick a live
// model, tap Start, talk, and hear it answer. Both sides are transcribed as
// they speak, and the transcript can be copied or handed to a chat's draft
// afterwards, like a dictation.
//
// The page opens one WebSocket on mouaif (`/api/ai/realtime`); the server
// holds the credential and relays to the provider (src/realtime.js documents
// the frames). The microphone is captured through an AudioWorklet at the
// device rate, downsampled to 16 kHz PCM16 here, and the model's 24 kHz PCM16
// is scheduled back-to-back on a second AudioContext. When the provider says
// the user interrupted, everything still queued is dropped at once, so the
// model stops talking when the user starts.
//
// Mobile-first: one column, the dictation page's cards and 56px primary
// button, and no hover-only affordances (style notes in live-voice.css).
import { h } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect, useRef } from 'preact/hooks';
import { fetchJson, activeProject, appProviders, connectionType, providerDef, saveApp } from '../api.js';
import { nav } from '../router.js';
import { ModelPickerField } from './ModelPickerField.jsx';
import { formatDuration, transcriptActions } from '../dictation.js';
import {
  FRAME_SAMPLES,
  INPUT_RATE,
  LIVE_VOICE_KEY,
  MAX_SESSION_MS,
  OUTPUT_RATE,
  appendTranscript,
  closeTurns,
  defaultLiveModel,
  downsampleToPcm16,
  errorText,
  loadLiveModels,
  pcm16ToFloat32,
  realtimeUrl,
  rmsLevel,
  sessionPhaseLabel,
  transcriptText,
  usageLine
} from '../liveVoice.js';

// The microphone worklet is a plain file under frontend/public/: Vite inlines
// a file this small as a data: URL when it is imported, and the CSP's
// script-src 'self' refuses a worklet module from data:.
const WORKLET_URL = '/audio/pcm-capture-worklet.js';

function audioContextCtor() {
  return typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
}

function liveSupported() {
  return typeof window !== 'undefined'
    && !!(window.navigator && window.navigator.mediaDevices && window.navigator.mediaDevices.getUserMedia)
    && !!audioContextCtor()
    && typeof window.WebSocket === 'function';
}

export function LiveVoiceView() {
  // ---- Catalog -------------------------------------------------------------
  const [models, setModels] = useState([]);
  const [voices, setVoices] = useState([]);
  const [providers, setProviders] = useState([]);
  const [failures, setFailures] = useState([]);
  const [catalogBusy, setCatalogBusy] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [modelId, setModelId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [voice, setVoice] = useState('');
  const [instructions, setInstructions] = useState('');

  const projectDir = (activeProject.value && activeProject.value.dir) || '';
  const [project, setProject] = useState(projectDir);
  useEffect(() => {
    if (project) return undefined;
    let cancelled = false;
    fetchJson('/api/projects/registered').then((r) => {
      const first = r.status === 200 && r.body && Array.isArray(r.body.projects) ? r.body.projects[0] : null;
      if (!cancelled && first && first.path) setProject(first.path);
    }, () => {});
    return () => { cancelled = true; };
  }, [project]);

  // ---- Session ---------------------------------------------------------------
  const [supported] = useState(liveSupported);
  const [phase, setPhase] = useState('idle');
  const [muted, setMuted] = useState(false);
  const [turns, setTurns] = useState([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [usage, setUsage] = useState(null);
  const [typed, setTyped] = useState('');
  const [status, setStatus] = useState('');
  const [statusState, setStatusState] = useState('');
  const say = (text, state) => { setStatus(text); setStatusState(state || ''); };

  // Everything the audio callbacks touch is a ref: they outlive renders.
  const s = useRef({
    ws: null, stream: null, captureCtx: null, node: null, source: null,
    playCtx: null, playAt: 0, playing: new Set(), pending: [], ready: false,
    muted: false, startedAt: 0, tick: null, cap: null, ended: false
  }).current;

  // ---- Settings ----------------------------------------------------------------
  const writeChain = useRef(Promise.resolve());
  function remember(patch) {
    writeChain.current = writeChain.current.then(async () => {
      try {
        const app = await fetchJson('/api/settings');
        const stored = (app.status === 200 && app.body && app.body.app && app.body.app[LIVE_VOICE_KEY]) || {};
        await saveApp({ [LIVE_VOICE_KEY]: Object.assign({}, stored, patch) });
      } catch { /* the choice still holds for this visit */ }
    });
  }

  async function readCatalog(opts) {
    setCatalogBusy(true);
    setCatalogError('');
    let saved = {};
    try {
      const app = await fetchJson('/api/settings');
      if (app.status === 200 && app.body && app.body.app) saved = app.body.app[LIVE_VOICE_KEY] || {};
    } catch { /* settings are a convenience here */ }
    try {
      const catalog = await loadLiveModels(project, opts);
      setModels(catalog.models);
      setVoices(catalog.voices);
      setProviders(catalog.providers);
      setFailures(catalog.liveFailures);
      const current = opts && opts.keep ? opts.keep : saved;
      const pick = defaultLiveModel(catalog.models, current);
      setModelId(pick ? pick.modelId : '');
      setProviderId(pick ? pick.providerId : '');
    } catch (e) {
      setCatalogError((e && e.message) || 'Could not load models');
    } finally {
      setCatalogBusy(false);
    }
    if (!(opts && opts.keep)) {
      if (typeof saved.voice === 'string') setVoice(saved.voice);
      if (typeof saved.instructions === 'string') setInstructions(saved.instructions);
    }
  }

  useEffect(() => { readCatalog(); }, [project]);

  function onPickModel(next) {
    const id = next ? next.modelId : '';
    const pid = next ? next.providerId : '';
    setModelId(id);
    setProviderId(pid);
    remember({ modelId: id, providerId: pid });
  }

  // ---- Audio out -----------------------------------------------------------------
  function playChunk(buffer) {
    const ctx = s.playCtx;
    if (!ctx) return;
    const samples = pcm16ToFloat32(buffer);
    if (!samples.length) return;
    const audio = ctx.createBuffer(1, samples.length, OUTPUT_RATE);
    audio.copyToChannel(samples, 0);
    const node = ctx.createBufferSource();
    node.buffer = audio;
    node.connect(ctx.destination);
    const at = Math.max(ctx.currentTime + 0.02, s.playAt);
    node.start(at);
    s.playAt = at + audio.duration;
    s.playing.add(node);
    setSpeaking(true);
    node.onended = () => {
      s.playing.delete(node);
      if (!s.playing.size) setSpeaking(false);
    };
  }

  function stopPlayback() {
    for (const node of s.playing) {
      try { node.stop(); } catch { /* already stopped */ }
    }
    s.playing.clear();
    s.playAt = 0;
    setSpeaking(false);
  }

  // ---- Audio in ------------------------------------------------------------------
  function onMicFrame(samples) {
    setLevel(s.muted ? 0 : rmsLevel(samples));
    if (!s.ready || s.muted || !s.ws || s.ws.readyState !== 1) return;
    s.pending.push(samples);
    const rate = s.captureCtx ? s.captureCtx.sampleRate : INPUT_RATE;
    const queued = s.pending.reduce((n, f) => n + f.length, 0);
    if (queued * INPUT_RATE / rate < FRAME_SAMPLES) return;
    const joined = new Float32Array(queued);
    let offset = 0;
    for (const f of s.pending) { joined.set(f, offset); offset += f.length; }
    s.pending = [];
    const pcm = downsampleToPcm16(joined, rate, INPUT_RATE);
    try { s.ws.send(pcm.buffer); } catch { /* the close handler reports it */ }
  }

  async function openMic() {
    s.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
    });
    const ctx = s.captureCtx;
    s.source = ctx.createMediaStreamSource(s.stream);
    if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
      await ctx.audioWorklet.addModule(WORKLET_URL);
      const node = new AudioWorkletNode(ctx, 'pcm-capture');
      node.port.onmessage = (e) => onMicFrame(e.data);
      s.node = node;
    } else {
      // Older WebKit: no AudioWorklet. A ScriptProcessor does the same job on
      // the main thread.
      const node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (e) => onMicFrame(e.inputBuffer.getChannelData(0).slice(0));
      s.node = node;
    }
    // A worklet only runs while it is connected to the graph; a muted gain
    // keeps it running without sending the mic to the speakers.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    s.source.connect(s.node);
    s.node.connect(sink);
    sink.connect(ctx.destination);
  }

  // ---- Lifecycle -----------------------------------------------------------------
  function teardown() {
    clearInterval(s.tick);
    clearTimeout(s.cap);
    s.tick = null;
    s.cap = null;
    s.ready = false;
    s.pending = [];
    if (s.stream) {
      for (const track of s.stream.getTracks()) { try { track.stop(); } catch { /* stopped */ } }
    }
    s.stream = null;
    try { if (s.node) s.node.disconnect(); } catch { /* gone */ }
    try { if (s.source) s.source.disconnect(); } catch { /* gone */ }
    s.node = null;
    s.source = null;
    stopPlayback();
    for (const key of ['captureCtx', 'playCtx']) {
      if (s[key]) { try { s[key].close(); } catch { /* closed */ } }
      s[key] = null;
    }
    const ws = s.ws;
    s.ws = null;
    if (ws && ws.readyState <= 1) {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop' })); } catch { /* closing */ }
      try { ws.close(1000, 'ended'); } catch { /* closing */ }
    }
    setLevel(0);
    setPhase('idle');
  }

  useEffect(() => () => { s.ended = true; teardown(); }, []);

  function onServerFrame(event) {
    if (typeof event.data !== 'string') { playChunk(event.data); return; }
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    switch (msg.type) {
      case 'ready':
        s.ready = true;
        setPhase('live');
        s.startedAt = Date.now();
        s.tick = setInterval(() => setElapsedMs(Date.now() - s.startedAt), 250);
        s.cap = setTimeout(() => {
          say('Session ended after ' + formatDuration(MAX_SESSION_MS) + '.', 'success');
          teardown();
        }, MAX_SESSION_MS);
        say(s.muted ? 'Connected. The mic is muted.' : 'Connected — start talking.', 'success');
        break;
      case 'transcript':
        setTurns((t) => appendTranscript(t, msg.role, msg.text));
        break;
      case 'interrupted':
        stopPlayback();
        setTurns(closeTurns);
        break;
      case 'turnComplete':
        setTurns(closeTurns);
        break;
      case 'usage':
        setUsage({ usage: msg.usage, cost: msg.cost });
        break;
      case 'goAway':
        say('The provider will end this session soon.', 'busy');
        break;
      case 'error':
        say(errorText(msg), 'error');
        teardown();
        break;
      default:
        break;
    }
  }

  async function start() {
    if (!modelId) { say('Pick a live model first.', 'error'); return; }
    const Ctor = audioContextCtor();
    // Both contexts are created inside the tap: iOS only lets a user gesture
    // start audio.
    s.captureCtx = new Ctor();
    s.playCtx = new Ctor();
    // A context can still be born suspended (Safari, or a page that has not
    // been tapped before); resuming it inside the tap is what lets it run.
    for (const ctx of [s.captureCtx, s.playCtx]) {
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(() => {});
    }
    s.playAt = 0;
    setPhase('connecting');
    setElapsedMs(0);
    setUsage(null);
    setTurns((t) => closeTurns(t));
    say('Opening the microphone…', 'busy');
    try {
      await openMic();
    } catch (e) {
      teardown();
      say(e && e.name === 'NotAllowedError'
        ? 'Microphone permission was refused. Allow it in the browser, then tap again.'
        : 'Could not open the microphone: ' + ((e && e.message) || e), 'error');
      return;
    }
    if (s.ended) { teardown(); return; }
    say('Connecting to ' + modelId + '…', 'busy');
    let ws;
    try { ws = new WebSocket(realtimeUrl()); } catch (e) {
      teardown();
      say('Could not open the session: ' + ((e && e.message) || e), 'error');
      return;
    }
    ws.binaryType = 'arraybuffer';
    s.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'start', projectDir: project, modelId, providerId, voice, instructions }));
    };
    ws.onmessage = onServerFrame;
    ws.onclose = () => {
      if (s.ws !== ws) return;
      const wasLive = s.ready;
      teardown();
      if (wasLive) say('Session ended.', 'success');
      else say('The session could not be opened. Check the model and the connection, then try again.', 'error');
    };
  }

  function stop() {
    setPhase('closing');
    teardown();
    say('Session ended.', 'success');
  }

  function toggleMute() {
    const next = !s.muted;
    s.muted = next;
    setMuted(next);
    if (next && s.ready && s.ws && s.ws.readyState === 1) {
      s.pending = [];
      try { s.ws.send(JSON.stringify({ type: 'audioEnd' })); } catch { /* closing */ }
    }
  }

  function sendTyped(e) {
    if (e) e.preventDefault();
    const text = typed.trim();
    if (!text || !s.ready || !s.ws) return;
    try { s.ws.send(JSON.stringify({ type: 'text', text })); } catch { return; }
    stopPlayback();
    setTurns((t) => closeTurns(appendTranscript(closeTurns(t), 'user', text)));
    setTyped('');
  }

  // ---- Hand-off --------------------------------------------------------------------
  const [chatTarget, setChatTarget] = useState(null);
  useEffect(() => {
    if (!project) { setChatTarget(null); return undefined; }
    let cancelled = false;
    fetchJson('/api/chats?projectDir=' + encodeURIComponent(project) + '&limit=1').then((r) => {
      const chat = r.status === 200 && r.body && r.body.chats ? r.body.chats[0] : null;
      if (!cancelled) setChatTarget(chat ? { id: chat.id, title: chat.title || '' } : null);
    }, () => {});
    return () => { cancelled = true; };
  }, [project]);

  const text = transcriptText(turns);
  async function copyText() {
    try { await navigator.clipboard.writeText(text); say('Transcript copied.', 'success'); }
    catch { say('Could not copy — long-press the text instead.', 'error'); }
  }
  async function handOff(open) {
    if (!project || !chatTarget) return;
    try {
      const record = await fetchJson('/api/chats/' + encodeURIComponent(chatTarget.id) + '?projectDir=' + encodeURIComponent(project));
      if (record.status !== 200 || !record.body || !record.body.chat) throw new Error((record.body && record.body.error) || ('HTTP ' + record.status));
      const previous = typeof record.body.chat.draft === 'string' ? record.body.chat.draft : '';
      const joined = previous.trim() ? previous.replace(/\s+$/, '') + '\n' + text : text;
      const patched = await fetchJson('/api/chats/' + encodeURIComponent(chatTarget.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir: project, draft: joined })
      });
      if (patched.status !== 200) throw new Error((patched.body && patched.body.error) || ('HTTP ' + patched.status));
      say('Draft filled in "' + (chatTarget.title || chatTarget.id) + '".', 'success');
      if (open) nav('chat/' + encodeURIComponent(chatTarget.id) + '?projectDir=' + encodeURIComponent(project));
    } catch (e) {
      say((e && e.message) || 'Could not reach the chat.', 'error');
    }
  }

  // ---- Render ----------------------------------------------------------------------
  const active = phase !== 'idle';
  const selection = modelId ? { providerId, modelId } : null;
  const actions = transcriptActions({ text, chatId: chatTarget && chatTarget.id, hasRecording: false });
  const cost = usage ? usageLine(usage.usage, usage.cost) : '';
  const busy = catalogBusy;

  return h('section', { class: 'dictation live-voice' },
    h('div', { class: 'view-head' },
      h('a', { href: '#/settings', class: 'view-back', 'aria-label': 'Back to settings' }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'Live voice')
    ),
    h('p', { class: 'hint hint--compact' },
      'Talk with a realtime model and hear it answer. Both sides are transcribed as you speak.'),

    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Live model'),
      h('div', { class: 'dictation__card dictation__model-card' },
        h('div', { class: 'model-row' }, h(ModelPickerField, {
          models,
          value: selection,
          onChange: onPickModel,
          onOpen: () => {},
          disabled: active,
          placeholder: busy ? 'Loading models…' : (models.length ? 'Pick a model' : 'No live models'),
          ariaLabel: 'Pick live model',
          variant: 'chat',
          refreshEmpty: 'No live models'
        })),
        h('div', { class: 'dictation__catalog-note' },
          h('span', { class: 'hint hint--compact dictation__catalog-line', 'aria-busy': busy ? 'true' : undefined },
            busy ? h('span', { class: 'dictation__spinner', 'aria-hidden': 'true' }) : null,
            busy ? 'Reading live models…' : (models.length + (models.length === 1 ? ' live model' : ' live models'))),
          providers.length
            ? h('button', {
              class: 'dictation__refresh',
              type: 'button',
              disabled: busy || active,
              onClick: () => readCatalog({ refresh: true, keep: { modelId, providerId } }),
              'aria-label': 'Refresh the live model list'
            }, busy ? 'Refreshing…' : 'Refresh')
            : null
        ),
        catalogError ? h('p', { class: 'hint hint--compact dictation__error' }, 'Could not read the model list: ' + catalogError) : null,
        failures.map((f) => h('p', { key: f.provider, class: 'hint hint--compact dictation__error' },
          'No models from ' + providerName(f.provider) + ' — ' + f.error)),
        !busy && !models.length
          ? h('p', { class: 'hint hint--compact' }, providers.length
            ? 'Your Gemini connection offered no live models. Check the key, then tap Refresh.'
            : 'Live voice needs a Gemini connection. Add one to get started.')
          : null,
        !busy && (!models.length || failures.length || catalogError)
          ? h('a', { class: 'btn dictation__provider-link', href: '#/settings/providers' }, 'Manage providers')
          : null
      )
    ),

    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Options'),
      h('ul', { class: 'dictation__options' },
        h('li', null,
          h('div', { class: 'dictation__option-row dictation__option-row--field' },
            h('label', { class: 'dictation__option-title', for: 'live-voice-voice' }, 'Voice'),
            h('select', {
              class: 'input dictation__option-input',
              id: 'live-voice-voice',
              value: voice,
              disabled: active,
              onChange: (e) => { setVoice(e.target.value); remember({ voice: e.target.value }); }
            },
            h('option', { value: '' }, 'Model default'),
            voices.map((v) => h('option', { key: v, value: v }, v)))
          )
        ),
        h('li', null,
          h('div', { class: 'dictation__option-row dictation__option-row--field' },
            h('label', { class: 'dictation__option-title', for: 'live-voice-instructions' },
              'Instructions', h('span', { class: 'dictation__optional' }, 'Optional')),
            h('textarea', {
              class: 'input dictation__option-input',
              id: 'live-voice-instructions',
              rows: 3,
              maxLength: 4000,
              disabled: active,
              placeholder: 'Answer briefly. Speak French.',
              value: instructions,
              'aria-describedby': 'live-voice-instructions-note',
              onInput: (e) => { const v = e.target.value.slice(0, 4000); setInstructions(v); remember({ instructions: v }); }
            }),
            h('span', { class: 'dictation__option-note', id: 'live-voice-instructions-note' },
              'Sent as the system instruction when a session starts.')
          )
        )
      )
    ),

    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Session'),
      h('div', { class: 'dictation__card dictation__card--recorder' },
        h('div', { class: 'dictation__clock' },
          h('span', { class: 'dictation__time', 'aria-live': 'off' }, formatDuration(elapsedMs)),
          h('span', { class: 'dictation__limit' }, 'max ' + formatDuration(MAX_SESSION_MS))
        ),
        h('div', { class: 'dictation__meter', role: 'meter', 'aria-label': 'Input level', 'aria-valuenow': Math.round(level * 100), 'aria-valuemin': 0, 'aria-valuemax': 100 },
          h('span', { class: 'dictation__meter-fill', style: { width: Math.round((phase === 'live' ? level : 0) * 100) + '%' } })
        ),
        h('button', {
          class: 'dictation__record' + (phase === 'live' ? ' is-recording' : ''),
          type: 'button',
          disabled: !supported || (!active && !modelId) || phase === 'closing',
          'aria-busy': phase === 'connecting' ? 'true' : undefined,
          onClick: active ? stop : start
        },
          phase === 'connecting'
            ? h('span', { class: 'dictation__spinner', 'aria-hidden': 'true' })
            : h('span', { class: 'dictation__record-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'dictation__record-label' }, sessionPhaseLabel(phase))
        ),
        phase === 'live'
          ? h('div', { class: 'dictation__recorder-actions' },
            h('span', { class: 'dictation__ready live-voice__speaking', 'aria-live': 'polite' },
              speaking ? 'Model is speaking…' : (muted ? 'Mic muted' : 'Listening')),
            h('button', {
              class: 'btn' + (muted ? ' btn--primary' : ''),
              type: 'button',
              'aria-pressed': muted ? 'true' : 'false',
              onClick: toggleMute
            }, muted ? 'Unmute' : 'Mute')
          )
          : null,
        phase === 'live'
          ? h('form', { class: 'live-voice__type', onSubmit: sendTyped },
            h('input', {
              class: 'input',
              type: 'text',
              value: typed,
              placeholder: 'Or type a message…',
              'aria-label': 'Type a message to the model',
              onInput: (e) => setTyped(e.target.value)
            }),
            h('button', { class: 'btn', type: 'submit', disabled: !typed.trim() }, 'Send'))
          : null,
        !supported
          ? h('p', { class: 'hint hint--compact' }, 'This browser cannot open a live session: it needs microphone access, Web Audio and WebSockets.')
          : null,
        status
          ? h('p', { class: 'status dictation__status', 'aria-live': 'polite', 'data-state': statusState || undefined }, status)
          : null,
        cost ? h('p', { class: 'hint hint--compact dictation__last-run' }, cost) : null
      )
    ),

    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Conversation'),
      h('div', { class: 'dictation__transcript' },
        turns.length
          ? h('ol', { class: 'live-voice__turns', 'aria-live': 'polite' },
            turns.map((t) => h('li', { key: t.id, class: 'live-voice__turn live-voice__turn--' + t.role },
              h('span', { class: 'live-voice__who' }, t.role === 'user' ? 'You' : 'Model'),
              h('span', { class: 'live-voice__text' }, t.text.trim()))))
          : h('p', { class: 'hint hint--compact' }, 'What you and the model say appears here.'),
        h('div', { class: 'dictation__actions' },
          actions.map((action) => h('button', {
            key: action.id,
            class: 'btn' + (action.id === 'open' ? ' btn--primary' : '') + (action.id === 'clear' ? ' btn--ghost' : ''),
            type: 'button',
            disabled: action.disabled,
            onClick: () => {
              if (action.id === 'copy') return copyText();
              if (action.id === 'clear') { setTurns([]); return undefined; }
              return handOff(action.id === 'open');
            }
          }, action.label))
        ),
        project
          ? h('p', { class: 'hint hint--compact dictation__target' }, chatTarget
            ? 'Insert and Open add the transcript to the draft of “' + (chatTarget.title || 'Untitled chat') + '”, the latest chat.'
            : 'This project has no chat yet — start one in the Chats tab to hand text to it.')
          : null
      )
    )
  );
}

function providerName(id) {
  const connection = appProviders().find((p) => p && p.id === id);
  if (connection && connection.name) return connection.name;
  const def = providerDef(connection ? connectionType(connection) : id);
  return (def && def.label) || id;
}
