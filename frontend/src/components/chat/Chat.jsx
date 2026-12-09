// mouaif web — Chat view (the main Preact component)
//
// Thin wrapper around useChatState. The heavy lifting — DOM
// construction, SSE handling, model picker, transcript rendering,
// tool cards, etc. — lives in the sibling chat/*.js modules. This
// file's only job is to wire props, return the JSX, and forward
// the action callbacks to the right elements.
import { h } from 'preact';
import { useRef, useEffect, useMemo, useState } from 'preact/hooks';
import { useChatState } from './useChatState.js';
import { setThinkingCustomOpen, commitThinkingCustom, thinkingCustomOpen, syncThinkingSelect, saveRunSettings } from './thinking.js';
import {
  mountAtMention,
  refreshAtMentionItems,
  getAtMentionItems,
  subscribeAtMentionItems,
  resolveMentionedFiles,
  removeMentionedFileFromText,
  formatMentionFileMeta,
  mentionsTerminal,
  removeTerminalMention
} from './atMention.js';
import { FileToolbar } from './FileToolbar.jsx';
import { ToolPopup } from './ToolPopup.jsx';
import { ModelPickerField } from '../ModelPickerField.jsx';
import { WebpreviewDock } from './WebpreviewDock.jsx';
import { AgentNetworkDock } from './AgentNetworkDock.jsx';
import { SubagentRetryDock } from './SubagentRetryDock.jsx';
import { RunDock } from './RunDock.jsx';
import { WebhookDock } from './WebhookDock.jsx';
import { HooksDock } from './HooksDock.jsx';
import { ProjectHooksBar } from './ProjectHooksBar.jsx';
import { ExtensionDocks, useExtensionSurfaces, PuzzleIcon } from './ExtensionDocks.jsx';
import { ExtensionSheet } from './ExtensionSheet.jsx';
import { registerSheetOpener, COMPOSER_INSERT, ARTIFACTS_CHANGED } from './extensionEvents.js';
import { setToolRenderers, setMessageActions } from './extensionRenderer.js';
import { AppContextBar } from './AppContextBar.jsx';
import { subscribeChanges } from '../../liveEvents.js';
import { PreviewUrlPrompt } from './PreviewUrlPrompt.jsx';
import { authorizationCard } from './cards.js';
import { useLazySheet } from '../../hooks/useLazySheet.js';
import { LazySheetError } from './LazySheetError.jsx';
import { fetchJson, requestWebpreview, setStatus } from '../../api.js';
import { formatCost } from '../../usage.js';
import { subscribe as subscribeWebPreview, clearActive as clearWebPreview, getActivePayload, publish as publishWebPreview, requestReload as reloadWebPreview, readAutoRefresh, writeAutoRefresh } from './webpreviewState.js';
import { isLivePayload } from './webpreviewFrame.js';
import { teardownImageLightbox } from './toolRender.js';
import { saveComposerDraftNow } from './composer.js';
import { updateUsageSummary } from './usage.js';
import { updateMetaLine } from './meta.js';
import { attributedCostAfter } from './costSummary.js';
import { MicButton } from './MicButton.jsx';
import { ChatLiveBar } from './ChatLiveBar.jsx';
import { HeaderEditPanel, useHeaderLongPress, useHeaderWysiwygDrag } from './HeaderEditPanel.jsx';
import { loadHeaderLayout, saveHeaderLayout, resetHeaderLayout, elementVariant, elementVariantLabel, nextElementVariant, moveHeaderElement, HEADER_ELEMENT_MAP } from './headerLayout.js';
import {
annotatedAttachment,
annotationReset,
annotationTextInsertion,
originalImageDataUrl,
removeAnnotationText,
shiftAnnotationStarts,
toPublicImageAttachments
} from './annotation.js';

