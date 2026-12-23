// mouaif web — Chat tool result preview renderers
//
// For each known tool name, render a structured preview of the
// result. Pure DOM (no Preact) so the SSE hot path stays as cheap
// as a textContent assignment. The subagent tool gets a separate
// chat-style render via renderSubagentChat in transcript.js.

import {
  coerceToolResult,
  formatBytes,
  formatReadableToolResult,
  formatToolArgsFull,
  isLongToolRequest,
  isSubagentTool,
  normalizeToolName,
  parsePlainFileToolResult,
  scheduleView
} from './tools.js';
import { modelLabel } from '../../api.js';
import { openBackLayer } from '../../backLayers.js';
import { renderSettingsChanges } from './settingsChanges.js';
import { renderToolData } from './toolData.js';
// Caps for the expanded write_file content preview. The tool itself
// allows a 1 MB write; painting that as one text node would jank the
// expand, so the preview truncates and says so.
const MAX_WRITE_PREVIEW_LINES = 2000;
const MAX_WRITE_PREVIEW_CHARS = 200000;

// renderToolMeta(parent, items)
//
// Render the small "file.ts · 12 lines" header above a preview.
function renderToolMeta(parent, items) {
  const meta = document.createElement('div');
  meta.className = 'tool-preview__meta';
  meta.textContent = items.filter(Boolean).join(' · ');
  parent.appendChild(meta);
}

// appendToolArgs(body, args, name)
//
// Append the folded full request when the card head cannot carry it. Shared by
// every tool preview renderer, including errors and nested subagent rows.
function appendToolArgs(body, args, name) {
  if (args == null) return null;
  const block = buildToolArgs(args, name);
  if (block) body.appendChild(block);
  return block;
}

// buildToolArgs(args, name) -> Element | null
//
// The folded "show full request" disclosure for a request too long for the
// head. An ordinary request returns null: the head of an open card already
// shows it in full (expandedHeadArgs), and a second copy above the result
// only pushed the output down. A delegated run's head always stays on one
// line, so its request keeps the block whatever its length.
export function buildToolArgs(args, name) {
  if (args == null) return null;
  const full = formatToolArgsFull(args, name);
  if (!full || (!isLongToolRequest(full) && !isSubagentTool(name))) return null;
  const wrap = document.createElement('details');
  wrap.className = 'tool-preview__args';
  const label = document.createElement('summary');
  label.className = 'tool-preview__meta';
  label.textContent = (name === 'shell' ? 'Command' : 'Arguments') + ' · show full request';
  const pre = createPreviewPre(full, 'tool-preview__pre tool-preview__pre--args');
  wrap.appendChild(label);
  wrap.appendChild(pre);
  return wrap;
}

// createPreviewPre(text, className)
//
// Build a <pre> without appending it, so a renderer can place it in the
// exact order it wants (an expanded shell card puts the command above the
// output).
function createPreviewPre(text, className) {
  const pre = document.createElement('pre');
  pre.className = className || 'tool-preview__pre';
  pre.textContent = text || '';
  return pre;
}

// renderPreviewPre(parent, text, className)
//
// Render a <pre> with the right class. Shared by every preview.
function renderPreviewPre(parent, text, className) {
  const pre = createPreviewPre(text, className);
  parent.appendChild(pre);
  return pre;
}

// renderDiffPreview(parent, text)
//
// Render a unified diff as a simple line-by-line HTML preview
// (gutter number + line text). CodeMirror is only used inside the
// file editor; the chat preview is plain DOM.
function renderDiffPreview(parent, text) {
  const host = document.createElement('div');
  host.className = 'tool-preview__diff';
  const raw = text == null ? '' : String(text);
  const lines = raw ? raw.split('\n') : ['(edit applied)'];
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    const line = document.createElement('div');
    let kind = 'ctx';
    if (lineText.startsWith('+') && !lineText.startsWith('+++')) kind = 'add';
    else if (lineText.startsWith('-') && !lineText.startsWith('---')) kind = 'del';
    else if (lineText.startsWith('@@')) kind = 'hunk';
    else if (lineText.startsWith('---') || lineText.startsWith('+++')) kind = 'meta';
    line.className = 'tool-preview__diff-line tool-preview__diff-line--' + kind;

    const gutter = document.createElement('span');
    gutter.className = 'tool-preview__diff-gutter';
    gutter.textContent = String(i + 1);
    const code = document.createElement('span');
    code.className = 'tool-preview__diff-code';
    code.textContent = lineText || ' ';
    line.appendChild(gutter);
    line.appendChild(code);
    host.appendChild(line);
  }
  parent.appendChild(host);
  return host;
}

// imageBlockToElement(block) -> HTMLImageElement | null
//
// Render an MCP image content block. Supports both base64 (data +
// mimeType) and direct URL payloads.
function imageBlockToElement(block) {
  const data = block && (block.data || block.base64);
  const mimeType = (block && (block.mimeType || block.mime_type || block.mediaType || block.media_type)) || 'image/png';
  let src = block && (block.url || block.uri);
  if (!src && typeof data === 'string' && data) {
    src = data.startsWith('data:') ? data : ('data:' + mimeType + ';base64,' + data);
  }
  if (!src) return null;
  const img = document.createElement('img');
  img.className = 'tool-card__image';
  img.src = src;
  img.alt = 'MCP image result';
  img.loading = 'lazy';
  return img;
}

