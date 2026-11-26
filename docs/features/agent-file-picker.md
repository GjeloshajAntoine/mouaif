# Agent file picker

## Overview

**Settings → Project → Agent files** sets which agent files a project injects into chats. Type them in the **File names to look for** box, one per line, or use the checklist under it, which shows the same files with a checkbox each: checked files are added to every chat, unchecked ones are not. The checklist always shows the defaults (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`) plus any other name in the box, and each row says whether the file exists in the project (its size) or is `not in project`.

A mobile-first file browser, opened with **Pick file…**, adds more files by tapping them instead of typing paths. It reuses the existing `/api/files` read-only endpoint (the same contract the in-chat file editor uses), so it adds no new server surface and can never create, edit, or delete anything.

## Usage

1. Open **Settings → Project → Agent files**.
2. Type a file name or a pattern on its own line in **File names to look for**, relative to the project root. Leave the box empty to use the defaults. The setting autosaves as you type.
3. Or check or uncheck a file in the list under the box. Unchecking removes its line from the box, checking adds it back; the setting saves at once.
4. To add a file without typing, tap **Pick file…**. A full-screen modal opens rooted at the project directory. Navigate folders with taps, the **↑ Up** button, or the breadcrumb path; the **×** closes it.
5. Tap a text file: it is added to the box and the list, checked, and saved. Binary files are greyed out and can't be picked (matching the file editor's rule).

### Patterns

A line with `*` or `?` is a pattern matched against project-relative paths:

```text
docs/*.md          every .md file directly in docs/
docs/**/*.md       every .md file in docs/ and its subfolders
**/AGENTS.md       AGENTS.md at the root and in every subfolder
.cursor/rules/*    every file in .cursor/rules/
```

- `*` and `?` stay inside one folder; `**` spans folders, and `**/` also matches the project root.
- Matching skips the same folders as the file browser (`node_modules`, `.git`, `dist`, `build`, …) and never leaves the project: a pattern with `..` matches nothing.
- A pattern adds at most 20 files, in path order, so `**/*.md` cannot flood the context. A file found by two lines is injected once.
- In the list, a pattern row shows how many files it matches (or `no match`) and lists them under the pattern. In a chat, each matched file is its own row in the Agent files card and can be switched off on its own.

A file you uncheck stays in the list until you leave the page, so it can be checked again. Unchecked files that are not defaults drop out of the list on the next visit.

At least one file stays checked: the last checked box can't be cleared. To inject no agent files, turn off **Inject agent files into chats** above the list.

## Implementation notes

- The list is `frontend/src/components/settings/AgentFileList.jsx`; the picker is `frontend/src/components/AgentFilePicker.jsx`.
- The box and the checklist edit one list, saved as the project's `agentFileNames` setting. The checklist saves the checked files in row order; an empty box removes the setting, so the project follows the defaults.
- Matching lives in `src/agentFiles.js` (`discover`, `match`), so chats and the settings page find the same files. Discovered files are named by their project-relative path, and the chat's per-file opt-outs (`disabledAgentFiles`) hold those paths, so `resolveActiveFileNames` expands patterns before applying them.
- The list asks `GET /api/agent-files/match?projectDir=<abs>&names=<line>&names=<line>…`, which returns `{ matches: { [line]: [{ name, size }] }, maxMatches }`. It is read-only and needs the same `files` access as `/api/features` on a shared project. The page sends it once typing pauses.
- Tests: `scripts/test-agent-file-patterns.js`.
