// mouaif web — Declarative Preact transcript row components
//
// Each row kind (user, assistant, system, error, tool, live assistant tail)
// is a pure Preact function component matching the exact CSS classes and
// data-* attributes defined in chat-transcript.css and tool-cards.css.

import { h } from 'preact';
import { useState, useEffect, useRef, useMemo } from 'preact/hooks';
import { renderMarkdown } from '../../markdown.js';
import { formatCost, formatTokens } from '../../usage.js';
import {
  formatToolArgs,
  formatResultSummary,
  isExpectedToolFailure,
  coerceToolResult,
  formatReadableToolResult,
  TOOL_ARGS_PREVIEW_CHARS
} from './tools.js';
import { copyText, messageCopyText } from './utils.js';

function formatTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function originLabel(origin) {
  if (!origin || !origin.kind) return null;
  if (origin.kind === 'schedule') return 'Scheduled · run ' + origin.run;
  if (origin.kind === 'webhook') return 'Webhook · run ' + origin.run;
  if (origin.kind === 'hook') return 'Hook · ' + origin.hookId + ' · follow-up ' + origin.depth + '/3';
  return null;
}

/**
 * Copy button shared by user and assistant rows.
 */
function CopyButton({ message }) {
  const [copied, setCopied] = useState(false);
  const onCopy = () => {
    const text = messageCopyText(message);
    if (!text) return;
    copyText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };
  return h('button', {
    type: 'button',
    class: 'chat-msg__copy' + (copied ? ' is-copied' : ''),
    onClick: onCopy,
    'aria-label': copied ? 'Copied' : 'Copy message',
    title: copied ? 'Copied' : 'Copy'
  }, copied ? 'Copied' : 'Copy');
}

/**
 * Assistant usage/cost footer line.
 */
function UsageFooter({ usage, cost, streamingMs, liveRate }) {
  if (!usage && !cost) return null;
  const parts = [];
  if (usage) {
    if (usage.promptTokens) parts.push('in ' + formatTokens(usage.promptTokens));
    if (usage.completionTokens) parts.push('out ' + formatTokens(usage.completionTokens));
    if (usage.cacheReadTokens) parts.push('cache ' + formatTokens(usage.cacheReadTokens));
  }
  if (cost && typeof cost.total === 'number' && cost.total > 0) {
    parts.push(formatCost(cost.total, cost.currency));
  }
  if (liveRate && liveRate > 0) {
    parts.push(Math.round(liveRate) + ' tok/s');
  } else if (usage && usage.completionTokens && streamingMs > 0) {
    const visible = Math.max(0, usage.completionTokens - (usage.hiddenReasoningTokens || 0));
    if (visible > 0) parts.push(Math.round((visible * 1000) / streamingMs) + ' tok/s');
  }
  if (!parts.length) return null;
  return h('div', { class: 'chat-msg__meta' }, parts.join(' · '));
}

/**
 * User message row.
 */
export function UserMessageRow({ row }) {
  const time = formatTime(row.ts);
  const badge = originLabel(row.origin);
  return h('div', {
    class: 'chat-msg chat-msg--user',
    'data-seq': row.seq != null ? String(row.seq) : undefined,
    'data-origin': row.origin && row.origin.kind ? row.origin.kind : undefined
  },
    h('div', { class: 'chat-msg__head' },
      h('div', { class: 'chat-msg__role' }, 'user'),
      badge ? h('span', { class: 'chat-msg__origin' }, badge) : null,
      h('span', { class: 'chat-msg__ts', hidden: !time }, time)
    ),
    h('div', { class: 'chat-msg__body' },
      row.content || '',
      Array.isArray(row.attachments) && row.attachments.length
        ? h('div', { class: 'chat-msg__attachments' },
          row.attachments.map((att, idx) => {
            const src = att && (att.dataUrl || att.url);
            if (!src) return null;
            return h('img', {
              key: idx,
              class: 'chat-msg__attachment-img',
              src,
              alt: (att && att.name) || 'attachment',
              loading: 'lazy'
            });
          })
        )
        : null
    ),
    h('div', { class: 'chat-msg__actions' },
      h(CopyButton, { message: row.message || row })
    )
  );
}

