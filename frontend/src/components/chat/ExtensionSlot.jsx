import { h, Fragment } from 'preact';
import { useExtensionSurfaces } from './ExtensionDocks.jsx';

// The caller owns presentation and mounting policy; the slot only selects views.
export function ExtensionSlot({ projectDir, name, render }) {
  const surfaces = useExtensionSurfaces(projectDir, name);
  return h(Fragment, null, surfaces.map((surface) => render(surface, surface.extensionId + '/' + surface.surfaceId)));
}