// resourceImageBlock(block) -> normalized image block | null
//
// MCP `resource` content blocks can carry an image blob
// ({ type:'resource', resource:{ blob, mimeType:'image/*' } }). Map
// those to the shape imageBlockToElement understands so they render
// inline instead of as a JSON stub.
function resourceImageBlock(block) {
  const res = block && block.resource;
  if (!res || typeof res !== 'object') return null;
  const mimeType = res.mimeType || res.mime_type || res.mediaType || res.media_type || '';
  if (!/^image\//i.test(mimeType)) return null;
  const data = res.blob || res.data || res.base64;
  if (typeof data !== 'string' || !data) return null;
  return { type: 'image', data, mimeType };
}

// renderReadFileToolResult(body, r)
//
// Text reads show the body. An image read shows the picture itself: the
// tool attaches the file's pixels as an `image` content block, so the card
// renders exactly what the model received. Tapping it opens a full-screen
// lightbox — the inline thumbnail is capped at 220 px, which is too small
// to read a screenshot on a phone.
function renderReadFileToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--file');
  if (typeof r === 'string') r = parsePlainFileToolResult(r);
  if (!r || r.error) {
    appendToolArgs(body, args, 'read_file');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  const meta = [];
  meta.push(r.relPath || r.path);
  if (r.kind === 'image') {
    meta.push(r.mimeType || 'image');
    if (r.bytes != null) meta.push(formatBytes(r.bytes));
    renderToolMeta(body, meta);
    appendToolArgs(body, args, 'read_file');
    return renderReadFileImage(body, r);
  }
  if (r.startLine != null && r.endLine != null) {
    meta.push('lines ' + r.startLine + '-' + r.endLine + (r.totalLines ? ' / ' + r.totalLines : ''));
  }
  if (r.truncated) meta.push('truncated');
  renderToolMeta(body, meta);
  appendToolArgs(body, args, 'read_file');
  renderPreviewPre(body, r.body || '', 'tool-preview__pre tool-preview__pre--content');
}

// zoomableImage(img, label, opts) -> HTMLButtonElement
//
// Wrap an inline image in a button that opens it in the full-screen lightbox.
// Every inline tool image goes through here — read_file images, and the
// image / image-resource blocks an MCP (or any generic) tool returns — because
// the inline thumbnail is capped at 220 px, too small to read a screenshot,
// chart or diagram on a phone.
//
// `opts` tunes the wrapper for the caller:
//   - `buttonClass` overrides the tool-card button class (a chat bubble uses
//     its own so the thumbnail keeps the message layout).
//   - `imgClass` overrides the classes forced onto the image; pass `null` to
//     leave the caller's own class untouched.
function zoomableImage(img, label, opts) {
  const options = opts || {};
  if (options.imgClass === null) {
    img.classList.add('tool-card__image--zoomable');
  } else {
    img.className = options.imgClass || 'tool-card__image tool-card__image--zoomable';
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = options.buttonClass || 'tool-card__image-button';
  button.setAttribute('aria-label', 'Open ' + (label || 'image') + ' full screen');
  button.appendChild(img);
  button.addEventListener('click', () => openImageLightbox(img.src, img.alt));
  return button;
}

// renderReadFileImage(body, r)
//
// The pixels live in the result's `content` array (the same block shape an
// MCP image result uses). When the result reached the UI as plain text —
// subagent-nested rows, a replayed transcript — the base64 is gone, so the
// card says so instead of pretending the picture is there.
function renderReadFileImage(body, r) {
  const block = Array.isArray(r.content)
    ? r.content.find((c) => c && (c.type === 'image' || c.mimeType))
    : null;
  const img = block ? imageBlockToElement(block) : null;
  if (!img) {
    return renderPreviewPre(body, 'Image bytes are not part of this result.', 'tool-preview__pre');
  }
  img.alt = 'Image ' + (r.relPath || '');
  body.appendChild(zoomableImage(img, r.relPath || 'image'));
  const note = document.createElement('div');
  note.className = 'tool-preview__image-note';
  note.textContent = 'Sent to the model as an image.';
  body.appendChild(note);
}

// openImageLightbox(src, alt)
//
// Full-screen viewer for a tool-card image, plain DOM so it works from the
// transcript's hot path. Closes on the button, on Escape, and on a tap
// outside the picture; the close target is 44 px so it works one-handed.
//
// The overlay lives at the document root, OUTSIDE the chat view, so unmounting
// the chat does not remove it — and nothing here is owned by Preact. Navigating
// away with it open (browser Back, a route change) used to leave a fixed,
// full-viewport cover on top of the next screen with its keydown listener still
// armed: every later open stacked another overlay and another listener. The
// teardown is therefore published as a cancelable window event the chat view
// fires on unmount, so the viewer has no import dependency on the app router.
const LIGHTBOX_TEARDOWN_EVENT = 'mouaif:teardown-lightbox';
function openImageLightbox(src, alt) {
  if (!src) return;
  // Only one lightbox at a time: a second open replaces the first (and drops
  // the listener with it) instead of covering it.
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try { window.dispatchEvent(new CustomEvent(LIGHTBOX_TEARDOWN_EVENT)); } catch { /* pre-CustomEvent host */ }
  }
  const overlay = document.createElement('div');
  overlay.className = 'image-lightbox';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', alt || 'Image');
  const picture = document.createElement('img');
  picture.className = 'image-lightbox__image';
  picture.src = src;
  picture.alt = alt || '';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'image-lightbox__close';
  close.setAttribute('aria-label', 'Close image');
  close.textContent = '✕';
  const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
  // The system Back closes the viewer instead of leaving the chat.
  let releaseBack = null;
  function dismiss() {
    if (releaseBack) { releaseBack(); releaseBack = null; }
    document.removeEventListener('keydown', onKey);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(LIGHTBOX_TEARDOWN_EVENT, dismiss);
    }
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  }
  overlay.addEventListener('click', (e) => { if (e.target === overlay) dismiss(); });
  close.addEventListener('click', dismiss);
  document.addEventListener('keydown', onKey);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(LIGHTBOX_TEARDOWN_EVENT, dismiss);
  }
  overlay.appendChild(picture);
  overlay.appendChild(close);
  document.body.appendChild(overlay);
  releaseBack = openBackLayer(dismiss);
}

