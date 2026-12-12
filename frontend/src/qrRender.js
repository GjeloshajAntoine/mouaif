// mouaif web — QR code drawing (docs/features/share-project.md)
//
// Imported dynamically by QrCode.jsx, so the `qrcode` package ships only when
// a code is actually shown and never in the startup bundle.
//
// `qrPathData` returns the code as one SVG path built from the module matrix,
// instead of a canvas bitmap or a data URL: it renders crisp at any size
// (`shape-rendering="crispEdges"`), costs a few kB of markup for a nine-digit
// number, needs no DOM, and stays decodable — scripts/test-share-qr.js draws
// the path back into pixels and decodes it with jsQR, the same round trip a
// phone camera performs.
import QRCode from 'qrcode';

// qrPathData(text, opts) — `{ size, path }`: a viewBox edge in modules
// (quiet-zone margin included) and every dark module as a unit-tall run.
export function qrPathData(text, { margin = 2, errorCorrectionLevel = 'M' } = {}) {
  const code = QRCode.create(String(text == null ? '' : text), { errorCorrectionLevel });
  const modules = code.modules.size;
  const data = code.modules.data;
  let path = '';
  for (let row = 0; row < modules; row++) {
    let col = 0;
    while (col < modules) {
      if (!data[row * modules + col]) { col++; continue; }
      let run = 0;
      while (col < modules && data[row * modules + col]) { run++; col++; }
      path += 'M' + (col - run + margin) + ' ' + (row + margin) + 'h' + run + 'v1h-' + run + 'z';
    }
  }
  return { size: modules + margin * 2, path };
}
