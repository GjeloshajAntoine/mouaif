// mouaif web — Declarative Preact transcript row components
//
// Each row kind (user, assistant, system, error, tool, live assistant tail)
// is a pure Preact function component matching the exact CSS classes and
// data-* attributes defined in chat-transcript.css and tool-cards.css.

import { h } from 'preact';
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'preact/hooks';
import { renderMarkdown } from '../../markdown.js';
import { formatCost, formatTokens } from '../../usage.js';
import {
 formatToolArgs,
 formatResultSummary,
 isExpectedToolFailure,
 isSubagentTool,
 coerceToolResult,
 normalizeToolName,
 progressLevelOf,
 TOOL_ARGS_PREVIEW_CHARS
} from './tools.js';
import { buildToolArgs, renderToolResultBody } from './toolRender.js';
import { toolCardLabel, syncRichToolCard } from './transcript.js';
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
  const html = useMemo(() => isLive ? null : renderMarkdown(row.content || ''), [isLive, row.content]);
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
    const settled = progressLevelOf(name, parsedResult);
    if (settled) return settled;
    const live = progressLevelOf(null, liveLevel);
    if (live) return live;
    return null;
   }
   const live = progressLevelOf(null, liveLevel);
   if (live) return live;
   return progressLevelOf(name, parsedCall);
  }, [liveLevel, row.result, name, parsedResult, parsedCall]);

  // No level yet (a `task` call that only created or completed a task, or a
  // report whose args were rejected): fall back to the compact tool-card face
  // rather than dropping the call out of the transcript entirely.
  if (!level) {
   const ok = row.result ? row.ok !== false : null;
   const pillText = !row.result ? 'running' : ok ? 'ok' : 'error';
   const pillClass = !row.result ? 'tool-card__pill--busy' : ok ? 'tool-card__pill--ok' : 'tool-card__pill--err';
   const fallbackSummary = row.result ? formatResultSummary(name, parsedResult) : null;
   return h('div', {
   class: 'tool-card' + (row.result ? ' tool-card--result' : ' tool-card--call'),
    'data-tool-id': row.toolCallId || undefined,
    'data-tool-name': name || undefined,
    'data-seq': row.seq != null ? String(row.seq) : undefined
   },
    h('button', { type: 'button', class: 'tool-card__head', 'aria-expanded': 'false' },
     h('span', { class: 'tool-card__chev', 'aria-hidden': 'true' },
      h('svg', { viewBox: '0 0 24 24', width: '12', height: '12', fill: 'currentColor' },
       h('path', { d: 'M9 5.5 15.5 12 9 18.5l1.4 1.4L18.3 12l-7.9-7.9L9 5.5Z' })
      )
     ),
     h('span', { class: 'tool-card__name' }, toolCardLabel(name)),
     fallbackSummary ? h('span', { class: 'tool-card__summary' }, fallbackSummary) : null,
     h('span', { class: 'tool-card__pill ' + pillClass }, pillText)
    )
   );
  }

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
  const expanded = userOpen ?? (row.ok === false || (!row.result && row.toolName === 'shell'));
  const toggle = useCallback(() => setUserOpen(!expanded), [expanded]);
  const bodyRef = useRef(null);
  const name = normalizeToolName(row.toolName);
  const hasResult = !!row.result;
  const parsedResult = useMemo(
    () => (hasResult ? coerceToolResult(row.result.content, name) : null),
    [hasResult, row.result && row.result.content, name]
  );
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

  const pillClass = !hasResult
    ? 'tool-card__pill--busy'
    : (partial ? 'tool-card__pill--partial' : ok ? 'tool-card__pill--ok' : 'tool-card__pill--err');
  const pillText = !hasResult
    ? 'running'
    : (partial ? 'Partial success' : ok ? 'ok' : 'error');

  const agentChip = useMemo(() => {
    if (!isSubagentTool(name) || !row.args || typeof row.args !== 'object') return null;
    const savedAgent = typeof row.args.agent === 'string' ? row.args.agent.trim() : '';
    const runName = typeof row.args.name === 'string' ? row.args.name.trim() : '';
    if (!runName && !savedAgent) return null;
    return { text: runName || savedAgent, title: savedAgent ? 'Saved agent: ' + savedAgent : 'Subagent' };
  }, [name, row.args]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body || !expanded) return;
    if (hasResult) {
      renderToolResultBody(body, {
        name,
        result: row.result.content,
        args: row.args,
        ok: row.ok
      }, isSubagentTool);
    } else {
      body.textContent = '';
      body.className = 'tool-card__body';
      const argsEl = buildToolArgs(row.args, name);
      if (argsEl) body.appendChild(argsEl);
     }
    }, [expanded, hasResult, name, row.result && row.result.content, row.args, row.ok]);

    useEffect(() => {
     const body = bodyRef.current;
     if (!body || !expanded || hasResult || !liveShellOutput) return;
     let pre = body.querySelector('.tool-card__pre--live');
     if (!pre) {
      pre = document.createElement('pre');
      pre.className = 'tool-preview__pre tool-card__pre--live';
      body.appendChild(pre);
     }
     pre.textContent = liveShellOutput;
    }, [expanded, hasResult, name, row.args, liveShellOutput]);

  const statusClass = !hasResult ? 'tool-card--call' : 'tool-card--result';

  return h('div', {
    class: 'tool-card ' + statusClass + (expanded ? ' is-expanded' : ''),
    'data-user-open': userOpen ? '1' : undefined,
    'data-tool-id': row.toolCallId || undefined,
    'data-tool-name': name || undefined,
    'data-seq': row.seq != null ? String(row.seq) : undefined
  },
    h('button', {
      type: 'button',
      class: 'tool-card__head',
      'aria-expanded': expanded ? 'true' : 'false',
      onClick: toggle
    },
      h('span', { class: 'tool-card__chev', 'aria-hidden': 'true' },
        h('svg', { viewBox: '0 0 24 24', width: '12', height: '12', fill: 'currentColor' },
          h('path', { d: 'M9 5.5 15.5 12 9 18.5l1.4 1.4L18.3 12l-7.9-7.9L9 5.5Z' })
        )
      ),
      h('span', { class: 'tool-card__name' }, toolCardLabel(name)),
      agentChip ? h('span', { class: 'tool-card__agent', title: agentChip.title }, agentChip.text) : null,
      argsPreview ? h('span', { class: 'tool-card__args', title: fullArgsText }, argsPreview) : null,
      resultSummary ? h('span', { class: 'tool-card__summary' }, resultSummary) : null,
      h('span', { class: 'tool-card__pill ' + pillClass, 'aria-label': pillText, title: pillText }, pillText)
    ),
    liveReview
      ? h('div', { class: 'tool-card__review tool-card__review--' + String(liveReview.verdict || 'caution').toLowerCase() },
        String(liveReview.verdict || '') + (liveReview.summary ? ' — ' + liveReview.summary : '')
      )
      : null,
    h('div', {
      ref: bodyRef,
      class: 'tool-card__body',
      hidden: !expanded
    })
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

export function TranscriptRowView({ row, liveLevel, liveShellOutput, liveReview, onRetry, chatRefs }) {
  switch (row.kind) {
    case 'user':
      return h(UserMessageRow, { row });
    case 'assistant':
      return h(AssistantMessageRow, { row });
    case 'tool':
      // A progress call owns its bar on its own row, at its own place in the
      // conversation — never a detached card appended at the transcript end.
      if (isSubagentTool(row.toolName) || row.toolName === 'show_chat_app' || row.toolName === 'create_mcp_app' || row.rawName?.startsWith('mcp__') || row.toolName === 'webpreview') {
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
