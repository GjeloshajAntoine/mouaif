// mouaif web — Chat state hook
//
// Builds the unified `state` object and the `refs` map consumed by
// every other chat/* module. State is a flat object (not a reducer)
// because the chat view's updates are scattered across many small
// actions and a reducer would just add ceremony. Refs hold the
// things that change too fast to live in render state: DOM nodes,
// streaming flags, scroll pinning, the reconnect timer, the
// in-flight MCP toggle set.
//
// The `state` object is mutable on purpose. The other modules don't
// re-render — they read state lazily on each event. Re-render
// triggers are limited to the few values that actually drive the
// outer JSX (chat, providers, etc.) and use `useState` instead of
// living on `state`.

import { useState, useRef, useEffect, useCallback } from 'preact/hooks';
import { connectionType, fetchJson, loadModels, loadApp } from '../../api.js';
import { cliProvider } from '../../providerChoices.js';
import { takePrefetchedChat, chatUrl, chatMessagesUrl } from '../../chatPrefetch.js';
import { nav, back as goBack } from '../../router.js';
import {
  refreshActiveProvider, refreshAllProviders, activeProviderId, touchRecent,
  loadPinned, togglePin, modelsForPicker, loadRecent, loadRecentFromServer,
  migrateProjectScopedBookmarks
} from './modelPicker.js';
import {
renderSystemPromptMessage, renderTranscript, appendMessageToTranscript, appendToolCallCard, appendToolResultCard, cancelTranscriptRender, reconcileTranscript, refreshHeaderCards
} from './transcript.js';
import { syncAgentNetwork } from './agentNetworkState.js';
import { createLiveTailStore } from './transcriptModel.js';
import { buildToolsCard, toggleTool, toggleToolGroup, toggleAgentFiles, toggleAgentFile, toggleSkills, toggleSkill } from './cards.js';
import { jumpToSeq as jumpToSeqRow, flashRow, findToolCard } from './jumpToRun.js';
import { createTranscriptWindow } from './windowing.js';
import { scrollTranscriptToBottom, scrollTranscriptToTop, scrollToAdjacentMessage, scrollToTranscriptRow, noteTranscriptScrollTop, noteTranscriptScroll, syncTranscriptFollow, updateJumpButton, syncNavScrollbarLane, afterTranscriptAppend, pinTranscriptAfterSettle, cancelTranscriptPin, trackUserScrollIntent } from './scroll.js';
import { updateUsageSummary, refreshProviderCredit, updateProviderCredit, setChatStatus } from './usage.js';
import {
  updateMetaLine, refreshSystemPrompt, activeProfileId, updateSwitch, updateSetupVisibility
} from './meta.js';
import { autoresize, onComposerInput, onComposerKey, clearComposerDraft, queueComposerDraftSave } from './composer.js';
import { syncThinkingSelect, commitThinkingCustom } from './thinking.js';
import { send as sendTurn, retryFailedTurn, runShellCommand, runMcpCommand, runCustomAction, runRestartCommand, startStreamRecovery, stopStreamRecovery, reconcileRunningChat, loadPendingAuthorization, cancelRunningChat, loadOlderMessages, loadAllOlderMessages, abortStream, resumeRunningChat } from './stream.js';
import { subscribeLive, closeLive } from './live.js';
import { removeSettledPromptCard } from './overlay.js';
import { subscribeLiveEvents } from '../../liveEvents.js';

// The chat's only poll: while the app event stream cannot be opened.
const FALLBACK_POLL_MS = 15000;
import { addImagesFromFiles, removeImageAttachment } from './imageInput.js';
import { rebaseAnnotationStarts, toPublicImageAttachments } from './annotation.js';
import { fileOrbFromApp, FILE_ORB_DEFAULT } from './fileOrb.js';
import { composerToolsFromApp, COMPOSER_TOOLS_DEFAULT } from './composerTools.js';
import { createPager, recordInitialPage, shouldLoadOlder } from './pagination.js';
import { newChatSession, ensureChatSession, emptyLiveRun, freezeMessagesInDev } from './session.js';
import { nextServerMessageIndex } from './msgMerge.js';
import { costSnapshot } from './costSummary.js';
import { skillStateFromResponse } from './skillState.js';
import { sameCustomActions } from './tools.js';
import { saveChatToolAuthorization, saveChatMcpAuthorization } from '../settings/toolAuth.js';

// ---- Types (JSDoc only; no runtime effect) --------------------------------

/** @typedef {import('./session.js').Message} Message */
/** @typedef {import('./session.js').ChatSession} ChatSession */

/**
  * The mutable `state` bag shared by every imperative chat/* module. Created
  * once per mount; most data fields are accessors backed by refs or by the
  * current ChatSession, so reads are always live and writes never re-render.
  *
  * Data (accessors unless noted):
  * @typedef {Object} ChatState
  * @property {{projectDir: string, chatId: string}} props  Refreshed every render.
  * @property {ChatSession} session  Read-only. Compare identities across an
  *   await to detect a chat switch.
  * @property {Message[]} messages  Current session's rows. Replace, never
  *   mutate in place (frozen in dev builds).
  * @property {Object|null} chat  The chat record. The only stored copy of
  *   the run settings (thinkingLevel, maxOutputTokens): write them with
  *   saveRunSettings (thinking.js), read them from here.
  * @property {Array<Object>} providers
  * @property {Array<Object>} models
  * @property {Object<string, Array<Object>>} liveByProvider
  * @property {Array<Object>} prompts
  * @property {{q: string, provider: string}} pickerFilter
  * @property {Object|null} systemPrompt
  * @property {{catalog: Array<Object>, filter: string[]|null}} tools
  * @property {{files: string[], disabled: string[], enabled: boolean,
  *   explicit: boolean, projectLocked?: boolean}} agentFiles
  * @property {{items: Array<Object>, enabled: boolean, projectLocked: boolean}} skills
  * @property {Array<Object>} mcpServers
  * @property {Array<Object>} agents
  * @property {Set<string>} usedTools
  * @property {number} transcriptNextSeq
  * @property {number} nextLiveSeq
  * @property {boolean} streaming
  * @property {{active: boolean, attempts: number, timer: any,
  *   stopped: boolean, partialText: string}} reconnect  Plain object.
  * @property {boolean} watchingRun
  * @property {number} watchingStableTicks
  * @property {ChatSession['liveRun']} liveRun
  * @property {boolean} runSettled
  * @property {Object|null} providerCredit
  * @property {Object} toolAuth
  * @property {{mode: string, allowlist: string[], servers: Object,
  *   tools: Object}} mcpAuth
  * @property {boolean} enterForNewline
  * @property {boolean} autoRetry
  * @property {Array<Object>} imageAttachments
  * @property {Array<Object>} customActions  Plain field, mirrors render state.
  *
  * Plain fields other modules add on the fly (not declared in the bag):
  * @property {Object|null} [costSnapshot]  costSummary.js
  * @property {number} [attributedCost]
  * @property {number} [costGen]        bumped by a `chat_cost` notice
  * @property {number} [costSyncedGen]  the costGen the snapshot covers
  * @property {AbortController|null} [streamAbort]  stream.js
  * @property {number} [pendingAuthCount]  stream.js
  * @property {string} [liveRunId]  live.js
  * @property {Array<Object>} [recentModels]  modelPicker.js
  * @property {Object} [nestedRows]  transcript.js
  *
  * Callbacks the hook installs for the imperative modules. The hook assigns
  * them in the body next to the code they wrap (see the "state._* callbacks"
  * index below the `state` bag); these are the groups:
  *
  * Run / stream
  * @property {(visible: boolean) => void} _setRunningVisible
  * @property {() => void} _kickSync
  * @property {() => void} _drainOlderMessages
  * @property {(payload: {content: string, attachments: Array<Object>}) => any} _retryFailedTurn
  * @property {(action: Object) => any} _runCustomAction
  * @property {() => any} _runRestartCommand
  * @property {(actions: Array<Object>) => void} _setCustomActions
  *
  * Transcript / view
  * @property {() => void} _renderTranscript
  * @property {() => void} _reconcileTranscript
  * @property {() => void} _updateSetupVisibility
  *
  * Chat record / model picker
  * @property {(patch: Object) => Promise<boolean|undefined>} _updateChat
  * @property {(text: string) => void} _setComposerText
  * @property {(images: Array<Object>) => void} _setImageAttachments
  * @property {() => void} _onChatChanged
  * @property {() => void} _onLiveModels
  * @property {() => void} _openModelPicker
  * @property {(selection: Object, legacyModelId?: string) => void} _onPickerPick
  * @property {() => any} _onRefreshAllProviders
  * @property {() => Promise<any>} [_refreshAll]  Optional; modelPicker.js checks for it.
  *
  * Tools card / skills / agent files
  * @property {() => void} _updateToolsCard
  * @property {(name: string, next: boolean) => void} _toggleTool
  * @property {(names: string[], next: boolean) => void} _toggleToolGroup
  * @property {(next: boolean) => void} _toggleAgentFiles
  * @property {(name: string, next: boolean) => void} _toggleAgentFile
  * @property {(next: boolean) => void} _toggleSkills
  * @property {(id: string, next: boolean) => void} _toggleSkill
  * @property {() => void} _onSkillsChanged
  * @property {(message: string) => void} _onSkillSaveError
  *
  * Authorization
  * @property {(tool: string, mode: string|null, allowlist?: string[]) => Promise<void>} _saveToolAuth
  * @property {(patch: Object) => Promise<void>} _saveMcpAuth
  * @property {(body: Object) => void} _applyChatAuthResponse
  *
  * MCP server start
  * @property {(serverId: string) => Promise<boolean>} _startMcpServer
  * @property {(serverId: string) => Promise<boolean>} _reloadMcpServer
  * @property {() => Promise<void>} _reloadMcpServerRefresh
  *
  * Internal bookkeeping (underscore fields that hold data, not callbacks):
  * @property {string} _persistedModelPair  "providerId|modelId" last saved.
  * @property {Promise<boolean>} _authWrites  Tail of the chat authorization writes.
  * @property {Object|null} _chatAuthOverrides  This chat's own auth overrides.
  * @property {Object|null} _chatSaveSession  updateChat write queue.
  * @property {Object|null} _skillSaveSession  skillState.js write queue.
  * @property {boolean} _skillSavePending
  * @property {Object<string, string>} _mcpStartErrors  serverId -> last start error.
  * @property {string|null} _mcpStartBusyServerId
  * @property {(() => Object|null)|null} [_liveUsageInfo]  stream.js
  * @property {number} [_recentLoadRequest]  modelPicker.js
  * @property {Set<string>|null} [_toolTreeCollapsed]  cards.js
  * @property {{messages: Message[], map: Map<string, Object>}} [_toolArgsIndexRev]  transcript.js
  */

// chatAuthUrl(projectDir, chatId) — the chat-scoped authorization view.
// `chatId` makes the response resolve every mode chat-over-project and
// echo the chat's own override maps under `chat`; without it the same
// endpoint answers with the project view used by the settings page.
function chatAuthUrl(projectDir, chatId) {
  return '/api/tools/authorization?projectDir=' + encodeURIComponent(projectDir)
    + (chatId ? '&chatId=' + encodeURIComponent(chatId) : '');
}

