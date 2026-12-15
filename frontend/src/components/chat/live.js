// mouaif web — Per-chat live replay subscription
//
// While a chat is running, the server keeps a per-chat live stream
// (GET /api/chats/:id/live, src/live-chat.js) that replays the
// buffered transient tool events — shell_output, subagent_event,
// progress_update, authorization_required, and ask_user_required —
// and fans out new ones until the run ends. This
// module opens/dispatches that stream and routes each transient event
// into the same handlers the live SSE uses, so:
//
//   - a second tab following the same running chat renders shell
//     output and subagent activity in real time (previously only the
//     settled transcript arrived, with tool cards stuck on
//     "Running…"), and
//   - a returning page that lost or never had the primary SSE socket
//     still shows live content for a chat that is still running.
//
// The stream is deduped by (projectDir, chatId): two followers never
// open two sockets for the same chat. It closes itself on `run_end`
// (which also tells the caller the run finished).

import { forwardHostEvent } from './extensionEvents.js';
import { parseSSEFrame } from '../../api.js';
import { authorizationCard, askUserCard } from './cards.js';
import {
  handleShellOutputEvent,
  handleShellReviewEvent,
  handleSubagentStreamEvent,
  updateProgressCard,
  appendDeltaToLive,
  appendReasoningToLive,
  finalizeLiveSegment,
  restoreLiveSegment,
  clearLiveSegment,
  clearLiveImages
} from './transcript.js';
import { mountOverlayCard, removeOverlayCardByCallId, removeOverlayCards } from './overlay.js';
import { setChatStatus, renderUsageMeta, updateUsageSummary } from './usage.js';
import { createCounter } from '../../usage.js';
import { agentNetworkEvent, agentNetworkTurnEnded } from './agentNetworkState.js';

const liveByChat = new Map();

function setLiveRunState(state, key, patch) {
const prev = state.liveRun && state.liveRun.key === key
? state.liveRun
: { key, active: false, connected: false, ended: false, failed: false };
state.liveRun = Object.assign({}, prev, patch || {}, { key });
}

// subscribeLive(state, refs)
//
// Open a per-chat live stream for the current chat if it's running and
// no subscription exists yet. Each transient event is dispatched to the
// matching chat/stream handler. Returns true once a subscription is
// active for this chat (either just opened or already present).
export function subscribeLive(state, refs) {
  const { projectDir, chatId } = state.props;
  if (!projectDir || !chatId || (refs.transcript && !refs.transcript.current)) return false;
  const key = projectDir + '::' + chatId;
  const previous = liveByChat.get(key);
  if (previous?.state === state) return true;
  // Reopening a chat remounts its view. Never reuse another view's reader:
  // its callbacks still point to the old transcript and live tail store.
  if (previous) closeLive(previous.state, projectDir, chatId);

  let active = true;
  const ctl = new AbortController();
  const entry = { abort: ctl, state };
  liveByChat.set(key, entry); // reserve early so concurrent ticks don't double-open
  const ownsSubscription = () => active && !ctl.signal.aborted && liveByChat.get(key) === entry;
  setLiveRunState(state, key, { active: true, connected: false, ended: false, failed: false });
  const fromLiveSeq = Number.isFinite(state.nextLiveSeq) ? state.nextLiveSeq : 0;

  fetch('/api/chats/' + encodeURIComponent(chatId) + '/live?projectDir=' + encodeURIComponent(projectDir)
    + '&fromLiveSeq=' + fromLiveSeq + '&runId=' + encodeURIComponent(state.liveRunId || ''), {
    signal: ctl.signal
  }).then((resp) => {
    if (!ownsSubscription()) return null;
    if (!resp.ok || !resp.body) {
      setLiveRunState(state, key, { active: false, connected: false, ended: false, failed: true });
      return null;
    }
    setLiveRunState(state, key, { active: true, connected: true, failed: false });
    return resp.body.getReader();
  }).then(async function consume(reader) {
    if (!reader) return;
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    try {
      for (;;) {
        if (!ownsSubscription()) return;
        const { value, done } = await reader.read();
        if (done || !ownsSubscription()) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const ev = parseSSEFrame(frame); if (!ev) continue;
          if (ev.eventName === 'run_end') {
            handleLiveRunEnd(ev, refs, state, key);
            return; // run finished — close
          }
          dispatchLiveEvent(ev, refs, state, key);
        }
      }
    } catch { /* socket closed / aborted */ }
    finally {
      try { reader.releaseLock(); } catch { /* already released */ }
      try { ctl.abort(); } catch { /* already closed */ }
    }
  }).catch(() => {
    if (ownsSubscription()) setLiveRunState(state, key, { active: false, connected: false, failed: true });
  }).finally(() => {
    active = false;
    // A replacement may already own this chat after a quick return.
    if (liveByChat.get(key) === entry) {
      liveByChat.delete(key);
      const current = state.liveRun;
      if (current && current.key === key && !current.ended) {
        setLiveRunState(state, key, { active: false, connected: false, failed: true });
        state._onLiveDrop?.();
      }
    }
  });

  return true;
}

