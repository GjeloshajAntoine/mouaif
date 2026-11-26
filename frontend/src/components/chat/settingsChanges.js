// mouaif web — the expanded "Updated settings" card
//
// update_settings returns a change list (src/content/changes.js): one entry
// per setting or list item the write touched, with a label, before and after
// values and the settings page that holds it. The expanded card shows that
// list the way the Settings pages show the setting — a row with the name, a
// switch for an on/off value, "before → after" for anything else — and an
// Open link to the page, instead of the raw result JSON.
//
// settingsChangeRows() is pure (tested in scripts/test-settings-change-preview.mjs);
// renderSettingsChanges() paints the rows with plain DOM, like the other
// tool previews in toolRender.js.

const VALUE_CAP = 160;
const OP_LABELS = { set: '', unset: 'Reset', added: 'Added', changed: 'Changed', removed: 'Removed' };

function cap(text) {
  const s = String(text);
  return s.length > VALUE_CAP ? s.slice(0, VALUE_CAP - 1) + '…' : s;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
}

// displayValue(value) -> { kind: 'bool' | 'empty' | 'text', text }
export function displayValue(value) {
  if (value === undefined || value === null) return { kind: 'empty', text: 'default' };
  if (typeof value === 'boolean') return { kind: 'bool', on: value, text: value ? 'On' : 'Off' };
  if (typeof value === 'string') return value ? { kind: 'text', text: cap(value) } : { kind: 'empty', text: 'empty' };
  if (typeof value === 'number') return { kind: 'text', text: String(value) };
  if (Array.isArray(value)) {
    if (!value.length) return { kind: 'empty', text: 'none' };
    const simple = value.every((v) => v === null || typeof v !== 'object');
    return { kind: 'text', text: cap(simple ? value.join(', ') : JSON.stringify(value)) };
  }
  try { return { kind: 'text', text: cap(JSON.stringify(value)) }; } catch { return { kind: 'text', text: '?' }; }
}

function pairOf(entry) {
  if (entry.secret) {
    return { before: { kind: 'text', text: String(entry.before || 'not set') }, after: { kind: 'text', text: String(entry.after || 'not set') } };
  }
  if (entry.large) {
    return { before: { kind: 'text', text: formatSize(entry.beforeSize) }, after: { kind: 'text', text: formatSize(entry.afterSize) } };
  }
  return { before: displayValue(entry.before), after: displayValue(entry.after) };
}

// pageHref(page, scope, projectDir) -> '#/…' or null. Project pages
// (`settings/project/…`) need the folder they belong to.
export function pageHref(page, scope, projectDir) {
  if (typeof page !== 'string' || !/^settings(\/|$)/.test(page)) return null;
  const projectPage = /^settings\/project(\/|$)/.test(page);
  if (projectPage && !projectDir) return null;
  return '#/' + page + (projectPage ? '?projectDir=' + encodeURIComponent(projectDir) : '');
}

// settingsChangeRows(result) -> rows | null. null when the result carries no
// change list (an error, or a transcript saved before change lists existed).
//   row { title, scope, op, href, fields: [{ label, before, after, added }] }
export function settingsChangeRows(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.changes)) return null;
  const projectDir = typeof result.projectDir === 'string' ? result.projectDir : '';
  return result.changes.filter((c) => c && typeof c === 'object').map((c) => {
    const scope = c.scope === 'app' ? 'App' : c.scope === 'project' ? 'Project' : '';
    const row = {
      title: String(c.label || c.key || c.type || 'Setting'),
      scope,
      op: OP_LABELS[c.op] ?? String(c.op || ''),
      href: pageHref(c.page, c.scope, projectDir),
      fields: []
    };
    if (c.op === 'set' || c.op === 'unset') {
      row.fields.push(Object.assign({ label: '' }, pairOf(c)));
    } else if (Array.isArray(c.fields)) {
      for (const f of c.fields) {
        if (!f || typeof f !== 'object') continue;
        row.fields.push(Object.assign({ label: String(f.label || f.key || ''), added: c.op === 'added' }, pairOf(f)));
      }
    }
    return row;
  });
}

// ---- DOM -------------------------------------------------------------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function valueNode(v, side) {
  if (v.kind === 'bool') {
    // The Settings switch, drawn read-only: this is what changed, not a control.
    const sw = el('span', 'settings-change__switch' + (v.on ? ' settings-change__switch--on' : ''));
    sw.setAttribute('role', 'img');
    sw.setAttribute('aria-label', v.text);
    sw.appendChild(el('span', 'settings-change__thumb'));
    const wrap = el('span', 'settings-change__value settings-change__value--' + side);
    wrap.append(sw, el('span', 'settings-change__bool', v.text));
    return wrap;
  }
  return el('span', 'settings-change__value settings-change__value--' + side + (v.kind === 'empty' ? ' settings-change__value--empty' : ''), v.text);
}

export function renderSettingsChanges(body, result) {
  const rows = settingsChangeRows(result);
  if (!rows) return false;
  body.classList.add('tool-preview', 'tool-preview--settings');
  if (!rows.length) {
    body.appendChild(el('div', 'tool-preview__note', 'No change: these values were already set.'));
    return true;
  }
  const list = el('ul', 'settings-change');
  for (const row of rows) {
    const item = el('li', 'settings-change__row');
    const head = el('div', 'settings-change__head');
    head.appendChild(el('span', 'settings-change__title', row.title));
    const tags = [row.op, row.scope].filter(Boolean).join(' · ');
    if (tags) head.appendChild(el('span', 'settings-change__tags', tags));
    if (row.href) {
      const open = el('a', 'settings-change__open', 'Open');
      open.href = row.href;
      open.setAttribute('aria-label', 'Open ' + row.title + ' in Settings');
      head.appendChild(open);
    }
    item.appendChild(head);
    for (const f of row.fields) {
      const line = el('div', 'settings-change__field');
      if (f.label) line.appendChild(el('span', 'settings-change__label', f.label));
      const values = el('span', 'settings-change__values');
      if (!f.added) {
        values.appendChild(valueNode(f.before, 'before'));
        values.appendChild(el('span', 'settings-change__arrow', '→'));
      }
      values.appendChild(valueNode(f.after, 'after'));
      line.appendChild(values);
      item.appendChild(line);
    }
    list.appendChild(item);
  }
  body.appendChild(list);
  return true;
}
