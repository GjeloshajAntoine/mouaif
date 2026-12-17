# Compact controls and dialogs

## Overview

Chats, Settings, Git, Files and Inspector share a small confirmation sheet. It sits above the current screen on phones and is centered on larger displays.

## Usage

Look for the add action in the upper right of Chats, Projects, Providers, Agents, Custom actions, Custom prompts and MCP servers. In the default chat header, the settings gear lines up with the title and the tools wrench with the usage badges. The model selector sits directly below the badges. Compact actions use a 26px face with space for a 44px touch area. File lists use compact rows on desktop and a full row per touch target on phones.

Check the action and item before approving. Cancel, Escape, Back or tapping the backdrop dismisses the top dialog without accepting. Git keeps the dialog open while working. In Draft Craft, dismissing the picker returns to the editor or annotator.

## Implementation notes

`ConfirmSheet` uses `useModal` for the keyboard and Back stack. `confirmAction` lets ordinary actions await a decision; navigation cancels it. Browser unload warnings and the synchronous extension dialog contract remain native.
