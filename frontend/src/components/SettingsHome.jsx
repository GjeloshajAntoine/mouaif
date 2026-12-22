// mouaif web — Settings home view
import { h } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect } from 'preact/hooks';
import { fetchJson, loadApp, appProviders, activeProject } from '../api.js';

// The last known choice, so returning to this page does not redraw the rows.
let lastShowIcons = false;

export function SettingsHomeView() {
  const [showIcons, setShowIcons] = useState(lastShowIcons);
  const [providerSummary, setProviderSummary] = useState('API keys, sign-ins & CLIs');
  const [projectSummary, setProjectSummary] = useState('registered folders');
  const [promptSize, setPromptSize] = useState('prompt style');

  // Rows that only make sense against a project. Their href picks up the
  // active project (if any) so the user does not have to re-enter the path.
  const projectDir = (activeProject.value && activeProject.value.dir) || '';
  const projectName = (activeProject.value && activeProject.value.name) || '';
  const projectQS = projectDir ? '?projectDir=' + encodeURIComponent(projectDir) : '';

  async function load() {
    try {
      const app = await loadApp({ force: true });
      const nProviders = appProviders().length;
      setProviderSummary(nProviders ? nProviders + ' configured' : 'none yet — tap to add');
      
      setPromptSize((app.app && app.app.promptSize) || 'average');
      lastShowIcons = !!(app.app && app.app.settingsIcons === true);
      setShowIcons(lastShowIcons);
    } catch (e) { /* summaries fall back to their static defaults */ }
  }

  async function loadProjects() {
    try {
      const r = await fetchJson('/api/projects/registered');
      const n = r.status === 200 && Array.isArray(r.body.projects) ? r.body.projects.length : -1;
      if (n >= 0) setProjectSummary(n ? n + ' registered' : 'none yet');
    } catch { /* keep the static summary */ }
  }

  useEffect(() => { load(); loadProjects(); }, []);

  // No page-level "Settings" heading — the tab bar already labels the page.
  // Group titles stay short to match the iOS-style inset lists. The rows
  // use the standard .group__row pattern from layout.css (same as every
  // other drill-in settings list).
  function rowLi(to, label, opts = {}) {
    const { icon, detail = null, sub = null } = opts;
    return h('li', null,
      h('a', { href: '#/' + to, class: 'group__row', 'aria-label': label },
        showIcons ? h('span', { class: 'group__row-icon' }, h(Icon, { name: icon, size: 16 })) : null,
        h('span', { class: 'group__row-label' }, label),
        sub && !detail
          ? h('span', { class: 'group__row-detail' }, sub)
          : h('span', { class: 'group__row-detail' }, detail || sub || ''),
        h('span', { class: 'group__row-chev', 'aria-hidden': 'true' }, '›')
      )
    );
  }

  return h('section', { class: 'settings-home' },
    // ---- Providers: account-level connections, not layered. -------------
    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'Providers & projects'),
      h('ul', { class: 'group__list' },
        rowLi('settings/providers', 'Providers', { icon: 'plug', detail: providerSummary }),
        rowLi('settings/projects', 'Projects', { icon: 'folder', detail: projectSummary })
      )
    ),
    // ---- App defaults: settings that apply everywhere unless a project
    // changes them. Rows describe what the setting is, not the layering —
    // the one-line footer explains "a project can change these" once. ----
    h('div', { class: 'group' },
      h('div', { class: 'group__title' }, 'App defaults', h('span', { class: 'group__title-note' }, 'Apply to every project')),
      h('ul', { class: 'group__list' },
        rowLi('settings/defaults', 'Chat defaults', { icon: 'chat', detail: promptSize }),
        rowLi('settings/dictation', 'Dictation', { icon: 'mic', sub: 'speech-to-text model' }),
        rowLi('settings/live-voice', 'Live voice', { icon: 'wave', sub: 'talk with a realtime model' }),
        rowLi('settings/prompts', 'Custom prompts', { icon: 'pencil', sub: 'app-wide system prompts' }),
        rowLi('settings/access', 'Access & passkeys', { icon: 'lock', sub: 'password & sign out' }),
        rowLi('settings/notifications', 'Notifications', { icon: 'bell', sub: 'questions & approvals' }),
        rowLi('settings/themes', 'Themes', { icon: 'palette', sub: 'colours, CSS & JS effects' }),
        rowLi('settings/extensions', 'Extensions', { icon: 'puzzle', sub: 'hooks, UI & servers' }),
        rowLi('settings/mcp', 'MCP servers', { icon: 'box', sub: 'servers & permissions' }),
        rowLi('settings/about', 'About & reset', { icon: 'info', sub: 'storage · danger zone' })
      )
      ),
      // ---- This project: settings stored with the project. Header names the
      // project so the scope is concrete. Rows describe the setting; the
      // project page itself explains how each one relates to the app layer.
      h('div', { class: 'group' },
      h('div', { class: 'group__title' },
        'This project',
        h('span', { class: 'group__title-note' }, projectName || projectDir || 'none selected')
      ),
      projectDir
        ? h('ul', { class: 'group__list' },
          rowLi('settings/project' + projectQS, 'Project settings', { icon: 'sliders', sub: 'prompt style, tools, agents' }),
          rowLi('settings/mcp' + projectQS, 'MCP servers', { icon: 'box', sub: 'servers, permissions, tools & apps' }),
          rowLi('settings/prompts' + projectQS, 'Custom prompts', { icon: 'pencil', sub: 'system prompts for this project' })
        )
        : h('p', { class: 'hint hint--compact settings-home__empty' },
            'Open a chat or pick a project first, then this project\'s settings (prompt style, tools, MCP servers, custom prompts) show up here.')
    ),
    // ---- One-line footer: explains the layering once, plainly, instead of
    // repeating "overrides / wins / shadows" on every row above. ---------
    h('p', { class: 'hint hint--compact settings-home__resolution' },
      'App defaults apply everywhere. A project can change any of them for its own folder.')
  );
}
