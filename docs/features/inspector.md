# Inspector: debug a page from your phone

## Overview

Use **Inspector** to control a Chrome tab from mouaif. You can try a CSS change, check a console error or inspect a failed request without switching to the computer running Chrome.

![Trail notes in Preview with the Phone preset and all five Inspector panels enabled](./images/inspector/mobile-360-all-on.png)

## Getting started

1. On the computer running mouaif, start Chrome or Chromium with remote debugging enabled. Use a separate browser profile and keep the debugging port private. The default endpoint is `http://127.0.0.1:9222`.
2. Open **Inspector** in mouaif. If prompted, enter the debugger URL and choose **Save & discover**. **Discover** alone uses the saved endpoint. Under **Open tabs**, tap the page you want. If you just opened it in Chrome, tap **Refresh targets** first.
3. To start from a URL instead, enter it under **Inspect a page** and tap **Open & inspect**. Check the title and address before interacting with the page.

The URL must work from Chrome’s computer. If the site runs on that computer, `localhost` refers to it, even when you’re using mouaif on your phone.

The target list contains attachable Chrome targets only. Chrome's own UI entries — such as `chrome://newtab`, `chrome-untrusted://…`, and `devtools://…` — are filtered out because they do not expose a usable page inspection surface. Extension targets (including the built-in PDF viewer), `file:` pages, and `about:blank` remain available when Chrome exposes them.

## Usage

### Try a style change

Try rounding the corners of a button. The change affects only the open tab, not your source files.

1. Turn on **Preview** and **Styles** in the panel bar. Tap the Preview title to choose **Phone**.
2. In **Styles**, tap **Pick from preview**. When the control reads **Stop picking**, tap **Save trail** (or a button on your page). This selects the button instead of pressing it.
3. Inspector returns to **Styles**. Check the selected element, then tap **+** beside `border-radius`. In this example, the radius changes from `13px` to `14px`.
4. Open **Computed** to verify the new value. To undo the edit, expand **Changes** and tap the undo arrow before selecting another element.

![Pick mode active in Styles, ready to select Save trail in Preview](./images/inspector/pick-360.png)

[See the Styles walkthrough](./inspector-styles.md) for the controls shown in the Trail notes example.

## Panels

The current URL appears in a full-width text box below the page title. Tap the title or the box to edit it. Press **Go** or **Enter** to navigate, or **Escape** to restore the current URL. The chevron returns to the target list; the arrows beside the title navigate the inspected tab’s history.

Use the sticky **Preview / Styles / Console / Network / Info** bar to toggle panels. Highlighted icons indicate visible panels. A panel’s eye button also hides it. At least one stays visible.

In **Styles**, choose **Pick from preview**, **Browse element tree**, or enter a CSS selector. Once you select an element, the header shows controls to clear the selection, refresh its styles or pick another element.

Opening a panel scrolls it into view. **Pick from preview** brings the page into view; selecting an element takes you back to **Styles**. Refreshing the current selection keeps your place.

Tap the expand icon beside the eye to give a panel the full screen. You can check the number of Console messages and Network requests in the bar without opening either panel.

