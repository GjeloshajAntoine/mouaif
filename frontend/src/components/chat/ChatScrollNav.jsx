// mouaif web — Chat transcript floating scroll navigation rail
import { h } from 'preact';
import { useEffect, useRef } from 'preact/hooks';

export function ChatScrollNav({
  scrollNavRef,
  jumpBtnRef,
  onJumpToTop,
  onJumpToPrevMessage,
  onJumpToNextMessage,
  onJumpToBottom,
}) {
  const foldCleanupRef = useRef(null);

  useEffect(() => () => {
    if (foldCleanupRef.current) {
      foldCleanupRef.current();
      foldCleanupRef.current = null;
    }
  }, []);

  return h('nav', {
    ref: scrollNavRef,
    class: 'chat-view__scroll-nav',
    'data-mode': 'pinned',
    'data-expanded': 'false',
    hidden: true,
    'aria-label': 'Transcript navigation',
    onClickCapture: (e) => {
      const nav = e.currentTarget;
      if (nav.dataset.expanded === 'true' || !e.detail) return;
      e.preventDefault();
      e.stopPropagation();
      nav.dataset.expanded = 'true';
      const doc = nav.ownerDocument;
      if (foldCleanupRef.current) foldCleanupRef.current();
      const fold = (ev) => {
        if (nav.contains(ev.target)) return;
        nav.dataset.expanded = 'false';
        doc.removeEventListener('pointerdown', fold, true);
        foldCleanupRef.current = null;
      };
      doc.addEventListener('pointerdown', fold, true);
      foldCleanupRef.current = () => {
        doc.removeEventListener('pointerdown', fold, true);
      };
    },
    onFocusIn: (e) => { e.currentTarget.dataset.expanded = 'true'; },
  },
    h('button', {
      class: 'chat-view__nav-btn chat-view__nav-btn--top',
      type: 'button',
      onClick: onJumpToTop,
      'aria-label': 'Go to top',
      title: 'Top',
    },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 10.5 19.5 18l-1.4 1.4-6.1-6.1-6.1 6.1L4.5 18 12 10.5ZM4.5 4.5h15v2h-15z', fill: 'currentColor' })
      )
    ),
    h('button', {
      class: 'chat-view__nav-btn chat-view__nav-btn--prev',
      type: 'button',
      onClick: onJumpToPrevMessage,
      'aria-label': 'Previous message',
      title: 'Previous message',
    },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 7.5 19.5 15l-1.4 1.4-6.1-6.1-6.1 6.1L4.5 15 12 7.5Z', fill: 'currentColor' })
      )
    ),
    h('button', {
      class: 'chat-view__nav-btn chat-view__nav-btn--next',
      type: 'button',
      disabled: true,
      onClick: onJumpToNextMessage,
      'aria-label': 'Next message',
      title: 'Next message',
    },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 16.5 4.5 9l1.4-1.4 6.1 6.1 6.1-6.1L19.5 9 12 16.5Z', fill: 'currentColor' })
      )
    ),
    h('button', {
      ref: jumpBtnRef,
      class: 'chat-view__nav-btn chat-view__jump',
      type: 'button',
      hidden: true,
      onClick: onJumpToBottom,
      'aria-label': 'Jump to latest messages and follow replies',
      title: 'Latest — follow replies',
    },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 13.5 4.5 6l1.4-1.4 6.1 6.1 6.1-6.1L19.5 6 12 13.5ZM4.5 17.5h15v2h-15z', fill: 'currentColor' })
      ),
      h('span', { class: 'chat-view__jump-count' }, '')
    )
  );
}
