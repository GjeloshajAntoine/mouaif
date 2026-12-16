// Inspector ConfirmSheet — in-app confirmation dialog.
//
// Why an in-app sheet instead of window.confirm
// ----------------------------------------------
// window.confirm is a synchronous global dialog that some embedded web
// views (and a number of mobile-platform embedding scenarios around the
// Inspector) auto-dismiss or block: the function returns false without
// ever showing a UI, the rest of the handler early-returns, and the user
// sees no feedback (no status pill, no spinner, no network call) —
// identical to "the button is dead". The Inspector targets list and the
// inspect-phase header menu both used this pattern for Close tab and
// surfaced it as "tapping does nothing".
//
// Shared by Inspector, Git, Files and ordinary app confirmations. The
// styles live in sheets.css rather than the lazy Inspector stylesheet.
// This keeps the mobile-first rules in
// .github/copilot-instructions.md: it appears in the same place the user
// is already looking, respects the iOS home indicator and status bar,
// keeps both buttons inside the 44×44 px tap-target minimum, and never
// relies on a platform dialog that may be suppressed.
//
// Returns null when `props.open` is false. The parent owns the
// open/closed state — typically a `pendingClose` ref or piece of
// useState that captures the target the user is about to close, plus a
// `resolveClose(bool)` callback so the calling flow can be written
// straight-line.
import { h } from 'preact';
import { sheetPortal } from './sheetPortal.js';
import { useModal } from '../../hooks/useModal.js';
export function ConfirmSheet(props) {
  // Back answers Cancel, the same as a tap on the backdrop.
  const sheetRef = useModal({ active: !!props.open, initialFocus: 'first',
    onClose: () => { if (!props.busy && props.onCancel) props.onCancel(); }
  });
  if (!props.open) return null;
  const title = props.title || 'Confirm';
  const message = props.message || '';
  const confirmLabel = props.confirmLabel || 'Confirm';
  const cancelLabel = props.cancelLabel || 'Cancel';
  const busy = !!props.busy;
  return sheetPortal(h('div', {
    class: 'confirm-overlay',
    onClick: busy ? undefined : props.onCancel,
    role: 'presentation'
  },
    h('div', {
      class: 'confirm-sheet', ref: sheetRef,
      role: 'alertdialog',
      'aria-modal': 'true',
      'aria-label': title,
      onClick: (e) => e.stopPropagation()
    },
      h('strong', null, title),
      h('p', { class: 'confirm-sheet__message' }, message),
      h('div', { class: 'confirm-sheet__actions' },
      h('button', { class: 'btn tap-target', type: 'button', disabled: busy, onClick: props.onCancel }, cancelLabel),
      h('button', { class: 'btn btn--danger tap-target', type: 'button', disabled: busy, onClick: props.onConfirm },
      busy ? 'Working…' : confirmLabel)
      )
    )
  ));
}