export function ChatView(props) {
  const s = useChatState(props);
  const {
  refs,
  imageAttachments, composerText, fileEditorOpen, runningVisible, authStamp, toolDataStamp,
  mcpStartBusy, fileOrb, composerTools,
chatSwitcherOpen, chatSwitcherList, chatSwitcherLoading, customActions,
setFileEditorOpen,
    setImageAttachments,
    setComposerText,
    setChatSwitcherOpen,
    picker,
    send, onPickerPick, onPickerTogglePin, onPickerOpen, onRefreshAllProviders, onPickerOpenChange,
    onComposerKey, onComposerInput, onComposerPaste, onImagePickerChange,
    onRemoveImage, jumpToSeq, jumpToToolCard, onJumpToBottom, onJumpToTop, onJumpToPrevMessage, onJumpToNextMessage, onCancelRunning, onBack,
onToggleChatSwitcher, onChatSwitcherScroll, onSwitchChat, runCustomAction, refreshCustomActions, updateChat
} = s;

  const { projectDir, chatId } = props;
  const [headerLayout, setHeaderLayout] = useState(loadHeaderLayout);
  const [headerEditOpen, setHeaderEditOpen] = useState(false);
  // Bumped after a header element writes to the chat record, so the slots that
  // read `state.chat` (the trace switch) re-render from the fresh
  // value without waiting for an unrelated state change.
  const [chatHeadStamp, setChatHeadStamp] = useState(0);
  const headerRef = useRef(null);
  const headerTrayRef = useRef(null);
  const onChangeHeaderLayout = (next) => setHeaderLayout(saveHeaderLayout(next));
  const onResetHeaderLayout = () => setHeaderLayout(resetHeaderLayout());
  const onCycleHeaderVariant = useMemo(() => (id) => {
    setHeaderLayout(saveHeaderLayout(nextElementVariant(headerLayout, id)));
  }, [headerLayout]);
  // Add a tray element with one tap (the tray's ＋ button), into the row it
  // prefers rather than the row it happened to be dragged from.
  const onAddHeaderElement = useMemo(() => (id) => {
    const meta = HEADER_ELEMENT_MAP[id];
    const zone = meta && meta.defaultRow === 'model' ? 'model' : 'top';
    setHeaderLayout(saveHeaderLayout(moveHeaderElement(headerLayout, id, zone)));
  }, [headerLayout]);

  const activeChatTitle = (s.state.chat && s.state.chat.title) || '';

  // A header element wrote to the chat record (trace switch): re-apply the
  // imperative slots that mirror it, now that `state.chat` holds the saved
  // value. Declared before the layout effect below so it runs first.
  useEffect(() => {
    if (!chatHeadStamp) return;
    updateMetaLine(refs, s.state);
    updateUsageSummary(s.state, null, refs);
  }, [chatHeadStamp]);

  // Re-sync imperatively populated header DOM nodes (title, meta, usage,
  // thinking select, maxOutputTokens) whenever header slots move or edit mode toggles.
  useEffect(() => {
    if (refs.chatName.current && activeChatTitle) {
      refs.chatName.current.textContent = activeChatTitle;
    }
    updateMetaLine(refs, s.state);
    updateUsageSummary(s.state, null, refs);
    syncThinkingSelect(refs, s.state);
    if (refs.maxOutputTokens && refs.maxOutputTokens.current) {
      refs.maxOutputTokens.current.value = (s.state.chat && s.state.chat.maxOutputTokens) || '';
    }
  }, [headerLayout, headerEditOpen, chatId, activeChatTitle]);
  const headerLongPress = useHeaderLongPress({
    enabled: !headerEditOpen,
    onTrigger: () => setHeaderEditOpen(true),
  });
  const headerDrag = useHeaderWysiwygDrag({
    active: headerEditOpen,
    layout: headerLayout,
    headerRef,
    trayRef: headerTrayRef,
    onChange: onChangeHeaderLayout,
  });
  // Detect whether the chat's active model supports realtime Live mode.
  const activePickerModel = (picker && Array.isArray(picker.models) && picker.modelId)
    ? picker.models.find((m) => m && m.id === picker.modelId && (!picker.providerId || m.provider === picker.providerId))
    : null;
  const activeIsLive = !!(activePickerModel && activePickerModel.live);
  const activeIsLiveOnly = !!(activePickerModel && activePickerModel.liveOnly);
  const onLiveStatus = (text) => {
    if (refs.status && refs.status.current) refs.status.current.textContent = text || '';
  };
// dictationCostRef — the running total of dictation runs attributed to this
// chat since the last authoritative cost snapshot, keyed by *which* snapshot it
// was accumulated against. A transcription is billed work that writes no
// message row (it lands in the composer draft), so the server adds it to the
// persisted chat and project totals and this ref keeps the header Total honest
// between that write and the next snapshot. The key is the snapshot object
// itself: a rebase (tail sync or reload) installs a fresh object that already
// covers every attributed run, so the accumulator starts from zero again
// instead of adding the earlier runs a second time.
const dictationCostRef = useRef(null);
// The file editor is a lazily loaded chunk too, on the same rule as the other
// sheets (hooks/useLazySheet.js): a rejected import is a state the sheet
// renders, not a sheet that never appears.
const fileEditor = useLazySheet('FileEditorView', () => import('../FileEditor.jsx'));
const FileEditor = fileEditor.View;
const [fileEditorInitialPath, setFileEditorInitialPath] = useState('');
const [atMentionItems, setAtMentionItems] = useState(() => getAtMentionItems());
const [screenCaptureOpen, setScreenCaptureOpen] = useState(false);
// The chat's artifacts sheet: null when closed, otherwise the artifact to show ('' for the list).
const [artifactsTarget, setArtifactsTarget] = useState(null);
// Extension sheets (docs/features/extensions.md): listed in the file menu,
// one open at a time; a view can ask to open one of its own.
const extensionSheets = useExtensionSurfaces(projectDir, 'chat.sheet');
// Extension tool renderers, read by the transcript when a card builds its body.
const extensionRenderers = useExtensionSurfaces(projectDir, 'tool.renderer');
useEffect(() => { setToolRenderers(projectDir, extensionRenderers); }, [projectDir, extensionRenderers]);
// composer.action buttons (and their /commands), message.action entries under messages.
const composerActions = useExtensionSurfaces(projectDir, 'composer.action');
const messageActions = useExtensionSurfaces(projectDir, 'message.action');
useEffect(() => { setMessageActions(projectDir, messageActions); }, [projectDir, messageActions]);
const [openSheet, setOpenSheet] = useState(null);
useEffect(() => registerSheetOpener(({ extensionId, surfaceId, messageSeq }) => {
  const same = (s) => s.extensionId === extensionId && s.surfaceId === surfaceId;
  // A message action opens only with the message it was picked on.
  const found = Number.isSafeInteger(messageSeq)
    ? messageActions.find(same)
    : (extensionSheets.find(same) || composerActions.find(same));
  if (found) setOpenSheet(Number.isSafeInteger(messageSeq) ? Object.assign({}, found, { messageSeq }) : found);
  return !!found;
}), [extensionSheets, composerActions, messageActions]);
// `/command` alone in the composer opens that composer.action instead of sending.
const commandAction = (text) => {
  const m = /^\/([a-z][a-z0-9-]{0,30})\s*$/.exec(String(text || '').trim());
  return m ? composerActions.find((s) => s.command === m[1]) || null : null;
};
const commandContext = useRef(null);
commandContext.current = JSON.stringify([projectDir, chatId]);
const runCommandAction = async (action) => {
  const context = commandContext.current;
  const input = refs.promptInput.current;
  const draft = input?.value;
  try {
    const { status, body } = await fetchJson('/api/extensions/surfaces?' + new URLSearchParams({
      projectDir, slot: 'composer.action', command: action.command
    }));
    if (context !== commandContext.current || input !== refs.promptInput.current || input?.value !== draft) return;
    if (status !== 200) throw new Error('Extension command lookup failed');
    const current = body?.surfaces?.find((s) => s.extensionId === action.extensionId && s.surfaceId === action.surfaceId && s.scope === action.scope);
    if (!current) { setStatus(refs.status, 'This extension command is no longer available.', 'error'); return; }
    if (input) input.value = '';
    setComposerText('');
    setOpenSheet(current);
  } catch {
    if (context === commandContext.current) setStatus(refs.status, 'Could not resolve the extension command.', 'error');
  }
};
const sendOrCommand = () => {
  const action = commandAction(refs.promptInput.current ? refs.promptInput.current.value : composerText);
  if (action && !imageAttachments.length) { runCommandAction(action); return undefined; }
  return send();
};
const onComposerKeyOrCommand = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    const action = commandAction(e.currentTarget.value);
    if (action && !imageAttachments.length) { e.preventDefault(); runCommandAction(action); return; }
  }
  onComposerKey(e);
};
useEffect(() => { setOpenSheet(null); }, [projectDir, chatId]);
// mouaif/composer.insert from an extension view: text into the message box
// at the caret, never sent (extensionEvents.js performHostAction).
useEffect(() => {
  const onInsert = (e) => {
    const d = (e && e.detail) || {};
    if (d.projectDir !== projectDir || d.chatId !== chatId || typeof d.text !== 'string') return;
    const el = refs.promptInput.current;
    if (!el) return;
    const value = el.value || '';
    const at = document.activeElement === el && typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
    const before = value.slice(0, at);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const next = before + lead + d.text + value.slice(at);
    syncComposer(next);
    if (updateChat) saveComposerDraftNow(next, refs, updateChat).catch(() => {});
    try { el.focus({ preventScroll: true }); const caret = (before + lead + d.text).length; el.setSelectionRange(caret, caret); } catch { /* detached */ }
  };
  window.addEventListener(COMPOSER_INSERT, onInsert);
  return () => window.removeEventListener(COMPOSER_INSERT, onInsert);
}, [projectDir, chatId]);
// The capture panel, the artifacts sheet, the web-preview viewer and the image
// annotator only open on a tap, so each loads on first use instead of riding
// the chat view's entry bundle. They go through hooks/useLazySheet.js so a
// rejected chunk fetch is rendered as a retryable error rather than leaving an
// open sheet with nothing in it.
const screenCapture = useLazySheet('ScreenCapturePanel', () => import('./ScreenCapturePanel.jsx'));
const artifacts = useLazySheet('ArtifactsModal', () => import('./ArtifactsModal.jsx'));
const ScreenCapturePanel = screenCapture.View;
const ArtifactsModal = artifacts.View;
useEffect(() => { setArtifactsTarget(null); }, [projectDir, chatId]);
// Whatever changed an artifact, the @ list and the chips follow.
useEffect(() => {
  const onChanged = () => refreshAtMentionItems();
  window.addEventListener(ARTIFACTS_CHANGED, onChanged);
  return () => window.removeEventListener(ARTIFACTS_CHANGED, onChanged);
}, []);
const capturedImagesSaveRef = useRef(Promise.resolve());
useEffect(() => {
  setScreenCaptureOpen(false);
  setFileEditorInitialPath('');
}, [projectDir, chatId]);
useEffect(() => {
  setAtMentionItems(getAtMentionItems());
  return subscribeAtMentionItems((nextItems) => {
    setAtMentionItems(Array.isArray(nextItems) ? nextItems.slice() : []);
  });
}, [projectDir, chatId]);

