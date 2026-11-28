// mouaif web — Editable chat view header bar layout state & persistence
//
// Each configurable element in the chat view header has a stable id, a label,
// a short hint, and a default row ('top' or 'model'). Users can reorder items
// within or across rows, hide optional items (moving them to the editor tray),
// or reset to the default layout. The back button stays anchored at the start
// of the top row so navigation is never lost.

export const HEADER_LAYOUT_STORAGE_KEY = 'mouaif_chat_header_layout_v3';

export const HEADER_ELEMENTS = [
  {
    id: 'title',
    label: 'Chat title',
    hint: 'Chat switcher and title',
    defaultRow: 'top',
    required: true,
  },
  {
    id: 'usage',
    label: 'Usage & total',
    hint: 'Context tokens and cost summary',
    defaultRow: 'top',
    required: false,
  },
  {
    id: 'model',
    label: 'Model picker',
    hint: 'Active AI model selector',
    defaultRow: 'model',
    required: false,
  },
  {
    id: 'thinking',
    label: 'Thinking level',
    hint: 'Reasoning effort selector',
    defaultRow: 'model',
    required: false,
  },
  {
    id: 'settings',
    label: 'Project settings',
    hint: 'Shortcut to project settings',
    defaultRow: 'top',
    required: false,
  },
  {
    id: 'tools',
    label: 'Tools menu',
    hint: 'Toggle tools, MCP servers, and skills',
    defaultRow: 'top',
    required: false,
  },
];

export const HEADER_ELEMENT_MAP = Object.fromEntries(
  HEADER_ELEMENTS.map((item) => [item.id, item])
);

export const DEFAULT_HEADER_LAYOUT = {
  top: ['title', 'usage', 'settings', 'tools'],
  model: ['model', 'thinking'],
  hidden: [],
};

const VALID_IDS = new Set(HEADER_ELEMENTS.map((item) => item.id));

export function cloneLayout(layout) {
  return {
    top: [...layout.top],
    model: [...layout.model],
    hidden: [...layout.hidden],
  };
}

// Normalize any saved or partial layout so every known element appears once
// and required elements are never hidden.
export function normalizeHeaderLayout(raw) {
  if (!raw || typeof raw !== 'object') return cloneLayout(DEFAULT_HEADER_LAYOUT);
  const seen = new Set();
  const pick = (arr) => {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const id of arr) {
      if (typeof id !== 'string' || !VALID_IDS.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  };
  const top = pick(raw.top);
  const model = pick(raw.model);
  const hidden = pick(raw.hidden).filter((id) => {
    const meta = HEADER_ELEMENT_MAP[id];
    if (meta && meta.required) {
      top.push(id);
      return false;
    }
    return true;
  });

  // Append any newly introduced elements to their default row.
  for (const item of HEADER_ELEMENTS) {
    if (seen.has(item.id)) continue;
    if (item.defaultRow === 'model') model.push(item.id);
    else top.push(item.id);
  }
  return { top, model, hidden };
}

export function loadHeaderLayout() {
  try {
    const raw = localStorage.getItem(HEADER_LAYOUT_STORAGE_KEY);
    if (!raw) return cloneLayout(DEFAULT_HEADER_LAYOUT);
    return normalizeHeaderLayout(JSON.parse(raw));
  } catch {
    return cloneLayout(DEFAULT_HEADER_LAYOUT);
  }
}

export function saveHeaderLayout(layout) {
  const normalized = normalizeHeaderLayout(layout);
  try {
    localStorage.setItem(HEADER_LAYOUT_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage unavailable (private mode, quota) — keep in-memory state.
  }
  return normalized;
}

export function resetHeaderLayout() {
  try {
    localStorage.removeItem(HEADER_LAYOUT_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
  return cloneLayout(DEFAULT_HEADER_LAYOUT);
}

// Move `id` into `targetZone` ('top' | 'model' | 'hidden') at `targetIndex`
// (optional; defaults to appending). Required elements cannot be moved to
// 'hidden'.
export function moveHeaderElement(layout, id, targetZone, targetIndex) {
  if (!VALID_IDS.has(id)) return layout;
  if (targetZone !== 'top' && targetZone !== 'model' && targetZone !== 'hidden') return layout;
  const meta = HEADER_ELEMENT_MAP[id];
  if (targetZone === 'hidden' && meta && meta.required) return layout;

  const next = cloneLayout(layout);
  const zones = ['top', 'model', 'hidden'];
  let fromZone = null;
  let fromIndex = -1;
  for (const z of zones) {
    const idx = next[z].indexOf(id);
    if (idx !== -1) {
      fromZone = z;
      fromIndex = idx;
      next[z].splice(idx, 1);
      break;
    }
  }
  if (!fromZone) return layout;

  const dest = next[targetZone];
  let insertAt = typeof targetIndex === 'number' ? targetIndex : dest.length;
  if (fromZone === targetZone && fromIndex < insertAt) {
    insertAt = Math.max(0, insertAt - 1);
  }
  insertAt = Math.max(0, Math.min(dest.length, insertAt));
  dest.splice(insertAt, 0, id);
  return next;
}

export function isDefaultHeaderLayout(layout) {
  const n = normalizeHeaderLayout(layout);
  return (
    n.top.join(',') === DEFAULT_HEADER_LAYOUT.top.join(',') &&
    n.model.join(',') === DEFAULT_HEADER_LAYOUT.model.join(',') &&
    n.hidden.join(',') === DEFAULT_HEADER_LAYOUT.hidden.join(',')
  );
}