// teardownImageLightbox()
//
// Drop any open tool-card image viewer. Called by the chat view's unmount
// cleanup so a viewer left open cannot outlive the transcript that opened it.
export function teardownImageLightbox() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try { window.dispatchEvent(new CustomEvent(LIGHTBOX_TEARDOWN_EVENT)); } catch { /* nothing to tear down */ }
}

// renderListFilesToolResult(body, r)
//
// Grouped by directory: one small dir label per group, then one line
// per file with just the basename. Fewer DOM nodes and no repeated
// path prefix on every row.
function renderListFilesToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--list');
  if (typeof r === 'string') r = parsePlainFileToolResult(r);
  if (!r || r.error) {
    appendToolArgs(body, args, 'list_files');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  const meta = [];
  const pat = (r && r.pattern) || (args && typeof args === 'object' ? args.pattern : '');
  meta.push(pat ? ('pattern ' + pat) : 'all text and image files');
  if (Array.isArray(r.entries)) {
    meta.push(r.entries.length + ' shown');
    if (r.total != null && r.total !== r.entries.length) meta.push(r.total + ' total'); // legacy results only
  }
  if (r.skipped) meta.push(r.skipped + ' skipped');
  if (r.truncated) meta.push('capped');
  renderToolMeta(body, meta);
  appendToolArgs(body, args, 'list_files');
  if (!Array.isArray(r.entries)) {
    const lines = String(r.body || '').split('\n');
    return renderPreviewPre(body, lines.length && lines[0] ? lines.join('\n') : '(no matching files)', 'tool-preview__pre');
  }
  if (!r.entries.length) return renderPreviewPre(body, '(no matching files)', 'tool-preview__pre');
  const wrap = document.createElement('div');
  wrap.className = 'tool-preview__grouped';
  const sorted = [...r.entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  let currentDir = null;
  let dirLabel = null;
  let list = null;
  for (const e of sorted) {
    const p = String(e.path || '');
    const slash = p.lastIndexOf('/');
    const dir = slash === -1 ? '.' : p.slice(0, slash);
    const name = slash === -1 ? p : p.slice(slash + 1);
    if (dir !== currentDir) {
      currentDir = dir;
      dirLabel = document.createElement('div');
      dirLabel.className = 'tool-preview__dir';
      dirLabel.textContent = dir === '.' ? '' : dir + '/';
      wrap.appendChild(dirLabel);
      list = document.createElement('div');
      list.className = 'tool-preview__group';
      wrap.appendChild(list);
    }
    const row = document.createElement('div');
    row.className = 'tool-preview__file';
    row.textContent = e.image ? (name + ' (image)') : name;
    list.appendChild(row);
  }
  body.appendChild(wrap);
}

// renderSearchFilesToolResult(body, r)
//
// Grouped by file: one path label per file, then "line: text" rows.
//
// `args` is the call's own arguments. The result carries the query but not
// the scope it ran against, so the meta line named only half the call
// (`search foo`) — a search restricted to one directory read exactly like a
// project-wide one. The `path` the model passed is shown here, from the
// args when they are available (the result itself has no such field).
function renderSearchFilesToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--list');
  if (typeof r === 'string') r = parsePlainFileToolResult(r);
  if (!r || r.error) {
    appendToolArgs(body, args, 'search_files');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  const meta = [];
  const scope = args && typeof args === 'object' ? String(args.path || '').trim() : '';
  const include = args && typeof args === 'object' ? String(args.include || '').trim() : '';
  if (scope) meta.push('in ' + scope);
  if (include) meta.push(include);
  meta.push(r.query ? ('search ' + r.query) : 'no query');
  if (Array.isArray(r.matches)) meta.push(r.matches.length + ' matches');
  if (r.filesScanned != null) meta.push(r.filesScanned + ' files');
  if (r.truncated) meta.push('capped');
  renderToolMeta(body, meta);
  appendToolArgs(body, args, 'search_files');
  if (!Array.isArray(r.matches)) {
    const lines = String(r.body || '').split('\n');
    return renderPreviewPre(body, lines.length && lines[0] ? lines.join('\n') : '(no matches)', 'tool-preview__pre');
  }
  if (!r.matches.length) return renderPreviewPre(body, '(no matches)', 'tool-preview__pre');
  const wrap = document.createElement('div');
  wrap.className = 'tool-preview__grouped';
  let currentPath = null;
  let list = null;
  for (const m of r.matches) {
    if (m.path !== currentPath) {
      currentPath = m.path;
      const dirLabel = document.createElement('div');
      dirLabel.className = 'tool-preview__dir';
      dirLabel.textContent = currentPath || '';
      wrap.appendChild(dirLabel);
      list = document.createElement('div');
      list.className = 'tool-preview__group';
      wrap.appendChild(list);
    }
    const row = document.createElement('div');
    row.className = 'tool-preview__match';
    const lineNo = document.createElement('span');
    lineNo.className = 'tool-preview__match-line';
    lineNo.textContent = String(m.line);
    const text = document.createElement('span');
    text.className = 'tool-preview__match-text';
    text.textContent = m.text || '';
    row.appendChild(lineNo);
    row.appendChild(text);
    list.appendChild(row);
  }
  body.appendChild(wrap);
}

// renderEditFileToolResult(body, r)
function renderEditFileToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--diff');
  if (typeof r === 'string') r = parsePlainFileToolResult(r);
  if (!r || r.error) {
    appendToolArgs(body, args, 'edit_file');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  const meta = [r.relPath || r.path];
  if (r.addedChars != null) {
    meta.push('+' + r.addedChars + (r.removedChars != null ? ' / -' + r.removedChars : '') + ' chars');
  } else if (r.bytesWritten != null) {
    meta.push('+' + r.bytesWritten + 'B' + (r.replacedBytes != null ? ' / -' + r.replacedBytes + 'B' : ''));
  }
  renderToolMeta(body, meta);
  appendToolArgs(body, args, 'edit_file');
  renderDiffPreview(body, r.diff || '(edit applied)');
}

// renderWriteFileToolResult(body, r, args)
//
// The result object carries metadata only (path, chars, lines), so the
// written content shown when the card is expanded comes from the call's
// arguments (`content`). When the arguments were lost — a result with no
// matching call row, or a nested preview with no call data — the card
// falls back to the plain "write complete" line.
function renderWriteFileToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--file');
  if (typeof r === 'string') r = parsePlainFileToolResult(r);
  if (!r || r.error) {
    appendToolArgs(body, args, 'write_file');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  const writeMeta = [r.relPath || r.path];
  if (r.chars != null) writeMeta.push(r.chars + ' chars' + (r.lines != null ? ' · ' + r.lines + ' lines' : ''));
  else if (r.bytesWritten != null) writeMeta.push(r.bytesWritten + 'B');
  else if (r.size != null) writeMeta.push(r.size + 'B');
  renderToolMeta(body, writeMeta);
  appendToolArgs(body, args, 'write_file');
  const content = args && typeof args.content === 'string' ? args.content : '';
  if (!content) return renderPreviewPre(body, 'write complete', 'tool-preview__pre');
  renderPreviewPre(body, writeContentPreview(content), 'tool-preview__pre tool-preview__pre--content');
}

// writeContentPreview(content) -> string
//
// Cap what one expanded write_file card paints. The write itself is
// capped server-side by `fileWriteMaxBytes` (1 MB default); rendering a
// file that size as a single text node janks the frame, so the preview
// stops at MAX_WRITE_PREVIEW_LINES / MAX_WRITE_PREVIEW_CHARS and says so.
function writeContentPreview(content) {
  const text = String(content);
  const lines = text.split('\n');
  if (lines.length <= MAX_WRITE_PREVIEW_LINES && text.length <= MAX_WRITE_PREVIEW_CHARS) return text;
  let kept = lines.slice(0, MAX_WRITE_PREVIEW_LINES).join('\n');
  if (kept.length > MAX_WRITE_PREVIEW_CHARS) kept = kept.slice(0, MAX_WRITE_PREVIEW_CHARS);
  return kept + '\n… preview truncated (' + lines.length + ' lines, ' + text.length + ' chars written)';
}

// Timeouts and cancellations can carry both an error and captured output.
function shellOutput(r) {
  const lines = [];
  if (r?.error) lines.push(formatReadableToolResult(r));
  if (r?.stdout) lines.push(r.stdout);
  if (r?.stdout && r.stderr) lines.push('── stderr ──');
  if (r?.stderr) lines.push(r.stderr);
  if (lines.length) return lines.join('\n\n');
  if (r?.async) return 'Running in the background. Output: ' + (r.logPath || 'log unavailable');
  if (r?.exitCode != null) return '(exit ' + r.exitCode + ', no output)';
  return formatReadableToolResult(r) || '(no output)';
}

function renderShellToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--terminal');
  if (typeof r === 'string') r = coerceToolResult(r, 'shell');
  const cmdArgs = buildToolArgs(args, 'shell');
  if (cmdArgs) body.classList.add('tool-preview--with-args');

  renderToolMeta(body, [
    r?.identity, r?.code,
    r?.async ? 'PID ' + (r.pid ?? '?') : null,
    r?.exitCode != null ? 'exit ' + r.exitCode : null,
    r?.durationMs != null ? r.durationMs + 'ms' : null,
    r?.stdout ? r.stdout.length + ' chars out' : null,
    r?.stderr ? r.stderr.length + ' chars err' : null
  ]);
  if (cmdArgs) body.appendChild(cmdArgs);

  renderPreviewPre(body, shellOutput(r), 'tool-preview__terminal');
}