function onCapturedImages(items) {
const additions = toPublicImageAttachments(items);
const save = capturedImagesSaveRef.current.then(async () => {
  if (s.state.props.projectDir !== projectDir || s.state.props.chatId !== chatId) return;
  // Publish the additions before awaiting the PATCH. The ref-backed state
  // getter is current at this synchronous point, and later image operations
  // use functional updates so they preserve these optimistic additions.
  const current = Array.isArray(s.state.imageAttachments) ? s.state.imageAttachments : [];
  const next = current.concat(additions);
  if (next.length > 8) throw new Error('A chat draft can contain at most 8 images.');
  setImageAttachments(next);
  try {
    // Persist only the confirmed, masked PNGs. updateChat serializes draft
    // writes, and the optimistic state keeps concurrent paste/import/remove
    // operations from constructing a payload without these additions.
    if (updateChat && await updateChat({ draftAttachments: toPublicImageAttachments(next) }) !== true) throw new Error('The chat draft could not be saved. Please retry.');
  } catch (error) {
    if (s.state.props.projectDir === projectDir && s.state.props.chatId === chatId) {
      setImageAttachments((latest) => (Array.isArray(latest) ? latest.filter((image) => !additions.includes(image)) : []));
    }
    throw error;
  }
  if (s.state.props.projectDir !== projectDir || s.state.props.chatId !== chatId) return;
  setStatus(refs.status, additions.length + ' screen images attached', 'success');
});
capturedImagesSaveRef.current = save.catch(() => {});
return save;
}
// dictationTailRef — the live region of the composer, as the last dictation
// write left it: where it started and what it said. A second write for the
// *same* take (each chunk of a live transcript, then the finished one) replaces
// that region instead of appending again, so dictating while talking edits one
// growing tail rather than stacking transcript on transcript.
//
// Only a run that was handed a `live` flag participates: every other caller
// appends and clears the ref, which is exactly the old behaviour.
const dictationTailRef = useRef(null);
// onTranscript(text, meta) — append an inserted transcript to the in-progress
// composer draft, and report the run in the chat's status row.
//
// The transcript is appended, not merged by word, and the caret is placed
// after it: dictation is an input method, so the user's existing text is
// theirs and the next thing they type continues the dictation. Surrounding
// text is separated by a single space, never a newline — a transcript dropped
// mid-sentence must not break the paragraph.
//
// `meta.cost` is the server's priced result for the run. It goes on the status
// line so the user sees what dictating just cost at the moment it happened; a
// priced run is also attributed to this chat by the server (see
// dictationCostRef below), which is where the header Total picks it up. An
// unpriced run (`known: false` — a per-minute model reports no tokens) says
// nothing extra rather than `$0.00` — which is why a live chunk, whose price
// nobody knows until the take ends, passes `null`.
function onTranscript(text, meta) {
  const el = refs.promptInput.current;
  if (!el) return;
  // A live chunk that recognised nothing changes nothing: rewriting the draft
  // around an empty transcript would delete the tail that is already there.
  if (meta && meta.live && !String(text || '').trim()) return;
  const value = el.value;
  const remembered = dictationTailRef.current;
  const tail = (remembered && remembered.text) ? remembered : null;
  // Where this write lands. For a live take the answer owns the region the
  // previous answer wrote — found at the recorded offset, or wherever it moved
  // to if the user typed in front of it. When it cannot be found at all (the
  // user edited the tail by hand, or selected and deleted it) the write falls
  // back to the caret and appends, which is the honest reading of "the text I
  // was given is no longer here".
  let at = null;
  if (tail) {
    if (value.slice(tail.start, tail.start + tail.text.length) === tail.text) at = tail.start;
    else {
      const found = value.indexOf(tail.text);
      if (found >= 0) at = found;
    }
  }
  const owned = at !== null && tail ? tail.text.length : 0;
  if (at === null) at = (typeof el.selectionStart === 'number' ? el.selectionStart : value.length);
  const before = value.slice(0, at);
  const after = value.slice(at + owned);
  // Separate the transcript from surrounding text with a single space, not a
  // newline: a dictation dropped mid-sentence should not break the paragraph.
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const tailSpace = after && !/^\s/.test(after) ? ' ' : '';
  const next = before + lead + text + tailSpace + after;
  // Remember the region this write owns while the run is live (a chunk), and
  // forget it for the finished hand-off.
  dictationTailRef.current = (meta && meta.live)
    ? { start: at, text: lead + text }
    : null;
  syncComposer(next);
  if (updateChat) {
    saveComposerDraftNow(next, refs, updateChat).catch(() => {});
  }
  // A priced, non-live run is attributed to this chat by the server (it wrote
  // the same number into the chat's persisted Total and the project total).
  // Fold it into the visible Total now, so the header agrees with the chat list
  // without waiting for a reload; the next cost snapshot rebases this away.
  const attributed = meta && !meta.live ? meta.cost : null;
  if (attributed && attributed.known && Number.isFinite(Number(attributed.total))) {
    const next = attributedCostAfter(dictationCostRef.current, s.state.costSnapshot, attributed.total);
    if (next) {
      dictationCostRef.current = next;
      s.state.attributedCost = next.total;
      updateUsageSummary(s.state, null, refs);
    }
  }
  const caret = (before + lead + text).length;
  try {
    el.focus({ preventScroll: true });
    el.setSelectionRange(caret, caret);
  } catch { /* a detached textarea cannot take a caret */ }
  // A live chunk is not a finished run: it must not claim a cost, and it must
  // not call the take "added" once per chunk while the user is still talking.
  // The button's own status row owns that narrative until the take settles.
  if (!meta || !meta.live) {
    // `setStatus` takes the ref, not the bag of them: passing `refs` made the
    // write a no-op (`ref.current` was undefined), which is why the chat's status
    // row never showed "dictation added" at all (docs/…/dictation.md promises it).
    setStatus(refs.status, 'dictation added' + dictationCostSuffix(meta), 'success');
  }
}

// dictationCostSuffix(meta) — " · $0.00012" when the run was priced, and
// nothing at all when it was not. The chat's status row is one short line under
// the composer, so an unpriced run must not spend it on `--`.
function dictationCostSuffix(meta) {
const cost = meta && meta.cost;
if (!cost || !cost.known || !isFinite(Number(cost.total))) return '';
return ' · ' + formatCost(cost.total);
}

// onMicStatus(message, state) — what the dictation button is doing, or why it
// stopped, written to the chat's own status row.
//
// The button cannot reach that row itself (`refs.status` belongs to this
// component) and its own report is a `title`, which no phone shows: a tap that
// found nothing configured recorded, stopped, and left the screen unchanged.
// Errors and progress now land here; the success hand-off keeps this row for
// itself (see onTranscript above), so the two never overwrite each other.
function onMicStatus(message, state) {
setStatus(refs.status, message, state);
}

// onMicProgress(message, state) — a live take's running total, written without
// moving the caret.
//
// The status element's text is set imperatively (`setStatus`), which Preact
// does not diff against, so a chunk's re-render leaves the note alone. That is
// the point: the draft write focuses the composer and puts the caret at the end
// of the transcript, and doing that twice per chunk (once for the draft, once
// for an unrelated node) is how a live take fights the user. The button's own
// tooltip is still updated, which is where the clock lives.
function onMicProgress(message, state) {
setStatus(refs.status, message, state);
}

