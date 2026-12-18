import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { fetchJson } from '../../api.js';

// Key by project and job so a switch drops the previous log and scroll state.
export function CliJobViewer({ projectDir, jobId, onStatus, caption, running }) {
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const output = useRef(null);
  const pinned = useRef(true);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const url = '/api/tools/cli/job-output?projectDir=' + encodeURIComponent(projectDir)
      + '&jobId=' + encodeURIComponent(jobId) + '&offset=';
    let offset = 0;
    let timer;
    let delay = 2000;
    async function poll() {
      let response;
      try {
        response = await fetchJson(url + offset, { signal });
      } catch { /* Treat connection failures like temporary server errors. */ }
      if (signal.aborted) return;
      setLoading(false);
      const { status, body } = response || {};
      if (status !== 200 || !body?.state || !Number.isFinite(body.offset)) {
        const permanent = status >= 400 && status < 500 && ![408, 429].includes(status);
        const reason = status === 404 ? 'Background command not found.'
          : 'Cannot load output' + (status && status !== 200 ? ` (HTTP ${status})` : '') + '.';
        setError(permanent ? reason : reason + ` Retrying in ${delay / 1000}s.`);
        if (!permanent) {
          timer = setTimeout(poll, delay);
          delay = Math.min(delay * 2, 30000);
        }
        return;
      }
      delay = 2000;
      setError('');
      offset = body.offset;
      if (body.data) setText((prev) => prev + body.data);
      onStatus(jobId, body);
      if (body.state === 'running') timer = setTimeout(poll, 1000);
    }
    poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [projectDir, jobId, onStatus]);

  useEffect(() => {
    const el = output.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [text]);

  if (loading) return h('div', { class: 'cli__empty' }, 'Loading background CLI output…');
  return h('div', { class: 'cli__terminal' },
    h('pre', {
      ref: output,
      class: 'cli__out',
      'aria-label': 'Background CLI output',
      tabindex: '-1',
      onScroll: (e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 12;
      }
    }, text || (error ? '' : running ? 'Waiting for output…' : '(no output)')),
    error ? h('p', { class: 'cli__hint cli__hint--notice', role: 'status' }, error) : null,
    h('p', { class: 'cli__hint' }, caption)
  );
}
