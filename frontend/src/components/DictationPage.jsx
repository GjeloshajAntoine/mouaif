// mouaif web — DictationView (the `#/settings/dictation` page)
//
// One screen for "speak, get text, do something with it":
//
//   * a big record button (the primary control, thumb-reachable);
//   * a live timer and level meter while recording, so a silent mic is
//     obvious before the user waits for a transcription;
//   * a model picker with a read-only request-shape summary;
//   * app-wide chat microphone and dictation options (composer mic toggle,
//     live mode, saved language and vocabulary hints);
//   * a local test recorder + editable transcript with Copy / Insert / Open.
//
// The audio is recorded locally and POSTed as base64 to
// `/api/ai/transcribe`; the page never holds a provider credential
// (docs/decisions.md section 10). The helpers it uses live in
// `frontend/src/dictation.js`, which is pure enough to be unit-tested.
//
// Mobile-first: a single column, a 56px record button, ≥44px taps, no hover
// affordances, and a `dvh`-based height so the iOS keyboard does not push the
// actions off-screen (style notes live in dictation.css).
import { h, Fragment } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import { fetchJson, activeProject, appProviders, connectionType, providerDef, saveApp } from '../api.js';
import {
  DICTATION_BUTTON_KEY,
  composerToolsFromApp
} from './chat/composerTools.js';
import { nav } from '../router.js';
import { ModelPickerField } from './ModelPickerField.jsx';
import { loadPinned, loadRecent, loadRecentFromServer, togglePin,
  migrateProjectScopedBookmarks } from './chat/modelPicker.js';
import {
  MAX_RECORDING_MS,
  blobToBase64,
  busyPhase,
  catalogNote,
  defaultDictationModel,
  dictationFilename,
  formatDuration,
  kindLabel,
  kindShortLabel,
  lastRunLine,
  liveDictationEnabled,
  loadDictationModels,
  pickRecorderMime,
  modelBadge,
  pickerModels,
  recommendedModels,
  recorderSupported,
  transcribeAudio,
  transcribeCost,
  transcriptActions
} from '../dictation.js';

// Where the chosen dictation model lives. App-level, not project-level:
// dictation is usually a one-off ("let me talk at this machine") and a project
// that never dictates should not grow a settings key for it. The project's
// model list is still the source of the models on offer.
const APP_KEY = 'dictation';