// ---- Follower info line ---------------------------------------------
//
// The owner's stream draws model, context, output and tok/s under the bubble
// it is streaming (stream.js repaintLiveRate). A follower draws the same line
// from what the live stream gives it: the round's usage (`live_usage`, and
// the snapshot on `live_segment`) and its own tok/s estimate over the deltas
// it has seen. Marked provisional so the saved row's numbers replace it
// (transcript.js fillRowMeta).

function followerCounter(state) {
  if (!state._followCounter) state._followCounter = createCounter();
  return state._followCounter;
}

function resetFollowerMeta(state) {
  state._followUsage = null;
  state._followPaintAt = 0;
  if (state._followCounter) state._followCounter.reset();
}

// The running turn's subagent cost, for a follower's head Total. The owner's
// stream folds its `usage_update` frames into the same pill (stream.js
// liveUsageInfo); a follower gets the turn's whole figure as `live_cost`. It
// is registered as the chat's live usage getter so a sync or rebuild of the
// head keeps it, and dropped at run_end, where the saved final row (whose cost
// includes it) arrives with the sync.
function setFollowerCost(refs, state, key, delegated) {
  const total = Number(delegated);
  if (!Number.isFinite(total) || total <= 0) return;
  state._followCost = total;
  if (!state._followCostInfo) {
    state._followCostInfo = () => (isCurrentChat(state, key) && state._followCost > 0
      ? { liveCost: { known: true, total: state._followCost, currency: 'USD' } }
      : null);
  }
  // The owner's own stream, while it runs, already counts these deltas.
  if (!state._liveUsageInfo || state._liveUsageInfo === state._followCostInfo) {
    state._liveUsageInfo = state._followCostInfo;
    updateUsageSummary(state, null, refs);
  }
}

function clearFollowerCost(state) {
  state._followCost = 0;
  if (state._followCostInfo && state._liveUsageInfo === state._followCostInfo) state._liveUsageInfo = null;
}

function paintFollowerMeta(refs, state, throttled) {
  if (throttled) {
    // Same cadence as the owner: a repaint per token strobes on a phone.
    const now = Date.now();
    if (now - (state._followPaintAt || 0) <= 120) return;
    state._followPaintAt = now;
  }
  const el = refs.transcript && refs.transcript.current;
  const live = el ? el.querySelector('[data-live="1"]') : null;
  const meta = live && live._meta;
  if (!meta) return;
  const u = state._followUsage || {};
  const usage = {};
  for (const k of ['promptTokens', 'completionTokens', 'cacheReadTokens', 'cacheCreationTokens']) {
    if (typeof u[k] === 'number' && u[k] > 0) usage[k] = u[k];
  }
  const modelId = (typeof u.modelId === 'string' && u.modelId) || (state.chat && state.chat.modelId) || '';
  const liveRate = followerCounter(state).rate();
  if (!modelId && !Object.keys(usage).length && liveRate == null) return;
  renderUsageMeta(meta, { modelId, usage, liveRate }, state);
  meta._provisional = true;
}

// closeLive(state, projectDir, chatId)
//
// Drop a live subscription (call on chat switch / unmount so a
// backgrounded or closed tab doesn't hold a socket for a chat the user
// left). No-op when this client doesn't own a subscription for it.
//
// Callers MUST pass the projectDir/chatId captured by their own effect
// closure. `state` is a stable ref object whose `props` field is
// reassigned during every render, so on a chat switch it already points
// at the chat the user moved TO by the time the cleanup runs — resolving
// the key from it would always miss and leak the previous chat's socket.
export function closeLive(state, projectDir, chatId) {
  const dir = projectDir || (state.props && state.props.projectDir);
  const id = chatId || (state.props && state.props.chatId);
  if (!dir || !id) return false;
  const key = dir + '::' + id;
  const entry = liveByChat.get(key);
  if (!entry || entry.state !== state) return false;
  liveByChat.delete(key);
  setLiveRunState(state, key, { active: false, connected: false });
  if (entry.abort) entry.abort.abort();
  // Never carry one chat's round usage into the next subscription; a
  // resubscribe to the same run gets it back with `live_segment`.
  resetFollowerMeta(state);
  clearFollowerCost(state);
  return true;
}

