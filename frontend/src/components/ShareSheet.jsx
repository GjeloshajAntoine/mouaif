// mouaif web — Share project sheet (docs/features/share-project.md)
//
// Opened from a project card's ⋯ menu on the mouaif that has the folder.
// QR first: opening the sheet asks for an invite and shows it as a QR code
// with its nine-digit number, so the other mouaif adds the project by pointing
// its camera at this screen.
//
// The invite is bound to its access level, so changing the level withdraws the
// code on screen and asks for a new one; closing the sheet withdraws it too, so
// a number stops working the moment it leaves the screen. "New code" replaces
// it the same way (a used code is already gone server-side).
//
// Below that: the project's existing shares (state, access, Stop sharing).
// Sharing by address is always offered, collapsed under the code: an invite
// can be made even when the other mouaif is a server it will never reach (local
// discovery stays on the LAN), so a failed invite is not the signal to show it.
import { h } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { shareState, loadShareState, shareApi, shareInvite, shareCancelInvite } from '../api.js';
import { subscribeChanges } from '../liveEvents.js';
import { useModal } from '../hooks/useModal.js';
import { QrCode } from './QrCode.jsx';
import {
  formatInviteNumber, inviteCountdown, invitePayload, accessHint
} from '../qrShare.js';

const ACCESS = ['files', 'full'].map((value) => ({
  value,
  label: value === 'full' ? 'Files and shell' : 'Files only',
  hint: accessHint(value)
}));

// A one-second clock while a code is on screen, so its countdown stays true.
// Cleaned up with the sheet (and stopped while a request is in flight).
function useNow(active) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function AccessChoice({ name, value, onChange, disabled }) {
  return h('div', { class: 'share-sheet__access', role: 'radiogroup', 'aria-label': 'What the share allows' },
    ACCESS.map((opt) => h('label', { key: opt.value, class: 'share-sheet__access-opt' + (value === opt.value ? ' is-on' : '') },
      h('input', {
        type: 'radio', name, value: opt.value, checked: value === opt.value, disabled,
        onChange: () => onChange(opt.value)
      }),
      h('span', { class: 'share-sheet__access-text' },
        h('span', { class: 'share-sheet__access-label' }, opt.label),
        h('span', { class: 'share-sheet__access-hint' }, opt.hint))
    )));
}

// CurrentInvite — the QR code, its number, and how long it lasts.
export function CurrentInvite({ invite, now, busy, onNew, onCancel }) {
  const fresh = invite.expiresAt > now;
  const left = fresh ? inviteCountdown(invite.expiresAt, now) : '';
  return h('div', { class: 'share-invite', 'data-expired': fresh ? '0' : '1' },
    h('p', { class: 'share-invite__lead' },
      'On the other mouaif: ', h('strong', null, '+ Add project → Join shared project'), ', then ', h('strong', null, 'Scan a code'), '.'),
      h(QrCode, { value: invitePayload(invite.number), label: 'Invite code ' + formatInviteNumber(invite.number) }),
    h('p', { class: 'share-invite__number', 'aria-label': 'Number ' + String(invite.number).split('').join(' ') },
      formatInviteNumber(invite.number)),
    h('p', { class: 'share-invite__meta', 'data-expired': fresh ? '0' : '1', 'aria-live': 'polite' },
      fresh ? 'Code expires in ' + left : 'This code expired'),
    fresh ? h('p', { class: 'share-invite__note' }, 'No camera there? Type the number instead.') : null,
    h('div', { class: 'share-invite__actions' },
      h('button', { class: 'btn share-invite__btn', type: 'button', disabled: busy, onClick: onNew }, 'New code'),
      h('button', { class: 'btn share-invite__btn', type: 'button', disabled: busy, onClick: onCancel }, 'Stop showing')));
}