// onDraftCraftAdded(result) — apply a Draft Craft hand-off to this chat's
// pending draft (text + image attachments). The status line is the chat's own,
// not the button's: the button reports what it did in its title.
function onDraftCraftAdded(result) {
if (!result || result.projectDir !== projectDir || result.chatId !== chatId || !result.chat) return;
const chat = result.chat;
if (refs.promptInput.current) {
refs.promptInput.current.value = chat.draft || '';
setComposerText(chat.draft || '');
if (refs._autoresize) refs._autoresize();
}
setImageAttachments(Array.isArray(chat.draftAttachments) ? chat.draftAttachments : []);
}
// Reusable image annotator for the composer: tapping an attached image
// chip opens the Draft Craft annotator, and the annotated image replaces
// that attachment in-place. `annotateTarget` is { index, attachment } or
// null. The original dataUrl is kept on the annotator so "Reset" can
// restore it from inside the popup.
const [annotateTarget, setAnnotateTarget] = useState(null);
function syncComposer(value) {
if (refs.promptInput.current) refs.promptInput.current.value = value;
setComposerText(value);
if (refs._autoresize) refs._autoresize();
}
function onAnnotated(payload) {
if (!annotateTarget || !payload || !payload.image) return;
const next = (Array.isArray(imageAttachments) ? imageAttachments.slice() : []);
const original = next[annotateTarget.index];
if (original) {
const annotationText = (typeof payload.text === 'string' ? payload.text : '').trim();
const previousAnnotation = annotationReset(original);
const currentText = refs.promptInput.current ? refs.promptInput.current.value : composerText;
const withoutPrevious = previousAnnotation
? removeAnnotationText(currentText, previousAnnotation.annotationText, previousAnnotation.annotationStart)
: currentText;
const insertion = annotationTextInsertion(withoutPrevious, annotationText);
const removedChars = currentText.length - withoutPrevious.length;
const shifted = previousAnnotation && removedChars
? shiftAnnotationStarts(next, previousAnnotation.annotationStart, -removedChars, annotateTarget.index)
: next;
shifted[annotateTarget.index] = annotatedAttachment(original, payload.image, annotationText, insertion.start);
const nextText = insertion.value;
setImageAttachments(shifted);
syncComposer(nextText);
if (updateChat) {
saveComposerDraftNow(nextText, refs, updateChat, {
draftAttachments: toPublicImageAttachments(shifted)
}).catch(() => {});
}
}
setAnnotateTarget(null);
}
function onAnnotatorReset() {
if (!annotateTarget) return;
const next = Array.isArray(imageAttachments) ? imageAttachments.slice() : [];
const reset = annotationReset(next[annotateTarget.index]);
if (!reset) return;
const currentText = refs.promptInput.current ? refs.promptInput.current.value : composerText;
const nextText = removeAnnotationText(currentText, reset.annotationText, reset.annotationStart);
const removedChars = currentText.length - nextText.length;
const shifted = removedChars
? shiftAnnotationStarts(next, reset.annotationStart, -removedChars, annotateTarget.index)
: next;
shifted[annotateTarget.index] = reset.attachment;
setImageAttachments(shifted);
syncComposer(nextText);
if (updateChat) {
saveComposerDraftNow(nextText, refs, updateChat, {
draftAttachments: toPublicImageAttachments(shifted)
}).catch(() => {});
}
}
const mentionedFiles = useMemo(
  () => resolveMentionedFiles(composerText, atMentionItems),
  [composerText, atMentionItems]
);
// `@terminal` (the @ list's Terminal row): a chip like a file's, so the user
// sees the agent will be pointed at their terminal (src/tools/cliSession.js).
const terminalMentioned = useMemo(() => mentionsTerminal(composerText), [composerText]);
function onRemoveTerminalMention() {
  const currentText = refs.promptInput.current ? refs.promptInput.current.value : composerText;
  const nextText = removeTerminalMention(currentText);
  syncComposer(nextText);
  if (updateChat) {
    saveComposerDraftNow(nextText, refs, updateChat).catch(() => {});
  }
  if (refs.promptInput.current) {
    try { refs.promptInput.current.focus(); } catch { /* ignore */ }
  }
}
function onRemoveMentionedFile(file) {
  const currentText = refs.promptInput.current ? refs.promptInput.current.value : composerText;
  const nextText = removeMentionedFileFromText(currentText, file, atMentionItems);
  syncComposer(nextText);
  if (updateChat) {
    saveComposerDraftNow(nextText, refs, updateChat).catch(() => {});
  }
  if (refs.promptInput.current) {
    try { refs.promptInput.current.focus(); } catch { /* ignore */ }
  }
}
function onOpenMentionedFile(file) {
  if (!file || !file.path) return;
  setFileEditorInitialPath(file.path);
  setFileEditorOpen(true);
}
// The latest webpreview capture lives in a fixed dock above the composer.
// The full-screen viewer is a separate local toggle so dismissing the viewer
// leaves the small user-facing preview available.
const [webPreviewPayload, setWebPreviewPayload] = useState(() => getActivePayload());
const [webPreviewOpen, setWebPreviewOpen] = useState(false);
// PreviewUrlPrompt — the "Preview" entry in the FileToolbar asks for a URL
// and runs a fresh web-preview capture directly (no model round-trip).
const [previewPromptOpen, setPreviewPromptOpen] = useState(false);
// Auto-refresh: when an agent turn ends, reload a Live preview in place or
// re-capture a screenshot at the same size, so the design change shows up
// without a tap (and without the agent having to call webpreview again).
const [webPreviewAuto, setWebPreviewAuto] = useState(readAutoRefresh);
const wasRunningRef = useRef(runningVisible);
useEffect(() => {
  const was = wasRunningRef.current;
  wasRunningRef.current = runningVisible;
  if (!was || runningVisible || !webPreviewAuto) return;
  const payload = getActivePayload();
  if (!payload || !payload.url) return;
  if (isLivePayload(payload)) { reloadWebPreview(); return; }
  silentRecapture(payload, { projectDir, chatId });
}, [runningVisible]);
// Prompt from inside the viewer: goes through the composer like a typed
// message, so /commands, drafts and the transcript behave the same.
// Resolves to '' when sent, or the reason it was not (shown in the bar,
// since the viewer covers the chat's status line).
async function onPreviewPrompt(text) {
  if (runningVisible) return 'The agent is still working.';
  syncComposer(text);
  await sendOrCommand();
  const left = refs.promptInput.current ? refs.promptInput.current.value : '';
  if (left.trim() !== text.trim()) return '';
  const status = refs.status && refs.status.current ? refs.status.current.textContent.trim() : '';
  return status || 'Not sent.';
}

  // The web-preview viewer and the image annotator only open on a tap, so
  // they load on first use instead of riding the chat view's entry bundle.
  // Both go through hooks/useLazySheet.js: a rejected chunk fetch is a status
  // the viewer renders, not a tap that silently does nothing.
  const webpreview = useLazySheet('WebpreviewModal', () => import('./WebpreviewModal.jsx'));
  const annotator = useLazySheet('DraftCraftAnnotator', () => import('../inspector/DraftCraftAnnotator.jsx'));
  const WebpreviewModal = webpreview.View;
  const DraftCraftAnnotator = annotator.View;
  useEffect(() => { if (webPreviewOpen && webPreviewPayload) webpreview.load(); }, [webPreviewOpen, webPreviewPayload]);
  useEffect(() => { if (annotateTarget) annotator.load(); }, [annotateTarget]);

  // The file editor opens on a tap, so its chunk is fetched then.
  useEffect(() => { if (fileEditorOpen) fileEditor.load(); }, [fileEditorOpen]);

