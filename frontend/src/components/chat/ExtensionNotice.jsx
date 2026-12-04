import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { EXTENSION_NOTICE } from './extensionEvents.js';

export function ExtensionNotice() {
  const [notice, setNotice] = useState(null);
  useEffect(() => {
    let timer;
    function onNotice({ detail }) {
      clearTimeout(timer);
      setNotice(detail);
      timer = setTimeout(() => setNotice(null), 5000);
    }
    window.addEventListener(EXTENSION_NOTICE, onNotice);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(EXTENSION_NOTICE, onNotice);
    };
  }, []);
  return h('div', { role: 'status', class: 'extension-notice' },
    notice && [h('strong', null, notice.extensionId + ': '), notice.text]);
}
