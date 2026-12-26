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
    const names = m.attachments.map(a => a?.type === 'audio' ? '[audio: ' + (a.name || 'audio') + ']' : '[image: ' + (a?.name || 'image') + ']');
    if (!names.length) return content;
    return (content ? content + '\n\n' : '') + names.join('\n');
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
// `stripAnsi` above is stateless: it works on a complete blob of text, but the
// CLI modal receives output as a *stream* of SSE `cli_output` frames, so an
// escape sequence can be split across two of them, and a full-screen program
// (htop, less, vim) redraws in place instead of printing downward.
//
// CliScreen keeps the state a terminal keeps: a grid of cells, the cursor, the
// scroll region, tab stops, the line-drawing charset and the alternate screen.
// The size has to match the pty the program was told about (src/pty.js):
// a shell's line editor counts on the text wrapping at the last column, and
// `ESC[H` means the top of the visible 30 rows, not of the whole scrollback.
//
// `render()` returns plain text. Colours are dropped, and a line that wrapped
// at the last column is joined back into one, so the sheet wraps it to its own
// width and a copied URL has no line break in it. No Preact/DOM here.

// The pty's fixed grid: COLS and ROWS in src/pty.js.
const CLI_COLS = 100;
const CLI_ROWS = 30;
// Longest escape sequence CliScreen will hold across chunks (in code points).
const CLI_PENDING_LIMIT = 8192;
// The DEC line-drawing charset (`ESC ( 0`), which ncurses draws borders with.
const CLI_LINE_DRAWING = {
  '`': '◆', a: '▒', f: '°', g: '±', j: '┘', k: '┐', l: '┌', m: '└', n: '┼',
  o: '⎺', p: '⎻', q: '─', r: '⎼', s: '⎽', t: '├', u: '┤', v: '┴', w: '┬',
  x: '│', y: '≤', z: '≥', '{': 'π', '|': '≠', '}': '£', '~': '·'
};
// Characters that take no cell of their own (accents, joiners, variation
// selectors) and characters that take two (CJK, most emoji).
const CLI_ZERO_WIDTH = /^[\p{Mn}\p{Me}\u200b-\u200d\u2060\ufeff]$/u;
const CLI_DOUBLE_WIDTH = /^[\p{Emoji_Presentation}\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]$/u;

export class CliScreen {
  constructor() {
    this.pending = ''; // escape bytes not yet terminated (split across frames)
    // The rendered line indexes the agent typed on, from the last render.
    this.lastAgentLines = [];
    this._reset();
  }

  _reset() {
    // grid[r] is an array of cells: one character each, '' for the second half
    // of a double-width one. Two flags ride on the array: `wrapped` (the text
    // continues on the next row) and `agent` (cli_send typed here; painted
    // with a ✦ beside the text, never inside it).
    this.grid = [];
    this.row = 1; // 1-based cursor row, counted from the top of the grid
    this.col = 1; // 1-based; CLI_COLS + 1 means "wrap before the next character"
    this.top = 1; // scroll region, 1-based rows of the visible screen
    this.bottom = CLI_ROWS;
    this.charsets = ['B', 'B'];
    this.shift = 0; // which of the two charsets is in use
    this.saved = null; // ESC 7 / ESC[s
    this.lastChar = ''; // for ESC[nb (repeat)
    this.main = null; // the ordinary screen, kept while a program is full-screen
    this.drawn = false; // the full-screen program has put text on its screen
  }

  // markAgentRow() — the agent's keys are about to echo on the cursor's row.
  markAgentRow() { this._ensureRow(this.row).agent = true; }

  // True when the current output belongs to a full-screen TUI (alt screen).
  get isFullScreen() { return !!this.main; }

  _enterFullScreen() {
    if (this.main) return;
    this.main = { grid: this.grid, row: this.row, col: this.col, saved: this.saved };
    this.row -= this._base; // the cursor stays where it is on the screen
    this.grid = [];
    this._ensureRow(this.row);
    this.top = 1;
    this.bottom = CLI_ROWS;
    this.saved = null;
    this.drawn = false;
  }

  // leaveFullScreen() — back to the ordinary screen, as it was before the
  // program started.
  leaveFullScreen() {
    if (!this.main) return;
    Object.assign(this, this.main);
    this.main = null;
    this.top = 1;
    this.bottom = CLI_ROWS;
    this.charsets = ['B', 'B'];
    this.shift = 0;
  }

