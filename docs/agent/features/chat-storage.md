# Chat storage — SQLite-backed chat and message persistence — implementation notes

> Agent-facing reference for [`docs/features/chat-storage.md`](../../features/chat-storage.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.

## Implementation notes

### DB schema (in `~/.mouaif/store.sqlite`)
**`chat_store`** table — one row per chat:
| Column | Type | Notes |
|--------|------|-------|
| `project_dir` | TEXT | Part of composite PK |
| `id` | TEXT | 8-char hex, part of PK |
| `title` | TEXT | |
| `created_at` | TEXT | ISO 8601 |
| `last_opened_at` | TEXT | Nullable |
| `trace` | INTEGER | 0 or 1 |
| `prompt_size` | TEXT | `very-small`, `average`, `extensive` |
| `prompt_id` | TEXT | Nullable |
| `provider_id` | TEXT | Nullable |
| `model_id` | TEXT | Nullable |
| `thinking_level` | TEXT | `''` default; the per-chat reasoning-effort override from the thinking dropdown (see [thinking-level.md](./thinking-level.md)) |
| `draft` | TEXT | Defaults to `''` |
| `draft_attachments` | TEXT | Nullable; JSON array of pending composer image attachments (the image draft) |
| `tools` | TEXT | JSON array or NULL |
| `agent_id` | TEXT | Legacy — always NULL; kept for old DBs, no longer read or written |
| `agent_files` | INTEGER | 0, 1, or NULL (=undefined) |
| `skills` | INTEGER | 0, 1, or NULL (=undefined) |
**`message_store`** table — one row per message:
| Column | Type | Notes |
|--------|------|-------|
| `project_dir` | TEXT | Part of composite PK |
| `chat_id` | TEXT | Part of PK |
| `seq` | INTEGER | Part of PK, auto-incrementing per chat |
| `role` | TEXT | `user`, `assistant`, `system`, `tool` |
| `content` | TEXT | |
| `ts` | TEXT | ISO 8601 |
| `reasoning` | TEXT | Nullable, assistant only |
| `usage` | TEXT | Nullable, JSON |
| `cost` | TEXT | Nullable, JSON |
| `streaming_ms` | INTEGER | Nullable |
| `model_id` | TEXT | Nullable |
| `attachments` | TEXT | Nullable, JSON array |
| `tool_call_id` | TEXT | Nullable, tool only |
| `name` | TEXT | Nullable, tool only |
| `args` | TEXT | Nullable, JSON |
| `ok` | INTEGER | Nullable, 0/1 |
| `phase` | TEXT | `call` or `result` |
| `round` | TEXT | Nullable, call rows only. The id of the first call of a round in which the model asked for several tools; rows sharing it are rebuilt as one assistant message. See [prompt-caching.md](prompt-caching.md) |
| `wire` | TEXT | Nullable JSON. What the row looked like in the provider request, where the other columns cannot rebuild it (`src/replayWire.js`). Server-side only. See [prompt-caching.md](prompt-caching.md) |
| `client_id` | TEXT | Nullable. Row identity from before the row had a `seq`; unique per chat. See [chat-client-row-ids.md](chat-client-row-ids.md) |
**`chat_artifact`** table — one row per [chat artifact](./chat-artifacts.md) of a DB-backed project, created by `src/artifactStores.js`, with `content` as a BLOB. Deleted with its chat. File-backed projects keep artifacts in the project folder instead.
### Module structure
- **`src/chatdb.js`** — direct SQLite CRUD for chats and messages. Tables are created lazily with `IF NOT EXISTS`. Also keeps the legacy `importFromJson` one-shot importer.
- **`src/chats.js`** — public API for chats, delegates to `chatdb.js`.
- **`src/messages.js`** — public API for messages, delegates to `chatdb.js`.
### Message `seq` — the stable per-chat row identity
Every message exposed by `GET /api/chats/:id/messages` carries a `seq` field: its stable, monotonically increasing position within that `(project_dir, chat_id)`.
- **SQLite backend:** `seq` is the `message_store` primary-key column, assigned at insert (append-only, so a row keeps its `seq` forever).
`seq` is chat-scoped, so it is safe when many chats across many projects run concurrently. It is the cursor the frontend's reconcile/recovery path syncs by. Rows the UI drew before they were saved are matched by their `clientId` instead (see [chat-client-row-ids.md](chat-client-row-ids.md)) — see [`chat-streaming-performance.md`](chat-streaming-performance.md) and `frontend/src/components/chat/msgMerge.js`.
