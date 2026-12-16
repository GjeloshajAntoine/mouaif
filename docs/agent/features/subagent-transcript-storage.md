# Subagent transcript storage — implementation notes

> Agent-facing reference for [`docs/features/subagent-transcript-storage.md`](../../features/subagent-transcript-storage.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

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
