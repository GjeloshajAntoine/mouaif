# Agent file picker

## Overview

**Settings → Project → Agent files** sets which agent files a project injects into chats. Type them in the **File names to look for** box, one per line, or use the checklist under it, which shows the same files with a checkbox each: checked files are added to every chat, unchecked ones are not. The checklist always shows the defaults (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`) plus any other name in the box, and each row says whether the file exists in the project (its size) or is `not in project`.

A mobile-first file browser, opened with **Pick file…**, adds more files by tapping them instead of typing paths. It reuses the existing `/api/files` read-only endpoint (the same contract the in-chat file editor uses), so it adds no new server surface and can never create, edit, or delete anything.

## Usage

1. Open **Settings → Project → Agent files**.
2. Type a file name on its own line in **File names to look for**, relative to the project root. Leave the box empty to use the defaults. The setting autosaves as you type.
3. Or check or uncheck a file in the list under the box. Unchecking removes its line from the box, checking adds it back; the setting saves at once.
4. To add a file without typing, tap **Pick file…**. A full-screen modal opens rooted at the project directory. Navigate folders with taps, the **↑ Up** button, or the breadcrumb path; the **×** closes it.
5. Tap a text file: it is added to the box and the list, checked, and saved. Binary files are greyed out and can't be picked (matching the file editor's rule).

A file you uncheck stays in the list until you leave the page, so it can be checked again. Unchecked files that are not defaults drop out of the list on the next visit.

At least one file stays checked: the last checked box can't be cleared. To inject no agent files, turn off **Inject agent files into chats** above the list.

## Implementation notes

- The list is `frontend/src/components/settings/AgentFileList.jsx`; the picker is `frontend/src/components/AgentFilePicker.jsx`.
- The box and the checklist edit one list, saved as the project's `agentFileNames` setting. The checklist saves the checked files in row order; an empty box removes the setting, so the project follows the defaults.
- Whether a file exists comes from one `/api/files` listing per folder that holds a listed file (the project root, `.github`, …). A missing folder just means its files show `not in project`.
- Server side nothing changed: `src/agentFiles.js` still reads `agentFileNames` and skips files that do not exist.
