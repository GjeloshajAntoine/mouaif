# Tool wording — implementation notes

> Agent-facing reference for [`docs/features/tool-overrides.md`](../../features/tool-overrides.md).

### Storage

Resolved project setting `toolWording` (`DEFAULTS.toolWording = { active: '', sets: {} }` in `src/settings.js`), written whole with `PUT /api/settings/project { projectDir, toolWording }` on Save:

```
toolWording = { active: "<set id>" | "", sets: { "<set id>": { name, tools: OVERRIDES } } }
OVERRIDES   = { "<tool>": { description?: string, fields?: { "<field>": "<new name>" } } }
```

- `active: ""` is Built-in.
- Set ids are slugs of the name at creation and never change, so renaming a set keeps it active.
- A copy of Built-in stores every tool's description: it is a full snapshot, not a diff.
- Legacy flat `toolOverrides` (`DEFAULTS.toolOverrides = {}`, one OVERRIDES map) applies only while a project has no sets (`activeOverrides`).
- The page shows a legacy map as the active set `custom` ("Custom"). Its first Save sends `unset: ['toolOverrides']` along with `toolWording`.

### Sources

| Path | Role |
| --- | --- |
| `src/toolOverrides.js` | `normalize` (defensive read); `activeOverrides(resolved)` (the active set's tools, `{}` for Built-in or a missing id, else the legacy map when there are no sets); `overridesFor(projectDir)`; `prune(specs, overrides)` (drops tools that are not advertised, unknown fields, and renames onto an existing field); `applyToSpecs` (returns copies — the `SPEC` constants are shared and never mutated); `restoreArgs` (renames a call's arguments back). |
| `src/ai-stream.js` | Runs after every authorization/`enabledTools` filter: `toolSpecs` is replaced by the re-worded copies. `runSingleToolCall` runs `restoreArgs` right after parsing the arguments, so authorization, cards, dispatch and the circuit breaker all see original names. `singleToolCall` (composer) skips both. |
| `frontend/src/components/settings/toolOverrides.js` | Pure client helpers. Overrides: `normalizeOverrides`, `fieldProblem`, `renameProblems`, `fieldList`, `searchTools`, `changedTools`. Sets: `normalizeWording`, `wordingFromResolved` (legacy → `custom`), `newSetId`, `uniqueSetName`, `snapshotBuiltIn`, `initialSelection`, `selectionAfterDelete`, `newSetTools`, `effectiveEntry`, `differsFromBuiltIn`, `wordingChanges` (the Save bar summary). Import/export: `parseImport` (a `{ name, tools }` set, a bare map, a legacy file or a list), `exportText(set)`. Diff: `diffWords`/`diffStats` (word LCS after trimming the common prefix and suffix; above 4M cells the middle becomes one replaced span). Compare panel: `clampWipe`, `rubberWipe` (a third of the overshoot past an edge while held), `releaseVelocity(samples, now)` (%/ms over the last 100 ms, 0 if the finger stopped 50 ms before lifting, capped at 3), `stepWipe({ pos, v }, dt)` (friction 0.996/ms inside, a critically damped spring past an edge, frames capped at 32 ms), `wipeKey(pos, key)`. |
| `frontend/src/components/settings/OverlayDiff.jsx` | `DiffView`'s compare panel: both texts in one grid cell, each clipped by `clip-path` at `--wipe`. The panel itself is the `role="slider"` and the drag surface. Pointer events pick an axis after 6 px: vertical drops the gesture so the browser scrolls (`touch-action: pan-y`); sideways captures the pointer, moves the divider by the drag delta (rubber-banded), and on release runs `stepWipe` in `requestAnimationFrame` from `releaseVelocity`. The position lives in a ref and is painted straight to `--wipe` and `aria-valuenow`, so no frame re-renders. The divider is a grid item, so it spans the full text height, with its grip centered on it. |
| `frontend/src/components/ToolOverridesPage.jsx` | The page (detail below). |
| `frontend/src/routes.js`, `components/App.jsx` | Route `settings/project/tool-overrides` → `settingsProjectToolOverrides` (lazy). |
| `frontend/src/components/SettingsProject.jsx` | The **Tool wording** link row under the tool tree. |

`ToolOverridesPage.jsx` in more detail:

- **State.** `ToolOverridesPageView` holds `saved` and `draft` wording, `selected` (`''` = Built-in, or a set id), `modeTab` (`edit` / `compare`) and `compareWith` (Compare's left side, Built-in or a set). Derived: `currentSet` is the selected set; `effectiveSelected` falls back to Built-in when `selected` names no set; `comparing` needs both a custom set and `modeTab === 'compare'`; `left` falls back to Built-in when `compareWith` was deleted or equals the selection; `rowMode` is `compare` / `set` / `builtin`. `panel` (`new` / `import`) replaces the workspace card with a form. The selection rules are pure helpers: `initialSelection` on load and discard, `selectionAfterDelete` on delete, and `newSetTools` for the New form's source (`''` Built-in snapshot, `'empty'`, or a set id). `duplicateImmediate` clones in one tap (Built-in's **Copy to new set**, a set's **Duplicate**) and selects the copy.
- **One deck, one workspace card.** Sets are picked in the horizontal `tool-ov__deck` pill list (Built-in, each set with its `setModifiedCounts` badge, **+ New set**, **Import**), never one tab per set. The picked set's card carries the name input, the **Active** badge / **Make default** button, the **Edit / Compare** segmented toggle, **Duplicate** and a **More** disclosure (**Copy JSON**, **Download**, **Delete set**). Compare adds `CompareSelect` (**Compare against**) and **⇄ Swap**. There is one comparison layout, the gesture panel, and no layout toggle.
- **Rows.** `ToolRow` renders in `builtin`, `set` or `compare` mode. Each row's `open` state lives on the page, so a remount (revert, remove, discard) keeps the row open. In edit mode a row carries the `tool-ov__seg--sm` **Edit / vs Built-in** toggle over its `previewDiff` compare panel; in compare mode `onCopyLeftToRight` copies that one tool into the selected set. Search (`query`) and the filter pills (`filterKind`: all / changed / unsaved, reconciled by `effectiveFilter`) narrow the list.
- **Editing.** `SetDescription` keeps only a local `editing` flag, so **Start blank** can open a box that is not yet a change.
- **Data and saving.** It reads `GET /api/tools/list?projectDir=` (built-in wording, never overridden) and `/api/settings/resolved`. Save sends one PUT, and `renameProblems` keeps Save off while a rename breaks the rules. `beforeunload` and the page's own links warn while changes are unsaved.

### Tests

- `scripts/test-tool-overrides.js` — normalization, prune, copy-not-mutate apply, restore, legacy vs active-set resolution, `ai-stream` wiring.
- `scripts/test-tool-overrides-ui.mjs` — the page's helpers (sets, snapshot, selection after load/delete, what a new set copies, change summary, import/export round trip), route/App/link wiring. It checks behaviour, not where controls sit.
- `scripts/test-routes.js` pins the route.
