// mouaif web — ProjectPickerView
import { h } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect } from 'preact/hooks';
import { fetchJson, projectsReload, shareState, loadShareState } from '../api.js';
import { nav, back } from '../router.js';

// The per-project settings file. Kept next to the labels so the strings a
// user reads (the option labels / the file name) never drift.
const CONFIG_FILE = '.mouaif.json';
const CONFIG_DIR = '.mouaif/';

// Where a new project's settings live. Same file name in both file layouts;
// `folder` keeps it (and traces etc.) under one `.mouaif/` dir for complex
// projects. `db` writes nothing to the folder.
const STORAGE_OPTIONS = [
  { value: 'root', label: CONFIG_FILE, hint: 'Project root' },
  { value: 'folder', label: CONFIG_DIR, hint: 'Dedicated folder' },
  { value: 'db', label: 'App DB', hint: 'No project files' }
];

// Last path segment, for the "Add <name>" button.
function baseName(dir) {
  const norm = String(dir || '').replace(/[\\/]+$/, '');
  const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
  return (idx >= 0 ? norm.slice(idx + 1) : norm) || dir || 'Home';
}

function folderIcon() {
  return h('svg', {
    class: 'picker__folder', viewBox: '0 0 24 24', 'aria-hidden': 'true',
    fill: 'currentColor', 'fill-opacity': '.16', stroke: 'currentColor', 'stroke-width': 1.7
  }, h('path', { d: 'M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z' }));
}

