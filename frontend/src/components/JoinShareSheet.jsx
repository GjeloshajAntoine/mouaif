// mouaif web — join a share by scanning its code (docs/features/share-project.md)
//
// One sheet, three steps, in this order:
//
//   1. **Scan** — the rear camera reads the QR code the other mouaif shows,
//      and jsQR (imported dynamically, so it is a chunk of its own) pulls the
//      nine-digit number out of it.
//   2. **Review** — the number names an *existing* incoming offer
//      (`POST /api/share/join` → `{ shareId, code }`). Nothing is added yet:
//      the sheet shows which project it is, where it lives, which machine
//      offers it and what the share allows, and the user taps Add.
//   3. **Add** — the offer is accepted with the code the join returned
//      (`POST /api/share/shares/<id>/accept`), and the caller is told so it can
//      refresh the list and go to the project.
//
// Typing the number is the *fallback*, and it only appears after a real
// failure: no camera, a refused or blocked permission, an insecure address, a
// reader that will not load, a camera that never finds a code, or a number
// the server refused. Until then it is not on screen, so typing is never
// offered as an equal to pointing the camera at a code.
import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useModal } from '../hooks/useModal.js';
import { loadShareState, shareState, shareJoin, shareApi } from '../api.js';
import { formatInviteNumber, normalizeInviteNumber, numberFromScan, accessLabel } from '../qrShare.js';

// How long the camera may look before the number field is offered: long enough
// to frame a code on another screen, short enough not to strand anyone whose
// camera cannot see it.
const SLOW_AFTER_MS = 15000;
// jsQR is linear in pixels; one pass every 100 ms reads a code while it is
// still being held steady, without spending the whole frame budget on it.
const SCAN_EVERY_MS = 100;
// The longest edge of the frame handed to jsQR. 1280×720 would be 3.7 MB of
// pixels per pass; 640 still reads a code held up to a screen.
const SCAN_MAX_EDGE = 640;

function cameraErrorMessage(err) {
  const name = (err && err.name) || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'The camera is blocked. Allow camera access for this site, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device.';
  if (name === 'NotReadableError') return 'The camera is in use by another app right now.';
  return (err && err.message) || 'The camera could not be started.';
}

// InviteNumberField — the nine-digit fallback. Shares keep the raw digits; the
// field shows them in threes so they can be read off a screen and typed.
export function InviteNumberField({ value, onValue, disabled, id = 'join-number', label = 'The nine-digit number', hint }) {
  const digits = normalizeInviteNumber(value);
  return h('div', { class: 'join__field' },
    h('label', { class: 'join__label', for: id }, label),
    h('input', {
      id, class: 'input join__input', type: 'text', inputmode: 'numeric',
      autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false',
      maxLength: 11, placeholder: '123 456 789', disabled,
      value: value ? formatInviteNumber(value) : '',
      onInput: (e) => onValue(String(e.currentTarget.value).replace(/[^0-9]/g, '').slice(0, 9))
    }),
    h('p', { class: 'join__meta', 'aria-live': 'polite' },
      hint || (digits ? (digits.length === 9 ? 'Ready' : digits.length + ' of 9 digits') : 'Shown under the QR code on the other mouaif')));
}

function pendingOffer(offer) {
  return (shareState.value.incoming || []).find((s) =>
    offer?.shareId && s.id === offer.shareId && s.status === 'pending' && s.projectDir &&
    (s.access === 'files' || s.access === 'full'));
}

// A lookup consumes the number. Refresh missing details by ID, never by
// replaying the number or guessing an access level.
export function ReviewCard({ offer, disabled, error, onAccept, onCancel, onRefresh }) {
  const incoming = pendingOffer(offer);
  if (!incoming) return h('div', { class: 'join__review' },
    h('p', { class: 'join__error', role: 'alert' }, 'Could not verify the project and its access. Refresh before adding it.'),
    h('div', { class: 'join__actions' },
      h('button', { type: 'button', class: 'btn btn--primary join__btn', disabled, onClick: onRefresh }, 'Refresh details'),
      h('button', { type: 'button', class: 'btn join__btn', disabled, onClick: onCancel }, 'Not now')));
  const name = incoming.projectName || String(incoming.projectDir || '').split(/[\\/]/).filter(Boolean).pop() || 'this project';
  return h('div', { class: 'join__review' },
    h('p', { class: 'join__review-lead' }, 'Add this project?'),
    h('p', { class: 'join__review-name' }, name),
    h('p', { class: 'join__review-path' }, incoming.projectDir || ''),
    h('ul', { class: 'join__review-facts' },
      h('li', null,
        h('span', { class: 'join__dot', 'data-online': incoming.online ? '1' : '0', 'aria-hidden': 'true' }),
        ' from ' + (incoming.machine || 'another mouaif')),
      h('li', null, ' allows ' + accessLabel(incoming.access)),
      h('li', null, incoming.online ? ' reachable now' : ' offline right now: it connects on its own later')),
    h('p', { class: 'join__review-note' },
      'The project runs on the machine that has the folder. Its chats and files stay there; the models come from this mouaif.'),
    incoming.needsCode === false ? h('p', { class: 'join__review-note' }, 'These two mouaifs already trust each other.') : null,
    error ? h('p', { class: 'join__error', role: 'alert' }, error) : null,
    h('div', { class: 'join__actions' },
      h('button', { class: 'btn btn--primary join__btn', type: 'button', disabled: disabled || !incoming.online, onClick: onAccept },
        disabled ? 'Adding…' : 'Add project'),
      h('button', { class: 'btn join__btn', type: 'button', disabled, onClick: onCancel }, 'Not now')));
}

