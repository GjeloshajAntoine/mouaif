// mouaif web — the default view of a structured tool result
//
// Tools without a renderer of their own (most app tools, every MCP tool that
// answers with JSON) used to print `key: value` lines with nested values as
// one-line JSON. This draws the same data as label/value rows, one small card
// per list item, and a state chip — with the untouched result one tap away in
// the "Raw result" fold that toolRender.js adds when `partial` is set.
//
// describeToolData() is pure (tested in scripts/test-tool-data-view.mjs);
// renderToolData() paints it with plain DOM, like the other tool previews.

import { boundToolResult } from './tools.js';

const INLINE_CHARS = 90;
const ITEM_TEXT_CHARS = 400;
const MAX_ITEMS = 30;
const MAX_DEPTH = 4;
const TITLE_KEYS = ['title', 'label', 'name', 'subject', 'memberId', 'path', 'relPath', 'url', 'role'];
const ID_KEYS = ['id', 'callId', 'jobId', 'chatId', 'modelId', 'key'];
const TEXT_KEYS = ['message', 'text', 'content', 'summary', 'description', 'proposal', 'objective', 'body'];
const STATE_TONES = {
  ok: ['completed', 'complete', 'done', 'ok', 'success', 'succeeded', 'approved', 'ready', 'active', 'connected', 'passed'],
  busy: ['running', 'queued', 'waiting', 'pending', 'starting', 'in_progress', 'open'],
  err: ['failed', 'error', 'blocked', 'denied', 'rejected', 'expired']
};

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v) => v == null || v === '' || (typeof v === 'object' && !Object.keys(v).length);
const isScalar = (v) => v !== null && typeof v !== 'object';

// fieldLabel('dueInSeconds') -> 'Due in seconds'. Only identifiers are
// reworded; a path, an id or a model name used as a key stays as it is.
export function fieldLabel(key) {
  const s = String(key);
  if (!/^[a-z][a-zA-Z0-9]*(_[a-zA-Z0-9]+)*$/.test(s)) return s;
  const words = s.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/\b(id|url|usd|cpu|api|mcp)\b/g, (w) => w.toUpperCase());
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function stateTone(value) {
  const s = String(value).toLowerCase().replace(/[\s-]/g, '_');
  return Object.keys(STATE_TONES).find((tone) => STATE_TONES[tone].includes(s)) || 'idle';
}

function isState(key, value) {
  return (key === 'state' || key === 'status') && typeof value === 'string' && value.length > 0 && value.length <= 24;
}

function scalarText(key, value, ctx) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const isoDate = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/.test(value);
  const epochMs = typeof value === 'number' && value > 1e12 && value < 1e13 && /(At|Used|Time|Date|_at|^ts|^timestamp)$/.test(key);
  if (isoDate || epochMs) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      ctx.partial = true;
      return date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    }
  }
  return String(value);
}

// One list entry: a title, a state chip, a short text, and the remaining
// scalar fields on a muted line. Anything deeper is left to the raw result.
function describeItem(value, ctx, name) {
  if (!isPlainObject(value)) {
    return { title: '', state: null, text: Array.isArray(value) ? JSON.stringify(value) : scalarText('', value, ctx), meta: [] };
  }
  const used = new Set();
  const take = (keys) => {
    const key = keys.find((k) => !used.has(k) && (typeof value[k] === 'string' || typeof value[k] === 'number') && value[k] !== '');
    if (key) used.add(key);
    return key;
  };
  const titleKey = name ? null : take(TITLE_KEYS);
  const textKey = take(TEXT_KEYS);
  const idKey = name || titleKey || textKey ? null : take(ID_KEYS);
  const stateKey = ['state', 'status'].find((k) => isState(k, value[k]));
  if (stateKey) used.add(stateKey);
  let text = textKey ? String(value[textKey]).trim() : '';
  if (text.length > ITEM_TEXT_CHARS) { text = text.slice(0, ITEM_TEXT_CHARS - 1).trimEnd() + '…'; ctx.partial = true; }
  const meta = [];
  for (const [key, v] of Object.entries(value)) {
    if (used.has(key)) continue;
    if (isEmpty(v)) { ctx.partial = true; continue; }
    const list = Array.isArray(v) && v.every(isScalar);
    const shown = isScalar(v) ? scalarText(key, v, ctx) : list ? v.join(', ') : '';
    if (!shown || shown.length > INLINE_CHARS || shown.includes('\n')) { ctx.partial = true; continue; }
    meta.push({ label: fieldLabel(key), text: shown });
  }
  return {
    title: name || (titleKey || idKey ? String(value[titleKey || idKey]) : ''),
    state: stateKey ? { text: value[stateKey].replace(/_/g, ' '), tone: stateTone(value[stateKey]) } : null,
    text,
    meta
  };
}

function itemsBlock(label, entries, ctx) {
  const items = entries.slice(0, MAX_ITEMS).map(([name, v]) => describeItem(v, ctx, name));
  const more = entries.length - items.length;
  ctx.partial = true;
  return { kind: 'items', label, count: entries.length, items, more };
}

function describeArray(label, value, ctx) {
  if (!value.every(isScalar)) return itemsBlock(label, value.map((v) => ['', v]), ctx);
  const joined = value.join(', ');
  if (joined.length <= INLINE_CHARS && !joined.includes('\n')) return { kind: 'row', label, text: joined };
  return { kind: 'list', label, items: value.map(String) };
}

// `{ shell: { enabled, mode }, files: { … } }` is a list whose names are the
// keys, not a set of nested sections.
function isRecordMap(value, min = 1) {
  const entries = Object.values(value);
  return entries.length >= min && entries.every((v) => isPlainObject(v) && Object.values(v).every((x) => x === null || isScalar(x)));
}