// Subscribe to captures published by the imperative tool renderer. A new
// capture replaces the dock image but never opens the full viewer without a
// user tap. Clear it when switching chats so previews cannot leak across chats.
useEffect(() => {
const off = subscribeWebPreview((payload) => {
setWebPreviewPayload(payload || null);
if (!payload) setWebPreviewOpen(false);
});
setWebPreviewPayload(getActivePayload());
return () => { off(); };
}, []);
useEffect(() => {
clearWebPreview();
setWebPreviewPayload(null);
setWebPreviewOpen(false);
setPreviewPromptOpen(false);
}, [projectDir, chatId]);

  useEffect(() => {
    // The tool-card image viewer is mounted at the document root, outside this
    // component, so nothing else removes it. Leaving the chat with it open
    // would park a full-screen overlay over the next screen and leak its
    // keydown listener; drop it with the view.
    return () => { teardownImageLightbox(); };
  }, []);

  const atMentionRef = useRef(null);
  const atArgBarRef = useRef(null);
  useEffect(() => {
    // Mount the at-mention popup on the composer textarea
    if (!refs.promptInput.current || !atMentionRef.current) return;
    const cleanup = mountAtMention(
      refs.promptInput.current,
      atMentionRef.current,
      s.state,
      atArgBarRef.current
    );
    // Keep the items current without polling: opening the popup rescans
    // (atMention.js); otherwise refresh when a turn ends (it may have made
    // files), when extensions or hooks change, and when the page comes back
    // (docs/features/live-events.md). The context chips under the composer
    // read these items too.
    const projectDir = s.state.props && s.state.props.projectDir;
    const unsubscribe = projectDir
      ? subscribeChanges({ projectDir, project: ['extensions', 'hooks'], app: ['extensions'], runEnd: true, onChange: () => refreshAtMentionItems() })
      : () => {};
    return () => {
      cleanup();
      unsubscribe();
    };
  }, [refs.promptInput, refs.promptInput.current, s.state.props && s.state.props.projectDir, s.state.props && s.state.props.chatId]);

  // ---- Data for the addable header elements --------------------------------
  //
  // Trace switch: reflected from the chat record, written through the same
  // PATCH the settings page uses, then re-read so the pill and the meta line
  // agree with what the server stored.
  const chatRecord = s.state.chat || {};
  const traceOn = chatRecord.trace === true;
  const [traceBusy, setTraceBusy] = useState(false);
  const onToggleTrace = useMemo(() => () => {
    if (!chatId || traceBusy) return;
    setTraceBusy(true);
    updateChat({ trace: !traceOn })
      .then(() => setChatHeadStamp((v) => v + 1))
      .catch(() => {})
      .then(() => setTraceBusy(false));
  }, [chatId, traceBusy, traceOn, updateChat]);

  const headerSlots = {
    title: h('div', { key: 'title', class: 'chat-view__title-stack', 'data-switcher': '1' },
    h('button', {
      ref: refs.chatSwitcherTrigger,
      class: 'chat-view__chat-switcher-trigger',
      type: 'button',
      onClick: onToggleChatSwitcher,
      'aria-label': 'Switch chat',
      'aria-haspopup': 'true',
      'aria-expanded': String(chatSwitcherOpen)
    },
      h('div', { class: 'chat-view__chat-switcher-title' },
      h('div', { ref: refs.chatName, class: 'chat-view__name' }),
      h('div', { ref: refs.chatMeta, class: 'chat-view__meta' })
      ),
      h('span', { class: 'chat-view__chat-switcher-caret', 'aria-hidden': 'true' }, '▾')
    ),
    h('div', {
      ref: refs.chatSwitcherPop,
      class: 'chat-view__chat-switcher-pop',
      hidden: !chatSwitcherOpen,
      role: 'listbox',
      'aria-label': 'Switch to a chat',
      onScroll: onChatSwitcherScroll,
    },
      chatSwitcherList.map((c) =>
      h('button', {
        key: c.id,
        class: 'chat-view__chat-switcher-item' + (c.id === chatId ? ' is-current' : ''),
        type: 'button',
        role: 'option',
        'aria-selected': String(c.id === chatId),
        onClick: () => onSwitchChat(c.id)
      },
        h('span', { class: 'chat-view__chat-switcher-item-title' }, (c.title && c.title.trim()) ? c.title : 'New chat'),
        h('span', { class: 'chat-view__chat-switcher-item-model' }, c.modelId || ''),
        c.id === chatId && runningVisible
        ? h('span', { class: 'chat-view__chat-switcher-running', 'aria-hidden': 'true' })
        : null
      )
      ),
      !chatSwitcherList.length ? h('div', { class: 'chat-view__chat-switcher-empty' }, 'No other chats') : null,
      h('div', {
      class: 'chat-view__chat-switcher-more',
      hidden: !chatSwitcherLoading
      }, 'Loading more…')
    )
    ),
    usage: h('div', {
    key: 'usage',
    ref: refs.usageSummaryRef,
    class: 'chat-view__usage-summary',
    'aria-label': 'Chat usage and provider credit'
    }),
    model: h('div', { key: 'model', class: 'chat-view__model-slot' },
      h(ModelPickerField, {
        models: picker.models,
        value: picker.value,
        variant: 'chat',
        open: picker.open,
        onOpenChange: onPickerOpenChange,
        noProviders: !s.state.providers.length,
        pinned: picker.pinned,
        onTogglePin: onPickerTogglePin,
        recent: picker.recent,
        extraProviders: picker.providers,
        refresh: onRefreshAllProviders,
        refreshEmpty: 'Refresh models',
        ariaLabel: 'Pick model',
        onOpen: onPickerOpen,
        onChange: onPickerPick
      },
        h('div', { class: 'chat-view__picker-maxout' },
          h('input', {
            ref: refs.maxOutputTokens,
            class: 'input chat-view__picker-maxout-input',
            type: 'number',
            min: 1,
            inputMode: 'numeric',
            placeholder: 'Max output tokens (blank = default)',
            'aria-label': 'Max output tokens',
            onBlur: (e) => {
              const v = e.currentTarget.value.trim();
              if (s.state.chat && v !== (s.state.chat.maxOutputTokens || '')) {
                saveRunSettings(s.state, { maxOutputTokens: v }, s.updateChat);
              }
            },
            onKeydown: (e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }
          })
        )
      )
    ),
    thinking: h('div', { key: 'thinking', class: 'chat-view__thinking-slot' },
      h('select', {
        ref: refs.thinkingLevel,
        class: 'input chat-view__thinking-select',
        'aria-label': 'Thinking level',
        'data-allow-custom': '1',
        onChange: (e) => {
          const v = e.currentTarget.value;
          setThinkingCustomOpen(s.refs, v === '__custom__');
          if (v !== '__custom__') saveRunSettings(s.state, { thinkingLevel: v }, s.updateChat);
        }
      }),
      h('input', {
        ref: refs.thinkingLevelCustom,
        class: 'input chat-view__thinking-custom',
        type: 'text',
        hidden: true,
        placeholder: 'e.g. 4096, minimal, low, high',
        'aria-label': 'Custom thinking level',
        onInput: () => {
          s.refs._thinkingCustomOpen = true;
        },
        onBlur: (e) => {
          const v = e.currentTarget.value.trim();
          if (!thinkingCustomOpen(s.refs)) return;
          if (!v) return;
          commitThinkingCustom(s.refs);
          saveRunSettings(s.state, { thinkingLevel: v }, s.updateChat);
          syncThinkingSelect(s.refs, s.state);
        },
        onKeydown: (e) => {
          if (e.key === 'Enter') {
            const v = e.currentTarget.value.trim();
            if (thinkingCustomOpen(s.refs)) {
              commitThinkingCustom(s.refs);
              saveRunSettings(s.state, { thinkingLevel: v }, s.updateChat);
              syncThinkingSelect(s.refs, s.state);
            }
            e.currentTarget.blur();
          }
        }
      })
    ),
    settings: h('a', {
    key: 'settings',
    class: 'glyph-btn chat-view__iconbtn chat-view__iconbtn--round',
    href: '#/settings/project?projectDir=' + encodeURIComponent(projectDir || '') + '&chatId=' + encodeURIComponent(chatId || ''),
    'aria-label': 'Project settings',
    title: 'Settings'
    },
    h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': 'true' },
      h('path', { d: 'M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.84a.5.5 0 0 0-.5.42l-.36 2.54a7.03 7.03 0 0 0-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.66 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88L2.78 14.16a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.5.39 1.05.71 1.63.94l.36 2.54a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.54c.58-.23 1.13-.55 1.63-.94l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.04-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z', fill: 'currentColor' })
    )
    ),
    tools: h('div', { key: 'tools', class: 'chat-view__tools-slot' },
      h(ToolPopup, {
        tools: s.state.tools,
        mcpServers: s.state.mcpServers,
        usedTools: s.state.usedTools,
        agentFiles: s.state.agentFiles,
        skills: s.state.skills,
        toolAuth: s.state.toolAuth,
        mcpAuth: s.state.mcpAuth,
        onToggleTool: s.state._toggleTool,
        onToggleToolGroup: s.state._toggleToolGroup,
        onToggleAgentFiles: s.state._toggleAgentFiles,
        onToggleAgentFile: s.state._toggleAgentFile,
        onToggleSkills: s.state._toggleSkills,
        onToggleSkill: s.state._toggleSkill,
        onSaveToolAuth: s.state._saveToolAuth,
        onSaveMcpAuth: s.state._saveMcpAuth,
        onReloadMcpServer: s.state._startMcpServer,
        mcpStartBusy,
        mcpStartErrors: s.state._mcpStartErrors,
        projectDir,
        chatId,
        getDraftCommand: () => (refs.promptInput.current ? refs.promptInput.current.value : composerText),
        authStamp,
        toolDataStamp
      })
    ),
    // "Trace switch" — the per-chat NDJSON trace toggle that otherwise only
    // exists in project settings and the meta line's "trace on" note.
    trace: h('button', {
      key: 'trace',
      type: 'button',
      class: 'chat-view__headbtn chat-view__headbtn--trace'
        + (traceOn ? ' is-on' : '')
        + (elementVariant(headerLayout, 'trace') === 'icon' ? ' chat-view__headbtn--icon' : ''),
      onClick: onToggleTrace,
      disabled: traceBusy,
      'aria-pressed': String(traceOn),
      title: traceOn ? 'Trace file is being written — tap to stop' : 'Write this chat to a trace file',
      'aria-label': 'Trace to file: ' + (traceOn ? 'on' : 'off')
    },
      h('span', { class: 'chat-view__headbtn-dot', 'aria-hidden': 'true' }),
      elementVariant(headerLayout, 'trace') === 'label'
        ? h('span', { class: 'chat-view__headbtn-text' }, traceOn ? 'trace on' : 'trace off')
        : null
    ),
  };

  const renderHeaderSlot = (id, zone) => {
    const content = headerSlots[id];
    if (!content) return null;
    const isDragging = headerEditOpen && headerDrag.drag && headerDrag.drag.id === id;
    const variant = elementVariant(headerLayout, id);
    return h('div', {
      key: id + '-' + variant,
      class: 'chat-view__head-slot chat-view__head-slot--' + id +
        (headerEditOpen ? ' is-editable' : '') +
        (isDragging ? ' is-dragging' : ''),
      'data-header-el': id,
      'data-header-variant': variant || undefined,
      onPointerDown: headerEditOpen ? (e) => headerDrag.startDrag(e, id, zone) : undefined,
      onClickCapture: headerEditOpen ? (e) => {
        e.preventDefault();
        e.stopPropagation();
      } : undefined,
    }, content);
  };

  const renderTopRowItems = (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const next = ids[i + 1];
      // Preserve the original stacked title+usage column and stacked
      // settings+tools icon column when those pairs sit adjacent in the top row.
      if (id === 'title' && next === 'usage') {
        out.push(
          h('div', { key: 'col-title-usage', class: 'chat-view__head-col chat-view__head-col--title' },
            renderHeaderSlot('title', 'top'),
            renderHeaderSlot('usage', 'top')
          )
        );
        i++;
        continue;
      }
      if ((id === 'settings' && next === 'tools') || (id === 'tools' && next === 'settings')) {
        out.push(
          h('div', { key: 'col-icons', class: 'chat-view__head-icons' },
            renderHeaderSlot(id, 'top'),
            renderHeaderSlot(next, 'top')
          )
        );
        i++;
        continue;
      }
      out.push(renderHeaderSlot(id, 'top'));
    }
    return out;
  };

  const isTopDrop = headerEditOpen && headerDrag.drag && headerDrag.drag.target && headerDrag.drag.target.zone === 'top';
  const isModelDrop = headerEditOpen && headerDrag.drag && headerDrag.drag.target && headerDrag.drag.target.zone === 'model';

  return h('section', { class: 'chat-view' },
    h('div', {
    ref: headerRef,
    class: 'chat-view__head' + (headerEditOpen ? ' is-editing' : ''),
    onPointerDown: headerLongPress.onPointerDown,
    onContextMenu: (e) => { e.preventDefault(); },
    },
      h('div', {
        class: 'chat-view__head-row chat-view__head-row--top' + (isTopDrop ? ' is-drop-target' : ''),
        'data-header-row': 'top',
      },
        h('button', { ref: refs.back, class: 'chat-view__back', type: 'button', onClick: onBack, 'aria-label': 'Back to projects' }, '←'),
        renderTopRowItems(headerLayout.top)
      ),
      (headerLayout.model.length > 0 || headerEditOpen)
        ? h('div', {
            class: 'chat-view__model-row chat-view__head-row chat-view__head-row--model' + (isModelDrop ? ' is-drop-target' : ''),
            'data-header-row': 'model',
          },
            headerLayout.model.length > 0
              ? headerLayout.model.map((id) => renderHeaderSlot(id, 'model'))
              : h('div', { class: 'chat-view__head-row-empty' }, 'Drop here for second row')
          )
        : null
    ),
    h(HeaderEditPanel, {
    open: headerEditOpen,
    layout: headerLayout,
    headerSlots,
    trayRef: headerTrayRef,
    drag: headerDrag.drag,
    onStartDrag: headerDrag.startDrag,
    onAdd: onAddHeaderElement,
    onCycleVariant: onCycleHeaderVariant,
    onChange: onChangeHeaderLayout,
    onReset: onResetHeaderLayout,
    onClose: () => setHeaderEditOpen(false)
    }),
// The transcript fills the slot above the composer on its own: the scroll
// navigation floats over its corner instead of taking a row of its own, so
// no bar is reserved out of the reading area.
h('div', { class: 'chat-view__transcript-box' },
// Keep the scroll container out of the live region: announcing the whole
// transcript on every streamed token makes assistive technology repeat old
// messages. Individual live assistant rows opt in while they stream, and the
// status line below reports other chat state.
h('div', { ref: refs.transcript, class: 'chat-view__transcript', tabIndex: 0, role: 'log', 'aria-live': 'off', 'aria-label': 'Chat transcript' }),
// Fixed message-navigation row, with a separate Latest slot above it.
// scroll.js updates pin state imperatively, without rerendering on scroll.
// The controls are glyph-only: they stay small (26px, via --tap-xs) and
// carry their meaning in aria-label/title, which the CSS grows to a 44px
// hit area. The transcript and buttons are keyboard-accessible: Space
// scrolls a focused transcript and activates a focused navigation button.
// The rail starts folded into dots at mid-height. A tap on the dots
// unfolds it (that tap does not run a button: `detail` is 0 for a
// keyboard-triggered click, so Tab + Enter still activates the button); a
// tap anywhere outside the rail folds it again. Focus unfolds it too, so a
// keyboard user never activates a control they cannot see.
h('nav', { ref: refs.scrollNav, class: 'chat-view__scroll-nav', 'data-mode': 'pinned', 'data-expanded': 'false', hidden: true, 'aria-label': 'Transcript navigation',
  onClickCapture: (e) => {
    const nav = e.currentTarget;
    if (nav.dataset.expanded === 'true' || !e.detail) return;
    e.preventDefault();
    e.stopPropagation();
    nav.dataset.expanded = 'true';
    const doc = nav.ownerDocument;
    const fold = (ev) => {
      if (nav.contains(ev.target)) return;
      nav.dataset.expanded = 'false';
      doc.removeEventListener('pointerdown', fold, true);
    };
    doc.addEventListener('pointerdown', fold, true);
  },
  onFocusIn: (e) => { e.currentTarget.dataset.expanded = 'true'; } },
h('button', {
  class: 'chat-view__nav-btn chat-view__nav-btn--top',
  type: 'button',
  onClick: onJumpToTop,
  'aria-label': 'Go to top',
  title: 'Top'
  },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 10.5 19.5 18l-1.4 1.4-6.1-6.1-6.1 6.1L4.5 18 12 10.5ZM4.5 4.5h15v2h-15z', fill: 'currentColor' })
      )
    ),
h('button', {
  class: 'chat-view__nav-btn chat-view__nav-btn--prev',
  type: 'button',
  onClick: onJumpToPrevMessage,
  'aria-label': 'Previous message',
  title: 'Previous message'
  },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 7.5 19.5 15l-1.4 1.4-6.1-6.1-6.1 6.1L4.5 15 12 7.5Z', fill: 'currentColor' })
      )
    ),
h('button', {
  class: 'chat-view__nav-btn chat-view__nav-btn--next',
  type: 'button',
  disabled: true,
  onClick: onJumpToNextMessage,
  'aria-label': 'Next message',
  title: 'Next message'
  },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 16.5 4.5 9l1.4-1.4 6.1 6.1 6.1-6.1L19.5 9 12 16.5Z', fill: 'currentColor' })
      )
    ),
