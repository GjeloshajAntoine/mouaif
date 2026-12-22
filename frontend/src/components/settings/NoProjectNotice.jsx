// mouaif web — the page a project-only settings view shows when it was
// opened without a project (an old link, a bookmark, or a project removed
// since): say so and offer the project picker, instead of a list or form
// whose requests the server refuses with "projectDir is required".
import { h, Fragment } from 'preact';
import { Icon } from '../Icon.jsx';

export function NoProjectNotice({ title, backHref = '#/settings', backLabel = 'Back to settings' }) {
  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: backHref, class: 'view-back', 'aria-label': backLabel }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, title)
    ),
    h('section', null,
      h('div', { class: 'projects__empty no-project' },
        h('span', { class: 'projects__empty-icon' }, h(Icon, { name: 'folder', size: 22 })),
        h('p', { class: 'projects__empty-title' }, 'No project selected'),
        h('p', { class: 'projects__empty-text' }, 'Open a chat to pick its project, or add a new one.'),
        h('a', { href: '#/projects/new', class: 'btn btn--primary btn--small' }, 'Open project picker')
      )
    )
  );
}
