# Chat streaming performance

## Overview

The mounted transcript updates the live answer as plain text while an SSE turn is streaming. Only the tail subscribes to text changes. Markdown is rendered on settlement, not parsed again for each token.

Direct commands and model tool frames publish calls and results to the same message list. Delegate and MCP App cards use the shared rich renderer inside a keyed virtual row; the renderer controls the card body, not the conversation order.

The same treatment applies to the live previews that stream *beside* the reply: a shell command's output and a delegated subagent's nested answer.

## Usage

No user-visible controls — the behavior is automatic. Open a chat and watch a long response stream, run a long build through the shell tool, or delegate to a subagent: the text appears progressively with the same look as before, but the page stays responsive.

## Behavior

- **Assistant reply** — token deltas append to the answer element in the live bubble.
- **Shell output** — the virtual card keeps its preview element and shows the latest 262,144 characters. The full result replaces the preview on settlement.
- **Subagent reply** — nested deltas append to the delegated bubble, and nested shell output appends the same way.
- **Layout** — measured heights are committed outside ResizeObserver delivery, so changing the virtual spacer cannot feed back into the same observer cycle.

## Related

- [Chat UI](./chat-ui.md) — the Preact + Vite shell that hosts the transcript.
- [Usage metrics](./usage-metrics.md) — the live token-speed meta line repaints on a separate 120 ms throttle, independent of this path.
- [Live tool preview](./live-tool-preview.md) — the follower stream that replays this content into a returning page.