A header dot replaces the steady “connected to …” message. Other status messages and **Reconnect** appear below the panel bar. If the connection drops, the Inspector attaches to the same tab again by itself; see [Reloads and dropped connections](#reloads-and-dropped-connections). Selector and tree entry controls are unavailable while disconnected.

### 1. Preview panel
- **Live page preview** — captures full-height snapshots of the active page. For Chrome's built-in PDF viewer, the Inspector automatically switches to a viewport capture so Chrome includes the separately composited PDF pages instead of showing only the empty viewer UI shell.
- **Select without clicking** — choose **Pick from preview** in [Styles](./inspector-styles.md). A successful selection ends pick mode. If nothing is selected, try another spot or tap **Stop picking** to resume normal taps. Hiding **Styles** or **Preview**, or disconnecting from the tab, also ends pick mode. See [Inspector touch controls](./inspector-touch-controls.md).
- **Fit width / natural size** — a toggle in the preview footer (and in the full-screen header) switches between two zoom modes. **Fit** scales the screenshot to the frame width, so a tall page scrolls vertically — the default for narrow pages. **Natural size (100%)** renders the capture at the page's own CSS size, so a wide page (e.g. the **Laptop** 1280 px preset) shows readable text and pans both axes instead of being squashed to a ~30% thumbnail. The capture is a *device-pixel* image, so the panel divides its width by the preset's `deviceScaleFactor` before painting it: a 2×-retina Phone capture of a 375 CSS px page paints 375 CSS px wide, not 750. That keeps the page's proportions on screen, keeps the screenshot 1:1 with the physical pixels of a matching display instead of a soft 2× upscale, and keeps the panning surface four times smaller. dpr 1 captures are unchanged. Only an explicit tap on the toggle is persisted (under `mouaif:inspector:previewZoom2`); the auto-fit decision below is deliberately **not** stored, because it is derived from the frame's measured width and should be re-evaluated per viewport preset. The v1 `mouaif:inspector:previewZoom` key is read once and discarded: it was also written by the auto-fit path, so a derived value was indistinguishable from a real preference. On the first render the panel auto-selects a sensible default: if a page would fit the frame at ~60% width or more it stays in **Fit**; if it would be shrunk below that (unreadable) it switches to **Natural size** — so a wide page is readable without hunting for the toggle. Switching the mode manually always wins. The auto-fit threshold compares the frame against the page's **CSS** width, not the capture's device-pixel width, so a retina capture (the Phone/Phone+ presets at `deviceScaleFactor: 2`, whose screenshot is 2× the page's CSS width) is measured correctly — a narrow phone page stays in **Fit** instead of being misread as too wide. "Switching it manually always wins" is enforced across remounts, not just within one: the one-shot gate is a ref, so it resets every time the panel is mounted, and the Preview panel *is* remounted by ordinary taps (its chip being toggled, its full-screen overlay round-tripping, a full-screen card swap). The stored value is therefore read as the mark of a decision — the v2 key is written on *every* toggle, `fit` included — and the auto-fit refuses to act while it is present. Without that, a wide preset snapped the preview back to natural size (panning, and losing the frame's scroll position) after the user had chosen **Fit**, so the preview appeared to blink between two framings on every panel switch.
- **Interactive tapping** — tap anywhere on the screenshot to click elements or interact with the page remotely. A tap is mapped to the page through the image's own bounding rect, so it stays accurate after you pan the frame (scroll down/right). The frame's scroll offset is not added a second time — `getBoundingClientRect()` already accounts for it — which keeps a pan-then-tap click on the exact element you aimed at, no matter how far you scrolled.
- **A tap is not a swipe.** The preview frame is a scroll container, so on a phone every pan of the page ends with the browser firing a `click` on whatever the finger lifted over — which forwarded a real click into the inspected page at the end of every scroll, activating links and buttons the user never meant to press. The frame tracks the gesture: a press is recorded on pointer-down and dropped once the finger moves past a ~10 px slop, once the frame actually **moves** (momentum, a trackpad, or a scrollbar drag can start a scroll with no `pointermove` on the frame), or on `pointercancel`. Only a surviving tap reaches `clickAt`. The same guard covers the full-screen overlay.

  The frame has two writers — the finger, and the panel's own capture loop — so a `scroll` event on its own does not mean the user panned. The guard therefore compares the frame's offset with the one it snapshotted at pointer-down: a `scroll` that fires for the loop's own reasons (it restores the offsets it read before swapping the `<img>`, and a capture of a page whose height changed makes the browser clamp the offset) leaves the frame where the finger found it and **keeps** the tap, while a real drag leaves it moved and drops it. Cancelling on any scroll event is what made taps silently do nothing in the preview: in pick mode that was worst, because the mode is only disarmed by a *successful* pick, so a dropped tap left the banner armed, the Styles panel empty, and nothing said about why.
- **A tap that cannot reach the page says so.** `clickAt` is a CDP round-trip that can fail (a target that navigated away, a timeout, a dropped socket). The failure is reported in the status pill above the panels, because a swallowed error is indistinguishable from a tap the gesture guard dropped.
- **Full text input** — tap a text field in the live preview to focus it, then type into the panel's **Type into page** bar (the keyboard icon in the Preview header). The whole string is forwarded to the focused element with CDP `Input.insertText`, which handles spaces, unicode, and emoji in one shot. An adjacent **↵** button sends a real Enter keypress so forms submit and textareas get a newline instead of a literal character. The same bar appears in the full-screen preview overlay so you can keep filling forms while it's open.
- **Scroll & navigation** — scroll through tall pages and follow links in real-time.
- **Height is capped, not stretched** — the screenshot takes its natural height up to a `40 dvh` ceiling with a `160 px` floor, then the frame scrolls. Letting the frame *fill* the card made a short page's capture stretch into a tall column, so the Preview card was mostly screenshot and the cards below it were pushed off the screen. The tighter ceiling is what keeps the Styles card visible under Preview on a phone.
- **Viewport size presets** — a dropdown in the Preview panel header applies a CDP device-metrics override to the inspected page: **Auto** (native size), **Phone** (375×667), **Phone+** (414×896), **Tablet** (768×1024), and **Laptop** (1280×800). On screens up to 430 CSS pixels wide, a new session defaults to **Phone** rather than the headless browser's desktop-sized native viewport; wider screens default to **Auto**. A saved size choice always wins, including an explicit **Auto** choice. The page reflows live so media queries and responsive breakpoints respond as if the browser were that size. The phone presets emulate a retina handset (`deviceScaleFactor: 2`) so the capture is sharp on a real phone instead of a soft 1× upscale. The trigger is deliberately the most compact control in the header: a `0.74rem` label, `3px` chevron gap, `12px` chevron, and `0 8px` padding, so the pill measures 60 px for **Auto** and 72 px for the widest preset (**Laptop**) at 360 px instead of 72 / 89 px. That matters because the panel head is a single row at 360 px shared with the full-screen, refresh, type, and hide/show buttons — every horizontal pixel the trigger takes comes out of the full-screen button or pushes those actions onto a second row. Only the footprint shrank; the height stays at the 44 px `--tap` minimum.
- **Continuous refresh** — while Preview is visible, a low-resolution CDP `Page.startScreencast` supplies event-driven repaint notifications. Each frame is acknowledged after its full-page screenshot, so Chrome applies natural backpressure while animations, typing, hover states, and DOM mutations remain live without a busy polling loop. The pacing window opens when the previous capture *finished* (not when it started), which keeps a slow full-page capture from being followed immediately by another one — at most one capture per ~250 ms. A screencast frame is emitted for *every* visual change (each animation frame of a transition, each hover, each keystroke), and each one costs a full-page PNG encode plus a decode in the `<img>`, so a tighter window let a busy page drive the loop at the encoder's own limit — the hitch a user reads as the preview stuttering under their finger. Lifecycle captures (`Page.frameNavigated` and `Page.frameStoppedLoading`) plus a slow 3 s safety retry cover older targets that do not support screencasting. Captures whose PNG is byte-identical to the one already on screen are dropped before the swap, so an unchanged page re-decodes nothing and never has its scroll offsets rewritten.
- **Unchanged captures are dropped** — a page that did not change between two captures produces a byte-identical PNG. The panel compares each capture with the one already on screen and returns early when they match, so an idle page costs no image decode, no layout, and no scroll write. Without that guard every poll re-assigned the same image, which re-decoded the capture and rewrote the frame's scroll offsets on each tick — visible as the preview hitching while you scrolled it.
- **Capture quality** — previews use lossless PNG at the inspected page's native capture resolution, avoiding JPEG artifacts around small text, colored edges, and fine UI details. The panel, full-screen view, and Draft Craft annotation all use the same lossless image; no setting is needed. The capture already *is* base64 PNG, so it is published straight to the `<img>` as a `data:` URL and decoded natively by the browser; it is never copied through JavaScript (no `atob` byte loop, no intermediate `Blob`/object URL) and no wrapper re-encodes it. Viewport sizing and tap coordinates are unchanged. PNG captures can use more bandwidth on photo-heavy pages, so the single-capture backpressure still limits work on slower connections. The discarded screencast signal stream stays low-resolution JPEG (`quality: 20`, 320×320) because it is only a change detector, not the rendered image.
- **Refresh preview** — a refresh button in the Preview panel header forces a fresh screenshot on tap, independent of automatic capture. During a page reload, the load-complete capture is queued behind any in-progress navigation capture so the newly loaded content replaces Chrome's transient blank frame immediately. Screenshot requests time out after 8 seconds so an unresponsive Chrome target cannot leave the preview stuck on `capturing…`; automatic retries continue afterward.
- **The first frame does not wait for the safety poll.** The panel mounts as soon as a target is picked, which is *before* its CDP socket has finished opening, so the mount-time capture normally fails with `not connected`. The 3 s safety poll used to be the only other retry, so a slow connect left the panel on `capturing…` with an empty frame for up to three seconds — long enough that the only way to see the page was the header's **Refresh** button, which read as "the preview does not show until I refresh". While nothing is on screen yet, a failed capture now re-arms itself quickly (120 ms at first, backing off to 1 s), so a connecting socket is retried until it answers and the page appears on its own. The fast retry stops the moment an image lands, resets its backoff, and never fires a second capture while one is in flight; a target that never comes up falls back to the slow poll rather than being hammered.
- **Full-screen preview** — the Preview panel header's full-screen button opens the live preview in a viewport-spanning overlay that renders above the app dock. That button is the card's own: every panel header now carries one in the slot the panel name used to fill, and Preview's opens this overlay while the other four expand their card over the viewport (see [Inspector full screen](./inspector-fullscreen.md)). The overlay header mirrors the Web preview modal: it shows the live page's title (from `document.title` via CDP `Runtime.evaluate`) with a small host subtitle on the left, plus a **Refresh** button (re-captures the screenshot), a **Capture size** dropdown (the same Auto / Phone / Phone+ / Tablet / Laptop presets the panel uses), and a close button on the right. The page identity is seeded two ways so the header is never wrong: the panel takes the attached target's own `url` + `title` on mount (a page that is *already loaded* when the Inspector attaches emits no `Page.frameNavigated`, so without this the header stayed on its raw-URL fallback with a blank host line), and it re-reads `document.title` when the document finishes loading (`Page.frameStoppedLoading`), because the navigation-time read fires before the new document is ready and can come back empty. On narrow phones (<430 px) the Refresh button collapses to icon-only and keeps that glyph **centred** in its 44 px square, the size dropdown fills the remaining width, and the close button floats to the top-right corner so all controls stay inside their 44 px tap targets. The close button is offset from the **header's** top edge, not the viewport's: the overlay already pads out the status-bar safe area, so measuring from the viewport would apply that inset twice and drop the ✕ onto the size dropdown below it. This header keeps its two-row layout on purpose: it carries one control more than the Web preview viewer (a zoom toggle as well as Refresh, Size and Close), so forcing a single row would leave the live page title only about three characters on a 320 px phone — a worse trade than the vertical space it saves. The same capture loop keeps running, so the overlay stays live; tap-to-click and scroll still work, and the overlay closes via its close button or the Escape key. Opening it also ends the card full-screen mode, so the two states can never both be in force.
- **Draft Craft annotation** — draw on the latest preview and add it to a chat draft. The full-screen annotation surface renders above the app dock, including on narrow mobile viewports.

### 2. Styles panel

Select an element in Preview, browse the element tree or enter a CSS selector. The [Styles panel](./inspector-styles.md) shows a close-up of the element, its place in the document and its CSS. The navigator opens automatically when you select an element. Drag the right-edge handle vertically to resize the tree. Below it, **Applied styles** holds the quick controls and **+ Override**, **Style** the matching CSS rules, and **Computed** the resolved values.

### 3. Console panel
- **Live logs** — see `console.log`, `info`, `warn`, and `error` messages with timestamps and severity indicators.
- **Interactive JavaScript Console** — execute JS expressions directly on the page with autocomplete for globals, properties, and element IDs. The editor is one line tall while it is empty and grows with the expression up to ~32 dvh, then scrolls inside itself, so the card is never mostly empty and a long entry is never clipped. **Enter inserts a newline** (with the line's indent) and **`Ctrl`/`Cmd` + Enter** evaluates, the same split the chat composer uses: a console entry is often several lines, and Enter is the one key a phone's soft keyboard always offers. The strip's **↵** button is the only way to indent on touch, where there is no `Tab` key. See [Inspector JavaScript console](./inspector-js-console.md).
- **Stack traces** — tap any log row to inspect formatted stack traces and object details.

### 4. Network panel
- **Request inspector** — view live HTTP requests and responses, status codes, transferred sizes, and timing metrics.
- **Request headers & payloads** — tap any request to inspect headers and response bodies.
- **Color-coded status** — quick visual indicators for successful, redirected, pending, or failed network calls.
- **Two lines per row** — the method, status and resource path appear above the type, size, duration, origin, MIME type and IP. Tap a row to read the full URL and details.

### 5. Info panel
- **Page vitals** — monitor live DOM node counts, JavaScript heap usage, event listeners, frame rates, and layout recalculations.

Info refreshes about every 2.5 seconds.

### Reloads and dropped connections

Reloading or navigating the inspected page clears the selected element and its undo list, because both belong to the old page: select the element again. If the page replaces the element, as React apps often do, **Refresh styles** tells you it is gone.

Phones cut the connection a few seconds after you switch to another app. When you come back, the Inspector reconnects to the same tab and keeps your open panels and the Console and Network logs. Console messages logged while you were away are added; network requests made in that time are not recorded. The selected element and its undo list are cleared, so select the element again.

If the connection drops while you are using the Inspector, it retries for about 30 seconds. After that, tap **Reconnect** to try again. If the tab was closed or Chrome restarted, go back to the target list and choose another tab.

### Entry retention

Console and Network each keep the newest **2,000 entries**. Going back to the target list or opening another tab clears both logs; an automatic reconnect keeps them. [Add an entry to a chat draft](./inspector-add-to-chat.md) before leaving the tab if you need to keep it. Check the draft for private headers, URLs or response data before sending.

## Tab management

The header shows the page title and editable URL alongside Back, Forward and Reload. Tap the address or title to edit in place. Press **Enter** or the keyboard’s **Go** to navigate, or **Escape** to restore the current URL.

Use the tray to:
- Enter a new URL to navigate the tab.
- **Go back** — the back arrow icon navigates the tab one entry back in its history (CDP `Page.navigateToHistoryEntry`). If there's no previous entry the action is a friendly no-op — the status pill reads "no page to go back to" instead of an error.
- **Go forward** — the matching arrow next to it steps the history cursor one entry the other way, for a tab you navigated back from (followed a link, tapped Back, then wanted the page again). Same no-op contract: with nothing ahead, the pill reads "no page to go forward to".
- **The two arrows know what is available.** After every navigation the nav tray reads the attached tab's session history (CDP `Page.getNavigationHistory`) and disables whichever arrow has nowhere to go, so an unavailable step is *visible* before the tap instead of only being reported afterwards. The arrows are dimmed in place rather than hidden, so the row keeps its width — the URL field never jumps sideways when a navigation changes what is available. When the history has not been read (a fresh attach whose read is still in flight, or a read that failed) both arrows stay tappable and the server's own verdict answers the tap, so the row degrades to "tell me why" rather than to a dead control.
- **Reload** the page.

From the **Tab actions** menu:
- **Open in new tab** in the attached browser.
- **Close tab** when done — opens an in-app confirmation sheet (see below).

Every chrome control is a full-size, touch-first target. The back/forward/reload/Go buttons in the tray, the panel-head full-screen / refresh / type / eye toggles, the preview-size dropdown, the panel chips, the Styles card header's clear / refresh / pick buttons and the identity chip in that card's body (the selected element, tap to copy its selector), and the Styles panel's touch control surface (group tabs, segment chips, steppers, unit chips, box-model edges, swatches) all use the ≥ 44 × 44 px `--tap` size, so nothing in the inspector relies on a hover-only or sub-44 px tap. The dropdown, popover, and target-row menus also use 44 px rows. A disabled history arrow keeps that 44 px size and is dimmed in place rather than removed, so the row's other controls never shift under the thumb.
To focus on one panel, tap the [full-screen button](./inspector-fullscreen.md) next to the eye in the panel header. Tap it again to return to the stack.

The selected element's own identity (`header.image-mode-dialog-header` plus its box size) is a **tappable chip, the first row of the Styles card body**, and it taps to **copy the selector** — the desktop Styles pane's *Copy selector*. The outcome is reported in the status pill, so a blocked clipboard write is visible instead of silent. The three card-wide actions that used to share that line — Clear, Refresh and Pick, three labelled buttons — moved up into the card header instead, which is where the panel's other chrome lives; with the whole row to itself the identity fits the labels the inspector produces at the 360 px minimum (only a pathologically long `tag#id.class` still ellipsizes, where the old shared row ellipsized everything), and the header stays on a single line. The chip disappears when the selection is cleared with ✕, and it comes back when the panel is switched off and on again, because the panel re-adopts the element the Inspector retains.

The **Canvas** workspace puts a resizable DOM navigator above **Applied styles / Style / Computed**. Drag the handle to give the editor more room. **Back** revisits a selected element; **Undo** reverses edits. See [Inspector Styles panel](./inspector-styles.md).

### Closing a tab

Close tab is destructive, so the Inspector prompts for confirmation before sending the request to Chrome. Both entry points (the per-row `…` menu in the targets list and the header overflow menu of an attached tab) open the same in-app sheet:

- The sheet shows the tab's title in quotes (or the URL host when the title is empty) so the user can confirm the right target.
- **Cancel** dismisses the sheet with no network call.
- **Close tab** sends `POST /api/inspector/close` with `{ targetId }`. On success the Inspector disconnects the live CDP session, returns to the targets list, and refreshes the target list so the closed tab disappears. Failures surface on the status pill instead of re-opening the sheet.
- Target-row menu actions pass the selected target first and the action name second, matching the shared action handler. This keeps both **Reload** and **Close tab** functional from each row's `…` menu.

The previous design used `window.confirm`, which some embedded web views auto-dismiss and return `false` without rendering a dialog; the close handler then early-returned and the user saw the button as inert (no status pill, no network call). The in-app sheet renders inline so it always renders, always accepts input, and obeys the mobile-first UI rules (≥ 44 × 44 px tap targets, safe-area padding).

## Related

- [Inspector JavaScript console](./inspector-js-console.md) — enter a multiline expression and run it with Ctrl+Enter or Cmd+Enter.
- [Inspector Styles panel](./inspector-styles.md) — tap an element to edit its CSS.
- [Add Inspector entries to a chat](./inspector-add-to-chat.md) — send a log row or a request to a draft.
- [Chrome Debug MCP](./chrome-debug-mcp.md) — letting the AI assistant automate the browser.
- [Web preview tool](./webpreview.md) — in-chat page preview thumbnails.