function ShareRow({ share, pairing, onPairing, onChanged, onError }) {
  const [busy, setBusy] = useState(false);
  const peer = share.peer || {};
  const where = peer.machine ? peer.machine + ' · ' + peer.address : peer.address;
  const needsCode = share.status === 'pending' && !peer.paired && peer.address !== 'WebRTC';
  const now = useNow(needsCode && !!pairing);
  const showCode = pairing && pairing.expiresAt > now &&
    (peer.codeExpires === undefined || pairing.expiresAt === peer.codeExpires);
  async function run(fn) {
    setBusy(true);
    try { await fn(); await onChanged(); }
    catch (e) { onError(e.message); }
    setBusy(false);
  }
  return h('li', { class: 'share-sheet__row' },
    h('div', { class: 'share-sheet__row-head' },
      h('span', { class: 'share-sheet__dot', 'data-online': peer.online ? '1' : '0', 'aria-hidden': 'true' }),
      h('span', { class: 'share-sheet__where' }, where || 'another mouaif'),
      h('span', { class: 'share-sheet__state' }, share.status === 'active' ? 'Added' : 'Waiting to be added')),
    !peer.online ? h('p', { class: 'share-sheet__note' }, 'Not connected right now. It reconnects on its own.') : null,
    needsCode ? h('div', { class: 'share-sheet__code' },
      showCode ? h('p', { class: 'share-sheet__code-lead' }, 'Enter this pairing code under Join shared project on the other mouaif:') : null,
      showCode ? h('p', { class: 'share-sheet__code-value', role: 'status' }, pairing.code) : null,
      showCode ? h('p', { class: 'share-sheet__code-meta' }, 'Expires in ' + inviteCountdown(pairing.expiresAt, now)) : null,
      h('button', {
        class: 'btn share-sheet__btn', type: 'button', disabled: busy,
        onClick: () => run(async () => {
          const { code } = await shareApi('POST', '/api/share/shares/' + share.id + '/code');
          onPairing(share, code);
        })
      }, 'New pairing code')) : null,
    h(AccessChoice, {
      name: 'share-access-' + share.id, value: share.access, disabled: busy,
      onChange: (access) => run(() => shareApi('PATCH', '/api/share/shares/' + share.id, { access }))
    }),
    h('button', {
      class: 'btn btn--danger share-sheet__btn share-sheet__stop', type: 'button', disabled: busy,
      onClick: () => run(() => shareApi('DELETE', '/api/share/shares/' + share.id))
    }, 'Stop sharing'));
}

// AddressShare — share with a mouaif that is reachable at an address, such as a
// public server outside this network. Collapsed, so the code stays first.
function AddressShare({ projectDir, access, disabled, onError, onShared }) {
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const addresses = (shareState.value.addresses || []);
  async function submit(e) {
    e.preventDefault();
    if (!address.trim()) { onError('Enter the address of the other mouaif.'); return; }
    setBusy(true);
    try {
      const out = await shareApi('POST', '/api/share/shares', { address: address.trim(), projectDir, access });
      setAddress('');
      await onShared(out.share, out.code);
    } catch (err) { onError(err.message); }
    setBusy(false);
  }
  return h('details', { class: 'share-sheet__fallback' },
    h('summary', null, 'Share by address instead'),
    h('form', { class: 'share-sheet__form', onSubmit: submit },
      h('label', { class: 'share-sheet__label', for: 'share-address' }, 'Address of the other mouaif'),
      h('input', {
        id: 'share-address', class: 'input share-sheet__input', type: 'text', inputmode: 'url',
        placeholder: 'mouaif.example.com or 192.168.1.20:5732', value: address,
        list: 'share-addresses', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false',
        disabled: disabled || busy, onInput: (e) => setAddress(e.currentTarget.value)
      }),
      h('datalist', { id: 'share-addresses' },
        addresses.map((a) => h('option', { key: a.address, value: a.address }, a.machine || a.address))),
      addresses.length ? h('div', { class: 'share-sheet__recent' },
        addresses.slice(0, 4).map((a) => h('button', {
          key: a.address, type: 'button', class: 'share-sheet__chip', disabled: disabled || busy,
          onClick: () => setAddress(a.address)
        }, a.machine || a.address))) : null,
      h('button', { class: 'btn share-sheet__btn', type: 'submit', disabled: disabled || busy },
        busy ? 'Sharing…' : 'Share by address'),
      h('p', { class: 'share-sheet__note' },
        'The other mouaif must be reachable. For a first connection, send the pairing code below privately.')));
}

