// mouaif web — ChatLiveBar: in-chat Live mode for realtime-capable models
// (docs/features/live-voice.md).
//
// Mounted inside the chat composer area when the chat's active model supports
// realtime (Gemini Live `bidiGenerateContent`). Connects to /api/ai/realtime
// with { projectDir, chatId, modelId, providerId, voice, instructions } so:
//   - existing chat history seeds the session context,
//   - completed spoken/typed turns are saved as real chat messages, and
//   - usage/cost are attributed to the chat and project.
import { h } from 'preact';
import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import { loadApp, saveApp } from '../../api.js';
import {
  INPUT_RATE,
  OUTPUT_RATE,
  FRAME_SAMPLES,
  MAX_SESSION_MS,
  LIVE_VOICE_KEY,
  downsampleToPcm16,
  pcm16ToFloat32,
  rmsLevel,
  realtimeUrl,
  sessionPhaseLabel,
  usageLine,
  errorText
} from '../../liveVoice.js';

const VOICES = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'];

function formatElapsed(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m + ':' + (rem < 10 ? '0' + rem : rem);
}

export function ChatLiveBar({
  projectDir,
  chatId,
  modelId,
  providerId,
  liveOnly,
  onSavedMessages,
  onStatus
}) {
  const [phase, setPhase] = useState('idle'); // 'idle' | 'connecting' | 'live' | 'closing'
  const [muted, setMuted] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [voice, setVoice] = useState('');
  const [liveDraft, setLiveDraft] = useState('');
  const [typedText, setTypedText] = useState('');
  const [usage, setUsage] = useState(null);
  const [cost, setCost] = useState(null);
  const [err, setErr] = useState('');

  const wsRef = useRef(null);
  const micStreamRef = useRef(null);
  const captureCtxRef = useRef(null);
  const playCtxRef = useRef(null);
  const playAtRef = useRef(0);
  const playSourcesRef = useRef([]);
  const mutedRef = useRef(false);
  const phaseRef = useRef('idle');
  const timerRef = useRef(null);
  const startedAtRef = useRef(0);
  const pcmBufRef = useRef([]);
  const pcmLenRef = useRef(0);
  const instructionsRef = useRef('');

  useEffect(() => { mutedRef.current = muted; }, [muted]);
  useEffect(() => { phaseRef.current = phase; }, [phase]);

  // Load saved voice + instructions from app settings.
  useEffect(() => {
    let alive = true;
    loadApp().then((app) => {
      if (!alive || !app) return;
      const saved = app[LIVE_VOICE_KEY] || {};
      if (typeof saved.voice === 'string') setVoice(saved.voice);
      if (typeof saved.instructions === 'string') instructionsRef.current = saved.instructions;
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const stopPlayback = useCallback(() => {
    for (const src of playSourcesRef.current) {
      try { src.stop(); } catch {}
    }
    playSourcesRef.current = [];
    if (playCtxRef.current) playAtRef.current = playCtxRef.current.currentTime;
  }, []);

  const teardown = useCallback(() => {
    clearInterval(timerRef.current);
    timerRef.current = null;
    stopPlayback();
    if (wsRef.current) {
      try { wsRef.current.close(1000, 'ended'); } catch {}
      wsRef.current = null;
    }
    if (micStreamRef.current) {
      for (const t of micStreamRef.current.getTracks()) {
        try { t.stop(); } catch {}
      }
      micStreamRef.current = null;
    }
    if (captureCtxRef.current) {
      try { captureCtxRef.current.close(); } catch {}
      captureCtxRef.current = null;
    }
    if (playCtxRef.current) {
      try { playCtxRef.current.close(); } catch {}
      playCtxRef.current = null;
    }
    pcmBufRef.current = [];
    pcmLenRef.current = 0;
    setLevel(0);
    setMuted(false);
    setLiveDraft('');
    setPhase('idle');
  }, [stopPlayback]);

  // End session if chat, model, or component unmounts.
  useEffect(() => () => teardown(), [teardown, chatId, modelId, providerId]);

  const queueAudio = useCallback((arrayBuffer) => {
    const ctx = playCtxRef.current;
    if (!ctx) return;
    const samples = pcm16ToFloat32(arrayBuffer);
    if (!samples.length) return;
    const buf = ctx.createBuffer(1, samples.length, OUTPUT_RATE);
    buf.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    const at = Math.max(now + 0.01, playAtRef.current || now);
    src.start(at);
    playAtRef.current = at + buf.duration;
    playSourcesRef.current.push(src);
    src.onended = () => {
      playSourcesRef.current = playSourcesRef.current.filter((s) => s !== src);
    };
  }, []);

  const flushPcm = useCallback((chunk) => {
    if (mutedRef.current || phaseRef.current !== 'live') return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    pcmBufRef.current.push(chunk);
    pcmLenRef.current += chunk.length;
    while (pcmLenRef.current >= FRAME_SAMPLES) {
      const merged = new Int16Array(FRAME_SAMPLES);
      let offset = 0;
      while (offset < FRAME_SAMPLES && pcmBufRef.current.length) {
        const head = pcmBufRef.current[0];
        const need = FRAME_SAMPLES - offset;
        if (head.length <= need) {
          merged.set(head, offset);
          offset += head.length;
          pcmBufRef.current.shift();
        } else {
          merged.set(head.subarray(0, need), offset);
          pcmBufRef.current[0] = head.subarray(need);
          offset += need;
        }
      }
      pcmLenRef.current -= FRAME_SAMPLES;
      try { ws.send(merged.buffer); } catch {}
    }
  }, []);

  const startSession = useCallback(async () => {
    if (phaseRef.current !== 'idle') return;
    setErr('');
    setUsage(null);
    setCost(null);
    setLiveDraft('');
    setElapsedMs(0);
    setPhase('connecting');
    if (onStatus) onStatus('Connecting live session…');

    let stream = null;
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
      }
    } catch (e) {
      setErr('Microphone denied: ' + (e && e.message ? e.message : String(e)));
      setPhase('idle');
      return;
    }
    micStreamRef.current = stream;

    const AC = window.AudioContext || window.webkitAudioContext;
    const playCtx = new AC({ sampleRate: OUTPUT_RATE });
    playCtxRef.current = playCtx;
    playAtRef.current = playCtx.currentTime;
    try { await playCtx.resume(); } catch {}

    if (stream) {
      const capCtx = new AC();
      captureCtxRef.current = capCtx;
      try { await capCtx.resume(); } catch {}
      const source = capCtx.createMediaStreamSource(stream);
      const onSamples = (floatSamples) => {
        if (!mutedRef.current) setLevel(rmsLevel(floatSamples));
        const pcm = downsampleToPcm16(floatSamples, capCtx.sampleRate, INPUT_RATE);
        if (pcm.length) flushPcm(pcm);
      };
      if (capCtx.audioWorklet) {
        try {
          await capCtx.audioWorklet.addModule('/audio/pcm-capture-worklet.js');
          const node = new AudioWorkletNode(capCtx, 'pcm-capture');
          node.port.onmessage = (ev) => { if (ev.data) onSamples(ev.data); };
          source.connect(node);
          node.connect(capCtx.destination);
        } catch {
          const proc = capCtx.createScriptProcessor(4096, 1, 1);
          proc.onaudioprocess = (ev) => onSamples(ev.inputBuffer.getChannelData(0));
          source.connect(proc);
          proc.connect(capCtx.destination);
        }
      } else {
        const proc = capCtx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (ev) => onSamples(ev.inputBuffer.getChannelData(0));
        source.connect(proc);
        proc.connect(capCtx.destination);
      }
    }

    const ws = new WebSocket(realtimeUrl());
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'start',
        projectDir: projectDir || '',
        chatId: chatId || '',
        modelId,
        providerId,
        voice,
        instructions: instructionsRef.current || ''
      }));
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        queueAudio(ev.data);
        return;
      }
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === 'ready') {
        startedAtRef.current = Date.now();
        setPhase('live');
        if (onStatus) onStatus('Live — start talking.');
        timerRef.current = setInterval(() => {
          const ms = Date.now() - startedAtRef.current;
          setElapsedMs(ms);
          if (ms >= MAX_SESSION_MS) {
            if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
              try { wsRef.current.send(JSON.stringify({ type: 'stop' })); } catch {}
            }
            teardown();
          }
        }, 500);
      } else if (msg.type === 'transcript') {
        const prefix = msg.role === 'user' ? 'You: ' : 'Model: ';
        setLiveDraft((prev) => (prev.startsWith(prefix) ? prev + msg.text : prefix + msg.text));
      } else if (msg.type === 'interrupted') {
        stopPlayback();
      } else if (msg.type === 'turnComplete') {
        setLiveDraft('');
      } else if (msg.type === 'saved') {
        if (onSavedMessages && Array.isArray(msg.messages)) onSavedMessages(msg.messages);
      } else if (msg.type === 'usage') {
        setUsage(msg.usage || null);
        setCost(msg.cost || null);
      } else if (msg.type === 'error') {
        setErr(errorText(msg));
        teardown();
      }
    };

    ws.onerror = () => {
      if (phaseRef.current !== 'idle') {
        setErr('Live connection failed.');
        teardown();
      }
    };
    ws.onclose = () => {
      if (phaseRef.current !== 'idle') teardown();
    };
  }, [projectDir, chatId, modelId, providerId, voice, flushPcm, queueAudio, stopPlayback, teardown, onSavedMessages, onStatus]);

  const stopSession = useCallback(() => {
    setPhase('closing');
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try { wsRef.current.send(JSON.stringify({ type: 'stop' })); } catch {}
    }
    teardown();
    if (onStatus) onStatus('');
  }, [teardown, onStatus]);

  const onToggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (next && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try { wsRef.current.send(JSON.stringify({ type: 'audioEnd' })); } catch {}
    }
  };

  const onVoiceChange = (e) => {
    const v = e.target.value;
    setVoice(v);
    loadApp().then((app) => {
    const cur = (app && app[LIVE_VOICE_KEY]) || {};
    return saveApp({ [LIVE_VOICE_KEY]: Object.assign({}, cur, { voice: v }) });
    }).catch(() => {});
  };

  const onSendTyped = (e) => {
    e.preventDefault();
    const t = typedText.trim();
    if (!t || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ type: 'text', text: t }));
    setTypedText('');
  };

  const isLive = phase === 'live';
  const isBusy = phase === 'connecting' || phase === 'closing';
  const stats = usageLine(usage, cost);

  return h('div', { class: 'chat-live-bar' + (isLive ? ' chat-live-bar--active' : '') },
    h('div', { class: 'chat-live-bar__row' },
      h('button', {
        type: 'button',
        class: 'btn ' + (isLive ? 'btn--danger' : 'btn--primary') + ' chat-live-bar__main',
        disabled: isBusy,
        onClick: isLive ? stopSession : startSession
      },
        h('span', { class: 'chat-live-bar__dot' + (isLive ? ' is-live' : '') }),
        sessionPhaseLabel(phase)
      ),
      isLive ? h('button', {
        type: 'button',
        class: 'btn chat-live-bar__mute' + (muted ? ' is-muted' : ''),
        onClick: onToggleMute,
        'aria-pressed': muted ? 'true' : 'false'
      }, muted ? 'Unmute' : 'Mute') : null,
      !isLive ? h('select', {
        class: 'input chat-live-bar__voice',
        value: voice,
        onChange: onVoiceChange,
        'aria-label': 'Live voice'
      },
        h('option', { value: '' }, 'Default voice'),
        VOICES.map((v) => h('option', { key: v, value: v }, v))
      ) : h('span', { class: 'chat-live-bar__clock' }, formatElapsed(elapsedMs))
    ),
    isLive ? h('div', { class: 'chat-live-bar__meter', 'aria-hidden': 'true' },
      h('div', { class: 'chat-live-bar__meter-fill', style: { width: Math.round(level * 100) + '%' } })
    ) : null,
    liveDraft ? h('div', { class: 'chat-live-bar__draft' }, liveDraft) : null,
    isLive ? h('form', { class: 'chat-live-bar__type', onSubmit: onSendTyped },
      h('input', {
        type: 'text',
        class: 'input chat-live-bar__type-input',
        placeholder: 'Or type to the live session…',
        value: typedText,
        onInput: (e) => setTypedText(e.target.value)
      }),
      h('button', { type: 'submit', class: 'btn', disabled: !typedText.trim() }, 'Send')
    ) : null,
    stats ? h('div', { class: 'chat-live-bar__meta' }, stats) : null,
    err ? h('div', { class: 'chat-live-bar__err', role: 'alert' }, err) : null,
    !isLive && liveOnly && !err ? h('div', { class: 'chat-live-bar__hint' }, 'Realtime Live model — tap Start talking to converse in this chat.') : null
  );
}
