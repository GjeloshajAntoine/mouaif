# Project card search

## Overview

Every project card on the Chats tab has a magnifier button. Tapping it opens a search field that narrows that project's chats to the ones matching what you type — matching the chat title, the text of messages you already sent or received, and the text still sitting in a chat's composer draft.

## Usage

1. On the **Chats** tab, find the project card you want to search.
2. Tap the magnifier at the right end of the card's action row, next to **+ New chat**.
3. Type a word or phrase. Results appear under the field as you stop typing.
4. Tap a result to open that chat. Press `Enter` (the keyboard's **search** key) to open the newest hit without touching the list.
5. Tap **×** at the right end of the field to wipe the term and keep searching, or tap the **×** at the end of the row — or the magnifier, or press `Escape` — to leave search and get the normal chat list back.

Only the card you searched changes; every other project card keeps its own list.

## Behavior

- **What is searched** — the chat title, every stored message of the chat, and the composer draft. A chat appears once even when all three match. The title takes priority. If only the draft and a message match, the row shows the draft.
- **Highlighted hits** — the term is emphasised inside the title and inside the snippet, so the reason a row matched is visible without reading the whole line. Every matching occurrence is marked, not just the first.
- **Match label** — a message match shows a `TEXT` badge and a preview of the matching message; a draft match shows a `DRAFT` badge and the start of the draft. A title match carries no badge: the emphasised title says it matched on its own.
- **Result rows stay the card's rows** — same height, tap target, running dot, draft marker, cost and delete button as a normal row, with a thin accent rail at the leading edge so a list of hits reads as hits at a glance. The matching preview is one ellipsized line beneath the title, not a wrapping two-line block, so results never grow taller than normal rows. The full snippet remains in the row's accessible label.
- **Match count** — the number of chats the settled term answered with is shown beside the field, so three visible rows are not mistaken for the whole answer. On a card narrower than 360 px the unit is dropped and only the number remains.
- **Clear the term without leaving** — the `×` on the field's trailing edge empties the term, keeps the field focused, and restores the card's normal chat list. It is hidden while the term is already empty.
- **Results are the project's most recent matches**, in the same order as the card's normal chat list.
- **Only a settled term is sent.** Typing is not a request per keystroke, and the previous term's results are never shown against a new term.
- **No match is not an error** — the card says the term matched nothing. A request that actually failed says so instead.
- **Search is per project card and per session.** Closing the field clears the term, the results, and any error; reopening starts empty.

## Speed

For rare terms, search can use an index of three-character sequences to find likely matches. It verifies those matches against the original text and checks unindexed message ranges and oversized messages separately. When the index is complete, checking for newer messages no longer requires walking the whole project.

For common terms, short queries, or a mostly unindexed history, search checks the newest chats first and stops when the page is full. Both paths return results in the same order.

## Related

- [Project card](./project-card.md) — the chat list, **+ New chat**, and the project options menu that this button sits beside.
- [Chat switcher](./chat-switcher.md) — switching between chats of the current project from inside a chat.
- [Chat UI](./chat-ui.md) — the conversation view a result opens.
