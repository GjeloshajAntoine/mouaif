import { h } from 'preact';
import { useEffect } from 'preact/hooks';
import { signal } from '@preact/signals';
import { ConfirmSheet } from './inspector/ConfirmSheet.jsx';

// Only the pending action may be approved. A second request or a route
// change must never carry an answer over to a different record.
const pending = signal(null);

export function confirmAction(label, message) {
  if (pending.peek()) return Promise.resolve(false);
  return new Promise(resolve => {
    pending.value = { label, message, resolve, hash: location.hash };
  });
}

export function ActionConfirmation() {
  const request = pending.value;
  useEffect(() => {
    if (!request) return undefined;
    const cancel = () => answer(false);
    window.addEventListener('hashchange', cancel);
    return () => {
      window.removeEventListener('hashchange', cancel);
      cancel();
    };
  }, [request]);

  function answer(yes) {
    if (pending.peek() !== request) return;
    pending.value = null;
    request.resolve(yes && location.hash === request.hash);
  }

  return request && h(ConfirmSheet, {
    open: true, title: request.label, message: request.message, confirmLabel: request.label,
    onCancel: () => answer(false), onConfirm: () => answer(true)
  });
}
