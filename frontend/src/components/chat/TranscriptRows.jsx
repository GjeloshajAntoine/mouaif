// mouaif web — Declarative Preact transcript row components
//
// Each row kind (user, assistant, system, error, tool, live assistant tail)
// is a pure Preact function component matching the exact CSS classes and
// data-* attributes defined in chat-transcript.css and tool-cards.css.

import { h, createContext } from 'preact';
import { modelLabel } from '../../api.js';
import { formatContext } from './usage.js';
import { useContext, useState, useLayoutEffect, useRef, useMemo } from 'preact/hooks';
import { renderMarkdown } from '../../markdown.js';
import { formatCost, formatTokens } from '../../usage.js';
import {
  expandedHeadArgs,
  formatToolArgs,
  formatResultSummary,
  isExpectedToolFailure,
  isSubagentTool,
  coerceToolResult,
  normalizeToolName,
  progressLevelOf,
  TOOL_ARGS_PREVIEW_CHARS
} from './tools.js';
import { ToolCardBody } from './ToolCardBody.jsx';
import { toolCardLabel, syncRichToolCard } from './transcript.js';
import { verdictMeta } from './shellReview.js';
import { copyText, messageCopyText } from './utils.js';
import { promptRoleLabel } from './messageKind.js';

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
 * Matches the icon-only copy control rendered by transcript.js.
 */