h('button', {
ref: refs.jumpBtn,
  class: 'chat-view__nav-btn chat-view__jump',
  type: 'button',
  hidden: true,
  onClick: onJumpToBottom,
  'aria-label': 'Jump to latest messages and follow replies',
  title: 'Latest — follow replies'
  },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'M12 13.5 4.5 6l1.4-1.4 6.1 6.1 6.1-6.1L19.5 6 12 13.5ZM4.5 17.5h15v2h-15z', fill: 'currentColor' })
      ),
// Unread badge, the control's only text. It widens the pill leftwards,
// away from the fixed Prev / Next slots.
h('span', { class: 'chat-view__jump-count' }, '')
)
)
),
// The bottom stack: docks, composer and status line. `display: contents`
// on a single screen, so it changes nothing there; on a half-folded
// foldable (fold.css) it becomes the pane below or beside the hinge.
h('div', { class: 'chat-view__dock' },
h(WebpreviewDock, {
preview: webPreviewPayload,
onOpen: () => setWebPreviewOpen(true),
onDismiss: () => clearWebPreview(),
working: runningVisible
}),
// Delegation graph: who started whom and what they say to each other,
// animated as messages travel. A bar in the bottom stack that expands in
// place or goes full screen; absent until the chat has a subagent.
h(AgentNetworkDock, { transcriptRef: refs.transcript, onJumpToToolCard: jumpToToolCard }),
// A failed subagent in the latest turn, with Retry, so the user never has to
// open the card to find out; absent otherwise.
h(SubagentRetryDock, { transcriptRef: refs.transcript, onJumpToToolCard: jumpToToolCard }),
// Pause / resume / stop for a long-running run; absent until the chat has one.
h(RunDock, { projectDir, chatId, onJumpToSeq: jumpToSeq }),
// The chat's webhook link and the calls it received; absent until it has one.
h(WebhookDock, { projectDir, chatId, onJumpToSeq: jumpToSeq }),
// The chat's own hooks (docs/features/hooks.md); absent until it has one.
h(HooksDock, { projectDir, chatId }),
// The project's hooks while they wait for a review (docs/features/hooks.md).
h(ProjectHooksBar, { projectDir }),
// Extension views docked above the composer (docs/features/extensions.md).
h(ExtensionDocks, { projectDir, chatId,
  onAuthorize: (request, signal) => authorizationCard({ ...request, signal }, projectDir, chatId, refs) }),
// Context extension views gave the model, and whether it is sent yet.
h(AppContextBar, { projectDir, chatId }),
h('div', { class: 'chat-view__composer-row' },
h('div', { class: 'chat-view__composer-tool' },
h(FileToolbar, {
projectDir,
chatId,
orb: fileOrb,
onOpenFileEditor: () => { setFileEditorInitialPath(''); fileEditor.load(); setFileEditorOpen(true); },
onOpenPreview: () => setPreviewPromptOpen(true),
onOpenScreenCapture: () => { screenCapture.load(); setScreenCaptureOpen(true); },
onOpenArtifacts: chatId ? () => { artifacts.load(); setArtifactsTarget(''); } : null,
customActions,
extensionSheets,
onOpenExtensionSheet: setOpenSheet,
onRunCustomAction: runCustomAction,
onRefreshCustomActions: refreshCustomActions
})
),
      h('div', { class: 'chat-view__composer' },
        h('div', { ref: atMentionRef, class: 'at-mention', role: 'listbox', 'aria-label': 'Suggestions', hidden: true }),
        h('div', { ref: atArgBarRef, class: 'at-mention__arg-bar', hidden: true }),
        // Attachments sit above the text row, so the picture comes first and
        // the caption is typed under it, and the tab order follows suit.
imageAttachments.length ? h('div', { class: 'chat-view__image-preview' },
imageAttachments.map((a, idx) => h('div', { key: idx, class: 'chat-view__image-chip' },
h('button', { class: 'chat-view__image-chipimg', type: 'button', onClick: () => { annotator.load(); setAnnotateTarget({ index: idx, attachment: a }); }, 'aria-label': 'Annotate image ' + (a.name || (idx + 1)), title: 'Annotate image' },
h('img', { src: a.dataUrl, alt: a.name || 'attached image' })
),
h('button', { class: 'chat-view__image-chipremove', type: 'button', onClick: () => onRemoveImage(idx), title: 'Remove image', 'aria-label': 'Remove image ' + (a.name || (idx + 1)) },
h('span', null, '×')
)
))
) : null,
mentionedFiles.length || terminalMentioned ? h('div', { class: 'chat-view__file-preview', 'aria-label': 'Attached by @-mention' },
terminalMentioned ? h('div', { key: '@terminal', class: 'chat-view__file-chip' },
  h('span', {
    class: 'chat-view__file-chipbody chat-view__file-chipbody--static',
    title: 'The agent will look at your open terminal; it asks before it reads it'
  },
    h('span', { class: 'chat-view__file-chipicon', 'aria-hidden': 'true' }, '\ud83d\udda5\ufe0f'),
    h('span', { class: 'chat-view__file-chippath' }, 'Terminal')
  ),
  h('button', {
    class: 'chat-view__file-chipremove',
    type: 'button',
    onClick: onRemoveTerminalMention,
    title: 'Remove @terminal',
    'aria-label': 'Remove @terminal from message'
  }, '\u00d7')
) : null,
mentionedFiles.map((file) => {
const meta = formatMentionFileMeta(file);
const titleText = file.oversized
  ? file.path + ' — exceeds the 256 KB mention limit (not attached in full)'
  : 'Attached with message: ' + file.path + (meta ? ' (' + meta + ')' : '');
return h('div', {
  key: file.path,
  class: 'chat-view__file-chip' + (file.oversized ? ' chat-view__file-chip--warn' : '')
},
  h('button', {
  class: 'chat-view__file-chipbody',
  type: 'button',
  onClick: () => onOpenMentionedFile(file),
  title: titleText,
  'aria-label': 'Preview attached file ' + file.path
  },
  h('span', { class: 'chat-view__file-chipicon', 'aria-hidden': 'true' }, file.oversized ? '⚠️' : '📄'),
  h('span', { class: 'chat-view__file-chippath' }, file.path),
  meta ? h('span', { class: 'chat-view__file-chipmeta' }, meta) : null
  ),
  h('button', {
  class: 'chat-view__file-chipremove',
  type: 'button',
  onClick: () => onRemoveMentionedFile(file),
  title: 'Remove @' + file.path,
  'aria-label': 'Remove @' + file.path + ' from message'
  }, '×')
);
})
) : null,
        composerTools.image
        ? h('button', { class: 'glyph-btn chat-view__iconbtn--round chat-view__image-btn', type: 'button', onClick: () => refs.imageInput.current && refs.imageInput.current.click(), 'aria-label': 'Add image', title: 'Add image' },
        h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
          h('path', { d: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 13.5L9.5 13l3 3 2-2.5 4.5 4.5V6H5v11.5ZM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z', fill: 'currentColor' })
        )
        )
        : null,
        // The file input is mounted either way. It is the path a pasted image
        // (and the annotation editor's own capture) travels, so hiding the
        // button removes a control, never a capability.
        h('input', { ref: refs.imageInput, class: 'chat-view__image-input', type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true, onChange: onImagePickerChange }),
        // Both of these are optional composer tools (Settings → Chat defaults,
        // see docs/features/composer-tool-buttons.md). The mic is off for a
        // user who never dictates, the image button for one who never attaches
        // a picture — and each is *hidden*, not disabled: nothing else about
        // the composer changes.
        composerTools.dictation && !activeIsLiveOnly
        ? h(MicButton, { projectDir, chatId, onTranscript, onStatus: onMicStatus, onProgress: onMicProgress })
        : null,
        composerActions.length && !activeIsLiveOnly
        ? h('span', { class: 'ext-composer-actions' }, composerActions.map((s) => h('button', {
        key: s.extensionId + '/' + s.surfaceId, type: 'button', class: 'glyph-btn chat-view__iconbtn--round ext-composer-actions__btn',
        onClick: () => setOpenSheet(s), 'aria-label': s.title, title: s.title + (s.command ? ' (/' + s.command + ')' : '')
        }, h(PuzzleIcon, { size: 18 }))))
        : null,
        activeIsLive
        ? h(ChatLiveBar, {
        projectDir,
        chatId,
        modelId: picker.modelId,
        providerId: picker.providerId,
        liveOnly: activeIsLiveOnly,
        onStatus: onLiveStatus
        })
        : null,
        !activeIsLiveOnly
        ? h('textarea', { ref: refs.promptInput, class: 'input chat-view__textarea', id: 'chatComposer', rows: 1, placeholder: imageAttachments.length ? 'Add a caption or send' : 'Type a message', 'aria-label': 'Message', onKeydown: onComposerKeyOrCommand, onPaste: onComposerPaste, onInput: onComposerInput })
        : null,
        !activeIsLiveOnly
        ? (runningVisible
        ? h('button', { ref: refs.stopBtn, class: 'btn btn--primary chat-view__send', type: 'button', onClick: onCancelRunning, 'aria-label': 'Stop' },
        h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
          h('path', { d: 'M6 6h12v12H6Z', fill: 'currentColor' })
        )
        )
        : h('button', { ref: refs.sendBtn, class: 'btn btn--primary chat-view__send', type: 'button', onClick: sendOrCommand, disabled: !composerText.trim() && !imageAttachments.length, 'aria-label': 'Send' },
        h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
          h('path', { d: 'M3.4 20.6 21 12 3.4 3.4 3 10l13 2-13 2 .4 6.6Z', fill: 'currentColor' })
        )
        ))
        : null
)
),
// The status span stays mounted when the line is hidden (Settings → Chat
// defaults): a dozen modules write to `refs.status`. The CSS modifier hides
// the text but keeps the safe-area inset and any error state.
h('div', { class: 'chat-view__status-row' + (composerTools.status ? '' : ' chat-view__status-row--hidden') },
  h('span', { ref: refs.status, class: 'status chat-view__status', 'aria-live': 'polite' }),
  // The app event stream is down: what is on screen may lag behind.
  s.liveDown ? h('span', { class: 'chat-view__live-down', role: 'status' }, 'Live updates unavailable — showing saved state') : null
  )
),
openSheet && chatId
? h(ExtensionSheet, { projectDir, chatId, surface: openSheet, onClose: () => setOpenSheet(null),
  onAuthorize: (request, signal) => authorizationCard({ ...request, signal }, projectDir, chatId, refs) })