  // Rows of the grid that have scrolled off the top of the visible screen.
  get _base() { return Math.max(0, this.grid.length - CLI_ROWS); }

  // Make the grid at least `row` rows long, return that row.
  _ensureRow(row) {
    while (this.grid.length < row) this.grid.push([]);
    return this.grid[row - 1];
  }

  // Move the cursor to a row and column of the visible screen.
  _moveTo(row, col) {
    this.row = this._base + Math.min(CLI_ROWS, Math.max(1, row));
    this.col = Math.min(CLI_COLS, Math.max(1, col));
    this._ensureRow(this.row);
  }

  // Scroll `n` rows of the region from visible row `from` down to its bottom.
  // Up (n > 0) drops rows at the top; on the ordinary screen rows leaving the
  // very top are kept as scrollback. Down (n < 0) inserts blank ones.
  _scroll(n, from) {
    this._ensureRow(this._base + CLI_ROWS);
    for (let k = Math.min(Math.abs(n), CLI_ROWS); k > 0; k--) {
      const base = this._base;
      const first = base + from - 1;
      const last = base + this.bottom - 1;
      if (n < 0) {
        this.grid.splice(last, 1);
        this.grid.splice(first, 0, []);
      } else if (from === 1 && !this.main) {
        this.grid.splice(last + 1, 0, []);
        this.row += 1; // the cursor stays on the same visible row
      } else {
        this.grid.splice(first, 1);
        this.grid.splice(last, 0, []);
      }
    }
  }

  // Down one row, scrolling when the cursor is on the region's last one.
  _lineFeed() {
    const visible = this.row - this._base;
    if (visible === this.bottom) this._scroll(1, this.top);
    else if (visible < CLI_ROWS) this.row += 1;
    this._ensureRow(this.row);
  }

  // Up one row, scrolling the region down when the cursor is on its first one.
  _reverseLineFeed() {
    const visible = this.row - this._base;
    if (visible === this.top) this._scroll(-1, this.top);
    else if (visible > 1) this.row -= 1;
  }

  _saveCursor() {
    this.saved = { row: this.row - this._base, col: this.col, charsets: this.charsets.slice(), shift: this.shift };
  }

  _restoreCursor() {
    const s = this.saved || { row: 1, col: 1, charsets: ['B', 'B'], shift: 0 };
    this._moveTo(s.row, s.col);
    this.charsets = s.charsets.slice();
    this.shift = s.shift;
  }

  // Print one code point at the cursor.
  _print(ch) {
    if (this.charsets[this.shift] === '0') ch = CLI_LINE_DRAWING[ch] || ch;
    let line = this._ensureRow(this.row);
    if (ch > '\u02ff' && CLI_ZERO_WIDTH.test(ch)) {
      let k = Math.min(this.col - 2, line.length - 1);
      while (k > 0 && line[k] === '') k--;
      if (k >= 0) line[k] += ch;
      return;
    }
    const width = ch > '\u10ff' && CLI_DOUBLE_WIDTH.test(ch) ? 2 : 1;
    if (this.col + width - 1 > CLI_COLS) {
      line.wrapped = true;
      this._lineFeed();
      this.col = 1;
      line = this._ensureRow(this.row);
    }
    while (line.length < this.col - 1) line.push(' ');
    // Writing over one half of a double-width character blanks the other.
    if (line[this.col - 1] === '') line[this.col - 2] = ' ';
    if (line[this.col - 1 + width] === '') line[this.col - 1 + width] = ' ';
    line[this.col - 1] = ch;
    if (width === 2) line[this.col] = '';
    this.col += width;
    this.lastChar = ch;
    this.drawn = true;
  }

  // Blank the cells from index `from` up to `to` (exclusive) of one row.
  _blank(line, from, to) {
    if (!line) return;
    for (let k = from; k < Math.min(to, line.length); k++) line[k] = ' ';
    if (to >= CLI_COLS) line.wrapped = false;
  }

