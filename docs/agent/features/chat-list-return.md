# Returning from a chat to the list — implementation notes

> Agent-facing reference for [`docs/features/chat-list-return.md`](../../features/chat-list-return.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

- `App.jsx` renders `ProjectsView` with a stable key while the route is the list, and keeps rendering it with `parked: true` while the route is any full-page route (`FULL_PAGE_ROUTES`) reached from the list. The page that was opened is rendered next to it.
- A parked `ProjectsView` section is `hidden`, `inert` and `aria-hidden`. `layout.css` forces `display: none` on it, because the list section takes `display: flex` on a wide screen with a single project.
- Hiding the section and turning `.app__main` into the chat's flex column both reset scroll offsets. `ProjectsView` keeps the main region's offset with a scroll listener (by the time it renders parked, App has already made the main region a non-scrolling flex column, so the offset reads 0), reads each card's chat-list offset in the render that parks it, and writes both back in a layout effect when it is shown again.
- When the list is shown again, `ProjectsView` bumps a `revision` that every `ChatList` watches. The refresh is quiet: it keeps the rows on screen and asks for as many rows as were already loaded (up to the server's 100-row page), so the restored scroll position still exists.
- `app__main--from-list` is set on the main region while a chat opened from the list is showing. It plays `mouaif-push-in` on the `.chat-view` once, on mount. The return plays `mouaif-return-in` through the `projects-view--return` class, which is removed on `animationend`.
- Both animations use a transform for 220 ms. While one plays, a fixed-position sheet inside the chat is positioned against the chat view instead of the window. The transform is gone once the animation ends.
- History is unchanged: the Back arrow still steps back through the browser history (`router.js` `back()`).
