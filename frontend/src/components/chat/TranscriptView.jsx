// mouaif web — Declarative virtualized chat transcript component
//
// Combines:
//   - `normalizeTranscriptRows` (immutable row model)
//   - `useVariableVirtualList` (prefix-sum heights, ResizeObserver, scroll anchoring, pinned stateful rows)
//   - `TranscriptRowView` (declarative Preact rows)
//   - `LiveTailView` (isolated live streaming tail)

import { h } from 'preact';
import { memo } from 'preact/compat';
import { useMemo, useState, useLayoutEffect, useCallback } from 'preact/hooks';
import { layoutChatApps, normalizeTranscriptRows, isRunningSubagentRow } from './transcriptModel.js';
import { useVariableVirtualList } from './useVariableVirtualList.js';
import { TranscriptRowView, LiveTailView } from './TranscriptRows.jsx';

// Normalization creates new wrappers, but unchanged immutable source messages
// survive prepends and tail appends. Offset changes only affect the outer div.
const RowContent = memo(TranscriptRowView, (a, b) =>
  a.row.message === b.row.message && a.row.call === b.row.call && a.row.result === b.row.result &&
  a.latestReply === b.latestReply && a.row.modelId === b.row.modelId && a.row.retryUser === b.row.retryUser &&
  a.row.appReceipt === b.row.appReceipt && a.row.appInline === b.row.appInline && a.row.appTitle === b.row.appTitle &&
  a.liveLevel === b.liveLevel && a.liveShellOutput === b.liveShellOutput &&
  a.liveReview === b.liveReview && a.onRetry === b.onRetry && a.chatRefs === b.chatRefs);

const VirtualRow = memo(function VirtualRow({ item, latestReply, offsetTop, measureRow, liveSnap, liveTailStore, chatRefs, onRetry }) {
  const measure = useCallback(el => measureRow(item.key, el), [measureRow, item.key]);
  const id = item.toolCallId;
  return h('div', {
    ref: measure,
    class: 'chat-view__virtual-row',
    'data-row-key': item.key,
    'data-pinned': item.pinned ? '1' : undefined,
    'data-pinned-subagent': isRunningSubagentRow(item) ? '1' : undefined,
    style: { position: 'absolute', top: 0, left: 0, right: 0,
      transform: 'translate3d(0, ' + offsetTop + 'px, 0)' }
  }, item.kind === 'live' ? h(LiveTailView, { liveTailStore }) : h(RowContent, {
    row: item, latestReply, chatRefs, onRetry,
    liveLevel: id && liveSnap?.progress[id],
    liveShellOutput: id && liveSnap?.shellOutput[id],
    liveReview: id && liveSnap?.shellReviews[id]
  }));
});

const liveRow = { key: 'live-tail', kind: 'live', pinned: true, estimatedHeight: 64 };

export const TranscriptView = memo(function TranscriptView({
  messages,
  defaultModelId,
  scrollRef,
  chatRefs,
  liveTailStore,
  headerSlot,
  onRetry,
  overscanPx = 800,
  keepTail = 4
}) {
  const { listRows, latestAssistant, runningSubagents, bottomApp } = useMemo(() => {
    const { list: all, bottomApp } = layoutChatApps(normalizeTranscriptRows(messages, { defaultModelId }));
    const list = [];
    const running = [];
    // Use the entire history, not the last row in the mounted scroll window.
    const latestAssistant = all.findLast(row => row.kind === 'assistant');
    for (let i = 0; i < all.length; i++) {
      const r = all[i];
      if (isRunningSubagentRow(r)) running.push(r);
      else list.push(r);
    }
    return { listRows: list, latestAssistant, runningSubagents: running, bottomApp };
  }, [messages, defaultModelId]);

  // Only subscribe to live tail tool fields when needed by mounted tool cards.
  const [liveSnap, setLiveSnap] = useState(() => (liveTailStore ? liveTailStore.getSnapshot() : null));
  useLayoutEffect(() => {
    if (!liveTailStore) return undefined;
    const update = (next) => {
      setLiveSnap((prev) => {
        if (
          prev && prev.active === next.active &&
          prev.shellOutput === next.shellOutput &&
          prev.shellReviews === next.shellReviews &&
          prev.progress === next.progress &&
          prev.subagentEvents === next.subagentEvents
        ) {
          return prev;
        }
        return next;
      });
    };
    update(liveTailStore.getSnapshot());
    return liveTailStore.subscribe(update);
  }, [liveTailStore]);

  const items = useMemo(() => listRows.concat(liveSnap?.active ? [liveRow] : [], runningSubagents, bottomApp || []),
    [listRows, runningSubagents, bottomApp, liveSnap?.active]);
  const { virtualRows, totalHeight, measureRow } = useVariableVirtualList({
    items,
    chatRefs,
    scrollRef,
    gap: 4,
    overscanPx,
    keepTail,
    anchorScroll: true
  });

  return h('div', {
    ref: scrollRef,
    class: 'chat-view__transcript',
    tabIndex: 0,
    role: 'log',
    'aria-live': 'off',
    'aria-label': 'Chat transcript'
  },
    headerSlot || null,
    h('div', {
      class: 'chat-view__virtual-spacer',
      style: {
        position: 'relative',
        width: '100%',
        height: totalHeight + 'px',
        flexShrink: 0
      }
    },
      virtualRows.map(({ item, offsetTop }) => h(VirtualRow, {
        key: item.key, item, offsetTop, measureRow, liveSnap, liveTailStore, chatRefs, onRetry,
        latestReply: item === latestAssistant && !liveSnap?.active
      }))
    )
  );
});