: null,
artifactsTarget !== null
? (artifacts.status === 'error'
  ? h(LazySheetError, { inline: true, label: 'the artifacts sheet', error: artifacts.error, onClose: () => setArtifactsTarget(null) })
  : ArtifactsModal
    ? h(ArtifactsModal, {
      projectDir, chatId, initialName: artifactsTarget, onClose: () => setArtifactsTarget(null),
      onOpenInEditor: link => { setArtifactsTarget(null); setFileEditorInitialPath(link); setFileEditorOpen(true); }
    })
    : null)
: null,
screenCaptureOpen
? (screenCapture.status === 'error'
  ? h(LazySheetError, { inline: true, label: 'screen capture', error: screenCapture.error, onClose: () => setScreenCaptureOpen(false) })
  : ScreenCapturePanel
    ? h(ScreenCapturePanel, { onClose: () => setScreenCaptureOpen(false), onAttach: onCapturedImages, availableSlots: Math.max(0, 8 - imageAttachments.length) })
    : null)
: null,
fileEditorOpen
? (fileEditor.status === 'error'
  ? h(LazySheetError, { inline: true, label: 'the file editor', error: fileEditor.error, onClose: () => { setFileEditorOpen(false); setFileEditorInitialPath(''); } })
  : FileEditor
    ? h(FileEditor, {
      projectDir, chatId, initialPath: fileEditorInitialPath, onDraftCraftAdded,
      onClose: () => { setFileEditorOpen(false); setFileEditorInitialPath(''); },
      onManageArtifact: name => { setFileEditorOpen(false); setFileEditorInitialPath(''); setArtifactsTarget(name); }
    })
    : null)