// renderWebpreviewToolResult(body, r)
//
// The screenshot is a user-facing preview, not model feedback. It lives in
// the dock above the composer; the card keeps only a short status so image
// bytes never become part of the scrolling transcript.
//
// This renderer does NOT publish to the dock. appendToolResultCard already
// publishes when the result lands, and this body is built lazily on the
// user's first expand — publishing here meant that opening an OLD webpreview
// card swapped the dock back to that stale capture.
function renderWebpreviewToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--webpreview');
  if (typeof r === 'string') r = coerceToolResult(r, 'webpreview');
  if (!r || r.error) {
    appendToolArgs(body, args, 'webpreview');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  // The screenshot itself lives in the dock above the composer, so this card
  // has only a status line — and without the URL that status says nothing
  // about WHICH page was captured. The URL is not part of the result either;
  // it is the call's own argument, so it is rendered here.
  const url = (r && typeof r.url === 'string' && r.url)
    || (args && typeof args === 'object' ? args.url : '');
  const meta = [];
  if (url) meta.push(url);
  meta.push(r.mode === 'live' ? 'live' : 'screenshot');
  renderToolMeta(body, meta);
  appendToolArgs(body, args, 'webpreview');
  renderPreviewPre(body, r.mode === 'live' ? 'Live preview open for the user.' : 'Preview ready for the user.', 'tool-preview__pre');
}

