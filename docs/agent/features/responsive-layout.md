# Responsive layout — implementation notes

> Agent-facing reference for [`docs/features/responsive-layout.md`](../../features/responsive-layout.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

The three stops are custom properties in `frontend/src/base.css`:

```css
--shell-max: none;
--list-max:  none;
--read-max:  100%;
```

All three are uncapped so the frame, the list views and the chat follow the window on a desktop. They used to be `72rem` (1152 px), `56rem` (896 px) and `44rem` (704 px); a desktop then showed the chat and its docks (the Agents card among them) as a 704 px strip with empty gutters. `--read-max` is `100%` rather than `none` because `.webpreview-dock` in `chat-composer.css` uses it in `calc((100% - var(--read-max)) / 2 + 0.75rem)`. The consumers below still read the tokens, so a length on any of them caps that measure again.

They are consumed in four places, all keyed off the frame rather than the viewport, so a phone is unaffected (every cap is inert below its own width):

- `frontend/src/layout.css` — `.app__shell` grows to `--shell-max` and centres; inside `@media (min-width: 900px)`, every direct child of `.app__main` except the chat view is capped at `--list-max` and centred with `margin-inline: auto`; `.app__tablist` caps at 32rem inside a `@media (min-width: 720px)` block so a phone keeps the full-bleed tappable bar.
- `frontend/src/chat-view.css` — `.chat-view__head` is capped at `--read-max` and centred, so the back button, title and icon column stay on the same measure as the transcript below.
- `frontend/src/chat-transcript.css` — every direct child of `.chat-view__transcript` is a full-width row (`align-self: stretch; width: 100%`) capped at `--read-max` and centred, so all rows share one left and right edge and short rows cannot shrink and float to the middle; assistant rows use `align-items: flex-start` so the bubble inside still hugs its text from that shared edge, and `.chat-msg__body` is capped at `max-width: 100%` so a long unbreakable token cannot overflow its row.
- `frontend/src/chat-composer.css` — `.chat-view__composer-row` is capped at `--read-max` and centred.

Two constraints shaped the approach:

- **Container width, not viewport width.** Everything is capped by a max width on the frame, the content column or the row itself, never by a new breakpoint that could disagree with the existing `720px` / `900px` modal and Inspector branches. Between 900 px and 1152 px the frame equals the viewport, so those viewport-based branches stay truthful.
- **A definite row width, not a stretch plus auto margins.** The first attempt capped the rows and left them `align-self: flex-start`, which put all the slack on the right; the second added `margin-inline: auto`, which *cancels* the stretch — so a row sized to its content, and a short row floated to the middle of the transcript instead of lining up with the long rows around it. Transcript rows therefore set `width: 100%` with a `max-width` measure: the box is pinned to the full inner width (or to the measure on a wide frame) and can never shrink to fit-content. The content column rule is wrapped in `@media (min-width: 900px)` so that below that width an element's own inline margin (for example a hint paragraph's 10 px gutter) is never clobbered on a phone.

Touch targets: the frame, the tab bar and every row keep their ≥ 44 px sizing at all widths.

### The 44 px floor, and where it deliberately stops
`--tap` (44px) in `frontend/src/base.css` is the minimum height for a control. A pass over the phone-width UI closed the gaps where a control that *looks* like a target was smaller than one:

| Control | Before | Now | Why it matters |
| --- | --- | --- | --- |
| Chat title (**Switch chat**) | 20 px tall | 32 px (`--tap-sm`) | The title is 16 px of text, so a 44 px box added 14 px of invisible padding and pushed the usage chips down to 4 px above the model selects. The head's first row is 66 px tall anyway (the stacked gear + globe), so the extra height bought no reachable area. Target is 260 × 32 on a phone. |
| Chat **Back**, sub-page **Back** (`.view-back`) | 32 px | `--tap` | Navigation, and both sit alone at the start of a row, so the bigger target costs no layout. |
| Project settings select | 32 px | `--tap` | Matches every other `.input` in the settings forms. |
| PWA banner **Reload** / **Retry** | 65 × 28 | 44 px hit area | `.tap-target`, so the transient strip does not get taller. |

Three controls stay compact, because for them a 44 px target *is* a 44 px box and that would visibly bloat the densest screen in the app:

| Control | Size | Why it stays small |
| --- | --- | --- |
| Model picker (`ModelPickerField`, chat header) | 200 × 26 | The trigger is its own box. At 44 px the model row grew 26 → 44 and the chat head 94 → 112 px. It is 200 px wide, so the target is comfortable. |
| Thinking level select / custom input | 110 × 26 | Same, next to it in the same row. |
| Composer textarea, send, image, tools | 32 px (pill 40 px) | The composer is the primary input; a 44 px row of glyph buttons made the pill 52 px around a single line of text. `.tap-target` is **not** usable here: an expanded hit area would sit over the textarea and steal the tap meant to focus it, so the paint is the target. |

That trade-off was measured rather than guessed: `head` and the composer pill are back to their previous heights (94 px / 40 px), and the transcript recovers the ~26 px those two rounds had cost it on a 780 px phone.

Where a control is a **glyph-only accessory standing next to another one**, the paint stays at `--tap-sm` (32 px) and only the hit area grows, via the `.tap-target` helper:

```css
/* base.css — grow the hit area, not the paint. */
.tap-target { position: relative; }
.tap-target::after {
  content: '';
  position: absolute;
  left: 50%; top: 50%;
  width: max(100%, var(--tap));
  height: max(100%, var(--tap));
  transform: translate(-50%, -50%);
}
```

The pseudo-element belongs to the control, so a tap inside it activates that control — no wrapper element and no JS. It is only safe on a control that **stands alone**: two expanded areas that overlap hand the tap to whichever control comes later in the document, which would silently make the earlier one unreachable in the overlap. Two small controls side by side therefore need the control itself sized up — and a control next to a text field (the composer) must not use it at all.

The dense settings lists are also deliberately not part of this pass: the tool tree in Settings → Project pairs a 20 px checkbox with a 24–26 px row (and its name text is intentionally not a label, so tapping a name never flips a tool), and its Off/Ask/Allow segment keeps a 20 px pill (`.tool-tree__control .seg__pill` in `tool-tree.css`). Raising those to 44 px doubles the height of a list of ~30 tools, which is a density decision for that list rather than a one-line fix. The two stacked chat-header glyph buttons (project settings, tools) stay at 32 px for the same reason: the column is 2 × 32 + 2 px, and at 44 px each the header would grow by ~24 px.

Standalone segmented controls are a different case: each one sits alone in a form (MCP server scope and transport, action type, custom prompt scope, MCP store install options), so a bigger one does not multiply down a list. Under `@media (pointer: coarse)` the base `.seg__pill` in `forms.css` is `calc(var(--tap) - 6px)`, which makes the whole control 44 px (2 px padding + 1 px border on each side). `.seg--fill` shares the full row between the action, transport, prompt and hook choices, with room for long labels. On touch screens it uses a 3 px inset with a painted border so a 44 px radio isn't clipped by horizontal scrolling. The MCP store's `.mcps-seg` repeats the coarse rule in `settings.css` because it sets its own desktop pill height. The tool-tree override is more specific and loads later still, so it keeps winning. With a mouse the control keeps its compact 32 px.

With the rebuilt UI review stack running, `node scripts/test-settings-consistency.mjs` checks the Chats add target, offline banner, Settings notes, MCP actions and segmented controls in the existing debug Chrome at 360 and 430 px. It opens and closes one test tab, with browser-only fixtures for a stopped server and a paused chat hook.

## Filling a wide window: Chats and Settings home

Both are CSS-only and leave a phone untouched.

- `frontend/src/projects.css`, `@media (min-width: 720px) and (min-height: 600px)`: `.project-card__chats` gets `max-height: max(10.0625rem, 32dvh)`. For a single project, `:has(> .projects__list > .project-card:only-child)` turns the route's `<section>` into a `height: 100%` flex column; `.projects__list`, the card and the chat list are `flex: 0 1 auto; min-height: 0`, so the card hugs a short list and caps a long one at the bottom of `.app__main`. The card's other children (head, search, footer) are `flex-shrink: 0`, otherwise the footer was squeezed to 22 px. The list stays the scroll container on purpose: `ChatList` loads the next page from its own `onScroll`, so making `.app__main` the scroller would stop infinite scroll. The `min-height: 600px` keeps a sideways phone (740 × 360) on the compact cards. The cards stay one column because the long-press reorder in `Projects.jsx` moves cards vertically.
- `frontend/src/settings.css`, `@media (min-width: 720px)`: `.settings-home` is a `4fr / 5fr` grid with rows `auto 1fr`. Groups 1 and 3 (Providers, This project) take the left column, group 2 (App defaults) spans both rows on the right, and the `1fr` second row absorbs the right column's extra height, so This project stays right under Providers. The groups are placed by `nth-child`, so a new group in `SettingsHome.jsx` needs a matching rule.