: null,
webPreviewOpen && webPreviewPayload
? (webpreview.status === 'error'
  ? h(LazySheetError, { inline: true, label: 'the web preview', error: webpreview.error, onClose: () => setWebPreviewOpen(false) })
  : WebpreviewModal
    ? h(WebpreviewModal, {
      preview: webPreviewPayload,
      onClose: () => setWebPreviewOpen(false),
      working: runningVisible,
      onPrompt: onPreviewPrompt,
      autoRefresh: webPreviewAuto,
      onAutoRefreshChange: (on) => { setWebPreviewAuto(on); writeAutoRefresh(on); },
      onRecapture: (viewport) => recaptureWebPreview(webPreviewPayload, viewport, {
        projectDir,
        chatId,
        refs,
        onAuthorizationRequired: () => setWebPreviewOpen(false)
      })
    })
    : null)
: null,
previewPromptOpen
? h(PreviewUrlPrompt, {
onSubmit: (url) => runPreviewFromPrompt(url, { projectDir, chatId, refs, onPromptClose: () => setPreviewPromptOpen(false) }),
onClose: () => setPreviewPromptOpen(false)
})
: null,
annotateTarget
? (annotator.status === 'error'
  ? h(LazySheetError, { inline: true, label: 'the image editor', error: annotator.error, onClose: () => setAnnotateTarget(null) })
  : DraftCraftAnnotator
    ? h(DraftCraftAnnotator, {
      image: annotateTarget.attachment,
      originalDataUrl: originalImageDataUrl(annotateTarget.attachment),
      sourceLabel: 'Attached image',
      actionLabel: 'Use annotated image',
      onReset: onAnnotatorReset,
      onAnnotated,
      onClose: () => setAnnotateTarget(null)
    })
    : null)
: null
);
}
// recaptureWebPreview — user-initiated re-capture of the web preview at a
// chosen resolution. Uses the direct /api/tools/webpreview endpoint (NOT a
// model round-trip) so the user sees the new screenshot immediately, then
// publishes it into the dock. `viewport` is a preset id or a 'WIDTHxHEIGHT'
// string; when the webpreview tool is disabled the endpoint returns 403 and
// we surface a hint on the status line rather than silently failing. In
// Ask mode, mount the standard authorization card and retry with the same
// call ID so an approved size change actually reaches the capture runner.
async function recaptureWebPreview(payload, viewport, ctx) {
const url = payload && payload.url;
if (!url) return null;
const projectDir = ctx && ctx.projectDir;
const chatId = ctx && ctx.chatId;
const refs = ctx && ctx.refs;
if (!projectDir || !chatId) return null;
const callId = 'ui_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const request = () => requestWebpreview({
projectDir,
chatId,
url,
viewport: viewport || undefined,
callId
});
let out = null;
try {
out = await request();
} catch (e) {
if (e && e.code === 'EAUTH_REQUIRED') {
if (ctx && typeof ctx.onAuthorizationRequired === 'function') ctx.onAuthorizationRequired();
let resumed = null;
const decision = await authorizationCard({
callId: e.callId || callId,
tool: 'webpreview',
cmd: url,
projectDir
}, projectDir, chatId, refs, async () => { resumed = await request(); });
if (decision !== 'deny') out = resumed;
} else {
const msg = (e && e.message) || String(e);
const statusRef = refs && refs.status;
if (statusRef && statusRef.current) statusRef.current.textContent = 'Preview recapture failed: ' + msg;
return null;
}
}
// Publish the fresh result so the dock updates in place.
if (out && out.ok && out.result && out.result.thumbnail) {
publishWebPreview(out.result);
} else if (out && !out.ok && refs && refs.status && refs.status.current) {
refs.status.current.textContent = 'Preview recapture failed: ' + ((out.result && out.result.error) || out.error || 'capture failed');
}
return out;
}
// silentRecapture — the auto-refresh capture after a turn. Same endpoint as
// recaptureWebPreview at the payload's own size, but it never prompts: in
// Ask mode (or on any error) it just keeps the current screenshot.
async function silentRecapture(payload, ctx) {
  const vp = payload.viewport;
  const viewport = vp && vp.id && vp.id !== 'custom' ? vp.id : (vp && vp.width && vp.height ? vp.width + 'x' + vp.height : undefined);
  const callId = 'ui_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  try {
    const out = await requestWebpreview({ projectDir: ctx.projectDir, chatId: ctx.chatId, url: payload.url, viewport, callId });
    // Publish only if the preview the user is looking at is still this one.
    const active = getActivePayload();
    if (out && out.ok && out.result && out.result.thumbnail && active && active.url === payload.url) publishWebPreview(out.result);
  } catch { /* Ask gate or failure: keep the current capture */ }
}
// runPreviewFromPrompt — capture a preview for a URL typed into the
// PreviewUrlPrompt. Uses the same direct /api/tools/webpreview path as
// recaptureWebPreview (no model round-trip). On success it publishes the
// screenshot to the dock and opens the full-screen viewer; on failure it
// surfaces the error on the status line. Closes the prompt either way.
async function runPreviewFromPrompt(url, ctx) {
const projectDir = ctx && ctx.projectDir;
const chatId = ctx && ctx.chatId;
const refs = ctx && ctx.refs;
const onPromptClose = ctx && ctx.onPromptClose;
if (!projectDir || !chatId) return null;
const callId = 'ui_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const verbose = refs && refs.status && refs.status.current;
if (verbose) verbose.textContent = 'Capturing preview…';
let out = null;
try {
out = await requestWebpreview({ projectDir, chatId, url, callId });
} catch (e) {
if (e && e.code === 'EAUTH_REQUIRED') {
// Ask gate: close the prompt, show the authorization card, resume.
if (onPromptClose) onPromptClose();
const decision = await authorizationCard({
callId: e.callId || callId,
tool: 'webpreview',
cmd: url,
projectDir
}, projectDir, chatId, refs, async () => {
out = await requestWebpreview({ projectDir, chatId, url, callId });
});
// Approval resumes the builder; a denial leaves the prompt closed.
if (decision !== 'deny') {
if (out && out.ok && out.result && out.result.thumbnail) publishWebPreview(out.result);
return out ? 'captured' : 'denied';
}
return 'denied';
}
const msg = (e && e.message) || String(e);
if (verbose) verbose.textContent = 'Preview failed: ' + msg;
return null;
}
if (onPromptClose) onPromptClose();
if (out && out.ok && out.result && out.result.thumbnail) {
publishWebPreview(out.result);
if (verbose) verbose.textContent = '';
return 'captured';
}
if (verbose) {
verbose.textContent = 'Preview failed: ' + ((out && out.result && out.result.error) || (out && out.error) || 'capture failed');
}
return null;
}
