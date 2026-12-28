// Stable mount ref: panels open above their button. Reveal the beginning
// even if other docks fill the scroller, without moving the transcript or
// resetting the user's position when the panel's data refreshes.
export function revealDockPanel(panel) {
  if (panel) panel.parentElement.scrollTop = panel.offsetTop;
}