// useChatState(props) -> { state, refs, actions, ui }
//
// The big hook. Returns:
//
//   - state:    mutable bag used by imperative modules
//   - refs:     stable DOM + hot-path refs
//   - actions:  bound action creators (closures over state/refs)
//   - ui:       useState values that drive re-renders
export function useChatState(props) {
  const { projectDir, chatId } = props;

  // ---- useState values that drive re-renders -----------------
  // `imageAttachments` and `composerText` are the reference reactive
  // state for the composer. `chat` / `providers` / `loading` used to be
  // useState too, but nothing rendered from them (ChatView never reads
  // them) — they only existed to force pointless re-renders of the whole
  // view. They now live purely on the imperative `state` bag below.
  const [imageAttachments, setImageAttachmentsState] = useState([]);
  const [composerText, setComposerTextState] = useState('');
  const [fileEditorOpen, setFileEditorOpen] = useState(false);
  const [runningVisible, setRunningVisible] = useState(false);
  const [pendingRetry, setPendingRetry] = useState(null);
  // Reactive transcript messages + isolated live streaming tail store for
  // the declarative virtualized TranscriptView component.
  const [transcriptMessages, setTranscriptMessages] = useState([]);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const liveTailStoreRef = useRef(null);
  if (!liveTailStoreRef.current) liveTailStoreRef.current = createLiveTailStore();
  const liveTailStore = liveTailStoreRef.current;
  // True while the app event stream cannot be opened: the chat then shows
  // saved state from a slow poll and says so (docs/features/live-events.md).
  const [liveDown, setLiveDown] = useState(false);
  // Bumped after every successful tool/MCP authorization save. ChatView
  // passes it to the ToolPopup so the popup re-renders with fresh auth
  // segments (the chat tools card re-renders imperatively instead).
  const [authStamp, setAuthStamp] = useState(0);
  const [toolDataStamp, setToolDataStamp] = useState(0);
  // Server id of the MCP server currently being started from a tool tree's
  // reload control (null when idle). Both surfaces that render the tree —
  // the transcript card and the tools popup — read it so the "…" control
  // shows busy state instead of a dead-looking button during the
  // multi-second cold start.
  const [mcpStartBusy, setMcpStartBusy] = useState(null);
  const [chatSwitcherOpen, setChatSwitcherOpen] = useState(false);
  const [chatSwitcherList, setChatSwitcherList] = useState([]);
  const [chatSwitcherLoading, setChatSwitcherLoading] = useState(false);
const [customActions, setCustomActions] = useState([]);
const chatSwitcherIdxRef = useRef(-1);
  // One React state value is the model picker's source of truth for the
  // rendered UI. The imperative chat bag still feeds streaming helpers,
  // but a sync produces one atomic props snapshot instead of six mirrors
  // that can briefly describe different picker states.
  const [picker, setPicker] = useState(() => ({
    models: [],
    value: null,
    pinned: new Set(),
    recent: [],
    open: false,
    providers: []
  }));
  // Every requested close invalidates any in-flight Recent fetch so a late
  // response cannot reveal a picker the user has already dismissed.
  const pickerOpenRequest = useRef(0);
  const setPickerOpen = useCallback((open) => {
    if (!open) pickerOpenRequest.current += 1;
    setPicker((current) => current.open === open ? current : { ...current, open });
  }, []);
  // Pagination state for the chat switcher, shared by the preload
  // effect and the scroll handler so they advance ONE footer. `offset`
  // is how many rows have been fetched so far; `total` is the server's
  // reported chat count (started at Infinity until the first fetch
  // returns). These used to live in DOM data-attributes that the JSX
  // initialized statically (`data-total="0"`), which the scroll guard
  // misread as "all loaded" — and the fetch always started at page 0,
  // so rows beyond the first 100 could never be reached.
  const chatSwitcherPager = useRef({ projectDir: '', offset: 0, total: Infinity, loading: false });
// Guards the run-state refresh of the chat switcher: its first pass after
// a project/chat change is skipped, because the preload effect just
// fetched page one for that chat.
const switcherRefreshArmed = useRef(false);

  // imageAttachments gets a ref mirror so the imperative `state`
  // bag can read the live value on demand (stream.js:send reads
  // `state.imageAttachments` without a re-render). Functional
  // updater form is supported: both the ref and the useState mirror
  // are updated together.
  const imageAttachmentsRef = useRef([]);
  function setImageAttachments(v) {
    refs._draftVersion++;
    imageAttachmentsRef.current = typeof v === 'function' ? v(imageAttachmentsRef.current) : v;
    setImageAttachmentsState(imageAttachmentsRef.current);
  }
  const composerTextRef = useRef('');
  function setComposerText(value) {
    refs._draftVersion++;
    composerTextRef.current = typeof value === 'string' ? value : '';
    setComposerTextState(composerTextRef.current);
  }

  // ---- DOM refs ----------------------------------------------
  const back = useRef(null);
  const chatName = useRef(null);
  const chatMeta = useRef(null);
  const usageSummaryRef = useRef(null);
  const providerCreditRef = useRef(null);
  const setupCard = useRef(null);
  const transcript = useRef(null);
  const thinkingLevel = useRef(null);
  const thinkingLevelCustom = useRef(null);
  const maxOutputTokens = useRef(null);
  const promptInput = useRef(null);
  const imageInput = useRef(null);
  const draftSaveTimer = useRef(null);
  const sendBtn = useRef(null);
  const stopBtn = useRef(null);
  const status = useRef(null);
  const jumpBtn = useRef(null);
  const scrollNav = useRef(null);
  const toolsCard = useRef(null);
  const agentFilesCard = useRef(null);
  const skillsCard = useRef(null);

  // ---- High-frequency mutable state (refs, not useState) -----
  const pinnedToBottom = useRef(true);
  const pendingCount = useRef(0);
  const streaming = useRef(false);
  // Everything that belongs to ONE chat — the transcript rows, the
  // pagination and reconcile cursors, the live/run markers, the used-tool
  // set — lives in a single session object (session.js). It is replaced as a
  // whole when the chat changes (the reset effect below), so the next chat
  // can never inherit a value some per-field reset forgot.
  const session = useRef(null);
  if (!session.current) session.current = newChatSession(projectDir, chatId);
// "providerId|modelId" of the pair last persisted on the server
  // (from the load response or a successful PATCH). Lets send() skip
  // the redundant per-turn PATCH when the record is already current.
  const persistedModelPair = useRef('');
const models = useRef([]);
const liveByProvider = useRef({});
const prompts = useRef([]);
const pickerFilter = useRef({ q: '', provider: 'all' });
const systemPrompt = useRef(null);
const tools = useRef({ catalog: [], filter: null });
const agentFiles = useRef({ files: [], disabled: [], enabled: true, explicit: false });
const skills = useRef({ items: [], enabled: true, projectLocked: false });
const mcpServers = useRef([]);
  // Project agents (subagent delegation personas). Feeds the @-mention
  // popup's Agents section and the leading @agent <task> direct dispatch.
  const agents = useRef([]);
  // Tool authorization state — same shape as SettingsProject shellAuth etc.
  // { shell: { mode, allowlist }, file: { mode, allowlist }, subagent: { mode, allowlist }, ask_user: { mode } }
  const toolAuth = useRef({});
  // MCP authorization (layered, decisions §18): the shared gate plus the
  // persisted per-server / per-tool override maps from GET
  // /api/tools/authorization. Feeds the MCP Off/Ask/Allow segments in
  // the tools card; writes go through state._saveMcpAuth.
  // { mode, allowlist, servers: { <slug>: { mode, allowlist? } }, tools: { <composed>: { mode } } }
  const mcpAuth = useRef({ mode: 'ask', allowlist: [], servers: {}, tools: {} });
// Composer keyboard default (app-level Chat defaults). When true, Enter
// inserts a newline; Ctrl/Cmd+Enter sends. Ref-backed so the hot-path
// key handler reads the live value without re-rendering.
const enterForNewlineRef = useRef(true);
// App-level "auto-retry failed sends" default (on by default). Read
// on the send hot path so failed turns can re-run without a render.
const autoRetryRef = useRef(true);
// App-level composer file-button style ("glass orb" vs the flat circle).
// Read by the FileToolbar on render, so it lives in render state
// (the initial load below seeds it from the app settings).
const [fileOrb, setFileOrb] = useState(FILE_ORB_DEFAULT);
// Which optional tools the composer draws (app-level Chat defaults). Render
// state like `fileOrb`: the composer row's JSX is what reads them, and a
// switch flipped in Settings must show up when the chat repaints. Defaults to
// "both shown" until the settings read lands, so a slow fetch never makes a
// button flicker out and back.
const [composerTools, setComposerTools] = useState(() => Object.assign({}, COMPOSER_TOOLS_DEFAULT));
  const reconnect = useRef({ active: false, attempts: 0, timer: null, stopped: false, partialText: '' });
// The catch-up sync of the live-events effect below. Stream recovery and the
// chat load call it to sync right away.
const kickSync = useRef(null);
  // Per-chat run markers (session.js) — documented where they are used:
  //   watchingStableTicks  reload follow poll (reconcileRunningChat) settles
  //                        a silent `running` flag instead of looping;
  //   liveRun              follower live socket (`/api/chats/:id/live`),
  //                        tells a quiet-but-live run from a torn flag;
  //   runSettled           keeps a torn run settled until a new turn lands,
  //                        so the stale server flag cannot flip it back.
  const watchingRun = useRef(false);
  // Chat + provider WILL data. These were formerly dual (ref + useState)
  // to drive whole-view re-renders; nothing renders from them, so they
  // live only here and are exposed on `state` as plain accessors.
  const chat = useRef(null);
  const providers = useRef([]);
  const providerCredit = useRef(null);

  // ---- The mutable `state` bag for the imperative modules ----
  // The chat is imperative by design (DOM writes for the stream, transcript,
  // model picker, tool cards). `state` is the single data bag those modules
  // share. It is created ONCE per mount (lazily below) with accessor
  // properties backed by the refs above, so:
  //   - `state.<field>` reads the live value on demand (no re-render);
  //   - `state.<field> = v` writes it in place (no re-render);
  //   - ad-hoc dynamic props helpers assign (state.recentModels,
  //     state.providerCredit, …) PERSIST across renders instead of being
  //     wiped when the object used to be rebuilt every render.
  // Only `state.props` is refreshed each render below so a chat/project
  // change without remount keeps the new identity. The few values that
  // actually drive JSX (imageAttachments, composerText, runningVisible, …)
  // live in useState and are returned separately — `state` never triggers
  // a render.
  const stateRef = useRef(null);
  if (!stateRef.current) {
    stateRef.current = {
      props: { projectDir, chatId },
      _setRunningVisible: setRunningVisible,
      _kickSync: () => { if (kickSync.current) kickSync.current(); },
      // Resume the eager older-history drain. It deliberately bails while a
      // run is in flight (the tail is being written right now), and nothing
      // restarted it once the run ended — so older history only appeared when
      // the user scrolled to the top. Called on run_end.
      _drainOlderMessages: () => {
      const pager = session.current.pager;
      if (pager && pager.hasMore && pager.beforeSeq !== null) {
      loadAllOlderMessages(state, refs, pager).catch(() => {});
      }
      },
      get chat() { return chat.current; },
      set chat(v) { chat.current = v; },
      get providers() { return providers.current; },
      set providers(v) { providers.current = Array.isArray(v) ? v : []; },
      get imageAttachments() { return imageAttachmentsRef.current; },
      set imageAttachments(v) { imageAttachmentsRef.current = v; },
      // The per-chat session itself, for code that must detect a chat
      // switch across an await (compare identities, not props).
      get session() { return session.current; },
      get messages() { return session.current.messages; },
      set messages(v) {
      const next = freezeMessagesInDev(Array.isArray(v) ? v : []);
      session.current.messages = next;
      setTranscriptMessages(next);
      },
      get models() { return models.current; },
      set models(v) { models.current = v; },
      get liveByProvider() { return liveByProvider.current; },
      set liveByProvider(v) { liveByProvider.current = v; },
      get prompts() { return prompts.current; },
      set prompts(v) { prompts.current = v; },
      get pickerFilter() { return pickerFilter.current; },
      set pickerFilter(v) { pickerFilter.current = v; },
      get systemPrompt() { return systemPrompt.current; },
      set systemPrompt(v) { systemPrompt.current = v; },
      get tools() { return tools.current; },
      set tools(v) { tools.current = v; },
      get agentFiles() { return agentFiles.current; },
      set agentFiles(v) { agentFiles.current = v; },
      get skills() { return skills.current; },
      set skills(v) { skills.current = v; },
      get mcpServers() { return mcpServers.current; },
      set mcpServers(v) { mcpServers.current = v; },
      get agents() { return agents.current; },
      set agents(v) { agents.current = Array.isArray(v) ? v : []; },
      get usedTools() { return session.current.usedTools; },
      set usedTools(v) { session.current.usedTools = v instanceof Set ? v : new Set(v || []); },
      get transcriptNextSeq() { return session.current.transcriptNextSeq; },
      set transcriptNextSeq(v) { session.current.transcriptNextSeq = v; },
      get nextLiveSeq() { return session.current.nextLiveSeq; },
      set nextLiveSeq(v) { session.current.nextLiveSeq = v; },
      get _persistedModelPair() { return persistedModelPair.current; },
      set _persistedModelPair(v) { persistedModelPair.current = v; },
      get streaming() { return streaming.current; },
      set streaming(v) { streaming.current = v; },
      reconnect: reconnect.current,
      get watchingRun() { return watchingRun.current; },
      set watchingRun(v) { watchingRun.current = v; },
      get watchingStableTicks() { return session.current.watchingStableTicks; },
      set watchingStableTicks(v) { session.current.watchingStableTicks = v; },
      get liveRun() { return session.current.liveRun; },
      set liveRun(v) { session.current.liveRun = v && typeof v === 'object' ? v : emptyLiveRun(); },
      get runSettled() { return session.current.runSettled; },
      set runSettled(v) { session.current.runSettled = v; },
      get providerCredit() { return providerCredit.current; },
      set providerCredit(v) { providerCredit.current = v; },
      get toolAuth() { return toolAuth.current; },
      set toolAuth(v) { toolAuth.current = v instanceof Object && !Array.isArray(v) ? v : {}; },
      get mcpAuth() { return mcpAuth.current; },
      set mcpAuth(v) { mcpAuth.current = (v instanceof Object && !Array.isArray(v)) ? v : { mode: 'ask', allowlist: [], servers: {}, tools: {} }; },
get enterForNewline() { return enterForNewlineRef.current; },
set enterForNewline(v) { enterForNewlineRef.current = !!v; },
get autoRetry() { return autoRetryRef.current; },
set autoRetry(v) { autoRetryRef.current = !!v; }
};
}
/** @type {ChatState} */
const state = stateRef.current;
// ---- state._* callbacks index ----------------------------------
// Callbacks are (re)assigned on every render, each next to the code it
// wraps, so they close over the current props. Types and groups are in the
// ChatState typedef at the top of this file. Where each group is assigned:
//   run / stream        _setRunningVisible, _kickSync, _drainOlderMessages
//                       (bag literal above); _setCustomActions (below);
//                       _runCustomAction, _runRestartCommand, _retryFailedTurn
//   transcript / view   _renderTranscript, _reconcileTranscript,
//                       _updateSetupVisibility
//   chat / picker       _updateChat, _onChatChanged, _onLiveModels,
//                       _openModelPicker, _onPickerPick, _onRefreshAllProviders
//   composer sync       _setComposerText, _setImageAttachments (below)
//   tools / skills      _updateToolsCard, _toggleTool, _toggleToolGroup,
//                       _toggleAgentFiles, _toggleSkills, _toggleSkill,
//                       _onSkillsChanged, _onSkillSaveError
//   authorization       _saveToolAuth, _saveMcpAuth, _applyChatAuthResponse
//   MCP server start    _startMcpServer, _reloadMcpServer, _reloadMcpServerRefresh
state.props = { projectDir, chatId };
state.customActions = customActions;
state._setComposerText = setComposerText;
state._setImageAttachments = setImageAttachments;
state._setCustomActions = (actions) => {
const next = Array.isArray(actions) ? actions : [];
if (sameCustomActions(state.customActions || [], next)) return;
state.customActions = next;
setCustomActions(next);
};

  const chatSwitcherTrigger = useRef(null);
  const chatSwitcherPop = useRef(null);

  // Imperative render/pin flags must share one bag across Preact renders.
  const refsRef = useRef(null);
  if (!refsRef.current) refsRef.current = {
    back, chatName, chatMeta, usageSummaryRef, usageSummary: usageSummaryRef, providerCreditRef,
    setupCard, transcript,
    liveTailStore, transcriptState: state,
    thinkingLevel, thinkingLevelCustom, maxOutputTokens,
    promptInput, imageInput, draftSaveTimer, sendBtn, stopBtn, status,
    jumpBtn, scrollNav, toolsCard, agentFilesCard, skillsCard,
    pinnedToBottom, pendingCount,
    chatSwitcherTrigger, chatSwitcherPop,
    _draftVersion: 0,
    _autoresize: () => autoresize({ promptInput })
  };
  const refs = refsRef.current;
  const [meter, setMeter] = useState(null);
  const { providerId, modelId } = picker.value || {};
  const codex = providerId === 'codex' || state.providers.some(p => p?.id === providerId && p?.type === 'codex');
  const allowAudio = codex && state.liveByProvider[providerId]?.some(row => row.id === modelId && row.inputModalities?.includes('audio')) === true;
  useEffect(() => {
    setMeter(null);
    state.contextMeter = null;
    updateUsageSummary(state, null, refs);
    if (!codex || !modelId || !projectDir || !chatId) return;
    let controller;
    async function refresh(event) {
      if (event && (event.detail.providerId !== providerId || event.detail.modelId !== modelId)) return;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const query = new URLSearchParams({ projectId: projectDir, chatId, providerId, modelId });
      const result = await fetchJson('/api/model-preferences?' + query, { signal }).catch(() => null);
      if (signal.aborted || result?.status !== 200) return;
      const { effective, meta } = result.body;
      const tokens = Number(effective?.contextWindow ?? meta?.contextWindow);
      const next = Number.isSafeInteger(tokens) && tokens > 0 ? { providerId, modelId, tokens } : null;
      state.contextMeter = next;
      setMeter(next);
      updateUsageSummary(state, null, refs);
    }
    refresh();
    window.addEventListener('context-window-saved', refresh);
    return () => {
      controller.abort();
      window.removeEventListener('context-window-saved', refresh);
    };
  }, [projectDir, chatId, providerId, modelId, codex, state, refs]);
  refs.mcpAppContext = { projectDir, chatId };

  // ---- Bound action creators --------------------------------
  // Most actions need to be stable (so the same identity is
  // passed to the JSX on every render). They only close over
  // refs, `state`, `refs`, and `updateChatBound`, so their
  // useCallback deps shrink to the props/identities that can
  // actually change: projectDir/chatId and updateChatBound.

  const refreshCustomActions = useCallback(async () => {
    if (!projectDir) return;
    try {
      const response = await fetchJson('/api/actions?projectDir=' + encodeURIComponent(projectDir));
if (response.status === 200 && Array.isArray(response.body && response.body.actions)) {
state._setCustomActions(response.body.actions);
}
} catch { /* keep the last known action list */ }
  }, [projectDir]);

  // applyChatAuthResponse(body) — fold a chat-scoped authorization view
  // (GET /api/tools/authorization?chatId=… or the PUT response) into the
  // `toolAuth` / `mcpAuth` refs the two chat surfaces render from.
  //
  // `chat` is the chat's own override map; keeping it on state lets the
  // card and the popup label a row as pinned by this chat rather than
  // inherited. The effective modes in `body.tools` / `body.mcp` are what
  // the segments show, so both surfaces follow chat-over-project
  // precedence without re-deriving it.
  function applyChatAuthResponse(body) {
    if (!body || typeof body !== 'object') return;
    const chatOverrides = (body.chat && typeof body.chat === 'object') ? body.chat : null;
    const t = body.tools;
    if (t && typeof t === 'object') {
      const auth = {};
      for (const name of Object.keys(t)) {
        if (!t[name]) continue;
        auth[name] = {
          mode: t[name].mode || 'ask',
          allowlist: Array.isArray(t[name].allowlist) ? t[name].allowlist : []
        };
      }
      // Binary-mode tool: only the off / ask values are meaningful.
      if (t.ask_user) auth.ask_user = { mode: t.ask_user.mode === 'off' ? 'off' : 'ask' };
      toolAuth.current = auth;
    }
    const m = body.mcp;
    if (m && typeof m === 'object') {
      const prev = mcpAuth.current;
      mcpAuth.current = {
        source: m.source,
        share: m.share,
        mode: m.mode || prev.mode,
        allowlist: Array.isArray(m.allowlist) ? m.allowlist : prev.allowlist,
        servers: (m.servers && typeof m.servers === 'object') ? m.servers : prev.servers,
        tools: (m.tools && typeof m.tools === 'object') ? m.tools : prev.tools
      };
    }
    // Stash the raw per-chat overrides for the surfaces' "this chat only"
    // affordance. `state`-level (not a ref) because it is display-only.
    state._chatAuthOverrides = chatOverrides;
  }
  state._applyChatAuthResponse = applyChatAuthResponse;
  // patchChatDraft(projectDir, chatId, draft, draftAttachments)
//
// PATCH a draft onto a chat identified explicitly, not through the
// currently mounted `projectDir`/`chatId`. Needed when flushing the
// composer on a chat switch: at that point `state.props` already points
// at the chat the user moved to, so `updateChatBound` would write the
// outgoing text into the wrong chat.
function patchChatDraft(targetProjectDir, targetChatId, draft, draftAttachments) {
return fetchJson('/api/chats/' + encodeURIComponent(targetChatId), {
method: 'PATCH',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
projectDir: targetProjectDir,
draft: draft || '',
draftAttachments: Array.isArray(draftAttachments) && draftAttachments.length ? draftAttachments : null
})
});
}
  const updateChatBound = useCallback(async (patch) => {
    if (!projectDir || !chatId) return;
    const safePatch = Object.assign({}, patch || {});
    if (Object.prototype.hasOwnProperty.call(safePatch, 'draftAttachments') && Array.isArray(safePatch.draftAttachments)) {
      safePatch.draftAttachments = toPublicImageAttachments(safePatch.draftAttachments);
    }
    // Keep writes in invocation order on the server as well as in the UI.
    // A field's older echo cannot replace a newer optimistic choice, even
    // when the newer PATCH is still waiting in this queue.
    let session = state._chatSaveSession;
    if (!session || session.projectDir !== projectDir || session.chatId !== chatId) {
    session = { projectDir, chatId, tail: Promise.resolve(), seq: 0, latest: new Map() };
    state._chatSaveSession = session;
    }
    const patchKeys = Object.keys(safePatch);
    const responseKeys = patchKeys.includes('promptId') ? patchKeys.concat('promptSnapshot') : patchKeys;
    const ticket = ++session.seq;
    for (const key of responseKeys) session.latest.set(key, ticket);
    const request = session.tail.then(() => fetchJson('/api/chats/' + encodeURIComponent(chatId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ projectDir }, safePatch))
    }));
    session.tail = request.catch(() => {});
    const r = await request;
    // Persist to the original chat, but never apply a late acknowledgement
    // (including a queued skill save) to the chat now mounted in this hook.
    if (state.props.projectDir !== projectDir || state.props.chatId !== chatId) return r.status === 200;
    if (r.status !== 200) {
    if (status.current) status.current.textContent = 'HTTP ' + r.status;
    return false;
    }
    // The response contains the entire chat, but it acknowledges only the
    // fields we wrote. Unrelated metadata can contain older model/draft data.
    const acknowledged = {};
    for (const key of responseKeys) {
    if (session.latest.get(key) === ticket && Object.prototype.hasOwnProperty.call(r.body.chat, key)) {
      acknowledged[key] = r.body.chat[key];
    }
    }
    const acknowledgedKeys = Object.keys(acknowledged);
    if (!acknowledgedKeys.length) return true;
    state.chat = Object.assign({}, state.chat, acknowledged);
    if (acknowledgedKeys.every((key) => key === 'draft' || key === 'draftAttachments')) return true;
    if (acknowledgedKeys.includes('providerId') || acknowledgedKeys.includes('modelId')) {
    state._persistedModelPair = (r.body.chat.providerId || '') + '|' + (r.body.chat.modelId || '');
    }
    updateMetaLine(refs, state);
    refreshProviderCredit(state, refs);
    syncPickerState();
    // The chat record just changed server-side: let the head reconcile
    // the elements that read from it. This is what lands the thinking
    // dropdown on the newly stored level (a known level shows its label
    // and closes the free-form field; a custom number keeps it open).
    if (typeof state._onChatChanged === 'function') state._onChatChanged();
    return true;
  }, [projectDir, chatId]);

  function updateModelTriggerLocal() {
    // The trigger is now rendered declaratively by ModelPickerField, so
    // there is no imperative DOM to patch. Keep the thinking-level select
    // in sync with the active provider/model descriptor instead.
    syncThinkingSelect(refs, state);
  }
  // Rebuild the atomic props snapshot rendered by ModelPickerField.
  function syncPickerState() {
    const c = state.chat;
    setPicker((current) => ({
      models: modelsForPicker(state),
      providers: state.providers.map((p) => p && p.id).filter(Boolean),
      value: (c && c.providerId && c.modelId)
        ? { providerId: c.providerId, modelId: c.modelId }
        : null,
      pinned: loadPinned(),
      recent: loadRecent(state),
      open: current.open
    }));
  }