export function DictationView() {
  // ---- Settings / catalog -------------------------------------------------
  const [models, setModels] = useState([]);
  const [kinds, setKinds] = useState([]);
  const [modelId, setModelId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [language, setLanguage] = useState('');
  const [prompt, setPrompt] = useState('');
  // Live transcription: send audio as it is spoken, so the chat composer's draft
  // grows while the user talks. App-level with the model (both live in the same
  // `dictation` record), default on, and only meaningful in the chat: this page
  // records a take and transcribes it once, on purpose.
  const [live, setLive] = useState(true);
  // Whether the microphone button is shown in the chat composer (`dictationButton`
  // app key, default true). Mirrored here from Settings → App defaults so all
  // dictation controls live in one place.
  const [dictationButton, setDictationButton] = useState(true);

  const [catalogBusy, setCatalogBusy] = useState(true);
  const [catalogError, setCatalogError] = useState('');

  // The project whose models are on offer, and whose newest chat the hand-off
  // targets. Normally that is the active project (the chat route is its
  // authoritative writer), but the page is also reachable directly — deep
  // linked under Settings, after a cold start, or from an installed PWA
  // launch — where nothing has written the signal yet. Falling back to the
  // first registered project keeps the page useful instead of showing an
  // empty picker, and the group title names which project it settled on so
  // nothing is ambiguous.
  const [project, setProject] = useState(() => ({
    dir: (activeProject.value && activeProject.value.dir) || '',
    name: (activeProject.value && activeProject.value.name) || ''
  }));
  const projectDir = project.dir;
  useEffect(() => {
    if (projectDir) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetchJson('/api/projects/registered');
        const first = r.status === 200 && Array.isArray(r.body && r.body.projects) ? r.body.projects[0] : null;
        if (!cancelled && first) setProject({ dir: first.path || '', name: first.name || first.path || '' });
      } catch { /* no project is a valid state: the page says so */ }
    })();
    return () => { cancelled = true; };
  }, [projectDir]);

  // ---- Recorder -----------------------------------------------------------
  const [supported] = useState(() => recorderSupported());
  const [recording, setRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [recordingBlob, setRecordingBlob] = useState(null);
  const [recordingMime, setRecordingMime] = useState('');

  // ---- Transcription ------------------------------------------------------
  const [transcript, setTranscript] = useState('');
  // One flag, two waits. A transcription and the hand-off of a transcript to a
  // chat must block the same taps (neither may run twice), but they are
  // different operations to *report*: the spinner belongs on the control the
  // user tapped, and "Transcribing…" on a run that is actually filling a chat's
  // draft would name the wrong thing. `busy` decides what is blocked,
  // `busyKind` decides what is shown.
  const [busy, setBusy] = useState(false);
  const [busyKind, setBusyKind] = useState('');
  const [status, setStatus] = useState('');
  const [statusState, setStatusState] = useState('');
  // Which section the status line renders in: 'model', 'recorder' or
  // 'transcript' — the one whose control produced it (see statusLine).
  const [statusAt, setStatusAt] = useState('recorder');
  function say(text, state, place) {
    setStatus(text);
    setStatusState(state || '');
    if (place) setStatusAt(place);
  }
  const [lastRun, setLastRun] = useState(null);

  // The model the *user* has explicitly picked in this session, or '' when they
  // have not picked one yet. Only `onPickModel` writes it. It must not be
  // synced from `modelId` on every render: the fast catalog pass (`live=0`)
  // resolves a fallback from the project's own records, and if that fallback
  // counted as a pick the `onlyIfEmpty` live pass would refuse to apply the
  // remembered model that only the complete list contains — the remembered
  // model then looked like it reverted to the project's default on every visit.
  const userPickRef = useRef('');

  const mediaRecorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const startedAtRef = useRef(0);
  const tickTimerRef = useRef(null);
  const levelTimerRef = useRef(null);
  const autoStopRef = useRef(null);
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const levelBufferRef = useRef(null);

  // ---- Catalog load -------------------------------------------------------
  //
  // Two passes, because the two sources have very different costs:
  //
  //   1. the project's own models (`live=0`) — a settings read, so it resolves
  //      in milliseconds and the picker can paint the user's own records
  //      immediately;
  //   2. the connected providers' live catalogs (`refresh`), which cost one
  //      upstream round trip each on a cold cache and are then memoized for an
  //      hour. Those rows are appended without disturbing a selection the user
  //      made in the meantime.
  //
  // A project with no models at all is the normal fresh-install state and is
  // exactly why pass 2 exists: without it the page is unusable until the user
  // hand-edits `.mouaif.json`.
  const [liveBusy, setLiveBusy] = useState(false);
  const [liveFailures, setLiveFailures] = useState([]);
  const [catalogProviders, setCatalogProviders] = useState([]);

    // applyCatalog(catalog, saved, opts) — fold one catalog response into the page
  // state.
  //
  // There is no request shape to choose: the shape follows from the model's
  // provider connection (see kindForModel on the server), which is the only
  // thing that knows how to address it. So a catalog response only has to pick a
  // sensible default model — `opts.onlyIfEmpty` protects a selection the *user*
  // has made since the first pass resolved, so a slow live response cannot
  // overwrite it. It is keyed on `userPickRef`, not on the current selection:
  // the fast pass (`live=0`) resolves a fallback from the project's records
  // alone, and if that counted as the user's choice the complete pass would
  // refuse to apply the remembered model that only it contains.
  function applyCatalog(catalog, saved, opts) {
    const onlyIfEmpty = !!(opts && opts.onlyIfEmpty);
    const rows = catalog.models;
    setModels(rows);
    setKinds(catalog.kinds);
    setLiveFailures(Array.isArray(catalog.liveFailures) ? catalog.liveFailures : []);
    setCatalogProviders(Array.isArray(catalog.providers) ? catalog.providers : []);
    // The remembered model wins if it still exists; otherwise a lone candidate or
    // a lone model whose name says it transcribes is adopted; otherwise the
    // picker asks. `defaultDictationModel` owns that order (see dictation.js).
    const fallback = defaultDictationModel(rows, saved);
    if (fallback && (!onlyIfEmpty || !userPickRef.current)) {
      setModelId(fallback.modelId);
      setProviderId(fallback.providerId);
    }
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setCatalogBusy(true);
      setCatalogError('');
      let saved = {};
      let showButton = true;
      try {
      const app = await fetchJson('/api/settings');
      if (app.status === 200 && app.body && app.body.app) {
      saved = app.body.app[APP_KEY] || {};
      showButton = composerToolsFromApp(app.body).dictation;
      }
      } catch { /* a settings read failure must not block the recorder */ }
      if (!cancelled) {
      setLive(liveDictationEnabled(saved));
      setDictationButton(showButton);
      if (typeof saved.language === 'string') setLanguage(saved.language);
      if (typeof saved.prompt === 'string') setPrompt(saved.prompt);
      }

      let catalog = { models: [], kinds: [], total: 0 };
      try {
        catalog = await loadDictationModels(projectDir, { live: false });
      } catch (e) {
        if (!cancelled) setCatalogError(e && e.message ? e.message : 'Could not load models');
      }
      if (cancelled) return;
      applyCatalog(catalog, saved);
      // With no connected provider there is nothing to fetch, and with no
      // project there is no query to make.
      const hasProviders = Array.isArray(catalog.providers) && catalog.providers.length > 0;
      setCatalogBusy(false);
      if (!projectDir || !hasProviders) return;
      setLiveBusy(true);
      try {
        const live = await loadDictationModels(projectDir);
        if (!cancelled) applyCatalog(live, saved, { onlyIfEmpty: true });
      } catch { /* the project rows already painted; live is a bonus */ } finally {
        if (!cancelled) setLiveBusy(false);
      }
    })();
    return () => { cancelled = true; };
  }, [projectDir]);

  // ---- Model bookmarks ----------------------------------------------------
  //
  // The dictation picker is the same picker the chat head uses, so it shows the
  // same two sections: pins (per project, in localStorage) and recents (one
  // server list per project). Sharing them is the point — a model pinned while
  // chatting is offered first when dictating, and the rows that cannot
  // transcribe are filtered out of the list the sections are resolved against,
  // so a chat recents entry never appears here.
  //
  // The helpers in chat/modelPicker.js take the chat state object as their first
  // argument because the chat head owns them; dictation only has to supply the
  // two fields they read, which is cheaper than a second implementation that
  // could drift from it.
  const bookmarkStateRef = useRef(null);
  const [pinned, setPinned] = useState(() => new Set());
  const [recent, setRecent] = useState([]);

  function bookmarkState() {
    const state = bookmarkStateRef.current || { props: { projectDir: '' }, recentModels: [] };
    bookmarkStateRef.current = state;
    state.props.projectDir = projectDir;
    return state;
  }

  useEffect(() => {
    let cancelled = false;
    // Fold any per-project pin lists an older build wrote onto the shared one
    // before reading it (see modelPicker.migrateProjectScopedBookmarks).
    migrateProjectScopedBookmarks();
    // A pin is a localStorage read, so it is there on the first paint; the
    // recents are a server read and arrive a moment later.
    setPinned(loadPinned());
    setRecent(loadRecent(bookmarkState()));
    loadRecentFromServer(bookmarkState()).then((ok) => {
      if (!cancelled && ok) { setRecent(loadRecent(bookmarkState())); setPinned(loadPinned()); }
    });
    return () => { cancelled = true; };
  }, [projectDir]);

  function onTogglePin(model) {
    togglePin(model.provider || '', model.id);
    setPinned(loadPinned());
  }

  // ---- Recorder lifecycle -------------------------------------------------
  const clearTimers = useCallback(() => {
    if (tickTimerRef.current) { clearInterval(tickTimerRef.current); tickTimerRef.current = null; }
    if (levelTimerRef.current) { clearInterval(levelTimerRef.current); levelTimerRef.current = null; }
    if (autoStopRef.current) { clearTimeout(autoStopRef.current); autoStopRef.current = null; }
  }, []);

  const releaseMic = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* already stopped */ }
      }
    }
    if (audioContextRef.current) {
      try { audioContextRef.current.close(); } catch { /* already closed */ }
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    levelBufferRef.current = null;
    setLevel(0);
  }, []);

  const stopRecording = useCallback(() => {
    clearTimers();
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* already stopped */ }
    }
    setRecording(false);
  }, [clearTimers]);

  // Unmount safety: a page change while recording must not leave the mic
  // indicator lit or the MediaStream alive.
  useEffect(() => () => {
    clearTimers();
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* already stopped */ }
    }
    const stream = streamRef.current;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) { try { track.stop(); } catch { /* already stopped */ } }
    }
  }, [clearTimers]);

  // A simple RMS meter. It is deliberately coarse — a 60ms sample redrawn 4x
  // a second is enough to tell "the mic is muted" from "the mic is live", and
  // it costs one getByteTimeDomainData call per interval.
  function startLevelMeter(stream, win) {
    try {
      const Ctor = win.AudioContext || win.webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      audioContextRef.current = ctx;
      analyserRef.current = analyser;
      levelBufferRef.current = new Uint8Array(analyser.fftSize);
      levelTimerRef.current = setInterval(() => {
        const node = analyserRef.current;
        const buffer = levelBufferRef.current;
        if (!node || !buffer) return;
        node.getByteTimeDomainData(buffer);
        let sum = 0;
        for (let i = 0; i < buffer.length; i++) {
          const v = (buffer[i] - 128) / 128;
          sum += v * v;
        }
        // sqrt(2) scales a full-scale sine's RMS to 1, so the bar reaches the
        // right edge on a loud but not clipped input.
        setLevel(Math.min(1, Math.sqrt(sum / buffer.length) * Math.SQRT2));
      }, 250);
    } catch { /* no meter on this device; recording still works */ }
  }

  async function startRecording() {
    say('', '', 'recorder');
    const win = typeof window !== 'undefined' ? window : null;
    if (!win || !recorderSupported(win)) {
      say('This browser cannot record audio.', 'error', 'recorder');
      return;
    }
    let stream;
    try {
      stream = await win.navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      say(e && e.name === 'NotAllowedError'
        ? 'Microphone permission was refused. Allow it in the browser, then tap again.'
        : 'Could not open the microphone: ' + ((e && e.message) || e), 'error', 'recorder');
      return;
    }
    streamRef.current = stream;
    const mime = pickRecorderMime(win.MediaRecorder, win);
    let recorder;
    try {
      recorder = mime ? new win.MediaRecorder(stream, { mimeType: mime }) : new win.MediaRecorder(stream);
    } catch {
      // A mis-set mimeType throws on some Safari builds; retry with the
      // browser's own default rather than failing the whole feature.
      try { recorder = new win.MediaRecorder(stream); } catch (e) {
        releaseMic();
        say('Could not start the recorder: ' + ((e && e.message) || e), 'error', 'recorder');
        return;
      }
    }
    chunksRef.current = [];
    recorder.ondataavailable = (event) => {
      if (event && event.data && event.data.size) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      const type = recorder.mimeType || mime || 'audio/webm';
      const blob = chunksRef.current.length
        ? new Blob(chunksRef.current, { type })
        : null;
      chunksRef.current = [];
      mediaRecorderRef.current = null;
      releaseMic();
      setRecording(false);
      if (blob && blob.size) {
        setRecordingBlob(blob);
        setRecordingMime(type);
        say('Recorded ' + formatDuration(Date.now() - startedAtRef.current) + '. Ready to transcribe.', 'success', 'recorder');
      } else {
        say('Nothing was captured — check that the microphone is not muted.', 'error', 'recorder');
      }
    };
    recorder.onerror = () => {
      releaseMic();
      setRecording(false);
      say('The recorder stopped unexpectedly.', 'error', 'recorder');
    };
    mediaRecorderRef.current = recorder;
    startedAtRef.current = Date.now();
    setRecordingBlob(null);
    setRecordingMime('');
    setElapsedMs(0);
    setRecording(true);
    recorder.start();
    tickTimerRef.current = setInterval(() => setElapsedMs(Date.now() - startedAtRef.current), 200);
    autoStopRef.current = setTimeout(() => stopRecording(), MAX_RECORDING_MS);
    startLevelMeter(stream, win);
  }

  // ---- Transcribe ---------------------------------------------------------
  async function runTranscription() {
    if (!modelId) {
      say('Pick a dictation model first.', 'error', 'recorder');
      return;
    }
    if (!recordingBlob) {
      say('Record something first.', 'error', 'recorder');
      return;
    }
    setBusy(true);
    setBusyKind('transcribe');
    say('Transcribing with ' + modelId + '…', 'busy', 'recorder');
    try {
      const audioBase64 = await blobToBase64(recordingBlob);
      const out = await transcribeAudio({
        projectDir,
        modelId,
        providerId,
        // The family the picker shows under "Sends as" — echoed so the request
        // is the shape the user was told it would be.
        kind: (selectedRow && selectedRow.kind) || '',
        audioBase64,
        mimeType: recordingMime || recordingBlob.type || 'audio/webm',
        filename: dictationFilename(recordingMime || recordingBlob.type, startedAtRef.current),
        language,
        prompt
      });
      setTranscript(out.text || '');
      setLastRun({
        model: out.model,
        kind: out.kind,
        bytes: out.bytes,
        durationMs: out.durationMs,
        usage: out.usage || null,
        costLabel: transcribeCost(out).label
      });
      say('Transcribed with ' + ((out.model && out.model.id) || modelId) + '.', 'success', 'recorder');
    } catch (e) {
      say((e && e.message) || 'Transcription failed', 'error', 'recorder');
    } finally {
      setBusy(false);
      setBusyKind('');
    }
  }

  // ---- Transcript actions -------------------------------------------------
  async function copyTranscript() {
    try {
      await navigator.clipboard.writeText(transcript);
      say('Transcript copied.', 'success', 'transcript');
    } catch {
      say('Could not copy — long-press the text instead.', 'error', 'transcript');
    }
  }

  // The chat Insert / Open write to: the project's most recent one. Read up
  // front so the page can name it before the tap (see the transcript hint).
  const [chatTarget, setChatTarget] = useState(null);
  async function latestChat(dir) {
    const listed = await fetchJson('/api/chats?projectDir=' + encodeURIComponent(dir) + '&limit=1');
    if (listed.status !== 200) throw new Error((listed.body && listed.body.error) || ('HTTP ' + listed.status));
    const chat = (listed.body && listed.body.chats && listed.body.chats[0]) || null;
    return chat ? { id: chat.id, title: chat.title || '' } : null;
  }
  useEffect(() => {
    if (!projectDir) { setChatTarget(null); return undefined; }
    let cancelled = false;
    latestChat(projectDir).then((c) => { if (!cancelled) setChatTarget(c); }, () => {});
    return () => { cancelled = true; };
  }, [projectDir]);

  // appendToLatestChat(open) — put the transcript into the latest chat's draft.
  //
  // Dictation is a *draft* input method: nothing is ever sent. `open` also
  // navigates to that chat, so the user lands on the filled composer.
  async function appendToLatestChat(open) {
    const dir = projectDir;
    if (!dir) {
      say('Open a project first, then this can hand the text to a chat.', 'error', 'transcript');
      return;
    }
    setBusy(true);
    setBusyKind('handoff');
    try {
      // The list picks the most recent chat; the draft body itself comes from
      // the single-chat record. List rows are summaries and carry only a
      // `draftSnippet` (a bounded head of the draft — see
      // src/chatdb.js#LIST_COLUMNS), so appending to that would silently
      // truncate the draft the user already had.
      // Re-read at tap time: a chat started in another tab is now the latest.
      const chat = await latestChat(dir);
      setChatTarget(chat);
      if (!chat) throw new Error('This project has no chat yet — start one in the Chats tab.');
      const record = await fetchJson('/api/chats/' + encodeURIComponent(chat.id) + '?projectDir=' + encodeURIComponent(dir));
      if (record.status !== 200 || !record.body || !record.body.chat) {
        throw new Error((record.body && record.body.error) || ('HTTP ' + record.status));
      }
      const previous = typeof record.body.chat.draft === 'string' ? record.body.chat.draft : '';
      const joined = previous.trim() ? previous.replace(/\s+$/, '') + '\n' + transcript : transcript;
      const patched = await fetchJson('/api/chats/' + encodeURIComponent(chat.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir: dir, draft: joined })
      });
      if (patched.status !== 200) throw new Error((patched.body && patched.body.error) || ('HTTP ' + patched.status));
      say('Draft filled in "' + (chat.title || chat.id) + '".', 'success', 'transcript');
      if (open) nav('chat/' + encodeURIComponent(chat.id) + '?projectDir=' + encodeURIComponent(dir));
    } catch (e) {
      say((e && e.message) || 'Could not reach the chat.', 'error', 'transcript');
    } finally {
      setBusy(false);
      setBusyKind('');
    }
  }

  // ---- Derived ------------------------------------------------------------
  // One list, no family filter: every row can be transcribed, and each row
  // carries the shape its own connection speaks.
  const pickerList = pickerModels(models);
  // The first rows the picker shows: the ones whose name or capability says they
  // transcribe, in that order (see recommendedModels in dictation.js).
  const recommendedIds = recommendedModels(models).map((m) => ({ id: m.id, provider: m.provider || '' }));
  const selection = modelId ? { providerId, modelId } : null;
  const actions = transcriptActions({ text: transcript, chatId: chatTarget && chatTarget.id, hasRecording: !!recordingBlob });
  // The note above the picker distinguishes the two sources it merges.
  const projectCount = models.filter((m) => m.source !== 'live').length;
  const hasLive = models.some((m) => m.source === 'live');
  const providers = Array.isArray(catalogProviders) ? catalogProviders : [];
  // What the page is waiting on, and what the catalog read-out says about it
  // (see catalogNote / busyPhase in dictation.js — both are decided from values
  // alone, so the two loading affordances cannot drift from the state they
  // describe: the note's spinner for a catalog read, and the spinner on the
  // control the user tapped for a transcription or a hand-off).
  const phase = busyPhase({
    catalogBusy,
    liveBusy,
    transcribing: busy && busyKind === 'transcribe',
    handoff: busy && busyKind === 'handoff'
  });
  const note = catalogNote({ catalogBusy, liveBusy, projectCount, hasLive });

  // refreshCatalog() — re-read both passes with the server's cache bypassed.
  // The live list is memoized for an hour, so without this a model added to a
  // provider account would not appear until the cache aged out.
  async function refreshCatalog() {
    if (liveBusy || catalogBusy) return;
    setLiveBusy(true);
    say('', '', 'model');
    try {
      const catalog = await loadDictationModels(projectDir, { refresh: true });
      applyCatalog(catalog, { modelId, providerId }, { onlyIfEmpty: false });
    } catch (e) {
      say((e && e.message) || 'Could not refresh the model list.', 'error', 'model');
    } finally {
      setLiveBusy(false);
    }
  }

  function onPickModel(next) {
    const nextModelId = next ? next.modelId : '';
    const nextProviderId = next ? next.providerId : '';
    // Recorded in the ref as well as in state: the catalog callbacks compare
    // against the ref, and a state update would not be visible to a response
    // that is already in flight — without this a slow live pass can overwrite
    // the model the user just picked.
    userPickRef.current = nextModelId;
    setModelId(nextModelId);
    setProviderId(nextProviderId);
    say('', '', 'model');
    // App-level, and best-effort: the composer microphone reads this same key
    // (see chat/MicButton.jsx), so a pick that is not written back is a pick the
    // next page load — and the mic button — never see.
    remember({ modelId: nextModelId, providerId: nextProviderId });
  }

  // Persisting the choice is best-effort: a failure to remember the model must
  // never look like a failure to record, so nothing here reports an error.
  //
  // The merge is optimistic *and* serialized. `dictation` is one app-store
  // record holding several fields (the model pair, `live`, the two per-run
  // hints), and every write sends the whole record because the endpoint merges
  // shallowly. Two changes made close together therefore used to race — both
  // read the same "before", and the slower response landed last carrying the
  // older field, so the first change appeared to be forgotten (most visibly the
  // model, which read as "it always defaults to the same"). The record and the
  // write chain live in a ref: both have to outlive a render, because a state
  // update happens between the two changes.
  const dictationWriteRef = useRef({ record: null, chain: Promise.resolve() });
  async function remember(patch) {
    const state = dictationWriteRef.current;
    state.record = Object.assign({}, state.record, patch);
    state.chain = state.chain.then(async () => {
      try {
        const app = await fetchJson('/api/settings');
        const stored = (app.status === 200 && app.body && app.body.app && app.body.app[APP_KEY]) || {};
        // Anything the server knows that this session does not is kept: another
        // tab may own a field this page never touched.
        const next = Object.assign({}, stored, state.record);
        state.record = next;
        await saveApp({ [APP_KEY]: next });
      } catch { /* the picker still works for this session */ }
    });
    return state.chain;
  }
  // onToggleLive(next) — the chat's live dictation, remembered next to the model
  // it applies to. The switch moves immediately (it is a preference, not a
  // network operation) and the write is best-effort like `onPickModel`'s.
  function onToggleLive(next) {
    setLive(next);
    remember({ live: next });
  }

  // onToggleDictationButton(next) — show or hide the microphone button in the
  // chat composer (`dictationButton` app key, separate from `dictation`).
  function onToggleDictationButton(next) {
    setDictationButton(next);
    saveApp({ [DICTATION_BUTTON_KEY]: next }).catch(() => {});
  }

  function onLanguageInput(e) {
    const val = e.target.value.slice(0, 20);
    setLanguage(val);
    remember({ language: val });
  }

  function onPromptInput(e) {
    const val = e.target.value.slice(0, 400);
    setPrompt(val);
    remember({ prompt: val });
  }


  const selectedRow = models.find((m) => m.id === modelId && (m.provider || '') === providerId) || null;
  // Why the selected model is on the list, when its name does not say. Shown
  // under the catalog note so a row like `openai/gpt-audio` is explained.
  const selectedBadge = selectedRow && selectedRow.source === 'live' ? modelBadge(selectedRow) : '';
  // The shape the transcription will actually use. It is read-only here: it
  // follows from the model's provider connection, and is shown so the user can
  // see what a given model will do rather than choose it.
  const effectiveKind = (selectedRow && selectedRow.kind) || '';

  // The project whose models these are, when it is worth naming (see scopeNote).
  const scope = scopeNote(project, projectDir);

  // The record button's own caption. Recording beats every other state, then
  // "stop is available" beats "transcribe".
  const recordLabel = recording ? 'Stop' : (recordingBlob ? 'Record again' : 'Record');
  const canTranscribe = !!recordingBlob && !!modelId && !busy && !recording;

  // The status line sits next to the control whose action it reports: a
  // recorder error printed at the foot of the page is off-screen on a phone.
  const statusLine = (place) => (statusAt === place
    ? h('p', {
      class: 'status dictation__status',
      'aria-live': 'polite',
      'data-state': statusState || undefined
    }, status)
    : null);

  return h('section', { class: 'dictation' },
    h('div', { class: 'view-head' },
      h('a', { href: '#/settings', class: 'view-back', 'aria-label': 'Back to settings' }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'Dictation')
    ),
    h('p', { class: 'hint hint--compact' },
      'Choose a speech-to-text model, then try a recording. Model and chat settings save automatically for the app.'),

    // ---- 1. Model ---------------------------------------------------------
    h('div', { class: 'group' },
      // The group title names the control, so the field under it does not
      // repeat the label. The note earns its place only when the page adopted a
      // project that is not the active one (cold start, installed PWA): the
      // models come from *that* project, and naming it is the difference
      // between "where did these come from" and a named source.
      h('div', { class: 'group__title' }, 'Dictation model',
        scope ? h('span', { class: 'group__title-note' }, scope) : null),
      h('div', { class: 'dictation__card dictation__model-card' },
        h('div', { class: 'dictation__fields' },
          h('div', { class: 'dictation__field' },
            h('div', { class: 'model-row' }, h(ModelPickerField, {
              models: pickerList,
              value: selection,
              onChange: onPickModel,
              onOpen: () => { /* the catalog is already loaded */ },
              placeholder: catalogBusy ? 'Loading models…' : (emptyHint(models, projectDir) || 'Pick a model'),
              ariaLabel: 'Pick dictation model',
              // The rows worth reaching first, in order of how much their name
              // says (see recommendedModels): a long live catalog is otherwise an
              // alphabetical wall in which `whisper-large-v3` sits wherever its id
              // happens to fall.
              recommended: recommendedIds,
              // Same bookmarks as the chat picker — see the note on bookmarkState.
              pinned,
              onTogglePin,
              recent,
              // The chat head's picker: its compact trigger and the same mobile
              // viewport modal (a dropdown would render in flow and cover the
              // transcript directly beneath it on a phone).
              variant: 'chat',
              refreshEmpty: 'No dictation models'
            }))
          ),
          // Read-only. The shape a transcription will use is not a user choice:
          // it follows from the model's provider connection (Gemini speaks
          // generateContent, every other provider speaks the OpenAI multipart
          // form), and the two are not interchangeable. Showing it means the
          // user can see what a given model will do; letting them set it only
          // offered a way to break it. With no model picked there is nothing to
          // report: the picker's placeholder already says what to do first.
          selectedRow && effectiveKind
            ? h('div', { class: 'dictation__field dictation__field--route' },
              h('span', { class: 'label' }, 'Sends as'),
              h('span', {
                class: 'dictation__kind-readout',
                title: kindLabel(kinds, effectiveKind) || effectiveKind
              }, kindShortLabel(effectiveKind))
            )
            : null
        ),
        // Where the rows came from, and the one action that can add more. The
        // live catalogs are memoized server-side for an hour, so a provider that
        // just gained a model needs this tap to show up.
        h('div', { class: 'dictation__catalog-note' },
          // The spinner and the sentence are one fact: a read that has not
          // answered yet is *loading*, not "no models". `aria-busy` carries the
          // same thing to a screen reader, which never sees the animation.
          h('span', {
            class: 'hint hint--compact dictation__catalog-line',
            'aria-busy': note.loading ? 'true' : undefined
          },
            note.loading
              ? h('span', { class: 'dictation__spinner', 'aria-hidden': 'true' })
              : null,
            note.text),
          projectDir && providers.length
            ? h('button', {
              class: 'dictation__refresh',
              type: 'button',
              disabled: liveBusy || catalogBusy,
              onClick: refreshCatalog,
              'aria-label': 'Refresh the model list from the provider'
            }, liveBusy ? 'Refreshing…' : 'Refresh')
            : null
        ),
        selectedBadge
          ? h('p', { class: 'hint hint--compact dictation__selected-badge' }, selectedBadge)
          : null,
        catalogError
          ? h('p', { class: 'hint hint--compact dictation__error' }, 'Could not read the model list: ' + catalogError)
          : null,
        // A provider that could not answer is reported per-provider, by the
        // name Settings → Providers uses: one unreachable or badly-keyed
        // connection must not look like "no models".
        liveFailures.length
          ? h('div', { class: 'dictation__failures' },
            liveFailures.map((f) => h('p', {
              key: f.provider,
              class: 'hint hint--compact dictation__error'
            }, 'No models from ' + providerName(f.provider) + ' — ' + f.error))
          )
          : null,
        !catalogBusy && !liveBusy && !models.length
          ? h('p', { class: 'hint hint--compact' }, providers.length
            ? 'Your providers returned no usable models. Check the connection, then tap Refresh.'
            : 'Connect a provider or add a speech-to-text model to this project to get started.')
          : null,
        !catalogBusy && !liveBusy && (!models.length || liveFailures.length || catalogError)
          ? h('a', { class: 'btn dictation__provider-link', href: '#/settings/providers' }, 'Manage providers')
          : null,
        statusLine('model')
      )
    ),

    // ---- 2. Options -------------------------------------------------------
    h('div', { class: 'group' },
    h('div', { class: 'group__title' }, 'Options'),
    h('ul', { class: 'dictation__options' },
      h('li', null,
      h('label', { class: 'dictation__option-row', for: 'dictation-button' },
        h('span', { class: 'dictation__option-body' },
        h('span', { class: 'dictation__option-title' }, 'Composer microphone'),
        h('span', { class: 'dictation__option-note', id: 'dictation-button-note' },
          'Show the microphone button in the chat composer.')
        ),
        h('span', { class: 'switch' },
        h('input', {
          id: 'dictation-button',
          type: 'checkbox',
          checked: dictationButton,
          'aria-describedby': 'dictation-button-note',
          onChange: (e) => onToggleDictationButton(!!(e.target && e.target.checked))
        }),
        h('span', { class: 'switch__track', 'aria-hidden': 'true' },
          h('span', { class: 'switch__thumb' })
        )
        )
      )
      ),
      h('li', null,
      h('label', { class: 'dictation__option-row', for: 'dictation-live' },
        h('span', { class: 'dictation__option-body' },
        h('span', { class: 'dictation__option-title' }, 'Live transcription'),
        h('span', { class: 'dictation__option-note', id: 'dictation-live-note' },
          'Fill the chat draft as you speak. Turn off to transcribe after you stop.')
        ),
        h('span', { class: 'switch' },
        h('input', {
          id: 'dictation-live',
          type: 'checkbox',
          checked: live,
          'aria-describedby': 'dictation-live-note',
          onChange: (e) => onToggleLive(!!(e.target && e.target.checked))
        }),
        h('span', { class: 'switch__track', 'aria-hidden': 'true' },
          h('span', { class: 'switch__thumb' })
        )
        )
      )
      ),
      h('li', null,
      h('div', { class: 'dictation__option-row dictation__option-row--field' },
        h('label', { class: 'dictation__option-title', for: 'dictation-language' },
        'Language', h('span', { class: 'dictation__optional' }, 'Optional')),
        h('input', {
        class: 'input dictation__option-input',
        id: 'dictation-language', type: 'text',
        placeholder: 'Auto-detect',
        value: language,
        maxLength: 20,
        autoCapitalize: 'none',
        spellCheck: false,
        'aria-describedby': 'dictation-language-note',
        onInput: onLanguageInput
        }),
        h('span', { class: 'dictation__option-note', id: 'dictation-language-note' },
        'Leave blank to detect, or enter a language code: en, fr, de, en-US.')
      )
      ),
      h('li', null,
      h('div', { class: 'dictation__option-row dictation__option-row--field' },
        h('label', { class: 'dictation__option-title', for: 'dictation-prompt' },
        'Vocabulary hint', h('span', { class: 'dictation__optional' }, 'Optional')),
        h('textarea', {
        class: 'input dictation__option-input',
        id: 'dictation-prompt',
        rows: 2,
        placeholder: 'mouaif, MediaRecorder, SSE…',
        value: prompt,
        maxLength: 400,
        'aria-describedby': 'dictation-prompt-note',
        onInput: onPromptInput
        }),
        h('span', { class: 'dictation__option-note', id: 'dictation-prompt-note' },
        'Names or technical terms to recognize. Saved for both chat and test recordings.')
      )
      )
    )
    ),

    // ---- 3. Test ----------------------------------------------------------
    h('div', { class: 'group' },
    // The settings above decide what a take *does*, so they are answered
    // before the microphone is opened: a phone user picks a model once and
    // records many times.
    h('div', { class: 'group__title' }, 'Test'),
    h('p', { class: 'dictation__section-note' },
      'Record, stop, then transcribe. Nothing reaches a chat unless you tap Insert or Open below.'),
      h('div', { class: 'dictation__card dictation__card--recorder' },
        h('div', { class: 'dictation__clock' },
          h('span', { class: 'dictation__time', 'aria-live': 'polite' }, formatDuration(elapsedMs)),
          h('span', { class: 'dictation__limit' }, 'max ' + formatDuration(MAX_RECORDING_MS))
        ),
        h('div', { class: 'dictation__meter', role: 'meter', 'aria-label': 'Input level', 'aria-valuenow': Math.round(level * 100), 'aria-valuemin': 0, 'aria-valuemax': 100 },
          h('span', { class: 'dictation__meter-fill', style: { width: Math.round((recording ? level : 0) * 100) + '%' } })
        ),
        h('button', {
          class: 'dictation__record' + (recording ? ' is-recording' : (recordingBlob ? ' is-secondary' : '')),
          type: 'button',
          disabled: !supported || busy,
          onClick: recording ? stopRecording : startRecording,
          // The one wait this button can be in is the hand-off (filling a
          // chat's draft): a spinner on the control that was *not* tapped
          // would point at the wrong one.
          'aria-busy': phase === 'handoff' ? 'true' : undefined,
          'aria-label': recording ? 'Stop recording' : (phase === 'handoff' ? 'Working…' : recordLabel)
        },
          phase === 'handoff'
            ? h('span', { class: 'dictation__spinner', 'aria-hidden': 'true' })
            : h('span', { class: 'dictation__record-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'dictation__record-label' }, phase === 'handoff' ? 'Working…' : recordLabel)
        ),
        // The transcribe action only exists while there is a recording: a
        // permanently disabled button would suggest the feature is broken.
        recordingBlob && !recording
          ? h('div', { class: 'dictation__recorder-actions' },
            h('span', { class: 'dictation__ready' }, 'Recording ready'),
            h('button', {
              class: 'dictation__transcribe',
              type: 'button',
              disabled: !canTranscribe,
              onClick: runTranscription,
              'aria-busy': phase === 'transcribe' ? 'true' : undefined,
              'aria-label': 'Transcribe the recording'
            },
              phase === 'transcribe'
                ? h('span', { class: 'dictation__spinner', 'aria-hidden': 'true' })
                : null,
              phase === 'transcribe' ? 'Transcribing…' : 'Transcribe')
          )
          : null,
        !supported
          ? h('p', { class: 'hint hint--compact' }, 'This browser cannot record audio. Dictation needs a browser with MediaRecorder and microphone access.')
          : null,
        statusLine('recorder')
      )
    ),

    // ---- 4. Transcript ----------------------------------------------------
    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Transcript'),
      // The transcript is the region both waits rewrite: a transcription
      // replaces the text and a hand-off reads it out to a chat.
      h('div', {
        class: 'dictation__transcript',
        'aria-busy': (phase === 'transcribe' || phase === 'handoff') ? 'true' : undefined
      },
        h('textarea', {
          class: 'input dictation__textarea',
          rows: 6,
          placeholder: 'The transcript appears here and stays editable.',
          value: transcript,
          'aria-label': 'Transcript',
          onInput: (e) => setTranscript(e.target.value)
        }),
        h('div', { class: 'dictation__actions' },
          actions.map((action) => h('button', {
            key: action.id,
            class: 'btn' + (action.id === 'open' ? ' btn--primary' : '') + (action.id === 'clear' ? ' btn--ghost' : ''),
            type: 'button',
            disabled: action.disabled || busy,
            onClick: () => {
              if (action.id === 'copy') return copyTranscript();
              if (action.id === 'clear') { setTranscript(''); say(''); return undefined; }
              return appendToLatestChat(action.id === 'open');
            }
          }, action.label))
        ),
        // Name the chat Insert and Open write to *before* the tap: it is the
        // project's most recent chat, which is not always the one in mind.
        projectDir
          ? h('p', { class: 'hint hint--compact dictation__target' }, chatTarget
            ? 'Insert and Open add to the draft of “' + (chatTarget.title || 'Untitled chat') + '”, the latest chat.'
            : 'This project has no chat yet — start one in the Chats tab to hand text to it.')
          : null
      ),
      // What the last run produced *and* what it cost, in one line; the token
      // footprint rides along in the tooltip when the provider reported one.
      lastRun
        ? h('p', {
          class: 'hint hint--compact dictation__last-run',
          title: lastRunTitle(lastRun)
        }, lastRunLine(lastRun))
        : null,
      statusLine('transcript')
    )
  );
}

