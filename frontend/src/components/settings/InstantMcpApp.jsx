import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { fetchJson, setActiveProject } from '../../api.js';
import { nav } from '../../router.js';
import './instantMcpApp.css';

const MAX_SOURCE_BYTES = 512 * 1024;

export function InstantMcpApp({ projectDir, embedded = false, onImported }) {
  const [mode, setMode] = useState('request');
  const [name, setName] = useState('');
  const [request, setRequest] = useState('');
  const [path, setPath] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setStatus('');
    try {
      const body = { projectDir, name: name.trim() || 'On-the-fly app' };
      if (mode === 'request') body.request = request;
      else if (file) {
        if (file.size > MAX_SOURCE_BYTES) throw new Error('File must be 512 KiB or smaller');
        body.filename = file.name;
        body.source = await file.text();
      } else body.path = path.trim();
      const result = await fetchJson('/api/mcp/apps/' + (mode === 'request' ? 'request' : 'import'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (!mounted.current) return;
      if (result.status !== 201) throw new Error(result.body?.error || 'HTTP ' + result.status);
      if (mode === 'request') {
        setActiveProject(projectDir, '');
        nav('chat/' + encodeURIComponent(result.body.chatId) + '?projectDir=' + encodeURIComponent(projectDir));
      } else {
        setStatus('Saved to ' + result.body.path + '. Ask any chat to open it.');
        if (onImported) onImported();
      }
    } catch (error) {
      if (mounted.current) setStatus(error.message || 'Could not add app');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const id = 'instant-mcp-app';
  const fileInputRef = useRef(null);
  function clearFile() {
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  return h('form', { class: (embedded ? '' : 'group ') + 'instant-mcp-app' + (embedded ? ' instant-mcp-app--embedded' : ''), onSubmit: submit, 'aria-label': 'Add a chat app' },
    embedded ? null : h('h3', { class: 'group__title' }, 'Chat app'),
    embedded ? null : h('p', { class: 'hint' }, 'Generate a single-file app in a new chat or import an HTML/JS file.'),
    h('label', { class: 'label', for: id + '-mode' }, 'How to add'),
    h('select', { class: 'input', id: id + '-mode', value: mode, disabled: busy, onChange: event => { setMode(event.target.value); setStatus(''); } },
      h('option', { value: 'request' }, 'Build with AI in a new chat'), h('option', { value: 'file' }, 'Use an HTML or JS file')),
    h('label', { class: 'label', for: id + '-name' }, 'Name'),
    h('input', { class: 'input', id: id + '-name', value: name, maxLength: 100, disabled: busy, placeholder: 'Checklist', onInput: event => setName(event.target.value) }),
    mode === 'request'
      ? h('div', null,
          h('label', { class: 'label', for: id + '-request' }, 'Description'),
          h('textarea', { class: 'input', id: id + '-request', value: request, required: true, rows: 4, maxLength: 16000, disabled: busy,
          placeholder: 'A tap-friendly project checklist…', onInput: event => setRequest(event.target.value) }),
          h('p', { class: 'hint' }, 'Creates a new chat with a draft prompt so you can review it before sending.'))
      : h('div', null,
          h('label', { class: 'label', for: id + '-file' }, 'Upload file (.html or .js, max 512 KiB)'),
          h('div', { class: 'instant-mcp-app__file-row' },
            h('input', { ref: fileInputRef, class: 'input', id: id + '-file', type: 'file', accept: '.html,.htm,.js,.mjs', disabled: busy,
              onChange: event => setFile(event.target.files?.[0] || null) }),
            file
              ? h('button', { class: 'btn btn--ghost instant-mcp-app__clear', type: 'button', disabled: busy, onClick: clearFile }, 'Clear')
              : null),
          h('label', { class: 'label', for: id + '-path' }, 'Or path in project'),
          h('input', { class: 'input', id: id + '-path', value: path, disabled: busy || !!file, required: !file,
            placeholder: 'apps/checklist.html', onInput: event => setPath(event.target.value) }),
          h('p', { class: 'hint' }, 'Runs in a local sandbox — no network or Node access.')),
    h('button', { class: 'btn', type: 'submit', disabled: busy }, busy ? 'Working…' : mode === 'request' ? 'Create draft chat' : 'Add app'),
    status ? h('p', { role: 'status', class: 'hint instant-mcp-app__status' }, status) : null);
}
