// mouaif web — App shell, Header, BottomTab
import { h } from 'preact';
import { Icon } from './Icon.jsx';
import { lazy, Suspense } from 'preact/compat';
import { useEffect } from 'preact/hooks';
import { route, activeProject, setActiveProject } from '../api.js';
import { nav } from '../router.js';
import { PwaBanners } from './PwaBanners.jsx';
import { ActionConfirmation } from './ActionConfirmation.jsx';
import { refreshTheme } from '../theme/runtime.js';
import { SettingsHomeView } from './SettingsHome.jsx';
import { AccessSettingsView } from './AccessAuth.jsx';
import { ProjectsView } from './Projects.jsx';
import { ProjectPickerView } from './ProjectPicker.jsx';
import { SharedWithMeView } from './SharedWithMe.jsx';
import { ChatView } from './chat/Chat.jsx';
import { ExtensionMenu, extensionRouteHash } from './chat/ExtensionMenu.jsx';
import { ExtensionShortcuts } from './chat/ExtensionShortcuts.jsx';
import { ExtensionNotice } from './chat/ExtensionNotice.jsx';
import { useExtensionSurfaces, PuzzleIcon } from './chat/ExtensionDocks.jsx';
import { ThemeMockupView } from './ThemeMockup.jsx';
import { ChatReviewMockupView } from './ChatReviewMockup.jsx';
// Lazy-load every heavyweight, rarely-opened settings sub-page so its
// code is excluded from the entry bundle that every chat session loads.
// The chat / projects path only ever reaches the settings tab and the
// cheap `SettingsHomeView` index, so none of these sub-pages need to be
// in the initial JS. This drops the entry index-*.js by most of the
// ~250 kB of settings UI (the rest of the reduction is bundles that were
// already lazy: Inspector, FileEditor, and the CodeMirror chunk).
// `lazyNamed` wraps dynamic import() in Preact's <Suspense>-compatible
// lazy() and maps the module's named export to the default slot that
// Preact expects.
const lazyNamed = (loader, name) => lazy(() => loader().then((m) => ({ default: m[name] })));
const InspectorView = lazy(() => import('./Inspector.jsx').then((module) => ({ default: module.InspectorView })));
const SettingsProvidersView = lazyNamed(() => import('./SettingsProviders.jsx'), 'SettingsProvidersView');
const SettingsProviderNewView = lazyNamed(() => import('./SettingsProviders.jsx'), 'SettingsProviderNewView');
const SettingsProviderEditView = lazyNamed(() => import('./SettingsProviders.jsx'), 'SettingsProviderEditView');
const SettingsProjectView = lazyNamed(() => import('./SettingsProject.jsx'), 'SettingsProjectView');
const SettingsHiddenContentView = lazyNamed(() => import('./SettingsHiddenContent.jsx'), 'SettingsHiddenContentView');
const ShellReviewPageView = lazyNamed(() => import('./ShellReviewPage.jsx'), 'ShellReviewPageView');
const ToolOverridesPageView = lazyNamed(() => import('./ToolOverridesPage.jsx'), 'ToolOverridesPageView');
const SettingsDefaultsView = lazyNamed(() => import('./SettingsDefaults.jsx'), 'SettingsDefaultsView');
const SettingsNotificationsView = lazyNamed(() => import('./SettingsNotifications.jsx'), 'SettingsNotificationsView');
const SettingsAboutView = lazyNamed(() => import('./SettingsAbout.jsx'), 'SettingsAboutView');
const SettingsPromptsView = lazyNamed(() => import('./SettingsPrompts.jsx'), 'SettingsPromptsView');
const SettingsAgentsView = lazyNamed(() => import('./SettingsAgents.jsx'), 'SettingsAgentsView');
const SettingsAgentEditView = lazyNamed(() => import('./SettingsAgents.jsx'), 'SettingsAgentEditView');
const SettingsActionsView = lazyNamed(() => import('./SettingsActions.jsx'), 'SettingsActionsView');
const SettingsActionEditView = lazyNamed(() => import('./SettingsActions.jsx'), 'SettingsActionEditView');
const SettingsMcpView = lazyNamed(() => import('./SettingsMcp.jsx'), 'SettingsMcpView');
const SettingsMcpEditView = lazyNamed(() => import('./SettingsMcpEdit.jsx'), 'SettingsMcpEditView');
const SettingsMcpRegistryView = lazyNamed(() => import('./SettingsMcpRegistry.jsx'), 'SettingsMcpRegistryView');
const SettingsTagsView = lazyNamed(() => import('./SettingsTags.jsx'), 'SettingsTagsView');
const SettingsPricingView = lazyNamed(() => import('./SettingsPricing.jsx'), 'SettingsPricingView');
const SettingsProjectsView = lazyNamed(() => import('./SettingsProjects.jsx'), 'SettingsProjectsView');
const DictationView = lazyNamed(() => import('./DictationPage.jsx'), 'DictationView');
const LiveVoiceView = lazyNamed(() => import('./LiveVoicePage.jsx'), 'LiveVoiceView');
const SettingsThemesView = lazyNamed(() => import('./SettingsThemes.jsx'), 'SettingsThemesView');
const SettingsHooksView = lazyNamed(() => import('./SettingsHooks.jsx'), 'SettingsHooksView');
const SettingsExtensionsView = lazyNamed(() => import('./SettingsExtensions.jsx'), 'SettingsExtensionsView');
const SettingsExtensionPageView = lazyNamed(() => import('./SettingsExtensions.jsx'), 'SettingsExtensionPageView');
const ExtensionRouteView = lazyNamed(() => import('./SettingsExtensions.jsx'), 'ExtensionRouteView');
const SettingsThemeEditView = lazyNamed(() => import('./SettingsThemeEdit.jsx'), 'SettingsThemeEditView');
const routeEntry = (component, { props, fullPage = false, lazy = false } = {}) => ({
  component,
  props,
  fullPage,
  lazy
});
const ROUTES = {
chats: routeEntry(ProjectsView),
themeMockup: routeEntry(ThemeMockupView, { fullPage: true }),
chatReviewMockup: routeEntry(ChatReviewMockupView, { fullPage: true }),
// Dictation is a settings sub-page now (Settings → App defaults → Dictation),
// so it is lazy like the rest of them: the mic-recording helpers the chat
// composer shares live in `frontend/src/dictation.js`, not here, so the chat
// path no longer pays for this page's code.
settingsDictation: routeEntry(DictationView, { fullPage: true, lazy: true }),
settingsLiveVoice: routeEntry(LiveVoiceView, { fullPage: true, lazy: true }),
inspector: routeEntry(InspectorView, { lazy: true }),
picker: routeEntry(ProjectPickerView, { props: ({ dir, from }) => ({ dir, from }), fullPage: true }),
sharedWithMe: routeEntry(SharedWithMeView, { props: ({ from }) => ({ from }), fullPage: true }),
chat: routeEntry(ChatView, { props: ({ chatId, projectDir }) => ({ chatId, projectDir }), fullPage: true }),
settings: routeEntry(SettingsHomeView),
settingsProviders: routeEntry(SettingsProvidersView, { fullPage: true, lazy: true }),
settingsProviderNew: routeEntry(SettingsProviderNewView, { props: ({ type }) => ({ type }), fullPage: true, lazy: true }),
settingsProviderEdit: routeEntry(SettingsProviderEditView, { props: ({ id }) => ({ id }), fullPage: true, lazy: true }),
settingsProject: routeEntry(SettingsProjectView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from }), fullPage: true, lazy: true }),
settingsProjectTechnical: routeEntry(SettingsProjectView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from, page: 'technical' }), fullPage: true, lazy: true }),
settingsProjectOutput: routeEntry(SettingsProjectView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from, page: 'output' }), fullPage: true, lazy: true }),
settingsProjectPreview: routeEntry(SettingsProjectView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from, page: 'preview' }), fullPage: true, lazy: true }),
settingsProjectAgentFiles: routeEntry(SettingsProjectView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from, page: 'agentFiles' }), fullPage: true, lazy: true }),
settingsProjectToolView: routeEntry(SettingsProjectView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from, page: 'toolView' }), fullPage: true, lazy: true }),
settingsProjectShellReview: routeEntry(ShellReviewPageView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from }), fullPage: true, lazy: true }),
settingsProjectToolOverrides: routeEntry(ToolOverridesPageView, { props: ({ projectDir, chatId, from }) => ({ projectDir, chatId, from }), fullPage: true, lazy: true }),
settingsProjectHide: routeEntry(SettingsHiddenContentView, { props: ({ projectDir, chatId, from, filePath }) => ({ projectDir, chatId, from, filePath }), fullPage: true, lazy: true }),
settingsDefaults: routeEntry(SettingsDefaultsView, { fullPage: true, lazy: true }),
settingsNotifications: routeEntry(SettingsNotificationsView, { fullPage: true, lazy: true }),
settingsPrompts: routeEntry(SettingsPromptsView, { props: ({ projectDir, id = '', scope = '', chatId, from }) => ({ projectDir, initialId: id, scope, chatId, from }), fullPage: true, lazy: true }),
settingsAgents: routeEntry(SettingsAgentsView, { props: ({ projectDir, from, chatId }) => ({ projectDir, from, chatId }), fullPage: true, lazy: true }),
settingsAgentEdit: routeEntry(SettingsAgentEditView, { props: ({ id, projectDir, from, chatId, returnTo, isNew }) => ({ id, projectDir, from, chatId, returnTo, isNew }), fullPage: true, lazy: true }),
settingsActions: routeEntry(SettingsActionsView, { props: ({ projectDir, from, chatId, scope }) => ({ projectDir, from, chatId, scope }), fullPage: true, lazy: true }),
settingsActionEdit: routeEntry(SettingsActionEditView, { props: ({ id, projectDir, from, chatId, scope }) => ({ id, projectDir, from, chatId, scope }), fullPage: true, lazy: true }),
settingsMcp: routeEntry(SettingsMcpView, { props: ({ projectDir, from, chatId }) => ({ projectDir, from, chatId }), fullPage: true, lazy: true }),
settingsMcpEdit: routeEntry(SettingsMcpEditView, { props: ({ id, projectDir, scope, from, chatId }) => ({ id, projectDir, scope, from, chatId }), fullPage: true, lazy: true }),
settingsMcpRegistry: routeEntry(SettingsMcpRegistryView, { props: ({ projectDir, from, chatId }) => ({ projectDir, from, chatId }), fullPage: true, lazy: true }),
settingsTags: routeEntry(SettingsTagsView, { props: ({ projectId, projectDir, from }) => ({ projectId, projectDir, from }), fullPage: true, lazy: true }),
settingsPricing: routeEntry(SettingsPricingView, { fullPage: true, lazy: true }),
settingsProjects: routeEntry(SettingsProjectsView, { fullPage: true, lazy: true }),
settingsAccess: routeEntry(AccessSettingsView, { fullPage: true }),
settingsAbout: routeEntry(SettingsAboutView, { fullPage: true, lazy: true }),
settingsThemes: routeEntry(SettingsThemesView, { fullPage: true, lazy: true }),
settingsHooks: routeEntry(SettingsHooksView, { fullPage: true, lazy: true }),
settingsExtensions: routeEntry(SettingsExtensionsView, { fullPage: true, lazy: true }),
settingsExtensionPage: routeEntry(SettingsExtensionPageView, { props: ({ extensionId, surfaceId }) => ({ extensionId, surfaceId }), fullPage: true, lazy: true }),
settingsThemeEdit: routeEntry(SettingsThemeEditView, { props: ({ id, from }) => ({ id, from }), fullPage: true, lazy: true }),
extensionRoute: routeEntry(ExtensionRouteView, { props: ({ extensionId, surfaceId }) => ({ extensionId, surfaceId }), lazy: true })
};
function isFullPageRoute(name) {
  return !!(ROUTES[name] && ROUTES[name].fullPage);
}
// The page's code is still loading. Keep the head and a way back on screen, at
// the height the page will have. The page's own Back target is not known yet,
// so go to the previous screen, or to Settings on a direct link.
function RouteLoading() {
  return h('section', null,
    h('div', { class: 'view-head' },
      h('a', {
        href: '#/settings', class: 'view-back', 'aria-label': 'Back',
        onClick: (e) => { if (window.history.length > 1) { e.preventDefault(); window.history.back(); } }
      }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title', role: 'status' }, 'Loading…')));
}
function renderRoute(view) {
const entry = ROUTES[view.name];
const View = (entry && entry.component) || ProjectsView;
const getProps = entry && entry.props;
// Key the view on its identity parameters so navigating to the same route
// with a different projectDir / id / scope remounts it (fresh state + refs).
// Without this, e.g. #/settings/prompts ⇄ #/settings/prompts?projectDir=…
// reuse one component instance and leave stale selection/state behind.
const viewKey = view.name + '|' +
(view.projectDir || '') + '|' +
(view.projectId || '') + '|' +
(view.id || '') + '|' +
(view.scope || '') + '|' +
(view.page || '') + '|' +
(view.chatId || '') + '|' + (view.isNew ? 'new' : '') + '|' +
(view.extensionId ? view.extensionId + '/' + view.surfaceId : '');
const node = h(View, { key: viewKey, ...(getProps ? getProps(view) : null) });
if (!(entry && entry.lazy)) return node;
return h(Suspense, {
key: viewKey,
fallback: h(RouteLoading)
}, node);
}
// ---- The parked chat list -----------------------------------------------
// Opening a chat used to unmount the Chats tab, so Back rebuilt it from the
// network: every card showed "loading chats…", the cards replayed their
// entrance, and the scroll position was gone. The list now stays mounted,
// hidden, under every drill-in page reached from it (a chat, a settings page
// opened from that chat, the folder picker…) and is shown again on the way
// back. Leaving through anything else (the Settings or Inspector tab) drops
// it. See docs/features/chat-list-return.md.
let keepList = false;
// The route shown before the current one, to tell a drill-in from the list
// (which slides in) from any other way of reaching a chat.
let shownView = null;
let cameFrom = '';
function isListRoute(view) {
return view.name === 'chats' || !ROUTES[view.name];
}
// ---- Tab icons ---------------------------------------------------------
const TabIcon = {
  chats: h('svg', { viewBox: '0 0 24 24', width: 22, height: 22, 'aria-hidden': 'true' },
    h('path', { d: 'M2 5a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H9.5l-3.72 3.72A1 1 0 0 1 4 22.56V18H5a3 3 0 0 1-3-3V5Z', fill: 'currentColor' })),
  inspector: h('svg', { viewBox: '0 0 24 24', width: 22, height: 22, 'aria-hidden': 'true' },
  h('path', { d: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm0 3v2h16V7H4Zm0 4v2h7v-2H4Zm0 4v2h7v-2H4Zm9 0v2h7v-2h-7Z', fill: 'currentColor' })),
  settings: h('svg', { viewBox: '0 0 24 24', width: 22, height: 22, 'aria-hidden': 'true' },
    h('path', { d: 'M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.84a.5.5 0 0 0-.5.42l-.36 2.54a7.03 7.03 0 0 0-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.66 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88L2.78 14.16a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.5.39 1.05.71 1.63.94l.36 2.54a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.54c.58-.23 1.13-.55 1.63-.94l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.04-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z', fill: 'currentColor' }))
};

// At most this many app.route pages get a tab; the rest are in the header menu.
const MAX_ROUTE_TABS = 2;

function BottomNav() {
  const view = route.value;
  const routes = useExtensionSurfaces((activeProject.value && activeProject.value.dir) || '', 'app.route').slice(0, MAX_ROUTE_TABS);
  const tabs = [
  { to: 'projects', name: 'chats', label: 'Chats' },
  { to: 'inspector', name: 'inspector', label: 'Inspector' },
  ...routes.map((r) => ({ to: extensionRouteHash(r), name: 'extensionRoute', ext: r, label: r.title })),
  { to: 'settings', name: 'settings', label: 'Settings' }
  ];
  const isActive = (t) => view.name === t.name
    && (!t.ext || (view.extensionId === t.ext.extensionId && view.surfaceId === t.ext.surfaceId));
  return h('nav', { class: 'app__tabbar', 'aria-label': 'Primary' },
  h('ul', {
    class: 'app__tablist',
    // The grid's column count comes from the tab list itself, so this
    // array stays the only place a tab is declared (see layout.css).
    style: { '--tab-count': tabs.length }
  },
      tabs.map(t => h('li', { class: 'app__tabitem', key: t.to },
        h('a', {
          href: '#/' + t.to,
          class: 'app__tab' + (isActive(t) ? ' is-active' : ''),
          'aria-current': isActive(t) ? 'page' : null
        },
          h('span', { class: 'app__tab-icon' }, t.ext ? h(PuzzleIcon, { size: 22 }) : TabIcon[t.name]),
          h('span', { class: 'app__tab-label' }, t.label)
        )
      ))
    )
  );
}

// The brand mark inside the header logo — the same round-capped "m"
// stroke used by the PWA icon generator (frontend/build/generate-icons.js)
// for small tiles, so the in-app logo and the launcher icon stay in sync.
// Geometric angled "M" mark — a clean, angular brand glyph that stays
// legible at the 16px header size. Distinct from the lowercase "m" the
// PWA launcher uses, so the in-app header reads as its own mark.
const BrandMark = h('svg', {
viewBox: '-0.05 0.04 1.16 1.04',
width: 11,
height: 11,
fill: 'none',
stroke: 'currentColor',
'stroke-width': '0.17',
'stroke-linecap': 'round',
'stroke-linejoin': 'round',
'aria-hidden': 'true'
}, h('path', { d: 'M0.16 0.98 L0.16 0.14 L0.50 0.62 L0.84 0.14 L0.84 0.98' }));

function Header({ flush }) {
  return h('header', { class: 'app__header' + (flush ? ' app__header--flush' : '') },
    // A real fixed element is required for iOS standalone PWAs. WebKit can
    // blur normal-flow translucent headers even when the page scrolls in an
    // inner container, while this strip gives the status bar an opaque paint
    // target without intercepting taps.
    h('div', { class: 'app__ios-top-strip', 'aria-hidden': 'true' }),
    h('div', { class: 'app__brand' },
      h('span', { class: 'app__logo', 'aria-hidden': 'true' }, BrandMark),
      h('h1', { class: 'app__title' }, 'mouaif')
    ),
    // app.panel views and app.route pages (docs/features/extensions.md): app-wide, no chat.
    h(ExtensionMenu, { projectDir: (activeProject.value && activeProject.value.dir) || '', slot: ['app.panel', 'app.route'] })
  );
}

export function App() {
  const view = route.value;
  // Detect OAuth sign-in completion from the redirect-back flow (iOS PWA /
  // popup-blocked fallback). When startSignIn() redirects the current page to
  // the OAuth provider, the callback handler auto-redirects back to /
  // after the exchange completes. On mount, check sessionStorage for a
  // pending-oauth marker and, if found, navigate to the provider settings so
  // the user sees the signed-in account without having to find the provider
  // manually. The marker is removed after one read so a subsequent page
  // reload doesn't re-trigger the navigation.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('oauthPending');
      if (!raw) return;
      sessionStorage.removeItem('oauthPending');
      const pending = JSON.parse(raw);
      if (pending && pending.provider && Date.now() - (pending.started || 0) < 10 * 60 * 1000) {
        // Navigate only if the user isn't already on a deeper route
        // (e.g. they navigated away after the sign-in completed).
        if (view.name === 'chats' || view.name === 'settings' || view.name === 'settingsProviders') {
          // Back to the connection being edited, or to the add form it came
          // from when the sign-in was for a connection that does not exist yet.
          nav(pending.connection
            ? 'settings/providers/' + encodeURIComponent(pending.connection)
            : 'settings/providers/new/' + encodeURIComponent(pending.choice || pending.provider));
        }
      }
    } catch (_) { /* sessionStorage unavailable */ }
  }, []);

  // Fetch the active theme once the access gate has let the app mount, and
  // start its script (docs/features/themes.md). The tokens and CSS were
  // already painted from the local cache by bootTheme() in main.jsx.
  useEffect(() => { refreshTheme().catch(() => {}); }, []);

  // Track the active project so SettingsPrompts (and any other
  // project-scoped view reached from Settings) can resolve the
  // project directory without asking the user to type it. The chat
  // route is the authoritative source; the picker route is a
  // tentative "the user is browsing this folder" signal.
  const chatDir = (view.name === 'chat' && view.projectDir) || '';
  useEffect(() => {
    if (chatDir && chatDir !== activeProject.value.dir) setActiveProject(chatDir, '');
  }, [chatDir]);
  const showTabBar = !isFullPageRoute(view.name);
  if (view !== shownView) { cameFrom = shownView ? (isListRoute(shownView) ? 'list' : shownView.name) : ''; shownView = view; }
  const onList = isListRoute(view);
  if (onList) keepList = true;
  else if (!isFullPageRoute(view.name)) keepList = false;
  const list = onList || keepList ? h(ProjectsView, { key: 'chat-list', parked: !onList }) : null;
  const body = onList ? null : renderRoute(view);
  return h('div', { class: 'app__shell' },
    h(Header, { flush: view.name === 'chat' }),
    h(PwaBanners, null),
    h(ActionConfirmation, null),
    h(ExtensionNotice, null),
    h('main', {
      class: 'app__main'
        + (showTabBar ? '' : ' app__main--flush')
        + (view.name === 'chat' ? ' app__main--chat' : '')
        + (!onList && cameFrom === 'list' ? ' app__main--from-list' : '')
    }, list, body),
    showTabBar ? h(BottomNav, null) : null,
    h(ExtensionShortcuts, { projectDir: (activeProject.value && activeProject.value.dir) || '' })
  );
}
