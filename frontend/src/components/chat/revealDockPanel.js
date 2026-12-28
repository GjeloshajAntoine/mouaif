// Stable mount ref: a panel opens under its bar, inside their .dock-section.
// Bring the bar to the top of the shared scroller so its title and Close are
// in view with the panel, without moving the transcript or resetting the
// user's position when the panel's data refreshes.
export function revealDockPanel(panel) {
  const section = panel && panel.closest('.dock-section');
  if (section) section.parentElement.scrollTop = section.offsetTop;
}
