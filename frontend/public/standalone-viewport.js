// Request the safe viewport before the installed iOS app renders.
if (navigator.standalone === true) {
  const viewport = document.querySelector('meta[name="viewport"]');
  if (viewport) viewport.content = viewport.content.replace('viewport-fit=cover', 'viewport-fit=contain');
}
