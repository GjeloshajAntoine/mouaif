// mouaif web — Declarative virtualized chat transcript component
//
// Combines:
//   - `normalizeTranscriptRows` (immutable row model)
//   - `useVariableVirtualList` (prefix-sum heights, ResizeObserver, scroll anchoring, pinned stateful rows)
//   - `TranscriptRowView` (declarative Preact rows)
//   - `LiveTailView` (isolated live streaming tail)

import { h } from 'preact';
import { useMemo, useState, useEffect } from 'preact/hooks';
import { normalizeTranscriptRows } from './transcriptModel.js';
import { useVariableVirtualList } from './useVariableVirtualList.js';
import { TranscriptRowView, LiveTailView } from './TranscriptRows.jsx';

export function TranscriptView({
  messages,
  defaultModelId,
  scrollRef,
  liveTailStore,
  headerSlot,
  onRetry,
  overscanPx = 800,
  keepTail = 4
}) {
  const rows = useMemo(
    () => normalizeTranscriptRows(messages, { defaultModelId }),
    [messages, defaultModelId]
  );

  // Only subscribe to live tail tool fields when needed by mounted tool cards.
  const [liveSnap, setLiveSnap] = useState(() => (liveTailStore ? liveTailStore.getSnapshot() : null));
  useEffect(() => {
    if (!liveTailStore) return undefined;
    return liveTailStore.subscribe((next) => {
      setLiveSnap((prev) => {
        if (
          prev &&
          prev.shellOutput === next.shellOutput &&
          prev.shellReviews === next.shellReviews &&
          prev.progress === next.progress &&
          prev.subagentEvents === next.subagentEvents
        ) {
          return prev;
        }
        return next;
      });
    });
  }, [liveTailStore]);

  const { virtualRows, totalHeight, measureRow } = useVariableVirtualList({
    items: rows,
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
      virtualRows.map(({ item, offsetTop }) =>
        h('div', {
          key: item.key,
          ref: (el) => measureRow(item.key, el),
          class: 'chat-view__virtual-row',
          'data-row-key': item.key,
          'data-pinned': item.pinned ? '1' : undefined,
          style: {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: 'translate3d(0, ' + Math.round(offsetTop) + 'px, 0)'
          }
        },
          h(TranscriptRowView, {
            row: item,
            liveTail: liveSnap,
            onRetry
          })
        )
      )
    ),
    liveTailStore ? h(LiveTailView, { liveTailStore }) : null
  );
}