/**
 * Assistant message row (settled or live).
 */
export function AssistantMessageRow({ row, isLive = false }) {
  const time = formatTime(row.ts);
  const html = useMemo(() => renderMarkdown(row.content || ''), [row.content]);
  const [reasoningOpen, setReasoningOpen] = useState(false);

  return h('div', {
    class: 'chat-msg chat-msg--assistant',
    'data-seq': row.seq != null ? String(row.seq) : undefined,
    'data-live': isLive ? '1' : undefined,
    'aria-live': isLive ? 'polite' : undefined
  },
    h('div', { class: 'chat-msg__head' },
      h('div', { class: 'chat-msg__role' }, row.modelId || 'assistant'),
      h('span', { class: 'chat-msg__ts', hidden: !time }, time)
    ),
    h('div', { class: 'chat-msg__body' },
      row.reasoning
        ? h('details', {
          class: 'chat-msg__reasoning',
          open: reasoningOpen,
          onToggle: (e) => setReasoningOpen(e.currentTarget.open)
        },
          h('summary', { class: 'chat-msg__reasoning-summary' }, 'Thinking'),
          h('div', { class: 'chat-msg__reasoning-body' }, row.reasoning)
        )
        : null,
      h('div', {
        class: 'chat-msg__md',
        dangerouslySetInnerHTML: { __html: html }
      }),
      Array.isArray(row.images) && row.images.length
        ? h('div', { class: 'chat-msg__attachments' },
          row.images.map((img, idx) => {
            const src = img && (img.dataUrl || img.url);
            if (!src) return null;
            return h('img', {
              key: idx,
              class: 'chat-msg__attachment-img',
              src,
              alt: (img && img.alt) || 'generated image',
              loading: 'lazy'
            });
          })
        )
        : null
    ),
    !isLive
      ? h('div', { class: 'chat-msg__footer' },
        h(UsageFooter, {
          usage: row.usage,
          cost: row.cost,
          streamingMs: row.streamingMs,
          liveRate: row.liveRate
        }),
        h('div', { class: 'chat-msg__actions' },
          h(CopyButton, { message: row.message || row })
        )
      )
      : null
  );
}

/**
 * System prompt / plain system message row.
 */
export function SystemMessageRow({ row, roleLabel = 'system', startOpen = false }) {
  const text = String(row.content || '');
  const lineCount = text.split(/\r?\n/).filter((l) => l.length).length;
  return h('div', {
    class: 'chat-msg chat-msg--system',
    'data-seq': row.seq != null ? String(row.seq) : undefined
  },
    h('div', { class: 'chat-msg__head' },
      h('div', { class: 'chat-msg__role' }, roleLabel),
      h('span', { class: 'chat-msg__ts', hidden: true })
    ),
    h('div', { class: 'chat-msg__body' },
      h('details', { class: 'chat-msg__system-details', open: startOpen },
        h('summary', null, 'System prompt · ' + lineCount + ' line' + (lineCount === 1 ? '' : 's')),
        h('pre', { class: 'chat-msg__system-body' }, text)
      )
    )
  );
}

/**
 * Turn error row (system message starting with ⚠).
 */
export function ErrorMessageRow({ row, onRetry }) {
  return h('div', {
    class: 'chat-msg chat-msg--error',
    role: 'alert',
    'data-seq': row.seq != null ? String(row.seq) : undefined
  },
    h('div', { class: 'chat-msg__body' }, row.content || 'Error'),
    onRetry
      ? h('button', {
        type: 'button',
        class: 'btn btn--sm chat-msg__retry',
        onClick: () => onRetry(row)
      }, 'Retry')
      : null
  );
}

/**
 * Unified Tool Call + Result card row.
 */
