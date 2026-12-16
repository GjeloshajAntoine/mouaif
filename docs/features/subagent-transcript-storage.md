# Subagent transcript storage

## Overview

A `subagent` tool result carries the delegated run's whole conversation under `result.chat`. Inline, that body is what makes a single `message_store` row megabytes large — one row in a real project store was 34.5 MB — and every reader paid for it: opening the chat, the agent network's page of older delegations, `get_chat`, a trace write.

The turns now live in their own table, `subagent_chat_store`, and the message row keeps a pointer and a count:

```json
{ "ok": true, "text": "…", "chatStored": true, "chatCount": 42 }
```

Nothing is deleted. The delegated conversation is one row per `(project_dir, chat_id, seq)` in the app store (`~/.mouaif/store.sqlite`), copied byte-identically, and the chat UI fetches it when the card is opened.

## Usage

- **Reading a delegation.** Tap the `Subagent` card head. The saved answer appears immediately (or the error, task or message count if there is no answer). The full conversation replaces it when available. Reopening the same mounted card keeps its folds without a new request.
- **A fetch that fails or takes over 30 seconds.** The saved answer stays visible with **Load again**. Retrying reads the transcript; it does not rerun the agent.
- **The agent network.** Who delegated to whom, and what the agents said to each other, is unchanged for a chat's own delegations. A child run's own grandchildren come from that child's persisted rows, the same fallback the dock projection already used for oversized rows.
- **Existing chats.** Rows written before this feature still hold their turns inline and render exactly as before. `migrateBatch` moves them over, largest first, without changing what the card shows.
