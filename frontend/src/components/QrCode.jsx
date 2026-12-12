// mouaif web — a QR code drawn as SVG (docs/features/share-project.md)
//
// The `qrcode` package is imported dynamically, so it ships in its own chunk
// and only when a code is actually shown; the startup bundle never pays for
// it. The drawing itself lives in ../qrRender.js.
//
// The code is drawn on a white card with black modules by design: a QR needs
// that contrast in any theme, and a themed (muted-on-surface) code is one a
// camera may refuse to read.
import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';

let renderModule = null;
function loadRenderer() {
  if (!renderModule) renderModule = import('../qrRender.js');
  return renderModule;
}

export function QrCode({ value, label, size = '100%' }) {
  const [code, setCode] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!value) { setCode(null); return undefined; }
    setFailed(false);
    loadRenderer()
      .then((mod) => mod.qrPathData(value))
      .then((out) => { if (alive) setCode(out); })
      .catch(() => { if (alive) { setCode(null); setFailed(true); } });
    return () => { alive = false; };
  }, [value]);

  if (failed) {
    return h('div', { class: 'qrsh__qr qrsh__qr--failed', role: 'status' },
      h('p', { class: 'qrsh__qr-note' }, 'The code could not be drawn here. Use the number below.'));
  }
  if (!code) {
    return h('div', { class: 'qrsh__qr qrsh__qr--loading', role: 'status', 'aria-label': 'Drawing the code' },
      h('span', { class: 'qrsh__qr-note' }, 'Drawing…'));
  }
  return h('div', { class: 'qrsh__qr' },
    h('svg', {
      class: 'qrsh__svg',
      viewBox: '0 0 ' + code.size + ' ' + code.size,
      width: size, height: size,
      role: 'img',
      'aria-label': label || 'QR code',
      shapeRendering: 'crispEdges'
    },
      h('rect', { x: 0, y: 0, width: code.size, height: code.size, fill: '#ffffff' }),
      h('path', { d: code.path, fill: '#000000' })));
}