// isCurrentChat(state, key) -> boolean
//
// Whether a subscription key still belongs to the chat mounted right now.
// A socket for a chat the user has left keeps draining until its abort is
// observed, and must not paint into the transcript that replaced it.
function isCurrentChat(state, key) {
  const { projectDir, chatId } = state.props || {};
  if (!projectDir || !chatId) return false;
  return !key || key === projectDir + '::' + chatId;
}

// dispatchLiveEvent(ev, refs, state)
//
// Route a transient live event into the same handlers the owner SSE stream
// uses. shell_output and subagent_event mutate existing tool cards;
// progress_update creates/updates a progress card; authorization prompts
// mount the same overlay cards as the owner stream so returning to a chat
// shows the approval UI immediately instead of waiting for /pending.
function dispatchLiveEvent(ev, refs, state, key) {
  if (!refs.transcript || !refs.transcript.current) return;
  // The subscription belongs to a chat the user may have left; its socket
  // can still deliver a frame or two before the abort is observed.
  if (!isCurrentChat(state, key)) return;
  let data = null;
  try { data = JSON.parse(ev.data || 'null'); } catch { return; }
  if (!data || typeof data !== 'object') return;
  // A chat event for extension views (not buffered, no liveSeq).
  if (ev.eventName === 'host_event') {
    if (typeof data.event === 'string') forwardHostEvent(state.props.projectDir, state.props.chatId, data.event, data);
    return;
  }
  if (ev.eventName === 'live_subscribed') {
    if (typeof data.runId === 'string' && data.runId !== state.liveRunId) {
      state.liveRunId = data.runId;
      state.liveDropCount = 0;
      state.nextLiveSeq = 0;
      state.runSettled = false;
      clearLiveSegment(refs, state);
      resetFollowerMeta(state);
      clearFollowerCost(state);
    } else {
      // Same run, (re)subscribed: drop any bubble left from before the
      // socket dropped. If its segment ended in the gap it is already a saved
      // row; if not, the `live_segment` that follows redraws it.
      clearLiveSegment(refs, state, true);
    }
    return;
  }
  // Replayed snapshots and handshakes must not reset the retry budget.
  if (ev.eventName === 'message' || ev.eventName === 'reasoning') state.liveDropCount = 0;
  const liveSeq = typeof data.liveSeq === 'number' ? data.liveSeq : null;
  if (liveSeq != null) {
    if (liveSeq < (state.nextLiveSeq || 0)) return;
    state.nextLiveSeq = liveSeq + 1;
  }
  const { projectDir, chatId } = state.props;
  // Assistant text deltas. Not buffered server-side (a turn emits one per
  // token), so these carry no liveSeq and never advance the replay cursor —
  // the cursor must stay comparable with the buffered events it gates.
  if (ev.eventName === 'message' && typeof data.delta === 'string') {
    appendDeltaToLive(data.delta, refs, state);
    followerCounter(state).add(data.delta);
    paintFollowerMeta(refs, state, true);
    return;
  }
  if (ev.eventName === 'reasoning' && typeof data.delta === 'string') {
    appendReasoningToLive(data.delta, refs, state);
    followerCounter(state).add(data.delta);
    paintFollowerMeta(refs, state, true);
    return;
  }
  // The round's usage so far (src/live-chat.js setUsage); older servers
  // send none, and the line then shows the model and tok/s only.
  if (ev.eventName === 'live_cost') {
    setFollowerCost(refs, state, key, data.delegated);
    return;
  }
  if (ev.eventName === 'live_usage') {
    state._followUsage = data;
    paintFollowerMeta(refs, state, false);
    return;
  }
  // Segment boundary: the row was just persisted. Mark the follower's bubble
  // final and adopt the seq the row was written with, so the message sync can
  // reconcile onto this node instead of drawing a second bubble. `seq` is
  // absent when the segment produced no text (nothing was persisted).
  if (ev.eventName === 'assistant_turn_end') {
    finalizeLiveSegment(refs, state, data && data.seq, data && data.clientId);
    // The next segment is a new round: fresh usage, fresh tok/s window.
    resetFollowerMeta(state);
    return;
  }
  // The in-progress segment, sent once to a follower that joined mid-turn
  // (see src/live-chat.js addSubscriber). Paints the text produced before the
  // subscription; the deltas that follow append to it.
  if (ev.eventName === 'live_segment') {
    if (data.usage && typeof data.usage === 'object') state._followUsage = data.usage;
    restoreLiveSegment(data, refs, state);
    paintFollowerMeta(refs, state, false);
    return;
  }
  if (ev.eventName === 'shell_output') {
    handleShellOutputEvent(data, refs);
    return;
  }
  // A shell review is buffered server-side with the approval prompt it
  // belongs to (src/live-chat.js), so a follower that joins late — or a page
  // that reconnects while the card is open — still gets the verdict.
  if (ev.eventName === 'shell_review') {
    handleShellReviewEvent(data, refs);
    return;
  }
  if (ev.eventName === 'subagent_event') {
    handleSubagentStreamEvent({ eventName: data.kind || 'message' }, Object.assign({ parentCallId: data.parentCallId }, data.data || {}), refs);
    agentNetworkEvent(state, data.parentCallId, data.kind || 'message', data.data);
    return;
  }
  if (ev.eventName === 'progress_update') {
    updateProgressCard(refs, data);
    setLiveStatus(refs, data);
    return;
  }
  if (ev.eventName === 'authorization_resolved') {
    removeOverlayCardByCallId(refs, data.callId);
    return;
  }
  if (ev.eventName === 'authorization_required') {
    mountOverlayCard(refs, data.callId, () => authorizationCard(data, projectDir, chatId, refs, null, state));
    setChatStatus(refs, 'authorization required', 'busy');
    return;
  }
  if (ev.eventName === 'ask_user_required') {
    mountOverlayCard(refs, data.callId, () => askUserCard(data, projectDir, chatId, refs, (txt, st) => setChatStatus(refs, txt, st)));
    setChatStatus(refs, 'answer required', 'busy');
  }
}

