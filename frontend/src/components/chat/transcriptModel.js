// mouaif web — Immutable transcript row model + isolated live tail store
//
// Pure module (no DOM, no Preact) so unit tests can import it directly.
//
// 1. `normalizeTranscriptRows(messages, opts)` converts a `Message[]` array
//    into an immutable, stable-keyed array of `TranscriptRow` objects:
//    - Tool call + tool result pairs with matching `toolCallId` are merged into
//      a single `tool` row carrying both `call` and `result` phases, eliminating
//      duplicate cards and letting declarative rows render the exact same
//      unified card whether live or replayed.
//    - Non-renderable messages (empty assistant stubs without content/reasoning)
//      are filtered out deterministically.
//    - Each row has a stable `key` (`cid:...`, `seq:...`, `tool:...`, or
//      fallback object-id key) and a `pinned` flag for stateful rows that the
//      virtual list must keep mounted (MCP apps, subagent cards, active calls,
//      progress cards, overlays).
//
// 2. `createLiveTailStore()` isolates high-frequency streaming state (deltas,
//    reasoning deltas, live images, live shell output, live subagent events,
//    live progress, shell reviews, and transient overlay cards) from the
//    immutable history rows. Subscribers only re-render the live tail or the
//    specific live tool card, never the whole virtualized history.

import { messageKind } from './messageKind.js';
import { coerceToolResult, normalizeToolName, isSubagentTool } from './tools.js';

const _objKeys = new WeakMap();
let _objKeySeq = 0;

/**
 * Stable key for a single Message, matching the legacy `transcriptRowKey` contract.
 * @param {object} m
 * @returns {string|null}
 */
export function stableRowKey(m) {
  if (!m || typeof m !== 'object') return null;
  if (typeof m.clientId === 'string' && m.clientId) return 'cid:' + m.clientId;
  if (typeof m.seq === 'number' && Number.isFinite(m.seq)) return 'seq:' + m.seq;
  if (m.role === 'tool' && m.toolCallId) return 'tool:' + m.toolCallId + ':' + (m.phase || '');
  let key = _objKeys.get(m);
  if (!key) {
    key = 'obj:' + (++_objKeySeq);
    _objKeys.set(m, key);
  }
  return key;
}

/**
 * Whether a message produces a visible row in the transcript.
 * @param {object} m
 * @returns {boolean}
 */
export function isRenderableMessage(m) {
  if (!m || typeof m !== 'object') return false;
  const kind = messageKind(m);
  if (kind === 'tool_call' || kind === 'tool_result') return true;
  if (kind === 'user') return true;
  if (kind === 'error' || kind === 'system') return true;
  if (kind === 'assistant') {
    const hasContent = typeof m.content === 'string' && m.content.length > 0;
    const hasReasoning = typeof m.reasoning === 'string' && m.reasoning.length > 0;
    const hasImages = Array.isArray(m.images) && m.images.length > 0;
    return hasContent || hasReasoning || hasImages;
  }
  return false;
}

/**
 * Whether a normalized row is a currently-running subagent call.
 * Running subagents are rendered pinned at the bottom of the transcript until
 * their final result arrives, at which point they return to their chronological slot.
 * @param {object} row
 * @returns {boolean}
 */
export function isRunningSubagentRow(row) {
  if (row?.kind !== 'tool' || !isSubagentTool(normalizeToolName(row.toolName))) return false;
  if (!row.result) return true;
  if (row.result.ok === false) return false;
  // The launch receipt is not the final result. History stores it as JSON.
  let receipt = row.result.content ?? row.result;
  if (typeof receipt === 'string') {
   try { receipt = JSON.parse(receipt); } catch { return false; }
  }
  if (!receipt || receipt.ok === false) return false;
  if (!receipt.state) return receipt.backgroundPending === true;
  return (receipt.background === true || receipt.backgroundPending === true) &&
   ['running', 'waiting', 'queued', 'stopping'].includes(receipt.state);
}

/**
 * Whether a normalized row must stay mounted in the virtual list (pinned)
 * because unmounting it would lose live DOM/iframe/media state.
 * Completed subagents are NOT pinned so off-screen history stays memory-bounded.
 * @param {object} row
 * @returns {boolean}
 */
