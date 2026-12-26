// mouaif web — SettingsTagsView (per-project file tagging)
// The user attaches tags to files inside a project. Tagged files with
// "Include in chat" on are auto-injected into every chat send as a
// synthetic system message. See docs/features/file-tagging.md and
// docs/decisions.md §15.
//
// The REST surface hangs off the registered project id:
//   GET    /api/projects/:id/tags
//   PUT    /api/projects/:id/tags
//   POST   /api/projects/:id/tags/scan
//   DELETE /api/projects/:id/tags/files/<relPath>
import { h, Fragment, render } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect, useRef } from 'preact/hooks';
import { fetchJson } from '../api.js';
import { createVirtualList } from '../virtual-list.js';
import { NoProjectNotice } from './settings/NoProjectNotice.jsx';

function taggedPathParts(relPath) {
const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
const separator = normalized.lastIndexOf('/');
return {
name: separator >= 0 ? normalized.slice(separator + 1) : normalized,
folder: separator >= 0 ? normalized.slice(0, separator) : 'Project root'
};
}

export function SettingsTagsView(props) {
  const projectDir = props.projectDir || '';
  // Where this page was opened from: the project settings page (which
  // re-emits the origin it was entered from) or the Settings → Projects
  // list. The old link was the legacy `#/projects`, which lands on the
  // chat list and drops the project context entirely.
  const from = typeof props.from === 'string' ? props.from : '';
  const back = from === 'settings/projects'
    ? { path: 'settings/projects', label: 'Back to project list' }
    : (from === 'projects' ? { path: 'projects', label: 'Back to projects' } : { path: 'settings', label: 'Back to settings' });
  const [resolvedId, setResolvedId] = useState(props.projectId || '');
  // The view may be reached with only a projectDir (Settings → Active
  // project → File tags). Resolve the registered project id from the
  // path in that case; a passed-in id always wins.

  const [statusMsg, setStatusMsg] = useState({text: '', kind: ''});
  const [tagMap, setTagMap] = useState({});
  const [files, setFiles] = useState([]);
  const [isScanning, setIsScanning] = useState(false);
  const [virtualList, setVirtualList] = useState(null);

  // Read the live id so the resolver in useEffect can populate it
  // before the first loadTags()/scan() call.
  function id() { return resolvedId; }
  function base() { return '/api/projects/' + encodeURIComponent(id()) + '/tags'; }

  async function loadTags() {
    if (!id()) { setStatusMsg({text: 'no project id', kind: 'error'}); return; }
    let r;
    try { r = await fetchJson(base()); }
    catch { setStatusMsg({text: 'network error', kind: 'error'}); return; }
    if (r.status !== 200) { setStatusMsg({text: 'HTTP ' + r.status + (r.body && r.body.error ? ' — ' + r.body.error : ''), kind: 'error'}); return; }
    setTagMap(r.body.tags || {});
  }

  async function scan() {
    if (!id()) { setStatusMsg({text: 'no project id', kind: 'error'}); return; }
    setIsScanning(true);
    setStatusMsg({text: 'scanning…', kind: 'busy'});
    let r;
    try {
      r = await fetchJson(base() + '/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
    } catch { setStatusMsg({text: 'network error', kind: 'error'}); setIsScanning(false); return; }
    setIsScanning(false);
    if (r.status !== 200) { setStatusMsg({text: 'HTTP ' + r.status + (r.body && r.body.error ? ' — ' + r.body.error : ''), kind: 'error'}); return; }
    setFiles(r.body.files || []);
    const tagged = Object.keys(tagMap).length;
    setStatusMsg({text: r.body.files.length + ' files · ' + tagged + ' tagged', kind: 'success'});
  }

  async function persist(newMap) {
    const failed = (text) => {
      setStatusMsg({text, kind: 'error'});
      setTagMap(m => ({ ...m })); // redraw the rows from what is really saved
      return false;
    };
    let r;
    try {
      r = await fetchJson(base(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: newMap })
      });
    } catch { return failed('network error'); }
    if (r.status !== 200) return failed('save failed: HTTP ' + r.status);
    const saved = r.body.tags || {};
    setTagMap(saved);
    setStatusMsg({text: files.length + ' files · ' + Object.keys(saved).length + ' tagged', kind: 'success'});
    return true;
  }

  // Build the union of scanned files and already-tagged paths so a
  // tagged file that is now missing (stale) still shows up with a
  // "missing" badge and a Remove action.
  function rows() {
    const byPath = new Map();
    for (const f of files) {
      byPath.set(f.path, { path: f.path, size: f.size, binary: !!f.binary, present: true });
    }
    for (const rel of Object.keys(tagMap)) {
      if (!byPath.has(rel)) byPath.set(rel, { path: rel, size: 0, binary: false, present: false });
    }
    return [...byPath.values()].sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()));
  }

  useEffect(() => {
    const listEl = document.getElementById('tags-list-container');
    if (!listEl) return;
    const all = rows();
    listEl.classList.toggle('is-empty', !all.length);
    if (!all.length) {
      if (virtualList) virtualList.setData([]);
      listEl.dataset.emptyText = 'No files scanned yet. Tap Scan to list the project\u2019s text files.';
      return;
    }
    delete listEl.dataset.emptyText;
    if (virtualList) virtualList.setData(all);
  }, [files, tagMap, virtualList]);

  async function removeEntry(path) {
    const url = base() + '/files/' + path.split('/').map(encodeURIComponent).join('/');
    let r;
    try { r = await fetchJson(url, { method: 'DELETE' }); }
    catch { setStatusMsg({text: 'network error', kind: 'error'}); return; }
    if (r.status !== 200 && r.status !== 404) {
      setStatusMsg({text: 'remove failed: HTTP ' + r.status, kind: 'error'});
      return;
    }
    setTagMap(current => {
      const next = { ...current };
      delete next[path];
      return next;
    });
    setStatusMsg({text: 'removed ' + path, kind: 'success'});
  }

  function renderRow(f) {
    const entry = tagMap[f.path] || null;
    const isTagged = !!entry;
    const pathParts = taggedPathParts(f.path);
    // Save the line range once both ends make sense, or clear it once both are
    // empty. Saving a half-typed range would redraw the row and blank it.
    // Bound as onChangeCapture: preact/compat turns onChange on a text field
    // into `input`, which would save on every keystroke.
    const saveExcerpt = async (e) => {
      const [from, to] = [...e.target.closest('.tags__excerpt').querySelectorAll('input')].map(el => el.value.trim());
      const start = parseInt(from, 10);
      const end = parseInt(to, 10);
      const cleared = !from && !to;
      if (cleared ? !(entry && entry.excerpt) : !(start >= 1 && end >= start)) return;
      const cur = { ...(entry || { tags: [], includeInChat: true }), excerpt: cleared ? null : { start, end } };
      await persist({ ...tagMap, [f.path]: cur });
    };
    
    return h('div', { class: 'tags__row' + (isTagged ? ' is-tagged' : '') + (f.binary ? ' is-binary' : '') },
      h('div', { class: 'tags__row-head' },
        h('div', { class: 'tags__row-path', title: f.path },
          h('span', { class: 'tags__row-name' }, pathParts.name),
          h('span', { class: 'tags__row-folder' }, pathParts.folder)
        ),
        !f.present 
          ? h('span', { class: 'tags__badge tags__badge--missing' }, 'missing')
          : f.binary 
            ? h('span', { class: 'tags__badge' }, 'binary')
            : null,
        entry && h('button', {
          type: 'button', class: 'btn btn--small', 'data-danger': '1',
          'aria-label': 'Remove tagging for ' + f.path, onClick: () => removeEntry(f.path)
        }, 'Remove')
      ),
      (f.binary && !entry) ? null : h(Fragment, null,
        h('div', { class: 'tags__chips' },
          ((entry && entry.tags) || []).map(t => h('span', { key: t, class: 'tags__chip' },
            h('span', { class: 'rowline', title: t }, t),
            h('button', {
              type: 'button', class: 'tags__chip-x tap-target',
              'aria-label': 'Remove tag ' + t,
              onClick: async () => {
                const newMap = { ...tagMap };
                if (!newMap[f.path]) return;
                const cur = { ...newMap[f.path] };
                cur.tags = cur.tags.filter(x => x !== t);
                if (!cur.tags.length && cur.excerpt == null && cur.includeInChat) delete newMap[f.path];
                else newMap[f.path] = cur;
                await persist(newMap);
              }
            }, '×')
          )),
          h('input', {
            class: 'tags__chip-input',
            type: 'text',
            placeholder: (entry && entry.tags && entry.tags.length) ? 'add tag…' : 'type a tag, Enter to add',
            onKeyDown: async (ev) => {
              if (ev.key === 'Enter' || ev.key === ',') {
                ev.preventDefault();
                const val = ev.target.value.trim().replace(/,+$/, '');
                if (!val) return;
                const newMap = { ...tagMap };
                const cur = { ...(newMap[f.path] || { tags: [], excerpt: null, includeInChat: true }) };
                if (!cur.tags.includes(val)) cur.tags = [...cur.tags, val];
                newMap[f.path] = cur;
                ev.target.value = '';
                await persist(newMap);
              }
            }
          })
        ),
        h('div', { class: 'tags__controls' },
          h('label', { class: 'tags__toggle' },
            h('input', {
              type: 'checkbox',
              class: 'checkbox',
              // The server sends only files that have an entry.
              checked: !!entry && entry.includeInChat !== false,
              onChange: async (e) => {
                const newMap = { ...tagMap };
                const cur = { ...(newMap[f.path] || { tags: [], excerpt: null, includeInChat: true }) };
                cur.includeInChat = e.target.checked;
                // Unticking a file that has nothing else set clears its entry.
                if (!cur.includeInChat && !cur.tags.length && cur.excerpt == null && !cur.note) delete newMap[f.path];
                else newMap[f.path] = cur;
                await persist(newMap);
              }
            }),
            ' Include in chat'
          ),
          h('div', { class: 'tags__excerpt' },
            'Lines ',
            h('label', null, h('input', {
              type: 'number', min: '1', class: 'tags__excerpt-num', placeholder: 'start',
              'aria-label': 'Start line for ' + f.path,
              value: entry?.excerpt?.start ?? '', onChangeCapture: saveExcerpt
            })),
            '–',
            h('label', null, h('input', {
              type: 'number', min: '1', class: 'tags__excerpt-num', placeholder: 'end',
              'aria-label': 'End line for ' + f.path,
              value: entry?.excerpt?.end ?? '', onChangeCapture: saveExcerpt
            }))
          )
        )
      )
    );
  }

  // The virtual list keeps the callback it was created with, so it reads the
  // current renderRow from here. The first render's own copy has no project id
  // and an empty tag map, and saving from it would drop every other tag.
  const renderRowRef = useRef(renderRow);
  renderRowRef.current = renderRow;

  useEffect(() => {
    const listEl = document.getElementById('tags-list-container');
    if (!listEl) return;
    const vl = createVirtualList({
      scroller: listEl,
      // Chips and controls (44 each), two gaps (12), padding + borders
      // (18) and the slot gap (4). Allow the header to grow with type.
      itemHeight: 122 + Math.max(44, Math.ceil(2 * parseFloat(getComputedStyle(document.documentElement).fontSize)) + 2),
      overscan: 3,
      data: [],
      render: (file, node) => {
        // Preact requires explicit rendering into the dom node for virtualization, 
        // but now we'll pass our vnode to Preact's render
        node.className = 'tags__virtual-slot';
        render(renderRowRef.current(file), node);
      }
    });
    setVirtualList(vl);
    (async () => {
      let runId = resolvedId;
      // Resolve the registered project id from the path when the route
      // only carried projectDir. The tags REST surface hangs off the id.
      if (!runId && projectDir) {
        try {
          const r = await fetchJson('/api/projects/registered');
          if (r.status === 200 && Array.isArray(r.body.projects)) {
            const hit = r.body.projects.find((p) => p && p.path === projectDir);
            if (hit) {
              runId = hit.id;
              setResolvedId(hit.id);
            }
          }
        } catch { /* fall through to the no-id error */ }
        if (!runId) {
          setStatusMsg({text: 'this folder is not a registered project — register it first', kind: 'error'});
          return;
        }
      }
      if (runId) {
        // use local override for id() function scope issues inside effects where state may lag
        const originalId = id;
        const tempBase = () => '/api/projects/' + encodeURIComponent(runId) + '/tags';
        let loadedTags = {};
        const loadTagsTemp = async () => {
          try {
            const r = await fetchJson(tempBase());
            if (r.status === 200) { loadedTags = r.body.tags || {}; setTagMap(loadedTags); }
            else setStatusMsg({text: 'HTTP ' + r.status, kind: 'error'});
          } catch { setStatusMsg({text: 'network error', kind: 'error'}); }
        };
        const scanTemp = async () => {
          setIsScanning(true);
          setStatusMsg({text: 'scanning…', kind: 'busy'});
          try {
            const r = await fetchJson(tempBase() + '/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            setIsScanning(false);
            if (r.status === 200) {
              setFiles(r.body.files || []);
              setStatusMsg({text: r.body.files.length + ' files · ' + Object.keys(loadedTags).length + ' tagged', kind: 'success'});
            } else setStatusMsg({text: 'HTTP ' + r.status, kind: 'error'});
          } catch { setStatusMsg({text: 'network error', kind: 'error'}); setIsScanning(false); }
        };
        await loadTagsTemp();
        await scanTemp();
      }
    })().catch(() => setStatusMsg({text: 'load failed', kind: 'error'}));
    return () => {
      if (vl) vl.destroy();
    };
  }, [projectDir]);

  if (!projectDir && !props.projectId) {
    return h(NoProjectNotice, { title: 'File tags', backHref: '#/' + back.path, backLabel: back.label });
  }

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: '#/' + back.path, class: 'view-back', 'aria-label': back.label }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'File tags')
    ),
    // The scroll container. Flush routes (no tab bar) only scroll when
    // <main> has a single root <section> child — `.app__main--flush >
    // section` is the rule that turns it into the internal scroll
    // container. This view previously returned a bare Fragment, so the
    // hint rows and page bar below the tag list were clipped
    // with no way to reach them.
    h('section', { class: 'tags-view' },
    projectDir ? h('p', { class: 'hint hint--compact' }, projectDir) : null,
    h('p', { class: 'hint hint--compact' }, 'Tag project files, then toggle “Include in chat” to auto-inject them into every chat send. Reference one explicitly with @path in the composer.'),
    h('div', { id: 'tags-list-container', class: 'tags__list', role: 'list', 'aria-label': 'Project files' }),
    h('div', { class: 'page-bar' },
      h('span', { class: 'status page-bar__status' + (statusMsg.kind ? ' status--' + statusMsg.kind : ''), 'aria-live': 'polite' }, statusMsg.text),
      h('button', { class: 'btn btn--small', type: 'button', onClick: scan, disabled: isScanning }, 'Scan')
    )
    )
  );
}