function handleLiveRunEnd(ev, refs, state, key) {
  // A run that ended for a chat the user already left must not repaint the
  // chat mounted now — `removeOverlayCards` in particular would wipe a
  // pending authorization card belonging to the new chat.
  if (!isCurrentChat(state, key)) return;
  let data = null;
  try { data = JSON.parse(ev.data || 'null'); } catch { data = null; }
  if (data && typeof data.nextLiveSeq === 'number' && data.nextLiveSeq > (state.nextLiveSeq || 0)) state.nextLiveSeq = data.nextLiveSeq;
  setLiveRunState(state, key, { active: false, connected: false, ended: true, failed: false });
  removeOverlayCards(refs);
  state.watchingRun = false;
  state.watchingStableTicks = 0;
  state.runSettled = true;
  agentNetworkTurnEnded(state);
  if (typeof state._setRunningVisible === 'function') state._setRunningVisible(false);
  // The run's outcome (src/live-chat.js finishLiveChat); older servers send
  // none, which reads as done.
  const outcome = data && typeof data.outcome === 'string' ? data.outcome : 'done';
  if (outcome === 'error') setChatStatus(refs, 'error', 'error');
  else if (outcome === 'stopped') setChatStatus(refs, 'stopped', 'success');
  else setChatStatus(refs, 'done', 'success');
  // Drop a live bubble that never got its `assistant_turn_end` (the run died
  // mid-segment). The final persisted row arrives with the sync kicked below, so
  // leaving the un-finalized node would show the turn twice.
  clearLiveSegment(refs, state);
  resetFollowerMeta(state);
  clearFollowerCost(state);
  // Images the owner stream drew before a handoff; the saved row has them.
  clearLiveImages(refs);
  // Resume the older-history drain. It deliberately bails while a run is
  // in flight (the tail is being written), and nothing restarted it
  // afterwards — so history only appeared when the user scrolled to the top.
  if (typeof state._drainOlderMessages === 'function') state._drainOlderMessages();
  // Sync the final persisted message so the transcript paints the
  // completed turn now (the `chat_run` notice may still be on its way).
  if (typeof state._kickSync === 'function') state._kickSync();
}

// setLiveStatus(refs, data)
//
// Mirror the live SSE stream's busy-status update for progress so a
// returning page shows the running percentage in the status bar too.
function setLiveStatus(refs, data) {
  if (!refs.status || !refs.status.current) return;
  const pct = data.current != null && data.total != null
    ? Math.round((Number(data.current) / Math.max(1, Number(data.total))) * 100) + '%'
    : (data.status || 'running');
  refs.status.current.textContent = (data.title || 'Progress') + ' ' + pct;
}