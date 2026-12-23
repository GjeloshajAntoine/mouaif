// mouaif web — File editor popup (CodeMirror) + project file browser.
//
// Rendered as a full-screen overlay (modal sheet) on top of the chat
// view when the user taps the file-icon button on the composer. Owns
// its own internal state: the current browse dir, the open file, the
// working content, and the dirty / saving flags. Calls the
// `/api/files` and `/api/file` server endpoints (see src/files.js) to
// list folders and read / write text files inside the chat's project
// root.
//
// Layout:
//   ┌────────────────────────────────────────────┐
//   │ path input | Up | Refresh | Close           │
//   ├──────────────┬─────────────────────────────┤
//   │ file list    │ file header | Save | Revert  │
//   │ (dirs+files) │ ─────────────────────────── │
//   │              │ CodeMirror editor           │
//   │              │                             │
//   │              ├─────────────────────────────┤
//   │              │ status                      │
//   └──────────────┴─────────────────────────────┘
//
// On phones the two panes stack vertically (list on top, editor
// below); see the CSS.
//
// A chat's artifacts open here too (docs/features/chat-artifacts.md), as
// `artifact:<name>` paths under a virtual folder at the top of the project.
// This component is lazy-loaded on demand (see Chat.jsx), so its CSS is
// imported here rather than via the global style.css chain — it only
// downloads when the file editor is opened.
import '../file-editor.css';

import { h, Fragment } from 'preact';
import { useRef, useEffect, useLayoutEffect, useState, useCallback, useMemo } from 'preact/hooks';
import { fetchJson } from '../api.js';
import { useModal } from '../hooks/useModal.js';
import { ConfirmSheet } from './inspector/ConfirmSheet.jsx';
import { ARTIFACTS_CHANGED } from './chat/extensionEvents.js';
import { ExtensionMenu } from './chat/ExtensionMenu.jsx';
import { Icon } from './Icon.jsx';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches, openSearchPanel, searchPanelOpen, closeSearchPanel } from '@codemirror/search';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { oneDark, oneDarkHighlightStyle } from '@codemirror/theme-one-dark';
import { DraftCraftSheet } from './DraftCraftSheet.jsx';

// ---- Language detection ------------------------------------------------

// Pick a CodeMirror language extension from a file path. Returns null
// for unknown extensions so the editor falls back to a plain text
// buffer. The list is intentionally small: common web / config files
// the user is most likely to tweak from the chat composer.
function langExtForPath(filePath) {
  if (!filePath) return null;
  const lower = filePath.toLowerCase();
  const name = lower.split('/').pop() || lower;
  // Filename-based matches first (e.g. .gitignore, Dockerfile).
  if (name === 'dockerfile') return null; // plain text is fine
  const ext = (name.match(/\.[a-z0-9]+$/) || [''])[0];
  switch (ext) {
    case '.js': case '.jsx': case '.mjs': case '.cjs':
      return javascript({ jsx: ext === '.jsx' });
    case '.ts': case '.tsx':
      return javascript({ jsx: ext === '.tsx', typescript: true });
    case '.html': case '.htm': case '.svg': case '.xml': case '.mdx':
      return html();
    case '.css': case '.scss': case '.sass': case '.less':
      return css();
    case '.json':
      return json();
    case '.md': case '.markdown':
      return markdown();
    case '.py':
      return python();
    default:
      return null;
  }
}

// ---- API helpers -------------------------------------------------------

const ARTIFACTS_DIR = 'artifact:';
const PROJECT_ARTIFACTS_DIR = 'artifact:project/';
const isArtifact = (p) => typeof p === 'string' && p.startsWith(ARTIFACTS_DIR);
const shownPath = (p) => (isArtifact(p) ? p.slice(ARTIFACTS_DIR.length) : p);

function artifactUrl(projectDir, chatId, name) {
  return '/api/chats/' + encodeURIComponent(chatId || '') + '/artifacts' + (name ? '/' + encodeURIComponent(name) : '')
    + '?projectDir=' + encodeURIComponent(projectDir);
}

// The chat's artifacts in the shape a folder listing has. An artifact that is
// neither text nor an image can't open here, so its row opens the sheet instead.
async function apiListArtifacts(projectDir, chatId, link) {
  if (!chatId) return { error: 'Open a chat to browse artifacts' };
  const shared = link.startsWith(PROJECT_ARTIFACTS_DIR);
  const r = await fetchJson(artifactUrl(projectDir, chatId) + (shared ? '&prefix=project%2F' : ''));
  if (r.status !== 200) return { error: (r.body && r.body.error) || ('HTTP ' + r.status) };
  const entries = r.body.artifacts.map((a) => ({
    type: 'file',
    name: a.name,
    path: a.link,
    relPath: a.link,
    size: a.size,
    mime: a.mimeType,
    updatedAt: a.updatedAt,
    image: a.kind === 'image' || a.mimeType === 'image/svg+xml',
    sheetOnly: a.kind === 'binary'
  }));
  return { body: { dir: shared ? PROJECT_ARTIFACTS_DIR : ARTIFACTS_DIR, entries } };
}

async function apiFindArtifact(projectDir, chatId, link) {
  const r = await apiListArtifacts(projectDir, chatId, link);
  if (r.error) return r;
  const entry = r.body.entries.find((e) => e.relPath === link);
  return entry ? { entry } : { error: 'This artifact is no longer available.' };
}

