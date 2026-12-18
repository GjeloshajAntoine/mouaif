# Compact controls and dialogs implementation

## Overview

Chats, Settings, Git, Files and Inspector share one confirmation sheet. Its implementation notes are kept here so the public page stays user-facing.

## Implementation notes

`ConfirmSheet` uses `useModal` for the keyboard and Back stack. `confirmAction` lets ordinary actions await a decision; navigation cancels it. Browser unload warnings and the synchronous extension dialog contract remain native.

The add action sits in the upper right of Chats, Projects, Providers, Agents, Custom actions, Custom prompts and MCP servers. In the default chat header the settings gear lines up with the title and the tools wrench with the usage badges; the model selector sits directly below the badges. Compact actions use a 26px face with space for a 44px touch area, and file lists use compact rows on desktop while phones keep a full row per touch target.

## Verification

`scripts/test-project-card-chrome.mjs`, `scripts/test-settings-back.mjs` and `scripts/test-modal-hook.js` cover the sheet, focus and Back behavior; `npm run build:web` must pass before the bundle is committed.
