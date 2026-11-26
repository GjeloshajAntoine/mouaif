# Agent file picker

## Overview

**Settings → Project → Agent files** lists the agent files a project injects into chats as a checklist. Each row is one file path with a checkbox: checked files are added to every chat, unchecked ones are not. The list always shows the defaults (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`) plus any other file saved for the project, and each row says whether the file exists in the project (its size) or is `not in project`.

A mobile-first file browser, opened with **Pick file…**, adds more files by tapping them instead of typing paths. It reuses the existing `/api/files` read-only endpoint (the same contract the in-chat file editor uses), so it adds no new server surface and can never create, edit, or delete anything.

## Usage

1. Open **Settings → Project → Agent files**.
2. Under **Files to inject**, check or uncheck a file. The project setting saves at once.
3. To add a file, tap **Pick file…**. A full-screen modal opens rooted at the project directory. Navigate folders with taps, the **↑ Up** button, or the breadcrumb path; the **×** closes it.
4. Tap a text file: it is added to the list, checked, and saved. Binary files are greyed out and can't be picked (matching the file editor's rule).

A file you uncheck stays in the list until you leave the page, so it can be checked again. Unchecked files that are not defaults drop out of the list on the next visit.

At least one file stays checked: the last checked box can't be cleared. To inject no agent files, turn off **Inject agent files into chats** above the list.

## Implementation notes

- The list is `frontend/src/components/settings/AgentFileList.jsx`; the picker is `frontend/src/components/AgentFilePicker.jsx`.
- Checked files are saved in row order as the project's `agentFileNames` setting. When the checked files are exactly the defaults, in the default order, the setting is removed instead, so the project keeps following the defaults.
- Whether a file exists comes from one `/api/files` listing per folder that holds a listed file (the project root, `.github`, …). A missing folder just means its files show `not in project`.
- Server side nothing changed: `src/agentFiles.js` still reads `agentFileNames` and skips files that do not exist.