// Open the picker synchronously so a tap never waits on the network —
// the recent-model fetch would otherwise hold the popover behind a DB
// round-trip on the slow path. Surface the sheet with whatever models we
// already have (project slugs + any live catalog already fetched), then
// refresh the Recent section in the background and land it in one render
// once the request resolves. Only reveal a fresh Recent row if this open
// is still the latest one (the user may have closed / reopened meanwhile).
function openPickerWithFreshRecent() {
const request = ++pickerOpenRequest.current;
const projectAtRequest = state.props && state.props.projectDir;
const c = state.chat;
setPicker({
models: modelsForPicker(state),
providers: state.providers.map((p) => p && p.id).filter(Boolean),
value: (c && c.providerId && c.modelId)
? { providerId: c.providerId, modelId: c.modelId }
: null,
pinned: loadPinned(),
recent: loadRecent(state),
open: true
});
// Fire-and-forget the server-backed Recent refresh. It lands in a later
// render only if the picker is still open for the same project.
loadRecentFromServer(state).then((refreshed) => {
if (!refreshed || request !== pickerOpenRequest.current || !state.props || state.props.projectDir !== projectAtRequest) return;
const c2 = state.chat;
setPicker((current) => {
if (!current.open) return current;
return {
...current,
models: modelsForPicker(state),
providers: state.providers.map((p) => p && p.id).filter(Boolean),
value: (c2 && c2.providerId && c2.modelId)
? { providerId: c2.providerId, modelId: c2.modelId }
: current.value,
pinned: loadPinned(),
recent: loadRecent(state)
};
});
});
}

  // Wire the model-picker's onChatChanged hook so the head
  // elements re-render when updateChat fires.
  state._onChatChanged = () => updateModelTriggerLocal();
  // Re-sync the thinking dropdown when live model data arrives —
  // provider-reported descriptors replace the seeded/fallback options.
  state._onLiveModels = () => { syncThinkingSelect(refs, state); syncPickerState(); };
  state._openModelPicker = () => { openPickerWithFreshRecent(); };
  // The empty-state card in the picker can fire the same refresh
  // the head's ↻ button does, but it lives inside the picker
  // module (which doesn't import the hook), so we expose the
  // bound callback here.
  state._onRefreshAllProviders = () => refreshAllProviders(state, refs);
  // Re-render the tools card when a tool is marked as used (called
  // from the SSE stream handler). This swaps the DOM subtree in
  // place so the "used" badge appears without a full transcript
  // rebuild. The composer ToolPopup renders the same ref-backed data, so
  // bump its stamp too: markToolUsed only calls this, and without the bump
  // an open popup never showed the "used" dot of a tool called mid-turn.
  state._updateToolsCard = () => {
    if (refs.toolsCard.current && refs.toolsCard.current.parentNode) {
      const fresh = buildToolsCard(state);
      refs.toolsCard.current.parentNode.replaceChild(fresh, refs.toolsCard.current);
      refs.toolsCard.current = fresh;
    }
    setToolDataStamp((v) => v + 1);
  };

  state._runCustomAction = (action) => runCustomAction(action, state, refs);
