// The extension views mounted in this tab (docks, sheets, renderers), so
// mouaif can reach them: a badge a view sets on its dock chip
// (mouaif/chat.badge), a sheet a view opens (mouaif/chat.open_sheet), and
// host events (turn.start, turn.end, tool.after) forwarded to the views of
// the extension that declared them (docs/features/extensions.md).
//
// entry: { projectDir, chatId, extensionId, surfaceId, setBadge?,
//          bridge() -> live event target | null, open?() }
import { fetchJson } from '../../api.js';

export const COMPOSER_INSERT = 'mouaif:composer-insert';
// A chat's artifacts changed: mounted apps check their data, and the @ list refreshes.
export const ARTIFACTS_CHANGED = 'mouaif:artifacts-changed';
// A view changed the model context of a chat (AppContextBar.jsx reloads).
export const APP_CONTEXT_CHANGED = 'mouaif:app-context-changed';

// Badges views put on saved messages (mouaif/message.annotate), in memory for
// this tab: "<projectDir>\n<chatId>" -> Map(seq -> Map("<ext>/<surface>" -> note)).
export const ANNOTATIONS_CHANGED = 'mouaif:annotations-changed';
const annotations = new Map();

export function annotationsFor(projectDir, chatId, seq) {
  const chat = annotations.get(projectDir + '\n' + chatId);
  const notes = chat && chat.get(seq);
  return notes ? [...notes.values()] : [];
}

function annotate(where, action) {
  const key = where.projectDir + '\n' + where.chatId;
  const owner = where.extensionId + '/' + (action.surfaceId || '');
  let chat = annotations.get(key);
  if (!chat) { chat = new Map(); annotations.set(key, chat); }
  const touched = [];
  if (action.clearAll) {
    for (const [seq, notes] of chat) if (notes.delete(owner)) touched.push(seq);
  } else {
    let notes = chat.get(action.messageSeq);
    if (!notes) { notes = new Map(); chat.set(action.messageSeq, notes); }
    if (action.text) notes.set(owner, { owner, extensionId: where.extensionId, text: action.text, tone: action.tone || 'info', title: action.title || '' });
    else notes.delete(owner);
    touched.push(action.messageSeq);
  }
  window.dispatchEvent(new CustomEvent(ANNOTATIONS_CHANGED, { detail: { projectDir: where.projectDir, chatId: where.chatId, seqs: touched } }));
}

const entries = new Set();
const sheetOpeners = new Set();

export function registerSurface(entry) { entries.add(entry); }
export function unregisterSurface(entry) { entries.delete(entry); }

export function surfacesOf(projectDir, chatId, extensionId) {
  const out = [];
  for (const e of entries) {
    if (e.projectDir !== projectDir) continue;
    // A chat-bound view must only ever match that exact chat. A project
    // surface has no chat and must not receive chat events or actions from
    // an arbitrary chat in the same project.
    if ((e.chatId || null) !== (chatId || null)) continue;
    if (extensionId && e.extensionId !== extensionId) continue;
    out.push(e);
  }
  return out;
}

// setDockBadge(projectDir, chatId, extensionId, badge) — every dock of that extension in that chat.
export function setDockBadge(projectDir, chatId, extensionId, badge) {
  for (const e of surfacesOf(projectDir, chatId, extensionId)) if (e.setBadge) e.setBadge(badge);
}

// Chat.jsx registers how to open a sheet: opener({ extensionId, surfaceId }) -> boolean.
export function registerSheetOpener(fn) { sheetOpeners.add(fn); return () => sheetOpeners.delete(fn); }
export function openExtensionSheet(target) {
  for (const fn of sheetOpeners) if (fn(target)) return true;
  return false;
}

// performHostAction(action, { projectDir, chatId, extensionId }) — what a
// mouaif/* host tool asked the page to do, after the server checked the
// extension's permission (src/extension-host-tools.js).
export const EXTENSION_NOTICE = 'mouaif-extension-notice';
let nextDialog = 0;

export function performHostAction(action, where) {
  if (!action || !where) return;
  if (action.type === 'ui.notify') {
    window.dispatchEvent(new CustomEvent(EXTENSION_NOTICE, { detail: { extensionId: where.extensionId, text: action.text } }));
  } else if (action.type === 'ui.dialog') {
    if (document.visibilityState !== 'visible' || Date.now() < nextDialog) return { shown: false, confirmed: false };
    const confirmed = window.confirm('Extension: ' + where.extensionId + '\n\n' + action.text);
    nextDialog = Date.now() + 3000;
    return { shown: true, confirmed };
  } else if (action.type === 'composer.insert') {
    window.dispatchEvent(new CustomEvent(COMPOSER_INSERT, { detail: { projectDir: where.projectDir, chatId: where.chatId, text: action.text } }));
  } else if (action.type === 'badge') {
    setDockBadge(where.projectDir, where.chatId, where.extensionId, action.text ? { text: action.text, tone: action.tone } : null);
  } else if (action.type === 'annotate' && where.chatId) {
    annotate(where, action);
  } else if (action.type === 'open_sheet' && where.chatId) {
    // A project-card view has no chat and must not open a sheet inside an
    // unrelated active chat.
    openExtensionSheet({ extensionId: action.extensionId, surfaceId: action.surfaceId });
  }
}

// Events travel directly to the iframe, not through /host. Check the actual
// mount before each delivery, including between lease polls, and use only
// its grant (the list shown when the sheet opened may already be stale).
export function eventTarget(bridge, mount) {
  if (!bridge || !mount?.surface) return null;
  let pending = Promise.resolve();
  return {
    events: mount.surface.events,
    permissions: mount.surface.permissions,
    sendHostEvent(data) {
      pending = pending.then(async () => {
        const check = await fetchJson('/api/mcp/apps/' + mount.id + '/status', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        if (check.status === 200 && check.body?.ok) await bridge.sendHostEvent(data);
      }).catch(() => {});
      return pending;
    }
  };
}

// forwardHostEvent(projectDir, chatId, event, payload) — a chat event to every
// live view whose surface declared it, as a tool-result notification carrying
// { mouaif: { type: 'event', event, payload } }. Views not mounted get nothing.
export function forwardHostEvent(projectDir, chatId, event, payload) {
  let sent = 0;
  for (const e of surfacesOf(projectDir, chatId)) {
    const target = e.bridge?.();
    if (!target?.events?.includes(event)) continue;
    // Arguments, results and answers only for views that may read the chat.
    const data = Object.assign({}, payload || {});
    delete data.event;
    if (!target.permissions?.includes('chat.read')) { delete data.result; delete data.args; delete data.text; }
    target.sendHostEvent({ mouaif: { type: 'event', event, payload: data } });
    sent++;
  }
  return sent;
}
