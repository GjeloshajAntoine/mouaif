// mouaif web — QR-first sharing helpers (docs/features/share-project.md)
//
// Pairing two mouaifs is a nine-digit number: one mouaif shows it as a QR
// code, the other scans it with its camera (or types it when scanning is not
// possible). Everything decidable from that text lives here — no DOM, no
// camera, no package imports — so both sheets share one implementation, it
// stays out of the startup bundle's dependency graph, and it can be tested in
// node (scripts/test-share-qr.js).
//
// Drawing the QR itself needs the `qrcode` package, so it lives next door in
// `qrRender.js`, which is imported dynamically and only ships when a code is
// actually shown.

// Exactly nine digits identify an invite.
export const INVITE_DIGITS = 9;

// normalizeInviteNumber(raw) — the nine digits in `raw`, or '' when it is not
// a complete number. Spaces, dashes and dots are ignored so a user can type
// `123 456 789` or paste `123-456-789` from a message.
export function normalizeInviteNumber(raw) {
  const digits = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  return digits.length === INVITE_DIGITS ? digits : '';
}

// formatInviteNumber(number) — digits in groups of three, for reading aloud
// (`123456789` → `123 456 789`). A partial number keeps its short last group
// (`1234` → `123 4`) so a field can format as the user types.
export function formatInviteNumber(number) {
  const digits = String(number == null ? '' : number).replace(/[^0-9]/g, '');
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
}

// numberFromScan(text) — the invite number carried by a scanned QR code.
// Accepts the bare number, a link that names it (`?n=…`, `?number=…`) and, as
// a last resort, a nine-digit run inside other text. Returns '' for anything
// else (a Wi-Fi code, a setup link, a product barcode) so the scanner keeps
// looking instead of joining with a wrong number.
export function numberFromScan(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return '';
  const direct = normalizeInviteNumber(raw);
  if (direct) return direct;
  try {
    const url = new URL(raw);
    for (const key of ['n', 'number', 'invite']) {
      const found = normalizeInviteNumber(url.searchParams.get(key) || '');
      if (found) return found;
    }
  } catch { /* not a URL: fall through to the digit runs */ }
  for (const run of raw.match(/[0-9][0-9\s-]{7,}[0-9]/g) || []) {
    const found = normalizeInviteNumber(run);
    if (found) return found;
  }
  return '';
}

// inviteExpiryText(expiresAt, now) — `expires in 12 min`, `expires in 40 s`,
// `expired`. The sheet shows it next to the number so the lifetime is never
// a guess.
export function inviteExpiryText(expiresAt, now = Date.now()) {
  const ms = Number(expiresAt) - now;
  if (!expiresAt || !isFinite(ms)) return '';
  if (ms <= 0) return 'expired';
  const s = Math.ceil(ms / 1000);
  return s >= 60 ? 'expires in ' + Math.ceil(s / 60) + ' min' : 'expires in ' + s + ' s';
}

// inviteCountdown(expiresAt, now) — the ticking `4:05` beside the QR code, or
// '' once it has run out.
export function inviteCountdown(expiresAt, now = Date.now()) {
  const ms = Number(expiresAt) - now;
  if (!expiresAt || !isFinite(ms) || ms <= 0) return '';
  const total = Math.ceil(ms / 1000);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return min + ':' + (sec < 10 ? '0' + sec : String(sec));
}

// accessLabel(access) — the two levels the server stores (`files` | `full`),
// in the words the sheets use.
export function accessLabel(access) {
  return access === 'full' ? 'Files and shell' : 'Files only';
}

// accessHint(access) — one line on what the level allows.
export function accessHint(access) {
  return access === 'full'
    ? 'Also the shell, the terminal and project commands.'
    : 'Chats, files and git history. No shell or commands.';
}

// invitePayload(number) — the exact text a QR code carries. The bare number
// keeps the code small (a QR a phone camera reads from further away), and
// `numberFromScan` accepts it as-is.
export function invitePayload(number) {
  return normalizeInviteNumber(number) || String(number == null ? '' : number);
}
