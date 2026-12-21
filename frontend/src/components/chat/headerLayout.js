// mouaif web — Editable chat view header bar layout state & persistence
//
// Each configurable element in the chat view header has a stable id, a label,
// a short hint, and a default row ('top' or 'model'). Users can reorder items
// within or across rows, hide optional items (moving them to the editor tray),
// or reset to the default layout. The back button stays anchored at the start
// of the top row so navigation is never lost.
//
// An element may also declare `variants` — the shapes it can take (icon only,
// icon + text, …). The variant is a per-element setting stored with the layout,
// so the same element can be small on a phone and explicit on a wider frame.
// Elements marked `defaultHidden` start in the editor tray: they exist but the
// user adds them to the header, usually with the tray's ＋ button.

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
  {
    id: 'trace',
    label: 'Trace switch',
    hint: "Turn this chat's trace file on or off",
    defaultRow: 'model',
    required: false,
    defaultHidden: true,
    defaultVariant: 'label',
    variants: [
      { id: 'label', label: 'On / off text' },
      { id: 'icon', label: 'Dot only' },
    ],
  },
];

export const HEADER_ELEMENT_MAP = Object.fromEntries(
  HEADER_ELEMENTS.map((item) => [item.id, item])
);

export const DEFAULT_HEADER_LAYOUT = {
  top: ['title', 'usage', 'settings', 'tools'],
  model: ['model', 'thinking'],
  // Elements that exist but are not in the header until the user adds them.
  hidden: ['trace'],
  // Independent bordered controls are the default. Stacking is opt-in.
  stacks: { title: false, icons: false },
  variants: { trace: 'label' },
};

const VALID_IDS = new Set(HEADER_ELEMENTS.map((item) => item.id));

// elementVariant(layout, id) -> variant id ('' when the element has none)
//
// Falls back to the element's default variant when the stored one is missing
// or no longer declared, so a renamed variant never leaves an element blank.
export function elementVariant(layout, id) {
  const meta = HEADER_ELEMENT_MAP[id];
  if (!meta || !Array.isArray(meta.variants) || !meta.variants.length) return '';
  const stored = layout && layout.variants && layout.variants[id];
  if (stored && meta.variants.some((v) => v.id === stored)) return stored;
  return meta.defaultVariant || meta.variants[0].id;
}

// elementVariantLabel(id, variant) -> human label, for the tray's variant button.
export function elementVariantLabel(id, variant) {
  const meta = HEADER_ELEMENT_MAP[id];
  if (!meta || !Array.isArray(meta.variants)) return '';
  const found = meta.variants.find((v) => v.id === variant);
  return found ? found.label : '';
}

// nextElementVariant(layout, id) -> layout with the element's next variant.
// Cycles, so one button walks every shape of the element.
export function nextElementVariant(layout, id) {
  const meta = HEADER_ELEMENT_MAP[id];
  if (!meta || !Array.isArray(meta.variants) || meta.variants.length < 2) return layout;
  const current = elementVariant(layout, id);
  const idx = meta.variants.findIndex((v) => v.id === current);
  const next = meta.variants[(idx + 1) % meta.variants.length].id;
  return Object.assign(cloneLayout(layout), {
    variants: Object.assign({}, layout && layout.variants, { [id]: next }),
  });
}

// Saved layouts keep their explicit grouping choice. Only legacy saves
// without `stacks` inherit the old adjacency-based presentation.
export function availableHeaderStacks(top) {
  const title = top.indexOf('title');
  const settings = top.indexOf('settings');
  const tools = top.indexOf('tools');
  return {
    title: title >= 0 && top[title + 1] === 'usage',
    icons: settings >= 0 && tools >= 0 && Math.abs(settings - tools) === 1,
  };
}

function headerStacks(top, saved) {
  const available = availableHeaderStacks(top);
  return {
    title: available.title && (saved == null || saved.title === true),
    icons: available.icons && (saved == null || saved.icons === true),
  };
}

