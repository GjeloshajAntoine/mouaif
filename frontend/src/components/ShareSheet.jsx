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
// Sharing by address is the fallback, and only appears once asking for an
// invite has actually failed.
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

function ShareRow({ share, onChanged, onError }) {
  const [busy, setBusy] = useState(false);
  const peer = share.peer || {};
  const where = peer.machine ? peer.machine + ' · ' + peer.address : peer.address;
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
    share.status !== 'active' && !peer.paired
      ? h('p', { class: 'share-sheet__note' }, 'Not added yet: show the code above and scan it there.') : null,
    h(AccessChoice, {
      name: 'share-access-' + share.id, value: share.access, disabled: busy,
      onChange: (access) => run(() => shareApi('PATCH', '/api/share/shares/' + share.id, { access }))
    }),
    h('button', {
      class: 'btn btn--danger share-sheet__btn share-sheet__stop', type: 'button', disabled: busy,
      onClick: () => run(() => shareApi('DELETE', '/api/share/shares/' + share.id))
    }, 'Stop sharing'));
}

// AddressShare — the fallback form, shown only after asking for an invite
// failed (an older mouaif on the other end, or a server that refused).
function AddressShare({ projectDir, access, disabled, onError, onShared }) {
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const addresses = (shareState.value.addresses || []);
  async function submit(e) {
    e.preventDefault();
    if (!address.trim()) { onError('Enter the address of the other mouaif.'); return; }
    setBusy(true);
    try {
      await shareApi('POST', '/api/share/shares', { address: address.trim(), projectDir, access });
      setAddress('');
      await onShared();
    } catch (err) { onError(err.message); }
    setBusy(false);
  }
  return h('details', { class: 'share-sheet__fallback' },
    h('summary', null, 'Share by address instead'),
    h('form', { class: 'share-sheet__form', onSubmit: submit },
      h('label', { class: 'share-sheet__label', for: 'share-address' }, 'Address of the other mouaif'),
      h('input', {
        id: 'share-address', class: 'input share-sheet__input', type: 'url', inputmode: 'url',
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
        'The old way: the other mouaif must be reachable, and it types the code this shows.')));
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
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // The number currently on screen, so changing the level or closing the
  // sheet can withdraw it.
  const shownRef = useRef('');
  const aliveRef = useRef(true);
  const sheetRef = useModal({ onClose: () => closeRef.current() });
  const state = shareState.value;
  const mine = (state.outgoing || []).filter((s) => s.projectDir === project.path);
  const now = useNow(!!invite && !busy);
  const disabled = state.loaded && !state.enabled;

  // Ask for an invite and show it. `previous` is the number to withdraw first
  // (a level change, or a fresh code over an old one).
  async function requestInvite(level, previous) {
    setBusy(true);
    setStatus('');
    if (previous) { try { await shareCancelInvite(previous); } catch { /* expired or used */ } }
    shownRef.current = '';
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

  async function withdraw() {
    const number = shownRef.current;
    shownRef.current = '';
    setInvite(null);
    if (number) { try { await shareCancelInvite(number); } catch { /* expired or used */ } }
  }

  useEffect(() => {
    aliveRef.current = true;
    loadShareState();
    const unsubscribe = subscribeChanges({ app: ['share'], onChange: () => loadShareState() });
    // This sheet *is* the QR-first way to share, so a code is on screen as
    // soon as it opens rather than behind a tap.
    requestInvite('files', '');
    // Closing withdraws the number on screen (a code the other side already
    // used is gone server-side, and that failure is ignored).
    return () => {
      aliveRef.current = false;
      unsubscribe();
      const number = shownRef.current;
      shownRef.current = '';
      if (number) shareCancelInvite(number).catch(() => {});
    };
  }, []);

  function changeAccess(level) {
    setAccess(level);
    requestInvite(level, shownRef.current);
  }

  const inviteCard = invite
    ? h(CurrentInvite, {
      invite, now, busy,
      onNew: () => requestInvite(access, shownRef.current),
      onCancel: () => { withdraw(); setStatus('Code withdrawn.'); }
    })
    : h('div', { class: 'share-invite share-invite--empty' },
      h('p', { class: 'share-invite__lead', role: 'status' },
        busy ? 'Making a code…' : (failed ? failed : 'No code on screen.')),
      busy || disabled ? null : h('button', {
        class: 'btn btn--primary share-sheet__btn', type: 'button',
        onClick: () => requestInvite(access, '')
      }, 'Show a code'));

  return h('div', { class: 'share-sheet__overlay', onClick: (e) => { if (e.target === e.currentTarget) onClose(); } },
    h('section', { class: 'share-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'share-sheet-title', ref: sheetRef },
      h('div', { class: 'share-sheet__handle', 'aria-hidden': 'true' }),
      h('div', { class: 'share-sheet__head' },
        h('div', null,
          h('h2', { id: 'share-sheet-title', class: 'share-sheet__title' }, 'Share project'),
          h('p', { class: 'share-sheet__sub' }, project.name || project.path)),
        h('button', { class: 'share-sheet__close', type: 'button', 'aria-label': 'Close', onClick: onClose }, '×')),
      disabled ? h('p', { class: 'share-sheet__warn' },
        'Sharing needs app access. Start mouaif with --auth and set up an account, on this mouaif and on the other one.') : null,
      disabled ? null : h(AccessChoice, { name: 'share-access-new', value: access, onChange: changeAccess, disabled: busy }),
      disabled ? null : inviteCard,
      !disabled && failed ? h(AddressShare, {
        projectDir: project.path, access, disabled: busy,
        onError: setStatus, onShared: loadShareState
      }) : null,
      mine.length ? h('ul', { class: 'share-sheet__list', 'aria-label': 'Shares of this project' },
        mine.map((s) => h(ShareRow, { key: s.id, share: s, onChanged: loadShareState, onError: setStatus }))) : null,
      h('p', { class: 'share-sheet__status', 'aria-live': 'polite' }, status)));
}
