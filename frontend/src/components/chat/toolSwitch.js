// mouaif web — the Off/Ask/Allow switch as a chat tool row's only control
//
// In settings a tool row carries a checkbox (selection) and a switch
// (authorization). In a chat both said the same thing — an Off tool reads
// unchecked and checking it restores Ask — so the chat trees (the transcript
// Tools card and the composer tool popup) drop the checkbox from every row
// that has a switch, and from a simplified-view category whose tools all have
// one (ToolTree's `hideControlledCheckboxes`). The switch then carries the
// checkbox's job:
//
//   - a row that is not on (left out of the chat's selection, or its gate
//     Off) reads Off, so a deselected tool never shows Ask while hidden;
//   - picking Ask or Allow on a row that is not fully on first turns it on
//     through the checkbox's own path (toggleToolGroup: adds it to the
//     selection and restores an Off gate to Ask), then saves the picked mode.
//
// Picking Off only writes the mode, as before.

import { groupToolNames } from '../ToolTree.jsx';

// rowState(row, group?) -> { names, on, allOn }
//
// `row` is a ToolTree group (pass no `group`) or a leaf of `group`. The
// names are the function names the checkbox would have toggled; `on` / `allOn`
// come from the `checked` flags buildToolGroups already computed.
export function rowState(row, group) {
  if (group) {
    return { names: [row.id], on: !!row.checked, allOn: !!row.checked };
  }
  const tools = row.tools || [];
  let names = groupToolNames(row);
  // A stopped MCP server with no cached tools toggles its server gate.
  if (!names.length && String(row.id).startsWith('mcp-')) names = ['mcp__' + row.id.slice(4) + '__*'];
  if (!tools.length) return { names, on: !!row.checked, allOn: !!row.checked };
  return {
    names,
    on: tools.some((t) => t.checked),
    allOn: tools.every((t) => t.checked)
  };
}

// shownMode(state, mode) -> the mode the switch displays
export function shownMode(state, mode) {
  return state.on ? mode : 'off';
}

// pickThrough(state, mode, select, save) -> Promise
//
// Run `select(names, true)` first when the pick turns on a row that is not
// fully on, then `save()`. Sequential, so the mode write lands after the
// selection's own Ask restore instead of racing it.
export async function pickThrough(state, mode, select, save) {
  if (mode !== 'off' && !state.allOn && select && state.names.length) {
    if (await select(state.names, true) === false) return false;
  }
  return save();
}

// pickedMcpMode(patch, slug) -> the mode a McpAuthSeg patch picks
export function pickedMcpMode(patch, slug) {
  const entry = patch && patch.servers && patch.servers[slug];
  return entry && entry.mode ? entry.mode : 'ask';
}