export function cloneLayout(layout) {
  return {
    top: [...layout.top],
    model: [...layout.model],
    hidden: [...layout.hidden],
    stacks: headerStacks(layout.top, layout.stacks),
    variants: Object.assign({}, layout.variants),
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

  // Append any newly introduced elements: hidden-by-default ones join the
  // tray (they are opt-in), the rest their default row.
  for (const item of HEADER_ELEMENTS) {
    if (seen.has(item.id)) continue;
    if (item.defaultHidden) hidden.push(item.id);
    else if (item.defaultRow === 'model') model.push(item.id);
    else top.push(item.id);
  }

  // Keep only variants of known elements that the element still declares.
  const variants = {};
  const rawVariants = raw.variants && typeof raw.variants === 'object' ? raw.variants : {};
  for (const item of HEADER_ELEMENTS) {
    if (!Array.isArray(item.variants) || !item.variants.length) continue;
    variants[item.id] = elementVariant({ variants: rawVariants }, item.id);
  }
  return { top, model, hidden, stacks: headerStacks(top, raw.stacks), variants };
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

// The title and usage can share a column. Use both axes so a finger
// over an icon never targets the lower badge just because it is taller.
export function headerDropTarget(zones, x, y, dragId) {
  const contains = (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  // The lower icon extends alongside the model row. Its visible box wins
  // over the row underneath, even when the pointer is below the top row.
  const match = zones.find(({ slots }) => slots.some(contains)) || zones.find(({ rect }) => contains(rect));
  if (!match || (match.zone === 'hidden' && HEADER_ELEMENT_MAP[dragId].required)) return null;
  const { zone, slots } = match;
  if (!slots.length) return { zone, index: 0 };

  let closest = 0;
  let lineDistance = Infinity;
  let distance = Infinity;
  // A wrapped line owns its trailing whitespace. Overlapping vertical
  // spans (the title/usage column beside icons) form one visual line.
  for (let first = 0; first < slots.length;) {
    let { top, bottom } = slots[first];
    let end = first + 1;
    while (end < slots.length && (slots[end].top < bottom ||
      (slots[first].stacked && slots[end].stacked && slots[end].left === slots[first].left))) {
      bottom = Math.max(bottom, slots[end++].bottom);
    }
    const dy = Math.max(top - y, y - bottom, 0);
    for (let i = first; i < end; i++) {
      const rect = slots[i];
      const vertical = Math.max(rect.top - y, y - rect.bottom, 0);
      const horizontal = Math.max(rect.left - x, x - rect.right, 0);
      const d = Math.hypot(vertical, horizontal);
      if (dy < lineDistance || (dy === lineDistance && d < distance)) {
        closest = i;
        lineDistance = dy;
        distance = d;
      }
    }
    first = end;
  }
  const sourceIndex = slots.findIndex((s) => s.id === dragId);
  const slot = slots[closest];
  const stacked = slot.stacked && x >= slot.left && x <= slot.right;
  const offset = stacked ? y - (slot.top + slot.bottom) / 2 : x - (slot.left + slot.right) / 2;
  // The whole neighbouring control is a swap target, not just a narrow
  // strip at its midpoint. Its nearer half would otherwise be a no-op.
  const adjacent = sourceIndex >= 0 && Math.abs(closest - sourceIndex) === 1;
  const after = adjacent && contains(slot) ? closest > sourceIndex : offset >= 0;
  const index = closest + (after ? 1 : 0);
  const unchanged = sourceIndex >= 0 && (index === sourceIndex || index === sourceIndex + 1);
  // Clamp the marker inside the row's width so the first/last edge stays visible.
  const clampLeft = (px) => Math.max(match.rect.left, Math.min(match.rect.right - 3, px));
  return {
    zone,
    index,
    marker: unchanged
      ? null
      : stacked
        ? { left: slot.left + 'px', top: (after ? slot.bottom + 2 : slot.top - 4) + 'px', width: (slot.right - slot.left) + 'px', height: '3px' }
        : { left: clampLeft(after ? slot.right + 2 : slot.left - 5) + 'px', top: slot.top + 'px', height: (slot.bottom - slot.top) + 'px' },
  };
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
  next.stacks = headerStacks(next.top, next.stacks);
  return next;
}

export function isDefaultHeaderLayout(layout) {
  const n = normalizeHeaderLayout(layout);
  const d = normalizeHeaderLayout(DEFAULT_HEADER_LAYOUT);
  return (
    n.top.join(',') === d.top.join(',') &&
    n.model.join(',') === d.model.join(',') &&
    n.hidden.join(',') === d.hidden.join(',') &&
    n.stacks.title === d.stacks.title && n.stacks.icons === d.stacks.icons &&
    HEADER_ELEMENTS.every((item) => elementVariant(n, item.id) === elementVariant(d, item.id))
  );
}
