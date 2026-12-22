// mouaif web — SettingsProjectsView
//
// Registered projects listed under Settings, so the project registry is
// reachable from the Settings tab (not only the Chats tab). Each row links
// to that project's settings and carries a small overflow menu for rename /
// unregister — the same two actions available from the project cards on the
// Chats tab. "Add project" opens the existing folder picker.
import { h, Fragment } from 'preact';
import { Icon } from './Icon.jsx';
import { confirmAction } from './ActionConfirmation.jsx';
import { useState, useEffect, useRef } from 'preact/hooks';
import { fetchJson } from '../api.js';
import { useClickOutside } from '../hooks/useClickOutside.js';

function RowMenu({ project, onRename, onUnregister }) {
const [open, setOpen] = useState(false);
const menuRef = useRef(null);
useClickOutside(menuRef, () => setOpen(false), open);
return h('div', { ref: menuRef, class: 'sprojects__menu' },
h('button', {
class: 'sprojects__menu-btn',
type: 'button',
'aria-haspopup': 'true',
'aria-expanded': String(open),
'aria-label': 'Project options for ' + (project.name || project.path),
onClick: (e) => { e.stopPropagation(); setOpen(!open); }
}, h(Icon, { name: 'more', size: 20 })),
h('div', {
class: 'menu-pop sprojects__menu-pop',
hidden: !open,
role: 'menu',
onClick: e => e.stopPropagation()
},
h('button', { type: 'button', onClick: () => { setOpen(false); onRename(project); } }, 'Rename…'),
h('button', { type: 'button', 'data-danger': '1', onClick: () => { setOpen(false); onUnregister(project); } }, 'Unregister')
)
);
}

export function SettingsProjectsView() {
const [projects, setProjects] = useState(null);
const [statusText, setStatusText] = useState('loading…');
const [statusType, setStatusType] = useState('busy');

async function load() {
setStatusText('loading…');
setStatusType('busy');
try {
const r = await fetchJson('/api/projects/registered');
if (r.status !== 200) {
setStatusText('HTTP ' + r.status);
setStatusType('error');
return;
}
const list = r.body.projects || [];
setProjects(list);
setStatusText(list.length + (list.length === 1 ? ' project' : ' projects'));
setStatusType('');
} catch {
setStatusText('network error');
setStatusType('error');
}
}

useEffect(() => { load(); }, []);

async function renameProject(project) {
const next = prompt('Rename project', project.name || project.path);
if (next == null) return;
const trimmed = next.trim();
if (!trimmed || trimmed === project.name) return;
const r = await fetchJson('/api/projects/registered/' + encodeURIComponent(project.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: trimmed }) });
if (r.status !== 200) { alert('rename failed: HTTP ' + r.status); return; }
load();
}

async function unregisterProject(project) {
if (!await confirmAction('Unregister', 'Unregister project "' + (project.name || project.path) + '"? The folder on disk is not touched.')) return;
const r = await fetchJson('/api/projects/registered/' + encodeURIComponent(project.id), { method: 'DELETE' });
if (r.status !== 200) { alert('unregister failed: HTTP ' + r.status); return; }
load();
}

return h(Fragment, null,
h('div', { class: 'view-head' },
h('a', { href: '#/settings', class: 'view-back', 'aria-label': 'Back to settings' }, h(Icon, { name: 'back', size: 20 })),
h('h2', { class: 'view-title' }, 'Projects'),
h('a', { href: '#/projects/new?from=settings%2Fprojects', class: 'page-bar__add page-bar__add--label tap-target' }, '+ Add project')
),
// The scroll container. Flush routes (no tab bar) only scroll when
// <main> has a single root <section> child — `.app__main--flush >
// section` is the rule that turns it into the internal scroll
// container. A bare Fragment left a long project list clipped with no
// way to reach it.
h('section', null,
h('p', { class: 'hint hint--compact' }, 'Projects the app remembers. Removing one only unregisters it — the folder on disk is never touched.'),
h('div', { class: 'status list-status' + (statusType ? ' status--' + statusType : ''), 'aria-live': 'polite' }, statusText),
h('ul', { class: 'sprojects__list', 'aria-label': 'Registered projects' },
projects === null ? null :
projects.length === 0 ? h('li', { class: 'sprojects__empty' }, 'No projects yet. Tap “Add project” to register a folder on disk.') :
projects.map(p => h('li', { class: 'sprojects__row', key: p.id },
h('a', {
class: 'sprojects__main',
href: '#/settings/project?projectDir=' + encodeURIComponent(p.path) + '&from=settings%2Fprojects',
'aria-label': 'Project settings for ' + (p.name || p.path)
},
h('div', { class: 'sprojects__name' }, p.name || p.path),
h('div', { class: 'sprojects__meta' }, p.path)
),
h('span', { class: 'sprojects__chev', 'aria-hidden': 'true' }, '›'),
h(RowMenu, { project: p, onRename: renameProject, onUnregister: unregisterProject })
))
)
)
);
}