state._runRestartCommand = () => runRestartCommand(state, refs, {
clearComposerDraft: () => clearComposerDraft(projectDir, chatId, refs, updateChatBound),
setImageAttachments
});
const send = useCallback(async () => {
try {
await sendTurn(state, refs, {
        clearComposerDraft: () => clearComposerDraft(projectDir, chatId, refs, updateChatBound),
        setImageAttachments
      });
    } finally {
      // sendTurn clears the textarea on success, restores it on 409, and
      // clears it for direct tool runs. Re-read after it settles so the
      // send button's disabled state matches the actual composer content.
      setComposerText(refs.promptInput.current ? refs.promptInput.current.value : '');
    }
  }, [projectDir, chatId, updateChatBound]);

  const onToggleTool = useCallback(async (name, next) => {
    const saving = toggleTool(name, next, state, refs, updateChatBound);
    // The composer ToolPopup renders its tree from `state.tools`, which is
    // a mutable bag value — toggling a tool rewrites `state.tools` but does
    // not itself re-render ChatView, so the popup would keep showing a stale
    // tree (stale half-check / expanded groups). Bump the stamp so the popup
    // re-renders and recomputes its groups from the new filter.
    setToolDataStamp((v) => v + 1);
    const ok = await saving;
    setToolDataStamp((v) => v + 1);
    if (ok !== false) refreshSystemPrompt(state, refs);
  }, [updateChatBound]);
  const onToggleToolGroup = useCallback(async (names, next) => {
    const saving = toggleToolGroup(names, next, state, refs, updateChatBound);
    setToolDataStamp((v) => v + 1);
    const ok = await saving;
    setToolDataStamp((v) => v + 1);
    if (ok !== false) refreshSystemPrompt(state, refs);
    return ok;
  }, [updateChatBound]);
  const onToggleAgentFiles = useCallback((next) => {
    toggleAgentFiles(next, state, refs, updateChatBound, () => refreshSystemPrompt(state, refs));
    // Agent files live in the ref-backed state bag, so changing them
    // needs an explicit render stamp for the composer ToolPopup.
    setToolDataStamp((v) => v + 1);
  }, [updateChatBound]);
  // One file row, one file: the group toggle above stays the all-on /
  // all-off shortcut, but a row switch must never move its siblings.
  const onToggleAgentFile = useCallback((name, next) => {
    if (!name) return;
    toggleAgentFile(name, next, state, refs, updateChatBound, () => refreshSystemPrompt(state, refs));
    setToolDataStamp((v) => v + 1);
  }, [updateChatBound]);
  const onToggleSkills = useCallback((next) => {
    toggleSkills(next, state, refs, updateChatBound, () => refreshSystemPrompt(state, refs));
  }, [updateChatBound]);
  // One skill row, one skill: the family toggle above stays available for
  // "all on / all off", but a row switch must never move its siblings.
  const onToggleSkill = useCallback((id, next) => {
    if (!id) return;
    toggleSkill(id, next, state, refs, updateChatBound, () => refreshSystemPrompt(state, refs));
  }, [updateChatBound]);
  const onCancelRunning = useCallback(() => {
    setPendingRetry(null);
    return cancelRunningChat(state, refs);
  }, [projectDir, chatId]);
  const onPickerPickBound = useCallback((selection, legacyModelId) => {
    const providerId = selection && typeof selection === 'object' ? selection.providerId : selection;
    const modelId = selection && typeof selection === 'object' ? selection.modelId : legacyModelId;
    if (!providerId || !modelId) return;
    setPickerOpen(false);
    if (state.chat && state.chat.providerId === providerId && state.chat.modelId === modelId) return;
    touchRecent(state, providerId, modelId);
    const patch = { providerId, modelId, thinkingLevel: '' };
    const next = Object.assign({}, state.chat, patch);
    state.chat = next;
    setPicker((current) => ({
      ...current,
      value: { providerId, modelId },
      recent: loadRecent(state),
      open: false
    }));
    syncThinkingSelect(refs, state);
    refreshProviderCredit(state, refs);
    updateChatBound(patch);
  }, [updateChatBound]);
  state._onPickerPick = onPickerPickBound;
  state._updateChat = updateChatBound;

  // Imperative-to-declarative bridge: the modules in this folder
  // call `state._renderTranscript()` to ask the main view to
  // sync the transcript. Preact's virtualized `TranscriptView` owns
  // message/tool row rendering via `transcriptMessages` + `liveTailStore`;
  // `state._renderTranscript` syncs the reactive snapshot and updates
  // the prompt-profile switch.
  const renderTranscriptBound = useCallback(() => {
    refreshHeaderCards(state, refs);
    syncAgentNetwork(state);
    setTranscriptMessages(session.current.messages);
    updateSwitch(activeProfileId(state), refs);
  }, []);
  state._renderTranscript = renderTranscriptBound;
  // Incremental reconcile: push the latest immutable message array to
  // TranscriptView so Preact diffs only the changed/visible virtual rows.
  state._reconcileTranscript = renderTranscriptBound;
  state._liveTailStore = liveTailStore;
  state._retryFailedTurn = (payload) => retryFailedTurn(state, refs, payload);
  state._updateSetupVisibility = () => updateSetupVisibility(state, refs);
  state._toggleTool = onToggleTool;
  state._toggleToolGroup = onToggleToolGroup;
  state._toggleAgentFiles = onToggleAgentFiles;
  state._toggleAgentFile = onToggleAgentFile;
  state._toggleSkills = onToggleSkills;
  state._toggleSkill = onToggleSkill;
  state._onSkillsChanged = () => setToolDataStamp((v) => v + 1);
  state._onSkillSaveError = (message) => setChatStatus(refs, message, 'error');

  // Save tool authorization (Off/Ask/Allow) for THIS CHAT (decisions §17).
  //
  // The chat's Tools card and the composer tool popup both write here: the
  // choice belongs to the chat and is stored on the chat record, never in
  // the project's `.mouaif.json`. Project-wide modes are changed in
  // Settings → Project, which is the only writer of the project file.
  //
  // `mode: null` clears this chat's override for that tool, so the row
  // falls back to the project / app value.
  // Both kinds of edit replace the same chat record. Serialize the requests,
  // not just their echoes, and render only the last complete view.
  function queueAuthWrite(save) {
    const current = () => state.props.projectDir === projectDir && state.props.chatId === chatId;
    const write = (state._authWrites || Promise.resolve()).then(async () => {
      if (!projectDir || !chatId || !current()) return false;
      let response;
      let ok = false;
      try {
        response = await save();
        if (response.status !== 200 || !response.body) throw new Error('HTTP ' + response.status);
        ok = true;
      } catch (error) {
        if (!current()) return false;
        if (status.current) status.current.textContent = 'Tool permission was not saved: ' + error.message;
        response = await fetchJson(chatAuthUrl(projectDir, chatId)).catch(() => null);
      }
      if (!current()) return false;
      if (state._authWrites === write) {
        if (response?.status === 200 && response.body) applyChatAuthResponse(response.body);
        if (state._updateToolsCard) state._updateToolsCard();
        setAuthStamp((n) => n + 1);
        refreshSystemPrompt(state, refs);
      }
      return ok;
    }).catch(() => false);
    state._authWrites = write;
    return write;
  }

  state._saveToolAuth = (tool, mode, allowlist) => {
    const entry = mode == null ? null : { mode, allowlist };
    return queueAuthWrite(() => saveChatToolAuthorization(projectDir, chatId, { native: { [tool]: entry } }));
  };
  state._saveMcpAuth = (patch) => {
    if (!patch || typeof patch !== 'object') return Promise.resolve(false);
    return queueAuthWrite(() => saveChatMcpAuthorization(projectDir, chatId, patch));
  };

  // Start an MCP server on demand from the chat tools tree's reload
  // control, then refresh both the servers list (status flips to ready)
  // and the tool catalog (its tools become live) and re-render the card
  // in place. A disabled (auth `off`) server is skipped — callTool would
  // refuse it; the reload control is only shown for enabled-but-stopped
  // servers anyway. Returns a boolean so the caller can show busy state.
  // A failed start records the server's error message in
  // `state._mcpStartErrors[serverId]` so both tree surfaces can show why
  // under the row. Without it a broken command (e.g. `uvx -y <npm pkg>`)
  // just repainted the row as "stopped" and the start button looked dead.
  state._mcpStartErrors = state._mcpStartErrors || {};
  state._reloadMcpServer = async (serverId) => {
    const d = projectDir;
    if (!d || !serverId) return false;
    try {
      const r = await fetchJson('/api/mcp/servers/' + encodeURIComponent(serverId) + '/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir: d })
      });
      if (r.status !== 200) {
        state._mcpStartErrors[serverId] = (r.body && r.body.error) || ('Start failed (HTTP ' + r.status + ')');
        return false;
      }
      delete state._mcpStartErrors[serverId];
      return true;
    } catch (e) {
      state._mcpStartErrors[serverId] = 'Start failed: ' + ((e && e.message) || 'network error');
      return false;
    }
  };
  state._reloadMcpServerRefresh = async () => {
    const d = projectDir;
    if (!d) return;
    // Fresh servers list (status ready/stopped) + fresh catalog so the
    // tree reflects the started server's live tools.
    const [rSrv, rTools] = await Promise.all([
      fetchJson('/api/mcp/servers?projectDir=' + encodeURIComponent(d)),
      fetchJson('/api/tools/list?projectDir=' + encodeURIComponent(d))
    ]);
    if (rSrv.status === 200 && Array.isArray(rSrv.body.servers)) mcpServers.current = rSrv.body.servers;
    if (rTools.status === 200 && Array.isArray(rTools.body.tools)) {
      tools.current = Object.assign({}, tools.current, { catalog: rTools.body.tools, view: rTools.body.toolView || null });
    }
    setToolDataStamp((v) => v + 1);
    if (state._updateToolsCard) state._updateToolsCard();
  };

  // Start a stopped-but-enabled MCP server from a tool tree's reload
  // control, with the busy marker both tree surfaces render. The chat
  // tools card routes through this too, so the popup's control cannot
  // drift into a dead button again: the popup rendered ToolTree without
  // an `onReloadServer` handler, which left its "…" control doing
  // nothing at all.
  state._startMcpServer = async (serverId) => {
  const d = projectDir;
  if (!d || !serverId || mcpStartBusy) return false;
  setMcpStartBusy(serverId);
  // Mirror the in-flight id onto `state` as well. The tools card rebuilds its
  // group list from scratch on every toggle/refresh, so a busy flag living only
  // on the group object was thrown away mid-start — the row repainted as idle,
  // the spinner never showed, and a second start could fire for the same server.
  // The synchronous mirror lets the rebuild seed `reloadBusy` before re-render.
  state._mcpStartBusyServerId = serverId;
  try {
  const ok = await state._reloadMcpServer(serverId);
  // Refresh either way: a failed start still leaves the row showing
  // why (stopped / no tools) instead of a stale ready state.
  await state._reloadMcpServerRefresh();
  return ok;
  } finally {
  state._mcpStartBusyServerId = null;
  setMcpStartBusy(null);
  }
  };

  // ---- Initial load ----------------------------------------
  useEffect(() => {
    let cancelled = false;
    state.awaitingHistory = true;
    state._skillSaveSession = null;
    state._skillSavePending = false;
    // Fold any pin lists an older build wrote per project onto the shared one
    // before the picker reads them (it renders from `loadPinned()`).
    migrateProjectScopedBookmarks();
    const el = transcript.current;
    const finishCatalogLoad = () => {
    if (cancelled || !tools.current.loading) return;
    tools.current.loading = false;
    state._updateToolsCard();
    };
    async function load() {
    if (!projectDir || !chatId) return;
      try {
        // Only the chat record and its first page of messages are needed to
        // draw rows, so the transcript paints as soon as those two arrive.
        // Everything else (models, prompts, system prompt, MCP servers,
        // authorization, …) is requested in parallel and fills the header
        // cards and the composer controls when it lands. The two transcript
        // requests may already be in flight from boot (chatPrefetch.js).
        const prefetched = takePrefetchedChat(projectDir, chatId);
        const pChat = prefetched ? prefetched.chat : fetchJson(chatUrl(projectDir, chatId));
        const pMsgs = prefetched ? prefetched.messages : fetchJson(chatMessagesUrl(projectDir, chatId));
        const pRest = Promise.all([
loadModels(projectDir),
fetchJson('/api/ai/models/providers'),
fetchJson('/api/prompts?projectDir=' + encodeURIComponent(projectDir)),
fetchJson('/api/chats/' + encodeURIComponent(chatId) + '/system-prompt?projectDir=' + encodeURIComponent(projectDir)),
fetchJson('/api/mcp/servers?projectDir=' + encodeURIComponent(projectDir)),
fetchJson('/api/agents?projectDir=' + encodeURIComponent(projectDir)),
fetchJson('/api/actions?projectDir=' + encodeURIComponent(projectDir)),
loadApp({ force: true }).catch(() => null)
]);
        // Fetch the authorization view for THIS CHAT: the effective modes
        // (chat override → project → app) plus the raw per-chat maps, which
        // the tools card and the tool popup use to label a row as pinned by
        // this chat. A project-scoped read would show the project modes and
        // silently misreport every chat-level override.
        const pAuth = fetchJson(chatAuthUrl(projectDir, chatId)).catch(() => null);
        // An early return below (chat not found, chat switched) must not
        // leave this rejection unhandled.
        pRest.catch(() => {});
        const [rChat, rMsgs] = await Promise.all([pChat, pMsgs.catch(() => null)]);
        // The tool catalog is the ONE chat-load request that is not fast
        // to resolve: GET /api/tools/list auto-starts every configured MCP
        // server that isn't already running (see docs/features/mcp.md), which
        // on a cold start spawns child processes and can take seconds on the
        // first chat open after a restart. It is fetched in the background
        // further down, and the tools card swaps in once it resolves.
        if (cancelled) return;
        if (rChat.status !== 200) {
          if (status.current) status.current.textContent = 'chat not found';
          syncPickerState();
          return;
        }
        // Only a valid page can establish an empty chat. A retry restarts
        // this effect, not the view, so early composer edits stay intact.
        if (rMsgs?.status !== 200 || !Array.isArray(rMsgs.body?.messages)) return setHistoryFailed(true);
        state.awaitingHistory = false;
        const c = rChat.body.chat;
        state.chat = c;
        // Text and images are one draft. Never mix a new caption with old
        // attachments, even if an early edit was subsequently cleared.
        if (!refs._draftVersion && promptInput.current && !promptInput.current.value) {
          if (typeof c.draft === 'string' && c.draft) {
            promptInput.current.value = c.draft;
            setComposerText(c.draft);
            autoresize(refs);
          }
          if (Array.isArray(c.draftAttachments) && c.draftAttachments.length) {
            setImageAttachments(c.draftAttachments);
          }
        }
persistedModelPair.current = (c.providerId || '') + '|' + (c.modelId || '');
// Seed THIS chat's session from the first page. `cancelled` was checked
// above, so the session on the ref is the one this load belongs to.
const sess = session.current;
sess.messages = freezeMessagesInDev(rMsgs.body.messages);
state.costSnapshot = costSnapshot(rMsgs.body);
state.attributedCost = 0;
// Seed the backward-pagination cursor from the windowed first page. The
// newest page paints first; the background drain below then loads every
// older page, so the whole transcript ends up in memory.
sess.pager = createPager();
recordInitialPage(sess.pager, rMsgs.body);
// Seed the append cursor so the first 1 s tick is a no-op. The windowed
// first page still carries nextSeq (the authoritative total), so tail
// syncs continue to work unchanged. The seqs already held are derived
// from `sess.messages` by the merge (msgMerge.js heldSeqs), so there is
// no separate seen-set to seed.
sess.transcriptNextSeq = typeof rMsgs.body.nextSeq === 'number'
? rMsgs.body.nextSeq
: nextServerMessageIndex(state);
sess.nextLiveSeq = 0;
        // Tool catalog starts empty; the background fetch below fills it
        // in so the initial transcript render is never blocked on MCP
        // cold-start. filter comes straight off the chat.
        tools.current = {
        catalog: [], loading: true,
        filter: Array.isArray(c.tools) ? c.tools.slice() : null
        };
        if (chatName.current) chatName.current.textContent = c.title || chatId;
        // Don't expose the previous chat's controls or temporary empty
        // states while the header and the slower tool catalog are in flight.
        if (el) el.dataset.loadingHeader = c.promptSize === 'chat' ? 'plain' : 'prompt';
        renderTranscriptBound();

        const [rModels, rProviders, rPrompts, rSys, rMcp, rAgents, rActions, app] = await pRest;
        const authRes = await pAuth;
        // The awaits above are the last before we start writing per-chat UI
        // state. If the user switched chat/project while they were in flight
        // the cleanup has already set `cancelled`; without this re-check the
        // block below would clobber the newly loaded chat's composer,
        // thinking level, meta line, credit and picker with this stale
        // load's values.
        if (cancelled) return;
        // Composer keyboard default comes from the app-level Chat defaults
        // setting (default true = Enter inserts a newline). Falls back to true
        // when the app settings fetch failed or the key is absent.
const appSettings = (app && app.app) || {};
state.enterForNewline = typeof appSettings.enterForNewline === 'boolean' ? appSettings.enterForNewline : true;
state.autoRetry = typeof c.autoRetry === 'boolean'
? c.autoRetry
: (typeof appSettings.autoRetry === 'boolean' ? appSettings.autoRetry : true);
setFileOrb(fileOrbFromApp(app));
setComposerTools(composerToolsFromApp(app));
models.current = (rModels && Array.isArray(rModels.models)) ? rModels.models : [];
        state.providers = rProviders.status === 200 ? (rProviders.body.providers || []) : [];
        // Seed the per-provider live cache with the project-level
        // records. Live fetches overwrite these.
        liveByProvider.current = {};
        for (const m of models.current) {
          if (!m || !m.id || !m.provider) continue;
          const arr = liveByProvider.current[m.provider] || (liveByProvider.current[m.provider] = []);
          const rec = { id: m.id, label: m.label, contextWindow: m.contextWindow };
          if (m.thinking) rec.thinking = m.thinking;
          arr.push(rec);
        }
        pickerFilter.current = { q: '', provider: 'all' };
        prompts.current = rPrompts.status === 200 ? (rPrompts.body.prompts || []) : [];
        systemPrompt.current = rSys.status === 200 ? rSys.body : null;
        // Seed the agent-files card from the chat record and project
        // gate. The project-level setting is the master switch: when
        // the project has it `false` the per-chat toggle cannot enable.
        const projectGate = rSys.status === 200 ? rSys.body.projectAgentFiles : null;
        const afEnabled = rSys.status === 200 && typeof rSys.body.agentFilesEnabled === 'boolean'
          ? rSys.body.agentFilesEnabled
          : (projectGate === false ? false : (typeof c.agentFiles === 'boolean') ? c.agentFiles : true);
        const afAvailable = rSys.status === 200 && Array.isArray(rSys.body.agentFilesAvailable)
          ? rSys.body.agentFilesAvailable
          : (Array.isArray(rSys.body && rSys.body.agentFiles) ? rSys.body.agentFiles : []);
        agentFiles.current = {
          files: afAvailable.map(f => f.name),
          disabled: afAvailable.filter(f => f.chatDisabled).map(f => f.name),
          enabled: afEnabled,
          explicit: typeof c.agentFiles === 'boolean',
          projectLocked: projectGate === false  // project has it off → toggle locked
        };
        skills.current = skillStateFromResponse(rSys.status === 200 ? rSys.body : {}, c);
        mcpServers.current = rMcp.status === 200 && Array.isArray(rMcp.body.servers) ? rMcp.body.servers : [];
        agents.current = rAgents.status === 200 && Array.isArray(rAgents.body.agents) ? rAgents.body.agents : [];
state._setCustomActions(rActions.status === 200 && Array.isArray(rActions.body.actions) ? rActions.body.actions : []);

        if (authRes && authRes.status === 200) applyChatAuthResponse(authRes.body);

        // A custom entry belongs to the chat it was typed in: clear it
        // before the sync below, or the dropdown would reopen the
        // free-form field for a chat whose value is a plain preset.
        // (Clears the flag only — the field's visibility is the sync's
        // job, below.)
        commitThinkingCustom(refs);
        // Sync thinking level select after initial load — options come
        // from the provider's reported descriptor when available.
        syncThinkingSelect(refs, state);
        updateMetaLine(refs, state);
        updateUsageSummary(state, null, refs);
        refreshProviderCredit(state, refs);
        syncPickerState();

        // Tool catalog, MCP servers, agent files, skills, and authorization
        // live in refs for the imperative transcript renderer. Notify Preact
        // once after loading so ToolPopup receives those populated values,
        // and refresh the header cards in place (the rows are already up).
        setToolDataStamp((value) => value + 1);
        refreshHeaderCards(state, refs);
        if (el) delete el.dataset.loadingHeader;
        updateSwitch(activeProfileId(state), refs);
        // Eager backward pagination: after the first (newest) page paints,
        // keep fetching older pages in the background until the WHOLE
        // transcript is in memory, so the user can scroll to any point without
        // waiting for a page load. The newest page renders immediately; the
        // drainer progressively prepends the rest above it and preserves the
        // reading position. It skips itself while a turn is running (the tail
        // is being written server-side) and on any chat/project change.
        const drainPager = session.current.pager;
        if (drainPager && drainPager.hasMore && drainPager.beforeSeq !== null) {
            loadAllOlderMessages(state, refs, drainPager).catch(() => {});
        }
        // Fetch the tool catalog in the background. The transcript just
        // painted with the fast data; the MCP cold-start inside
        // /api/tools/list may take seconds, so don't let it hold up
        // anything the user is already looking at. When it resolves,
        // swap the tools card in place (MCP server groups + authorization
        // segments appear) and bump the stamp so the ToolPopup sees the
        // populated catalog. Fire-and-forget: a failure leaves the
        // empty-catalog card, as it would if the request had raced load.
        (function fetchToolsCatalogBackground() {
          if (cancelled) return;
          fetchJson('/api/tools/list?projectDir=' + encodeURIComponent(projectDir)).then((rTools) => {
            if (cancelled) return;
            // Keep the filter that is live NOW, not the one captured when
            // the chat loaded: the MCP cold start behind this request can
            // take seconds, and a checkbox the user flipped in the
            // meantime (or a used tool auto-checked by the stream) was
            // silently reverted when the catalog landed — the tree showed
            // the old selection while the PATCH had saved the new one.
            tools.current = {
            catalog: rTools.status === 200 && Array.isArray(rTools.body.tools) ? rTools.body.tools : [],
            filter: tools.current ? tools.current.filter : (Array.isArray(c.tools) ? c.tools.slice() : null),
            // The project's simplified tool view (categories for this list).
            view: (rTools.status === 200 && rTools.body.toolView) || null
            };
            setToolDataStamp((value) => value + 1);
            if (state._updateToolsCard) state._updateToolsCard();
          }).catch(finishCatalogLoad);
        })();
        // Fire live model fetches in the background (no await).
        (function fireLiveFetches() {
          const active = activeProviderId(state);
          if (active) refreshActiveProvider(state, refs).catch(() => {});
          // A configured CLI has a built-in default, even with no project models.
          // Ask for it rather than inventing a row when the binary is missing.
          for (const p of state.providers || []) {
            if (p?.id && p.id !== active && (!active || cliProvider(connectionType(p)))) {
              fetchLiveForProviderLocal(p.id).catch(() => {});
            }
          }
        })();
if (c.running) {
setRunningVisible(true);
// A retained ChatView may have settled an earlier torn-run snapshot while
// the user was on another page. Reopening a server-running chat must clear
// that latch before subscribing/polling, otherwise a pending approval that
// arrived while away is skipped as already done.
state.runSettled = false;
state.watchingStableTicks = 0;
// Arm the follow poll BEFORE the pending snapshot resolves. Previously this
// was set only when an approval turned out to be pending, so returning to a
// running chat with nothing to approve polled at the IDLE cadence — up to
// 3 s before the first transcript sync. Any tool output or new tool call that
// landed in that window arrived with nothing to render it into. The chat is
// running, so the 1 s follow cadence is the correct one regardless of
// whether the run is also waiting on the user.
state.watchingRun = true;
state.pendingAuthCount = await loadPendingAuthorization(state, refs);
if (cancelled || state.props.projectDir !== projectDir || state.props.chatId !== chatId) return;
if (state.pendingAuthCount > 0) {
setChatStatus(refs, 'waiting for you…', 'busy');
}
// Subscribe after the pending snapshot is mounted. Live replay still
// supplies output that happened while away, and call-id de-duping prevents
// the same authorization card from being shown twice.
subscribeLive(state, refs);
// Sync the transcript immediately instead of waiting out the first poll
// interval. The live subscription only replays the transient tool events; the
// tool CALL rows come from the message store, so without this first sync a
// returning page shows the run's shell output with no card to put it in.
} else {
state.pendingAuthCount = 0;
setRunningVisible(false);
}
if ((c.running || state.syncAfterHistory) && kickSync.current) kickSync.current();
state.syncAfterHistory = false;
        updateSetupVisibility(state, refs);
        updateSwitch(activeProfileId(state), refs);
      } catch (err) {
        if (cancelled) return;
        if (el) delete el.dataset.loadingHeader;
        finishCatalogLoad();
        if (!state.chat) setHistoryFailed(true);
        else if (status.current) status.current.textContent = 'load failed';
      }
    }
    load();
    return () => {
      cancelled = true;
      if (el) delete el.dataset.loadingHeader;
    };
  }, [projectDir, chatId, loadAttempt]);

  // fetchLiveForProviderLocal — direct write into liveByProvider
  // without going through modelPicker.fetchLiveForProvider (which
  // expects the state to be passed by ref).
  async function fetchLiveForProviderLocal(provider) {
    const r = await fetchJson('/api/ai/models/live?provider=' + encodeURIComponent(provider));
    if (r.status !== 200) return { provider, ok: false, body: r.body, status: r.status };
    const live = Array.isArray(r.body && r.body.models) ? r.body.models : [];
    liveByProvider.current = Object.assign({}, liveByProvider.current, { [provider]: live });
    // Live data may carry per-model thinking descriptors that the
    // seeded project-level records lack — rebuild the dropdown options.
    syncThinkingSelect(refs, state);
    // The picker renders from modelsForPicker(state), which unions the
    // live cache — reflect the freshly fetched catalog in the sheet.
    syncPickerState();
    return { provider, ok: true, count: live.length };
  }

  // ---- Effects: outside-click, scroll pin, mcp expansion, ----
  //              stream cleanup, reconcile-running poll -------
  useEffect(() => {
    function onDocClick(e) {
      // The shared ModelPickerField closes itself on outside click and
      // Escape (see its own effect); nothing to do here for the picker.
      // Close chat switcher on outside click
      const swPop = refs.chatSwitcherPop && refs.chatSwitcherPop.current;
      const swTrig = refs.chatSwitcherTrigger && refs.chatSwitcherTrigger.current;
      if (swPop && !swPop.hidden && swTrig) {
        if (!swPop.contains(e.target) && !swTrig.contains(e.target)) {
          setChatSwitcherOpen(false);
        }
      }
    }
    function onKey(e) {
      if (e.key === 'Escape') {
        if (fileEditorOpen) { setFileEditorOpen(false); return; }
        setPickerOpen(false);
      }
    }
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    autoresize(refs);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [fileEditorOpen]);

  useEffect(() => {
    const el = transcript.current;
    if (!el) return undefined;
    const intent = trackUserScrollIntent(el, {
    onTouchStart: () => cancelTranscriptPin(refs),
    onTouchRelease: () => pinTranscriptAfterSettle(refs)
    });
    // Rows far off-screen drop their subtree (see windowing.js).
    const win = createTranscriptWindow(el);
    // Older-page prepends wait for the transcript to go idle (see
    // whenTranscriptScrollIdle) so they never interrupt a fling.
    refs._scrollIntent = intent;
    refs._lastScrollAt = 0;
    refs._lastScrollTop = el.scrollTop;
    refs._transcriptOverflows = false;
    function onScroll() {
      const top = el.scrollTop;
      noteTranscriptScroll(refs);
      const shouldCheckHistory = syncTranscriptFollow(refs, top);
      noteTranscriptScrollTop(refs, top);
      if (!shouldCheckHistory) return;
      // The loader handles its own in-flight latch and preserves position.
      const scrollPager = session.current.pager;
      if (scrollPager && shouldLoadOlder(scrollPager, top)) {
        loadOlderMessages(state, refs, scrollPager).catch(() => {});
      }
    }
    el.addEventListener('scroll', onScroll, { passive: true });

    // Keep a pinned transcript glued to the bottom when its content
    // grows AFTER the append that triggered it: streaming token nodes,
    // late-decoding images, and markdown/tool-card DOM that reflows a
    // frame later all change scrollHeight without a new
    // afterTranscriptAppend call. The single-rAF re-pin in
    // scrollTranscriptToBottom missed all of these, so the view drifted
    // a few (or many) pixels above the newest content — the "scroll
    // issues" the user reported.
    //
    // Watch both sides of the scroll geometry. Mutations catch newly
    // appended text and nodes, while ResizeObserver catches changes that
    // do not mutate the transcript: the composer/header taking more room
    // from the viewport, or an existing message/tool card growing after
    // asynchronous layout. Observe each direct transcript row because the
    // container's own border box only reports viewport-size changes.
    // Re-pin only while pinned and not during a chunked render/backfill
    // (which manages the scroll itself).
    function repinIfPinned() { pinTranscriptAfterSettle(refs); }
    // The rail's offset depends on the lane the scroller's scrollbar takes,
    // which changes with the platform, the window width and the zoom level.
    // Re-measure with the same observer rather than at a breakpoint.
    function measureNav() { syncNavScrollbarLane(refs); }
    syncNavScrollbarLane(refs);
    let ro = null;
    const observedRows = new Set();
    function observeRow(row) {
    if (!ro || row.nodeType !== 1 || row.parentNode !== el || observedRows.has(row)) return;
    observedRows.add(row);
    ro.observe(row);
    }
    if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver((entries) => {
    if (!Array.isArray(entries) || entries.some((entry) => entry && entry.target === el)) {
    measureNav();
    }
    if (refs.pinnedToBottom && refs.pinnedToBottom.current) repinIfPinned();
    });
    ro.observe(el);
    for (const row of el.children) observeRow(row);
    }
    let mo = null;
    if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver((records) => {
      // Text deltas and nested tool changes affect pinning, not the set
      // of observed rows. Only inspect direct-child additions/removals.
      for (const record of records) {
      if (record.type !== 'childList' || record.target !== el) continue;
      for (const row of record.removedNodes) {
        if (row.parentNode !== el && observedRows.delete(row) && ro) ro.unobserve(row);
      }
      for (const row of record.addedNodes) observeRow(row);
      }
      if (refs.pinnedToBottom && refs.pinnedToBottom.current) repinIfPinned();
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    }
    function onLoadCapture(e) {
      if (e && e.target && e.target.tagName === 'IMG') repinIfPinned();
    }
    el.addEventListener('load', onLoadCapture, true);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('load', onLoadCapture, true);
      intent.dispose();
      win.dispose();
      if (refs._scrollIntent === intent) refs._scrollIntent = null;
      if (mo) mo.disconnect();
      if (ro) ro.disconnect();
      observedRows.clear();
      cancelTranscriptPin(refs);
    };
  }, [projectDir, chatId]);

  // One reset for everything per-chat (session.js). It runs on a change of
  // EITHER key: two projects can hold chats with the same id, and the old
  // per-field effects disagreed on that (some keyed on chatId alone).
  // Replacing the object, not clearing fields, is what makes a late write
  // from the previous chat land in a detached session instead of this one.
  useEffect(() => {
    const next = ensureChatSession(session.current, projectDir, chatId);
    if (next !== session.current) {
      session.current = next;
      refs._pendingAgentFrames?.clear();
      liveTailStore.reset();
      setTranscriptMessages(next.messages);
    }
  }, [chatId, projectDir, liveTailStore]);

  // A child can settle while its parent is still streaming. Hold one
  // explicit follow-up rather than dropping the tap or aborting the parent.
  useEffect(() => {
    const el = refs.transcript.current;
    if (!el) return undefined;
    const onRetry = (e) => {
      const content = e.detail && e.detail.content;
      if (typeof content !== 'string' || !content) return;
      const session = state.session;
      setPendingRetry(current => current || { session, content });
    };
    el.addEventListener('mouaif:subagent-retry', onRetry);
    return () => el.removeEventListener('mouaif:subagent-retry', onRetry);
  }, [state, refs]);

  useEffect(() => {
    if (!pendingRetry) return;
    if (pendingRetry.session !== state.session) {
      setPendingRetry(null);
      return;
    }
    if (runningVisible || state.preparingSend || state.streaming || state.watchingRun) return;
    setPendingRetry(null);
    // This is a new user turn, not a resend of a bubble already on screen.
    sendTurn(state, refs, { content: pendingRetry.content, attachments: [], preserveDraft: true, manualRetry: true });
  }, [pendingRetry, runningVisible, projectDir, chatId, state, refs]);
  // Scroll pinning is per-chat. ChatView is reused across chat
  // navigation (only props change, no remount), so a `pinnedToBottom`
  // left `false` by scrolling up in the previous chat would carry over
  // and make the next chat open scrolled up — its latest messages
  // hidden until the user scrolls manually. Reset to pinned on every
  // chat change so a newly opened chat always pins to the bottom.
  useEffect(() => {
    pinnedToBottom.current = true;
    pendingCount.current = 0;
    updateJumpButton(refs);
  }, [chatId, projectDir]);


  // Composer draft is per chat (docs/features/chat-ui.md "Draft
  // preservation"), but ChatView is reused across navigation — only props
  // change, there is no remount — so the textarea keeps the text typed in
  // the chat we just left. The next keystroke would then be saved as the
  // NEW chat's draft: one chat's text bleeding into another, and the new
  // chat's own saved draft never shown because the field was non-empty.
  // Flush the outgoing draft to its own chat, then clear the field and the
  // attachment list so the incoming chat starts clean.
  useEffect(() => {
    return () => {
      const el = refs.promptInput.current;
      const outgoingText = el ? el.value : '';
      const outgoingAtts = toPublicImageAttachments(imageAttachmentsRef.current);
      const hadPendingDraftSave = draftSaveTimer.current != null;
      if (hadPendingDraftSave) {
      clearTimeout(draftSaveTimer.current);
      draftSaveTimer.current = null;
      }
      // An empty pending draft is a deletion, not an untouched composer.
      if (projectDir && chatId && (hadPendingDraftSave || outgoingText || outgoingAtts.length)) {
        patchChatDraft(projectDir, chatId, outgoingText, outgoingAtts).catch(() => {});
      }
      if (el) {
        el.value = '';
        autoresize(refs);
      }
      setComposerText('');
      setImageAttachments([]);
    };
  }, [chatId, projectDir]);
  useEffect(() => () => {
    stopStreamRecovery(state);

    // Drop the per-chat live subscription so a backgrounded/closed tab
    // doesn't hold a socket for a chat the user left. The owner stream
    // keeps buffering regardless — returning re-subscribes and replays.
    // Pass THIS effect's identity: `state.props` has already been
    // overwritten with the chat the user moved to by the time a
    // chat-switch cleanup runs.
    closeLive(state, projectDir, chatId);
    // Cancel the pending draft autosave too: leaving within the 250ms
    // debounce window would otherwise fire a stray draft PATCH after the
    // view is gone.
    if (draftSaveTimer.current) {
      clearTimeout(draftSaveTimer.current);
      draftSaveTimer.current = null;
    }
    // Stop this client's own turn reader too. The server keeps running the
    // turn, but a reader left alive would keep writing deltas into
    // `state.messages` and render them into the transcript mounted by
    // whatever chat the user moved to.
    abortStream(state);
    // Cancel any in-flight chunked transcript render so a navigate-away
    // can't write into a detached transcript.
    if (typeof cancelTranscriptRender === 'function') cancelTranscriptRender(refs);
  }, [projectDir, chatId]);

  // Preload the chat switcher list so the dropdown opens instantly
  // with cached rows (no network wait on first open). The pager — and so
  // the offset of the pages the user already scrolled in — resets only
  // when the project or chat actually changes.
  useEffect(() => {
    if (!projectDir) return;
    const pager = { projectDir, chatId, offset: 0, total: Infinity, loading: false };
    chatSwitcherPager.current = pager;
    // Any page the previous pager still had in flight is now orphaned:
    // its callback bails on the identity guard below, so it would never
    // clear the "Loading more…" spinner. Clear it as part of the swap.
    setChatSwitcherLoading(false);
    // Arm the run-state refresh below for this chat (its first pass on a
    // chat change is a no-op — this effect just loaded page one).
    switcherRefreshArmed.current = false;
    let cancelled = false;
    loadChatListForSwitcher(projectDir, pager, (rows) => {
      if (!cancelled && chatSwitcherPager.current === pager) setChatSwitcherList(rows);
    });
    return () => { cancelled = true; };
  }, [projectDir, chatId]);

  const runningChat = useRef(null);
  useEffect(() => {
    const previous = runningChat.current;
    runningChat.current = runningVisible ? { projectDir, chatId } : null;
    if (runningVisible || previous?.chatId !== chatId || previous?.projectDir !== projectDir) return;
    const id = state.chat?.providerId;
    if (id === 'codex' || state.providers.some(p => p.id === id && p.type === 'codex')) {
      refreshProviderCredit(state, refs);
    }
  }, [runningVisible, projectDir, chatId, state, refs]);

  useEffect(() => () => {
    state.creditRequest = null;
    updateProviderCredit(state, null, refs);
  }, [state, refs, projectDir, chatId]);

  // Keep titles and running flags current across a turn. `runningVisible`
  // flips at the start AND end of every turn; refreshing must not reset
  // the pager or replace the list, or every flip would throw away the
  // pages the user already scrolled in and drop them back at the top.
  // Re-fetch just the newest page and merge it over the rows on screen.
  useEffect(() => {
    if (!projectDir || !chatId) return;
    if (!switcherRefreshArmed.current) { switcherRefreshArmed.current = true; return; }
    const pager = chatSwitcherPager.current;
    if (!pager || pager.projectDir !== projectDir || pager.chatId !== chatId) return;
    let cancelled = false;
    loadChatListForSwitcher(projectDir, { projectDir, offset: 0, total: Infinity }, (rows) => {
      if (cancelled || chatSwitcherPager.current !== pager || !rows.length) return;
      setChatSwitcherList((prev) => {
        const fresh = new Map(rows.map((c) => [c && c.id, c]));
        // Fresh rows first (the list is newest-first); keep the older
        // rows already loaded as long as the fresh page doesn't cover them.
        const merged = rows.slice();
        for (const c of prev) {
          if (!c || fresh.has(c.id)) continue;
          merged.push(c);
        }
        return merged;
      });
    });
    return () => { cancelled = true; };
  }, [runningVisible, projectDir, chatId]);

  // Keep the open chat current without polling (docs/features/live-events.md).
  // One catch-up — reconcileRunningChat: /revision, rows after the local seq,
  // pending approvals, follow or settle the run — runs when something says
  // the chat changed:
  //  - a notice on the app event stream for this chat (`chat_rows`,
  //    `chat_run`, `auth_pending`), wherever the write came from: another
  //    tab, another device, a background subagent after its turn ended;
  //  - the event stream (re)connecting, so nothing missed while it was down
  //    is lost;
  //  - the page coming back (visibilitychange, pageshow, focus, online);
  //  - stream recovery (startStreamRecovery kicks it once).
  // The only timers left are bounded: a failed recovery fetch is retried
  // after 1 s (recoverFromDisk gives up after 6), and a slow 15 s poll runs
  // while the event stream cannot be opened at all and the page is visible.
  useEffect(() => {
    if (!chatId || !projectDir) return undefined;
    let stopped = false;
    let timer = null;
    let inFlight = false;
    let queued = false;
    let resumePending = false;
    let eventsDown = false;
    function scheduleFallback() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (stopped) return;
      if (queued) { timer = setTimeout(tick, 0); return; }
      const st = reconnect.current;
      let delay = 0;
      // A recovery attempt that could not reach the server: try again soon.
      if (st.active && st.attempts > 0) delay = 1000;
      // No event stream: poll slowly, and only while someone can see it.
      else if (eventsDown && document.visibilityState !== 'hidden') delay = FALLBACK_POLL_MS;
      if (delay) timer = setTimeout(tick, delay);
    }
    async function tick() {
    if (stopped) return;
    timer = null;
    // Don't race the initial window or bypass a failed load on focus.
    if (state.awaitingHistory) { state.syncAfterHistory = true; return; }
    if (inFlight) { queued = true; return; }
      inFlight = true;
      queued = false;
      try {
        if (resumePending) {
          resumePending = false;
          resumeRunningChat(state, refs);
        }
        if (reconnect.current.active || !streaming.current) await reconcileRunningChat(state, refs);
      } finally {
        inFlight = false;
        scheduleFallback();
      }
    }
    function kick() {
      if (stopped) return;
      if (timer) { clearTimeout(timer); timer = null; }
      tick();
    }
    // Stream recovery and the chat load kick the catch-up directly.
    kickSync.current = kick;
    // A follower's /live may drop while the app-wide event stream is fine.
    // Re-check the revision before subscribing again, with bounded backoff.
    let followTimer = null;
    state._onLiveDrop = () => {
    if (stopped || followTimer || (!state.watchingRun && !reconnect.current.active)) return;
    const count = state.liveDropCount || 0;
    if (count >= 5) return;
    state.liveDropCount = count + 1;
    followTimer = setTimeout(() => {
      followTimer = null;
      if (state.watchingRun || reconnect.current.active) kick();
    }, 1000 * (2 ** count));
    };
    function onLiveEvent(name, data) {
      if (stopped || !data || data.chatId !== chatId) return;
      if (name === 'chat_rows') {
        // Rows this page already has (the owner tab's own turn): nothing to do.
        if (!reconnect.current.active && data.nextSeq === nextServerMessageIndex(state)) return;
      } else if (name === 'chat_cost') {
        // The saved Total moved without a new row (a background subagent
        // billed after its turn ended). The next sync refetches the cost
        // snapshot even when no rows changed (stream.js syncToNextSeq).
        state.costGen = (state.costGen || 0) + 1;
      } else if (name === 'auth_pending') {
        if (data.open) {
          // Mount the card even when no run is open here (a background
          // subagent parks after its turn ended). Cards de-dupe by call id.
          loadPendingAuthorization(state, refs).catch(() => {});
        } else {
          // Settled in another tab or device: its card goes away here.
          removeSettledPromptCard(refs, data.callId);
        }
      }
      kick();
    }
    const unsubscribe = subscribeLiveEvents({
      projectDir,
      onEvent: onLiveEvent,
      onResync: kick,
      onDown: (down) => { eventsDown = down; setLiveDown(down); scheduleFallback(); }
    });
    function resumeNow() {
      if (stopped) return;
      resumePending = true;
      if (timer) clearTimeout(timer);
      // Queue rather than calling tick directly so pageshow, focus, and
      // visibilitychange emitted in the same resume collapse to one sync.
      timer = setTimeout(tick, 0);
    }
    function onVisibility() {
      if (stopped) return;
      if (document.visibilityState === 'visible') resumeNow();
      else scheduleFallback();
    }
    function onPageShow() {
      // Installed PWAs can be restored from the page cache without a
      // visibility transition. Reconcile the retained ChatView in place.
      resumeNow();
    }
    function onWindowFocus() {
      // iOS standalone mode may foreground via focus only.
      if (document.visibilityState === 'visible') resumeNow();
    }
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('online', resumeNow);
    return () => {
      stopped = true;
      if (followTimer) clearTimeout(followTimer);
      if (kickSync.current === kick) {
      kickSync.current = null;
      state._onLiveDrop = null;
      }
      if (timer) clearTimeout(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('online', resumeNow);
      setLiveDown(false);
    };
  }, [chatId, projectDir]);

  return {
    state, refs,
    retryQueued: !!pendingRetry && runningVisible,
    cancelQueuedRetry: () => setPendingRetry(null),
    transcriptMessages,
    historyFailed,
    retryHistory: () => { setHistoryFailed(false); setLoadAttempt(n => n + 1); },
    liveTailStore,
    imageAttachments, composerText, fileEditorOpen, runningVisible, liveDown, authStamp, toolDataStamp, customActions,
    fileOrb,
    composerTools,
    // Server id being started from a tool tree's reload control (null when
    // idle) — the tools popup renders busy state from it.
    mcpStartBusy,
setImageAttachments, setFileEditorOpen,
  setComposerText,
  // Reactive model-picker props (rendered by ModelPickerField)
  picker, meter, allowAudio,
  // Actions bound for direct use in the JSX
send,
runCustomAction: (action) => runCustomAction(action, state, refs),
refreshCustomActions,
updateChat: updateChatBound,
    onPickerPick: onPickerPickBound,
    onPickerTogglePin: (m) => {
      if (!m) return;
      togglePin(m.provider, m.id);
      syncPickerState();
    },
    onPickerOpen: () => {
      // Seed the max-output-tokens input from the chat record when the
      // freshly populated sheet opens (the field lives in the children slot).
      if (refs.maxOutputTokens && refs.maxOutputTokens.current) {
        refs.maxOutputTokens.current.value = (state.chat && state.chat.maxOutputTokens) || '';
      }
    },
    onRefreshAllProviders: () => refreshAllProviders(state, refs),
    onPickerOpenChange: (v) => {
      if (v) openPickerWithFreshRecent();
      else setPickerOpen(false);
    },
    onComposerKey: (e) => onComposerKey(e, send, {
enterForNewline: state.enterForNewline,
customActions: state.customActions
}),
    onComposerInput: () => {
    const nextText = refs.promptInput.current ? refs.promptInput.current.value : '';
    if (imageAttachmentsRef.current.length) {
      setImageAttachments((current) => rebaseAnnotationStarts(current, composerTextRef.current, nextText));
    }
    setComposerText(nextText);
    onComposerInput(refs, projectDir, chatId, updateChatBound);
    },
    onComposerPaste: (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && Array.from(files).some((f) => /^(image|audio)\//i.test(f.type || ''))) {
        e.preventDefault();
        addImagesFromFiles(files, { allowAudio, setImageAttachments, setChatStatus: (txt, st) => setChatStatus(refs, txt, st), updateChat: updateChatBound });
      }
    },
    onImagePickerChange: (e) => {
      addImagesFromFiles(e.currentTarget.files, { allowAudio, setImageAttachments, setChatStatus: (txt, st) => setChatStatus(refs, txt, st), updateChat: updateChatBound });
    },
    onRemoveImage: (idx) => removeImageAttachment(idx, setImageAttachments, updateChatBound),
    // Scroll to a persisted message by seq, loading older pages first when it is
    // not on screen yet. Used by the run list for a recurring task.
    jumpToSeq: (seq) => jumpToSeqRow({
      root: refs.transcript.current,
      seq,
      hasMore: () => { const pager = session.current.pager; return !!pager && pager.hasMore && pager.beforeSeq !== null; },
      loadOlder: () => loadOlderMessages(state, refs, session.current.pager),
      scrollTo: (row) => scrollToTranscriptRow(refs, row),
      flash: flashRow
    }),
    // Same, for a top-level tool card by call id (the agent dock's "Show in
    // chat" when the card is on an older page). `flash` highlights the card.
    // `find` overrides the lookup (the dock lands on a nested agent card).
    jumpToToolCard: (callId, flash, find) => jumpToSeqRow({
      root: refs.transcript.current,
      callId,
      find: find || ((root) => findToolCard(root, callId)),
      hasMore: () => { const pager = session.current.pager; return !!pager && pager.hasMore && pager.beforeSeq !== null; },
      loadOlder: () => loadOlderMessages(state, refs, session.current.pager),
      scrollTo: (row) => scrollToTranscriptRow(refs, row),
      flash
    }),
    onJumpToBottom: () => scrollTranscriptToBottom(refs),
    onJumpToTop: () => scrollTranscriptToTop(refs),
    onJumpToPrevMessage: () => scrollToAdjacentMessage(refs, -1),
    onJumpToNextMessage: () => scrollToAdjacentMessage(refs, 1),
onCancelRunning,
onBack: () => { goBack('projects'); },
    // ---- Chat switcher -------------------------------------------
    chatSwitcherOpen,
    setChatSwitcherOpen,
    chatSwitcherList,
    chatSwitcherLoading,
    onToggleChatSwitcher: useCallback(() => {
      setChatSwitcherOpen((prev) => !prev);
    }, []),
    // Scroll pagination: the switcher dropdown loads the first page
    // up front (preload); scrolling near the bottom fetches the next
    // page from the shared pager offset. No-op while a page is already
    // in flight or when every row is already loaded. The pagination
    // state lives in a ref (chatSwitcherPager), not DOM data-attributes
    // — the JSX can't know the server total, and DOM reads were stale,
    // so the load-more guard never fired for chats past the first page.
    onChatSwitcherScroll: useCallback((e) => {
      if (!projectDir) return;
      const pager = chatSwitcherPager.current;
      if (pager.projectDir !== projectDir) return;
      if (pager.loading) return;
      if (pager.offset >= pager.total) return;
      pager.loading = true;
      setChatSwitcherLoading(true);
      loadChatListForSwitcher(projectDir, pager, (rows) => {
        // A project switch (or a pager swap) orphans this response. The
        // spinner must still be released — leaving it set would pin
        // "Loading more…" on screen forever, since only a later scroll
        // clears it.
        if (chatSwitcherPager.current !== pager || pager.projectDir !== projectDir) {
          setChatSwitcherLoading(false);
          return;
        }
        pager.loading = false;
        setChatSwitcherLoading(false);
        if (!rows.length) return;
        setChatSwitcherList((prev) => {
          const seen = new Set(prev.map((c) => c && c.id));
          return prev.concat(rows.filter((c) => c && !seen.has(c.id)));
        });
      });
    }, [projectDir]),
    onSwitchChat: useCallback((targetChatId) => {
      setChatSwitcherOpen(false);
      if (targetChatId && targetChatId !== chatId) {
        nav('chat/' + encodeURIComponent(targetChatId) + '?projectDir=' + encodeURIComponent(projectDir));
      }
    }, [projectDir, chatId])
  };
}

