// mouaif web — subagent retry dock
//
// A bar in the bottom stack, above the composer, shown when a subagent in the
// latest turn failed. The failure and its Retry already sit on the subagent
// card (renderSubagentChat), but a card can be folded or scrolled away; the
// user should not have to open it to learn that delegated work failed.
//
// Only in-flight child results need a DOM observer. Settled delegations
// come from the transcript even when the virtual list unmounts their rows.
import { h } from 'preact';
import { Icon } from '../Icon.jsx';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { latestSubagentFailures } from './subagentRetry.js';

function snapshot(root) {
  return [...root.querySelectorAll('.tool-card__subagent-live .tool-card__subagent-retry')].map(btn => {
    const card = btn.closest('.tool-card');
    const text = btn.closest('.tool-card__subagent-error').querySelector('span');
    return { id: card.dataset.toolId, message: text.textContent.replace(/^⚠\s*/, ''), prompt: btn.dataset.prompt };
  });
}

async function revealFailure(card, prompt) {
  if (!card.classList.contains('is-expanded')) card.querySelector('.tool-card__head')?.click();
  await card._subagentChatLoad;
  if (!card.isConnected) return;
  const button = [...card.querySelectorAll('.tool-card__subagent-retry')].find(b => b.dataset.prompt === prompt);
  const row = button?.closest('.tool-card__subagent-tool');
  if (row && !row.classList.contains('is-open')) row.querySelector('.tool-card__subagent-toggle')?.click();
  button?.scrollIntoView({ block: 'nearest' });
}

export function SubagentRetryDock({ transcriptRef, onJumpToToolCard, messages, queued, onCancel }) {
  const settled = useMemo(() => latestSubagentFailures(messages), [messages]);
  const [live, setLive] = useState([]);

  useEffect(() => {
    const root = transcriptRef && transcriptRef.current;
    if (!root || typeof MutationObserver !== 'function') return undefined;
    let frame = 0;
    const scan = () => {
      frame = 0;
      const next = snapshot(root);
      setLive((prev) => (prev.length === next.length && prev.every((p, i) => p.id === next[i].id && p.message === next[i].message && p.prompt === next[i].prompt) ? prev : next));
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(scan); };
    const obs = new MutationObserver(queue);
    obs.observe(root, { childList: true, subtree: true });
    scan();
    return () => { obs.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [transcriptRef]);

  if (queued) return h('div', { class: 'subagent-retry-dock', role: 'status' },
    h('span', { class: 'subagent-retry-dock__text' }, 'Retry queued after this response'),
    h('button', { class: 'btn btn--small', type: 'button', onClick: onCancel }, 'Cancel'));
  const failed = settled.concat(live.filter(item => !settled.some(f => f.id === item.id)));
  if (!failed.length) return null;
  // One follow-up re-runs every failed subagent of the turn, built from the
  // same per-card prompt the card's own Retry sends.
  const retry = () => {
    const prompts = failed.map((f) => f.prompt).filter(Boolean);
    const root = transcriptRef.current;
    if (!prompts.length || !root) return;
    const content = prompts.length === 1 ? prompts[0]
      : 'Several subagent calls failed. Run each of them again with the subagent tool.\n\n' + prompts.map((p, i) => '--- Subagent ' + (i + 1) + ' ---\n' + p).join('\n\n');
    root.dispatchEvent(new CustomEvent('mouaif:subagent-retry', { bubbles: true, detail: { content } }));
  };
  const first = failed[0];
  const label = failed.length === 1 ? 'Subagent failed' : failed.length + ' subagents failed';
  return h('div', { class: 'subagent-retry-dock', role: 'alert' },
    h(Icon, { name: 'warning', size: 16, class: 'subagent-retry-dock__icon' }),
    h('span', { class: 'subagent-retry-dock__text' },
      h('strong', null, label),
      first.message ? ': ' + first.message : ''),
    onJumpToToolCard && first.id
      ? h('button', { class: 'btn btn--small', type: 'button', onClick: () => onJumpToToolCard(first.id, card => revealFailure(card, first.prompt)) }, 'Show')
      : null,
    h('button', { class: 'btn btn--small', type: 'button', onClick: retry }, failed.length > 1 ? 'Retry all' : 'Retry'));
}
