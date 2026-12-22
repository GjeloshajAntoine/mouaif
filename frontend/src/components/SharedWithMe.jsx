// mouaif web — Join shared project, QR first (docs/features/share-project.md)
//
// + Add project → Join shared project. The primary action is **Scan a code**: the
// camera reads the QR the other mouaif shows, the offer is reviewed, and the
// project is added. Making a project appear in this list is the *other* side's
// job, so nothing here waits on a typed address.
//
// The list below still shows what is waiting (a number typed by hand can name
// one, and an offer made before scanning existed still lists here) and what is
// already added.
import { h } from 'preact';
import { Icon } from './Icon.jsx';
import { confirmAction } from './ActionConfirmation.jsx';
import { useState, useEffect } from 'preact/hooks';
import { shareState, loadShareState, shareApi, projectsReload } from '../api.js';
import { subscribeChanges } from '../liveEvents.js';
import { back } from '../router.js';
import { JoinShareSheet, InviteNumberField } from './JoinShareSheet.jsx';
import { accessLabel, normalizeInviteNumber } from '../qrShare.js';

// ScanFirst — the page's primary action: one big scan button, and the number
// field as the stated fallback for a device whose camera is unavailable.
function ScanFirst({ onScan, count }) {
  const [manual, setManual] = useState(false);
  const [number, setNumber] = useState('');
  function useNumber(e) {
    e.preventDefault();
    const digits = normalizeInviteNumber(number);
    if (digits.length !== 9) return;
    setNumber('');
    setManual(false);
    onScan(digits);
  }
  return h('div', { class: 'shared-in__scan' },
    h('button', { class: 'btn btn--primary shared-in__scan-btn', type: 'button', onClick: () => onScan('') },
      h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true', fill: 'currentColor' },
        h('path', { d: 'M3 3h7v7H3V3Zm2 2v3h3V5H5Zm9-2h7v7h-7V3Zm2 2v3h3V5h-3ZM3 14h7v7H3v-7Zm2 2v3h3v-3H5Zm9-2h3v3h-3v-3Zm5 0h2v2h-2v-2Zm-2 5h2v2h-2v-2Zm-3 0h2v2h-2v-2Zm-2-3h2v2h-2v-2Z' })),
      h('span', null, count ? 'Scan another code' : 'Scan a code')),
    h('p', { class: 'shared-in__scan-hint' },
      'On the mouaif that has the folder: project card ⋯ menu → Share project, then point this camera at its code.'),
    manual
      ? h('form', { class: 'shared-in__manual', onSubmit: useNumber },
        h(InviteNumberField, {
          value: number, onValue: setNumber, id: 'shared-in-number',
          label: 'Type the nine-digit number'
        }),
        h('div', { class: 'shared-in__manual-actions' },
          h('button', {
            class: 'btn shared-in__scan-btn', type: 'submit',
            disabled: normalizeInviteNumber(number).length !== 9
          }, 'Use this number'),
          h('button', { class: 'btn btn--ghost shared-in__scan-btn', type: 'button', onClick: () => setManual(false) }, 'Cancel')))
      : h('button', { class: 'shared-in__link', type: 'button', onClick: () => setManual(true) }, 'No camera? Type the number instead'));
}