export function isRowPinned(row) {
  if (!row) return false;
  if (row.kind === 'overlay') return true;
  if (row.kind === 'tool') {
    // Active (unresolved) tool call — updated in place by live stream.
    if (!row.result || isRunningSubagentRow(row)) return true;
    const name = normalizeToolName(row.toolName);
    if (name === 'show_chat_app' || name === 'create_mcp_app') return true;
    // MCP tool results that carry an embedded MCP App UI resource.
    if (row.result && row.result.mcpApp) return true;
  }
  return false;
}

/**
 * Rough initial height estimate (in px) before ResizeObserver measures a row.
 * Better estimates reduce initial scroll-thumb drift.
 * @param {object} row
 * @returns {number}
 */
export function estimateRowHeight(row) {
  if (!row) return 64;
  switch (row.kind) {
    case 'user': {
      const len = String(row.content || '').length;
      const attachH = Array.isArray(row.attachments) && row.attachments.length ? 88 : 0;
      return Math.min(480, 48 + Math.ceil(len / 52) * 20 + attachH);
    }
    case 'assistant': {
      const len = String(row.content || '').length;
      const reasonH = row.reasoning ? 44 : 0;
      return Math.min(720, 56 + Math.ceil(len / 56) * 21 + reasonH);
    }
    case 'tool':
      return row.result ? 44 : 64;
    case 'error':
      return 72;
    case 'system':
      return 52;
    case 'overlay':
      return 140;
    default:
      return 64;
  }
}

/**
 * Normalize a raw `Message[]` array into an immutable list of `TranscriptRow`
 * objects suitable for declarative rendering and variable-height virtualization.
 *
 * Tool calls and their matching tool results (same `toolCallId`) are paired
 * into a single `tool` row at the call's position. Orphan results (no prior
 * call in the loaded page) become standalone `tool` rows.
 *
 * @param {Array<object>} messages
 * @param {{ defaultModelId?: string }} [opts]
 * @returns {ReadonlyArray<object>}
 */