export function ShareSheet({ project, onClose }) {
  const [access, setAccess] = useState('files');
  const [invite, setInvite] = useState(null);
  // Busy from the first paint: the sheet asks for its code on mount, so the
  // opening frame must read "Making a code…" rather than an empty card with a
  // button that flashes away.
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState('');
  const [pairings, setPairings] = useState({});
  const [cancelError, setCancelError] = useState('');
  function rememberPairing(share, code) {
    setStatus('');
    setPairings((prev) => ({ ...prev, [share.peerId]: code }));
  }
  // The number currently on screen, so changing the level or closing the
  // sheet can withdraw it.
  const shownRef = useRef('');
  const aliveRef = useRef(true);
  const sheetRef = useModal({ onClose: closeSheet });
  const state = shareState.value;
  const mine = (state.outgoing || []).filter((s) => s.projectDir === project.path);
  const now = useNow(!!invite && !busy);
  const disabled = state.loaded && !state.enabled && !invite;

  // Keep the old level and number until the server confirms cancellation.
  async function withdraw() {
    if (!shownRef.current) return true;
    setBusy(true);
    setStatus('');
    try {
      await shareCancelInvite(shownRef.current);
    } catch {
      setCancelError('Could not confirm withdrawal. The old code may still work. Retry Stop showing.');
      setBusy(false);
      return false;
    }
    shownRef.current = '';
    setCancelError('');
    setInvite(null);
    return true;
  }

  async function closeSheet() {
    if (!shownRef.current) return onClose();
    if (!busy && await withdraw()) onClose();
  }

  async function requestInvite(level) {
    setBusy(true);
    setStatus('');
    if (!await withdraw() || !aliveRef.current) return;
    setAccess(level);
    try {
      const out = await shareInvite(project.path, level);
      if (!aliveRef.current) {
        // Closed while the request was in flight: hand the number straight
        // back so nothing usable is left behind.
        shareCancelInvite(out.number).catch(() => {});
        return;
      }
      shownRef.current = out.number;
      setInvite({ number: out.number, expiresAt: out.expiresAt });
      setFailed('');
    } catch (err) {
      if (!aliveRef.current) return;
      setInvite(null);
      setFailed(err.message || 'No code could be made.');
      setStatus(err.message || '');
    }
    if (aliveRef.current) setBusy(false);
  }

  useEffect(() => {
    aliveRef.current = true;
    loadShareState();
    const unsubscribe = subscribeChanges({ app: ['share'], onChange: () => loadShareState() });
    // This sheet *is* the QR-first way to share, so a code is on screen as
    // soon as it opens rather than behind a tap.
    requestInvite('files');
    // Normal dismissal awaits withdrawal. A forced unmount can only retry.
    return () => {
      aliveRef.current = false;
      unsubscribe();
      const number = shownRef.current;
      shownRef.current = '';
      if (number) shareCancelInvite(number).catch(() => {});
    };
  }, []);

  const inviteCard = invite
    ? h(CurrentInvite, {
      invite, now, busy,
      onNew: () => requestInvite(access),
      onCancel: async () => {
        if (!await withdraw()) return;
        setStatus('Code withdrawn.');
        setBusy(false);
      }
    })
    : h('div', { class: 'share-invite share-invite--empty' },
      h('p', { class: 'share-invite__lead', role: 'status' },
        busy ? 'Making a code…' : (failed ? failed : 'No code on screen.')),
      busy || disabled ? null : h('button', {
        class: 'btn btn--primary share-sheet__btn', type: 'button',
        onClick: () => requestInvite(access)
      }, 'Show a code'));

  return h('div', { class: 'share-sheet__overlay', onClick: (e) => { if (e.target === e.currentTarget) closeSheet(); } },
    h('section', { class: 'share-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'share-sheet-title', ref: sheetRef },
      h('div', { class: 'share-sheet__handle', 'aria-hidden': 'true' }),
      h('div', { class: 'share-sheet__head' },
        h('div', null,
          h('h2', { id: 'share-sheet-title', class: 'share-sheet__title' }, 'Share project'),
          h('p', { class: 'share-sheet__sub' }, project.name || project.path)),
        h('button', { class: 'share-sheet__close', type: 'button', 'aria-label': 'Close', onClick: closeSheet }, '×')),
      disabled ? h('p', { class: 'share-sheet__warn' },
        'Sharing needs app access. Start mouaif with --auth and set up an account, on this mouaif and on the other one.') : null,
      disabled ? null : h(AccessChoice, { name: 'share-access-new', value: access, onChange: requestInvite, disabled: busy }),
      cancelError ? h('div', { class: 'share-sheet__warn', role: 'alert' }, cancelError,
        h('button', { type: 'button', class: 'btn share-sheet__btn', disabled: busy, onClick: onClose }, 'Close without confirmation')) : null,
      disabled ? null : inviteCard,
      !disabled ? h(AddressShare, {
        projectDir: project.path, access, disabled: busy,
        onError: setStatus, onShared: (share, code) => { rememberPairing(share, code); return loadShareState(); }
      }) : null,
      mine.length ? h('ul', { class: 'share-sheet__list', 'aria-label': 'Shares of this project' },
        mine.map((s) => h(ShareRow, {
          key: s.id, share: s, pairing: pairings[s.peerId], onPairing: rememberPairing,
          onChanged: loadShareState, onError: setStatus
        }))) : null,
      h('p', { class: 'share-sheet__status', 'aria-live': 'polite' }, status)));
}