export function ToolCardRow({ row, liveShellOutput, liveReview }) {
  const [expanded, setExpanded] = useState(false);
  const hasResult = !!row.result;
  const parsedResult = useMemo(
    () => (hasResult ? coerceToolResult(row.result.content) : null),
    [hasResult, row.result && row.result.content]
  );
  const ok = hasResult ? (row.ok !== false) : null;
  const expectedFail = hasResult ? isExpectedToolFailure(row.toolName, parsedResult, ok) : false;
  const argsPreview = useMemo(
    () => formatToolArgs(row.toolName, row.args, TOOL_ARGS_PREVIEW_CHARS),
    [row.toolName, row.args]
  );
  const resultSummary = useMemo(() => {
    if (!hasResult) return 'Running…';
    if (ok || expectedFail) return formatResultSummary(row.toolName, parsedResult, row.args) || 'Done';
    return 'Failed';
  }, [hasResult, ok, expectedFail, row.toolName, parsedResult, row.args]);

  const statusClass = !hasResult
    ? 'tool-card--call'
    : (ok ? 'tool-card--result tool-card--ok' : 'tool-card--result tool-card--err');

  return h('div', {
    class: 'tool-card ' + statusClass,
    'data-tool-id': row.toolCallId || undefined,
    'data-tool-name': row.toolName || undefined,
    'data-seq': row.seq != null ? String(row.seq) : undefined
  },
    h('button', {
      type: 'button',
      class: 'tool-card__head',
      'aria-expanded': expanded ? 'true' : 'false',
      onClick: () => setExpanded((v) => !v)
    },
      h('span', { class: 'tool-card__dot', 'aria-hidden': 'true' }),
      h('span', { class: 'tool-card__name' }, row.toolName || 'tool'),
      argsPreview ? h('span', { class: 'tool-card__args' }, argsPreview) : null,
      h('span', { class: 'tool-card__summary' }, resultSummary)
    ),
    liveReview
      ? h('div', { class: 'tool-card__review tool-card__review--' + String(liveReview.verdict || 'caution').toLowerCase() },
        String(liveReview.verdict || '') + (liveReview.summary ? ' — ' + liveReview.summary : '')
      )
      : null,
    expanded
      ? h('div', { class: 'tool-card__body' },
        row.args
          ? h('pre', { class: 'tool-card__pre' }, JSON.stringify(row.args, null, 2))
          : null,
        !hasResult && liveShellOutput
          ? h('pre', { class: 'tool-card__pre tool-card__pre--live' }, liveShellOutput)
          : null,
        hasResult
          ? h('pre', { class: 'tool-card__pre' }, formatReadableToolResult(parsedResult, row.result.content))
          : null
      )
      : null
  );
}

/**
 * Dispatcher for any normalized TranscriptRow.
 */
export function TranscriptRowView({ row, liveTail, onRetry }) {
  switch (row.kind) {
    case 'user':
      return h(UserMessageRow, { row });
    case 'assistant':
      return h(AssistantMessageRow, { row });
    case 'tool':
      return h(ToolCardRow, {
        row,
        liveShellOutput: liveTail && row.toolCallId ? liveTail.shellOutput[row.toolCallId] : '',
        liveReview: liveTail && row.toolCallId ? liveTail.shellReviews[row.toolCallId] : null
      });
    case 'error':
      return h(ErrorMessageRow, { row, onRetry });
    case 'system':
    default:
      return h(SystemMessageRow, { row });
  }
}

/**
 * Isolated live streaming tail component. Subscribes directly to `liveTailStore`
 * so high-frequency token deltas only re-render this tail, never the virtual list.
 */
export function LiveTailView({ liveTailStore }) {
  const [snap, setSnap] = useState(() => liveTailStore.getSnapshot());
  useEffect(() => liveTailStore.subscribe(setSnap), [liveTailStore]);
  if (!snap || !snap.active) return null;
  return h(AssistantMessageRow, {
    isLive: true,
    row: {
      key: 'live-tail',
      kind: 'assistant',
      seq: snap.seq,
      modelId: snap.modelId || 'assistant',
      content: snap.content,
      reasoning: snap.reasoning,
      images: snap.images,
      ts: snap.ts
    }
  });
}