export function normalizeTranscriptRows(messages, opts = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return Object.freeze([]);
  const defaultModelId = opts.defaultModelId || 'assistant';
  const rows = [];
  const toolRowIndexByCallId = new Map();
  const anonymousCalls = new Map();
  let precedingUser = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!isRenderableMessage(m)) continue;
    const kind = messageKind(m);

    if (kind === 'tool_call') {
      const callId = m.toolCallId ? String(m.toolCallId) : '';
      const existingIdx = callId ? toolRowIndexByCallId.get(callId) : undefined;
      // A repeated call event (same toolCallId) merges into the row already
      // built, so the live stream cannot produce duplicate cards or keys.
      if (existingIdx !== undefined) {
        const prev = rows[existingIdx];
        const merged = {
          ...prev,
          seq: prev.seq != null ? prev.seq : (typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null),
          args: prev.args || m.args || null,
          call: prev.call || m
        };
        merged.pinned = isRowPinned(merged);
        merged.estimatedHeight = estimateRowHeight(merged);
        rows[existingIdx] = Object.freeze(merged);
        continue;
      }
      const toolName = normalizeToolName(m.name);
      const key = callId ? 'tool:' + callId : stableRowKey(m);
      const row = {
        key,
        kind: 'tool',
        seq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
        toolCallId: callId,
        toolName,
        rawName: m.name || '',
        args: m.args || null,
        ts: m.ts || null,
        call: m,
        result: null,
        ok: null,
        pinned: true,
        estimatedHeight: 64
      };
      if (callId) toolRowIndexByCallId.set(callId, rows.length);
      else {
      const queue = anonymousCalls.get(toolName) || [];
      queue.push(rows.length);
      anonymousCalls.set(toolName, queue);
      }
      rows.push(row);
      continue;
    }

    if (kind === 'tool_result') {
    const callId = m.toolCallId ? String(m.toolCallId) : '';
    const existingIdx = callId ? toolRowIndexByCallId.get(callId) : anonymousCalls.get(normalizeToolName(m.name))?.shift();
      if (existingIdx !== undefined) {
        const prev = rows[existingIdx];
        const merged = {
          ...prev,
          result: m,
          ok: typeof m.ok === 'boolean' ? m.ok : true,
          resultSeq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null
        };
        merged.pinned = isRowPinned(merged);
        merged.estimatedHeight = estimateRowHeight(merged);
        rows[existingIdx] = Object.freeze(merged);
      } else {
        const toolName = normalizeToolName(m.name);
        const row = {
          key: callId ? 'tool:' + callId : stableRowKey(m),
          kind: 'tool',
          seq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
          resultSeq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
          toolCallId: callId,
          toolName,
          rawName: m.name || '',
          args: m.args || null,
          ts: m.ts || null,
          call: null,
          result: m,
          ok: typeof m.ok === 'boolean' ? m.ok : true,
          pinned: false,
          estimatedHeight: 44
        };
        row.pinned = isRowPinned(row);
        row.estimatedHeight = estimateRowHeight(row);
        if (callId) toolRowIndexByCallId.set(callId, rows.length);
        rows.push(Object.freeze(row));
      }
      continue;
    }

    if (kind === 'user') {
      precedingUser = m;
      const row = {
        key: stableRowKey(m),
        kind: 'user',
        seq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
        clientId: m.clientId || null,
        content: m.content || '',
        attachments: Array.isArray(m.attachments) ? m.attachments : null,
        origin: m.origin || null,
        hooks: m.hooks || null,
        ts: m.ts || null,
        message: m,
        pinned: false,
        estimatedHeight: 0
      };
      row.estimatedHeight = estimateRowHeight(row);
      rows.push(Object.freeze(row));
      continue;
    }

    if (kind === 'assistant') {
      const row = {
        key: stableRowKey(m),
        kind: 'assistant',
        seq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
        clientId: m.clientId || null,
        modelId: m.modelId || defaultModelId,
        content: m.content || '',
        reasoning: m.reasoning || '',
        images: Array.isArray(m.images) ? m.images : null,
        usage: m.usage || null,
        cost: m.cost || null,
        streamingMs: m.streamingMs || null,
        liveRate: m.liveRate || null,
        ts: m.ts || null,
        message: m,
        pinned: false,
        estimatedHeight: 0
      };
      row.estimatedHeight = estimateRowHeight(row);
      rows.push(Object.freeze(row));
      continue;
    }

    if (kind === 'error') {
      const row = {
        key: stableRowKey(m),
        kind: 'error',
        retryUser: precedingUser,
        seq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
        content: m.content || '',
        ts: m.ts || null,
        message: m,
        pinned: false,
        estimatedHeight: 72
      };
      rows.push(Object.freeze(row));
      continue;
    }

    // system / fallback
    const row = {
      key: stableRowKey(m),
      kind: 'system',
      seq: typeof m.seq === 'number' && Number.isFinite(m.seq) ? m.seq : null,
      content: m.content || '',
      ts: m.ts || null,
      message: m,
      pinned: false,
      estimatedHeight: 52
    };
    rows.push(Object.freeze(row));
  }

  // Also deduplicate non-tool rows by key so duplicate seq/clientId entries
  // can never produce repeated Preact keys or stacked virtual rows.
  const seenKeys = new Set();
  const deduped = [];
  for (let i = 0; i < rows.length; i++) {
   const r = Object.isFrozen(rows[i]) ? rows[i] : Object.freeze(rows[i]);
   if (r.key && seenKeys.has(r.key)) continue;
   if (r.key) seenKeys.add(r.key);
   deduped.push(r);
  }
  return Object.freeze(deduped);
}

// Resolve app ownership before mounting any virtual rows. DOM order is not
// history order (older pages can mount last). Only the latest successful open
// of a path owns its iframe; earlier calls remain inspectable tool receipts.
export function layoutChatApps(rows) {
 const apps = new Map();
 const list = rows.slice();
 for (let i = 0; i < rows.length; i++) {
  const row = rows[i];
  if (!row.ok || (row.toolName !== 'show_chat_app' && row.toolName !== 'create_mcp_app')) continue;
  const result = coerceToolResult(row.result?.content, row.toolName);
  if (result?.chatId || typeof result?.path !== 'string') continue;
  const path = result.path.trim().replace(/^\.\/+/, '');
  if (!path) continue;
  const previous = apps.get(path);
  if (previous != null) {
   list[previous] = { ...list[previous], appReceipt: true, pinned: false };
  }
  const inline = result.inline ?? list[previous]?.appInline ?? false;
  const title = result.name && result.name !== 'On-the-fly app' ? result.name : list[previous]?.appTitle;
  list[i] = { ...row, appInline: inline, appTitle: title };
  apps.set(path, i);
 }
 const bottom = list.findLastIndex(row => row.appInline === false && !row.appReceipt);
 return { list, bottomApp: bottom < 0 ? null : list.splice(bottom, 1)[0] };
}

