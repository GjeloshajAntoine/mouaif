import { h } from 'preact';
import { useMemo, useRef, useState } from 'preact/hooks';
import { fetchJson } from '../../api.js';
import { useModal } from '../../hooks/useModal.js';
import { parseMcpJson, serverTargetSummary } from './mcpJsonImport.js';

const EXAMPLE_JSON = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}`;

export function McpJsonImportSheet({ projectDir = '', onClose, onImported }) {
  const scope = projectDir ? 'project' : 'app';
  const [text, setText] = useState('');
  const [startAfter, setStartAfter] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState({ text: '', kind: '' });
  const running = useRef(false);
  const sheetRef = useModal({ onClose: () => { if (!running.current) onClose?.(); } });
  const [finished, setFinished] = useState(() => new Set());

  // Keep the source editable for corrections, without rebuilding JSON from
  // write-only fields. Count occurrences so arrays can repeat the same row.
  const preview = useMemo(() => (text.trim() ? parseMcpJson(text) : null), [text]);
  const parseErrors = preview ? preview.errors : [];
  const occurrences = new Map();
  const validServers = [];
  for (const spec of preview?.servers || []) {
    const target = JSON.stringify([projectDir, spec.name, spec.transport, spec.url, spec.command, spec.args, spec.cwd]);
    const index = occurrences.get(target) || 0;
    occurrences.set(target, index + 1);
    const key = target + ':' + index;
    if (!finished.has(key)) validServers.push({ spec, key });
  }

  async function runImport() {
    if (running.current || !validServers.length) return;
    running.current = true;
    setBusy(true);
    setStatus({ text: 'Importing ' + validServers.length + ' server' + (validServers.length === 1 ? '' : 's') + '…', kind: 'busy' });
    const added = [];
    const failed = [];
    const unknown = [];
    const done = new Set(finished);
    for (const { spec, key } of validServers) {
      try {
        const r = await fetchJson('/api/mcp/servers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...spec, scope, projectDir })
        });
        if (r.status < 200 || r.status >= 300) {
          failed.push(spec.name + ': ' + (r.body?.error || ('HTTP ' + r.status)));
          continue;
        }
        if (r.body?.server) added.push(r.body.server);
        else unknown.push(spec.name);
      } catch {
        // A lost response doesn't mean the write failed. Don't replay it.
        unknown.push(spec.name);
      }
      done.add(key);
    }
    setFinished(done);
    if (startAfter && added.length) {
      setStatus({ text: 'Starting imported server' + (added.length === 1 ? '' : 's') + '…', kind: 'busy' });
      for (const s of added) {
        try {
          await fetchJson('/api/mcp/servers/' + encodeURIComponent(s.id) + '/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectDir: scope === 'app' ? '' : projectDir })
          });
        } catch { /* row status shows any start error */ }
      }
    }
    running.current = false;
    setBusy(false);
    if (added.length || unknown.length) onImported?.(added);
    if (failed.length || unknown.length || parseErrors.length) {
      const notices = ['Imported ' + added.length + '.'];
      if (failed.length) notices.push('Failed: ' + failed.join('; '));
      if (unknown.length) notices.push('No confirmation for ' + unknown.join(', ') + '. Check the server list before importing these again.');
      if (parseErrors.length) notices.push('Skipped entries need attention above.');
      setStatus({ text: notices.join(' '), kind: 'error' });
    } else {
      onClose?.();
    }
  }

  return h('div', {
    class: 'mcps__overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Import MCP JSON',
    onClick: (e) => { if (!busy && e.target === e.currentTarget) onClose?.(); }
  },
    h('div', { class: 'mcps__sheet mcp-import__sheet', ref: sheetRef },
      h('div', { class: 'mcps-sheet__head' },
        h('div', { class: 'mcps-sheet__titles' },
          h('div', { class: 'mcps-sheet__title' }, 'Import MCP JSON'),
          h('div', { class: 'mcps-sheet__pub' }, 'Paste a standard mcpServers / .mcp.json block')
        ),
        h('button', { class: 'icon-btn mcps-sheet__close', type: 'button', onClick: onClose, disabled: busy, 'aria-label': 'Close' },
          h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true' },
            h('path', { d: 'M6 6 18 18 M18 6 6 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' })))
      ),
      h('div', { class: 'mcps-sheet__body' },
        h('p', { class: 'hint hint--compact mcps-sheet__hint' }, projectDir
        ? 'Servers will be added to this project. Review secrets before committing .mcp.json.'
        : 'Servers will be added to App defaults (available in every project).'),
        h('div', { class: 'row mcps-field' },
          h('div', { class: 'mcp-import__label-row' },
            h('label', { class: 'label', for: 'mcp-import-json' }, 'JSON configuration'),
            !text.trim()
              ? h('button', { class: 'btn btn--small', type: 'button', onClick: () => setText(EXAMPLE_JSON) }, 'Paste example')
              : h('button', { class: 'btn btn--small', type: 'button', disabled: busy, onClick: () => { setText(''); setStatus({ text: '', kind: '' }); } }, 'Clear')
          ),
          h('textarea', {
            class: 'input mcp-import__textarea',
            id: 'mcp-import-json',
            disabled: busy,
            rows: 8,
            spellcheck: false,
            autocapitalize: 'off',
            autocomplete: 'off',
            placeholder: EXAMPLE_JSON,
            value: text,
            onInput: (e) => { setText(e.target.value); setStatus({ text: '', kind: '' }); }
          }),
          h('span', { class: 'hint hint--compact mcps-field__hint' },
            'Supports Claude Desktop / Cursor ("mcpServers"), VS Code ("servers"), mouaif .mcp.json, or a single server object.')
        ),
        parseErrors.length
          ? h('div', { class: 'mcps-note mcps-note--warn mcp-import__errors', role: 'alert' },
              parseErrors.map((errText, idx) => h('div', { key: idx }, errText)))
          : null,
        validServers.length
          ? h('div', { class: 'mcps-sheet__section' },
              h('div', { class: 'mcps-sheet__label' }, 'Ready to add (' + validServers.length + ')'),
              h('ul', { class: 'mcp-import__preview' },
                validServers.map(({ spec: s, key }) => {
                  const envCount = Object.keys(s.env || {}).length;
                  const headerCount = Object.keys(s.headers || {}).length;
                  return h('li', { key, class: 'mcp-import__item' },
                    h('div', { class: 'mcp-import__item-head' },
                      h('span', { class: 'mcp-import__item-name' }, s.name),
                      h('span', { class: 'mcp__scope mcp__scope--' + (scope === 'app' ? 'app' : 'project') }, s.transport)
                    ),
                    h('div', { class: 'mcp-import__item-sub' }, serverTargetSummary(s)),
                    (envCount || headerCount)
                      ? h('div', { class: 'mcp-import__item-secrets' },
                          envCount ? envCount + ' env key' + (envCount === 1 ? '' : 's') : '',
                          envCount && headerCount ? ' · ' : '',
                          headerCount ? headerCount + ' header' + (headerCount === 1 ? '' : 's') : '')
                      : null
                  );
                })
              ),
              h('label', { class: 'mcp-import__start-opt' },
                h('input', {
                  class: 'checkbox',
                  type: 'checkbox',
                  checked: startAfter,
                  disabled: busy,
                  onChange: (e) => setStartAfter(e.target.checked)
                }),
                h('span', null, 'Start imported servers immediately to discover tools')
              )
            )
          : null
      ),
      h('div', { class: 'mcps-sheet__foot' },
        h('span', { class: 'status mcps-sheet__status', 'data-state': status.kind || undefined, role: 'status', 'aria-live': 'polite' }, status.text),
        h('button', { class: 'btn', type: 'button', onClick: onClose, disabled: busy }, 'Cancel'),
        h('button', {
          class: 'btn btn--primary mcps-sheet__install',
          type: 'button',
          disabled: busy || !validServers.length,
          onClick: runImport
        }, busy ? 'Importing…' : ('Import' + (validServers.length ? ' (' + validServers.length + ')' : '')))
      )
    )
  );
}