export function ProjectPickerView(props) {
  const origin = props.from === 'settings/projects' ? 'settings/projects' : 'projects';
  const from = origin === 'projects' ? '' : 'from=' + encodeURIComponent(origin);
  const browse = (dir) => nav('projects/new?dir=' + encodeURIComponent(dir) + (from ? '&' + from : ''));
  const [currentDir, setCurrentDir] = useState(typeof props.dir === 'string' ? props.dir : '');
  const [entries, setEntries] = useState(null);
  const [status, setStatus] = useState('Loading…');
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  // Where the project's settings will live: 'root' (default, <dir>/.mouaif.json),
  // 'folder' (<dir>/.mouaif/.mouaif.json) or 'db' (app store, folder
  // untouched). Mutually exclusive — a DB-backed project reads no file, so
  // offering to write one would be a lie.
  const [storage, setStorage] = useState('root');
  // Which config file the folder in view already carries ('root' | 'folder' |
  // null). Answered by the directory listing, refreshed as the user navigates.
  const [dirConfigLayout, setDirConfigLayout] = useState(null);

  async function load(dir) {
    const useDir = dir ?? currentDir;
    setCurrentDir(useDir);
    setStatus('Loading…');
    setShowCreate(false);
    setDirConfigLayout(null);
    setEntries(null);
    const url = useDir ? ('/api/projects?dir=' + encodeURIComponent(useDir)) : '/api/projects';
    let r;
    try { r = await fetchJson(url); }
    catch (err) { setStatus('network error'); return; }
    if (r.status !== 200) {
      setStatus((r.body && r.body.error) ? r.body.error : ('HTTP ' + r.status));
      return;
    }
    const nextDir = r.body.dir || useDir;
    setCurrentDir(nextDir);
    const nextEntries = r.body.entries || [];
    setEntries(nextEntries);
    const layout = r.body.dirConfigLayout;
    setDirConfigLayout(layout === 'root' || layout === 'folder'
      ? layout
      : (r.body.dirHasConfig === true ? 'root' : null));
    setStatus('');
  }

  async function selectDir(dir) {
    setStatus('Adding…');
    const dbBacked = storage === 'db';
    const configFile = !dbBacked;
    const payload = { action: 'register', dir, dbBacked, configFile };
    if (configFile) payload.configLayout = storage;
    let r;
    try { r = await fetchJson('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); }
    catch (err) { setStatus('network error'); return; }
    if (r.status !== 200) {
      setStatus((r.body && r.body.error) ? r.body.error : ('HTTP ' + r.status));
      return;
    }
    projectsReload.value++;
    back(origin);
  }

  async function createFolder() {
    const name = newName.trim();
    if (!name) { setStatus('name is required'); return; }
    const parent = currentDir;
    setIsCreating(true);
    setStatus('Creating…');
    let r;
    try { r = await fetchJson('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', parent, name }) }); }
    catch (err) { setStatus('network error'); setIsCreating(false); return; }
    if (r.status === 201) {
      setNewName('');
      setStatus('created.');
      setIsCreating(false);
      browse(r.body.path);
    } else {
      setStatus((r.body && r.body.error) ? r.body.error : ('HTTP ' + r.status));
      setIsCreating(false);
    }
  }

  function parentDir() {
    const d = currentDir;
    if (!d) return null;
    const norm = d.replace(/[\\/]+$/, '');
    // Already at a filesystem root ("/" or "C:\"): nothing above it.
    if (!norm || /^[A-Za-z]:$/.test(norm)) return null;
    const idx = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
    if (idx < 0) return '';
    // "/home" goes up to "/", not to '' — an empty dir means "home" to the
    // server, which made the root (and /workspace in Docker) unreachable.
    if (idx === 0) return norm[0];
    const parent = norm.slice(0, idx);
    return /^[A-Za-z]:$/.test(parent) ? parent + '\\' : parent;
  }

  useEffect(() => { load(props.dir || ''); }, [props.dir]);
  // Projects other mouaifs offered to this one (docs/features/share-project.md).
  useEffect(() => { loadShareState(); }, []);
  const pendingShares = (shareState.value.incoming || []).filter((x) => x.status === 'pending').length;

  // What the chosen option does to the folder in view. Concrete about "this
  // folder" so the user knows which case they are in before they commit. An
  // existing config file is always adopted where it is — never moved or
  // duplicated — so the note says so when the choice would differ.
  const existingPath = dirConfigLayout === 'folder' ? CONFIG_DIR + CONFIG_FILE : CONFIG_FILE;
  const storageNote = storage === 'db'
    ? 'Saves settings only in the app database.'
    : dirConfigLayout
      ? 'Uses the existing ' + existingPath + ' as-is.'
      : storage === 'folder'
        ? 'Writes ' + CONFIG_DIR + CONFIG_FILE + '.'
        : 'Writes ' + CONFIG_FILE + ' at the folder root.';

  function goUp() {
    const parent = parentDir();
    if (parent != null) browse(parent);
  }

  function openEntry(e) {
    browse(e.path);
  }

  const adding = status === 'Adding…';
  const busy = adding || isCreating;
  const folderName = baseName(currentDir);
  const addLabel = adding ? 'Adding…' : currentDir ? 'Add “' + folderName + '”' : 'Add project';
  return h('section', { class: 'picker' },
    h('div', { class: 'view-head' },
      h('a', { href: '#/' + origin, class: 'view-back', 'aria-label': from ? 'Back to project list' : 'Back to chats' }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'Add project'),
      h('button', {
        type: 'button', class: 'picker__shared-link',
        onClick: () => nav('projects/shared' + (from ? '?' + from : '')),
        'aria-label': pendingShares ? 'Join shared project, ' + pendingShares + ' waiting' : 'Join shared project'
      }, 'Join shared project',
      pendingShares > 0 && h('span', { class: 'picker__shared-count' }, String(pendingShares)))
      ),
      h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Current folder'),
      h('div', { class: 'group__list picker__bar' },
        folderIcon(),
        h('div', { class: 'group__row-body' },
        h('strong', { class: 'picker__current' }, folderName),
        h('span', { class: 'picker__path' }, currentDir)
        ),
      h('button', {
        class: 'btn picker__up', type: 'button', onClick: goUp,
        disabled: busy || !currentDir || parentDir() == null,
        'aria-label': 'Go to parent folder'
      }, h(Icon, { name: 'arrow-up', size: 15 }), ' Up')
      ),
      h('div', { class: 'picker__toolbar' },
        h('span', { class: 'group__title', 'aria-live': 'polite' },
        entries ? entries.length + (entries.length === 1 ? ' folder' : ' folders') : 'Folders'),
        h('button', {
        type: 'button', class: 'picker__new', disabled: busy || !entries,
        'aria-expanded': showCreate, onClick: () => setShowCreate(!showCreate)
        }, showCreate ? 'Cancel' : '+ New folder')
      ),
      showCreate && h('form', {
        class: 'picker__create', onSubmit: (e) => { e.preventDefault(); createFolder(); }
      },
        h('input', {
        class: 'input', id: 'newFolderName', type: 'text', 'aria-label': 'Folder name',
        placeholder: 'Folder name', value: newName, autoFocus: true,
        onInput: (e) => setNewName(e.target.value)
        }),
        h('button', {
        class: 'btn btn--primary', type: 'submit', disabled: busy || !newName.trim()
        }, isCreating ? 'Creating…' : 'Create')
      ),
      !entries && h('p', { class: 'picker__empty', role: 'status' }, status),
    entries && h('ul', { class: 'group__list picker__list', 'aria-label': 'Subfolders' },
      entries.length === 0
      ? h('li', { class: 'picker__empty' }, 'No subfolders here')
      : entries.map(e => h('li', { key: e.name },
        h('button', {
        class: 'group__row picker__row', type: 'button', disabled: busy,
        onClick: () => openEntry(e)
        },
        folderIcon(),
        h('span', { class: 'group__row-label picker__name', title: e.name }, e.name),
        e.hasConfig && h('span', { class: 'picker__badge', title: 'Has a config file' },
          e.configLayout === 'folder' ? CONFIG_DIR : CONFIG_FILE),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
        )
      ))
    )
    ),
    h('div', { class: 'picker__footer' },
    h('fieldset', { class: 'picker__storage', disabled: busy },
      h('legend', { class: 'group__title' }, 'Settings stored in'),
      h('ul', { class: 'group__list' },
      STORAGE_OPTIONS.map(opt => h('li', { key: opt.value },
        h('label', { class: 'group__row picker__storage-item' + (storage === opt.value ? ' is-on' : '') },
        h('input', {
          type: 'radio', name: 'picker-storage', value: opt.value,
          checked: storage === opt.value, onChange: () => setStorage(opt.value)
        }),
        h('span', { class: 'picker__storage-item-label' }, opt.label),
        h('span', { class: 'picker__storage-item-hint' }, opt.hint)
        )
      ))
      ),
      h('p', { class: 'picker__storage-note', 'aria-live': 'polite' }, entries && storageNote)
    ),
    entries && status && !busy && h('p', { class: 'status status--error', role: 'alert' }, status),
      h('button', {
        class: 'btn btn--primary picker__add',
        type: 'button',
        onClick: () => selectDir(currentDir),
        disabled: busy || !currentDir || !entries,
        title: addLabel
        }, addLabel)
    )
  );
}