// ---- Isolated Live Tail Store ---------------------------------------------

function emptyLiveTail() {
  return Object.freeze({
    active: false,
    modelId: '',
    content: '',
    reasoning: '',
    images: Object.freeze([]),
    ts: null,
    clientId: null,
    seq: null,
    // Per-callId transient state (shell streaming output, shell review verdicts,
    // subagent live events, progress updates).
    shellOutput: Object.freeze({}),
    shellReviews: Object.freeze({}),
    progress: Object.freeze({}),
    subagentEvents: Object.freeze({})
  });
}

/**
 * Isolated store for the live streaming tail so token deltas never rebuild
 * or re-render the virtualized history list.
 */
export function createLiveTailStore() {
  let snap = emptyLiveTail();
  const listeners = new Set();

  function emit() {
    for (const fn of listeners) fn(snap);
  }

  return {
    getSnapshot() { return snap; },

    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },

    reset() {
      snap = emptyLiveTail();
      emit();
    },

    appendDelta(delta, meta = {}) {
      if (!delta) return;
      snap = Object.freeze({
        ...snap,
        active: true,
        modelId: meta.modelId || snap.modelId,
        ts: snap.ts || meta.ts || new Date().toISOString(),
        content: snap.content + delta
      });
      emit();
    },

    appendReasoning(delta, meta = {}) {
      if (!delta) return;
      snap = Object.freeze({
        ...snap,
        active: true,
        modelId: meta.modelId || snap.modelId,
        ts: snap.ts || meta.ts || new Date().toISOString(),
        reasoning: snap.reasoning + delta
      });
      emit();
    },

    appendImage(image) {
      if (!image) return;
      snap = Object.freeze({
        ...snap,
        active: true,
        images: Object.freeze([...snap.images, image])
      });
      emit();
    },

    restore(data) {
      if (!data) return;
      snap = Object.freeze({
        ...snap,
        active: true,
        modelId: data.modelId || snap.modelId,
        content: typeof data.content === 'string' ? data.content : snap.content,
        reasoning: typeof data.reasoning === 'string' ? data.reasoning : snap.reasoning,
        ts: data.ts || snap.ts || new Date().toISOString()
      });
      emit();
    },

    clearSegment() {
      if (!snap.active && !snap.content && !snap.reasoning && !snap.images.length) return;
      snap = Object.freeze({
        ...snap,
        active: false,
        content: '',
        reasoning: '',
        images: Object.freeze([]),
        ts: null,
        clientId: null,
        seq: null
      });
      emit();
    },

    appendShellOutput(callId, chunk, stream = 'stdout') {
      if (!callId || !chunk) return;
      const id = String(callId);
      const prev = snap.shellOutput[id] || '';
      // Cap live buffer at 256 KiB to bound memory on runaway commands.
      const next = (prev + chunk).slice(-262144);
      snap = Object.freeze({
        ...snap,
        shellOutput: Object.freeze({ ...snap.shellOutput, [id]: next })
      });
      emit();
    },

    setShellReview(callId, review) {
      if (!callId || !review) return;
      const id = String(callId);
      snap = Object.freeze({
        ...snap,
        shellReviews: Object.freeze({ ...snap.shellReviews, [id]: review })
      });
      emit();
    },

    updateProgress(callId, data) {
      if (!callId || !data) return;
      const id = String(callId);
      snap = Object.freeze({
        ...snap,
        progress: Object.freeze({ ...snap.progress, [id]: data })
      });
      emit();
    },

    pushSubagentEvent(callId, ev) {
      if (!callId || !ev) return;
      const id = String(callId);
      const prev = snap.subagentEvents[id] || [];
      snap = Object.freeze({
        ...snap,
        subagentEvents: Object.freeze({ ...snap.subagentEvents, [id]: Object.freeze([...prev, ev]) })
      });
      emit();
    }
  };
}