  // Interpret a CSI sequence. `body` is the text between ESC[ and the final
  // byte; `final` is that byte.
  _csi(body, final) {
    const priv = body[0] === '?';
    const params = priv ? body.slice(1) : body;
    // Other private prefixes (`ESC[>4;2m`) and intermediate bytes (`ESC[2 q`)
    // make a different command out of the same final byte; none moves text.
    if (!/^[0-9;:]*$/.test(params)) return;
    const nums = params.split(';').map((p) => parseInt(p, 10) || 0);
    if (final === 'h' || final === 'l') {
      if (priv) for (const mode of nums) this._mode(mode, final === 'h');
      return;
    }
    if (priv && final !== 'J' && final !== 'K') return;
    if (final === 'm') return; // colour
    const n = nums[0] || 1;
    const visible = this.row - this._base;
    // Any cursor or erase command cancels a wrap that is still waiting.
    const col = Math.min(this.col, CLI_COLS);
    const line = this._ensureRow(this.row);
    // Relative moves stop at the scroll region's edge when they start inside it.
    const up = Math.max(visible - n, visible >= this.top ? this.top : 1);
    const down = Math.min(visible + n, visible <= this.bottom ? this.bottom : CLI_ROWS);
    switch (final) {
      case 'H': case 'f': this._moveTo(n, nums[1] || 1); break;
      case 'A': this._moveTo(up, col); break;
      case 'B': case 'e': this._moveTo(down, col); break;
      case 'C': case 'a': this._moveTo(visible, col + n); break;
      case 'D': this._moveTo(visible, col - n); break;
      case 'E': this._moveTo(down, 1); break;
      case 'F': this._moveTo(up, 1); break;
      case 'G': case '`': this._moveTo(visible, n); break;
      case 'd': this._moveTo(n, col); break;
      case 'I': this._moveTo(visible, (Math.floor((col - 1) / 8) + n) * 8 + 1); break;
      case 'Z': this._moveTo(visible, (Math.ceil((col - 1) / 8) - n) * 8 + 1); break;
      case 'K': // erase in line
        this.col = col;
        this._blank(line, nums[0] ? 0 : col - 1, nums[0] === 1 ? col : CLI_COLS);
        break;
      case 'J': // erase in display
        this.col = col;
        if (nums[0] === 2 || nums[0] === 3) {
          this.grid = [];
          this.row = visible;
          this._ensureRow(this.row);
        } else if (nums[0] === 1) {
          for (let r = this._base; r < this.row - 1; r++) this._blank(this.grid[r], 0, CLI_COLS);
          this._blank(line, 0, col);
        } else {
          this._blank(line, col - 1, CLI_COLS);
          for (let r = this.row; r < this.grid.length; r++) this._blank(this.grid[r], 0, CLI_COLS);
        }
        break;
      case 'P': // delete characters: the rest of the line moves left
        this.col = col;
        line.splice(col - 1, n);
        break;
      case '@': // insert blanks: the rest of the line moves right
        this.col = col;
        if (line.length >= col) line.splice(col - 1, 0, ...Array(Math.min(n, CLI_COLS)).fill(' '));
        if (line.length > CLI_COLS) line.length = CLI_COLS;
        break;
      case 'X': // erase characters in place
        this.col = col;
        this._blank(line, col - 1, col - 1 + n);
        break;
      case 'b': // repeat the last character
        if (this.lastChar) for (let k = Math.min(n, CLI_COLS * CLI_ROWS); k > 0; k--) this._print(this.lastChar);
        break;
      case 'L': case 'M': // insert / delete lines
        if (visible < this.top || visible > this.bottom) break;
        if (final === 'M' && visible === 1 && !this.main) {
          // Deleted lines are gone; only scrolling makes scrollback.
          for (let k = Math.min(n, CLI_ROWS); k > 0; k--) {
            this._ensureRow(this._base + CLI_ROWS);
            this.grid.splice(this._base + this.bottom, 0, []);
            this.grid.splice(this.row - 1, 1);
          }
        } else this._scroll(final === 'L' ? -n : n, visible);
        this.col = 1;
        break;
      case 'S': this._scroll(n, this.top); break;
      case 'T': this._scroll(-n, this.top); break;
      case 'r': { // scroll region
        const bottom = Math.min(nums[1] || CLI_ROWS, CLI_ROWS);
        if (n >= bottom) break;
        this.top = n;
        this.bottom = bottom;
        this._moveTo(1, 1);
        break;
      }
      case 's': this._saveCursor(); break;
      case 'u': this._restoreCursor(); break;
      default: break; // window ops (t), reports (n, c), ...
    }
  }

  _mode(mode, on) {
    if (mode === 1049 || mode === 1047 || mode === 47) {
      if (on) this._enterFullScreen();
      else this.leaveFullScreen();
    } else if (mode === 1048) {
      if (on) this._saveCursor();
      else this._restoreCursor();
    } else if (mode === 2004 && on && this.drawn) {
      // Bracketed paste switched on: the shell's line editor is back. A program
      // that was killed never wrote `ESC[?1049l`, so its screen is dropped
      // here. vim switches it on too, but before it has drawn anything.
      this.leaveFullScreen();
    }
  }