export function JoinShareSheet({ onClose, onAdded, initialNumber = '' }) {
  const sheetRef = useModal({ onClose });
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const stopRef = useRef(() => {});
  const foundRef = useRef(false);
  const lastScanRef = useRef(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const addedRef = useRef(onAdded);
  addedRef.current = onAdded;
  // 'starting' → 'scanning' → ('review' | 'failed'); 'failed' also carries a
  // join error, and both of those show the number field.
  const [phase, setPhase] = useState('starting');
  const [error, setError] = useState('');
  const [slow, setSlow] = useState(false);
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState('');
  const [joinError, setJoinError] = useState('');
  const [offer, setOffer] = useState(null);
  const [attempt, setAttempt] = useState(0);

  // Look the number up; on success go to the review.
  // On failure the number stays in the field with the server's own wording.
  function join(rawNumber) {
    const digits = normalizeInviteNumber(rawNumber);
    if (digits.length !== 9) { setJoinError('Type the nine digits shown on the other mouaif.'); return; }
    foundRef.current = true;
    stopRef.current();
    setNumber(digits);
    setBusy('Looking up the code…');
    setJoinError('');
    Promise.resolve()
      .then(() => shareJoin(digits))
      .then(async (out) => {
        await loadShareState();
        setOffer({ shareId: out.shareId, code: out.code, number: digits });
        setBusy('');
        setPhase('review');
      })
      .catch((err) => {
        setBusy('');
        setPhase('failed');
        setError('');
        setJoinError((err && err.message) || 'That number could not be used.');
      });
  }

  const joinRef = useRef(join);
  joinRef.current = join;

  // A number typed on the page before the sheet opened skips the camera: the
  // sheet joins it straight away and lands on the review step.
  useEffect(() => {
    let alive = true;
    let slowTimer = 0;
    let stream = null;
    // The decoder, bound by `start()` once its chunk is in.
    let decode = null;
    if (initialNumber && attempt === 0) {
      setPhase('failed');
      joinRef.current(initialNumber);
      stopRef.current = () => {};
      return () => { alive = false; clearTimeout(slowTimer); };
    }

    function stop() {
      clearTimeout(slowTimer);
      lastScanRef.current = 0;
      if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* gone */ } }
      stream = null;
    }
    stopRef.current = stop;

    function fail(message) {
      if (!alive) return;
      stop();
      setPhase('failed');
      setError(message);
    }

    async function start() {
      foundRef.current = false;
      setPhase('starting');
      setError('');
      setSlow(false);
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        fail('This browser cannot use the camera. Type the number instead.');
        return;
      }
      // getUserMedia is refused on a plain `http://` address other than
      // localhost; naming that is kinder than a generic failure.
      if (typeof window !== 'undefined' && window.isSecureContext === false) {
        fail('The camera needs a secure address: https, or localhost on the computer running mouaif.');
        return;
      }
      try {
        const mod = await import('jsqr');
        const jsQR = mod.default || mod;
        decode = (pixels, w, hgt) => jsQR(pixels, w, hgt, { inversionAttempts: 'attemptBoth' });
      } catch {
        fail('The QR reader could not load. Type the number instead.');
        return;
      }
      if (!alive) return;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
        });
      } catch (err) {
        fail(cameraErrorMessage(err));
        return;
      }
      if (!alive) { stop(); return; }
      const video = videoRef.current;
      if (!video) { fail('The camera view could not open.'); return; }
      video.srcObject = stream;
      try { await video.play(); } catch { /* autoplay may be refused; frames still arrive */ }
      if (!alive) return;
      setPhase('scanning');
      slowTimer = setTimeout(() => { if (alive && !foundRef.current) setSlow(true); }, SLOW_AFTER_MS);
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick);
      else setPhase('failed');
    }

    function tick() {
      if (!alive || !stream || foundRef.current) return;
      requestAnimationFrame(tick);
      const now = Date.now();
      if (now - lastScanRef.current < SCAN_EVERY_MS) return;
      lastScanRef.current = now;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || !video.videoWidth || !video.videoHeight) return;
      const scale = Math.min(1, SCAN_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.max(1, Math.round(video.videoWidth * scale));
      const hgt = Math.max(1, Math.round(video.videoHeight * scale));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== hgt) canvas.height = hgt;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) { fail('The camera frame could not be read. Type the number instead.'); return; }
      ctx.drawImage(video, 0, 0, w, hgt);
      let pixels = null;
      try { pixels = ctx.getImageData(0, 0, w, hgt); } catch { return; }
      const found = decode ? decode(pixels.data, w, hgt) : null;
      const scanned = found && numberFromScan(found.data);
      if (!scanned) return;
      joinRef.current(scanned);
    }

    start();
    return () => {
      alive = false;
      clearTimeout(slowTimer);
      stop();
      if (stopRef.current === stop) stopRef.current = () => {};
    };
  }, [attempt, initialNumber]);

  function acceptOffer() {
    if (busy || !pendingOffer(offer)?.online) return;
    setBusy('Adding…');
    setJoinError('');
    Promise.resolve()
      .then(() => shareApi('POST', '/api/share/shares/' + encodeURIComponent(offer.shareId) + '/accept',
        offer.code ? { code: offer.code } : {}))
      .then(async () => {
        await loadShareState();
        setBusy('');
        if (addedRef.current) addedRef.current();
      })
      .catch((err) => {
        setBusy('');
        setJoinError((err && err.message) || 'The project could not be added.');
      });
  }

  function submitNumber(e) {
    if (e) e.preventDefault();
    join(number);
  }

  const manual = phase === 'failed';
  const showManual = manual || (phase === 'scanning' && slow) || !!joinError;
  const reviewing = phase === 'review' && !!offer;

  const stage = h('div', { class: 'join__stage', 'data-phase': phase },
    h('video', { ref: videoRef, class: 'join__video', playsInline: true, muted: true, 'aria-hidden': 'true' }),
    h('canvas', { ref: canvasRef, class: 'join__canvas', 'aria-hidden': 'true' }),
    phase === 'scanning' ? h('div', { class: 'join__frame', 'aria-hidden': 'true' }) : null,
    phase === 'starting' ? h('p', { class: 'join__stage-note', role: 'status' }, 'Starting the camera…') : null,
    phase === 'failed' && !busy ? h('p', { class: 'join__stage-note', role: 'status' }, 'Camera off') : null,
    busy ? h('p', { class: 'join__stage-note join__stage-note--busy', role: 'status' }, busy) : null);

  const notes = [];
  if (manual && error) notes.push(h('p', { key: 'cam', class: 'join__error', role: 'alert' }, error));
  if (manual && !error && !joinError) {
    notes.push(h('p', { key: 'noread', class: 'join__hint' },
      'The camera did not read a code. Type the number shown under the code on the other mouaif.'));
  }
  if (!manual && slow && phase === 'scanning') {
    notes.push(h('p', { key: 'slow', class: 'join__hint' },
      'Still looking. Hold the code flat, closer, and out of glare, or type the number below.'));
  }
  if (joinError) notes.push(h('p', { key: 'join', class: 'join__error', role: 'alert' }, joinError));

  // The fallback, and only after the camera or the number failed.
  const manualForm = showManual ? h('form', { class: 'join__manual', onSubmit: submitNumber },
    h(InviteNumberField, { value: number, onValue: (v) => { setNumber(v); setJoinError(''); }, disabled: !!busy }),
    h('button', {
      class: 'btn btn--primary join__btn', type: 'submit',
      disabled: !!busy || normalizeInviteNumber(number).length !== 9
    }, busy ? 'Looking up…' : 'Use this number'),
    !manual ? null : h('button', {
      class: 'btn join__btn', type: 'button', disabled: !!busy,
      onClick: () => { setJoinError(''); setError(''); setSlow(false); setAttempt((n) => n + 1); }
    }, 'Scan with the camera instead'),
    h('p', { class: 'join__foot' }, 'A code expires 15 minutes after it is shown, and works once.')) : null;

  const review = reviewing ? h(ReviewCard, {
    offer, disabled: !!busy, error: joinError,
    onAccept: acceptOffer,
    onRefresh: async () => {
      setBusy('Refreshing details…');
      setJoinError('');
      try { await loadShareState(); } finally { setBusy(''); }
    },
    onCancel: () => closeRef.current()
  }) : null;

  const scan = reviewing ? null : h('div', { class: 'join__scan' },
    h('p', { class: 'join__lead' },
      'Point the camera at the QR code on the other mouaif: its project card ⋯ menu → Share project.'),
    stage,
    notes,
    manualForm,
    manualForm ? null : h('p', { class: 'join__foot' }, 'A code expires 15 minutes after it is shown, and works once.'));

  return h('div', {
    class: 'join__overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'join-title',
    onClick: (ev) => { if (ev.target === ev.currentTarget) closeRef.current(); }
  },
    h('section', { class: 'join__sheet', ref: sheetRef },
      h('div', { class: 'join__head' },
        h('div', null,
          h('h2', { class: 'join__title', id: 'join-title' }, reviewing ? 'Review' : 'Scan code'),
          h('p', { class: 'join__sub' }, 'Add a project another mouaif shares')),
        h('button', { class: 'join__close', type: 'button', 'aria-label': 'Close', onClick: () => closeRef.current() }, '×')),
      review,
      scan));
}