async function apiReadArtifact(projectDir, chatId, link) {
  const name = link.slice(ARTIFACTS_DIR.length);
  const r = await fetchJson(artifactUrl(projectDir, chatId, name) + '&text=1');
  if (r.status !== 200) return { error: (r.body && r.body.error) || ('HTTP ' + r.status) };
  return { body: { relPath: link, path: link, content: r.body.text, size: r.body.artifact.size, ext: '' } };
}

// A raster image is drawn from its own route, so a large photo needs no data
// URL. The file route never draws an SVG, so it goes through the <img> below as a
// data URL, which keeps it a script-disabled document.
async function apiReadArtifactMedia(projectDir, chatId, link) {
  const found = await apiFindArtifact(projectDir, chatId, link);
  if (found.error) return found;
  const { entry } = found;
  const svg = entry.mime === 'image/svg+xml';
  let dataUrl = artifactUrl(projectDir, chatId, entry.name) + '&inline=1&v=' + encodeURIComponent(entry.updatedAt);
  if (svg) {
    const text = await apiReadArtifact(projectDir, chatId, link);
    if (text.error) return text;
    dataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text.body.content);
  }
  return { body: { relPath: link, path: link, dataUrl, mime: entry.mime, size: entry.size, ext: svg ? '.svg' : '' } };
}

async function apiList(projectDir, dir) {
  const params = new URLSearchParams();
  if (projectDir) params.set('projectDir', projectDir);
  if (dir) params.set('dir', dir);
  const r = await fetchJson('/api/files?' + params.toString());
  if (r.status !== 200) {
    return { error: (r.body && r.body.error) || ('HTTP ' + r.status), code: r.body && r.body.code };
  }
  return { body: r.body };
}

async function apiRead(projectDir, filePath, chatId) {
  if (isArtifact(filePath)) return apiReadArtifact(projectDir, chatId, filePath);
  const params = new URLSearchParams();
  if (projectDir) params.set('projectDir', projectDir);
  params.set('path', filePath);
  const r = await fetchJson('/api/file?' + params.toString());
  if (r.status !== 200) {
    return { error: (r.body && r.body.error) || ('HTTP ' + r.status), code: r.body && r.body.code };
  }
  return { body: r.body };
}

async function apiWrite(projectDir, filePath, content, chatId) {
  if (isArtifact(filePath)) {
    const r = await fetchJson(artifactUrl(projectDir, chatId, filePath.slice(ARTIFACTS_DIR.length)), {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: content
    });
    if (r.status !== 200) return { error: (r.body && r.body.error) || ('HTTP ' + r.status), code: r.body && r.body.code };
    window.dispatchEvent(new CustomEvent(ARTIFACTS_CHANGED, { detail: { projectDir, chatId } }));
    return { body: { size: r.body.artifact.size } };
  }
  const r = await fetchJson('/api/file', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir, path: filePath, content })
  });
  if (r.status !== 200) {
    return { error: (r.body && r.body.error) || ('HTTP ' + r.status), code: r.body && r.body.code };
  }
  return { body: r.body };
}
// Read a previewable image (PNG/JPG/GIF/WebP/SVG/BMP/ICO) as a
// data URL. The server returns the bytes inline so the modal does
// not need a separate auth-bearing URL; the same `projectDir` +
// `path` shape as the text read keeps the UI consistent.
async function apiReadMedia(projectDir, filePath, chatId) {
  if (isArtifact(filePath)) return apiReadArtifactMedia(projectDir, chatId, filePath);
  const params = new URLSearchParams();
  if (projectDir) params.set('projectDir', projectDir);
  params.set('path', filePath);
  const r = await fetchJson('/api/file-media?' + params.toString());
  if (r.status !== 200) {
    return { error: (r.body && r.body.error) || ('HTTP ' + r.status), code: r.body && r.body.code };
  }
  return { body: r.body };
}

// ---- Bar buttons -------------------------------------------------------

// Every button in the modal's bars. `text` adds a visible label; with
// `compact` it is hidden on phones, where the icon stands alone so a whole
// file bar fits on one row. `label` is always the accessible name.
function BarButton({ icon, label, text, compact, class: extraClass, children, ...rest }) {
  return h('button', {
    type: 'button',
    'aria-label': label,
    title: label,
    ...rest,
    class: 'icon-btn fe__btn' + (text ? ' fe__btn--text' : '') + (compact ? ' fe__btn--compact' : '') + (extraClass ? ' ' + extraClass : '')
  },
    children || (icon ? h(Icon, { name: icon, size: 16 }) : null),
    text ? h('span', { class: 'fe__btn-label' }, text) : null
  );
}

// ---- Component ---------------------------------------------------------

