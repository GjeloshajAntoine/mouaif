# Editable chat view header bar — implementation notes

> Agent-facing reference for [`docs/features/editable-chat-header.md`](../../features/editable-chat-header.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

- Layout state and persistence live in `frontend/src/components/chat/headerLayout.js`: `HEADER_ELEMENTS` (id, label, hint, `defaultRow`, `required`), `DEFAULT_HEADER_LAYOUT`, `normalizeHeaderLayout`, `loadHeaderLayout`, `saveHeaderLayout`, `resetHeaderLayout`, `moveHeaderElement`, and `isDefaultHeaderLayout`. It is stored in `localStorage` under `mouaif_chat_header_layout_v3`; unknown or duplicated ids are dropped, new elements are appended to their default row, and `title` can never be hidden.
- `frontend/src/components/chat/HeaderEditPanel.jsx` provides `useHeaderLongPress` (400 ms hold with movement slop), `useHeaderWysiwygDrag` (pointer-based hit-testing directly against the live `[data-header-row]` and `[data-header-tray]` DOM elements), and the inline `HeaderEditPanel` tray.
- `frontend/src/components/chat/Chat.jsx` builds a `headerSlots` map (title, usage, model, thinking, settings, tools), renders the configured ids in place, and wraps them in draggable handles only while edit mode is active. The top row keeps the stacked title+usage column and the settings+tools icon column together when those pairs sit adjacent.
- Header DOM nodes (title, meta line, usage summary, thinking select, max output tokens) are populated imperatively, so a `useEffect` re-syncs them from `s.state` whenever the layout changes, edit mode toggles, or the chat changes.
- Styles for the live edit state, drop-zone outlines, and inline tray live in `frontend/src/chat-view.css` (`.chat-view__head-*`, `.chat-header-tray*`).