// emptyHint(models) — the *placeholder* text on the model trigger when there is
// nothing to pick. Kept out of the render body so the two distinct reasons (no
// models at all, catalog still loading) each get a sentence instead of a
// generic "none". A non-empty list means the placeholder is the plain
// "Pick a model" prompt, which the caller supplies.
function emptyHint(models, projectDir) {
  if (models && models.length) return '';
  return projectDir ? 'No models in this project' : 'No project open';
}

// scopeNote(project, projectDir) — the note next to the group title. The models
// come from the project whose catalog was read, so the note only has something
// to say when that is *not* the active project — the page adopts the first
// registered one on a cold start or a PWA launch — or when there is no project
// at all. A "this project" that restates the obvious was the third label on one
// control.
function scopeNote(project, projectDir) {
  if (!projectDir) return 'no project';
  const active = (activeProject.value && activeProject.value.dir) || '';
  if (active && active === projectDir) return '';
  return (project && project.name) || '';
}

// providerName(id) — what Settings → Providers calls this connection. A failure
// that says "openai-compatible" names a key in the app store; a failure that
// says "OpenAI compatible" names the row the user has to go and fix.
function providerName(id) {
  const connection = appProviders().find((p) => p && p.id === id);
  if (connection && connection.name) return connection.name;
  const def = providerDef(connection ? connectionType(connection) : id);
  return (def && def.label) || id;
}

// lastRunTitle(run) — the tooltip on the run line. The visible line stays one
// line on a 360px phone, so the token footprint (when the provider reported
// one) lives here rather than pushing the cost off the screen. The provider
// report is normalized server-side to prompt/completion tokens, where `prompt`
// is the audio the request carried.
function lastRunTitle(run) {
  const usage = run && run.usage;
  if (!usage) return 'The provider reported no token counts for this run';
  const parts = [];
  if (usage.promptTokens) parts.push('input ' + usage.promptTokens + ' tok');
  if (usage.completionTokens) parts.push('output ' + usage.completionTokens + ' tok');
  return parts.length ? 'Provider usage: ' + parts.join(', ') : 'The provider reported no token counts for this run';
}