const COPY_GLYPH_IDLE = h('svg', {
  viewBox: '0 0 24 24',
  width: '13',
  height: '13',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '2',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true'
},
  h('rect', { x: '9', y: '9', width: '11', height: '12', rx: '2' }),
  h('path', { d: 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1' })
);
const COPY_GLYPH_COPIED = h('svg', {
  viewBox: '0 0 24 24',
  width: '13',
  height: '13',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '2',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true'
},
  h('path', { d: 'M20 6 9 17l-5-5' })
);
const COPY_GLYPH_FAILED = h('svg', {
  viewBox: '0 0 24 24',
  width: '13',
  height: '13',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '2',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true'
},
  h('path', { d: 'M18 6 6 18M6 6l12 12' })
);

function CopyButton({ message }) {
  const [status, setStatus] = useState('idle');
  const timerRef = useRef(null);
  useLayoutEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);
  const onCopy = () => {
    const text = messageCopyText(message);
    if (!text) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    copyText(text).then((ok) => {
      const next = ok === false ? 'failed' : 'copied';
      setStatus(next);
      timerRef.current = setTimeout(() => setStatus('idle'), 1400);
    }).catch(() => {
      setStatus('failed');
      timerRef.current = setTimeout(() => setStatus('idle'), 1400);
    });
  };
  const label = status === 'copied' ? 'Copied message' : status === 'failed' ? 'Copy failed' : 'Copy message';
  return h('button', {
    type: 'button',
    class: 'chat-msg__copy tap-target' + (status === 'copied' ? ' is-copied' : status === 'failed' ? ' is-failed' : ''),
    onClick: onCopy,
    'aria-label': label,
    title: label
  }, status === 'copied' ? COPY_GLYPH_COPIED : status === 'failed' ? COPY_GLYPH_FAILED : COPY_GLYPH_IDLE);
}

/**
 * Assistant usage/cost footer line.
 */
export const ContextMeter = createContext(null);

function UsageFooter({ modelId, usage, cost, streamingMs, liveRate }) {
  const meter = useContext(ContextMeter);
  if (!usage && !cost) return null;
  const parts = [];
  if (usage) {
    if (usage.promptTokens) parts.push('in ' + formatContext(usage.promptTokens, meter?.modelId === modelId ? meter?.tokens : null));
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
      h('div', { class: 'chat-msg__role' }, promptRoleLabel(row.origin, modelLabel)),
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
            if (att.type === 'audio') return h('audio', { key: idx, controls: true, preload: 'none', src, 'aria-label': att.name || 'Attached audio' });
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
export function AssistantMessageRow({ row, isLive = false, latestReply = false }) {
  const time = formatTime(row.ts);
  const html = useMemo(() => isLive ? null : renderMarkdown(row.content || ''), [isLive, row.content]);
  const reasoningHtml = useMemo(
    () => (isLive || !row.reasoning) ? null : renderMarkdown(row.reasoning),
    [isLive, row.reasoning]
  );
  const [reasoningOpen, setReasoningOpen] = useState(null);
  const isReasoningOpen = reasoningOpen ?? isLive;

  return h('div', {
    class: 'chat-msg chat-msg--assistant',
    'data-seq': row.seq != null ? String(row.seq) : undefined,
    'data-live': isLive ? '1' : undefined,
    'aria-live': isLive ? 'polite' : undefined
  },
    h('div', { class: 'chat-msg__head' },
      h('div', { class: 'chat-msg__role' }, isLive || latestReply ? modelLabel(row.modelId) || 'assistant' : 'assistant'),
      h('span', { class: 'chat-msg__ts', hidden: !time }, time)
    ),
    h('div', { class: 'chat-msg__body' },
      row.reasoning
        ? h('details', {
          class: 'chat-msg__reasoning',
          open: isReasoningOpen,
          onToggle: (e) => {
            if (e.currentTarget.open !== isReasoningOpen) setReasoningOpen(e.currentTarget.open);
          }
        },
          h('summary', { class: 'chat-msg__reasoning-summary' }, isLive ? 'Thinking…' : 'Thinking'),
          isLive
            ? h('div', { class: 'chat-msg__reasoning-body chat-msg__reasoning-body--raw' }, row.reasoning)
            : h('div', {
              class: 'chat-msg__reasoning-body',
              dangerouslySetInnerHTML: { __html: reasoningHtml }
            })
        )
        : null,
      isLive ? h('div', { class: 'chat-msg__answer' }, row.content) : h('div', {
        class: 'chat-msg__md chat-msg__answer',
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
      ? h('div', { class: 'chat-msg__actions' },
        h(CopyButton, { message: row.message || row })
      )
      : null,
    latestReply
     ? h(UsageFooter, {
        modelId: row.modelId,
        usage: row.usage,
        cost: row.cost,
        streamingMs: row.streamingMs,
        liveRate: row.liveRate
      })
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
    onRetry && row.retryUser
    ? h('button', {
        type: 'button',
        class: 'btn btn--sm chat-msg__retry',
        onClick: () => onRetry({ content: row.retryUser.content || '', attachments: row.retryUser.attachments || [] })
      }, 'Retry')
      : null
  );
}

/**
 * Progress card row: the report_progress / task card.
 *
 * Drawn from the tool row itself — its call arguments carry the level a
 * `progress_update` frame first reported, and its result carries the settled
 * one. `liveLevel` is the newest frame for this call id from the live tail
 * store, so the bar still moves between the call and its result.
 */
export function ProgressCardRow({ row, liveLevel }) {
 const name = normalizeToolName(row.toolName);
  const parsedCall = useMemo(
    () => (name === 'task' ? (row.args && row.args.task) || row.args : row.args),
    [name, row.args]
  );
  const parsedResult = useMemo(
    () => (row.result ? coerceToolResult(row.result.content, name) : null),
    [row.result && row.result.content, name]
  );
  const level = useMemo(() => {
   // A settled row's own result wins: it is the authoritative final level, and
   // a buffered live frame from before the result would otherwise pin the bar
   // on "running" forever. The live frame is the source only while the row is
   // still mid-call, and the call arguments are the last fallback.
   if (row.result) {
    if (row.ok === false) return null;
    const settled = progressLevelOf(name, parsedResult);
    if (settled) return settled;
    const live = progressLevelOf(null, liveLevel);
    if (live) return live;
    return null;
   }
   const live = progressLevelOf(null, liveLevel);
   if (live) return live;
   return progressLevelOf(name, parsedCall);
  }, [liveLevel, row.result, row.ok, name, parsedResult, parsedCall]);

  // Without a level there is no bar to show. Use the ordinary disclosure
  // so a rejected report exposes the request and validation error.
  if (!level) return h(ToolCardRow, { row });

  const title = (row.args && row.args.title)
   || (row.args && row.args.task && row.args.task.title)
   || (parsedResult && parsedResult.title)
   || (parsedResult && parsedResult.task && parsedResult.task.title)
   || (liveLevel && liveLevel.title)
   || 'Progress';
  const pillClass = level.status === 'completed'
   ? 'tool-card__pill--ok'
   : level.status === 'failed'
    ? 'tool-card__pill--err'
    : 'tool-card__pill--busy';
  const pillText = level.status === 'completed' ? 'completed' : level.status === 'failed' ? 'failed' : 'running';

  // The head is a plain row, not a disclosure: a progress card's whole content
  // is the bar and its message, and both stay visible (see
  // `.tool-card--progress .tool-card__body` in tool-cards.css). A chevron that
  // toggles nothing would be an affordance that lies.
  return h('div', {
   class: 'tool-card tool-card--progress' + (row.result ? ' tool-card--result' : ' tool-card--call'),
   'data-progress-id': row.toolCallId || undefined,
   'data-tool-id': row.toolCallId || undefined,
   'data-tool-name': name || undefined,
   'data-status': level.status,
   'data-seq': row.seq != null ? String(row.seq) : undefined
  },
   h('div', { class: 'tool-card__head' },
    h('span', { class: 'tool-card__name' }, title),
    h('span', { class: 'tool-card__pill ' + pillClass, 'aria-label': pillText, title: pillText }, pillText)
   ),
   h('div', { class: 'tool-card__body' },
    h('div', { class: 'tool-card__progress-row' },
     h('div', { class: 'tool-card__progress-bar-wrap' },
      // role=progressbar: the level is announced, not just painted.
      h('div', {
       class: 'tool-card__progress-bar',
       style: { width: level.percent + '%' },
       role: 'progressbar',
       'aria-valuenow': String(level.percent),
       'aria-valuemin': '0',
       'aria-valuemax': '100',
       'aria-label': title
      })
     ),
     h('span', { class: 'tool-card__progress-pct' }, level.percent + '%')
    ),
    h('div', { class: 'tool-card__progress-msg' }, level.message)
   )
  );
 }

function shortHeadText(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/**
 * Unified Tool Call + Result card row.
 * Uses the shared toolRender.js / tools.js formatters so headers, folded
 * long requests, structured results, Partial success pills, diffs, and
 * bounded details match the UI spec (docs/features/tool-card-usability.md).
 */
export function ToolCardRow({ row, liveShellOutput, liveReview }) {
  const [userOpen, setUserOpen] = useState(null);
  // A settled row's own result wins; the live frame is used while mid-call.
  // Also preserve explicit user expansion when a running call settles cleanly.
  const hasResult = !!row.result;
  const name = normalizeToolName(row.toolName);
  const content = row.result?.content;
  const parsedResult = useMemo(() => coerceToolResult(content, name), [content, name]);
  const ok = hasResult ? (row.ok !== false) : null;
  const partial = !!(parsedResult && typeof parsedResult === 'object'
   && parsedResult.failedCount > 0 && parsedResult.succeededCount > 0);
  const expectedFail = hasResult ? isExpectedToolFailure(name, parsedResult, ok) : false;

  const fullArgsText = useMemo(
   () => (row.args != null ? formatToolArgs(row.args, name) : ''),
   [row.args, name]
  );
  const argsPreview = useMemo(
   () => (fullArgsText ? shortHeadText(fullArgsText, TOOL_ARGS_PREVIEW_CHARS) : ''),
   [fullArgsText]
  );
  const resultSummary = useMemo(() => {
   if (!hasResult) return null;
   if (ok || partial || expectedFail) return formatResultSummary(name, parsedResult);
   return null;
  }, [hasResult, ok, partial, expectedFail, name, parsedResult]);

  // Keep the header uniform with rich cards: auto-expand failures and live
  // shell/group_cli calls, but always allow an explicit user choice to win.
  const expanded = userOpen ?? (row.ok === false || (!hasResult && (name === 'shell' || name === 'group_cli')));
  // An open card prints its request once, unclipped, in the head.
  const openArgs = useMemo(() => (expanded ? expandedHeadArgs(row.args, name) : ''), [expanded, row.args, name]);

  // Keep the one-line summary visible even when the card holds a preview,
  // and mirror the rich-card class name so CSS rules target both uniformly.
  const pillClass = !hasResult
   ? 'tool-card__pill--busy'
   : (partial ? 'tool-card__pill--partial' : ok ? 'tool-card__pill--ok' : 'tool-card__pill--err');
  const pillText = !hasResult
   ? 'running'
   : (partial ? 'Partial success' : ok ? 'ok' : 'error');

  const statusClass = !hasResult ? 'tool-card--call' : 'tool-card--result';

  return h('div', {
   class: 'tool-card ' + statusClass + (expanded ? ' is-expanded' : ''),
   'data-user-open': userOpen === true ? '1' : undefined,
   'data-tool-id': row.toolCallId || undefined,
   'data-tool-name': name || undefined,
   'data-seq': row.seq != null ? String(row.seq) : undefined
  },
   h('button', {
    type: 'button',
    class: 'tool-card__head tap-target',
    'aria-expanded': expanded ? 'true' : 'false',
    onClick: () => setUserOpen(!expanded)
   },
    h('span', { class: 'tool-card__chev', 'aria-hidden': 'true' },
     h('svg', { viewBox: '0 0 24 24', width: '12', height: '12', fill: 'currentColor' },
      h('path', { d: 'M9 5.5 15.5 12 9 18.5l1.4 1.4L18.3 12l-7.9-7.9L9 5.5Z' })
     )
    ),
    h('span', { class: 'tool-card__name' }, toolCardLabel(name)),
    openArgs || argsPreview
     ? h('pre', { class: 'tool-card__args' + (openArgs ? ' tool-card__args--full' : ''), title: fullArgsText }, openArgs || argsPreview)
     : null,
    resultSummary ? h('span', { class: 'tool-card__result-summary' }, resultSummary) : null,
    h('span', { class: 'tool-card__pill ' + pillClass, 'aria-label': pillText, title: pillText }, pillText)
   ),
   liveReview
    ? (() => {
     const meta = verdictMeta(liveReview.verdict);
     const text = liveReview.ok === false
      ? 'No review: ' + (liveReview.error || liveReview.code || 'the reviewing model could not answer')
      : String(liveReview.text || liveReview.summary || '');
     return h('div', { class: 'tool-card__review', 'data-tone': meta.tone },
      h('div', { class: 'tool-card__review-head' },
       h('span', { class: 'tool-card__review-title' }, 'Second opinion'),
       h('span', { class: 'tool-card__review-verdict' }, liveReview.autoAllowed ? meta.label + ' · Auto-allowed' : meta.label)
      ),
      text ? h('pre', { class: 'tool-card__review-text' }, text) : null
     );
    })()
    : null,
   h(ToolCardBody, { name, args: row.args, expanded, hasResult, result: parsedResult, liveShellOutput })
  );
}

/**
 * Whether a tool row is drawn as a progress card rather than an ordinary
 * tool card: a `report_progress` call, or a `task` call carrying a level.
 * Both the call phase (args carry the level) and the settled phase qualify.
 */
function isProgressRow(row, liveLevel) {
 const name = normalizeToolName(row.toolName);
 if (name === 'report_progress') return true;
 if (name !== 'task') return false;
 // A live frame already reported a level for this call (the usual shape: a
 // `task` progress update whose args carry only an action and a taskId).
 if (liveLevel) return true;
 // `task` creation / listing carries no level and keeps the ordinary card.
 if (!row.result) return false;
 const parsed = coerceToolResult(row.result.content, name);
 return !!(parsed && parsed.task && parsed.task.total != null);
}

/**
 * Dispatcher for any normalized TranscriptRow.
 */
function RichToolCard({ row, chatRefs }) {
  const host = useRef(null);
  useLayoutEffect(() => {
    syncRichToolCard(host.current, row, chatRefs);
  }, [row, chatRefs]);
  return h('div', { ref: host, class: 'chat-view__rich-tool' });
}

export function TranscriptRowView({ row, latestReply, liveLevel, liveShellOutput, liveReview, onRetry, chatRefs }) {
  switch (row.kind) {
    case 'user':
      return h(UserMessageRow, { row });
    case 'assistant':
      return h(AssistantMessageRow, { row, latestReply });
    case 'tool':
      // A progress call owns its bar on its own row, at its own place in the
      // conversation — never a detached card appended at the transcript end.
      if (!row.appReceipt && (isSubagentTool(row.toolName) || row.toolName === 'show_chat_app' || row.toolName === 'create_mcp_app' || row.toolName?.startsWith('mcp__') || row.toolName === 'webpreview')) {
      return h(RichToolCard, { row, chatRefs });
      }
      if (isProgressRow(row, liveLevel)) return h(ProgressCardRow, { row, liveLevel });
      return h(ToolCardRow, { row, liveShellOutput, liveReview });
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
  useLayoutEffect(() => liveTailStore.subscribe(setSnap), [liveTailStore]);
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
