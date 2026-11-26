// The "?" help popovers on settings pages are <details class=
// "settings-project__info"> elements whose body floats over the cards below.
// A <details> only closes when its own summary is tapped, so an open one
// stayed on screen and covered buttons until the user found the "?" again.
// One document-level listener closes them the way a popover should: a tap
// anywhere outside the open popover, or Escape.

const OPEN = 'details.settings-project__info[open]';

function closeAll(except) {
  for (const el of document.querySelectorAll(OPEN)) {
    if (el !== except) el.open = false;
  }
}

export function startInfoPopoverDismiss() {
  document.addEventListener('pointerdown', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    // Taps inside a popover (its "?" or its text) leave that one alone, so
    // the summary's own click can still toggle it.
    closeAll(target ? target.closest(OPEN) : null);
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || !document.querySelector(OPEN)) return;
    const inside = ev.target instanceof Element ? ev.target.closest(OPEN) : null;
    closeAll(null);
    // Return focus to the "?" that opened it; the Escape is used up so a
    // page-level Escape (Back) does not also fire.
    if (inside) {
      inside.querySelector('summary')?.focus();
      ev.stopPropagation();
    }
  }, true);
}
