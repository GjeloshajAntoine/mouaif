import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { validateDeclaration } from './declaration.js';

// Only user input schedules writes. A remote read, opening a sheet, or switching
// elements must never turn a computed value into an unsolicited inline override.
export function useLiveDeclaration(onWrite, key) {
  const pending = useRef(null);
  const serial = useRef(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  function cancel() {
    clearTimeout(pending.current?.timer);
    pending.current = null;
    serial.current++;
  }
  useLayoutEffect(() => {
    setError('');
    setSaving(false);
    return cancel;
  }, [key]);
  function flush() {
    const request = pending.current;
    if (!request) return;
    clearTimeout(request.timer);
    pending.current = null;
    request.run();
  }
  function change(prop, value, important, delay = 300) {
    cancel();
    const id = serial.current;
    const result = validateDeclaration(prop, value, (p, v) => CSS.supports(p, v));
    setError(result.ok ? '' : result.error);
    setSaving(result.ok);
    if (!result.ok) return;
    const run = async () => {
      try {
        await onWrite(result.prop, result.value, important ? 'important' : '');
      } catch (e) {
        if (id === serial.current) setError(e.message || 'Could not change style');
      } finally {
        if (id === serial.current) setSaving(false);
      }
    };
    if (!delay) run();
    else pending.current = { run, timer: setTimeout(flush, delay) };
  }
  return { change, flush, error, saving };
}
