# Settings back navigation

## Overview

Every page under **Settings** has a Back arrow in its header, and every page that belongs to a project is part of a drill-down: the project card (or Settings → Projects) opens **Project settings**, which links to **File tool options**, **Web preview**, **Technical details**, **Hide file content**, **MCP servers**, **Custom prompts**, **Custom actions**, and **Agents** — and each of those links onward again. Back navigation is what makes that safe to explore: at any depth, one or two taps return you to where you started, without re-finding the project or the chat.

## Usage

The Back arrow points at whichever page you actually came from, most specific first:

| You opened the page from | Back goes to |
|---|---|
| A chat (its header gear, or any project page reached from a chat) | that chat |
| Project settings | project settings (keeping the project) |
| Settings → Projects | the registered-projects list |
| The Chats tab's project card | the Chats tab |
| Settings → App defaults (MCP servers, Custom prompts, Custom actions) | the Settings root |

Project settings itself never points Back at project settings: opened without a chat, its Back goes to the project card or list it was entered from (`from=projects` → the Chats tab, `from=settings/projects` → Settings → Projects).

The navigation regression test renders the real tool catalog alongside the agent editor, so native-tool additions do not break the test's imported names.

The **Custom actions** editor returns to the list; the list returns to project settings with the chat and origin intact. **Add project** returns to the list it was opened from (Chats or Settings → Projects) on both Back and registration, even after browsing folders.

Creating a theme replaces the transient **New theme** entry with the saved editor, and deleting one returns to the theme list without leaving the deleted editor in Back history. System Back therefore does not reopen a blank creation form or a deleted theme.

Two examples, both from a phone:

1. **Chat → project settings → File tool options → back → back** returns to the chat. The header gear on a chat opens `#/settings/project?projectDir=…&chatId=…`; that `chatId` rides through every sub-page, so the second Back knows which chat to reopen.
2. **Settings → MCP servers (app defaults) → Add → Back** returns to the app-wide server list. The list is a project-less page, so its links stay project-less instead of silently adopting the active project.
