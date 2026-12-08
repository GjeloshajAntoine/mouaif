# Subagent transcript storage

## Overview

A `subagent` tool result carries the delegated run's whole conversation under `result.chat`. Inline, that body is what makes a single `message_store` row megabytes large — one row in a real project store was 34.5 MB — and every reader paid for it: opening the chat, the agent network's page of older delegations, `get_chat`, a trace write.

The turns now live in their own table, `subagent_chat_store`, and the message row keeps a pointer and a count:

```json
{ "ok": true, "text": "…", "chatStored": true, "chatCount": 42 }
```

Nothing is deleted. The delegated conversation is one row per `(project_dir, chat_id, seq)` in the app store (`~/.mouaif/store.sqlite`), copied byte-identically, and the chat UI fetches it when the card is opened.

## Usage

- **Reading a delegation.** Tap the `Subagent` card head. The card shows the `Loading the delegated transcript…` line for a moment on a first open, then the same rows, folds, cost label and model/context line as any other subagent card. There is no visible difference afterwards, and a second open re-renders from the cached array without a request.
- **A fetch that fails.** The card keeps a muted `The delegated transcript did not load.` line with a **Load again** button. The transcript still exists — only the request failed — so nothing is reported as lost and nothing is discarded.
- **The agent network.** Who delegated to whom, and what the agents said to each other, is unchanged for a chat's own delegations. A child run's own grandchildren come from that child's persisted rows, the same fallback the dock projection already used for oversized rows.
- **Existing chats.** Rows written before this feature still hold their turns inline and render exactly as before. `migrateBatch` moves them over, largest first, without changing what the card shows.

## Implementation notes

`src/subagent-chat-store.js` owns the table and the move:

```sql
CREATE TABLE IF NOT EXISTS subagent_chat_store (
  project_dir TEXT NOT NULL,
  chat_id     TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  chat_json   TEXT NOT NULL,
  PRIMARY KEY (project_dir, chat_id, seq)
)
```

| Function | Does |
| --- | --- |
| `ensureSubagentChatTable(d)` | Creates the table if missing. Idempotent, memoized per connection. |
| `extractSubagentChat(content)` | Splits a tool-result body into `{ strippedContent, chatJson, chatCount }`, or `null` when the body has no non-empty `chat` array. `strippedContent` is the body without `chat`, plus `chatStored: true` and `chatCount`. |
| `saveSubagentChat(d, projectDir, chatId, seq, chatJson)` | Upserts one row's turns. |
| `getSubagentChat(d, projectDir, chatId, seq)` | The stored turns as an array, or `null`. |
| `deleteSubagentChats(d, projectDir, chatId)` | Drops a chat's rows when the chat itself goes away. |
| `migrateBatch(d, limit = 50)` | Moves up to `limit` existing rows still holding an inline `"chat":[`. |

`migrateBatch` is non-destructive by construction: inside one transaction it writes the turns to `subagent_chat_store` first and rewrites `message_store.content` to the stripped body second. A throw anywhere rolls the whole batch back, and a row whose body does not actually hold an inline array is skipped untouched. Because a migrated row no longer matches the `instr(content, '"chat":[')` prefilter, running it twice is a no-op the second time; ordering by `LENGTH(content) DESC` moves the rows that actually hurt first.

The endpoint:

```
GET /api/chats/:id/messages/:seq/subagent-chat?projectDir=<abs>
  -> { chat: [ …nested turns… ], stored: true | false }
```

`stored: false` is the fallback for a row `migrateBatch` has not reached yet: the handler reads the row with `getMessageBySeq` and splits it in memory, so the card works for every delegation whether or not it was migrated. An empty `chat` is a real answer (a run that produced no transcript), not an error.

The card renders through the same `renderSubagentChat` as before: `renderStoredSubagentChat` fetches the turns and re-enters with them inline, so every row builder, fold state and cost path is shared rather than duplicated.

Regression test: `node scripts/test-subagent-chat-store.js` — extract, save, get, delete, and a migration that asserts every element of the moved `chat` array is preserved identically.