function describeObject(value, depth, ctx) {
  const blocks = [];
  let entries = Object.entries(value);
  // The card's own status dot already says the call worked.
  if (depth === 0 && value.ok === true && entries.length > 1) {
    entries = entries.filter(([key]) => key !== 'ok');
    ctx.partial = true;
  }
  for (const [key, v] of entries) {
    const label = fieldLabel(key);
    if (isEmpty(v)) {
      // An empty list is an answer ("Artifacts: none"); an unset field is noise.
      if (Array.isArray(v)) blocks.push({ kind: 'row', label, text: 'None', empty: true });
      else ctx.partial = true;
    } else if (isState(key, v)) {
      blocks.push({ kind: 'row', label, text: v.replace(/_/g, ' '), tone: stateTone(v) });
    } else if (isScalar(v)) {
      const text = scalarText(key, v, ctx);
      const long = text.length > INLINE_CHARS || text.trim().includes('\n');
      blocks.push(long ? { kind: 'text', label, text: text.trim(), code: text.trim().includes('\n') } : { kind: 'row', label, text });
    } else if (Array.isArray(v)) {
      blocks.push(describeArray(label, v, ctx));
    } else if (isRecordMap(v)) {
      blocks.push(itemsBlock(label, Object.entries(v), ctx));
    } else if (depth + 1 < MAX_DEPTH) {
      const inner = describeObject(v, depth + 1, ctx);
      if (inner.length) blocks.push({ kind: 'group', label, blocks: inner });
    } else {
      blocks.push({ kind: 'text', label, text: JSON.stringify(v, null, 2), code: true });
    }
  }
  // Rows first: one aligned column, then the sections below it.
  return [...blocks.filter((b) => b.kind === 'row'), ...blocks.filter((b) => b.kind !== 'row')];
}

// describeToolData(value) -> { blocks, partial }
//
// `partial` is true when the view reworded, shortened or left something out,
// so the caller offers the raw result. The value is bounded and its secret
// fields are redacted first (boundToolResult), exactly like the raw view.
export function describeToolData(value) {
  const ctx = { partial: false };
  const safe = boundToolResult(value);
  let blocks;
  if (Array.isArray(safe)) blocks = safe.length ? [describeArray('', safe, ctx)] : [];
  else if (isPlainObject(safe)) {
    const { ok, ...rest } = safe;
    blocks = isRecordMap(rest, 2) ? [itemsBlock('', Object.entries(rest), ctx)] : describeObject(safe, 0, ctx);
  } else blocks = isEmpty(safe) ? [] : [{ kind: 'row', label: '', text: String(safe) }];
  return { blocks, partial: ctx.partial };
}

// ---- DOM -------------------------------------------------------------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function stateNode(state) {
  return el('span', 'tool-data__state tool-data__state--' + state.tone, state.text);
}

function itemNode(item) {
  const row = el('li', 'tool-data__item');
  if (item.title || item.state) {
    const head = el('div', 'tool-data__item-head');
    if (item.title) head.appendChild(el('span', 'tool-data__item-title', item.title));
    if (item.state) head.appendChild(stateNode(item.state));
    row.appendChild(head);
  }
  if (item.text) row.appendChild(el('div', 'tool-data__item-text', item.text));
  if (item.meta.length) {
    const meta = el('div', 'tool-data__item-meta');
    for (const m of item.meta) {
      const pair = el('span', 'tool-data__pair');
      pair.appendChild(el('span', 'tool-data__label', m.label + ' '));
      pair.appendChild(el('span', '', m.text));
      meta.appendChild(pair);
    }
    row.appendChild(meta);
  }
  return row;
}

function appendBlocks(parent, blocks) {
  let rows = null;
  for (const block of blocks) {
    if (block.kind === 'row') {
      if (!rows) { rows = el('dl', 'tool-data__rows'); parent.appendChild(rows); }
      if (block.label) rows.appendChild(el('dt', 'tool-data__label', block.label));
      const value = el('dd', 'tool-data__value' + (block.empty ? ' tool-data__value--empty' : ''), block.tone ? null : block.text);
      if (block.tone) value.appendChild(stateNode(block));
      rows.appendChild(value);
      continue;
    }
    rows = null;
    const section = el('div', 'tool-data__section');
    if (block.label) {
      section.appendChild(el('div', 'tool-data__heading', block.label + (block.count > 1 ? ' · ' + block.count : '')));
    }
    if (block.kind === 'text') {
      section.appendChild(el(block.code ? 'pre' : 'div', 'tool-data__text' + (block.code ? ' tool-data__text--code' : ''), block.text));
    } else if (block.kind === 'group') {
      appendBlocks(section, block.blocks);
    } else {
      const list = el('ul', 'tool-data__list' + (block.kind === 'list' ? ' tool-data__list--plain' : ''));
      for (const item of block.items) list.appendChild(block.kind === 'list' ? el('li', '', item) : itemNode(item));
      section.appendChild(list);
      if (block.more > 0) section.appendChild(el('div', 'tool-data__label', block.more + ' more in Raw result'));
    }
    parent.appendChild(section);
  }
}

// renderToolData(body, value) -> { empty, partial }
export function renderToolData(body, value) {
  const { blocks, partial } = describeToolData(value);
  if (!blocks.length) return { empty: true, partial };
  const box = el('div', 'tool-data');
  appendBlocks(box, blocks);
  body.appendChild(box);
  return { empty: false, partial };
}
