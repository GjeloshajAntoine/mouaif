import { h } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { buildToolArgs, renderToolResultBody } from './toolRender.js';
import { isSubagentTool } from './tools.js';

// The shared preview builders own only the contents of their host. Preact
// owns the live stream and replaces it entirely when the result arrives.
export function ToolCardBody({ name, args, expanded, hasResult, result, liveShellOutput }) {
  const host = useRef(null);
  const preview = useRef(null);
  const isShellLike = name === 'shell' || name === 'group_cli';

  useLayoutEffect(() => {
    const body = host.current;
    const last = preview.current;
    // Reopening an unchanged card preserves nested disclosures and scroll.
    if (last && last.body === body && last.name === name && last.args === args && last.result === result && last.hasResult === hasResult) return;
    if (!expanded) {
      preview.current = null;
      return;
    }
    if (hasResult) {
      renderToolResultBody(body, { name, args, result }, isSubagentTool);
    } else {
      body.className = '';
      const request = buildToolArgs(args, name);
      if (isShellLike && body.parentElement) {
        body.parentElement.classList.toggle('tool-preview', !!request);
        body.parentElement.classList.toggle('tool-preview--terminal', !!request);
        body.parentElement.classList.toggle('tool-preview--with-args', !!request);
      }
      body.replaceChildren(...(request ? [request] : []));
    }
    preview.current = { body, name, args, result, hasResult };
  }, [expanded, hasResult, isShellLike, name, args, result]);

  if (hasResult) {
    return h('div', { key: 'result', ref: host, class: 'tool-card__body', hidden: !expanded });
  }
  return h('div', {
    key: 'call',
    class: 'tool-card__body',
    hidden: !expanded
  },
    h('div', { ref: host }),
    expanded && liveShellOutput
      ? h('pre', { class: (isShellLike ? 'tool-preview__terminal' : 'tool-preview__pre') + ' tool-card__pre--live' }, liveShellOutput)
      : expanded && !liveShellOutput
        ? h('div', { class: 'tool-card__shell-live-hint' }, isShellLike ? 'Running…' : 'Waiting for result…')
        : null
  );
}
