// mouaif web — AgentFileList
//
// The "Files to inject" checklist in Project Settings → Agent files.
// Each candidate file is a row with a checkbox: checked files are the
// ones injected into chats. Candidates are the defaults, the project's
// saved list, and anything picked this visit (so a file unchecked by
// mistake stays on screen to be checked again). Each row also says
// whether the file exists in the project; a pattern row (`docs/*.md`,
// `**/AGENTS.md`) lists the files it matches. Both come from the
// read-only `/api/agent-files/match` endpoint, which uses the same
// matching as the chats (src/agentFiles.js).
//
// It is a second view of the "File names to look for" textarea: the
// parent keeps one list for both. Saving is the parent's job:
// `onChange(names)` gets the checked names in row order. The last
// checked box cannot be cleared: an empty list means "defaults", so the
// switch above is the way to inject nothing.
import { h } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fetchJson } from '../../api.js';

export const DEFAULT_AGENT_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'];

function isPattern(name) {
  return /[*?]/.test(name);
}

function sizeLabel(size) {
  return size < 1024 ? size + ' B' : Math.round(size / 1024) + ' KB';
}

export function AgentFileList({ projectDir, names, extraNames, disabled, onChange }) {
  const saved = names.length ? names : DEFAULT_AGENT_FILE_NAMES;
  const checked = useMemo(() => new Set(saved), [saved]);
  // Rows keep the place they had on screen, so unchecking a file does not
  // move it; new names go to the end. The checked rows, in this order,
  // are what gets saved.
  const orderRef = useRef([]);
  const rows = useMemo(() => {
    const candidates = [];
    for (const n of saved.concat(DEFAULT_AGENT_FILE_NAMES, extraNames)) {
      if (n && !candidates.includes(n)) candidates.push(n);
    }
    const kept = orderRef.current.filter((n) => candidates.includes(n));
    return kept.concat(candidates.filter((n) => !kept.includes(n)));
  }, [saved, extraNames]);
  orderRef.current = rows;

  // entry -> [{ name, size }] it finds in the project; null until loaded.
  // A plain name finds itself when the file exists, a pattern (`*`, `?`,
  // `**`) the files it matches. One request per change, after a short
  // pause so typing in the box does not send one per key.
  const [found, setFound] = useState(null);
  const rowsKey = rows.join('\n');
  useEffect(() => {
    if (!projectDir) return undefined;
    let cancelled = false;
    const t = setTimeout(() => {
      const params = new URLSearchParams({ projectDir });
      for (const n of rowsKey.split('\n')) params.append('names', n);
      fetchJson('/api/agent-files/match?' + params.toString())
        .then((r) => {
          if (cancelled) return;
          setFound(r.status === 200 && r.body && r.body.matches ? r.body.matches : {});
        })
        .catch(() => { if (!cancelled) setFound({}); });
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [projectDir, rowsKey]);
  const loaded = found !== null;

  function onToggle(name, on) {
    const next = rows.filter((n) => (n === name ? on : checked.has(n)));
    if (!next.length) return;
    onChange(next);
  }

  return h('ul', { class: 'settings-project__afl', 'aria-label': 'Agent files' },
    rows.map((name) => {
      const isOn = checked.has(name);
      const lastOn = isOn && checked.size === 1;
      const files = loaded ? (found[name] || []) : null;
      const pattern = isPattern(name);
      let meta = '';
      if (files) {
        if (pattern) meta = files.length ? files.length + (files.length === 1 ? ' file' : ' files') : 'no match';
        else meta = files.length ? sizeLabel(files[0].size) : 'not in project';
      }
      const missing = files && !files.length;
      const id = 'sp-afl-' + name.replace(/[^a-zA-Z0-9]+/g, '-');
      return h('li', { key: name, class: 'settings-project__afl-row' + (missing ? ' settings-project__afl-row--missing' : '') },
        h('input', {
          id,
          type: 'checkbox',
          checked: isOn,
          disabled: disabled || lastOn,
          title: lastOn ? 'At least one file stays checked; turn the switch off to inject none' : undefined,
          onChange: (e) => onToggle(name, e.currentTarget.checked)
        }),
        h('div', { class: 'settings-project__afl-main' },
          h('label', { class: 'settings-project__afl-name', for: id }, name),
          pattern && files && files.length
            ? h('ul', { class: 'settings-project__afl-matches', 'aria-label': 'Files matched by ' + name },
                files.map((f) => h('li', { key: f.name }, f.name)))
            : null
        ),
        h('span', { class: 'settings-project__afl-meta' }, meta)
      );
    })
  );
}
