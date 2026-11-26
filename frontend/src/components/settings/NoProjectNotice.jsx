// mouaif web — the page a project-only settings view shows when it was
// opened without a project (an old link, a bookmark, or a project removed
// since): say so and offer the project picker, instead of a list or form
// whose requests the server refuses with "projectDir is required".
import { h, Fragment } from 'preact';

export function NoProjectNotice({ title, backHref = '#/settings', backLabel = 'Back to settings' }) {
  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: backHref, class: 'view-back', 'aria-label': backLabel }, '←'),
      h('h2', { class: 'view-title' }, title)
    ),
    h('section', null,
      h('p', { class: 'hint' }, 'No project selected. Open a chat to pick a project, or use the picker to add a new one.'),
      h('div', { class: 'row row--actions' },
        h('a', { href: '#/projects/new', class: 'btn btn--primary' }, 'Open project picker')
      )
    )
  );
}
