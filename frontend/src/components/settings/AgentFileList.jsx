// mouaif web — AgentFileList
//
// The "Files to inject" checklist in Project Settings → Agent files.
// Each candidate file is a row with a checkbox: checked files are the
// ones injected into chats. Candidates are the defaults, the project's
// saved list, and anything picked this visit (so a file unchecked by
// mistake stays on screen to be checked again). Each row also says
// whether the file exists in the project, read through the read-only
// `/api/files` listing of its folder.
//
// Saving is the parent's job: `onChange(names)` gets the checked names
// in row order. A list equal to the defaults is reported as `[]`, which
// the parent saves as "use the defaults". The last checked box cannot
// be cleared: an empty list means "defaults", so the switch above is
// the way to inject nothing.
import { h } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fetchJson } from '../../api.js';

export const DEFAULT_AGENT_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'];

function parentOf(name) {
  const i = name.lastIndexOf('/');
  return i > 0 ? name.slice(0, i) : '';
}

function sizeLabel(size) {
  return size < 1024 ? size + ' B' : Math.round(size / 1024) + ' KB';
}

function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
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

  // name -> size for the files that exist; null until the folders are listed.
  const [found, setFound] = useState(null);
  const dirsKey = Array.from(new Set(rows.map(parentOf))).sort().join('\n');
  useEffect(() => {
    if (!projectDir) return undefined;
    let cancelled = false;
    const dirs = dirsKey.split('\n');
    Promise.all(dirs.map((d) => {
      const params = new URLSearchParams({ projectDir });
      if (d) params.set('dir', d);
      return fetchJson('/api/files?' + params.toString())
        .then((r) => ({ d, entries: r.status === 200 && Array.isArray(r.body.entries) ? r.body.entries : [] }))
        .catch(() => ({ d, entries: [] }));
    })).then((lists) => {
      if (cancelled) return;
      const next = {};
      for (const { d, entries } of lists) {
        for (const e of entries) {
          if (e.type === 'file') next[d ? d + '/' + e.name : e.name] = e.size;
        }
      }
      setFound(next);
    });
    return () => { cancelled = true; };
  }, [projectDir, dirsKey]);
  const loaded = found !== null;

  function onToggle(name, on) {
    const next = rows.filter((n) => (n === name ? on : checked.has(n)));
    if (!next.length) return;
    onChange(sameList(next, DEFAULT_AGENT_FILE_NAMES) ? [] : next);
  }

  return h('ul', { class: 'settings-project__afl', 'aria-label': 'Agent files' },
    rows.map((name) => {
      const isOn = checked.has(name);
      const lastOn = isOn && checked.size === 1;
      const size = loaded ? found[name] : undefined;
      const meta = size != null ? sizeLabel(size) : (loaded ? 'not in project' : '');
      const id = 'sp-afl-' + name.replace(/[^a-zA-Z0-9]+/g, '-');
      return h('li', { key: name, class: 'settings-project__afl-row' + (size == null && loaded ? ' settings-project__afl-row--missing' : '') },
        h('input', {
          id,
          type: 'checkbox',
          checked: isOn,
          disabled: disabled || lastOn,
          title: lastOn ? 'At least one file stays checked; turn the switch off to inject none' : undefined,
          onChange: (e) => onToggle(name, e.currentTarget.checked)
        }),
        h('label', { class: 'settings-project__afl-name', for: id }, name),
        h('span', { class: 'settings-project__afl-meta' }, meta)
      );
    })
  );
}