export function FileEditorView(props) {
  // props: { projectDir, chatId, initialPath, onClose, onManageArtifact }
  const projectDir = props.projectDir || '';
  const chatId = props.chatId || '';
  const initialPath = props.initialPath || '';
  const onClose = props.onClose || (() => {});
  const onManageArtifact = props.onManageArtifact;

  // currentDirRef holds the directory we're listing. We keep it in a
  // ref (not just state) because typing in the path input should not
  // re-fetch on every keystroke — the user commits the new path with
  // Enter or the "Go" button.
  const currentDir = useRef(projectDir);
  const [dirDisplay, setDirDisplay] = useState(projectDir || '');
  const [browseTop, setBrowseTop] = useState('');
  const [entries, setEntries] = useState([]);
  const [listStatus, setListStatus] = useState('');
  const [loading, setLoading] = useState(false);

  const [openFile, setOpenFile] = useState(null); // { relPath, absPath, content, size, ext }
  const [openMedia, setOpenMedia] = useState(null); // { relPath, absPath, dataUrl, mime, size, ext }
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaStatus, setMediaStatus] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editorStatus, setEditorStatus] = useState('');
  const [draftCraftOpen, setDraftCraftOpen] = useState(false);
  const [draftCraftPayload, setDraftCraftPayload] = useState(null);
  const editorHostRef = useRef(null);
  const viewRef = useRef(null);     // CodeMirror EditorView
  // Full screen for the open file: hides the file list and the modal's top bar.
  const [editorFull, setEditorFull] = useState(false);
  // saveRef always points to the latest save callback. CodeMirror's
  // keymap is configured once per open, so without this the Ctrl+S
  // binding would capture a stale save reference (and fail to write
  // when the user changed the open file).
  const saveRef = useRef(null);
  // What the open artifact holds on the server, so its own save isn't mistaken
  // for a change the agent made.
  const savedContentRef = useRef(null);
  // Bumped by every open, so a slow read can't land over a later tap.
  const openSeqRef = useRef(0);
  // Collapsible raw path input (hidden by default behind a compact folder
  // chip / toggle so the header stays tiny).
  const [pathEditOpen, setPathEditOpen] = useState(false);
  const pathInputRef = useRef(null);
  // Instant filename filter inside the current folder.
  const [filterText, setFilterText] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const filterInputRef = useRef(null);
  const crumbsRef = useRef(null);
  // In-modal confirm for unsaved changes when switching files or closing.
  const [discardPrompt, setDiscardPrompt] = useState(null); // { message, label }
  const discardResolveRef = useRef(null);

  // ---- listDir --------------------------------------------------------

  const loadDir = useCallback(async (dir) => {
    const target = (typeof dir === 'string' && dir) ? dir : currentDir.current || projectDir;
    setLoading(true);
    setListStatus('loading…');
    const r = isArtifact(target) ? await apiListArtifacts(projectDir, chatId, target) : await apiList(projectDir, target);
    if (r.error) {
      setListStatus(r.error);
      setEntries([]);
      setLoading(false);
      return;
    }
    currentDir.current = r.body.dir;
    setDirDisplay(r.body.dir);
    setPathEditOpen(false);
    setFilterText('');
    setFilterOpen(false);
    // The artifacts folder has no boundary of its own: keep the project's.
    if (!isArtifact(target)) setBrowseTop(r.body.browseTop || '');
    const listed = Array.isArray(r.body.entries) ? r.body.entries : [];
    setListStatus(listed.length + ' items');
    // The chat's artifacts are reached from the top of its project.
    const atProject = chatId && r.body.dir === r.body.projectDir;
    setEntries(atProject
      ? [
      { type: 'dir', name: 'Artifacts of this chat', path: ARTIFACTS_DIR, relPath: ARTIFACTS_DIR, hasChildren: true },
      { type: 'dir', name: 'Project artifacts', path: PROJECT_ARTIFACTS_DIR, relPath: PROJECT_ARTIFACTS_DIR, hasChildren: true },
      ...listed
      ]
      : listed);
    setLoading(false);
  }, [projectDir, chatId]);

  useEffect(() => { loadDir(projectDir); }, [loadDir, projectDir]);

  // ---- open file ------------------------------------------------------

  // If the user has unsaved changes when they tap a different file or
  // close the popup, ask for confirmation with an in-modal sheet rather
  // than window.confirm so mobile stays inside the dark modal chrome.
  const confirmDiscardIfDirty = useCallback((actionLabel) => {
    if (!dirty) return Promise.resolve(true);
    if (discardResolveRef.current) discardResolveRef.current(false);
    return new Promise((resolve) => {
      discardResolveRef.current = resolve;
      setDiscardPrompt({
        title: 'Discard unsaved changes?',
        message: (openFile ? shownPath(openFile.relPath) : 'This file') + ' has edits that have not been saved.',
        label: actionLabel || 'Discard'
      });
    });
  }, [dirty, openFile]);

  const settleDiscard = useCallback((accepted) => {
    const resolve = discardResolveRef.current;
    discardResolveRef.current = null;
    setDiscardPrompt(null);
    if (resolve) resolve(accepted);
  }, []);

  useEffect(() => () => {
    if (discardResolveRef.current) {
      discardResolveRef.current(false);
      discardResolveRef.current = null;
    }
  }, []);

  const openPath = useCallback(async (relOrAbs) => {
    if (!(await confirmDiscardIfDirty('Switch file'))) return;
    const seq = ++openSeqRef.current;
    // A preview stays up until the text is here, so full screen doesn't drop
    // back to the file list for the length of the request.
    if (openMedia) setMediaStatus('loading…');
    setEditorStatus('loading…');
    const r = await apiRead(projectDir, relOrAbs, chatId);
    if (seq !== openSeqRef.current) return;
    if (r.error) {
      setEditorStatus(r.error);
      if (openMedia) setMediaStatus(r.error);
      return;
    }
    setOpenMedia(null);
    setMediaStatus('');
    // Swap the editor into the new file. We mount the view once and
    // reconfigure it via setState on every open so the DOM node
    // persists (faster second open, preserves scroll position when
    // re-opening the same file).
    const file = {
      relPath: r.body.relPath,
      absPath: r.body.path,
      content: r.body.content,
      size: r.body.size,
      ext: r.body.ext
    };
    savedContentRef.current = file.content;
    setOpenFile(file);
    setDirty(false);
    setEditorStatus(file.size + ' bytes');
  }, [projectDir, chatId, openMedia, confirmDiscardIfDirty]);

  // Open an image for preview. SVG can be edited as text, so callers
  // pass `forceText: true` when the user picks "Edit" from the
  // preview header; everything else is read-only here.
  const openMediaPath = useCallback(async (relOrAbs, opts) => {
    if (opts && opts.forceText) {
      // Hand off to the text path; it owns the editor lifecycle.
      return openPath(relOrAbs);
    }
    // Leaving a text file for a preview drops its buffer, so ask first.
    if (!(await confirmDiscardIfDirty('Open preview'))) return;
    const seq = ++openSeqRef.current;
    setMediaLoading(true);
    setMediaStatus('loading…');
    const r = await apiReadMedia(projectDir, relOrAbs, chatId);
    if (seq !== openSeqRef.current) return;
    setMediaLoading(false);
    if (r.error) {
      setMediaStatus(r.error);
      setOpenMedia(null);
      return;
    }
    // Close the editor when switching to preview so the right-hand
    // pane swaps cleanly (the discard was confirmed above).
    setOpenFile(null);
    setDirty(false);
    setEditorStatus('');
    setOpenMedia({
      relPath: r.body.relPath,
      absPath: r.body.path,
      dataUrl: r.body.dataUrl,
      mime: r.body.mime,
      size: r.body.size,
      ext: r.body.ext
    });
    setMediaStatus(r.body.size + ' bytes · ' + r.body.mime);
  }, [projectDir, chatId, openPath, confirmDiscardIfDirty]);

  const manageArtifact = useCallback(async (link) => {
    if (!onManageArtifact || !(await confirmDiscardIfDirty('Leave editor'))) return;
    onManageArtifact(link.slice(ARTIFACTS_DIR.length));
  }, [onManageArtifact, confirmDiscardIfDirty]);

  // A chip only knows an artifact's name, so ask what it is before choosing a pane.
  const openArtifact = useCallback(async (link) => {
    const found = await apiFindArtifact(projectDir, chatId, link);
    if (found.error) { setEditorStatus(found.error); return; }
    if (found.entry.sheetOnly) manageArtifact(link);
    else if (found.entry.image) openMediaPath(link);
    else openPath(link);
  }, [projectDir, chatId, manageArtifact, openMediaPath, openPath]);

  // If the caller opened the editor for a specific file (e.g. tapping an
  // @-mentioned file chip in the composer), open it immediately. Through a ref:
  // the open callbacks change as the file gets dirty, and that must not open it
  // again over what is being typed.
  const openInitialRef = useRef(null);
  openInitialRef.current = isArtifact(initialPath) ? openArtifact : openPath;
  useEffect(() => {
    if (initialPath) openInitialRef.current(initialPath);
  }, [initialPath]);

  // The agent or another view changed an artifact: the list follows, and so does
  // an open artifact unless it has edits that a reload would lose.
  useEffect(() => {
    if (!chatId) return undefined;
    const onChanged = async (event) => {
      const detail = (event && event.detail) || {};
      if (detail.chatId && detail.chatId !== chatId) return;
      if (isArtifact(currentDir.current)) loadDir(currentDir.current);
      if (openMedia && isArtifact(openMedia.relPath)) openMediaPath(openMedia.relPath);
      if (!openFile || !isArtifact(openFile.relPath) || dirty) return;
      const r = await apiRead(projectDir, openFile.relPath, chatId);
      if (r.error || r.body.content === savedContentRef.current) return;
      savedContentRef.current = r.body.content;
      setOpenFile({ ...openFile, content: r.body.content, size: r.body.size });
      setEditorStatus('updated · ' + r.body.size + ' bytes');
    };
    window.addEventListener(ARTIFACTS_CHANGED, onChanged);
    return () => window.removeEventListener(ARTIFACTS_CHANGED, onChanged);
  }, [projectDir, chatId, openFile, openMedia, dirty, loadDir, openMediaPath]);

  useLayoutEffect(() => {
    if (!openFile) return;
    mountEditor(openFile);
  }, [openFile]);

  // ---- CodeMirror mount / reconfigure ---------------------------------

  // Build (or rebuild) the CodeMirror EditorView for a given file.
  // Called once on the first open and again on every subsequent open
  // so the language pack + content match the current file.
  function mountEditor(file) {
    if (!editorHostRef.current) return;
    // Tear down any previous view so we don't leak listeners.
    if (viewRef.current) {
      viewRef.current.destroy();
      viewRef.current = null;
    }
    const langExt = langExtForPath(file.relPath);
    const extensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      foldGutter(),
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      syntaxHighlighting(oneDarkHighlightStyle),
      keymap.of([
        // Ctrl/Cmd+S — save. The browser's "save page" dialog is
        // suppressed by preventDefault. Calling through saveRef means
        // we always hit the latest save closure (which closes over
        // the current openFile and viewRef).
        {
          key: 'Mod-s',
          preventDefault: true,
          run: () => { if (saveRef.current) saveRef.current(); return true; }
        },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap
      ]),
      EditorView.lineWrapping,
      oneDark,
      EditorView.updateListener.of((u) => {
        // Set through updaters: this listener lives as long as the view,
        // so values read from the render that mounted it would be stale.
        if (u.docChanged) {
          setDirty(true);
          setEditorStatus((s) => (s && s.indexOf('saved') !== 0 ? 'edited' : s));
        }
      })
    ];
    if (langExt) extensions.push(langExt);
    const state = EditorState.create({
      doc: file.content,
      extensions
    });
    viewRef.current = new EditorView({ state, parent: editorHostRef.current });
    requestAnimationFrame(() => {
      if (!viewRef.current) return;
      viewRef.current.requestMeasure();
    });
  }

  // When the popup unmounts (e.g. onClose), destroy the view so we
  // don't leak listeners.
  useEffect(() => {
    return () => {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
    };
  }, []);
  // When the user switches to a preview, drop the editor view so it
  // does not linger in the background and waste memory. mountEditor
  // will rebuild it from scratch the next time openFile is set.
  useEffect(() => {
    if (openMedia && viewRef.current) {
      viewRef.current.destroy();
      viewRef.current = null;
    }
  }, [openMedia]);

  // ---- save / revert --------------------------------------------------

  const save = useCallback(async () => {
    if (!openFile || !viewRef.current) return;
    setSaving(true);
    setEditorStatus('saving…');
    const content = viewRef.current.state.doc.toString();
    // Set before the request: its change event can arrive before the response.
    const previous = savedContentRef.current;
    savedContentRef.current = content;
    const r = await apiWrite(projectDir, openFile.relPath, content, chatId);
    setSaving(false);
    if (r.error) {
      savedContentRef.current = previous;
      setEditorStatus('save failed: ' + r.error);
      return;
    }
    setDirty(false);
    setEditorStatus('saved · ' + r.body.size + ' bytes');
  }, [openFile, projectDir, chatId]);

  // Keep saveRef in sync with the latest save callback so the
  // CodeMirror Ctrl+S keymap (configured once per open) always hits
  // the closure that knows the current file + viewRef.
  useEffect(() => { saveRef.current = save; }, [save]);

  const revert = useCallback(async () => {
    if (!openFile || !viewRef.current) return;
    if (!(await confirmDiscardIfDirty('Revert'))) return;
    viewRef.current.dispatch({
      changes: { from: 0, to: viewRef.current.state.doc.length, insert: openFile.content }
    });
    setDirty(false);
    setEditorStatus('reverted');
  }, [openFile, confirmDiscardIfDirty]);

  // ---- close ----------------------------------------------------------

  const handleClose = useCallback(async () => {
    if (!(await confirmDiscardIfDirty('Discard & close'))) return;
    onClose();
  }, [confirmDiscardIfDirty, onClose]);
  // Escape, Tab focus trap, focus restore and System Back all live in useModal;
  // when the nested discard sheet is open it takes the top of the modal stack.
  const dismissOrClose = useCallback(() => {
    if (pathEditOpen) {
      setPathEditOpen(false);
      setDirDisplay(currentDir.current || '');
      return;
    }
    if (filterOpen) {
      setFilterText('');
      setFilterOpen(false);
      return;
    }
    if (viewRef.current && searchPanelOpen(viewRef.current.state)) {
      closeSearchPanel(viewRef.current);
      return;
    }
    handleClose();
  }, [pathEditOpen, filterOpen, handleClose]);
  const sheetRef = useModal({ onClose: dismissOrClose });


  useEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [dirDisplay, browseTop, editorFull, pathEditOpen]);

  useEffect(() => {
    if (!pathEditOpen) return;
    requestAnimationFrame(() => {
      const el = pathInputRef.current;
      if (el) { el.focus(); el.select(); }
    });
  }, [pathEditOpen]);

  useEffect(() => {
    if (!filterOpen) return;
    requestAnimationFrame(() => {
      const el = filterInputRef.current;
      if (el) el.focus();
    });
  }, [filterOpen]);

  const filteredEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => (e.name || '').toLowerCase().includes(q));
  }, [entries, filterText]);

  function openSearchInEditor() {
    if (!viewRef.current) return;
    openSearchPanel(viewRef.current);
    viewRef.current.focus();
  }

  // ---- navigation handlers -------------------------------------------
  // The editor can now browse above the project root (up to the user's
  // home, or the whole filesystem with MOUAIF_ALLOW_ANY_ROOT=1), matching
  // the project-folder picker. `browseTop` holds that boundary from the
  // server; the Up button and breadcrumb clamp there rather than at the
  // project root.
  function goUp() {
    const d = currentDir.current || '';
    if (!d) return;
    if (isArtifact(d)) { loadDir(projectDir); return; }
    // Already at the browse boundary — nothing above to go to.
    const top = browseTop || '';
    if (top && d === top) return;
    // Strip trailing separators; find the last separator; pop one
    // segment. Home (`~`) is the empty string in our model.
    const norm = d.replace(/[\\/]+$/, '');
    const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
    if (idx <= 0) {
      loadDir(top);
      return;
    }
    const parent = norm.slice(0, idx);
    if (top && parent === top) {
      loadDir(top);
      return;
    }
    loadDir(parent);
  }

  function onPathKey(ev) {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const v = (dirDisplay || '').trim();
      // If empty, treat as "go to browse boundary". Otherwise use as is.
      loadDir(v || browseTop || projectDir);
    }
  }

  function onPathGo() {
    const v = (dirDisplay || '').trim();
    loadDir(v || browseTop || projectDir);
  }

  function onEntryClick(entry) {
    if (entry.type === 'dir') {
      loadDir(entry.path);
      return;
    }
    // Image files open in the preview pane. The list marks them
    // with `binary: true` so the icon is consistent, but the
    // preview is a first-class action and not a "rejection".
    if (entry.sheetOnly) {
      manageArtifact(entry.relPath);
      return;
    }
    if (entry.image) {
    openMediaPath(entry.relPath);
    return;
    }
    // Reject other binaries client-side as a UX shortcut (the server
    // would reject them anyway, but greying them out communicates
    // the rule without a round-trip).
    if (entry.binary) return;
    openPath(entry.relPath);
  }

  function openDraftCraft() {
    if (!openFile || !viewRef.current) return;
    const selection = viewRef.current.state.selection.main;
    if (selection.empty) {
      setEditorStatus('Select code before using Draft Craft.');
      viewRef.current.focus();
      return;
    }
    const code = viewRef.current.state.sliceDoc(selection.from, selection.to);
    const startLine = viewRef.current.state.doc.lineAt(selection.from).number;
    const endLine = viewRef.current.state.doc.lineAt(selection.to).number;
    setDraftCraftPayload({
      projectDir,
      text: openFile.relPath + ':' + startLine + (endLine !== startLine ? '-' + endLine : '') + '\n' + code
    });
    setDraftCraftOpen(true);
  }

  function parentRel() {
    const d = currentDir.current || '';
    if (!d) return null;
    if (isArtifact(d)) return projectDir;
    const top = browseTop || '';
    if (top && d === top) return null;
    const norm = d.replace(/[\\/]+$/, '');
    const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
    return idx > 0 ? norm.slice(0, idx) : (top || null);
  }

  // ---- render ---------------------------------------------------------

  // The breadcrumb above the list shows the project root + every
  // segment of the current dir so the user can jump up several levels
  // in one tap. Each segment is a button (not a link) so we stay
  // inside the popup instead of navigating the app. The base of the
  // breadcrumb is the browse boundary (home, or / with ALLOW_ANY_ROOT),
  // not the project root, so the user can find their way back up.
  function renderBreadcrumb() {
    const base = browseTop || projectDir || '';
    const cur = currentDir.current || base;
    if (isArtifact(cur)) {
      return h(Fragment, null,
        h('button', { key: 'root', type: 'button', class: 'fe__crumb fe__crumb--root', onClick: () => loadDir(projectDir) }, projectDir.split(/[\\/]+/).pop() || projectDir),
        h('span', { key: 'sep', class: 'fe__crumb-sep', 'aria-hidden': 'true' }, '/'),
        h('span', { key: 'artifacts', class: 'fe__crumb' }, cur === PROJECT_ARTIFACTS_DIR ? 'Project artifacts' : 'Artifacts of this chat'));
    }
    if (!base || cur === base) {
      return h(Fragment, null,
        h('span', { class: 'fe__crumb fe__crumb--root' }, base || 'project')
      );
    }
    const rel = cur.startsWith(base) ? cur.slice(base.length).replace(/^[\\/]+/, '') : cur;
    const segs = rel ? rel.split(/[\\/]+/) : [];
    const items = [];
    items.push(h('button', {
      key: 'root', type: 'button', class: 'fe__crumb fe__crumb--root',
      onClick: () => loadDir(base)
    }, base.split(/[\\/]+/).pop() || base));
    let acc = base;
    segs.forEach((seg, i) => {
      acc = acc + (acc.endsWith('\\') || acc.endsWith('/') ? '' : '/') + seg;
      items.push(h('span', { key: 'sep-' + i, class: 'fe__crumb-sep', 'aria-hidden': 'true' }, '/'));
      // Capture this segment's path, not the accumulator mutated by later segments.
      const segmentPath = acc;
      items.push(h('button', {
      key: 'seg-' + i, type: 'button', class: 'fe__crumb',
      onClick: () => loadDir(segmentPath)
      }, seg));
    });
    return h(Fragment, null, items);
  }

  // Full screen applies to the open file, so its button lives in that file's bar
  // and keeps that place in both states. The arrows point the way a tap goes,
  // and the button is lit only while full screen is on. With no file open there
  // is nothing to enlarge: the button is gone and the list always shows.
  const hasPane = !!(openFile || openMedia);
  const full = editorFull && hasPane;
  const fullBtn = h(BarButton, {
    class: 'fe__full-btn' + (full ? ' is-active' : ''),
    icon: full ? 'shrink' : 'expand',
    label: full ? 'Exit full screen' : 'Full screen',
    title: full ? 'Exit full screen (show the file list)' : 'Full screen (hide the file list)',
    onClick: () => setEditorFull(!full)
  });
  // files.action views (docs/features/extensions.md) sit just before Close.
  const closeBtn = h(Fragment, null,
    h(ExtensionMenu, { projectDir, slot: 'files.action', class: 'fe__ext' }),
    h(BarButton, { class: 'icon-btn--close', icon: 'close', label: 'Close', onClick: handleClose }));
  // Renaming, deleting and the rest of an artifact's actions stay in its sheet.
  const manageBtn = (relPath) => (isArtifact(relPath) && onManageArtifact
    ? h(BarButton, { icon: 'more', label: 'Manage artifact', text: 'Manage', compact: true, onClick: () => manageArtifact(relPath), title: 'Rename, delete, download or use it in a message' })
    : null);
  const canGoUp = !!parentRel();
  const upBtn = h(BarButton, { icon: 'arrow-up', label: 'Up one folder', disabled: !canGoUp, onClick: goUp, title: 'Up' });
  const visibleCount = filterText.trim()
    ? (filteredEntries.length + '/' + entries.length)
    : (listStatus || (entries.length + ' items'));
  const fileDisplayName = (relPath) => shownPath(relPath).split(/[\\/]+/).pop() || shownPath(relPath);
  const fileDisplayDir = (relPath) => {
    const s = shownPath(relPath);
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return idx > 0 ? s.slice(0, idx + 1) : '';
  };

  return h('div', {
    class: 'fe__overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'File editor',
    onClick: (ev) => { if (ev.target === ev.currentTarget) handleClose(); }
  },
    h('div', { class: 'fe__sheet' + (full ? ' fe__sheet--full' : ''), ref: sheetRef },
!full && h('div', { class: 'fe__head' },
  pathEditOpen
  ? h('div', { class: 'fe__path-row' },
    upBtn,
    h('div', { class: 'fe__path-input-wrap' },
    h('input', {
    ref: pathInputRef,
    class: 'input fe__path-input',
    type: 'text',
    value: dirDisplay,
    onInput: (ev) => setDirDisplay(ev.currentTarget.value),
    onKeydown: onPathKey,
    placeholder: 'Folder path (absolute, or under this project)',
    'aria-label': 'Current folder',
    spellcheck: 'false',
    autocomplete: 'off'
    })
    ),
    h(BarButton, { icon: 'check', label: 'Go to folder', onClick: onPathGo, title: 'Go' }),
    // An undo arrow, so it does not read as the sheet's Close beside it.
    h(BarButton, {
      icon: 'undo',
      label: 'Cancel path edit',
      title: 'Back to breadcrumbs',
      onClick: () => { setPathEditOpen(false); setDirDisplay(currentDir.current || ''); }
    }),
    h('div', { class: 'fe__head-actions' }, closeBtn)
  )
  : h(Fragment, null,
    h('div', { class: 'fe__path-row' },
    upBtn,
    h('span', { class: 'fe__head-title' }, 'Files'),
    h('div', { class: 'fe__head-actions' },
    h(BarButton, { icon: 'pencil', label: 'Edit folder path', title: 'Type a folder path', onClick: () => setPathEditOpen(true) }),
    h(BarButton, {
      icon: 'search',
      label: 'Filter files',
      title: 'Filter files in this folder',
      class: filterOpen || filterText ? 'is-active' : '',
      'aria-pressed': filterOpen ? 'true' : 'false',
      onClick: () => {
        setFilterOpen((v) => {
          if (v) setFilterText('');
          return !v;
        });
      }
    }),
    h(BarButton, { icon: 'refresh', label: 'Refresh', class: loading ? 'is-spinning' : '', onClick: () => loadDir(currentDir.current) }),
    closeBtn
    )
    ),
    h('div', { class: 'fe__crumbs-row' },
    h('div', { ref: crumbsRef, class: 'fe__crumbs', 'aria-label': 'Breadcrumb' }, renderBreadcrumb())
    )
  ),
        filterOpen && h('div', { class: 'fe__filter-row' },
          h('input', {
            ref: filterInputRef,
            class: 'input fe__filter-input',
            type: 'search',
            value: filterText,
            onInput: (ev) => setFilterText(ev.currentTarget.value),
            placeholder: 'Filter folder entries…',
            'aria-label': 'Filter folder entries',
            spellcheck: 'false',
            autocomplete: 'off'
          }),
          filterText ? h(BarButton, {
            icon: 'close',
            label: 'Clear filter',
            title: 'Clear',
            onClick: () => { setFilterText(''); if (filterInputRef.current) filterInputRef.current.focus(); }
          }) : null,
          h('span', { class: 'fe__filter-count' }, visibleCount)
        )
      ),
      h('div', { class: 'fe__body' + (hasPane ? ' fe__body--has-pane' : '') },
        h('div', { class: 'fe__list-wrap' },
          !filterOpen && h('div', { class: 'fe__list-meta' },
            h('span', { class: 'fe__list-count' }, visibleCount),
            loading ? h('span', { class: 'fe__list-loading' }, 'syncing') : null
          ),
          h('ul', { class: 'fe__list', 'aria-label': 'Files and folders' },
            filteredEntries.length === 0
              ? h('li', { class: 'fe__empty' }, loading ? 'loading…' : (filterText.trim() ? 'no matching files' : 'no files here'))
              : filteredEntries.map((e) =>
                  h('li', {
                    key: e.path,
                    // Images carry `binary` too, but they open in the preview.
                    class: 'fe__row' + (e.type === 'dir' ? ' fe__row--dir' : '') + (e.binary && !e.image ? ' fe__row--binary' : '') + (e.image ? ' fe__row--image' : '') + ((openFile && openFile.relPath === e.relPath) || (openMedia && openMedia.relPath === e.relPath) ? ' is-open' : ''),
                    role: 'button',
                    tabindex: e.binary && !e.image ? -1 : 0,
                    'aria-disabled': e.binary && !e.image ? 'true' : 'false',
                    title: (e.binary && !e.image) ? 'binary file — cannot be opened here' : (e.path),
                    onClick: () => onEntryClick(e),
                    onKeydown: (ev) => {
                      if (e.binary && !e.image) return;
                      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onEntryClick(e); }
                    }
                  },
                    h('span', { class: 'fe__row-icon', 'aria-hidden': 'true' },
                      e.type === 'dir'
                        ? h('svg', { viewBox: '0 0 24 24', width: 13, height: 13 },
                            h('path', { d: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z', fill: 'currentColor' }))
                        : e.image
                          ? h('svg', { viewBox: '0 0 24 24', width: 13, height: 13 },
                              h('path', { d: 'M21 5H3a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm-9 11-3-4-2.5 3L4 13.5V7h16v9l-4-3-4 3Zm-4-7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z', fill: 'currentColor' }))
                          : h('svg', { viewBox: '0 0 24 24', width: 13, height: 13 },
                              h('path', { d: 'M6 2h8l4 4v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.5V7h3.5L13 3.5Z', fill: 'currentColor' })
                            )
                    ),
                    h('span', { class: 'fe__row-name' }, e.name),
                    e.type === 'dir'
                      ? h('span', { class: 'fe__row-meta' }, e.hasChildren ? '›' : '·')
                      : h('span', { class: 'fe__row-meta' },
                          e.image ? 'img'
                            : (e.binary ? 'bin' : (e.size < 1024 ? (e.size + 'B') : Math.round(e.size / 1024) + 'K'))
                        )
                  )
                )
          )
        ),
        h('div', { class: 'fe__editor-wrap' },
          openMedia
          ? h(Fragment, null,
          h('div', { class: 'fe__editor-head' },
          h('div', { class: 'fe__editor-top' },
            h('div', { class: 'fe__editor-path', title: openMedia.absPath },
            fileDisplayDir(openMedia.relPath) ? h('span', { class: 'fe__editor-dir' }, fileDisplayDir(openMedia.relPath)) : null,
            h('span', { class: 'fe__editor-name' }, fileDisplayName(openMedia.relPath))
            )
          ),
          h('div', { class: 'fe__editor-actions' },
            // SVG is also a text file; offer to
            // switch to the editor for it. Other
            // image types stay read-only.
            (openMedia.ext === '.svg' || (openMedia.mime === 'image/svg+xml'))
            ? h(BarButton, {
              icon: 'pencil',
              label: 'Edit as text',
              text: 'Edit',
              compact: true,
              title: 'Open this file in the code editor',
              onClick: () => openMediaPath(openMedia.relPath, { forceText: true })
            })
            : null,
            manageBtn(openMedia.relPath)
          ),
          // One ✕ here: it closes the preview in split view, and the modal in
          // full screen, where the top bar with the other Close is gone.
          h('div', { class: 'fe__editor-nav' }, fullBtn, full
            ? closeBtn
            : h(BarButton, { icon: 'close', label: 'Close preview', onClick: () => { setOpenMedia(null); setMediaStatus(''); } }))
          ),
                // Every previewable image — SVG included — renders through
                // this single <img>. An SVG loaded from a data: URL as an
                // image is a separate, script-disabled document: no
                // <script>, no on* handler, no <foreignObject> HTML, no
                // external fetch. Decoding the file into markup with
                // innerHTML instead (the previous `.fe__media-svg` branch)
                // executed whatever a repo's .svg contained, inside the
                // app's own origin. Keep this branch and the `img` alt as
                // the only preview path.
                h('div', { class: 'fe__media-host' },
                h('img', {
                class: 'fe__media-img',
                src: openMedia.dataUrl,
                alt: openMedia.relPath,
                draggable: 'false'
                })
                ),
                h('div', { class: 'fe__editor-status' },
                  h('span', { class: 'status' }, mediaStatus || ' ')
                )
              )
            : openFile
            ? h(Fragment, null,
            h('div', { class: 'fe__editor-head' },
            h('div', { class: 'fe__editor-top' },
            h('div', { class: 'fe__editor-path', title: openFile.absPath },
            fileDisplayDir(openFile.relPath) ? h('span', { class: 'fe__editor-dir' }, fileDisplayDir(openFile.relPath)) : null,
            h('span', { class: 'fe__editor-name' }, fileDisplayName(openFile.relPath)),
            dirty ? h('span', { class: 'fe__dirty-dot', 'aria-label': 'unsaved changes' }, '•') : null
            )
            ),
            h('div', { class: 'fe__editor-actions' },
            manageBtn(openFile.relPath),
            h(BarButton, { icon: 'search', label: 'Find in file', title: 'Find / replace in file (Ctrl/Cmd+F)', onClick: openSearchInEditor }),
            h(BarButton, {
              class: 'fe__draft-craft',
              icon: 'inbox',
              label: 'Draft Craft',
              text: 'Draft Craft',
              compact: true,
              title: 'Add the selected code to any chat draft',
              disabled: saving,
              onClick: openDraftCraft
            }),
            h(BarButton, {
              icon: 'undo',
              label: 'Revert',
              text: 'Revert',
              compact: true,
              title: 'Revert to the last saved version',
              disabled: !dirty || saving,
              onClick: revert
            }),
            h(BarButton, {
              class: 'fe__save-btn',
              label: 'Save file',
              text: saving ? 'Saving…' : 'Save',
              title: 'Save (Ctrl/Cmd+S)',
              disabled: !dirty || saving,
              onClick: save
            })
            ),
            h('div', { class: 'fe__editor-nav' }, fullBtn, full ? closeBtn : null)
            ),
                h('div', { ref: editorHostRef, class: 'fe__editor-host' }),
                h('div', { class: 'fe__editor-status' },
                  h('span', { class: 'status' }, editorStatus || ' '),
                  h('span', { class: 'fe__editor-meta' }, dirty ? 'unsaved' : (openFile.ext || 'text'))
                )
              )
            : h('div', { class: 'fe__editor-empty' },
// A file that failed to open has no status bar of its own to say why.
editorStatus && editorStatus !== 'loading…' ? h('p', { role: 'alert' }, editorStatus) : null,
mediaStatus && !mediaLoading ? h('p', { role: 'alert' }, mediaStatus) : null,
h('p', null, 'Pick a file from the list to start editing, or tap an image to preview it.'),
h('p', { class: 'fe__editor-hint' }, 'Tap the pencil in the bar above to jump to any path.')
)
)
),
discardPrompt ? h(ConfirmSheet, {
  open: true, title: discardPrompt.title, message: discardPrompt.message,
  cancelLabel: 'Keep editing', confirmLabel: discardPrompt.label,
  onCancel: () => settleDiscard(false), onConfirm: () => settleDiscard(true)
}) : null,
h(DraftCraftSheet, {
open: draftCraftOpen,
payload: draftCraftPayload,
placement: 'top',
onClose: () => setDraftCraftOpen(false),
onAdded: (result) => {
setDraftCraftOpen(false);
setEditorStatus('Selected code added with Draft Craft.');
if (props.onDraftCraftAdded) props.onDraftCraftAdded(result);
}
})
)
);
}
