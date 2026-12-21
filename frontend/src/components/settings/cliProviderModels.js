// Editing helpers for a Local command provider's declarative chat catalog.
// Pure functions keep the mobile form small and make row behavior testable
// without a browser. Transport and executable configuration stay on the
// server; these rows contain only public model metadata.

let nextRowKey = 0;
function rowKey() {
  nextRowKey += 1;
  return 'model-' + String(nextRowKey);
}

export function cliModelRows(value) {
  const rows = Array.isArray(value) ? value : [];
  return rows.map((row) => ({
    key: rowKey(),
    id: typeof row?.id === 'string' ? row.id : '',
    label: typeof row?.label === 'string' ? row.label : '',
    contextWindow: Number.isSafeInteger(row?.contextWindow) && row.contextWindow > 0 ? String(row.contextWindow) : ''
  }));
}

export function updateCliModelRow(rows, key, field, value) {
  return rows.map((row) => row.key === key ? { ...row, [field]: String(value ?? '') } : row);
}

export function addCliModelRow(rows) {
  return [...rows, { key: rowKey(), id: '', label: '', contextWindow: '' }];
}

export function removeCliModelRow(rows, key) {
  return rows.filter((row) => row.key !== key);
}

// Returns public model records, or an error string. Empty rows are ignored so
// tapping Add model and then Save does not create a blank catalog entry.
export function cliModelPayload(rows) {
  const models = [];
  const ids = new Set();
  for (const row of rows) {
    const id = row.id.trim();
    const label = row.label.trim();
    const context = row.contextWindow.trim();
    if (!id && !label && !context) continue;
    if (!id) return 'Every model needs an id.';
    if (id.length > 200 || /[\r\n\0]/.test(id)) return 'Model ids must be at most 200 characters on one line.';
    if (ids.has(id)) return 'Duplicate model id: ' + id;
    ids.add(id);
    if (label.length > 200 || /[\r\n\0]/.test(label)) return 'Model labels must be at most 200 characters on one line.';
    const out = { id };
    if (label) out.label = label;
    if (context) {
      if (!/^[1-9]\d*$/.test(context)) return 'Context window for ' + id + ' must be a positive whole number.';
      const value = Number(context);
      if (!Number.isSafeInteger(value)) return 'Context window for ' + id + ' is too large.';
      out.contextWindow = value;
    }
    models.push(out);
  }
  if (models.length > 50) return 'A Local command connection can declare at most 50 models.';
  return models;
}