  // A two-byte escape (`ESC x`), or one with a designator byte (`ESC ( x`).
  _escape(kind, designator) {
    switch (kind) {
      case '(': this.charsets[0] = designator; break;
      case ')': this.charsets[1] = designator; break;
      case '7': this._saveCursor(); break;
      case '8': this._restoreCursor(); break;
      case 'D': this._lineFeed(); break;
      case 'E': this._lineFeed(); this.col = 1; break;
      case 'M': this._reverseLineFeed(); break;
      case 'c': this._reset(); break;
      default: break; // keypad modes, other charsets, ...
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
          this._escape(kind, a[i + 2]);
          i += 3;
          continue;
        }
        this._escape(kind);
        i += 2;
        continue;
      }
      if (c >= '\u0080' && c <= '\u009f') { i += 1; continue; } // other C1 controls
      if (c === '\r') { this.col = 1; i += 1; continue; }
      if (c === '\n' || c === '\x0b' || c === '\x0c') {
        // A full-screen program runs the tty raw, where a line feed only goes down.
        // Elsewhere it also returns: a piped session sends no `\r` before it.
        this._lineFeed();
        this.col = this.main ? Math.min(this.col, CLI_COLS) : 1;
        i += 1;
        continue;
      }
      if (c === '\x08') { this.col = Math.max(1, Math.min(this.col, CLI_COLS) - 1); i += 1; continue; } // backspace
      if (c === '\t') { // to the next stop, one every 8 columns
        this.col = Math.min(CLI_COLS, (Math.floor((this.col - 1) / 8) + 1) * 8 + 1);
        i += 1;
        continue;
      }
      if (c === '\x0e' || c === '\x0f') { this.shift = c === '\x0e' ? 1 : 0; i += 1; continue; } // SO / SI
      if (c < ' ' || c === '\x7f') { i += 1; continue; } // drop other C0/DEL controls
      this._print(c);
      i += 1;
    }
  }

  // Render the screen as plain text: trailing spaces and the blank rows before
  // and after the text are dropped, blank rows inside it are kept.
  render() { return this._render(false).text; }

  // renderWithCursor() → { text, cursor, marks }
  //
  // The same text as render(), plus `cursor`: the index in `text` where the
  // terminal cursor sits, so the CLI modal's direct mode can draw a caret where
  // the shell will put the next character. The cursor's row is kept even when
  // it is blank (a fresh prompt line after `clear`), and padded out to the
  // cursor's column, so the index always lands on that row. `cursor` is -1 only
  // when the grid is empty and there is nothing to point into. `marks` are the
  // indexes of the lines the agent typed on.
  renderWithCursor() { return this._render(true); }

  _render(withCursor) {
    const cursorRow = withCursor && this.grid.length ? this.row - 1 : -1;
    const lines = [];
    const marks = [];
    let cursor = -1;
    let offset = 0; // where the current line starts in the text
    let blanks = 0; // blank lines held back until something follows them
    let s = '';
    let keep = 0; // the cursor's place in the line: trimming stops there
    let agent = false;
    let held = false; // this line has the cursor, so it is kept when blank
    for (let r = 0; r < this.grid.length; r++) {
      const line = this.grid[r];
      if (r === cursorRow) {
        const at = this.col - 1;
        let before = line.slice(0, at).join('');
        if (at > line.length) before += ' '.repeat(at - line.length);
        keep = s.length + before.length;
        s += before + line.slice(at).join('');
        held = true;
      } else {
        s += line.join('');
      }
      if (line.agent) agent = true;
      if (line.wrapped && r + 1 < this.grid.length) continue;
      s = s.slice(0, keep) + s.slice(keep).trimEnd();
      if (s.length || held) {
        if (lines.length) for (; blanks > 0; blanks--) { lines.push(''); offset += 1; }
        blanks = 0;
        if (held) cursor = offset + keep;
        if (agent) marks.push(lines.length);
        lines.push(s);
        offset += s.length + 1;
      } else {
        blanks += 1;
      }
      s = '';
      keep = 0;
      agent = false;
      held = false;
    }
    this.lastAgentLines = marks;
    return { text: lines.join('\n'), cursor, marks };
  }
}
