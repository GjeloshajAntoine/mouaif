# Chat error surfacing

## Overview

AI requests can fail in the middle of a turn: the provider returns an HTTP error, the network drops, or a tool round crashes. Before this feature, a mid-turn failure was emitted only when *no* content had been produced yet, and it appeared only in the composer's transient status line — the chat itself showed a permanently stuck "streaming…" state with no explanation. Now every failure is emitted over SSE, rendered as an inline error bubble in the transcript, and persisted as a `system` message so it survives a reload.

## Usage

No configuration. When a turn fails you see a red-tinted bubble at the failure point in the conversation:

Stopping a running turn is different from a failure. The **Stop** button cooperatively aborts the provider/tool work and closes the run without creating an error bubble or persisting an `EUPSTREAM`/`EABORTED` cancellation row. Any assistant text or billed usage produced before Stop remains in the transcript, but the intentional cancellation itself is not reported as a provider error. This distinction also prevents reconciliation from rendering a duplicate red card after the stream closes.

- The bubble carries the error code and message (e.g. `EUPSTREAM: Upstream 429 Too Many Requests — rate limit exceeded`).
- If the model produced partial output before failing, that partial output is persisted first as an assistant message, then the error bubble follows it — the transcript shows exactly what was produced before the failure.
- Reloading the chat re-renders the error bubble from the persisted transcript; the post-stream reconciliation never erases it.
- Network failures before the request reaches the server and most HTTP rejections render the same bubble locally.
- If you press **Stop** while the message is still being prepared, no turn is posted. Once any pending draft clear finishes, the app saves the current text and images again, including edits made while waiting.
- If another response is already running or a hook blocks the message (HTTP 409), the app restores the original draft, including whitespace and images, only if you haven't edited the composer since sending. Otherwise it leaves your new draft alone, even if you emptied it, and keeps the refused message and images in the local transcript with **Retry**. Retrying never replaces your draft.
- If saving the model selection or clearing the saved draft fails before sending, the composer keeps its exact text and image attachments. The status line explains that the message was not sent, and Send becomes available for another attempt.
- An error bubble carries its own **Retry** action. Normal user and assistant bubbles instead carry a **Copy** action — see [Message copy](./message-copy.md).
- Local failures use the same `⚠` marker as saved failures. Chat reconciliation keeps the error and Retry button in conversation order; rebuilding from the current messages restores the error styling and Retry action instead of treating the failure as an ordinary system message.