// Load the chat list for the chat switcher dropdown. Paginated: the
// API caps every page at 100 rows, so chat counts beyond that need
// multiple pages. `pager` ({ offset, total, loading }) is advanced so
// the preload and the scroll handler share one running offset — the
// fetch starts from `pager.offset` and records the server `total` so
// the guard knows when every row is loaded. The preload loads up to
// `opts.pages` pages at once; the scroll handler calls this once per
// page. `refresh(rows)` is called with each page as it arrives.
async function loadChatListForSwitcher(projectDir, pager, refresh, opts = {}) {
  if (!projectDir) return;
  const pageSize = 100;
  const pages = Math.max(1, Math.min(4, opts.pages || 1));
  try {
    for (let page = 0; page < pages; page++) {
      if (pager.offset >= pager.total) break;
      const r = await fetchJson('/api/chats?projectDir=' + encodeURIComponent(projectDir) + '&offset=' + pager.offset + '&limit=' + pageSize);
      const chats = r.status === 200 && r.body ? (r.body.chats || []) : [];
      if (r.status === 200 && r.body && typeof r.body.total === 'number') {
        pager.total = r.body.total;
      }
      pager.offset += chats.length;
      refresh(chats);
      if (chats.length < pageSize) break;
    }
  } catch {
    refresh([]);
  }
}
