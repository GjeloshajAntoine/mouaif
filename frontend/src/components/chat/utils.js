// mouaif web — Chat view utilities
//
// Tiny helpers used by multiple chat/* modules. Kept pure so the
// other modules can import without dragging in the whole view.

// CSS.escape polyfill for older mobile browsers; we only need to
// escape the chars that can appear in a tool call id (alnum, _, -).
export function cssEscape(s) {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
  return String(s).replace(/[^A-Za-z0-9_-]/g, (c) => '\\' + c);
}

// copyText(text) -> Promise<boolean>
//
// Write a string to the clipboard, falling back to execCommand for embedded
// web views (and non-secure origins) that block `navigator.clipboard`.
// Returns true on success instead of throwing: the transcript's copy button
// reports a refusal in place, and the value itself is always on screen, so a
// rejected write is never the only way to reach it. Mirrors the helpers in
// chat/GitModal.jsx and Inspector.jsx.
export async function copyText(text) {
  const value = String(text == null ? '' : text);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch (_) { /* fall through to the execCommand path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (_) {
    return false;
  }
}

// messageCopyText(m) -> string
//
// The text a message row copies. Assistant turns keep their reasoning out of
// the copied answer when the turn also has an answer — the thinking block is
// scaffolding, not the reply — but a reasoning-only turn (cancelled before the
// first content delta) would otherwise copy an empty string, so it falls back
// to the reasoning. User turns copy their prose; image attachments are DOM
// data URLs and cannot travel through the clipboard as text, so their file
// name is noted instead.
export function messageCopyText(m) {
  if (!m) return '';
  const content = typeof m.content === 'string' ? m.content : String(m.content == null ? '' : m.content);
  if (m.role !== 'assistant') {
    if (m.role !== 'user' || !Array.isArray(m.attachments) || !m.attachments.length) return content;
    const names = m.attachments.map((a) => (a && a.name) || 'image').filter(Boolean);
    if (!names.length) return content;
    return (content ? content + '\n\n' : '') + names.map((n) => '[image: ' + n + ']').join('\n');
  }
  const reasoning = typeof m.reasoning === 'string' ? m.reasoning : '';
  if (content.trim()) return content;
  return reasoning;
}

// Strip ANSI/VT control codes from a command's output and reconstruct a
// readable plain-text view of a screen. Used by the interactive CLI modal,
// whose session is a **piped, non-TTY** child: programs that draw a full
// screen (htop, top, less, vim) emit cursor-positioning (`ESC[<row>;<col>H`),
// color (`ESC[<n>m`), erase and alternate-screen escapes that a `<pre>` cannot
// interpret, so they would otherwise render as raw `\x1b[...` garbage.
//
// The interpreter keeps a logical cursor row and turns forward cursor moves
// into newlines, so screen rows stay on separate lines; it drops color / erase
// / alternate-screen escapes; it folds carriage-return overwrites (a `\r`
// returns to column 0, so later text overwrites the start of the line). Column
// layout is not reconstructed — it is a best-effort plain-text view, not a
// terminal emulator.
export function stripAnsi(s) {
  let out = String(s || '');
  let row = 1;
  let i = 0;
  const n = out.length;
  let res = '';
  while (i < n) {
    const c = out[i];
    if (c === '\x1b') {
      if (out[i + 1] === '[') {
        // CSI: ESC [ params? intermediates? final
        let j = i + 2;
        let params = '';
        while (j < n && /[0-9;?]/.test(out[j])) { params += out[j]; j++; }
        while (j < n && /[ -/]/.test(out[j])) { j++; } // intermediates
        const finalCh = out[j]; j++;
        const p = (params || '').split(';').map((x) => (x === '' ? 1 : Number(x)));
        const cmd = finalCh;
        // Forward cursor moves advance the logical row.
        if (cmd === 'H' || cmd === 'f') {
          const r = p[0] || 1;
          if (r > row) { res += '\n'.repeat(Math.min(r - row, 80)); row = r; }
        } else if (cmd === 'E' || cmd === 'B') {
          const d = p[0] || 1;
          res += '\n'.repeat(Math.min(d, 80)); row += d;
        } else if (cmd === 'A') {
          row = Math.max(1, row - (p[0] || 1));
        } else if (cmd === 'd') {
          const r = p[0] || 1;
          if (r > row) { res += '\n'.repeat(Math.min(r - row, 80)); row = r; }
        }
        // Other CSI (colors `m`, erase `K`/`J`, private `?` like alternate
        // screen) are dropped.
        i = j;
        continue;
      }
      if (out[i + 1] === ']') {
        // OSC: ESC ] text BEL | ESC ] text ESC \
        let j = i + 2;
        while (j < n && out[j] !== '\x07' && !(out[j] === '\x1b' && out[j + 1] === '\\')) j++;
        i = (out[j] === '\x07') ? j + 1 : j + 2;
        continue;
      }
      if (out[i + 1] === '(' || out[i + 1] === ')' || out[i + 1] === '#') { i += 3; continue; }
      // Any other escape (e.g. ESC =, ESC >, ESC 7/8, ESC c) — drop it.
      i += (out[i + 1] !== undefined) ? 2 : 1;
      continue;
    }
    if (c === '\r') { res += c; i += 1; continue; } // retained for the CR fold below
    res += c;
    i += 1;
  }
  // Fold carriage-return overwrites: within each line, split on \r and let
  // each successive segment overwrite the start of the accumulated text.
return res.split('\n').map((line) => {
const parts = line.split('\r');
let acc = '';
for (const part of parts) acc = part + acc.slice(part.length);
return acc;
}).join('\n');
}

// CliScreen — a stateful, streaming ANSI/VT screen decoder for the CLI modal.
//
// `stripAnsi` above is stateless: it works great on a complete blob of text,
// but the CLI modal receives output as a *stream* of SSE `cli_output` frames,
// and a full-screen program (htop, top, less, vim) emits its escape codes in
// no particular chunk alignment. Two things break:
//
//   1. An escape sequence can be split across two frames (e.g. `ESC[` ends one
//      frame, `8;1H` starts the next). A stateless strip consumes neither, so
//      `[8;1H`, `[39;49m`, `[32m` fragments leak into the rendered `<pre>` —
//      the `||5.372` / `||5.3` garbage in the report.
//   2. A TUI redraws *in place*, but appending each stripped frame stacks
//      repeated copies of the whole screen ("scroll but refreshes").
//
// CliScreen models a real terminal screen: it buffers any escape sequence
// that is still in flight across the chunk boundary, holds a grid of text
// rows, honours cursor-positioning (CUP / up/down/left/right / erase), and
// enters/leaves the alternate screen. `render()` returns the *current* plain
// text screen, so a TUI's redraw replaces its previous frame instead of
// appending, while ordinary scrollback output grows the grid as before.
//
// It is deliberately a best-effort plain-text view, not a terminal emulator:
// colour and cell-width attributes are dropped and column layout is not
// reconstructed (column 0 is the left edge). Keep it cheap — no Preact/DOM.
// Longest escape sequence CliScreen will hold across chunks (in code points).
const CLI_PENDING_LIMIT = 8192;

export class CliScreen {
constructor() {
this.grid = [];   // grid[r] = array of chars ('' = blank cell)
this.row = 1;     // 1-based cursor row
this.col = 1;     // 1-based cursor column
this.pending = ''; // escape bytes not yet terminated (split across frames)
this.fullScreen = false; // true once a program enters the alternate screen
// Grid rows (0-based) where the agent typed (cli_send). Painted with a ✦
// beside the text, never inside it, so cursor maths and copied text are
// unchanged. A cleared grid forgets them.
this.agentRows = new Set();
// The rendered line indexes of those rows, from the last render.
this.lastAgentLines = [];
}
// markAgentRow() — the agent's keys are about to echo on the cursor's row.
markAgentRow() { this.agentRows.add(Math.max(0, this.row - 1)); }
// True when the current output belongs to a full-screen TUI (alt screen).
get isFullScreen() { return this.fullScreen; }
// leaveFullScreen() — forget the alternate screen without having seen
// `ESC[?1049l`.
//
// A full-screen program normally restores the screen itself on exit, but a
// program that is *killed* never gets to: `^C` in `less`/`top`/`htop`, or
// quitting one that left the screen dirty, kills it mid-frame, and the
// restore sequence is simply never written. The latch would then stay on for
// the rest of the session, and every key row would keep writing raw bytes at a
// shell that is back at its prompt — the CLI modal's Tab would stop completing
// anything, which reads as "the Tab button does nothing".
//
// The shell's own bracketed-paste marker is the honest signal that its line
// editor is back (see `lineEditorState` in ./cliKeys.js): no program is
// reading stdin, so nothing is on the alternate screen either. The modal calls
// this on that marker.
leaveFullScreen() { this.fullScreen = false; }
// Resize the grid so it has at least `row` rows, return the 1-based row.
_ensureRow(row) {
if (row < 1) row = 1;
while (this.grid.length < row) this.grid.push([]);
return this.grid[row - 1];
}
// Write one printable code point into the grid at (row, col).
_put(ch, row, col) {
if (row < 1) row = 1;
if (col < 1) col = 1;
const line = this._ensureRow(row);
const idx = col - 1;
while (line.length < idx) line.push(' ');
line[idx] = ch;
}
// Interpret a CSI sequence. `body` is the text between ESC[ and the final
// byte; `final` is that byte.
_csi(body, final) {
let priv = false;
let params = body;
if (params[0] === '?') { priv = true; params = params.slice(1); }
// Drop intermediate bytes (0x20-0x2f) — rare, ignored.
params = params.replace(/[\x20-\x2f]/g, '');
const nums = params === '' ? [] : params.split(';').map((p) => (p === '' ? 0 : Number(p)));
const n0 = nums.length ? nums[0] : (final === 'K' || final === 'J' ? 0 : 1);
switch (final) {
case 'H': case 'f': // Cursor position (CUP)
this.row = nums[0] || 1;
this.col = nums[1] || 1;
if (this.row < 1) this.row = 1;
if (this.col < 1) this.col = 1;
this._ensureRow(this.row);
break;
case 'A': this.row = Math.max(1, this.row - (n0 || 1)); break; // up
case 'B': this.row += (n0 || 1); this._ensureRow(this.row); break; // down
case 'C': this.col += (n0 || 1); break; // right
case 'D': this.col = Math.max(1, this.col - (n0 || 1)); break; // left
case 'E': this.row += (n0 || 1); this.col = 1; this._ensureRow(this.row); break;
case 'F': this.row = Math.max(1, this.row - (n0 || 1)); this.col = 1; break;
case 'G': this.col = n0 || 1; if (this.col < 1) this.col = 1; break;
case 'd': this.row = n0 || 1; this._ensureRow(this.row); break;
case 'K': { // erase line
const line = this._ensureRow(this.row);
const mode = nums.length ? nums[0] : 0;
if (mode === 2) { for (let k = 0; k < line.length; k++) line[k] = ' '; }
else if (mode === 1) { for (let k = 0; k < Math.min(this.col - 1, line.length); k++) line[k] = ' '; }
else { for (let k = this.col - 1; k < line.length; k++) line[k] = ' '; }
break;
}
case 'J': { // erase display
const mode = nums.length ? nums[0] : 0;
if (mode === 2 || mode === 3) { this.grid = []; this.agentRows.clear(); }
else if (mode === 1) {
for (let r = 0; r < this.row - 1; r++) { const l = this.grid[r]; if (l) for (let k = 0; k < l.length; k++) l[k] = ' '; }
const line = this._ensureRow(this.row);
for (let k = 0; k < Math.min(this.col - 1, line.length); k++) line[k] = ' ';
}
else { // mode 0 — clear from cursor to end
const line = this._ensureRow(this.row);
for (let k = this.col - 1; k < line.length; k++) line[k] = ' ';
for (let r = this.row; r < this.grid.length; r++) { const l = this.grid[r]; if (l) for (let k = 0; k < l.length; k++) l[k] = ' '; }
}
this._ensureRow(this.row);
break;
}
case 'h': case 'l': // mode set/reset — alternate screen only
if (priv && nums.indexOf(1049) !== -1) {
if (final === 'h') {
// Enter alternate screen: a full-screen TUI is about to draw. Start
// a fresh frame and mark the output as full-screen so the modal can
// preserve the scroll position instead of pinning to the bottom.
this.grid = [];
this.agentRows.clear();
this.row = 1; this.col = 1;
this.fullScreen = true;
} else {
// Leave alternate screen: back to normal scrollback.
this.fullScreen = false;
}
}
break;
default: break; // SGR colour (m), scroll region (r), window ops (t), etc.
}
}
// Scan a CSI body starting at `j` (just after `ESC [` or the 8-bit CSI).
// Returns the index of the final byte, -1 when the chunk ends first (the
// sequence is still in flight), or -2 when a byte that cannot belong to a CSI
// arrives (malformed — the sequence is abandoned, as a real terminal does).
// Parameter and intermediate bytes are 0x20-0x3f; the final is 0x40-0x7e.
_scanCsi(a, j) {
while (j < a.length && a[j] >= '\x20' && a[j] <= '\x3f') j++;
if (j >= a.length) return -1;
return (a[j] >= '\x40' && a[j] <= '\x7e') ? j : -2;
}
// Scan a control string (OSC, DCS, SOS, PM, APC) starting at `j`. Returns
// the index just past its terminator, -1 when the chunk ends first, or the
// index of an aborting CAN/SUB. Terminators: BEL, `ESC \` or the 8-bit ST.
_scanString(a, j) {
while (j < a.length) {
const c = a[j];
if (c === '\x07' || c === '\u009c') return j + 1;
if (c === '\x18' || c === '\x1a') return j; // CAN / SUB abort; dropped by the main loop
if (c === '\x1b') {
if (j + 1 >= a.length) return -1;      // `ESC` of the ST may be split off
if (a[j + 1] === '\\') return j + 2;
}
j++;
}
return -1;
}
// Feed one chunk of raw output. Any escape sequence left unterminated at the
// end of the chunk — including a lone trailing `ESC` — is buffered and
// completed on the next call, so a sequence split across SSE frames never
// leaks as `[31m` / `]0;title` text.
write(chunk) {
const s = this.pending + String(chunk || '');
this.pending = '';
// Operate on code points so a surrogate pair (e.g. an emoji) never splits.
const a = Array.from(s);
let i = 0;
const n = a.length;
// Hold the rest of the input for the next chunk. An unterminated sequence
// that keeps growing past the cap (a program that never sends the ST) is
// abandoned rather than swallowing every later byte forever.
const hold = (from) => {
const rest = a.slice(from).join('');
if (rest.length <= CLI_PENDING_LIMIT) this.pending = rest;
};
while (i < n) {
const c = a[i];
if (c === '\x1b' || c === '\u009b' || c === '\u009d' || c === '\u0090' ||
c === '\u0098' || c === '\u009e' || c === '\u009f') {
// Normalise the 8-bit C1 introducers to their `ESC x` form.
const esc = c === '\x1b';
if (esc && i + 1 >= n) { hold(i); break; }  // lone ESC: wait for the next byte
const kind = esc ? a[i + 1]
: ({ '\u009b': '[', '\u009d': ']', '\u0090': 'P', '\u0098': 'X', '\u009e': '^', '\u009f': '_' })[c];
const body = i + (esc ? 2 : 1);
if (kind === '[') {
// CSI: ESC [ params? intermediates? final
const j = this._scanCsi(a, body);
if (j === -1) { hold(i); break; }
if (j === -2) { i = body; while (i < n && a[i] >= '\x20' && a[i] <= '\x3f') i++; continue; }
this._csi(a.slice(body, j).join(''), a[j]);
i = j + 1;
continue;
}
if (kind === ']' || kind === 'P' || kind === 'X' || kind === '^' || kind === '_') {
// OSC (title, hyperlink), DCS, SOS, PM, APC — control strings, never text.
const j = this._scanString(a, body);
if (j === -1) { hold(i); break; }
i = j;
continue;
}
if (kind === '(' || kind === ')' || kind === '*' || kind === '+' || kind === '#' || kind === '%' || kind === ' ') {
// Two-byte escape with one designator byte (charset, DEC line, ...).
if (i + 2 >= n) { hold(i); break; }
i += 3;
continue;
}
// Any other escape (ESC =, ESC >, ESC 7/8, ESC c, ...) — drop it.
i += 2;
continue;
}
if (c >= '\u0080' && c <= '\u009f') { i += 1; continue; } // other C1 controls
if (c === '\r') { this.col = 1; i += 1; continue; }
if (c === '\n') { this.row += 1; this.col = 1; this._ensureRow(this.row); i += 1; continue; }
if (c === '\x08') { this.col = Math.max(1, this.col - 1); i += 1; continue; } // backspace
if (c === '\x0b') { this.row += 1; this.col = 1; this._ensureRow(this.row); i += 1; continue; } // vertical tab
if (c < ' ' || c === '\x7f') { i += 1; continue; } // drop other C0/DEL controls
this._put(c, this.row, this.col);
this.col += 1;
i += 1;
}
}
// Render the current screen as plain text: join non-blank rows, trimming
// trailing whitespace per row and dropping entirely blank trailing rows.
render() {
const lines = [];
const marks = [];
for (let r = 0; r < this.grid.length; r++) {
const line = this.grid[r];
let s = '';
for (let k = 0; k < line.length; k++) s += (line[k] || ' ');
s = s.replace(/\s+$/, '');
if (s.length) {
if (this.agentRows.has(r)) marks.push(lines.length);
lines.push(s);
}
}
this.lastAgentLines = marks;
return lines.join('\n');
}
// renderWithCursor() → { text, cursor }
//
// The same text as render(), plus `cursor`: the index in `text` where the
// terminal cursor sits, so the CLI modal's direct mode can draw a caret where
// the shell will put the next character. The cursor's row is kept even when it
// is blank (a fresh prompt line after `clear`), and padded out to the cursor's
// column, so the index always lands on that row. `cursor` is -1 only when the
// grid is empty and there is nothing to point into.
renderWithCursor() {
const lines = [];
const marks = [];
let cursor = -1;
let offset = 0;
const curRow = this.row - 1;
for (let r = 0; r < this.grid.length; r++) {
const line = this.grid[r];
let s = '';
for (let k = 0; k < line.length; k++) s += (line[k] || ' ');
s = s.replace(/\s+$/, '');
if (r === curRow) {
// Keep the trailing spaces up to the cursor (a prompt ends in `$ `).
while (s.length < this.col - 1) s += ' ';
cursor = offset + this.col - 1;
} else if (!s.length) continue;
if (this.agentRows.has(r)) marks.push(lines.length);
lines.push(s);
offset += s.length + 1;
}
if (cursor === -1 && curRow >= this.grid.length) {
// The cursor sits below the last written row (a trailing newline).
const pad = ' '.repeat(Math.max(0, this.col - 1));
lines.push(pad);
cursor = offset + pad.length;
}
this.lastAgentLines = marks;
return { text: lines.join('\n'), cursor, marks };
}
}