// PendingShare — an offer waiting for a first-time code typed in (the old
// pairing flow, still the only route when the other side cannot show a QR).
function PendingShare({ share, onDone }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  async function add(e) {
    e.preventDefault();
    setBusy(true);
    setStatus('Adding…');
    try {
      await shareApi('POST', '/api/share/shares/' + share.id + '/accept', share.needsCode ? { code } : {});
      setStatus('');
      await loadShareState();
      projectsReload.value++;
      onDone();
    } catch (err) {
      setStatus(err.message);
      setBusy(false);
    }
  }
  return h('li', { class: 'shared-in__card' },
    h('div', { class: 'shared-in__name' }, share.projectName || share.projectDir),
    h('div', { class: 'shared-in__path' }, share.projectDir),
    h('div', { class: 'shared-in__meta' },
      h('span', { class: 'share-sheet__dot', 'data-online': share.online ? '1' : '0', 'aria-hidden': 'true' }),
      'from ' + share.machine + ' · ' + accessLabel(share.access) + (share.online ? '' : ' · offline')),
    h('form', { class: 'shared-in__form', onSubmit: add },
      share.needsCode ? h('input', {
        class: 'input shared-in__code', type: 'text', inputmode: 'text', autocomplete: 'one-time-code',
        autocapitalize: 'characters', spellcheck: 'false', maxLength: 9, placeholder: 'Code, e.g. ABCD-2345',
        'aria-label': 'Code shown on ' + share.machine, value: code, disabled: busy,
        onInput: (e) => setCode(e.currentTarget.value.toUpperCase())
      }) : null,
      h('button', {
        class: 'btn btn--primary shared-in__add', type: 'submit',
        disabled: busy || !share.online || (share.needsCode && code.replace(/[^A-Z0-9]/gi, '').length !== 8)
      }, busy ? 'Adding…' : 'Add')),
    share.needsCode ? h('p', { class: 'shared-in__hint' }, 'First time with ' + share.machine + ': type the code shown in its Share project sheet.') : null,
    status ? h('p', { class: 'shared-in__status', 'aria-live': 'polite' }, status) : null);
}

function AddedShare({ share }) {
  const [busy, setBusy] = useState(false);
  async function leave() {
    if (!await confirmAction('Leave project', 'Leave "' + (share.projectName || share.projectDir) + '"? It stays on ' + share.machine + '.')) return;
    setBusy(true);
    try { await shareApi('DELETE', '/api/share/shares/' + share.id); await loadShareState(); projectsReload.value++; }
    catch (err) { alert(err.message); }
    setBusy(false);
  }
  return h('li', { class: 'shared-in__card' },
    h('div', { class: 'shared-in__name' }, share.projectName || share.projectDir),
    h('div', { class: 'shared-in__meta' },
      h('span', { class: 'share-sheet__dot', 'data-online': share.online ? '1' : '0', 'aria-hidden': 'true' }),
      'from ' + share.machine + ' · ' + accessLabel(share.access) + (share.online ? '' : ' · offline')),
    h('button', { class: 'btn btn--danger shared-in__remove', type: 'button', disabled: busy, onClick: leave }, 'Leave shared project'));
}

export function SharedWithMeView({ from } = {}) {
  const state = shareState.value;
  // null while closed; '' when the sheet should scan; a nine-digit number when
  // one was typed on the page, which the sheet joins straight away.
  const [scanning, setScanning] = useState(null);
  useEffect(() => {
    loadShareState();
    return subscribeChanges({ app: ['share'], onChange: () => loadShareState() });
  }, []);
  const pending = (state.incoming || []).filter((s) => s.status === 'pending');
  const added = (state.incoming || []).filter((s) => s.status === 'active');

  return h('section', { class: 'shared-in' },
    h('div', { class: 'view-head' },
      h('a', { href: '#/projects/new' + (from ? '?from=' + encodeURIComponent(from) : ''), class: 'view-back', 'aria-label': 'Back to Add project' }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'Join shared project')),
    state.loaded && !state.enabled ? h('p', { class: 'share-sheet__warn' },
      'Adding a shared project needs app access. Start mouaif with --auth and set up an account.') : null,
    state.enabled || !state.loaded ? h(ScanFirst, { count: pending.length, onScan: setScanning }) : null,
    h('ul', { class: 'shared-in__list', 'aria-label': 'Projects waiting to be added' },
      pending.length ? pending.map((s) => h(PendingShare, { key: s.id, share: s, onDone: () => back('projects') }))
        : h('li', { class: 'shared-in__empty' }, state.loaded
          ? 'Nothing waiting. Scan the code the other mouaif shows, or ask it to share the project with this mouaif.'
          : 'loading…')),
    added.length ? h('h3', { class: 'shared-in__section' }, 'Added') : null,
    added.length ? h('ul', { class: 'shared-in__list', 'aria-label': 'Shared projects already added' },
      added.map((s) => h(AddedShare, { key: s.id, share: s }))) : null,
    scanning !== null ? h(JoinShareSheet, {
      initialNumber: scanning,
      onClose: () => setScanning(null),
      onAdded: () => {
        setScanning(null);
        projectsReload.value++;
        back('projects');
      }
    }) : null);
}