// appendRawResult(body, r)
//
// The folded, bounded JSON under a structured view. Built on first open.
function appendRawResult(body, r) {
  const details = document.createElement('details');
  details.className = 'tool-preview__structured';
  const summary = document.createElement('summary');
  summary.textContent = 'Raw result';
  details.appendChild(summary);
  let built = false;
  details.addEventListener('toggle', () => {
    if (built || !details.open) return;
    built = true; renderPreviewPre(details, formatReadableToolResult(r, true), 'tool-preview__pre');
  });
  body.appendChild(details);
}

// parseJsonBlock(text) -> object | null
//
// Many MCP tools answer with JSON inside a text block.
function parseJsonBlock(text) {
  if (text.length > MAX_WRITE_PREVIEW_CHARS || !/^\s*[[{]/.test(text)) return null;
  try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

// isTextResult(r) -> boolean
//
// A result whose answer is its text: a plain string, an error, captured
// output, or an object holding nothing but one text field.
function isTextResult(r) {
  if (!r || typeof r !== 'object') return true;
  if (Array.isArray(r)) return false;
  if (r.error || typeof r.stdout === 'string' || typeof r.stderr === 'string') return true;
  const keys = Object.keys(r).filter((k) => k !== 'ok');
  return keys.length === 1 && (typeof r.output === 'string' || typeof r.text === 'string');
}

function renderDataResult(body, r) {
  const view = renderToolData(body, r);
  if (view.empty) renderPreviewNote(body, 'No output.');
  if (view.partial && !view.empty) appendRawResult(body, r);
}

function renderPreviewNote(body, text) {
  const note = document.createElement('div');
  note.className = 'tool-preview__note';
  note.textContent = text;
  body.appendChild(note);
}

// renderGenericToolResult(body, r, args)
//
// Fallback for tools without a dedicated renderer (MCP tools, etc.).
// Structured data goes through the shared data view (toolData.js); an MCP
// `content` array renders its blocks in order: text, JSON text as data,
// images, and resource stubs.
//
// `args` is the call's own arguments, used for the folded long request.
function renderGenericToolResult(body, r, args, toolName) {
  body.classList.add('tool-preview');
  const argsBlock = args != null ? buildToolArgs(args, toolName || null) : null;
  if (argsBlock) body.appendChild(argsBlock);
  if (r && Array.isArray(r.content) && (r.content.length || !r.error)) {
    let lines = [];
    const flush = () => {
      const text = lines.join('\n');
      if (text.trim()) renderPreviewPre(body, text, 'tool-preview__pre');
      lines = [];
    };
    for (const c of r.content) {
      const data = c && typeof c.text === 'string' ? parseJsonBlock(c.text) : null;
      if (data) { flush(); renderDataResult(body, data); }
      else if (c && typeof c.text === 'string') lines.push(c.text);
      else if (c && c.type === 'image') {
        const img = imageBlockToElement(c);
        if (img) { flush(); body.appendChild(zoomableImage(img, 'image result')); }
        else lines.push('[image]');
      } else if (c && c.type === 'resource') {
        const imgBlock = resourceImageBlock(c);
        const img = imgBlock && imageBlockToElement(imgBlock);
        if (img) { flush(); body.appendChild(zoomableImage(img, (c.resource && c.resource.uri) || 'image resource')); }
        else lines.push('[resource] ' + JSON.stringify(c.resource || c));
      }
      else lines.push(String(c && (c.text || c.type) || c));
    }
    flush();
    if (body.childElementCount === (argsBlock ? 1 : 0)) renderPreviewNote(body, 'No output.');
    return;
  }
  if (!isTextResult(r)) return renderDataResult(body, r);
  const preview = formatReadableToolResult(r);
  if (!preview.trim()) return renderPreviewNote(body, 'No output.');
  const capped = preview.length > 16000;
  renderPreviewPre(body, capped ? preview.slice(0, 16000) + '\n[preview capped — open Raw result]' : preview, 'tool-preview__pre');
  const detail = r && typeof r === 'object' && Object.keys(r).some((k) => !['ok', 'error', 'code', 'stdout', 'stderr', 'output', 'text'].includes(k));
  if (r && typeof r === 'object' && (capped || detail)) appendRawResult(body, r);
}

// renderMouaifToolResult(body, r, args, name)
//
// `mouaif` results are heterogeneous (a chat list, a settings object, an
// attachment ack). One shape is worth its own rendering: a chat list is
// what the user asks for most, and the raw JSON of 20 chats is unreadable
// on a phone. Everything else falls through to the generic JSON preview.
function renderMouaifToolResult(body, r, args, name) {
  if (typeof r === 'string') r = coerceToolResult(r, name || 'mouaif');
  if (r && Array.isArray(r.chats)) {
    body.classList.add('tool-preview', 'tool-preview--mouaif');
    if (args != null) {
      const block = buildToolArgs(args, name || 'mouaif');
      if (block) body.appendChild(block);
    }
    if (!r.chats.length) {
      const empty = document.createElement('div');
      empty.className = 'tool-preview__note';
      empty.textContent = 'No matching chats.';
      body.appendChild(empty);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'tool-preview__chats';
    for (const c of r.chats) {
      if (!c || typeof c !== 'object') continue;
      const row = document.createElement('li');
      row.className = 'tool-preview__chat';
      const title = document.createElement('span');
      title.className = 'tool-preview__chat-title';
      title.textContent = String(c.title || c.id || 'chat');
      const meta = document.createElement('span');
      meta.className = 'tool-preview__chat-meta';
      meta.textContent = [modelLabel(c.modelId, c.providerId) || 'no model', c.draftSnippet || null]
        .filter(Boolean).join(' \u00b7 ');
      row.appendChild(title);
      row.appendChild(meta);
      list.appendChild(row);
    }
    body.appendChild(list);
    const total = Number.isFinite(r.total) ? r.total : null;
    const note = document.createElement('div');
    note.className = 'tool-preview__note';
    note.textContent = (r.returned != null ? r.returned + ' shown' : '')
      + (total != null ? ' of ' + total + ' chats' : '');
    body.appendChild(note);
    return;
  }
  renderGenericToolResult(body, r, args, name);
}

// renderSettingsToolResult(body, r) -> boolean
//
// update_settings (or `mouaif` settings_update): the change list as settings
// rows (./settingsChanges.js), with the raw result folded underneath. Returns
// false when the result has no change list, so an error or an old transcript
// keeps the generic preview.
function renderSettingsToolResult(body, r, args, name) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.changes)) return false;
  appendToolArgs(body, args, name || 'update_settings');
  if (!renderSettingsChanges(body, r)) return false;
  appendRawResult(body, r);
  return true;
}

// renderTaskToolResult(body, r)
//
// Renders a task card with title, description, and progress bar.
// Supports both single-task results and task list results.
function renderTaskToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--task');
  if (typeof r === 'string') {
    try { r = JSON.parse(r); } catch { return renderPreviewPre(body, r, 'tool-preview__pre'); }
  }
  if (!r || r.error) {
    appendToolArgs(body, args, 'task');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  appendToolArgs(body, args, 'task');

  // Task list
  if (Array.isArray(r.tasks)) {
    if (!r.tasks.length) {
      body.innerHTML = '<div class="tool-preview__task-empty">No tasks yet.</div>';
      return;
    }
    const list = document.createElement('div');
    list.className = 'tool-preview__task-list';
    for (const t of r.tasks) {
      const item = document.createElement('div');
      item.className = 'tool-preview__task-item tool-preview__task-item--' + (t.status === 'completed' ? 'done' : 'progress');
      const check = document.createElement('span');
      check.className = 'tool-preview__task-check';
      check.textContent = t.status === 'completed' ? '✓' : '○';
      const label = document.createElement('span');
      label.className = 'tool-preview__task-label';
      label.textContent = t.title;
      item.appendChild(check);
      item.appendChild(label);
      if (t.status !== 'completed' && t.total > 0) {
        const bar = document.createElement('div');
        bar.className = 'tool-preview__task-bar';
        const fill = document.createElement('div');
        fill.className = 'tool-preview__task-bar-fill';
        const pct = Math.min(100, Math.max(0, Math.round((t.current / t.total) * 100)));
        fill.style.width = pct + '%';
        bar.appendChild(fill);
        item.appendChild(bar);
        const stat = document.createElement('div');
        stat.className = 'tool-preview__task-stat';
        stat.textContent = t.current + ' / ' + t.total;
        item.appendChild(stat);
      }
      if (t.description) {
        const desc = document.createElement('div');
        desc.className = 'tool-preview__task-desc';
        desc.textContent = t.description;
        item.appendChild(desc);
      }
      list.appendChild(item);
    }
    body.appendChild(list);
    return;
  }

  // Single task result (created / updated / completed)
  const task = r.task;
  if (!task) return renderGenericToolResult(body, r);
  const container = document.createElement('div');
  container.className = 'tool-preview__task-item tool-preview__task-item--' + (task.status === 'completed' ? 'done' : 'progress');
  const check = document.createElement('span');
  check.className = 'tool-preview__task-check';
  check.textContent = task.status === 'completed' ? '✓' : '○';
  const inner = document.createElement('div');
  inner.className = 'tool-preview__task-inner';
  const title = document.createElement('div');
  title.className = 'tool-preview__task-label';
  title.textContent = task.title;
  inner.appendChild(title);
  if (task.status !== 'completed' && task.total > 0) {
    const bar = document.createElement('div');
    bar.className = 'tool-preview__task-bar';
    const fill = document.createElement('div');
    fill.className = 'tool-preview__task-bar-fill';
    const pct = Math.min(100, Math.max(0, Math.round((task.current / task.total) * 100)));
    fill.style.width = pct + '%';
    bar.appendChild(fill);
    inner.appendChild(bar);
    const stat = document.createElement('div');
    stat.className = 'tool-preview__task-stat';
    stat.textContent = task.current + ' / ' + task.total;
    inner.appendChild(stat);
  }
  if (task.description) {
    const desc = document.createElement('div');
    desc.className = 'tool-preview__task-desc';
    desc.textContent = task.description;
    inner.appendChild(desc);
  }
  container.appendChild(check);
  container.appendChild(inner);
  body.appendChild(container);
}

// Grouped results reuse the single-file previews in a mobile-first stack.
export function renderFileBatchToolResult(body, r, name, args) {
  if (!r || !Array.isArray(r.results)) {
    appendToolArgs(body, args, name);
    return renderPreviewPre(body, formatReadableToolResult(r));
  }
  renderToolMeta(body, [(r.succeededCount || 0) + ' succeeded', (r.failedCount || 0) + ' failed']);
  appendToolArgs(body, args, name);
  const argItems = args && typeof args === 'object'
    ? (Array.isArray(args[name === 'group_read' ? 'files' : 'edits']) ? args[name === 'group_read' ? 'files' : 'edits'] : null)
    : null;
  for (let i = 0; i < r.results.length; i++) {
    const entry = r.results[i];
    const entryArgs = argItems && argItems[entry.index != null ? entry.index : i] ? argItems[entry.index != null ? entry.index : i] : null;
    const section = document.createElement('div');
    body.appendChild(section);
    if (!entry.ok) {
      renderToolMeta(section, [entry.path || (entryArgs && (entryArgs.path || entryArgs.file)) || 'Invalid entry', 'failed']);
      renderPreviewPre(section, formatReadableToolResult(entry.result));
    } else if (name === 'group_read') {
      renderReadFileToolResult(section, entry.result, null);
    } else {
      renderEditFileToolResult(section, entry.result, null);
    }
  }
}

// renderGroupCliToolResult(body, r, args)
//
// The expanded body of a `group_cli` batch: one section per command, in
// entry order, each with its own status line and terminal output — the same
// shape the grouped file tools use for their per-entry sections, so a batch
// reads the same way whichever kind of work it grouped. A still-running
// background entry gets a hint instead of output, because its output lives
// in the log file the section names.
export function renderGroupCliToolResult(body, r, args) {
  body.classList.add('tool-preview', 'tool-preview--terminal');
  if (typeof r === 'string') r = coerceToolResult(r, 'group_cli');
  if (!r || r.error) {
    appendToolArgs(body, args, 'group_cli');
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__pre');
  }
  const results = Array.isArray(r.results) ? r.results : [];
  renderToolMeta(body, [
    (r.succeededCount || 0) + ' succeeded',
    (r.failedCount || 0) + ' failed',
    r.runningCount ? r.runningCount + ' running' : null,
    r.durationMs != null ? r.durationMs + 'ms' : null
  ]);
  appendToolArgs(body, args, 'group_cli');
  if (!results.length) return renderPreviewPre(body, '(no entries)', 'tool-preview__pre');
  for (const entry of results) {
    const section = document.createElement('div');
    section.className = 'tool-preview__batch-entry';
    body.appendChild(section);
    const result = entry.result || {};
    const head = (entry.index + 1) + '. ' + (entry.label || entry.cmd || 'command');
    if (result.async === true && result.status === 'running') {
      renderToolMeta(section, [head, 'background', result.pid != null ? 'pid ' + result.pid : null]);
      renderPreviewPre(section, 'Running in the background. Output: '
        + (result.logPath || 'log unavailable') + '\nRead it with read_file when you need it.',
      'tool-preview__pre');
      continue;
    }
    if (!entry.ok) {
      renderToolMeta(section, [head, 'failed']);
      renderPreviewPre(section, shellOutput(result), 'tool-preview__pre');
      if (result.logPath) renderToolMeta(section, ['log: ' + result.logPath]);
      continue;
    }
    renderToolMeta(section, [head, 'exit ' + (result.exitCode ?? 0), result.durationMs != null ? result.durationMs + 'ms' : null]);
    renderPreviewPre(section, shellOutput(result), 'tool-preview__pre');
  }
}

// renderCliTerminalResult(body, r, args, name)
//
// cli_send / cli_read: the agent working in the user's own terminal. A send
// shows what was typed and what came back, in the same terminal box as a
// shell card, so the transcript says exactly what the agent did there.
export function renderCliTerminalResult(body, r, args, name) {
  body.classList.add('tool-preview', 'tool-preview--terminal');
  if (typeof r === 'string') r = coerceToolResult(r, name);
  const cmdArgs = args != null ? buildToolArgs(args, name) : null;
  if (cmdArgs) body.classList.add('tool-preview--with-args');
  if (!r || r.error) {
    if (cmdArgs) body.appendChild(cmdArgs);
    return renderPreviewPre(body, formatReadableToolResult(r), 'tool-preview__terminal');
  }
  const state = ({ prompt: 'prompt is back', settled: 'done', quiet: 'output stopped — may be waiting for input', timeout: 'still running', exited: 'shell exited', sent: 'sent, not waited', cancelled: 'cancelled' })[r.state];
  renderToolMeta(body, [
    name === 'cli_send' ? 'your terminal' : 'your terminal · read' + (r.level === 'write' ? ' & type' : ' only'),
    state,
    r.truncated ? 'tail only' : null,
    r.dropped ? 'some output was dropped' : null
  ]);
  if (cmdArgs) body.appendChild(cmdArgs);
  const lines = [];
  // A command is echoed by the shell itself; keys (Ctrl+C, y) are not.
  if (name === 'cli_send' && r.raw) lines.push('[keys sent: ' + (r.input != null ? r.input : '') + ']');
  if (r.output) lines.push(r.output.replace(/\s+$/, ''));
  else if (name === 'cli_read' || r.state !== 'sent') lines.push('(no output)');
  return renderPreviewPre(body, lines.join('\n'), 'tool-preview__terminal');
}

// renderToolResultBody(body, toolResult, isSubagentFn)
//
// The dispatcher called by appendToolResultCard in transcript.js.
// Strips the live streaming container for subagent cards (the
// final chat render replaces it) and then routes to the right
// per-tool renderer.
export function renderToolResultBody(body, toolResult, isSubagentFn) {
  if (isSubagentFn(toolResult && toolResult.name)) {
    const live = body.querySelector('.tool-card__subagent-live');
    if (live) live.remove();
  }
  body.textContent = '';
  body.className = 'tool-card__body';
  const cardTool = body.closest && body.closest('.tool-card');
  const name = normalizeToolName((toolResult && toolResult.name) || (cardTool && cardTool.dataset.toolName));
  const r = coerceToolResult(toolResult && toolResult.result, name);
  const args = (toolResult && toolResult.args) || (cardTool && cardTool._toolArgs) || null;
  if (r && typeof r === 'object' && r.code === 'EHOOK_BLOCKED') return renderHookBlockedResult(body, r, args, name);
  if (name === 'shell') return renderShellToolResult(body, r, args);
  if (name === 'group_cli') return renderGroupCliToolResult(body, r, args);
  if (name === 'cli_send' || name === 'cli_read') return renderCliTerminalResult(body, r, args, name);
  if (name === 'read_file') return renderReadFileToolResult(body, r, args);
  if (name === 'group_read' || name === 'group_edit') return renderFileBatchToolResult(body, r, name, args);
  if (name === 'list_files') return renderListFilesToolResult(body, r, args);
  if (name === 'search_files') return renderSearchFilesToolResult(body, r, args);
  if (name === 'edit_file') return renderEditFileToolResult(body, r, args);
  if (name === 'write_file') return renderWriteFileToolResult(body, r, args);
  if (name === 'task') return renderTaskToolResult(body, r, args);
  if (scheduleView(name, r)) return renderScheduleToolResult(body, r, args, name);
  if (name === 'webpreview') return renderWebpreviewToolResult(body, r, args);
  if ((name === 'update_settings' || name === 'mouaif') && renderSettingsToolResult(body, r, args, name)) return;
  if (['list_chats', 'search_chats', 'mouaif'].includes(name)) return renderMouaifToolResult(body, r, args, name);
  if (isSubagentFn(toolResult && toolResult.name)) {
    // The full chat is rendered by renderSubagentChat in
    // transcript.js, which is called by the caller right after
    // this body fill. Nothing else to add here.
    return;
  }
  renderGenericToolResult(body, r, args, name);
}

// schedule_wake and schedule_list: when it runs, how it repeats, when it stops.
function renderScheduleToolResult(body, r, args, name) {
  body.classList.add('tool-preview');
  appendToolArgs(body, args, name);
  if (Array.isArray(r.schedules) && !r.schedules.length) return renderPreviewNote(body, 'Nothing is scheduled in this chat.');
  renderToolData(body, scheduleView(name, r));
  appendRawResult(body, r);
}

function renderHookBlockedResult(body, r, args, name) {
  appendToolArgs(body, args, name || null);
  const box = document.createElement('div');
  box.className = 'tool-card__hook-blocked';
  const title = document.createElement('strong');
  title.textContent = 'Not run: blocked by hook' + (r.hook ? ' ' + r.hook : '');
  const reason = document.createElement('div');
  reason.textContent = r.reason || '';
  box.append(title, reason);
  body.appendChild(box);
}

// formatToolResult(toolResult) -> string
//
// Plain-text view of a tool result, used for inline summaries
// where structured rendering isn't appropriate.
export function formatToolResult(toolResult) {
  const r = toolResult && toolResult.result;
  if (!r) return '';
  if (Array.isArray(r.content)) {
    const parts = r.content.map((c) => {
      if (c && typeof c.text === 'string') return c.text;
      if (c && c.type === 'image') return '[image]';
      if (c && c.type === 'resource') return resourceImageBlock(c) ? '[image]' : JSON.stringify(c.resource || c);
      return JSON.stringify(c);
    });
    return parts.join('\n');
  }
  if (r.error) return JSON.stringify(r.error, null, 2);
  try { return JSON.stringify(r, null, 2); } catch { return String(r); }
}

export {
  appendToolArgs,
  imageBlockToElement,
  zoomableImage,
  renderShellToolResult,
  renderReadFileToolResult,
  renderReadFileImage,
  openImageLightbox,
  renderListFilesToolResult,
  renderSearchFilesToolResult,
  renderEditFileToolResult,
  renderWriteFileToolResult,
  renderTaskToolResult,
  renderGenericToolResult
};
