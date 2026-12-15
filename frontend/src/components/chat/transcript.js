// mouaif web — Chat transcript rendering
//
// Everything that draws into the .chat-view__transcript: chat
// bubbles, tool call/result cards, the system-prompt message, the
// subagent live + final render, and the per-turn usage meta line.
// Imperative DOM (not Preact JSX) so the SSE hot path stays as
// cheap as a textContent assignment and so the visual layout
// matches the rest of the transcript which is also imperative.

import { renderMarkdown } from '../../markdown.js';
import { isRunningSubagentRow } from './transcriptModel.js';
import { mountMcpApp, deliverMcpAppMessage, reloadMcpApp } from './McpAppFrame.jsx';
import { findToolRenderer, mountToolRenderer, appendMessageActions, appendMessageAnnotations } from './extensionRenderer.js';
import { authorizationCard } from './cards.js';
import { afterTranscriptAppend, scrollToolBodyToBottomSoon, cancelToolBodyScroll, pinTranscriptAfterSettle } from './scroll.js';
import {
  isSubagentTool,
  normalizeToolName,
  formatToolArgs,
  formatResultSummary,
  isExpectedToolFailure,
  coerceToolResult,
  formatReadableToolResult,
  progressLevelOf,
  TOOL_ARGS_PREVIEW_CHARS
} from './tools.js';
import {
  renderToolResultBody,
  renderFileBatchToolResult,
  renderGroupCliToolResult,
  zoomableImage
} from './toolRender.js';
import { publish as publishWebPreview } from './webpreviewState.js';
import { fetchJson } from '../../api.js';
import { applyReviewToCard } from './shellReview.js';
import { cssEscape, copyText, messageCopyText } from './utils.js';
import { formatCost, formatTokens } from '../../usage.js';
import { buildSetupCard, mountToolsCard, mountAgentFilesCard, mountSkillsCard } from './cards.js';
import { headerCardIndex, isHeaderCardNode, orderHeaderCards, placeHeaderCard, HEADER_CARD_ORDER } from './headerCards.js';
import { setPromptSize } from './meta.js';
import { updateUsageSummary } from './usage.js';
import { updateJumpButton } from './scroll.js';
import {
  renderShellToolResult,
  renderReadFileToolResult,
  renderListFilesToolResult,
  renderSearchFilesToolResult,
  renderEditFileToolResult,
  renderWriteFileToolResult
} from './toolRender.js';
import { renderUsageMeta } from './usage.js';
import { retryPayloadForError } from './retry.js';
import { messageKind } from './messageKind.js';
import { syncAgentNetwork } from './agentNetworkState.js';
import { applyHookNotesToCard, promptHookContextElement } from './hookNotes.js';
// agentLabel(agentName) -> string
//
// The role label a delegated run's system row shows. The model chooses an
// agent by its stored name, so the name is the one fact that distinguishes
// this delegated run from a generic `subagent` call. Without it an `@agent`
// dispatch and a model-driven delegation render identically and the card only
// ever says "Subagent" — there was no way to tell WHICH agent answered after
// the fact. An empty or malformed name falls back to `agent` so the row always
// names a role, never a blank.
export function agentLabel(agentName) {
  const name = String(agentName == null ? '' : agentName).trim();
  return name || 'agent';
}

// buildSystemPromptRow(text, extraClass, roleLabel)
//
// The `system` chat row: a role head plus a body holding a collapsed
// <details> whose summary is the line count. Shared by the top-level
// transcript and the nested subagent transcript, so a delegated run's own
// system message renders as a system card instead of a JSON dump of its
// content parts.
//
// `roleLabel` overrides the head's role text (default `system`), which is
// how a nested agent run labels WHICH agent answered — see agentLabel.
//
// `startOpen` renders the <details> expanded (`open`) instead of collapsed.
// Used for the NESTED prompt inside a subagent card: that card is opened
// deliberately, and the prompt is the instructions the delegated run was
// given — the first thing you want to read when auditing a delegation. The
// top-level prompt card keeps its collapsed default, because there the
// prompt can run to thousands of characters the user never asked to see and
// showing it by default pushes the first real turn off-screen on a phone
// (see renderSystemPromptMessage).
export function buildSystemPromptRow(text, extraClass, roleLabel, startOpen) {
  const row = document.createElement('div');
  row.className = 'chat-msg chat-msg--system' + (extraClass ? ' ' + extraClass : '');
  const head = document.createElement('div');
  head.className = 'chat-msg__head';
  const role = document.createElement('div');
  role.className = 'chat-msg__role';
  role.textContent = roleLabel || 'system';
  // Same head shape as every other chat row so the nested and top-level
  // transcripts cannot drift apart again. Nested turns carry no
  // timestamp, so the element stays hidden rather than omitted.
  const ts = document.createElement('span');
  ts.className = 'chat-msg__ts';
  ts.hidden = true;
  head.appendChild(role);
  head.appendChild(ts);
  const body = document.createElement('div');
  body.className = 'chat-msg__body';
  // Count non-empty lines for the summary. The prompt is plain
  // text; we only render it (as <pre> with pre-wrap) when the user
  // expands the disclosure, so the line count is the only signal
  // the user has of how much is behind it.
  const lineCount = String(text || '').split(/\r?\n/).filter(l => l.length).length;
  const details = document.createElement('details');
  details.className = 'chat-msg__system-details';
  if (startOpen) details.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'System prompt · ' + lineCount + ' line' + (lineCount === 1 ? '' : 's');
  const pre = document.createElement('pre');
  pre.className = 'chat-msg__system-body';
  pre.textContent = text || '';
  details.appendChild(summary);
  details.appendChild(pre);
  body.appendChild(details);
  row.appendChild(head);
  row.appendChild(body);
  return row;
}

// renderSystemPromptMessage(refs, systemPrompt)
//
// Render (or refresh) the system prompt as the FIRST message of the
// transcript — a normal chat bubble with the `system` role, styled
// like the user/assistant bubbles. The lookup uses
// [data-sys-prompt] to avoid clobbering any future .chat-msg with
// role text "system".
//
// The prompt body is wrapped in a <details> that starts COLLAPSED.
// The agent's system prompt can run to thousands of characters of
// instructions the user never asked to see; showing the full text by
// default pushes the first real turn off-screen on a phone and makes
// the chat look broken on open. The collapsed default shows a single
// "System prompt · N lines" summary that the user can expand with
// one tap. The body uses <pre> with white-space: pre-wrap so the
// prompt's own line breaks survive unchanged when expanded.
export function renderSystemPromptMessage(refs, systemPrompt) {
  if (!refs.transcript.current) return;
  const existing = refs.transcript.current.querySelector('[data-sys-prompt="1"]');
  if (existing) existing.remove();
  if (!systemPrompt || !systemPrompt.text) return;
  const row = buildSystemPromptRow(systemPrompt.text);
  row.dataset.sysPrompt = '1';
  // Slot 1 of the header block, in one mutation: after the setup control and
  // above the tools / agent-files / skills cards, regardless of which of them
  // happen to be mounted right now. The previous "insert after the setup card
  // if mounted, else first child" guess put the row back above a still-mounted
  // setup card whenever the prompt was refreshed.
  placeHeaderCard(refs.transcript.current, row, HEADER_CARD_ORDER.sysPrompt);
  refs._cardSigs = refs._cardSigs || {};
  refs._cardSigs.sys = String((systemPrompt && systemPrompt.text) || '');
}

// transcriptInsert(refs, node)
//
// Append a row/card to the transcript, or — while a latest-first
// backfill pass is running — insert it before the current backfill
// anchor (refs._insertAnchor) so older rows land ABOVE the tail that
// was already painted at the bottom. When no anchor is set (the live
// path and the tail phase), non-bottom rows land before any bottom-pinned
// card (running subagent cards, MCP App cards, and ask_user / authorization
// overlay cards) so those always remain in their bottom tiers.
function transcriptInsert(refs, node) {
  const el = refs.transcript.current;
  if (!el) return;
  const anchor = refs._insertAnchor;
  if (anchor && anchor.parentNode === el) {
    // Older history lands above the rows already on screen, out of view.
    // Skip the entry animation: a page of 100 rows each running it is
    // compositor work in the middle of the user's scroll, for nothing seen.
    if (node.classList) node.classList.add('is-backfilled');
    el.insertBefore(node, anchor);
  } else {
    let tailAnchor = null;
    if (!isOverlayCard(node)) {
      if (isMcpAppCard(node)) tailAnchor = firstOverlayCard(el);
      else if (isRunningSubagentCard(node)) tailAnchor = firstMcpOrOverlayCard(el);
      else if (isLiveAssistantRow(node)) tailAnchor = firstBottomPinnedCard(el);
      else tailAnchor = firstLiveOrBottomPinnedCard(el);
    }
    if (tailAnchor && tailAnchor !== node && tailAnchor.parentNode === el) {
      el.insertBefore(node, tailAnchor);
    } else {
      el.appendChild(node);
    }
  }
  // Remember the node just placed. The transcript's row builders all insert
  // through here, and the reconciler stamps identity from this rather than
  // guessing "the last message row": the chunked backfill inserts ABOVE its
  // anchor, so the newest row is not the last one in the child list.
  refs._lastInsertedRow = node;
}

// moveTranscriptNode(host, node, ref)
//
// Reposition a row already on screen. `moveBefore` keeps a mounted MCP App's
// iframe running. `insertBefore` reloads it, and since its sandbox ticket is
// single-use, McpAppFrame then has to take a fresh mount, which loses the app's
// state, so that is only the fallback for browsers without `moveBefore`.
function moveTranscriptNode(host, node, ref) {
  if (typeof host.moveBefore === 'function' && node.isConnected && host.isConnected) {
    try {
      host.moveBefore(node, ref);
      return;
    } catch { /* fall back to a plain move */ }
  }
  host.insertBefore(node, ref);
}

// renderImageAttachments(host, attachments)
//
// A user turn's image attachments render as a wrapped thumbnail grid. Each
// thumbnail is wrapped by the shared `zoomableImage` button so a tap opens the
// full-screen viewer (the same one tool-card images use), giving a readable
// view of an image the user sent from a phone-sized bubble.
function renderImageAttachments(host, attachments) {
  const wrap = document.createElement('div');
  wrap.className = 'chat-msg__attachments';
  for (const a of attachments) {
    if (!a || !a.dataUrl) continue;
    const img = document.createElement('img');
    img.className = 'chat-msg__attachment-img';
    img.src = a.dataUrl;
    img.alt = a.name || 'attached image';
    wrap.appendChild(zoomableImage(img, a.name || 'attached image', {
    imgClass: 'chat-msg__attachment-img',
    buttonClass: 'chat-msg__attachment-button'
    }));
  }
  host.appendChild(wrap);
}

// Tool preview rendering clears its host. Give generated pictures their
// own container so adding artwork never erases the assistant's answer.
function renderSubagentImages(host, images) {
  const wrap = document.createElement('div');
  renderToolResultBody(wrap, { name: 'generated_image', result: { content: images } }, () => false);
  wrap.className = 'chat-msg__attachments';
  host.appendChild(wrap);
}

// textOfContent(content)
//
// Flatten a message body into displayable text. Top-level transcript
// messages carry a plain string, but a subagent's nested transcript is
// rebuilt from provider-shaped messages, where the system prompt arrives
// as an array of typed content parts. Unknown shapes fall back to pretty
// JSON so nothing is silently dropped.
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
      .filter((t) => t)
      .join('\n\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content, null, 2);
  return '';
}

// makeMarkdownImagesZoomable(container)
//
// Markdown-rendered images (an assistant turn or a system prompt can embed
// `![alt](url)`) arrive as bare <img> nodes inside the innerHTML. Wrap each in
// the shared zoomable button so a tap opens the full-screen viewer instead of
// leaving a picture the user cannot enlarge. Already-wrapped images (a
// re-render would nest) and empty/non-image nodes are skipped.
function makeMarkdownImagesZoomable(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const imgs = Array.from(container.querySelectorAll('img'));
  for (const img of imgs) {
    if (!img.closest || img.closest('.chat-msg__image-button') || img.closest('.tool-card__image-button')) continue;
    // Note the slot before wrapping: zoomableImage moves the image into the
    // button, so afterwards the image is no longer a child of `container` and
    // `img.replaceWith(button)` would be a no-op. Splice the button back into
    // the slot the image occupied.
    const parent = img.parentNode;
    const next = img.nextSibling;
    const button = zoomableImage(img, img.getAttribute('alt') || 'image', {
      imgClass: null,
      buttonClass: 'chat-msg__image-button'
    });
    if (parent && typeof parent.insertBefore === 'function') parent.insertBefore(button, next);
    else container.appendChild(button);
  }
}

// renderAssistantBody(body, content, reasoning, final)
//
// Render the assistant bubble body. When `reasoning` is present,
// wrap it in a <details>/<summary> collapsible block. The final
// pass renders markdown; the streaming pass renders plain text
// (cheaper, and avoids re-parsing every delta).
//
// The block opens by default while streaming and closes on the final pass.
// A tap on its summary is the user's choice and outlives both defaults: the
// body is the same element across the streaming and final passes, so the
// choice is kept on it (`body._reasoningUserOpen`: true = opened, false =
// closed, undefined = never touched). Without this the final pass built a
// fresh, closed <details> and folded away a block the user was reading.
function renderAssistantBody(body, content, reasoning, final) {
  body.innerHTML = '';
  if (reasoning) {
    const details = document.createElement('details');
    details.className = 'chat-msg__reasoning';
    const userOpen = body._reasoningUserOpen;
    details.open = typeof userOpen === 'boolean' ? userOpen : !final;
    const summary = document.createElement('summary');
    // Fires before the native toggle, so the new state is the inverse of the
    // current one. Enter / Space on a focused summary dispatch click too.
    summary.addEventListener('click', () => { body._reasoningUserOpen = !details.open; });
    summary.textContent = final ? 'Thinking' : 'Thinking…';
    const thinkBody = document.createElement('div');
    thinkBody.className = 'chat-msg__reasoning-body' + (final ? '' : ' chat-msg__reasoning-body--raw');
    if (final) thinkBody.innerHTML = renderMarkdown(reasoning);
    else thinkBody.textContent = reasoning;
    if (final) makeMarkdownImagesZoomable(thinkBody);
    details.appendChild(summary);
    details.appendChild(thinkBody);
    body.appendChild(details);
  }
  const answer = document.createElement('div');
  answer.className = 'chat-msg__answer';
  if (final) {
    answer.innerHTML = renderMarkdown(content || '');
    makeMarkdownImagesZoomable(answer);
  } else {
    answer.textContent = content || '';
  }
  body.appendChild(answer);
}

// COPY_GLYPHS — the three states of the per-message copy control, as inline
// SVG. The control is icon-only, so the state has to be carried by the glyph
// itself: the clipboard, a check once the write lands, a cross when the
// clipboard refuses it. Every glyph draws in `currentColor` with no fill, so
// the CSS tint (muted -> success / danger) is the only color decision.
const COPY_GLYPH_IDLE =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="9" y="9" width="11" height="12" rx="2"/>' +
  '<path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
const COPY_GLYPH_COPIED =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M20 6 9 17l-5-5"/></svg>';
const COPY_GLYPH_FAILED =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M18 6 6 18M6 6l12 12"/></svg>';

// buildCopyButton(messageFor) -> button
//
// The per-message copy control: a small, tap-sized ICON button appended at the
// END of the row (below the body) so it never sits between the text and its
// neighbors or overlaps the content on a narrow screen — the same place the
// error card puts its Retry button.
//
// It is icon-only on purpose: it repeats under every bubble, and a text label
// there competed with the message for the same line on a 360px screen. The
// accessible name still travels on `aria-label`, so a screen reader hears
// `Copy message` / `Copied message` / `Copy failed`, and `.tap-target` keeps
// the touch area at 44px while the painted box stays 26px.
//
// `messageFor` resolves the message to copy at click time, not at build time.
// That matters for the live row: it streams into `row._content`, not into the
// placeholder object the row was created from, so a snapshot would copy an
// empty string. A settled row simply returns its message. The glyph flips to a
// check / cross in place for ~1.4s — the transcript is a scrolling list, so a
// toast would be missed.
function buildCopyButton(messageFor) {
  const btn = document.createElement('button');
  btn.className = 'chat-msg__copy tap-target';
  btn.type = 'button';
  btn.innerHTML = COPY_GLYPH_IDLE;
  btn.setAttribute('aria-label', 'Copy message');
  btn.title = 'Copy message';
  btn.addEventListener('click', async () => {
    const ok = await copyText(messageCopyText(messageFor()));
    btn.innerHTML = ok ? COPY_GLYPH_COPIED : COPY_GLYPH_FAILED;
    btn.classList.toggle('is-copied', ok);
    btn.classList.toggle('is-failed', !ok);
    btn.setAttribute('aria-label', ok ? 'Copied message' : 'Copy failed');
    btn.title = ok ? 'Copied message' : 'Copy failed';
    if (btn._copyReset) clearTimeout(btn._copyReset);
    btn._copyReset = setTimeout(() => {
      btn._copyReset = null;
      btn.innerHTML = COPY_GLYPH_IDLE;
      btn.classList.remove('is-copied', 'is-failed');
      btn.setAttribute('aria-label', 'Copy message');
      btn.title = 'Copy message';
    }, 1400);
  });
  return btn;
}

// The prompt a webhook call started: the hook's prompt as text, then the data
// the call carried in a collapsed block (src/webhooks.js DATA_MARKER).
const WEBHOOK_DATA_MARKER = '\n\n---\n\u{1F517} Webhook call';
function renderWebhookBody(body, content) {
  const at = content.indexOf(WEBHOOK_DATA_MARKER);
  if (at < 0) { body.textContent = content; return; }
  const prompt = document.createElement('div');
  prompt.textContent = content.slice(0, at);
  const lines = content.slice(at + 6).split('\n');
  const details = document.createElement('details');
  details.className = 'chat-msg__webhook';
  const summary = document.createElement('summary');
  // "🔗 Webhook call · run 2 · POST · <iso>" -> "Received data · POST · <local time>"
  const bits = lines[0].split(' \u00b7 ');
  const when = new Date(bits[3] || '');
  summary.textContent = ['Received data', bits[2] || '', Number.isNaN(when.getTime()) ? '' : when.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })]
    .filter(Boolean).join(' \u00b7 ');
  const pre = document.createElement('pre');
  // The note to the model is for the model; the user sees the data.
  pre.textContent = lines.slice(1).filter((line) => !/^The tags below hold what the outside caller sent/.test(line)).join('\n');
  details.append(summary, pre);
  body.append(prompt, details);
}

// appendMessageToTranscript(m, isLive, refs, state)
//
// Append a chat bubble. `isLive` marks the row as the current
// streaming target so subsequent deltas find it without rebuilding.
export function appendMessageToTranscript(m, isLive, refs, state) {
  // When Preact's virtualized TranscriptView owns the transcript, state.messages
  // is the single source of truth — never append a second imperative DOM bubble
  // outside the virtual spacer (which duplicates rows and puts them out of order).
  if (refs && refs.liveTailStore) {
    if (!isLive) afterTranscriptAppend(refs, true);
    return;
  }
  if (!refs.transcript.current) return;
  const empty = refs.transcript.current.querySelector('.chat-view__empty');
  if (empty) empty.remove();
  const row = document.createElement('div');
  row.className = 'chat-msg chat-msg--' + m.role;
  // The persisted position, so the run list can find a row (jumpToRun.js).
  if (typeof m.seq === 'number' && Number.isFinite(m.seq)) row.dataset.seq = String(m.seq);
  if (isLive) {
  row.dataset.live = '1';
  // Only the currently streaming reply is live. The transcript scroller
  // itself is deliberately not aria-live: otherwise every token update
  // re-announces the entire conversation, including old tool cards.
  row.setAttribute('aria-live', 'polite');
  }
  const role = document.createElement('div');
  role.className = 'chat-msg__role';
  // For assistant turns, show the model name instead of the bare
  // "assistant" role label. The modelId is persisted on the
  // message (decision §14); fall back to the chat's currently
  // selected model when the message is missing one (e.g. an
  // older transcript saved before modelId was tracked).
  if (m.role === 'assistant') {
    const modelId = m.modelId || (state.chat && state.chat.modelId) || 'assistant';
    role.textContent = modelId;
  } else {
    role.textContent = m.role;
  }
  const body = document.createElement('div');
  body.className = 'chat-msg__body';
  if (m.role === 'assistant') {
    renderAssistantBody(body, m.content || '', m.reasoning || '', true);
  } else if (m.role === 'user' && m.origin && m.origin.kind === 'webhook') {
    renderWebhookBody(body, m.content || '');
  } else {
    body.textContent = m.content || '';
    if (m.role === 'user' && Array.isArray(m.attachments) && m.attachments.length) {
      renderImageAttachments(body, m.attachments);
    }
  }
  // Context `prompt.submit` hooks added for the model (docs/features/hooks.md).
  if (m.role === 'user') {
    const hookContext = promptHookContextElement(m.hooks);
    if (hookContext) body.appendChild(hookContext);
  }
  // Header line: role label on the left, HH:MM timestamp pushed
  // to the right edge of the message row.
  const head = document.createElement('div');
  head.className = 'chat-msg__head';
  const ts = document.createElement('span');
  ts.className = 'chat-msg__ts';
  if (m.ts) {
    ts.textContent = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } else {
    ts.hidden = true;
  }
  head.appendChild(role);
  // The prompt a recurring task started: say so, so scrolling back through
  // many runs shows where each one begins.
  if (m.role === 'user' && m.origin && m.origin.kind === 'schedule') {
    row.dataset.origin = 'schedule';
    const badge = document.createElement('span');
    badge.className = 'chat-msg__origin';
    badge.textContent = 'Scheduled · run ' + m.origin.run;
    head.appendChild(badge);
  }
  // The prompt a webhook call started (docs/features/webhook-turns.md).
  if (m.role === 'user' && m.origin && m.origin.kind === 'webhook') {
    row.dataset.origin = 'webhook';
    const badge = document.createElement('span');
    badge.className = 'chat-msg__origin';
    badge.textContent = 'Webhook · run ' + m.origin.run;
    head.appendChild(badge);
  }
  // A follow-up turn a `turn.end` hook started (docs/features/hooks.md).
  if (m.role === 'user' && m.origin && m.origin.kind === 'hook') {
    row.dataset.origin = 'hook';
    const badge = document.createElement('span');
    badge.className = 'chat-msg__origin';
    badge.textContent = 'Hook · ' + m.origin.hookId + ' · follow-up ' + m.origin.depth + '/3';
    head.appendChild(badge);
  }
  // Badges extension views set on this message (saved rows only).
  if (!isLive && refs.mcpAppContext && (m.role === 'user' || m.role === 'assistant')) {
    appendMessageAnnotations(head, refs.mcpAppContext.projectDir, refs.mcpAppContext.chatId, m);
  }
  head.appendChild(ts);
  row.appendChild(head);
  row.appendChild(body);
  if (m.role === 'user' || m.role === 'assistant') {
    const actions = document.createElement('div');
    actions.className = 'chat-msg__actions';
    // A live row streams into `_content` (the placeholder message it was
    // created from stays empty), so gather what is on screen right now. Every
    // other row copies its own message.
    actions.appendChild(buildCopyButton(() => {
    if (!isLive) return m;
    return { role: m.role, content: row._content || '', reasoning: row._reasoning || '' };
    }));
    // message.action views of active extensions (saved rows only).
    if (!isLive && refs.mcpAppContext) appendMessageActions(actions, refs.mcpAppContext.projectDir, m);
    row.appendChild(actions);
  }
  transcriptInsert(refs, row);
  // An unsaved row drawn with its clientId (the user bubble, a direct agent
  // answer) is keyed now, so the saved copy — same id — reuses this node.
  if (!isLive && typeof m.clientId === 'string' && m.clientId) row._rowKey = transcriptRowKey(m);
  if (m.role === 'assistant' && isLive) {
    row._body = body;
    row._content = m.content || '';
    row._reasoning = m.reasoning || '';
  }
  // Per-turn meta line (decision §14). Lives directly under the
  // assistant bubble and shows the model id, token counts, cost,
  // and live token rate. For non-assistant messages or for
  // assistant messages without a usage block, the line is hidden
  // — the typical case is a fresh chat before any AI turn, or a
  // transcript from before this commit shipped.
  if (m.role === 'assistant') {
    const meta = document.createElement('div');
    meta.className = 'chat-msg__meta';
    if (isLive) {
      // Live turns are empty while the user is typing; hide the
      // meta line so the row doesn't reserve a phantom line of
      // height before the first delta arrives.
      meta.hidden = true;
    } else if (m.usage || m.cost || m.modelId) {
      renderUsageMeta(meta, m, state);
    } else {
      meta.hidden = true;
    }
    row.appendChild(meta);
    row._meta = meta;
  }
  afterTranscriptAppend(refs, true);
}

// fillRowMeta(node, m, state)
//
// A bubble a follower streamed is drawn with its meta line hidden, and the
// live stream carries no usage. When its saved row arrives the node is
// reused, not rebuilt, so the line has to be filled in here or it stays
// hidden until a reload. The same goes for the provisional line a follower
// draws while streaming (live.js paintFollowerMeta): it has no cost, so the
// saved row replaces it. A line that already shows otherwise (the owner
// stream drew it, with its live tok/s) is left alone.
function fillRowMeta(node, m, state) {
  const meta = node && node._meta;
  if (!meta || !(meta.hidden || meta._provisional) || !m || m.role !== 'assistant') return;
  if (m.usage || m.cost || m.modelId) {
    renderUsageMeta(meta, m, state);
    meta._provisional = false;
  }
}

// ensureLiveStreamingBody(row)
//
// The streaming hot path must not rebuild the whole assistant body
// on every delta — that's `body.innerHTML = ''` + re-set of the full
// accumulated string per token, which is O(n) per delta and O(n²)
// for a long turn, plus a full DOM teardown/recreate. So the live
// row's body is switched to "streaming mode" exactly once (on the
// first delta), after which subsequent deltas append a single text
// node. Returns the body element.
function ensureLiveStreamingBody(row) {
  const body = row && row._body;
  if (!body) return body;
  if (!row._streaming) {
    renderAssistantBody(body, row._content || '', row._reasoning || '', false);
    row._streaming = true;
  }
  return body;
}

// appendTextToAnswer(body, text)
//
// Append a delta as a text node to the streaming answer element,
// creating it if needed. textContent assignment would re-encode the
// entire accumulated string; a text node touches only the new bytes.
function appendTextToAnswer(body, text) {
  if (!body || text == null) return;
  let answer = body.querySelector('.chat-msg__answer');
  if (!answer) {
    answer = document.createElement('div');
    answer.className = 'chat-msg__answer';
    body.appendChild(answer);
  }
  answer.appendChild(document.createTextNode(text));
}

// appendTextToReasoning(body, text)
//
// Append a delta as a text node to the streaming reasoning block.
// Reasoning <details> is only created when reasoning is actually
// present; if a reasoning delta arrives after the answer was already
// streaming without one, rebuild the body so the block appears in the
// correct order ahead of the answer.
function appendTextToReasoning(body, text) {
  if (!body || text == null) return;
  let rbody = body.querySelector('.chat-msg__reasoning-body');
  if (!rbody) {
    // Reasoning is newly present — rebuild so the block slots in
    // ahead of the answer (the accumulated content is preserved).
    const row = body._owner || null;
    return renderAssistantBody(body, row ? row._content : '', row ? row._reasoning : text, false);
  }
  rbody.appendChild(document.createTextNode(text));
}

// appendDeltaToLive(delta, refs, state)
//
// Find the live row and append text to it. Lazily creates the live
// row if it doesn't exist (the first delta of a turn can arrive
// after a tool call, in which case no live row is on screen yet).
// Appends incrementally (see ensureLiveStreamingBody) instead of
// rebuilding the whole body on every token.
export function appendDeltaToLive(delta, refs, state) {
  if (refs && refs.liveTailStore) {
    const mid = (state && state.chat && state.chat.modelId) || '';
    refs.liveTailStore.appendDelta(delta, { modelId: mid });
    afterTranscriptAppend(refs, false);
    return;
  }
  if (!refs.transcript.current) return;
  let liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (!liveRow) {
    const mid = (state.chat && state.chat.modelId) || '';
    appendMessageToTranscript({ role: 'assistant', content: '', reasoning: '', ts: new Date().toISOString(), modelId: mid }, true, refs, state);
    liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  }
  if (liveRow) {
    // Switch to streaming mode BEFORE accumulating the delta: the
    // one-time initial render in ensureLiveStreamingBody must see the
    // pre-delta content (empty on the first token), otherwise the
    // delta below would be rendered twice.
    const body = ensureLiveStreamingBody(liveRow);
    if (body) body._owner = liveRow;
    liveRow._content = (liveRow._content || '') + delta;
    appendTextToAnswer(body, delta);
    afterTranscriptAppend(refs, false);
  }
}

// restoreLiveSegment(data, refs, state)
//
// Paint the in-progress segment a follower receives when it joins a run
// mid-turn (`live_segment`, see src/live-chat.js addSubscriber). Text deltas
// are not buffered server-side, so without this a returning page shows
// "streaming…" and no bubble until the segment ends and is persisted.
//
// Idempotent by construction: the row is left un-finalized (`data-live` is
// kept) and `_streaming` is set, so the deltas that follow this snapshot
// append to it through appendDeltaToLive's normal path instead of re-entering
// ensureLiveStreamingBody's one-time whole-string render. Calling it again
// with the same text — a second subscription to the same chat — repaints the
// same content rather than concatenating it.
export function restoreLiveSegment(data, refs, state) {
  if (refs && refs.liveTailStore && data) {
    const text = typeof data.text === 'string' ? data.text : '';
    const reasoning = typeof data.reasoning === 'string' ? data.reasoning : '';
    if (!text && !reasoning) return;
    const mid = (state && state.chat && state.chat.modelId) || '';
    refs.liveTailStore.restore({ modelId: mid, content: text, reasoning });
    afterTranscriptAppend(refs, false);
    return;
  }
  if (!refs.transcript.current || !data) return;
  const text = typeof data.text === 'string' ? data.text : '';
  const reasoning = typeof data.reasoning === 'string' ? data.reasoning : '';
  if (!text && !reasoning) return;
  let liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (!liveRow) {
    const mid = (state.chat && state.chat.modelId) || '';
    appendMessageToTranscript({ role: 'assistant', content: '', reasoning: '', ts: new Date().toISOString(), modelId: mid }, true, refs, state);
    liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  }
  if (!liveRow || !liveRow._body) return;
  // The subscription sends its snapshot BEFORE subsequent deltas. Replace
  // retained partial text on reconnect, including tokens missed while away.
  liveRow._content = text;
  liveRow._reasoning = reasoning;
  // One render of the snapshot, then flip to append mode so the next delta
  // touches only its own text node.
  renderAssistantBody(liveRow._body, text, reasoning, false);
  liveRow._body._owner = liveRow;
  liveRow._streaming = true;
  afterTranscriptAppend(refs, false);
}

// finalizeLiveSegment(refs, state, seq)
//
// Handle the follower's `assistant_turn_end`: the segment it was streaming was
// just persisted as a transcript row. Two things have to happen.
//
//  1. Adopt the row's seq onto the live node (see transcriptRowKey). The
//     reconciler keys rows by seq, so once the persisted message syncs in,
//     it matches this node and reuses it — rendering the final markdown in
//     place. Without the adoption the same turn is drawn twice: the node the
//     follower streamed into, and the persisted row that arrives with no
//     match.
//  2. Leave the node un-marked but render its text as final markdown, so the
//     segment looks settled rather than perpetually mid-stream.
//
// The next delta creates a fresh live row (no `data-live` node remains),
// which is the same one-row-per-segment shape the owner stream produces.
export function finalizeLiveSegment(refs, state, seq, clientId) {
  if (refs && refs.liveTailStore) {
    const snap = refs.liveTailStore.getSnapshot();
    // Bridge the gap to the follower poll without advancing its seq cursor:
    // earlier tool rows may still be in flight. The persisted clientId wins.
    if (snap.active && clientId && !state.messages.some(m => m.clientId === clientId || (seq != null && m.seq === seq))) {
      state.messages = state.messages.concat({ role: 'assistant', clientId, modelId: snap.modelId,
        ts: snap.ts, content: snap.content, reasoning: snap.reasoning, images: snap.images });
    }
    refs.liveTailStore.clearSegment();
    return;
  }
  if (!refs.transcript.current) return;
  const liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (!liveRow) return;
  delete liveRow.dataset.live;
  liveRow.removeAttribute('aria-live');
  liveRow._streaming = false;
  if (liveRow._body) {
    renderAssistantBody(liveRow._body, liveRow._content || '', liveRow._reasoning || '', true);
  }
  // Adopt the identity the server wrote the row with, so the message sync
  // reconciles onto this node. `seq` is absent for a segment that was never
  // persisted (no text) — then the node is simply left for the next full
  // rebuild to drop.
  // The saved row's clientId wins (it is what transcriptRowKey returns for
  // that row); seq is the fallback for a server that does not send one.
  if (typeof clientId === 'string' && clientId) {
    liveRow._rowKey = 'cid:' + clientId;
  } else if (typeof seq === 'number' && Number.isFinite(seq)) {
    liveRow._rowKey = 'seq:' + seq;
  }
}

// clearLiveSegment(refs, state)
//
// Remove a live bubble that no longer has a segment behind it — the run ended
// before its `assistant_turn_end` arrived. The final persisted row comes from
// the poll the caller kicks right after, so the un-finalized node would
// otherwise show the turn a second time.
export function clearLiveSegment(refs, state, preservePendingOutput = false) {
  if (refs && refs.liveTailStore) {
    refs.liveTailStore.clearSegment();
    if (!preservePendingOutput) refs._pendingShellOutput = null;
    return;
  }
  if (!refs.transcript.current) return;
  const liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (liveRow && liveRow.parentNode) liveRow.remove();
  // A reconnect preserves chunks already consumed before their cards painted;
  // run completion drops them because the persisted result is authoritative.
  if (!preservePendingOutput) refs._pendingShellOutput = null;
}

// appendImageToLive(image, refs)
//
// Draw a picture the chat's own model generated (top-level `image` event)
// while the turn is still running. It gets its own row after the live
// bubble — the bubble's body is re-rendered as text streams in, which would
// erase it — marked `data-live-image` so clearLiveImages() drops it once
// the end-of-turn sync brings the saved row that carries the same picture.
export function appendImageToLive(image, refs) {
  if (refs && refs.liveTailStore && image) {
    refs.liveTailStore.appendImage(image);
    afterTranscriptAppend(refs, false);
    return;
  }
  if (!refs.transcript.current || !image || !image.data) return;
  const row = document.createElement('div');
  // Not `chat-msg--assistant`: segment code finds the last assistant row
  // to paint its meta line, and this placeholder has none.
  row.className = 'chat-msg chat-msg--live-image';
  row.dataset.liveImage = '1';
  const body = document.createElement('div');
  body.className = 'chat-msg__body';
  renderSubagentImages(body, [image]);
  row.appendChild(body);
  const liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (liveRow && liveRow.parentNode) liveRow.parentNode.insertBefore(row, liveRow.nextSibling);
  else refs.transcript.current.appendChild(row);
  afterTranscriptAppend(refs, false);
}

export function clearLiveImages(refs) {
  if (!refs.transcript.current) return;
  for (const row of refs.transcript.current.querySelectorAll('[data-live-image="1"]')) row.remove();
}

// appendReasoningToLive(delta, refs, state)
export function appendReasoningToLive(delta, refs, state) {
  if (refs && refs.liveTailStore) {
    const mid = (state && state.chat && state.chat.modelId) || '';
    refs.liveTailStore.appendReasoning(delta, { modelId: mid });
    afterTranscriptAppend(refs, false);
    return;
  }
  if (!refs.transcript.current) return;
  let liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (!liveRow) {
    const mid = (state.chat && state.chat.modelId) || '';
    appendMessageToTranscript({ role: 'assistant', content: '', reasoning: '', ts: new Date().toISOString(), modelId: mid }, true, refs, state);
    liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  }
  if (liveRow) {
    // Same ordering as appendDeltaToLive: ensureLiveStreamingBody must
    // see the pre-delta content for its one-time initial render, else
    // the first reasoning token would appear twice.
    const body = ensureLiveStreamingBody(liveRow);
    if (body) body._owner = liveRow;
    liveRow._reasoning = (liveRow._reasoning || '') + delta;
    appendTextToReasoning(body, delta);
    afterTranscriptAppend(refs, false);
  }
}

// appendErrorCard(message, refs, state, opts)
//
// Render a failed turn as an inline error bubble (system role with
// an `is-error` flag for styling). Used for SSE `error` events and
// client-side send failures so failures are part of the transcript
// the user is looking at — not only in the composer's tiny status
// line, which is easy to miss and gets overwritten by the next
// status update. textContent only: provider error bodies may carry
// markup and must never be injected as HTML.
//
// `opts.onRetry` optionally attaches a tap target to the card that
// re-sends the failed user turn. `opts.persist: false` renders a row that
// is already present in state.messages without appending it a second time.
export function appendErrorCard(message, refs, state, opts) {
if (!refs.transcript.current) return;
// Keep local failures classified exactly like saved failures. Otherwise a
// rebuild turns this row into a plain system bubble and drops its Retry.
const errorContent = /^⚠(?:\s|$)/.test(String(message || '')) ? String(message) : '⚠ ' + String(message || 'Request failed');
// With the virtualized TranscriptView mounted, state.messages is the source of
// truth: append the error row there and let the list render it.
if (refs && refs.liveTailStore) {
  if (state && (!opts || opts.persist !== false)) {
    const errRow = { role: 'system', content: errorContent, ts: new Date((opts && opts.ts) || Date.now()).toISOString() };
    if (opts && typeof opts.clientId === 'string' && opts.clientId) errRow.clientId = opts.clientId;
    state.messages = state.messages.concat([errRow]);
  }
  afterTranscriptAppend(refs, true);
  return;
}
const empty = refs.transcript.current.querySelector('.chat-view__empty');
if (empty) empty.remove();
const row = document.createElement('div');
row.className = 'chat-msg chat-msg--system is-error';
const head = document.createElement('div');
head.className = 'chat-msg__head';
const role = document.createElement('div');
role.className = 'chat-msg__role';
role.textContent = 'error';
const ts = document.createElement('span');
ts.className = 'chat-msg__ts';
ts.textContent = new Date((opts && opts.ts) || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
head.appendChild(role);
head.appendChild(ts);
const body = document.createElement('div');
body.className = 'chat-msg__body';
body.textContent = errorContent;
row.appendChild(head);
row.appendChild(body);
if (opts && typeof opts.onRetry === 'function') {
const actions = document.createElement('div');
actions.className = 'chat-msg__actions';
const retry = document.createElement('button');
retry.className = 'btn btn--small chat-msg__retry';
retry.type = 'button';
retry.textContent = 'Retry';
retry.addEventListener('click', () => opts.onRetry());
actions.appendChild(retry);
row.appendChild(actions);
}
transcriptInsert(refs, row);
if (state && (!opts || opts.persist !== false)) {
// A stream error the server saved carries that row's clientId, so the saved
// copy replaces this card on the next sync. A purely local failure (network,
// HTTP reject) has none and stays client-only.
const errRow = { role: 'system', content: errorContent, ts: new Date((opts && opts.ts) || Date.now()).toISOString() };
if (opts && typeof opts.clientId === 'string' && opts.clientId) errRow.clientId = opts.clientId;
state.messages = state.messages.concat([errRow]);
row._rowKey = transcriptRowKey(errRow);
}
afterTranscriptAppend(refs, true);
}

// TOOL_VERBS — verb-style labels for the built-in tools, shown in
// the card header instead of the raw snake_case name (the "Reading
// index.ts" style used by modern agentic editors). Unknown tools
// (MCP etc.) fall back to their raw name.
const TOOL_VERBS = {
  read_file: 'Read',
  group_read: 'Read group',
  group_edit: 'Edited group',
  list_files: 'Listed',
  search_files: 'Searched',
  edit_file: 'Edited',
  write_file: 'Wrote',
  shell: 'Ran',
  group_cli: 'Ran group',
  subagent: 'Subagent',
  ask_user: 'Question',
  restart_app: 'Restarted',
  cli_send: 'Typed in terminal',
  cli_read: 'Read terminal',
  job_status: 'Job status',
  job_cancel: 'Cancelled job',
  schedule_wake: 'Scheduled wake',
  schedule_list: 'Schedules',
  schedule_cancel: 'Cancelled wake',
  webhook_create: 'Webhook',
  webhook_status: 'Webhook status',
  webhook_delete: 'Deleted webhook',
  hook_create: 'Added a hook',
  hook_list: 'Hooks',
  hook_delete: 'Deleted a hook',
  run_start: 'Run started',
  run_status: 'Run status',
  run_end: 'Run ended',
  list_chats: 'Listed chats',
  get_chat: 'Read chat',
  create_chat: 'Created chat',
  update_chat: 'Updated chat',
  delete_chat: 'Deleted chat',
  search_chats: 'Searched chats',
  change_working_folder: 'Folder',
  search_models: 'Models',
  start_chat: 'Started chat',
  attach_chat_image: 'Attached image',
  list_chat_attachments: 'Attachments',
  list_artifacts: 'Artifacts',
  read_artifact: 'Read artifact',
  save_artifact: 'Saved artifact',
  delete_artifact: 'Deleted artifact',
  export_artifact: 'Exported artifact',
  get_settings: 'Settings',
  update_settings: 'Updated settings',
  list_projects: 'Projects',
  get_app_info: 'App info',
  list_features: 'Features',
  show_chat_app: 'Chat App',
  create_mcp_app: 'MCP App',
  webpreview: 'Preview',
  task: 'Tasks',
  subagent_messages: 'Worker msgs',
  subagent_status: 'Worker status',
  subagent_stop: 'Stopped worker',
  subagent_send: 'Sent to worker',
  subagent_group_create: 'Created group',
  subagent_group_update: 'Updated group',
  subagent_publish: 'Shared note',
  subagent_read: 'Read note',
  subagent_group_status: 'Group status',
  subagent_decision: 'Decision',
  subagent_conflict: 'Conflict'
};

export function toolCardLabel(toolName) {
  const name = normalizeToolName(toolName);
  if (TOOL_VERBS[name]) return TOOL_VERBS[name];
  if (name && name.startsWith('mcp__')) {
    const parts = name.split('__').filter(Boolean);
    return parts[parts.length - 1] || name;
  }
  return name || 'tool';
}

function shortToolText(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

// One-line argument budget: the tool card head and the nested subagent
// rows truncate the same call at the same length. The value lives in
// tools.js, next to formatToolArgsFull — the full form the expanded card
// renders — so the two halves of the truncation rule cannot drift.
//
// The head also keeps the untruncated text on `title` (see finishToolCardHead),
// so a task clipped by the row width can still be read in full.

// buildSubagentToolRow(name, id, argsText, argsObj)
//
// The nested row a delegated run shows for one of its tool calls. It
// reuses the main card head's classes — `.tool-card__name` for the verb
// label, `.tool-card__args` for the one-line arguments,
// `.tool-card__result-summary` and `.tool-card__pill` — so the tool name
// and its content render at the main transcript's type scale, casing,
// truncation budget and status-dot size instead of on a private style
// scale. The row is NOT a `.tool-card__head`, but it does fold: its result
// preview (and a running shell's live output) is hidden until the row is
// opened, so a delegated run that read five files is five compact rows
// rather than five files inline. The chevron is a real <button> (keyboard
// and screen-reader reachable); a tap anywhere on the row line toggles too.
// See setNestedRowOpen for the open/closed policy.
function buildSubagentToolRow(name, id, argsText, argsObj) {
  const row = document.createElement('div');
  row.className = 'tool-card__subagent-tool';
  if (id) row.dataset.nestedToolId = String(id);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'tool-card__subagent-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-label', toolCardLabel(name) + ' result');
  toggle.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M9 5.5 15.5 12 9 18.5l1.4 1.4L18.3 12l-7.9-7.9L9 5.5Z"/></svg>';
  row.appendChild(toggle);
  // One handler for the whole row: the button's own click (mouse, Enter,
  // Space) bubbles here, so there is no second listener to double-toggle.
  // Taps inside the revealed content (selecting output, opening an image)
  // must not fold the row they are reading.
  row.addEventListener('click', (e) => {
    const t = e && e.target;
    if (t && t.closest && t.closest('.tool-card__subagent-preview, .tool-card__shell-live-pre')) return;
    const open = !row.classList.contains('is-open');
    row._userOpen = open;
    setNestedRowOpen(row, open);
  });
  const callName = document.createElement('span');
  callName.className = 'tool-card__name';
  callName.textContent = toolCardLabel(name);
  row.appendChild(callName);
  if (argsText) {
    const callArgs = document.createElement('pre');
    callArgs.className = 'tool-card__args';
    callArgs.textContent = shortToolText(argsText, TOOL_ARGS_PREVIEW_CHARS);
    if (callArgs.textContent !== argsText) callArgs.title = argsText;
    row.appendChild(callArgs);
  }
  const status = document.createElement('span');
  status.className = 'tool-card__pill tool-card__pill--busy';
  status.textContent = 'running';
  row.appendChild(status);
  // Keep the call's args on the row so its result preview and summary can
  // use them (a nested write_file renders the content it wrote).
  if (argsObj && typeof argsObj === 'object') row._toolArgs = argsObj;
  return row;
}

// fillSubagentToolRow(row, name, raw, args, okHint)
//
// Settle one nested row in place: flip the status dot busy → ok/error,
// add the collapsed result summary the main card shows, and render the
// per-tool preview. Call and result are two messages in the persisted
// nested transcript but ONE row on screen — both the live stream and the
// final render go through here, so the two views cannot disagree.
// `okHint` is the live result frame's authoritative ok flag; the settled
// transcript has no such flag and falls back to inspecting the body.
function fillSubagentToolRow(row, name, raw, args, okHint) {
  if (!row) return null;
  const toolName = normalizeToolName(name);
  const r = coerceToolResult(raw, toolName);
  const ok = typeof okHint === 'boolean' ? okHint : !(r && r.error);
  const status = row.querySelector('.tool-card__pill');
  if (status) {
    const partial = r && r.failedCount > 0 && r.succeededCount > 0;
    status.className = 'tool-card__pill ' + (partial ? 'tool-card__pill--partial' : ok ? 'tool-card__pill--ok' : 'tool-card__pill--err');
    status.textContent = partial ? 'Partial success' : ok ? 'ok' : 'error';
  }
  const summary = (ok || (r && r.failedCount > 0 && r.succeededCount > 0) || isExpectedToolFailure(name, r, ok)) ? formatResultSummary(name, r) : null;
  if (summary) {
    let summaryEl = row.querySelector('.tool-card__result-summary');
    if (!summaryEl) {
      summaryEl = document.createElement('span');
      summaryEl.className = 'tool-card__result-summary';
      row.insertBefore(summaryEl, status || null);
    }
    summaryEl.textContent = summary;
  }
  // A delegated `report_progress` / `task` call carries a progress level.
  // Draw it on the row itself (always visible, not behind the fold) so the
  // settled card still shows how far the subagent got.
  const level = ok ? progressLevelOf(toolName, r) : null;
  if (level) setNestedRowProgress(row, level);
  const oldPreview = row.querySelector('.tool-card__subagent-preview');
  if (oldPreview) oldPreview.remove();
  renderSubagentToolPreview(row, name, raw, args);
  // The same policy as a top-level card: a settled row is folded, a failed
  // one opens so the error is visible, and a row the user toggled keeps
  // the user's choice.
  setNestedRowOpen(row, typeof row._userOpen === 'boolean' ? row._userOpen : !ok);
  return r;
}

// setNestedRowProgress(row, level)
//
// Draw (or update) the progress bar on one nested subagent tool row.
// `level` is progressLevelOf()'s shape. The bar sits on its own full-width
// line under the row head and stays visible when the row is folded — the
// level IS the summary of a progress call. Reused by the live path
// (updateProgressCard routes a nested progress_update here) and the settled
// render (fillSubagentToolRow), so both views draw the same bar.
function setNestedRowProgress(row, level) {
  if (!row || !level) return;
  let wrap = row.querySelector('.tool-card__subagent-progress');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'tool-card__subagent-progress';
    const line = document.createElement('div');
    line.className = 'tool-card__progress-row';
    const barWrap = document.createElement('div');
    barWrap.className = 'tool-card__progress-bar-wrap';
    const bar = document.createElement('div');
    bar.className = 'tool-card__progress-bar';
    barWrap.appendChild(bar);
    const pct = document.createElement('span');
    pct.className = 'tool-card__progress-pct';
    line.appendChild(barWrap);
    line.appendChild(pct);
    const msg = document.createElement('div');
    msg.className = 'tool-card__progress-msg';
    wrap.appendChild(line);
    wrap.appendChild(msg);
    // Before the preview so the fold only hides the raw payload.
    const preview = row.querySelector('.tool-card__subagent-preview');
    if (preview) row.insertBefore(wrap, preview);
    else row.appendChild(wrap);
  }
  wrap.dataset.status = level.status;
  const bar = wrap.querySelector('.tool-card__progress-bar');
  if (bar) bar.style.width = level.percent + '%';
  const pct = wrap.querySelector('.tool-card__progress-pct');
  if (pct) pct.textContent = level.percent + '%';
  const msg = wrap.querySelector('.tool-card__progress-msg');
  if (msg) {
    msg.textContent = level.message || '';
    msg.hidden = !level.message;
  }
}

// setNestedRowOpen(row, open)
//
// Open or fold one nested subagent tool row. `is-open` is the only state
// the CSS reads; the toggle button mirrors it for assistive tech. The
// user's own choice is recorded separately (`row._userOpen`) by the row's
// click handler, so the automatic opens here never overwrite it.
function setNestedRowOpen(row, open) {
  if (!row) return;
  if (open) row.classList.add('is-open');
  else row.classList.remove('is-open');
  const toggle = row.querySelector('.tool-card__subagent-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

// snapshotNestedRowState(root) -> Map<nestedToolId, boolean>
//
// The rows inside a subagent card are rebuilt when the run settles (the
// live container is replaced by the settled render) and on every full
// transcript rebuild. Record only what the USER chose, keyed by the nested
// call id, so the rebuilt rows can adopt it; automatic state is recomputed.
function snapshotNestedRowState(root) {
  const out = new Map();
  if (!root || !root.querySelectorAll) return out;
  for (const row of root.querySelectorAll('.tool-card__subagent-tool')) {
    const id = row.dataset && row.dataset.nestedToolId;
    if (id && typeof row._userOpen === 'boolean') out.set(id, row._userOpen);
  }
  return out;
}

// restoreNestedRowState(root, state)
function restoreNestedRowState(root, state) {
  if (!root || !state || !state.size || !root.querySelectorAll) return;
  for (const row of root.querySelectorAll('.tool-card__subagent-tool')) {
    const id = row.dataset && row.dataset.nestedToolId;
    if (!id || !state.has(id)) continue;
    row._userOpen = state.get(id);
    setNestedRowOpen(row, row._userOpen);
  }
}

// buildToolCardHead(toolName, args, pillClass, pillText, resultSummary, toolArgs)
//
// The compact header row shared by tool_call and tool_result cards:
// a chevron, the verb-style tool label, the one-line arg summary,
// and a status dot (busy/ok/err) on the right. The whole row is the
// tap target for expand/collapse. The status element keeps the
// legacy `.tool-card__pill` classes so subagent code that toggles
// pill classes keeps working.
//
// `toolArgs` is the call's argument OBJECT, when the caller has it. `args` is
// only the formatted one-line text, so a card that has to render more than the
// generic arg summary (a delegated run names the agent it dispatched) cannot
// recover the agent from it. Kept separate so the display text stays a plain
// string for every existing caller.
function buildToolCardHead(toolName, args, pillClass, pillText, resultSummary, toolArgs) {
  const head = document.createElement('div');
  head.className = 'tool-card__head';
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'false');
  const chev = document.createElement('span');
  chev.className = 'tool-card__chev';
  chev.setAttribute('aria-hidden', 'true');
  chev.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M9 5.5 15.5 12 9 18.5l1.4 1.4L18.3 12l-7.9-7.9L9 5.5Z"/></svg>';
  const name = document.createElement('span');
  name.className = 'tool-card__name';
  name.textContent = toolCardLabel(toolName);
  // Name the agent on a delegated run's card. The model chooses an agent by
  // its stored name and the name is not otherwise recoverable from the card,
  // so without this a `@reviewer` dispatch and a generic delegation read
  // identically as "Subagent". Own element (not folded into the name) so it
  // can be styled as a chip and left out of the tap target's label.
  // An on-the-fly subagent's `name` wins over the saved agent it may run as,
  // so parallel workers on one saved agent stay distinguishable.
  if (isSubagentTool(toolName)) {
    const a = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};
    const savedAgent = typeof a.agent === 'string' ? a.agent.trim() : '';
    const runName = typeof a.name === 'string' ? a.name.trim() : '';
    if (runName || savedAgent) {
      const agent = document.createElement('span');
      agent.className = 'tool-card__agent';
      agent.textContent = runName || savedAgent;
      agent.title = savedAgent ? 'Saved agent: ' + savedAgent : 'Subagent';
      head.appendChild(chev);
      head.appendChild(name);
      head.appendChild(agent);
      return finishToolCardHead(head, toolName, args, pillClass, pillText, resultSummary);
    }
  }
  head.appendChild(chev);
  head.appendChild(name);
  return finishToolCardHead(head, toolName, args, pillClass, pillText, resultSummary);
}

// finishToolCardHead(head, toolName, args, pillClass, pillText, resultSummary)
//
// The half of the head that does not depend on the tool: the one-line argument
// summary, the collapsed result summary and the status dot, plus the tap
// handler. Split out so the subagent branch above can prepend the agent chip
// without duplicating (and drifting from) this markup.
function finishToolCardHead(head, toolName, args, pillClass, pillText, resultSummary) {
  // `args` may be either a raw arg object or an already-formatted
  // string (when the caller has the display text already). Pass it
  // through formatToolArgs either way: passing a string returns
  // that string unchanged.
  const argText = args == null ? '' : (typeof args === 'string' ? args : formatToolArgs(args, toolName));
  const pill = document.createElement('span');
  pill.className = 'tool-card__pill ' + pillClass;
  pill.textContent = pillText;
  if (argText) {
    const argsEl = document.createElement('pre');
    argsEl.className = 'tool-card__args';
    argsEl.textContent = isSubagentTool(toolName) ? argText : shortToolText(argText, TOOL_ARGS_PREVIEW_CHARS);
    // Generic tool heads keep a tooltip for their clipped arguments.
    // Subagent tasks wrap in full; retain the tooltip for compatibility.
    if (argsEl.textContent !== argText || isSubagentTool(toolName)) argsEl.title = argText;
    head.appendChild(argsEl);
  }
  // Collapsed result-summary: shown only when the card is a finished
  // result and a short summary string is available (exit code + duration,
  // byte count, etc.). Visible without tapping.
  if (resultSummary) {
    const summaryEl = document.createElement('span');
    summaryEl.className = 'tool-card__result-summary';
    summaryEl.textContent = resultSummary;
    head.appendChild(summaryEl);
  }
  head.appendChild(pill);
  head.addEventListener('click', () => {
    const card = head.closest('.tool-card');
    if (!card) return;
    card.classList.toggle('is-expanded');
    // Remember that the user drove the state: a collapsed shell card
    // the user closed stays collapsed when the successful result
    // lands (see appendToolResultCard).
    card._userCollapsed = !card.classList.contains('is-expanded');
    if (card.dataset && !card._userCollapsed) card.dataset.userOpen = '1';
    head.setAttribute('aria-expanded', String(!card._userCollapsed));
    // Result bodies build lazily on first expand (see
    // appendToolResultCard). Triggering the build here — inside the
    // toggle handler that always runs on tap — is robust regardless of
    // listener registration order or head replacement, which a
    // separate click listener was not: in several paths (rebuilt head,
    // restored cards) it never fired and the expanded card showed empty.
    if (card.classList.contains('is-expanded') && typeof card._lazyBody === 'function') {
    card._lazyBody();
    }
    // A card whose delegated transcript lives in `subagent_chat_store`
    // (src/subagent-chat-store.js) fetches it on open — the same moment the
    // body builds, so the placeholder never outlives the first tap.
    if (card.classList.contains('is-expanded') && typeof card._lazySubagentChat === 'function') {
    card._lazySubagentChat();
    }
  });
  head.addEventListener('keydown', event => {
    if (event.target !== head || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault(); head.click();
  });
  return head;
}

// Anonymous tool-call registry.
//
// Not every provider echoes a tool-call id, and a few internal call sites
// deliberately pass `id: null` (a subagent that failed to start, an MCP
// or tool error result). Call and result sides used to mint an INDEPENDENT
// random id in that case, so the result could never find its call card:
// it appended a second card and the call card stayed stuck on
// "Waiting for results…" forever. Remember the id minted for the call so
// the matching result can adopt it, preferring a name match when several
// unidentified calls are in flight.
function registerAnonToolCall(refs, id, name, card) {
if (!Array.isArray(refs._anonToolCalls)) refs._anonToolCalls = [];
refs._anonToolCalls.push({ id, name, card });
}
function takeAnonToolCallId(refs, name) {
const list = Array.isArray(refs._anonToolCalls) ? refs._anonToolCalls : [];
// Drop entries whose card is no longer in the tree (a rebuild wiped it)
// so a stale id can never be handed to an unrelated result.
const live = list.filter((entry) => entry && entry.card && entry.card.isConnected);
refs._anonToolCalls = live;
const wanted = normalizeToolName(name);
let index = live.findIndex((entry) => entry.name === wanted);
if (index === -1) index = 0;
const entry = live[index];
if (!entry) return null;
live.splice(index, 1);
return entry.id;
}
// appendToolCallCard(toolCall, refs)
//
// Render a tool_call event as a compact card above the live message
// (or appended if there is no live row). Subagent calls get a live
// body up front so the user can expand the card while the subagent
// is still running and watch nested tool activity stream in. Shell
// calls get an empty live body that fills as stdout/stderr chunks
// arrive (see handleShellOutputEvent).
//
// When `isReplay` is true (called from persisted-data rebuild with no
// live SSE stream), shell call cards show "Waiting for results…" instead
// of "Running…" and stay collapsed. There is no `shell_output` stream to
// fill them, so an auto-expanded empty body is confusing.
// Both direct composer commands and model streams enter here. The state
// setter publishes one immutable snapshot; never append a second DOM card.
function recordToolFrame(refs, phase, data) {
  const state = refs.transcriptState;
  if (!state || !data) return;
  const id = data.id ? String(data.id) : '';
  if (phase === 'call' && id && state.messages.some(m => m.role === 'tool' && m.phase === phase && m.toolCallId === id)) return;
  const row = { role: 'tool', phase, toolCallId: id, name: data.name || '', args: data.args || null,
    ts: new Date().toISOString() };
  if (phase === 'result') Object.assign(row, { ok: data.ok !== false, content: data.result, hooks: data.hooks });
  state.messages = state.messages.concat(row);
}

export function appendToolCallCard(toolCall, refs, isReplay) {
  if (refs && refs.liveTailStore) {
    if (!isReplay) recordToolFrame(refs, 'call', toolCall);
    // Still dismiss any superseded overlay card for this callId.
    if (refs.transcript.current && toolCall && toolCall.id) {
      for (const stale of refs.transcript.current.querySelectorAll(OVERLAY_CARD_SELECTOR)) {
        if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(toolCall.id)) {
          stale.remove();
        }
      }
    }
    afterTranscriptAppend(refs, false);
    return null;
  }
  if (!refs.transcript.current) return;
  const empty = refs.transcript.current.querySelector('.chat-view__empty');
  if (empty) empty.remove();
  const id = toolCall.id || ('call_' + Math.random().toString(36).slice(2, 10));
  // A call card supersedes the ask_user / authorization overlay card that
  // was mounted for the same call. The overlay card only removes itself
  // when the user answers it IN THIS TAB — answering from the OS
  // notification, or from another tab, leaves this one standing. The
  // tool_call frame then arrived as a second card with the same tool id,
  // so one question was on screen twice and the tool_result was folded
  // into the first match (the overlay card) while the call card sat on
  // "running" forever.
  let priorReview = toolCall.id ? takePendingShellReview(refs, toolCall.id) : null;
  if (toolCall.id) {
    for (const stale of refs.transcript.current.querySelectorAll(OVERLAY_CARD_SELECTOR)) {
      if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(toolCall.id)) {
        if (!priorReview && stale._shellReview) priorReview = stale._shellReview;
        stale.remove();
      }
    }
  }
  // Progress is the call's card, not a transient second row below it. Use
  // the same builder for live calls and persisted calls so the result and
  // later reconciliation keep this node at the call's conversation slot.
  if (normalizeToolName(toolCall.name) === 'report_progress' && progressLevelOf(toolCall.name, toolCall.args)) {
    const card = updateProgressCard(refs, Object.assign({}, toolCall.args, { callId: id }));
    if (card) {
      card.classList.add('tool-card--call');
      card.dataset.toolName = normalizeToolName(toolCall.name);
      card._toolArgs = toolCall.args;
      if (!toolCall.id) registerAnonToolCall(refs, id, normalizeToolName(toolCall.name), card);
    }
    return card;
  }
  const card = document.createElement('div');
  card.className = 'tool-card tool-card--call';
  card.dataset.toolId = id;
  card.dataset.toolName = normalizeToolName(toolCall.name);
  // Keep the call's arguments on the card. The matching `tool_result`
  // frame carries only the result, so a preview that renders the model's
  // own payload — write_file's content — reads it from here when the
  // card is expanded.
  card._toolArgs = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : null;
  card.appendChild(buildToolCardHead(toolCall.name, toolCall.args, 'tool-card__pill--busy', 'running', null, toolCall.args));
  if (isSubagentTool(toolCall.name)) {
    card.classList.add('tool-card--subagent');
    // Collapsed by default like every other tool card: the head shows the
    // task, cost and status; a tap opens the streamed nested activity.
    const body = document.createElement('div');
    body.className = 'tool-card__body';
    const live = document.createElement('div');
    live.className = 'tool-card__subagent-live';
    const hint = document.createElement('div');
    hint.className = 'tool-card__subagent-live-hint';
    hint.innerHTML = '<span class="tool-card__spinner" aria-hidden="true"></span>Subagent is working…';
    live.appendChild(hint);
    body.appendChild(live);
    card.appendChild(body);
  } else if (normalizeToolName(toolCall.name) === 'shell' || normalizeToolName(toolCall.name) === 'group_cli') {
    const body = document.createElement('div');
    body.className = 'tool-card__body';
    const live = document.createElement('div');
    live.className = 'tool-card__shell-live';
    const hint = document.createElement('div');
    hint.className = 'tool-card__shell-live-hint';
    hint.textContent = isReplay ? 'Waiting for results…' : 'Running…';
    const pre = document.createElement('pre');
    pre.className = 'tool-card__shell-live-pre';
    live.appendChild(hint);
    live.appendChild(pre);
    body.appendChild(live);
    card.appendChild(body);
    // Only auto-expand when the card was created by a live stream
    // (shell_output chunks need the body visible). From replayed
    // persisted data the result soon replaces the card anyway.
    if (!isReplay) card.classList.add('is-expanded');
    // Drain the output that arrived before this card existed (see
    // bufferPendingShellOutput). Done here, not on the generic insert below,
    // because this is the one point where the live preview <pre> is on the
    // card and the call id is known.
    const held = takePendingShellOutput(refs, toolCall.id);
    if (held.length) {
    card.classList.add('is-expanded');
    if (hint) hint.textContent = 'Running…';
    for (const chunk of held) appendShellLiveChunk(pre, chunk);
    }
    if (priorReview) applyReviewToCard(card, priorReview);
  }
// Other tools have no expandable body until a tool_result arrives.
// Their header already shows the call arguments; creating a body here
// would expose placeholder text instead of actual tool output.
  card.querySelector('.tool-card__head')?.setAttribute('aria-expanded', String(card.classList.contains('is-expanded')));
  transcriptInsert(refs, card);
  indexToolCard(refs, id, card);
  // While a subagent is running, it stays pinned to the bottom of the
  // transcript as the parent or sibling agents perform other work. A slot
  // marker sitting at the call's original chronological position lets the
  // card return to its exact place once its final result lands.
  if (isSubagentTool(toolCall.name)) ensureSubagentSlotMarker(card);
  afterTranscriptAppend(refs, true);
  // Park the minted id when the provider gave us none, so the matching
  // result can adopt it instead of appending a duplicate card.
  if (!toolCall.id) registerAnonToolCall(refs, id, normalizeToolName(toolCall.name), card);
  // Return the card so a caller that learns the real call id LATER (the
  // direct @agent dispatch, whose id only exists once the server answers)
  // can key it to that id instead of stranding a second card beside it.
  return card;
  }


// PENDING_SHELL_OUTPUT_MAX_CHARS
//
// Upper bound on the shell output held for a card that does not exist yet
// (see bufferPendingShellOutput). Enough for a command's opening burst, small
// enough that an orphaned buffer cannot grow without limit.
const PENDING_SHELL_OUTPUT_MAX_CHARS = 64 * 1024;

// SHELL_LIVE_PREVIEW_MAX_CHARS
//
// Cap on the live shell preview. `textContent += delta` rebuilt the whole
// accumulated string on every chunk — O(n²) over a command's output, plus an
// `includes(marker)` scan of the full text — and on returning to a running
// chat the entire buffered output is replayed in one burst, so a long build
// log could lock the page for a moment. Appending a text node touches only the
// new bytes, and the cap bounds what a single card can hold: past it the tail
// is replaced by a one-time truncation notice, and the final `tool_result`
// (which replaces this preview entirely) carries the complete output anyway.
const SHELL_LIVE_PREVIEW_MAX_CHARS = 120 * 1024;

const SHELL_LIVE_TRUNCATION_NOTICE = '\n… live preview truncated — the full output is in the result below\n';

// appendShellLiveChunk(pre, data)
//
// Append one `shell_output` chunk to a shell card's live preview, inserting
// the stderr separator the first time a stderr chunk arrives (so a command
// that writes to both streams reads in order).
//
// Appends a single text node per chunk rather than re-assigning `textContent`,
// which re-encoded the whole accumulated string on every chunk (O(n²) over the
// command's output). The stderr marker is tracked per element (`_stderrMarked`)
// instead of being searched for in the full text on every stderr chunk — that
// scan was O(n) per chunk for a marker that can only ever appear once.
function appendShellLiveChunk(pre, data) {
  if (!pre) return;
  if (pre._liveTruncated) return;
  if (data.stream === 'stderr') {
    pre.dataset.hasStderr = '1';
    if (!pre._stderrMarked) {
      pre._stderrMarked = true;
      pre.appendChild(document.createTextNode('\n── stderr ──\n'));
    }
  }
  const delta = String(data.delta || '');
  if (!delta) return;
  const used = pre._liveChars || 0;
  if (used + delta.length > SHELL_LIVE_PREVIEW_MAX_CHARS) {
    const room = Math.max(0, SHELL_LIVE_PREVIEW_MAX_CHARS - used);
    if (room) {
      pre.appendChild(document.createTextNode(delta.slice(0, room)));
      pre._liveChars = used + room;
    }
    pre._liveTruncated = true;
    pre.appendChild(document.createTextNode(SHELL_LIVE_TRUNCATION_NOTICE));
    return;
  }
  pre.appendChild(document.createTextNode(delta));
  pre._liveChars = used + delta.length;
}

// bufferPendingShellOutput(refs, data) -> bool
//
// Park a `shell_output` chunk whose tool card does not exist yet, and return
// true when it was parked. A live follower's stream can deliver output before
// the card is on screen: the server does not broadcast `tool_call` on the live
// stream (that row is persisted, so it reaches the follower through the
// message sync), which can land strictly later than the first output chunks.
// Dropping those chunks — what the old code did by returning false — lost the
// first second or more of every command's output, and permanently: the stream's
// cursor has already moved past them, so they are never re-sent.
//
// Keyed by call id, consumed by appendToolCallCard when it builds the card.
function bufferPendingShellOutput(refs, data) {
  const id = data && data.id != null ? String(data.id) : '';
  if (!id) return false;
  const pending = refs._pendingShellOutput || (refs._pendingShellOutput = new Map());
  let entry = pending.get(id);
  if (!entry) {
    entry = { chunks: [], chars: 0, stderr: false };
    pending.set(id, entry);
  }
  const delta = String(data.delta || '');
  // Bound the hold: output that arrives before its card exists is normally a
  // second or two of the command's start, but a tool call the follower never
  // learns about (its persisted row was already in the fetched window) would
  // otherwise accumulate the whole command here forever.
  if (entry.chars + delta.length > PENDING_SHELL_OUTPUT_MAX_CHARS) return true;
  if (data.stream === 'stderr') entry.stderr = true;
  entry.chunks.push({ stream: data.stream, delta });
  entry.chars += delta.length;
  return true;
}

// takePendingShellOutput(refs, id) -> array
//
// Claim the buffered chunks for a call id, leaving nothing behind. Called once,
// when the card for that id is built.
function takePendingShellOutput(refs, id) {
  const pending = refs._pendingShellOutput;
  if (!pending || !id) return [];
  const key = String(id);
  const entry = pending.get(key);
  if (!entry) return [];
  pending.delete(key);
  return entry.chunks;
}

// handleShellOutputEvent(data, refs)
//
// Fold a live `shell_output` SSE chunk into the matching shell tool
// card's live preview. The full result still arrives as tool_result
// and replaces the live view; this only fills the wait.
export function handleShellOutputEvent(data, refs) {
  if (refs && refs.liveTailStore && data && data.id && data.delta) {
    refs.liveTailStore.appendShellOutput(data.id, data.delta, data.stream || 'stdout');
    afterTranscriptAppend(refs, false);
    return true;
  }
  if (!refs.transcript.current || !data) return false;
  const card = data.id ? findToolCard(refs, data.id) : null;
  // No card yet: hold the chunk for the card that is about to be created
  // instead of dropping it (see bufferPendingShellOutput).
  if (!card) return bufferPendingShellOutput(refs, data);
  const pre = card.querySelector('.tool-card__shell-live-pre');
  if (!pre) return false;
  // Auto-expand the live preview the first time a real delta arrives —
  // but never override an explicit user collapse. The user's collapse
  // (head tap sets card._userCollapsed) is intent and must win over the
  // live-output auto-open, otherwise an output chunk arriving after a
  // deliberate collapse visibly pops the card back open. A card rebuilt
  // from persisted data mid-run (syncFromRevision / reconnect poll) has
  // _userCollapsed undefined, so it still opens on the first delta.
  if (!card.classList.contains('is-expanded') && !card._userCollapsed) {
    card.classList.add('is-expanded');
    card.querySelector('.tool-card__head')?.setAttribute('aria-expanded', 'true');
  }
  const hint = card.querySelector('.tool-card__shell-live-hint');
  if (hint && hint.textContent !== 'Running…') hint.textContent = 'Running…';
  appendShellLiveChunk(pre, data);
  scrollToolBodyToBottomSoon(pre);
  afterTranscriptAppend(refs, false);
  return true;
}

// bufferPendingShellReview(refs, data) -> bool
//
// Park a `shell_review` frame whose card has not mounted yet (for example,
// when `mountOverlayCard` is still waiting on `whenTranscriptSettled`).
function bufferPendingShellReview(refs, data) {
  const id = data && data.id != null ? String(data.id) : '';
  if (!id) return false;
  const pending = refs._pendingShellReview || (refs._pendingShellReview = new Map());
  if (pending.size > 100 && !pending.has(id)) {
    pending.delete(pending.keys().next().value);
  }
  pending.set(id, data);
  return true;
}

// takePendingShellReview(refs, id) -> object | null
export function takePendingShellReview(refs, id) {
  const pending = refs && refs._pendingShellReview;
  if (!pending || !id) return null;
  const key = String(id);
  const entry = pending.get(key) || null;
  if (entry) pending.delete(key);
  return entry;
}

// handleShellReviewEvent(data, refs)
//
// Fold a `shell_review` frame into the card for that call: the approval card
// when the call is still waiting for a decision, otherwise the shell call /
// result card. The review is produced by a second model BEFORE anything runs
// (docs/features/shell-review.md), so the normal order is: the call lands, its
// approval card mounts, then the verdict lands into it. A fast reviewer can
// beat the card; the buffered live replay and `bufferPendingShellReview` cover
// that, and both cases use the same in-place update, so a verdict never
// produces a second card.
//
// Returns true when a card took (or buffered) the review, false when there is
// nothing to attach it to.
export function handleShellReviewEvent(data, refs) {
  if (refs && refs.liveTailStore && data && data.id) {
    refs.liveTailStore.setShellReview(data.id, data);
  }
  if (!refs || !refs.transcript || !refs.transcript.current || !data || !data.id) return false;
  const host = refs.transcript.current;
  const key = cssEscape(String(data.id));
  const authCard = host.querySelector(
    '.tool-card--authorization[data-auth-call-id="' + key + '"],' +
    '.tool-card--authorization[data-auth-decision-id="' + key + '"]'
  );
  const card = authCard || findToolCard(refs, data.id);
  if (!card) return bufferPendingShellReview(refs, data);
  return applyReviewToCard(card, data);
}

// findSubagentCard(refs, parentCallId)
//
// Locate the parent subagent card for a nested stream event. Falls
// back to the most recent subagent card when the id is missing
// (some providers don't echo tool call ids).
function findSubagentCard(refs, parentCallId) {
  if (!refs.transcript.current) return null;
  if (parentCallId) {
    return findToolCard(refs, parentCallId);
  }
  const cards = refs.transcript.current.querySelectorAll('.tool-card--subagent');
  return cards.length ? cards[cards.length - 1] : null;
}

// firstRunningNestedSubagentRow(live) -> Element | null
function firstRunningNestedSubagentRow(live) {
  if (!live || !live.children) return null;
  for (const child of live.children) {
    if (child && child.dataset && child.dataset.nestedSubagent === '1' && child.dataset.settled !== '1') return child;
  }
  return null;
}

// firstUnsettledNestedToolRow(live) -> Element | null
function firstUnsettledNestedToolRow(live) {
  if (!live || !live.children) return null;
  for (const child of live.children) {
    if (hasClass(child, 'tool-card__subagent-tool') && (!child.dataset || child.dataset.settled !== '1')) return child;
  }
  return null;
}

// ensureSubagentLive(card)
function ensureSubagentLive(card) {
  if (!card) return null;
  let body = card.querySelector('.tool-card__body');
  if (!body) {
    body = document.createElement('div');
    body.className = 'tool-card__body';
    card.appendChild(body);
  }
  let live = card.querySelector('.tool-card__subagent-live');
  if (!live) {
    live = document.createElement('div');
    live.className = 'tool-card__subagent-live';
    body.appendChild(live);
  }
  return live;
}

// handleSubagentStreamEvent(ev, data, refs)
//
// Fold a nested subagent stream event into the parent subagent
// card's live container. Returns true when the event was consumed
// and should not hit the normal handlers.
export function handleSubagentStreamEvent(ev, data, refs) {
  if (!refs.transcript.current) return false;
  // Nested subagent_event envelope (depth >= 2): a child subagent forwarded
  // a grandchild's event wrapped in another `subagent_event`. Clear any
  // overlay card for the innermost call id (so a decided approval card for a
  // nested subagent's tool call disappears even when its parent isn't a
  // top-level card) and unwrap to the innermost event.
  if (ev && ev.eventName === 'subagent_event' && data) {
    let innerKind = data.kind;
    let innerData = data.data;
    while (innerKind === 'subagent_event' && innerData) {
      innerKind = innerData.kind;
      innerData = innerData.data;
    }
    if ((innerKind === 'tool_call' || innerKind === 'tool_result') && innerData && innerData.id) {
      for (const stale of refs.transcript.current.querySelectorAll(OVERLAY_CARD_SELECTOR)) {
        if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(innerData.id)) stale.remove();
      }
    }
    const innerCard = findSubagentCard(refs, data.parentCallId);
    if (innerCard || refs.liveTailStore) return handleSubagentStreamEvent({ eventName: innerKind }, Object.assign({}, innerData || {}, { parentCallId: data.parentCallId }), refs);
    return true;
  }
  const card = findSubagentCard(refs, data && data.parentCallId);
  if (!card && refs.liveTailStore && data?.parentCallId) {
    // The stream can beat both the Preact commit and the follower's call page.
    const pending = refs._pendingAgentFrames ||= new Map();
    const id = String(data.parentCallId);
    const frames = pending.get(id) || [];
    frames.push({ ev, data });
    if (frames.length > 512) frames.shift();
    pending.set(id, frames);
    if (pending.size > 32) pending.delete(pending.keys().next().value);
    return true;
  }
  if (!card) return false;
  if (refs.liveTailStore && card.classList.contains('tool-card--result')) return true;
  // A delegated round just settled: re-read the running cost from the frame's
  // own result (its `totalCost` is the run's price SO FAR) and redraw it on
  // the head. The mid-run `usage_update` frames land while the run is still
  // streaming; this keeps the figure correct through the gaps between them —
  // notably on a live follower that attached after the updates were sent.
  if (ev && ev.eventName === 'tool_result' && data && data.name === 'subagent') {
    const settled = subagentCostFromResult(data.result);
    if (settled != null) setSubagentCardCost(card, settled);
  }
  if (ev.eventName === 'usage_update') {
    // A frame may carry only the context size (an unpriced round); keep the
    // cost already drawn rather than clearing it.
    if (data && data.totalCost != null) setSubagentCardCost(card, subagentCostFromResult(data));
    // Running "model · context N": the round's context size, merged into what
    // the card already shows (a frame may carry no model of its own). Never on
    // a settled card, whose line comes from the final result.
    if (data && data.usage && !card.classList.contains('tool-card--result')) {
    setSubagentCardMeta(card, { model: data.model, usage: data.usage });
    }
    return true;
  }
  if (ev.eventName === 'start') {
    if (card.classList.contains('tool-card--result')) return true;
    if (card._subagentStart && card.querySelector('.tool-card__subagent-chat')) return true;
    // Replayed start frames only replace the initial prompt/task, never
    // streamed activity. The settled render replaces this whole section.
    card._subagentStart = data;
    renderSubagentChat(card, { name: 'subagent', result: data }, refs);
    const body = card.querySelector('.tool-card__body');
    const initial = card.querySelector('.tool-card__subagent-chat');
    const live = ensureSubagentLive(card);
    if (body && initial && live) body.insertBefore(initial, live);
    afterTranscriptAppend(refs, false);
    return true;
  }
  const live = ensureSubagentLive(card);
  if (!live) return false;
  if (ev.eventName === 'error') {
    // The subagent's own failure, shown as it happens. A replay can contain
    // the same buffered event more than once, so keep one visible error line.
    // The settled render replaces the live container and draws the result's
    // error instead.
    if (live.querySelector('.tool-card__subagent-error')) return true;
    live.appendChild(buildSubagentError(data));
    afterTranscriptAppend(refs, false);
    return true;
  }
  if (ev.eventName === 'image') {
    const row = document.createElement('div');
    row.className = 'chat-msg chat-msg--assistant tool-card__subagent-msg';
    const body = document.createElement('div');
    body.className = 'chat-msg__body';
    renderSubagentImages(body, [data]);
    row.appendChild(body);
    const firstRunningSubagent = firstRunningNestedSubagentRow(live);
    if (firstRunningSubagent && firstRunningSubagent.parentNode === live) live.insertBefore(row, firstRunningSubagent);
    else live.appendChild(row);
    const hint = live.querySelector('.tool-card__subagent-live-hint');
    if (hint) hint.remove();
    afterTranscriptAppend(refs, false);
    return true;
  }
  if (ev.eventName === 'assistant_turn_end') {
    const row = live.querySelector('.tool-card__subagent-live-msg');
    if (row) {
      renderAssistantBody(row.querySelector('.chat-msg__body'), row._content || '', row._reasoning || '', true);
      row.classList.remove('tool-card__subagent-live-msg');
    }
    return true;
  }
  if ((ev.eventName === 'message' || ev.eventName === 'reasoning') && typeof data.delta === 'string') {
    // Stream the nested answer into a real assistant chat bubble, the same
    // row the top-level transcript streams into. The card head already says
    // the run is a subagent and no model id is known until the result lands,
    // so this row has no head.
    let row = live.querySelector('.tool-card__subagent-live-msg');
    if (!row) {
      row = document.createElement('div');
      row.className = 'chat-msg chat-msg--assistant tool-card__subagent-msg tool-card__subagent-live-msg';
      const rowBody = document.createElement('div');
      rowBody.className = 'chat-msg__body';
      rowBody._owner = row;
      row._content = '';
      row._reasoning = '';
      row.appendChild(rowBody);
      const firstRunningSubagent = firstRunningNestedSubagentRow(live);
      if (firstRunningSubagent && firstRunningSubagent.parentNode === live) live.insertBefore(row, firstRunningSubagent);
      else live.appendChild(row);
      // First delta of this nested segment: give the body its answer element
      // once (renderAssistantBody), then append to it. Without this the row
      // held a raw empty body and every delta below had nowhere to append.
      renderAssistantBody(row.querySelector('.chat-msg__body'), '', '', false);
      // The hint ("Subagent is working…") belongs to the card's wait state,
      // not to a segment that is now producing text.
      const hint = live.querySelector('.tool-card__subagent-live-hint');
      if (hint) hint.remove();
    }
    // Append the delta as a text node. The previous code re-ran
    // renderAssistantBody with the ENTIRE accumulated reply on every chunk —
    // `innerHTML = ''` plus a full re-set — which is O(n²) over a long nested
    // answer and tore down/recreated the bubble on every token. This is the
    // same incremental shape appendDeltaToLive uses for the top-level reply.
    if (ev.eventName === 'reasoning') {
    row._reasoning += data.delta;
    appendTextToReasoning(row.querySelector('.chat-msg__body'), data.delta);
    } else {
    row._content += data.delta;
    appendTextToAnswer(row.querySelector('.chat-msg__body'), data.delta);
    }
    scrollToolBodyToBottomSoon(live);
    afterTranscriptAppend(refs, false);
    return true;
  }
  if (ev.eventName === 'shell_output' && data && data.id) {
    // Nested shell output: append to the matching nested tool row's
    // live preview so the user can watch a subagent's command run.
    const row = live.querySelector('[data-nested-tool-id="' + cssEscape(String(data.id)) + '"]');
    if (row) {
      let pre = row.querySelector('.tool-card__shell-live-pre');
      if (!pre) {
        pre = document.createElement('pre');
        pre.className = 'tool-card__shell-live-pre';
        row.appendChild(pre);
      }
      // Watching a command run is the point of the live preview, so a
      // running row opens on its first chunk — never over a user's fold.
      // It folds again when a clean result lands (fillSubagentToolRow).
      if (row._userOpen !== false) setNestedRowOpen(row, true);
      appendShellLiveChunk(pre, data);
      scrollToolBodyToBottomSoon(pre);
      afterTranscriptAppend(refs, false);
    }
    return true;
  }
  if (ev.eventName === 'tool_call') {
    if (data && data.id) {
      for (const stale of refs.transcript.current.querySelectorAll(OVERLAY_CARD_SELECTOR)) {
        if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(data.id)) stale.remove();
      }
    }
    const hint = live.querySelector('.tool-card__subagent-live-hint');
    if (hint) hint.remove();
    // Same row builder the settled render uses, so the live view and the
    // final view of one call cannot differ in label, args or status dot.
    if (data.id && live.querySelector('[data-nested-tool-id="' + cssEscape(String(data.id)) + '"]')) return true;
    const row = buildSubagentToolRow(data.name, data.id, formatToolArgs(data.args, data.name), data.args);
    if (!isSubagentTool(data.name)) {
      const firstRunningSubagent = firstRunningNestedSubagentRow(live);
      if (firstRunningSubagent && firstRunningSubagent.parentNode === live) live.insertBefore(row, firstRunningSubagent);
      else live.appendChild(row);
    } else {
      if (row.dataset) row.dataset.nestedSubagent = '1';
      row._slotOrder = ++_subagentSlotCounter;
      const children = live.children;
      let prev = null;
      if (children) {
        for (let i = 0; i < children.length; i++) {
          const c = children[i];
          if (!(c && c.dataset && c.dataset.nestedSubagent === '1' && c.dataset.settled !== '1')) prev = c;
        }
      }
      row._slotPrev = prev;
      row._slotRecorded = true;
      live.appendChild(row);
    }
    scrollToolBodyToBottomSoon(live);
    afterTranscriptAppend(refs, false);
    return true;
  }
  if (ev.eventName === 'tool_result') {
    if (data && data.id) {
      for (const stale of refs.transcript.current.querySelectorAll(OVERLAY_CARD_SELECTOR)) {
        if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(data.id)) stale.remove();
      }
    }
    let row = data.id ? live.querySelector('[data-nested-tool-id="' + cssEscape(String(data.id)) + '"]') : null;
    if (!row && !data.id) row = firstUnsettledNestedToolRow(live) || live.querySelector('.tool-card__subagent-tool:last-child');
    if (isSubagentTool(data.name) && isRunningSubagentRow({ kind: 'tool', toolName: data.name,
    result: { content: data.result, ok: data.ok } })) return true;
    if (row) {
      row._settled = true;
      if (row.dataset) row.dataset.settled = '1';
      if (isSubagentTool(data.name)) {
        restoreSubagentCardToSlot(row, live);
      }
    }
    // The live result frame carries the authoritative ok flag; the settled
    // transcript only has the result body, so the flag is a hint here.
    fillSubagentToolRow(row, data.name, data.result, row && row._toolArgs, data.ok);
    scrollToolBodyToBottomSoon(live);
    afterTranscriptAppend(refs, false);
    return true;
  }
  return false;
}

// Preact owns placement. Scope the shared rich card builders to one host:
// neither an insert nor a slot restore may touch the virtual spacer's siblings.
export function syncRichToolCard(host, row, refs) {
  const local = { ...refs, transcript: { current: host }, appRoot: refs?.transcript,
    liveTailStore: null, _suspendScrollPin: true };
  const id = row.toolCallId || row.key;
  const running = isRunningSubagentRow(row);
  const card = host.firstElementChild || appendToolCallCard({ id, name: row.toolName, args: row.args }, local, true);
  if (row.seq != null) card.dataset.seq = row.seq;
  const pending = refs?._pendingAgentFrames;
  const frames = pending?.get(id);
  pending?.delete(id);
  if (!row.result || running) {
    for (const frame of frames || []) handleSubagentStreamEvent(frame.ev, frame.data, refs);
    return;
  }
  if (card._renderedResult === row.result) return;
  // An optimistic app result acquiring its disk seq must not restart the iframe.
  if (card._renderedResult && card.querySelector('.mcp-app-slot')) return;
  card._renderedResult = row.result;
  appendToolResultCard({ id, name: row.rawName || row.toolName, args: row.args, result: row.result.content,
    ok: row.ok, seq: row.resultSeq, hooks: row.result.hooks, replay: row.resultSeq != null }, local);
}

// appendToolResultCard(toolResult, refs)
//
// Render a tool_result event. If a matching tool_call card is on
// screen, update it; otherwise append a fresh card so the user can
// see the result regardless of order. Tap the header row to expand.
// Unlike the call card, a result has no "still waiting" state to
// render, so it takes no replay flag.
const _deliveredAppMessageIds = new Set();
const _reloadedAppUpdateIds = new Set();

export function appendToolResultCard(toolResult, refs) {
  if (refs && refs.liveTailStore) {
    if (!toolResult.replay) recordToolFrame(refs, 'result', toolResult);
    if (toolResult.id) {
      for (const stale of refs.transcript.current?.querySelectorAll(OVERLAY_CARD_SELECTOR) || []) {
        if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(toolResult.id)) stale.remove();
      }
    }
    afterTranscriptAppend(refs, false);
    return;
  }
  if (!refs.transcript.current) return;
  // Adopt the id of an unidentified call card when this result has none of
  // its own. Without this the two sides disagree on the key and the call
  // card is left stranded on "Waiting for results…" next to a duplicate
  // result card.
  const id = toolResult.id || takeAnonToolCallId(refs, toolResult.name);
  let card = id ? findToolCard(refs, id) : null;
  const isSubagent = isSubagentTool(toolResult && toolResult.name);
const rawR = coerceToolResult(toolResult && toolResult.result, normalizeToolName(toolResult && toolResult.name));
  const isMcpAppPathResult = (normalizeToolName(toolResult && toolResult.name) === 'show_chat_app' || normalizeToolName(toolResult && toolResult.name) === 'create_mcp_app') && !!toolResult.ok && !!(rawR && rawR.path && !rawR.chatId);
  const existingMcpAppCard = isMcpAppPathResult ? findExistingMcpAppCard(refs, rawR, card) : null;
  const isMcpAppCreate = isMcpAppPathResult && !existingMcpAppCard;
  // An update can switch the shown app between framed and inline; replays too,
  // so a reopened chat shows the look the last call chose.
  if (existingMcpAppCard && typeof rawR.inline === 'boolean') setMcpAppInline(refs, existingMcpAppCard, rawR.inline);
  if (existingMcpAppCard && !toolResult.replay && refs.mcpAppContext) {
    const dedupeKey = id ? String(id) : '';
    if (!dedupeKey || !_reloadedAppUpdateIds.has(dedupeKey)) {
      if (dedupeKey) {
        _reloadedAppUpdateIds.add(dedupeKey);
        if (_reloadedAppUpdateIds.size > 200) _reloadedAppUpdateIds.delete(_reloadedAppUpdateIds.values().next().value);
      }
      if (rawR.name && rawR.name !== 'On-the-fly app' && existingMcpAppCard.dataset) {
        existingMcpAppCard.dataset.mcpAppName = rawR.name;
      }
      reloadMcpApp(refs.mcpAppContext.projectDir, refs.mcpAppContext.chatId, {
        callId: existingMcpAppCard.dataset && existingMcpAppCard.dataset.toolId,
        path: rawR.path,
        name: rawR.name
      });
      // The app just updated is the latest one: it takes the bottom slot.
      pinMcpAppCardToBottom(refs, existingMcpAppCard);
    }
  }
  if ((normalizeToolName(toolResult && toolResult.name) === 'show_chat_app' || normalizeToolName(toolResult && toolResult.name) === 'create_mcp_app') && toolResult.ok && !toolResult.replay
    && rawR && rawR.mode === 'message' && typeof rawR.message === 'string' && refs.mcpAppContext) {
    const dedupeKey = id ? String(id) : '';
    if (!dedupeKey || !_deliveredAppMessageIds.has(dedupeKey)) {
      if (dedupeKey) {
        _deliveredAppMessageIds.add(dedupeKey);
        if (_deliveredAppMessageIds.size > 200) _deliveredAppMessageIds.delete(_deliveredAppMessageIds.values().next().value);
      }
      deliverMcpAppMessage(refs.mcpAppContext.projectDir, refs.mcpAppContext.chatId, rawR);
    }
  }
  const partial = rawR && rawR.failedCount > 0 && rawR.succeededCount > 0;
  const pillClass = partial ? 'tool-card__pill--partial' : toolResult.ok ? 'tool-card__pill--ok' : 'tool-card__pill--err';
  const pillText = partial ? 'Partial success' : toolResult.ok ? 'ok' : 'error';
const level = toolResult.ok ? progressLevelOf(toolResult.name, rawR) : null;
if (level && (normalizeToolName(toolResult.name) === 'report_progress'
  || (normalizeToolName(toolResult.name) === 'task' && rawR && (rawR.action === 'progress_updated' || rawR.action === 'completed')))) {
  const src = normalizeToolName(toolResult.name) === 'task' ? rawR.task : rawR;
  card = updateProgressCard(refs, Object.assign({}, level, { callId: id, title: src && src.title }));
  if (card) {
    card.classList.add('tool-card--result');
    card.classList.remove('tool-card--call');
    card.dataset.toolName = normalizeToolName(toolResult.name);
  }
  return;
}
const summary = (toolResult.ok || partial || isExpectedToolFailure(toolResult && toolResult.name, rawR, toolResult.ok))
  ? formatResultSummary(toolResult && toolResult.name, rawR)
  : null;
// Publish a successful capture immediately. Tool result bodies are lazy and
// usually stay collapsed, so relying on renderToolResultBody would delay the
// dock until the user expanded a transcript card.
// A capture carries `thumbnail`; a Live (iframe) result carries mode:'live' + url.
if (toolResult.ok && normalizeToolName(toolResult.name) === 'webpreview' && rawR && (rawR.thumbnail || (rawR.mode === 'live' && rawR.url))) {
publishWebPreview(rawR);
}
// A `tool_result` frame carries only the result, so recover the call
// arguments a preview may need — the `write_file` card renders the
// content the model wrote. Preference order: args on the result event
// (direct invocations), then the args stashed by the call card this
// result is updating (the live-stream order).
const callArgs = (toolResult && toolResult.args && typeof toolResult.args === 'object')
  ? toolResult.args
  : (card && card._toolArgs) || null;
if (callArgs && card) card._toolArgs = callArgs;
if (!card) {
    card = document.createElement('div');
    card.className = 'tool-card tool-card--result';
    card.dataset.toolId = id || ('call_' + Math.random().toString(36).slice(2, 10));
    card.dataset.toolName = normalizeToolName(toolResult.name);
    indexToolCard(refs, card.dataset.toolId, card);
    // Keep the recovered call args on the card (same contract as the call
    // card), so any later re-render of this body still has them.
    card._toolArgs = callArgs;
    // Show the call's one-line arguments in the collapsed header for EVERY
    // tool, whenever the arguments are known. This used to be gated to
    // subagent / shell / a `cmd` field, so a card built from its result row
    // (the tail-first chunked render, a pagination page, a reconcile that had
    // lost the stashed `card._toolArgs`) rendered `Read | ok` — no path, no
    // query, no scope — while the same card built from its call row showed
    // them. Same chat, same data: the head read differently depending on
    // which side of the call/result pair the render reached first.
    const headArgs = callArgs != null ? formatToolArgs(callArgs, toolResult.name) : null;
    card.appendChild(buildToolCardHead(toolResult.name, headArgs, pillClass, pillText, summary, callArgs));
    const body = document.createElement('div');
    body.className = 'tool-card__body';
    card.appendChild(body);
    transcriptInsert(refs, card);
  } else {
    // The call card becomes a result card. Preserve the one-line arguments
    // from the old call card header so the collapsed view still shows them.
    // The recovered `callArgs` win when present: they are the same call's
    // arguments, but a replayed call card may have been built with no args at
    // all (a de-dup skip, a rebuild that lost them), and `formatToolArgs`
    // renders every tool's own argument form — path, query, scope — not only
    // the command a shell card carries.
    card.classList.add('tool-card--result');
    card.classList.remove('tool-card--call');
    card.dataset.toolName = normalizeToolName(toolResult.name);
    if (isSubagent || hasClass(card, 'tool-card--subagent')) restoreSubagentCardToSlot(card, refs.transcript.current);
    const oldArgs = card.querySelector('.tool-card__args');
    const headArgs = callArgs != null
    ? formatToolArgs(callArgs, toolResult.name)
    : (oldArgs ? oldArgs.textContent : null);
    rebuildToolCardHead(card, toolResult.name, headArgs, pillClass, pillText, summary, callArgs);
    let body = card.querySelector('.tool-card__body');
    if (!body) {
      body = document.createElement('div');
      body.className = 'tool-card__body';
      card.appendChild(body);
    }
    // A shell card that streamed a live preview while running keeps
    // its expanded state if the user opened it; successful results
    // stay as they are, errors auto-expand below.
  }
  if (isSubagent) card.classList.add('tool-card--subagent');
  // The row's own seq, when the caller knows it (renderMessageRow passes it).
  // A migrated subagent result carries no inline `chat`; its card fetches the
  // turns from `/api/chats/:id/messages/:seq/subagent-chat`, so the identity of
  // THIS row has to ride the card. A live frame has no seq — it renders from
  // the streamed result, which still holds `chat`.
  if (Number.isInteger(toolResult && toolResult.seq)) card._messageSeq = toolResult.seq;
  // What hooks did to this call (docs/features/hooks.md), under the head.
  applyHookNotesToCard(card, toolResult.hooks);
  for (const receipt of refs.transcript.current.querySelectorAll('[data-auth-decision-id]')) {
    if (receipt.dataset.authDecisionId === String(id)) receipt.remove();
  }
  const body = card.querySelector('.tool-card__body');
  if (body) {
    // Defer the full result-body build until the card is first
    // expanded. The collapsed header (verb + args + status + summary)
    // is all the user sees by default; building the structured preview
    // (coerceToolResult + per-tool renderers + diff rows) for every
    // result is the dominant per-row DOM cost on tool-heavy chats. The
    // result payload is stashed on the card and rendered once, on the
    // first expand, then the listener is removed.
    // Reset `_resultBodyBuilt` so an updated/re-settled card builds its
    // fresh result body instead of returning early and leaving a stale
    // "Running…" / "Waiting for results…" live placeholder behind.
    card._resultBodyBuilt = false;
    const lazyBody = () => {
    if (card._resultBodyBuilt) return;
    card._resultBodyBuilt = true;
    // The live preview this card was streaming into is about to be replaced
    // by the result body. Drop any coalesced scroll still queued against it
    // so the frame cannot run against the removed nodes.
    cancelToolBodyScroll(card);
    // The settled render replaces the live nested rows; carry over the
    // rows the user opened or folded while the run was streaming.
    const nestedRows = isSubagent ? snapshotNestedRowState(card) : null;
    renderToolResultBody(body, callArgs ? Object.assign({}, toolResult, { args: callArgs }) : toolResult, isSubagentTool);
    if (card._shellReview) applyReviewToCard(card, card._shellReview);
    // An extension's renderer for this tool (docs/features/extensions.md)
    // takes the body's place; the ordinary result stays under "Raw result".
    const extRenderer = id && refs.mcpAppContext && !isMcpAppCreate && !isSubagent
      ? findToolRenderer(refs.mcpAppContext.projectDir, toolResult.name) : null;
    if (extRenderer) {
      const context = refs.mcpAppContext;
      card.classList.add('tool-card--ext-renderer');
      mountToolRenderer(body, { projectDir: context.projectDir, chatId: context.chatId, callId: id, renderer: extRenderer,
        onAuthorize: (request, signal) => authorizationCard({ ...request, signal }, context.projectDir, context.chatId, refs) });
    } else if ((toolResult.name?.startsWith('mcp__') || isMcpAppCreate) && id && refs.mcpAppContext) {
    const context = refs.mcpAppContext;
    const app = document.createElement('div');
    app.className = 'mcp-app-slot';
    body.prepend(app);
    if (isMcpAppCreate) {
    if (card.dataset) {
      if (rawR && rawR.path) card.dataset.mcpAppPath = String(rawR.path).trim().replace(/^\.\/+/, '');
      if (rawR && rawR.name) card.dataset.mcpAppName = String(rawR.name);
    }
    card.classList.add('tool-card--mcp-app');
    if (rawR && rawR.inline === true) setMcpAppInline(refs, card, true);
    // Rows painted above an anchor arrive out of order (the backfill walks
    // backwards, a page forwards), so the pass settles the bottom slot once
    // its rows are in place; see pinLatestAppAfterOlderRows.
    if (!(refs._insertAnchor && toolResult.replay)) pinMcpAppCardToBottom(refs, card);
    }
    mountMcpApp(app, { ...context, callId: id,
    appPath: rawR && rawR.path,
    appTitle: rawR && rawR.name,
    onMountStateChange: (enabled, info) => {
    // A created app was pinned (or deliberately not) when its card was built;
    // a late mount must not steal the bottom from a newer app.
    if (isMcpAppCreate) return;
    if (!enabled) { unpinMcpAppCard(card, refs.transcript.current); return; }
    card.classList.add('tool-card--mcp-app');
    // A server app whose resource has `prefersBorder: false` sits inline.
    if (info && info.inline) { setMcpAppInline(refs, card, true); return; }
    // Opening an app older than the pinned one runs it where it is in the chat.
    if (!isOlderThanPinnedApp(refs, card)) pinMcpAppCardToBottom(refs, card);
    },
    onAuthorize: (request, signal) => authorizationCard({ ...request, signal }, context.projectDir, context.chatId, refs) });
    }
    if (isSubagent) {
    renderSubagentChat(card, toolResult, refs);
    restoreNestedRowState(card, nestedRows);
    }
    afterTranscriptAppend(refs, false);
    };
    card._lazyBody = lazyBody;
    // A subagent card's whole point is the delegated conversation it holds.
    // Leaving its body lazy meant a finished run rendered as a bare
    // "Subagent · task · ok" header with nothing under it until the user
    // guessed that the row is tappable — the transcript looked like the run
    // had produced nothing. Delegate cards and newly created MCP Apps keep
    // the body VISIBLE, still built on first paint rather than deferred.
    if (isSubagent || isMcpAppCreate || card.classList.contains('is-expanded') || !toolResult.ok) {
    // Errors auto-expand — build immediately so the failure is visible.
    lazyBody();
    } else {
      // Build on the first head tap. The head's own toggle handler
      // (buildToolCardHead) calls card._lazyBody() when it opens the
      // card, so no separate listener is needed here. A separate
      // listener was fragile: rebuildToolCardHead replaces the head on
      // every result — dropping any listener armed on the old head —
      // and the ordering vs. the toggle handler was easy to get wrong.
      body.dataset.lazyResult = '1';
    }
  }
// Expand errors automatically so the user sees what went wrong.
// Successful results stay collapsed; webpreview publishes its image to the
// dedicated dock above the composer rather than expanding in the transcript.
// On-the-fly MCP App creations are the exception: their built body IS the
// interactive surface, so they stay expanded (never over a deliberate
// collapse). Subagent cards start collapsed like the rest; their body is
// still built up front (above) so a tap opens it instantly.
if (!toolResult.ok) {
card.classList.add('is-expanded');
} else if (isMcpAppCreate) {
if (!card._userCollapsed) card.classList.add('is-expanded');
} else if (card._userCollapsed !== false) card.classList.remove('is-expanded');
  card.querySelector('.tool-card__head')?.setAttribute('aria-expanded', String(card.classList.contains('is-expanded')));
  // The expand above can happen without a tap (a failed result opens itself).
  // A delegated transcript kept in `subagent_chat_store` was armed for the
  // first expand, so an auto-expanded card has to fire it here too — the tap
  // handler is not the only way a card comes up open.
  if (card.classList.contains('is-expanded') && typeof card._lazySubagentChat === 'function') {
    card._lazySubagentChat();
  }
  // `_userCollapsed === false` means the user explicitly opened the card.
  // Keep that choice when a running tool settles; only untouched successful
  // cards default to collapsed (and deliberately closed ones stay closed).
  afterTranscriptAppend(refs, true);
}

// rebuildToolCardHead(card, toolName, args, pillClass, pillText, resultSummary, toolArgs)
function rebuildToolCardHead(card, toolName, args, pillClass, pillText, resultSummary, toolArgs) {
  let oldHead = null;
  if (card && card.children) {
    for (const child of card.children) {
      if (hasClass(child, 'tool-card__head')) { oldHead = child; break; }
    }
  }
  if (!oldHead && card && card.querySelector) oldHead = card.querySelector(':scope > .tool-card__head');
  const fresh = buildToolCardHead(toolName, args, pillClass, pillText, resultSummary, toolArgs);
  fresh.setAttribute('aria-expanded', String(card.classList.contains('is-expanded')));
  if (oldHead && oldHead.parentNode === card) {
    card.replaceChild(fresh, oldHead);
  } else {
    card.insertBefore(fresh, card.firstChild);
  }
}

// appendSubagentNestedToolCall(parent, tc)
//
// Render one nested tool CALL as a row. Returns the row so the caller can
// remember it by call id and merge the matching tool result into it
// instead of appending a second row for the same call.
function appendSubagentNestedToolCall(parent, tc) {
  const fn = (tc && tc.function) || tc || {};
  const rawArgs = fn.arguments != null ? fn.arguments : (tc && tc.args);
  let parsedArgs = rawArgs;
  if (typeof rawArgs === 'string') { try { parsedArgs = JSON.parse(rawArgs); } catch { /* keep raw string */ } }
  const callArgsText = typeof parsedArgs === 'object' && parsedArgs !== null
    ? formatToolArgs(parsedArgs, fn.name)
    : String(rawArgs || '');
  // Same builder as the live path: the row carries the main card's name
  // and args classes, so the settled view of a call reads exactly like the
  // streamed one.
  const call = buildSubagentToolRow(fn.name, tc && tc.id, callArgsText,
    (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : null);
  parent.appendChild(call);
  return call;
}

// appendSubagentToolResult(parent, m, args[, row])
//
// Settle a nested tool RESULT. When the caller already has the row its
// matching call created (`row`), the result fills that row in place —
// the same one-row-per-call shape the live stream builds. Without a match
// (a result whose call is not in the transcript) a fresh row is appended
// so nothing is dropped.
function appendSubagentToolResult(parent, m, args, row) {
  if (row) {
    row._settled = true;
    fillSubagentToolRow(row, m.name, m.content, args);
    return row;
  }
  const call = buildSubagentToolRow(m.name, m.tool_call_id, null, args);
  call._settled = true;
  parent.appendChild(call);
  fillSubagentToolRow(call, m.name, m.content, args);
  return call;
}

// renderSubagentToolPreview(parent, name, raw, args)
//
// Use the per-tool preview renderer for the nested tool result. `args`
// is the matching nested call's argument object when the caller has it
// (write_file's preview renders the written content from it).
function renderSubagentToolPreview(parent, name, raw, args) {
  const toolName = normalizeToolName(name);
  const r = coerceToolResult(raw, toolName);
  const preview = document.createElement('div');
  preview.className = 'tool-card__subagent-preview';
  parent.appendChild(preview);
  if (toolName === 'shell') return renderShellInPreview(preview, r, args);
  if (toolName === 'group_cli') return renderGroupCliToolResult(preview, r, args);
  if (toolName === 'read_file') return renderReadFileInPreview(preview, r);
  if (toolName === 'group_read' || toolName === 'group_edit') return renderFileBatchToolResult(preview, r, toolName);
  if (toolName === 'list_files') return renderListFilesInPreview(preview, r);
  if (toolName === 'search_files') return renderSearchFilesInPreview(preview, r);
  if (toolName === 'edit_file') return renderEditFileInPreview(preview, r);
  if (toolName === 'write_file') return renderWriteFileInPreview(preview, r, args);
  if (r && Array.isArray(r.content)) {
    const lines = [];
    for (const c of r.content) {
      if (c && typeof c.text === 'string') lines.push(c.text);
      else lines.push(String(c && (c.text || c.type) || c));
    }
    return renderPreviewInPreview(preview, lines.join('\n'), 'tool-preview__pre');
  }
  return renderPreviewInPreview(preview, formatReadableToolResult(r), 'tool-preview__pre');
}

// Per-tool preview helpers used by renderSubagentToolPreview. They
// can't import from toolRender.js directly because that module
// exports renderToolResultBody, which assumes it owns the body
// element. Here we want to fill an already-created host.
function renderShellInPreview(host, r, args) { return renderShellInto(host, r, args); }
function renderReadFileInPreview(host, r) { return renderReadFileInto(host, r); }
function renderListFilesInPreview(host, r) { return renderListFilesInto(host, r); }
function renderSearchFilesInPreview(host, r) { return renderSearchFilesInto(host, r); }
function renderEditFileInPreview(host, r) { return renderEditFileInto(host, r); }
function renderWriteFileInPreview(host, r, args) { return renderWriteFileInto(host, r, args); }
function renderPreviewInPreview(host, text, cls) {
  const pre = document.createElement('pre');
  pre.className = cls || 'tool-preview__pre';
  pre.textContent = text || '';
  host.appendChild(pre);
  return pre;
}

function renderShellInto(host, r, args) { renderShellToolResult(host, r, args); }
function renderReadFileInto(host, r) { renderReadFileToolResult(host, r); }
function renderListFilesInto(host, r) { renderListFilesToolResult(host, r); }
function renderSearchFilesInto(host, r) { renderSearchFilesToolResult(host, r); }
function renderEditFileInto(host, r) { renderEditFileToolResult(host, r); }
function renderWriteFileInto(host, r, args) { renderWriteFileToolResult(host, r, args); }

// ---- per-subagent-card cost ------------------------------------------
//
// A delegated run bills its own upstream calls, and the server streams that
// increment with every nested round (`usage_update`, `source: 'subagent'`).
// The chat-wide "Total" pill has always grown from those frames; the CARD
// showed nothing, so the user could watch a subagent work without any idea
// what it was costing until the chat total moved. The number belongs on the
// card that owns the work.
//
// The figure is the running delegated cost of THIS run, held on the card
// element (`_subagentCost`) so it survives the head being rebuilt and the
// live container being replaced by the settled transcript. `renderSubagentChat`
// carries it over explicitly; the persisted row writes it back so a reopened
// chat shows what the run cost.

// subagentCostFromResult(result) -> number | null
//
// The delegated cost a settled subagent result carries. `totalCost` is what
// ai-stream's aggregate resolved for the nested run (provider-reported, or an
// estimate priced with the nested model); a result without one has no known
// price and must render nothing rather than a confident `$0.00`.
function subagentCostFromResult(result) {
  const r = result && typeof result === 'object' ? result : null;
  if (!r) return null;
  const total = r.totalCost != null ? Number(r.totalCost) : NaN;
  if (Number.isFinite(total) && total >= 0) return total;
  const exact = r.providerCost != null ? Number(r.providerCost) : NaN;
  if (Number.isFinite(exact) && exact >= 0) return exact;
  const block = r.cost && typeof r.cost === 'object' ? r.cost : null;
  if (block && block.known && Number.isFinite(Number(block.total))) return Number(block.total);
  return null;
}

// setSubagentCardCost(card, amount)
//
// Write the current delegated cost onto a subagent card's head. Amount null
// clears a previously drawn label (a run that turned out to be unpriced must
// not keep a stale figure). Called on the live stream, whenever the head is
// rebuilt, and after the run settles — never as a one-shot, because the head
// element is recreated by `rebuildToolCardHead` and a label written into the
// old head would silently vanish.
export function setSubagentCardCost(card, amount) {
  if (!card || !card.querySelector) return;
  const total = amount == null ? NaN : Number(amount);
  const known = Number.isFinite(total) && total >= 0;
  card._subagentCost = known ? total : null;
  const head = card.querySelector('.tool-card__head');
  if (!head) return;
  let el = head.querySelector('.tool-card__cost');
  if (!known) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('span');
    el.className = 'tool-card__cost';
    // Before the status dot, after the result summary: the collapsed head
    // reads "Subagent · task · $0.0042 ●".
    const pill = head.querySelector('.tool-card__pill');
    if (pill) head.insertBefore(el, pill);
    else head.appendChild(el);
  }
  el.textContent = formatCost(total);
  el.title = 'Delegated cost of this run';
}

// rememberSubagentCardCost(card) -> number | null
//
// Read the cost already on a card: the element property first (survives a
// head rebuild), then the label's own text as a fallback for a card that was
// on screen before this feature shipped.
export function rememberSubagentCardCost(card) {
  if (!card) return null;
  if (Number.isFinite(card._subagentCost)) return card._subagentCost;
  const head = card.querySelector ? card.querySelector('.tool-card__head') : null;
  const el = head ? head.querySelector('.tool-card__cost') : null;
  if (!el) return null;
  const parsed = Number(String(el.textContent || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

// setSubagentCardMeta(card, result[, opts])
//
// Show "model · context N" on an expanded subagent card, right under its
// head line (above the nested chat). Display only.
//
// The drawn values are kept on the card (`_subagentMeta`), so a call merges
// into what is already there: a round's `usage_update` carries the context
// size and often no model, and still keeps the model the `start` frame named.
// The line is then rewritten in place — a stream of rounds must not rebuild
// it once per frame. `usage.promptTokens` is the last round's prompt, i.e. the
// run's final context size.
//
// `opts.reset` starts from scratch, for the settle path: the final result is
// the whole truth, so a value the run reported on the way must not outlive it.
export function setSubagentCardMeta(card, r, opts) {
  if (!card) return;
  const prev = (!opts || !opts.reset) && card._subagentMeta ? card._subagentMeta : {};
  const modelId = r && r.model && typeof r.model.id === 'string' && r.model.id
    ? r.model.id
    : (prev.modelId || '');
  const reported = Number(r && r.usage && r.usage.promptTokens);
  const ctx = reported > 0 ? reported : (prev.ctx || 0);
  card._subagentMeta = modelId || ctx > 0 ? { modelId, ctx } : null;
  drawSubagentCardMeta(card, card._subagentMeta);
}

// restoreSubagentCardMeta(card, meta)
//
// Re-apply the line a transcript rebuild would otherwise lose (`_subagentMeta`
// is not part of the rebuilt card). It merges like any other call: a rebuilt
// card already got its model back from the replayed `start` frame, and only
// the context size is left to restore.
export function restoreSubagentCardMeta(card, meta) {
  if (!card || !meta) return;
  setSubagentCardMeta(card, {
    model: meta.modelId ? { id: meta.modelId } : null,
    usage: meta.ctx > 0 ? { promptTokens: meta.ctx } : null
  });
}

// drawSubagentCardMeta(card, state) -> rewrites the line from `state`, or
// removes it when the state is empty.
function drawSubagentCardMeta(card, state) {
  const modelId = state ? state.modelId : '';
  const ctx = state ? state.ctx : 0;
  const parts = [];
  if (modelId) parts.push(modelId);
  if (ctx > 0) parts.push('context ' + formatTokens(ctx));
  let el = card.querySelector('.tool-card__subagent-meta');
  if (!parts.length) {
    if (el) el.remove();
    return;
  }
  const text = parts.join(' · ');
  if (el) {
    if (el.textContent !== text) el.textContent = text;
    return;
  }
  el = document.createElement('div');
  el.className = 'tool-card__subagent-meta';
  el.textContent = text;
  // Right under the head line, above the nested chat. `insertBefore` rather
  // than `after`/`prepend` so a minimal DOM stub can render the card too.
  const head = card.querySelector('.tool-card__head');
  const body = card.querySelector('.tool-card__body');
  if (head && head.parentNode === card) card.insertBefore(el, head.nextSibling);
  else if (body) card.insertBefore(el, body);
  else card.appendChild(el);
}

// buildSubagentError(error, args) -> the line a subagent card shows for a
// failed run. textContent only, since provider error bodies may carry markup.
// With the call's `args` (a settled card, live or rebuilt from a saved chat)
// it also gets a Retry button; the live line has none, since the run may
// still retry on its own.
function buildSubagentError(error, args) {
  const el = document.createElement('div');
  el.className = 'tool-card__subagent-error';
  el.setAttribute('role', 'alert');
  const text = document.createElement('span');
  const msg = (error && (error.message || error.code)) || 'Subagent failed';
  text.textContent = '⚠ ' + String(msg);
  el.appendChild(text);
  const task = args && typeof args.task === 'string' ? args.task.trim() : '';
  if (task) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn--small tool-card__subagent-retry';
    retry.textContent = 'Retry';
    // The bottom-of-chat SubagentRetryDock reads the prompt from here.
    retry.dataset.prompt = subagentRetryPrompt(error, args);
    retry.addEventListener('click', (e) => {
      e.stopPropagation();
      retry.dispatchEvent(new CustomEvent('mouaif:subagent-retry', {
        bubbles: true, detail: { content: retry.dataset.prompt }
      }));
    });
    el.appendChild(retry);
  }
  return el;
}

// subagentRetryPrompt(error, args) -> the follow-up a subagent Retry sends.
// It names the same task, context and agent so the model can re-delegate it
// as it was.
function subagentRetryPrompt(error, args) {
  const lines = ['The subagent call failed' + (error && error.message ? ' (' + error.message + ')' : '') + '. Run it again with the subagent tool, using the same task:', '', args.task.trim()];
  if (typeof args.context === 'string' && args.context.trim()) lines.push('', 'Context:', args.context.trim());
  if (typeof args.agent === 'string' && args.agent.trim()) lines.push('', 'Use agent: ' + args.agent.trim());
  if (typeof args.name === 'string' && args.name.trim()) lines.push('', 'Name: ' + args.name.trim());
  if (typeof args.instructions === 'string' && args.instructions.trim()) lines.push('', 'Instructions:', args.instructions.trim());
  return lines.join('\n');
}

// loadStoredSubagentChat(card, refs) -> Promise<{ chat, ok, error }>
//
// Fetch a settled delegation's child transcript when its card is opened.
//
// The body of a migrated `subagent` result no longer carries `chat`: the whole
// delegated conversation lives in `subagent_chat_store` (see
// src/subagent-chat-store.js), so a transcript read, the agent network page and
// `get_chat` never load megabytes of a child run they will not draw. The card
// keeps an identical look — only the turns arrive on demand.
//
// Cached per card (`card._subagentChat`) and de-duplicated through
// `card._subagentChatLoad`, because a card can be re-expanded and re-rendered
// several times (settle, reconcile, rebuild) and each would otherwise re-fetch
// the same conversation.
function loadStoredSubagentChat(card, refs, seq) {
  if (!card) return Promise.resolve({ chat: null, ok: false });
  if (Array.isArray(card._subagentChat)) return Promise.resolve({ chat: card._subagentChat, ok: true });
  if (card._subagentChatLoad) return card._subagentChatLoad;
  const context = refs && refs.mcpAppContext;
  const projectDir = context && context.projectDir;
  const chatId = context && context.chatId;
  if (!projectDir || !chatId || !Number.isInteger(seq) || seq < 0) {
    return Promise.resolve({ chat: null, ok: false });
  }
  const url = '/api/chats/' + encodeURIComponent(chatId) + '/messages/' + seq
    + '/subagent-chat?projectDir=' + encodeURIComponent(projectDir);
  const load = fetchJson(url).then((res) => {
    // A failed load must be retryable: clearing the promise lets the next
    // expand try again instead of caching "nothing" for the session.
    if (res.status !== 200 || !res.body || !Array.isArray(res.body.chat)) {
      card._subagentChatLoad = null;
      return { chat: null, ok: false };
    }
    card._subagentChat = res.body.chat;
    return { chat: res.body.chat, ok: true };
  }).catch(() => {
    card._subagentChatLoad = null;
    return { chat: null, ok: false };
  });
  card._subagentChatLoad = load;
  return load;
}

// The line a subagent card shows in place of a transcript it could not load.
// It is NOT an error about the run — the run finished — so it is muted, and it
// says the transcript still exists rather than implying it was lost.
function buildSubagentChatUnavailable(retry) {
  const el = document.createElement('div');
  el.className = 'tool-card__subagent-chat-note';
  const text = document.createElement('span');
  text.textContent = 'The delegated transcript did not load.';
  el.appendChild(text);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn--small tool-card__subagent-chat-retry';
  btn.textContent = 'Load again';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    retry();
  });
  el.appendChild(btn);
  return el;
}

// renderStoredSubagentChat(card, r, toolResult, refs)
//
// Draw a card whose turns live in `subagent_chat_store` (see
// loadStoredSubagentChat). Called instead of the normal body render for a
// migrated row: it shows a one-line placeholder, fetches the turns when the
// card is opened, and then hands them back to renderSubagentChat as an
// ordinary inline `chat` — so the rows, folds, cost label and meta line are
// identical to an unmigrated card and this function stays the only place that
// knows about the store.
function renderStoredSubagentChat(card, r, toolResult, refs) {
  const seq = Number.isInteger(card._messageSeq) ? card._messageSeq : (toolResult && toolResult.seq);
  const body = card.querySelector('.tool-card__body') || card;
  const draw = (turns) => {
    // Every placeholder goes, not just the first: a retry can leave a failed
    // note beside the loading line it replaced, and `querySelector` would
    // remove only one of them.
    for (const old of card.querySelectorAll('.tool-card__subagent-chat, .tool-card__subagent-chat-note')) old.remove();
    // Re-enter with the turns inline: `chatStored` is dropped so this path is
    // not taken again, and every later expand re-renders from the cached
    // array without another request.
    renderSubagentChat(card, Object.assign({}, toolResult, {
      result: Object.assign({}, r, { chat: turns, chatStored: false })
    }), refs);
  };
  const load = () => {
    if (Array.isArray(card._subagentChat)) {
      // Already fetched (a second expand of the same card): nothing to
      // request, and re-drawing would reset the nested rows' fold state.
      card._lazySubagentChat = null;
      if (!card.querySelector('.tool-card__subagent-chat')) draw(card._subagentChat);
      return;
    }
    const alreadyLoading = !!card._subagentChatLoad;
    if (!alreadyLoading || !card.querySelector('.tool-card__subagent-chat-note')) {
      for (const old of card.querySelectorAll('.tool-card__subagent-chat-note')) old.remove();
      const note = document.createElement('div');
      note.className = 'tool-card__subagent-chat-note';
      note.textContent = 'Loading the delegated transcript…';
      body.appendChild(note);
    }
    const pending = loadStoredSubagentChat(card, refs, seq);
    if (alreadyLoading && card._subagentChatLoadAttached === pending) return;
    card._subagentChatLoadAttached = pending;
    pending.then((res) => {
      if (card._subagentChatLoadAttached === pending) card._subagentChatLoadAttached = null;
      if (res.ok) {
        // One-shot: the rendered rows own themselves from here, exactly as
        // they do for an inline delegation.
        card._lazySubagentChat = null;
        return draw(res.chat);
      }
      for (const old of card.querySelectorAll('.tool-card__subagent-chat-note')) old.remove();
      // Muted, not an error: the run finished, only the fetch failed. The
      // button stays so the transcript is one tap away rather than gone.
      body.appendChild(buildSubagentChatUnavailable(() => {
        card._subagentChatLoad = null;
        card._subagentChatLoadAttached = null;
        load();
      }));
    });
  };
  // The generic head toggle calls `_lazyBody` on expand and this alongside it,
  // so a card opened by tap, by a rebuild's restore pass, or by a deep link all
  // fetch the conversation at the same moment. While the card stays collapsed
  // nothing is requested: that is the whole point of the store.
  card._lazySubagentChat = load;
  if (card.classList.contains('is-expanded')) load();
}

// renderSubagentChat(card, toolResult)
//
// Final render of a subagent's nested conversation as polished chat
// bubbles inside the parent subagent card. Replaces the streamed
// live container so the user sees a single coherent view.
//
// A settled row whose turns were moved out to `subagent_chat_store` carries
// no `chat`, only `chatStored: true` and `chatCount` (see
// src/subagent-chat-store.js). That path is drawn by
// renderStoredSubagentChat, which fetches the turns when the card is opened
// and then re-enters here with them inline — so every branch below keeps
// working unchanged for both an inline and a stored delegation.
export function renderSubagentChat(card, toolResult, refs) {
  if (!card) return;
  // Cost label the card is already showing. The head is REPLACED by this
  // render's caller (rebuildToolCardHead), and on a full transcript rebuild
  // the card is rebuilt from persisted data with no live figure at all — so
  // the running cost has to survive the settle and the rebuild, or the
  // number the user was watching disappears exactly when the run ends.
  const carriedCost = rememberSubagentCardCost(card);
  // Drop any prior chat render so re-runs don't stack copies.
  const old = card.querySelector('.tool-card__subagent-chat');
  if (old) old.remove();
  const r = coerceToolResult(toolResult && toolResult.result, normalizeToolName(toolResult && toolResult.name));
  // Draw the delegated cost on the (freshly rebuilt) head before anything
  // else, so the early return below — a run that produced no transcript at
  // all, typically a failure — still shows what it cost. The settled result's
  // own price wins; otherwise the running figure the card was showing while
  // the run streamed is carried over. `carriedCost` was read before this
  // render's caller replaced the head.
  const settledCost = subagentCostFromResult(r);
  setSubagentCardCost(card, settledCost != null ? settledCost : carriedCost);
  // The final result is the whole truth for this line (see setSubagentCardMeta).
  setSubagentCardMeta(card, r, { reset: true });
  // `chatStored` marks a row that had its inline turns moved to
  // `subagent_chat_store`, with the inline copies possibly also still present
  // (the two coexist between a rewrite and the next reload). Only the marker
  // AND an absent array take the external path: a row that still carries its
  // turns renders from them without a request.
  if (r && r.chatStored && !Array.isArray(r.chat)) {
    // A run that failed AND produced no answer has nothing to fetch: its card
    // is the error line, exactly as for an inline row (see the early return
    // below). Taking the external path here would leave a failed delegation
    // showing a placeholder instead of why it failed.
    const storedFailure = r.error && typeof r.error === 'object' && r.error.code !== 'EABORTED' ? r.error : null;
    const hasText = typeof r.text === 'string' && !!r.text;
    const hasTranscript = !storedFailure || hasText || (Number.isInteger(r.chatCount) && r.chatCount > 0);
    if (hasTranscript) {
      renderStoredSubagentChat(card, r, toolResult, refs);
      return;
    }
  }
  const chat = r && Array.isArray(r.chat) ? r.chat : null;
  // A failed run says why, after whatever it got through. Aborts are the
  // user's own stop and need no message.
  const failure = r && r.error && typeof r.error === 'object' && r.error.code !== 'EABORTED' ? r.error : null;
  if ((!chat || !chat.length) && !(r && typeof r.text === 'string' && r.text)) {
    if (failure) {
      const wrap = document.createElement('div');
      wrap.className = 'tool-card__subagent-chat';
      wrap.appendChild(buildSubagentError(failure, card._toolArgs || (toolResult && toolResult.args)));
      const body = card.querySelector('.tool-card__body');
      if (body) body.appendChild(wrap);
      else card.appendChild(wrap);
      }
      return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'tool-card__subagent-chat';
  // Don't let taps inside the nested chat bubble up to the parent
  // card's expand/collapse toggle.
  wrap.addEventListener('click', (e) => e.stopPropagation());
  const turns = chat && chat.length ? chat : [{ role: 'assistant', content: r.text }];
  // One row per tool CALL, keyed by call id. The persisted nested chat
  // splits a call and its result into two messages (an assistant turn with
  // `tool_calls`, then a `role: 'tool'` turn); the live stream shows them
  // as a single row whose status dot flips. Pairing them here reproduces
  // the live shape instead of doubling every row on settle.
  const rowsByCallId = new Map();
  // Rows whose result has not landed yet, in creation order. A provider may
  // omit tool-call ids entirely; the live path then settles the run's last
  // row, and this list keeps the settled render just as deterministic
  // instead of appending an unpaired row beside the call.
  const pendingCallRows = [];
  const appendCallRows = (parent, toolCalls) => {
    for (const tc of toolCalls) {
      const id = tc && (tc.id || (tc.function && tc.function.id));
      if (id && card.parentNode) {
        for (const stale of card.parentNode.querySelectorAll(OVERLAY_CARD_SELECTOR)) {
          if ((stale.dataset.authCallId || stale.dataset.authDecisionId) === String(id)) stale.remove();
        }
      }
      const callRow = appendSubagentNestedToolCall(parent, tc);
      if (callRow && id) rowsByCallId.set(id, callRow);
      if (callRow) pendingCallRows.push(callRow);
    }
  };
  const takePendingCallRow = () => pendingCallRows.find((r) => !r._settled) || null;
  // The model that actually ran the delegated call, when the result
  // carries it. Nested assistant turns are labelled with it, the same way
  // the top-level transcript labels an assistant turn with its model id.
  const nestedModelId = r && r.model && r.model.id ? r.model.id : '';
  // Generated pixels are stored once, on the result `content`; nested turns
  // point at them by index. Older rows still carry inline data.
  const resultImages = r && Array.isArray(r.content) ? r.content : [];
  const resolveTurnImages = (images) => images
    .map((img) => (img && Number.isInteger(img.contentIndex) ? resultImages[img.contentIndex] : img))
    .filter((img) => img && typeof img.data === 'string' && img.data);
  // Nested tool results reference their call by id while the arguments
  // live on the assistant turn's `tool_calls`. Index them so a nested
  // write_file preview can render the written content, the same as the
  // top-level card.
  const argsByCallId = new Map();
  for (const m of turns) {
    const tcs = m && Array.isArray(m.tool_calls) ? m.tool_calls : [];
    for (const tc of tcs) {
      const id = tc && (tc.id || (tc.function && tc.function.id));
      const raw = tc && tc.function ? tc.function.arguments : (tc && tc.args);
      if (!id || raw == null) continue;
      let parsed = raw;
      if (typeof raw === 'string') { try { parsed = JSON.parse(raw); } catch { /* not JSON */ } }
      if (parsed && typeof parsed === 'object') argsByCallId.set(id, parsed);
    }
  }
  for (const m of turns) {
    const role = m && m.role;
    if (role === 'tool') {
      // Tool turns are not chat bubbles — render them as compact
      // tool rows so the nested transcript shows the full loop
      // (assistant call → tool result) without breaking the
      // bubble rhythm for the user/assistant turns around them.
      const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      if (toolCalls.length) {
        appendCallRows(wrap, toolCalls);
      } else {
      appendSubagentToolResult(wrap, m, argsByCallId.get(m.tool_call_id) || null,
      rowsByCallId.get(m.tool_call_id) || takePendingCallRow());
      }
      continue;
    }
    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue;
    const text = textOfContent(m.content);
    // A nested system turn is the subagent's own prompt — the generic
    // focused-subagent instruction or the delegated agent's instructions.
    // Render it as the same collapsed system card the top-level transcript
    // uses instead of dumping its content parts as JSON. A delegated run
    // carries its agent name on the tool call, so the row's role label names
    // WHICH agent answered instead of the generic `system`.
    if (role === 'system') {
    // Nested prompts start expanded: inside a subagent card the prompt is
    // the delegated run's instructions, and the card is only on screen
    // because the user opened the delegation to read it.
    const sysRow = buildSystemPromptRow(text, 'tool-card__subagent-msg', agentLabel(r && (r.name || r.agent)), true);
      const sysCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      appendCallRows(sysRow, sysCalls);
      wrap.appendChild(sysRow);
      continue;
    }
    const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    // An assistant turn that only asked for tools carries no text of its
    // own (the rebuilt nested chat stores `content: null` for it) — the same
    // empty assistant turn the top-level transcript skips. Rendering it
    // produced an empty bubble wrapped around the tool rows, a shape the
    // live view never shows.
    if (role === 'assistant' && !text && !m.reasoning && toolCalls.length) {
      appendCallRows(wrap, toolCalls);
      continue;
    }
    if (role === 'assistant' && !text && !m.reasoning && !(Array.isArray(m.images) && m.images.length)) continue;
    const row = document.createElement('div');
    row.className = 'chat-msg chat-msg--' + role + ' tool-card__subagent-msg';
    // Same head as appendMessageToTranscript — role label left, timestamp
    // right. A nested turn carries no timestamp, so that element stays
    // hidden rather than omitted, keeping both transcripts identical in
    // shape. The assistant label is the model that ran the delegated call:
    // nested turns have no modelId of their own.
    const head = document.createElement('div');
    head.className = 'chat-msg__head';
    const roleEl = document.createElement('div');
    roleEl.className = 'chat-msg__role';
    roleEl.textContent = role === 'assistant' ? (nestedModelId || 'assistant') : role;
    const ts = document.createElement('span');
    ts.className = 'chat-msg__ts';
    ts.hidden = true;
    head.appendChild(roleEl);
    head.appendChild(ts);
    const body = document.createElement('div');
    body.className = 'chat-msg__body';
    if (role === 'assistant') {
      renderAssistantBody(body, text || '', m.reasoning || '', true);
      const turnImages = Array.isArray(m.images) ? resolveTurnImages(m.images) : [];
      if (turnImages.length) renderSubagentImages(body, turnImages);
    } else {
    body.textContent = text || '';
    if (role === 'user' && Array.isArray(m.content)) {
      const attachments = m.content.filter((part) => part && part.type === 'image_url' && part.image_url)
      .map((part) => ({ dataUrl: part.image_url.url, name: 'Selected image input' }));
      if (attachments.length) renderImageAttachments(body, attachments);
    }
    }
    row.appendChild(head); row.appendChild(body);
    wrap.appendChild(row);
    // Tool rows are appended flat, at the same level as the bubbles — the
    // level the live container uses — so a call reads in the same place
    // while streaming and after the run settles.
    appendCallRows(wrap, toolCalls);
  }
  // Append inside the card's body so the body's max-height,
  // overflow, and expand/collapse mask control the nested chat.
  const body = card.querySelector('.tool-card__body');
  if (failure) wrap.appendChild(buildSubagentError(failure, card._toolArgs || (toolResult && toolResult.args)));
  if (body) body.appendChild(wrap);
  else card.appendChild(wrap);
}

// getOrCreateProgressCard(refs, callId, title)
//
// Find an existing progress card by callId, or create + append a new
// one. Returns the card element.
function getOrCreateProgressCard(refs, callId, title) {
  if (!refs.transcript.current) return null;
  const existing = refs.transcript.current.querySelector('[data-progress-id="' + cssEscape(callId || '') + '"]');
  if (existing) return existing;

  // A task's progress frame arrives between its call and result. Upgrade
  // that card in place rather than appending an unkeyed notification that
  // reconciliation would remove (and a reconnect would append at the end).
  const card = (callId && findToolCard(refs, callId)) || document.createElement('div');
  const mounted = card.parentNode === refs.transcript.current;
  for (const child of Array.from(card.children)) child.remove();
  card.classList.add('tool-card');
  card.classList.add('tool-card--progress');
  card._lazyBody = null;
  if (callId) {
    card.dataset.progressId = String(callId);
    card.dataset.toolId = String(callId);
    indexToolCard(refs, callId, card);
  }

  const head = document.createElement('div');
  head.className = 'tool-card__head';
  const chev = document.createElement('span');
  chev.className = 'tool-card__chev';
  chev.setAttribute('aria-hidden', 'true');
  chev.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M9 5.5 15.5 12 9 18.5l1.4 1.4L18.3 12l-7.9-7.9L9 5.5Z"/></svg>';
  const name = document.createElement('span');
  name.className = 'tool-card__name';
  name.textContent = title || 'Progress';
  const pill = document.createElement('span');
  pill.className = 'tool-card__pill tool-card__pill--busy';
  pill.textContent = 'running';
  head.appendChild(chev);
  head.appendChild(name);
  head.appendChild(pill);
  card.appendChild(head);
  // Toggle expand/collapse on head tap.
  head.addEventListener('click', () => {
    card.classList.toggle('is-expanded');
  });

  const body = document.createElement('div');
  body.className = 'tool-card__body';

  const row = document.createElement('div');
  row.className = 'tool-card__progress-row';

  const barWrap = document.createElement('div');
  barWrap.className = 'tool-card__progress-bar-wrap';
  const bar = document.createElement('div');
  bar.className = 'tool-card__progress-bar';
  barWrap.appendChild(bar);
  row.appendChild(barWrap);

  const pct = document.createElement('span');
  pct.className = 'tool-card__progress-pct';
  pct.textContent = '0%';
  row.appendChild(pct);

  body.appendChild(row);

  const msg = document.createElement('div');
  msg.className = 'tool-card__progress-msg';
  body.appendChild(msg);

  card.appendChild(body);
  if (!mounted) {
    transcriptInsert(refs, card);
    afterTranscriptAppend(refs, true);
  }
  return card;
}

// updateNestedProgress(refs, data) -> bool
//
// Route a `progress_update` frame to the nested subagent row that reported
// it. The row is found by the nested call id (`data.callId` is the id of the
// report_progress / task call, and the nested row is keyed by the same id).
// A frame tagged with `parentCallId` but no usable call id falls back to the
// newest row in that subagent card. Returns false when no nested row owns
// the frame, so a top-level progress call keeps its own card.
function updateNestedProgress(refs, data) {
  const root = refs.transcript.current;
  let row = null;
  if (data.callId != null && data.callId !== '') {
    row = root.querySelector('.tool-card--subagent [data-nested-tool-id="' + cssEscape(String(data.callId)) + '"]');
  }
  if (!row && data.parentCallId !== undefined) {
    const card = findSubagentCard(refs, data.parentCallId);
    const rows = card ? card.querySelectorAll('.tool-card__subagent-tool') : [];
    row = rows.length ? rows[rows.length - 1] : null;
  }
  if (!row) return false;
  const level = progressLevelOf(null, data);
  if (!level) return true;
  setNestedRowProgress(row, level);
  return true;
}

// updateProgressCard(refs, data)
//
// Update an existing progress card with new values (current, total,
// status, message). Creates one if no card matches `callId`.
export function updateProgressCard(refs, data) {
  if (!refs.transcript.current || !data) return;
  // A progress call made INSIDE a subagent run belongs to that run's card:
  // draw the level on the nested tool row instead of detaching a top-level
  // progress card below the transcript.
  if (updateNestedProgress(refs, data)) {
    afterTranscriptAppend(refs, false);
    return;
  }
  // The virtualized TranscriptView owns the transcript: its rows come from
  // state.messages (the report_progress / task tool row) plus liveTailStore.
  // Building a card here and appending it to the transcript would put it
  // AFTER the virtual spacer, i.e. below every conversation row — the reason
  // every progress bar piled up at the bottom of the chat instead of sitting
  // at its own call. Record the level for the live row and let the row's
  // component draw the bar.
  if (refs.liveTailStore) {
    if (data.callId != null && data.callId !== '') refs.liveTailStore.updateProgress(data.callId, data);
    afterTranscriptAppend(refs, false);
    return null;
  }
  const card = getOrCreateProgressCard(refs, data.callId, data.title);
  if (!card) return;

  const level = progressLevelOf(null, data);
  if (!level) return card;
  const percent = level.percent;
  card.dataset.status = level.status;
  const name = card.querySelector('.tool-card__name');
  if (name) name.textContent = data.title || 'Progress';

  const bar = card.querySelector('.tool-card__progress-bar');
  if (bar) bar.style.width = percent + '%';

  const pct = card.querySelector('.tool-card__progress-pct');
  if (pct) pct.textContent = percent + '%';

  const msgEl = card.querySelector('.tool-card__progress-msg');
  if (msgEl) msgEl.textContent = level.message;

  const pill = card.querySelector('.tool-card__pill');
  if (pill) {
    if (level.status === 'completed') {
      pill.className = 'tool-card__pill tool-card__pill--ok';
      pill.textContent = 'completed';
      // Auto-expand on completion so the user sees the result.
      card.classList.add('is-expanded');
    } else if (level.status === 'failed') {
      pill.className = 'tool-card__pill tool-card__pill--err';
      pill.textContent = 'failed';
      card.classList.add('is-expanded');
    } else {
      pill.className = 'tool-card__pill tool-card__pill--busy';
      pill.textContent = 'running';
    }
  }

  afterTranscriptAppend(refs, false);
  return card;
}

// renderTranscript(state, refs)
//
// Build / rebuild the entire transcript from state.messages. On a
// brand-new chat the first child is the setup card, then the
// system-prompt message, then the tools card, then the empty
// state. For chats with messages, render every message in order
// (tool call/result cards and chat bubbles), then pin to the
// bottom.
//
// The setup card is built imperatively here so the change handler
// can call back into the meta module. The system prompt and tools
// card are delegated to their own helpers.
// snapshotExpandedState(el)
//
// Record which interactive elements in the transcript are currently
// expanded before a full rebuild, so renderTranscript can restore
// them afterwards. Covers tool cards (keyed by data-tool-id) and
// progress cards (keyed by data-progress-id), plus any <details>
// disclosure the user has opened. Without this, a rebuild collapses
// every card the user expanded whenever a new element is added to
// the transcript (e.g. the reconcile pass after a tool completes).
function snapshotExpandedState(root) {
  const state = { toolIds: new Set(), collapsedToolIds: new Set(), builtToolIds: new Set(), progressIds: new Set(), details: [], subagentCosts: new Map(), subagentStarts: new Map(), subagentMetas: new Map() };
  if (!root) return state;
  // Windowed rows (windowing.js) get their subtree back before it is read.
  for (const child of Array.from(root.children || [])) if (child._wake) child._wake();
  for (const card of root.querySelectorAll('.tool-card')) {
    if (!(card.dataset && card.dataset.toolId)) continue;
    if (card._subagentStart && !card.classList.contains('tool-card--result')) {
    state.subagentStarts.set(card.dataset.toolId, card._subagentStart);
    }
    if (card.classList.contains('tool-card--subagent') && Number.isFinite(card._subagentCost)) {
    state.subagentCosts.set(card.dataset.toolId, card._subagentCost);
    }
    if (card.classList.contains('tool-card--subagent') && card._subagentMeta) {
    state.subagentMetas.set(card.dataset.toolId, card._subagentMeta);
    }
    if (card.classList.contains('is-expanded')) state.toolIds.add(card.dataset.toolId);
    // Cards the user explicitly collapsed carry _userCollapsed; preserve
    // that intent across the rebuild so a finished shell card the user
    // opened doesn't fold away again on the next reconcile tick.
    else if (card._userCollapsed) state.collapsedToolIds.add(card.dataset.toolId);
    // Result bodies build lazily on first expand; remember which cards
    // already built theirs so the rebuild can build them up front
    // instead of showing an empty body on the next expand.
    if (card._resultBodyBuilt) state.builtToolIds.add(card.dataset.toolId);
  }
  for (const card of root.querySelectorAll('.tool-card--progress.is-expanded')) {
    if (card.dataset && card.dataset.progressId) state.progressIds.add(card.dataset.progressId);
  }
  root.querySelectorAll('details[open]').forEach((d) => state.details.push(d.className || ''));
  state.nestedRows = snapshotNestedRowState(root);
  return state;
}

// restoreExpandedState(state, root)
//
// Re-apply the expanded state captured by snapshotExpandedState to a
// freshly rebuilt transcript.
//
// Chunked transcript rendering.
//
// A long agentic transcript can be hundreds of messages, and
// renderTranscript builds every bubble + tool card + a full markdown
// parse per assistant message. Built synchronously that's one long,
// blocking pass that keeps the chat blank and the UI frozen for the
// duration. For long transcripts we now render progressively: the
// head (system prompt, tools card, first screen of messages) paints
// immediately, then the remaining rows are appended a few at a time
// on animation frames so the browser can paint and stay responsive
// while the transcript fills in. The transcript is already fetched
// in one request — this is purely a rendering concern.
//
//   - renderTranscriptChunked(state, refs): kick off a chunked pass.
//     Cancels any in-flight chunked pass first (so a rebuild triggered
//     by a stream reconcile never double-renders the same transcript),
//     and bumps the module-level renderToken so a superseded pass
//     silently stops appending.
//   - renderTranscriptChunk(state, refs, token): one animation-frame
//     step. Appends up to TRANSCRIPT_CHUNK_ROWS messages, then either
//     schedules another frame or finalizes (scroll + usage summary).
//
// While a chunked pass is active the per-append scroll pinning in
// afterTranscriptAppend is suppressed (see the guard there), because
// each chunk's scrollTop = scrollHeight would otherwise yank the
// scrollbar down dozens of times while the transcript is still
// growing. The finalize step re-pins once at the end.

const TRANSCRIPT_CHUNK_ROWS = 40;   // rows appended per animation frame
// Must stay below the 100-row first page the chat load fetches, or an open
// never takes the chunked path and the whole page is built in one task.
const TRANSCRIPT_CHUNK_THRESHOLD = 50; // render progressively above this many rows
let _renderToken = 0;

// ---- Tool-card index ------------------------------------------------
//
// A full redraw looked every card up with `querySelector('[data-tool-id="…"]')`,
// which walks the subtree, and recovered a result row's call arguments with a
// linear scan of `state.messages`. Both are per-row costs, so on a tool-heavy
// chat they multiplied: rebuilding a transcript of N tool rows with R result
// rows cost O((N+R) · N) and got sharply worse as the chat grew.
//
// A WeakMap keyed by the transcript element holds both indexes, so they are
// rebuilt with the transcript and dropped with it:
//
//   cards — tool id -> card element. Maintained on insert/rekey and pruned of
//           detached nodes on read, so a stale entry can never be returned
//           (which `querySelector` could not do: it only ever found live
//           nodes).
//   args  — tool call id -> the call row's args. Built once per message-array
//           revision, because that array is what it indexes.
//
// The fallbacks stay: an index miss costs the original lookup, so behavior is
// unchanged if either map is out of step.
const _cardIndexes = new WeakMap();

function cardIndexFor(refs) {
  const host = refs.transcript && refs.transcript.current;
  if (!host) return null;
  let index = _cardIndexes.get(host);
  if (!index) {
    index = { cards: new Map() };
    _cardIndexes.set(host, index);
  }
  return index;
}

// indexToolCard(refs, id, card)
//
// Record a card under its tool id. Called wherever `dataset.toolId` is
// (re)assigned, so the index and the attribute cannot disagree.
function indexToolCard(refs, id, card) {
  if (!id || !card) return;
  const index = cardIndexFor(refs);
  if (index) index.cards.set(String(id), card);
}

// rekeyToolCard(refs, id, card)
//
// Point a card's index entry at a new tool id and update its attribute. Used
// by the direct `@agent` dispatch, where the server id only exists once it
// answers: the placeholder card is re-keyed to that id BEFORE its result is
// appended, so the result updates that card instead of adding a duplicate.
// The old entry is dropped so the stale placeholder id cannot resolve to a
// card now keyed by something else.
export function rekeyToolCard(refs, id, card) {
  if (!id || !card) return;
  const index = cardIndexFor(refs);
  if (index) {
    for (const [key, value] of index.cards) {
      if (value === card) index.cards.delete(key);
    }
  }
  card.dataset.toolId = String(id);
  indexToolCard(refs, id, card);
}

// findToolCard(refs, id) -> Element | null
//
// Indexed lookup with the original query as the fallback. A card that was
// removed from the tree is dropped from the index on the way out rather than
// returned, matching what `querySelector` would have done.
//
// Exported for the stream layer: a mid-run `usage_update` names the subagent
// card it belongs to and must locate that same card to draw the running cost
// on it (see setSubagentCardCost).
export function findToolCard(refs, id) {
  if (!id || !refs.transcript || !refs.transcript.current) return null;
  const host = refs.transcript.current;
  const key = String(id);
  const index = cardIndexFor(refs);
  if (index) {
    const hit = index.cards.get(key);
    if (hit) {
      if (hit.isConnected === false || (hit.parentNode && hit.parentNode !== host)) index.cards.delete(key);
      else if (hit.parentNode === host || hit.isConnected === true) return (hit._wake && hit._wake(), hit);
      else index.cards.delete(key);
    }
  }
  const found = host.querySelector('[data-tool-id="' + cssEscape(key) + '"]');
  if (found && index) index.cards.set(key, found);
  if (found && found._wake) found._wake();
  return found;
}

// toolCallArgsIndex(state) -> Map
//
// toolCallId -> args for every `tool` / `call` row in `state.messages`, built
// once per array revision. The array identity is the cache key because every
// mutation path replaces it (`state.messages = state.messages.concat([...])`,
// `mergeServerRows` returning a new array), so a new identity always means a
// new build.
function toolCallArgsIndex(state) {
  const messages = state && Array.isArray(state.messages) ? state.messages : null;
  if (!messages) return null;
  const index = state._toolArgsIndexRev;
  if (index && index.messages === messages) return index.map;
  const map = new Map();
  for (const row of messages) {
    if (!row || row.role !== 'tool' || row.phase !== 'call' || !row.toolCallId) continue;
    if (row.args && typeof row.args === 'object') map.set(String(row.toolCallId), row.args);
  }
  state._toolArgsIndexRev = { messages, map };
  return map;
}

function resetTranscriptRender(refs) {
  _renderToken++;
  if (refs._pendingTranscriptChunk) {
    cancelAnimationFrame(refs._pendingTranscriptChunk);
    refs._pendingTranscriptChunk = null;
  }
  // A cancelled or superseded pass must not leave the scroll-pin
  // suppress flag stuck on, or later live appends would stop pinning.
  refs._suspendScrollPin = false;
  // Nor a stale backfill anchor, or the next live append would insert
  // mid-transcript instead of at the bottom.
  refs._insertAnchor = null;
}

// whenTranscriptSettled(refs) -> Promise
//
// Resolve once any in-flight chunked transcript render has finished.
// Authorization and ask_user cards append outside the message flow —
// if they land while a chunked pass is still filling in, later chunks
// are appended after the card and it ends up stranded mid-transcript
// (or is wiped by a rebuild). Callers that append overlay cards await
// this first so the card always lands at the bottom.
export function whenTranscriptSettled(refs) {
  return new Promise((resolve) => {
    function check() {
      if (!refs._pendingTranscriptChunk) return resolve();
      requestAnimationFrame(check);
    }
    check();
  });
}

// cancelTranscriptRender(refs)
//
// Abort any in-flight chunked transcript render. Called by a rebuild
// (renderTranscript) so a freshly started pass never races a stale
// one, and by the owning view's cleanup so a navigate-away can't leak
// a scheduled frame that writes into a detached transcript.
export function cancelTranscriptRender(refs) {
  resetTranscriptRender(refs);
}

// toolCallArgsFor(state, resultRow) -> object | null
//
// Persisted transcripts keep a tool call's arguments on the `call` row
// and only the result on the `result` row. The tail-first render can
// build a card from a result row whose call row is still up in the
// backfill (the card then wins the tool-id de-dup and the call row is
// skipped), so a write_file preview recovers the arguments from the
// transcript itself. Only called for tools whose preview renders the
// model's payload — it is a linear scan and does not belong on the
// generic result path.
function toolCallArgsFor(state, m) {
if (!state || !m.toolCallId) return null;
// Indexed. The linear scan here ran once per result row, so a rebuild cost
// O(messages^2) on a tool-heavy chat; the index is rebuilt only when the
// messages array identity changes.
const args = toolCallArgsIndex(state);
if (args) {
const hit = args.get(String(m.toolCallId));
if (hit) return hit;
}
return null;
}

// renderMessageRow(state, refs, m)
//
// Render a single persisted message into a transcript row. Extracted
// from the old renderTranscript loop body so the chunked pass and the
// empty-transcript case can share the exact same rendering.
function renderMessageRow(state, refs, m, isLiveTail = false) {
  // Forget the node the PREVIOUS build placed. A builder that inserts nothing
  // (a de-duplicated call, a result that updates its call's card in place)
  // would otherwise leave that stale node behind for stampLastTranscriptRow,
  // which then restamped an unrelated row with this row's key — the next
  // reconcile could not find that row under its own key and rebuilt it at the
  // bottom, out of order.
  refs._lastInsertedRow = null;
  const kind = messageKind(m);
  if (kind === 'tool_call') {
    // De-dup: skip a call row when a card for this tool id is already
    // on screen. Two paths need this: (1) latest-first render draws the
    // tail before the backfill, so a result whose call sits in the
    // backfill already produced a (standalone) card by the time we
    // reach the call; (2) an overlapping reconcile/recovery sync can
    // re-render a row this client already appended. Without the guard
    // the call card is duplicated (and left stuck on "Waiting…").
    if (m.toolCallId && findToolCard(refs, m.toolCallId)) {
      return;
    }
    appendToolCallCard({ id: m.toolCallId, name: m.name, args: m.args }, refs, true);
} else if (kind === 'tool_result') {
// A `tool_result` row carries only the result. Previews that render the
// model's own payload need the call's arguments, so recover them from the
// persisted call row whenever they are not on this row. `write_file`
// renders the written content from them; `shell` renders the command it
// ran. The lookup used to be gated to `write_file`, so a shell card built
// from the result side (the chunked latest-first render, a pagination
// page, a rebuild that lost the stashed args) showed its output with no
// command — and whether that happened depended on which row was painted
// first, which is why the command appeared only "sometimes".
const recoveredArgs = m.args || toolCallArgsFor(state, m);
appendToolResultCard({
id: m.toolCallId, name: m.name, ok: m.ok,
args: recoveredArgs,
result: m.content || '',
hooks: m.hooks,
// The row's own seq: a migrated subagent result has no inline `chat`, so its
// card fetches the turns from `/api/chats/:id/messages/:seq/subagent-chat`
// and needs the identity of THIS row, not of the call.
seq: typeof m.seq === 'number' ? m.seq : undefined,
replay: !isLiveTail
}, refs);
} else if (kind === 'error') {
const payload = retryPayloadForError(state.messages, m);
appendErrorCard(m.content, refs, state, {
persist: false,
ts: m.ts,
onRetry: payload && typeof state._retryFailedTurn === 'function'
? () => state._retryFailedTurn(payload)
: null
});
} else {
appendMessageToTranscript(m, false, refs, state);
}
// Stamp the row just built with its identity, so the NEXT pass can reuse
// this exact element instead of destroying and re-creating it — which is
// what replayed the entry animation and made the transcript flash. Every
// builder above inserts exactly one node as the transcript's last message
// row, so the stamp is taken from there rather than threaded back through
// four different return contracts.
stampLastTranscriptRow(refs, m);
}

// stampLastTranscriptRow(refs, m)
//
// Record `transcriptRowKey(m)` on the message row a builder just inserted,
// which is the last message row in the transcript (builders insert at the
// end, or before the backfill anchor, which never follows a message row).
// A call row skipped by the de-dup guard above inserts nothing, so the
// existing card — already keyed by its result — keeps its key: restamping
// it with the call row's key would make the next pass see one node under
// two identities.
function stampLastTranscriptRow(refs, m) {
const el = refs.transcript.current;
if (!el) return;
// transcriptInsert records the node each builder placed; the chunked
// backfill inserts above its anchor, so "the last message row" would be
// the wrong element there.
const last = refs._lastInsertedRow;
if (!last || last.parentNode !== el) return;
const key = transcriptRowKey(m);
if (key) last._rowKey = key;
}

// isRenderableMessage(m) -> bool
//
// Empty assistant turns (no content, no reasoning) are placeholders
// the loops skip. Extracted so the tail-first render and the backfill
// share one predicate.
function isRenderableMessage(m) {
if (messageKind(m) === 'assistant' && !String(m.content || '').trim() && !String(m.reasoning || '').trim()) return false;
return true;
}
// OVERLAY_CARD_SELECTOR
//
// The ask_user / authorization cards. Unlike message rows they are not
// part of state.messages — they are mounted from the pending-auth queue
// and SSE events — so a rebuild must carry them across, and must never
// hide them from `authCardGuard` / `removeOverlayCards` (both look the
// cards up in the live DOM).
const OVERLAY_CARD_SELECTOR = '.tool-card--ask-user[data-auth-call-id], .tool-card--authorization[data-auth-call-id], [data-auth-decision-id]';
// clearTranscriptRows(root)
//
// Empty the transcript for a rebuild WITHOUT detaching the overlay
// cards. They used to be pulled into a local array and re-appended at
// the end of the rebuild, which lost them whenever a second rebuild
// landed while the first chunked pass was still backfilling: the second
// call's `querySelectorAll` found nothing (the first had already removed
// them), the first pass was then cancelled before it could re-attach
// them, and an unanswered question silently disappeared. Leaving them in
// the tree makes the rebuild idempotent — nothing to re-attach, nothing
// to lose — and keeps them discoverable by the de-dupe helpers. They are
// moved back to the bottom by reanchorOverlayCards when the rebuild ends.
function clearTranscriptRows(root) {
if (!root) return;
for (const child of Array.from(root.children)) {
if (child.matches(OVERLAY_CARD_SELECTOR)) continue;
child.remove();
}
}


// renderTranscriptChunked — latest-first progressive render.
//
// Long transcripts used to render top-down from row 0 and only reveal
// the newest turn after the WHOLE transcript had been built, so a big
// chat opened slow and scrolled up from the top. This paints the tail
// (newest rows that fill the viewport) FIRST and pins to the bottom
// immediately, then backfills older rows ABOVE an anchor in rAF
// chunks. The user sees the latest message on the first frame; the
// history fills in behind it without moving the view.
function renderTranscriptChunked(state, refs, expanded) {
  const transcriptEl = refs.transcript.current;
  if (!transcriptEl) return;
  // Cancel any previous chunked pass so two overlapping renders can't
  // append the same rows twice.
  resetTranscriptRender(refs);
  const token = _renderToken;

  // Indices of the renderable messages (skip empty assistant turns) in
  // order, so the tail/backfill split is by visible rows, not raw rows.
  const order = [];
  for (let i = 0; i < state.messages.length; i++) {
    if (isRenderableMessage(state.messages[i])) order.push(i);
  }
  if (!order.length) {
    restoreExpandedState(expanded, transcriptEl);
    reanchorOverlayCards(refs);
    scrollTranscriptToBottomImpl(refs);
    updateUsageSummary(state, null, refs);
    return;
  }

  // Phase 1 — tail. Render the newest TRANSCRIPT_CHUNK_ROWS rows in
  // order at the bottom (no anchor: plain append), then pin. This is
  // the only synchronous work on open, so the first paint is bounded
  // regardless of transcript length. Suspend per-row scroll pinning:
  // this phase manages the scroll itself with a single pin at the end.
  refs._suspendScrollPin = true;
  const tailStart = Math.max(0, order.length - TRANSCRIPT_CHUNK_ROWS);
  refs._insertAnchor = null;
  try {
    for (let k = tailStart; k < order.length; k++) {
      renderMessageRow(state, refs, state.messages[order[k]]);
    }
  } finally {
    // A throw inside a row renderer must not leave pinning suppressed for
    // the rest of the session.
    refs._suspendScrollPin = false;
  }
  // Pin to the bottom now so the newest turn is on screen on frame one.
  scrollTranscriptToBottomImpl(refs);

  if (tailStart === 0) {
    // Everything fit in the tail — nothing to backfill.
    refs._insertAnchor = null;
    restoreExpandedState(expanded, transcriptEl);
    reanchorOverlayCards(refs);
    scrollTranscriptToBottomImpl(refs);
    updateUsageSummary(state, null, refs);
    return;
  }

  // Phase 2 — backfill older rows above the first tail row. The anchor
  // is the first non-header element in the transcript; inserting before it
  // keeps older history between the header cards and the tail even if
  // overlay cards were mounted before the tail rendered.
  const anchor = findTranscriptContentStart(transcriptEl);
  refs._insertAnchor = anchor;
  refs._pendingTranscriptChunk = requestAnimationFrame(() => renderTranscriptBackfill(state, refs, {
    order, index: tailStart - 1, token, expanded
  }));
}

function renderTranscriptBackfill(state, refs, chunk) {
  // Nothing below may leave `_pendingTranscriptChunk` set on an early
  // return: whenTranscriptSettled polls it every animation frame, so a
  // leaked id spins that loop forever and every overlay-card mount waits
  // on it. The frame that is running right now is this one.
  refs._pendingTranscriptChunk = null;
  if (chunk.token !== _renderToken) { refs._insertAnchor = null; return; } // superseded
  const transcriptEl = refs.transcript.current;
  if (!transcriptEl) { refs._insertAnchor = null; return; }
  const wasPinned = refs.pinnedToBottom.current;
  const prevScrollTop = transcriptEl.scrollTop;
  const prevScrollHeight = transcriptEl.scrollHeight;
  let rendered = 0;
  // Suspend per-row scroll pinning while we insert above the viewport;
  // the height compensation below keeps the view stable in one step.
  refs._suspendScrollPin = true;
  // Walk backwards so rows are inserted in reverse; because each insert
  // goes before the SAME anchor, the net order stays chronological. The
  // anchor advances to the node just inserted so the next (older) row
  // lands above it — using the recorded `_lastInsertedRow` (or its slot
  // marker if a running subagent card inserted one) so a de-duplicated call
  // row or an in-place result update does not advance the anchor.
  try {
  while (chunk.index >= 0 && rendered < TRANSCRIPT_CHUNK_ROWS) {
    const m = state.messages[chunk.order[chunk.index]];
    chunk.index--;
    const anchorBefore = refs._insertAnchor;
    renderMessageRow(state, refs, m);
    const inserted = refs._lastInsertedRow;
    if (inserted && inserted.parentNode === transcriptEl) {
      if (!anchorBefore || inserted.nextElementSibling === anchorBefore || inserted.nextSibling === anchorBefore) {
        refs._insertAnchor = inserted;
      }
    }
    rendered++;
  }
} finally {
  // A throw inside a row renderer must not leave pinning suppressed or
  // strand the backfill anchor for the rest of the session.
  refs._suspendScrollPin = false;
}
  pinLatestAppAfterOlderRows(refs);

  // Keep the viewport stable: if the user was pinned to the bottom stay
  // there; otherwise preserve their reading position by compensating
  // for the height the inserted rows added above the viewport.
  if (wasPinned) {
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  } else {
    transcriptEl.scrollTop = prevScrollTop + (transcriptEl.scrollHeight - prevScrollHeight);
  }
  refs._lastScrollTop = transcriptEl.scrollTop;
  if (chunk.index >= 0) {
    refs._pendingTranscriptChunk = requestAnimationFrame(() => renderTranscriptBackfill(state, refs, chunk));
    return;
  }
  // Done: clear the anchor, restore expanded cards, final pin.
refs._insertAnchor = null;
restoreExpandedState(chunk.expanded, transcriptEl);
reanchorOverlayCards(refs);
if (refs.pinnedToBottom.current) scrollTranscriptToBottomImpl(refs);
updateUsageSummary(state, null, refs);
}

// restoreExpandedState(state, root)
//
// Re-apply the expanded state captured by snapshotExpandedState to a
// freshly rebuilt transcript.
function restoreExpandedState(exp, root) {
  if (!root) return;
  // Windowed rows (windowing.js) get their subtree back before it is read.
  for (const child of Array.from(root.children || [])) if (child._wake) child._wake();
  for (const card of root.querySelectorAll('.tool-card')) {
    if (!(card.dataset && card.dataset.toolId)) continue;
    if (exp.subagentStarts && exp.subagentStarts.has(card.dataset.toolId) && !card.classList.contains('tool-card--result')) {
    handleSubagentStreamEvent({ eventName: 'start' }, exp.subagentStarts.get(card.dataset.toolId), { transcript: { current: root }, _suspendScrollPin: true });
    }
    if (exp.subagentCosts && exp.subagentCosts.has(card.dataset.toolId) && !Number.isFinite(card._subagentCost)) {
    setSubagentCardCost(card, exp.subagentCosts.get(card.dataset.toolId));
    }
    if (exp.subagentMetas && exp.subagentMetas.has(card.dataset.toolId)) {
    restoreSubagentCardMeta(card, exp.subagentMetas.get(card.dataset.toolId));
    }
    if (exp.toolIds.has(card.dataset.toolId)) {
    card.classList.add('is-expanded');
    // Result bodies render lazily on first expand (see
    // appendToolResultCard); restoring the class alone would show
    // an empty body for a card the user had open before a rebuild.
    if (typeof card._lazyBody === 'function') card._lazyBody();
    // Same for a delegated transcript kept in `subagent_chat_store`: the
    // rebuilt card has no turns until its own fetch runs.
    if (typeof card._lazySubagentChat === 'function') card._lazySubagentChat();
    } else if (exp.collapsedToolIds && exp.collapsedToolIds.has(card.dataset.toolId)) {
      // The user deliberately collapsed this card before the rebuild —
      // keep it collapsed (appendToolResultCard auto-collapses clean
      // results, but an errored card re-adds is-expanded; the user's
      // intent wins).
      card._userCollapsed = true;
      card.classList.remove('is-expanded');
    }
    card.querySelector('.tool-card__head')?.setAttribute('aria-expanded', String(card.classList.contains('is-expanded')));
    // A card whose body was already built before the rebuild builds it
    // again up front so the transcript is identical after the rebuild —
    // not an empty body waiting for a tap that already happened.
    if (exp.builtToolIds && exp.builtToolIds.has(card.dataset.toolId) && typeof card._lazyBody === 'function') {
      card._lazyBody();
    }
  }
  for (const card of root.querySelectorAll('.tool-card--progress')) {
    if (card.dataset && card.dataset.progressId && exp.progressIds.has(card.dataset.progressId)) {
      card.classList.add('is-expanded');
    }
  }
  root.querySelectorAll('details').forEach((d) => {
    const cls = d.className || '';
    if (exp.details.includes(cls)) d.open = true;
  });
  restoreNestedRowState(root, exp.nestedRows);
}

// reanchorOverlayCards(refs) — move any running subagent cards, bottom-pinned
// MCP App cards, and standing ask_user / authorization overlay cards to the
// bottom of the transcript in tier order.
//
// Running subagent cards sit right below the regular conversation rows (and
// any live assistant bubble) so active delegations stay visible at the bottom
// while parent or sibling agents perform other work, then return to their
// original slot when done. MCP App cards sit below running subagents, and
// overlay cards (live ask_user / authorization prompts) sit at the very end.
// Nodes already sitting in their bottom slot are left untouched so iframe
// state in mounted MCP Apps and entry animations are never reset.
function reanchorOverlayCards(refs) {
const el = refs.transcript.current;
if (!el) return;
const runningSubagentCards = [];
const mcpCards = [];
const overlayCards = [];
for (const child of el.children) {
if (isRunningSubagentCard(child)) runningSubagentCards.push(child);
else if (isMcpAppCard(child)) mcpCards.push(child);
else if (isOverlayCard(child)) overlayCards.push(child);
}
const tail = runningSubagentCards.concat(mcpCards, overlayCards);
if (!tail.length) return;
let cursor = null;
for (let i = tail.length - 1; i >= 0; i--) {
const card = tail[i];
const next = card.nextElementSibling === undefined ? (card.nextSibling || null) : card.nextElementSibling;
if (card.parentNode !== el || next !== cursor) {
moveTranscriptNode(el, card, cursor);
}
cursor = card;
}
}

// syncTranscriptAppend(state, refs, prevCount)
//
// Incremental transcript update: the server store is append-only
// (rows are never edited in place), so when the authoritative rows
// grow from prevCount to state.messages.length the DOM can be
// brought up to date by rendering just the new tail — no full
// rebuild, no re-parsing markdown for messages the user already
// has on screen. Used by the 1 s reconcile poll while following a
// run started in another tab. Callers must verify the prefix is
// unchanged before calling (a changed prefix requires renderTranscript).
export function syncTranscriptAppend(state, refs, prevCount) {
  if (refs && refs.liveTailStore) {
    if (state.messages.length <= prevCount) return;
    if (state._renderTranscript) state._renderTranscript();
    afterTranscriptAppend(refs, true);
    return;
  }
  const transcriptEl = refs.transcript.current;
  if (!transcriptEl) return;
  const total = state.messages.length;
  if (total <= prevCount) return;
  // The agent network dock folds the same rows. The full and keyed paths
  // sync it; without this, rows that arrive by the poll's pure append (a
  // background subagent's result or start after its turn ended) left the
  // dock's names and statuses stale until the chat was reopened.
  syncAgentNetwork(state);
  // If the transcript is still in its empty state (setup card + empty
  // state only), fall back to a full render so the setup card and
  // system prompt mount in the right order. A full render re-owns the
  // whole transcript, so it does supersede an in-flight chunked pass.
  if (prevCount === 0) {
    resetTranscriptRender(refs);
    renderTranscript(state, refs);
    return;
  }
  // A chunked backfill may still be filling in older history ABOVE its
  // anchor. It is not superseded by an append: the rows appended here
  // belong at the bottom, and the backfill keeps inserting older rows
  // above the tail, so the two never compete for a position. Cancelling
  // it here (what this function used to do via resetTranscriptRender)
  // dropped every history row the pass had not reached yet — they stayed
  // in state.messages but never reached the DOM until some later full
  // rebuild, leaving a hole in the middle of the transcript.
  //
  // transcriptInsert() targets refs._insertAnchor while one is set, so the
  // anchor is parked for the duration of the append and handed back
  // afterwards: without that the new rows would be inserted above the tail.
  const anchor = refs._insertAnchor;
  refs._insertAnchor = null;
  for (let i = prevCount; i < total; i++) {
    const m = state.messages[i];
    if (m.role === 'assistant' && !String(m.content || '').trim() && !String(m.reasoning || '').trim()) continue;
    // A row whose node is already on screen under this identity must not be
    // drawn again. This is the common live-follower path: finalizeLiveSegment
    // stamped the live bubble with the persisted row's `seq`, but the live
    // reply was never added to state.messages, so mergeServerRows sees a pure
    // append and this cheap path is chosen. Drawing it here builds a SECOND
    // bubble next to the live one — the reconciliation that would have matched
    // them by key is only reached through the 'render' path, which
    // tailSyncDomAction does not pick for an append. Reusing the existing node
    // (stamping it with the row's key for later passes) keeps the transcript
    // to one row per segment.
    const key = transcriptRowKey(m);
    const shown = key ? findKeyedRow(transcriptEl, key) : null;
    if (shown) { fillRowMeta(shown, m, state); continue; }
    renderMessageRow(state, refs, m, true);
  }
  if (anchor && anchor.parentNode === transcriptEl) refs._insertAnchor = anchor;
  // Don't let newly appended rows bury a pending auth/ask card.
  reanchorOverlayCards(refs);
  // One scroll decision for the whole batch (countNew drives the
  // jump-to-bottom counter while unpinned).
  afterTranscriptAppend(refs, true);
  updateUsageSummary(state, null, refs);
}

// ---- Row identity + reconciliation ---------------------------------
//
// The transcript used to be rebuilt by destroying every child and
// re-creating it from state.messages on each pass. A re-created row is a
// NEW element, so it replayed `.chat-msg`'s entry animation
// (frontend/src/chat-transcript.css) from `opacity: 0` — the "flash" —
// even when the row's data had not changed at all. On an empty chat that
// happened on every reconcile tick: the system-prompt row was removed and
// rebuilt although it was already correct on screen, so the conversation
// area blinked between paints for no reason.
//
// Reconciliation fixes the cause rather than the symptom: the element
// already on screen is REUSED for a row whose identity is unchanged, and
// only genuinely new rows are built. A pass over unchanged data then
// performs no DOM mutation at all — nothing is created, so nothing
// animates, and the transcript cannot blink.

const _rowKeys = new WeakMap();
let _rowKeyCounter = 0;
let _subagentSlotCounter = 0;

// hasClass(el, name) -> bool
//
// `className` is read as a string rather than through `classList` so the
// transcript's own file-order tests (which drive this module in a VM with
// a minimal element stub — see scripts/test-transcript-reconcile.js) can
// exercise the reconciliation logic without a full DOM implementation.
function hasClass(el, name) {
  const cls = el && el.className;
  return typeof cls === 'string' && (' ' + cls + ' ').indexOf(' ' + name + ' ') >= 0;
}

// isOverlayCard(el) -> bool
//
// Authorization / ask_user prompts are NOT transcript rows: they are
// mounted beside the transcript while a run is parked and must survive
// every pass (see clearTranscriptRows). The reconciler never matches,
// moves, or removes them.
function isOverlayCard(el) {
  return !!(el && el.dataset && (el.dataset.authCallId || el.dataset.authDecisionId));
}

// isMcpAppCard(el) -> bool
//
// Tool cards hosting an interactive MCP App (`data-mcp-app-card="1"`).
// They stay pinned at the bottom of the transcript (above any active
// authorization / ask_user overlay card) so new conversation turns never
// bury the interactive app view.
function isMcpAppCard(el) {
  return !!(el && el.dataset && el.dataset.mcpAppCard);
}

// isRunningSubagentCard(el) -> bool
//
// A subagent card that is still in flight (`tool-card--subagent` without
// `tool-card--result`). While running, it stays pinned at the bottom of the
// transcript (below regular conversation rows and live assistant text, above
// MCP App cards and overlay prompts) even when parent or sibling agents do
// other work. Once its result arrives (`tool-card--result`), it returns to
// its original chronological slot in the conversation.
function isRunningSubagentCard(el) {
  return !!(el && el.nodeType === 1 && !isOverlayCard(el) && !isMcpAppCard(el)
    && hasClass(el, 'tool-card--subagent') && !hasClass(el, 'tool-card--result'));
}

// isLiveAssistantRow(el) -> bool
function isLiveAssistantRow(el) {
  return !!(el && el.dataset && el.dataset.live === '1');
}

// ensureSubagentSlotMarker(card)
//
// Record the card's original chronological anchor (`_slotPrev`) at the moment
// it was placed, so its original position in the conversation is preserved
// while the running card stays pinned at the bottom of the transcript. Kept on
// the card element itself rather than as an extra child node in the DOM.
function ensureSubagentSlotMarker(card) {
  if (!card || !card.parentNode) return;
  const host = card.parentNode;
  const children = host.children;
  if (!children || typeof children.length !== 'number') return;
  let prev = null;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c === card) break;
    if (!isHeaderCardNode(c) && !isRunningSubagentCard(c) && !isMcpAppCard(c) && !isOverlayCard(c) && !isLiveAssistantRow(c)) {
      prev = c;
    }
  }
  card._slotPrev = prev;
  card._slotOrder = ++_subagentSlotCounter;
  card._slotRecorded = true;
}

// restoreSubagentCardToSlot(card, el)
//
// Move a settled subagent card back to the chronological slot recorded while
// it was running (immediately after `_slotPrev`, or after the header block if
// it started before any message row). If multiple subagents started after the
// same `_slotPrev`, `_slotOrder` preserves their launch order regardless of
// completion order. If the card is already at that position, no DOM move
// occurs.
function restoreSubagentCardToSlot(card, el) {
  if (!card || !card._slotRecorded) return;
  card._slotRecorded = false;
  const prevAnchor = card._slotPrev;
  const myOrder = card._slotOrder || 0;
  const nextAnchor = card._slotNext;
  card._slotPrev = null;
  card._slotNext = null;
  const host = el || card.parentNode;
  if (!host || card.parentNode !== host) return;
  const children = host.children;
  let ref = null;
  if (prevAnchor && prevAnchor.parentNode === host) {
    if (children) {
      let idx = Array.prototype.indexOf.call(children, prevAnchor);
      if (idx >= 0) {
        idx++;
        while (idx < children.length) {
          const cur = children[idx];
          if (cur && cur._settledPrevAnchor === prevAnchor && (cur._slotOrder || 0) < myOrder) {
            idx++;
          } else {
            break;
          }
        }
        ref = children[idx] || null;
      }
    } else {
      ref = prevAnchor.nextElementSibling === undefined ? (prevAnchor.nextSibling || null) : prevAnchor.nextElementSibling;
    }
    card._settledPrevAnchor = prevAnchor;
  } else if (prevAnchor === null && nextAnchor && nextAnchor.parentNode === host && !isMcpAppCard(nextAnchor)) {
    // Pinned with nothing above it: rows painted since (an older page) belong
    // above this card, so its slot is the row it was pinned in front of.
    ref = nextAnchor;
    card._settledPrevAnchor = null;
  } else if (prevAnchor === null) {
    if (children) {
      let idx = 0;
      while (idx < children.length && isHeaderCardNode(children[idx])) idx++;
      while (idx < children.length) {
        const cur = children[idx];
        if (cur && cur._settledPrevAnchor === null && (cur._slotOrder || 0) < myOrder) {
          idx++;
        } else {
          break;
        }
      }
      ref = children[idx] || null;
    } else {
      ref = findTranscriptContentStart(host);
    }
    card._settledPrevAnchor = null;
  } else {
    return;
  }
  if (ref === card) return;
  if (children) {
    const cardIdx = Array.prototype.indexOf.call(children, card);
    const refIdx = ref ? Array.prototype.indexOf.call(children, ref) : children.length;
    if (cardIdx >= 0 && cardIdx + 1 === refIdx) return;
  }
  moveTranscriptNode(host, card, ref);
}

// firstOverlayCard(el) -> Element | null
function firstOverlayCard(el) {
  for (const child of el.children) if (isOverlayCard(child)) return child;
  return null;
}

// firstMcpOrOverlayCard(el) -> Element | null
function firstMcpOrOverlayCard(el) {
  for (const child of el.children) if (isMcpAppCard(child) || isOverlayCard(child)) return child;
  return null;
}

// firstBottomPinnedCard(el) -> Element | null
function firstBottomPinnedCard(el) {
  for (const child of el.children) {
    if (isRunningSubagentCard(child) || isMcpAppCard(child) || isOverlayCard(child)) return child;
  }
  return null;
}

// firstLiveOrBottomPinnedCard(el) -> Element | null
function firstLiveOrBottomPinnedCard(el) {
  for (const child of el.children) {
    if (isLiveAssistantRow(child) || isRunningSubagentCard(child) || isMcpAppCard(child) || isOverlayCard(child)) return child;
  }
  return null;
}

// findExistingMcpAppCard(refs, rawR, currentCard) -> Element | null
//
// Locate an already-mounted on-the-fly MCP App card in the transcript that
// owns `rawR.path`, so an update (`create_mcp_app` with `path + source` or
// `path`) reloads that existing bottom-pinned app card in place instead of
// mounting a duplicate iframe.
function findExistingMcpAppCard(refs, rawR, currentCard) {
  const el = refs && refs.transcript && refs.transcript.current;
  if (!el || !rawR || typeof rawR.path !== 'string') return null;
  const wantedPath = rawR.path.trim().replace(/^\.\/+/, '');
  if (!wantedPath) return null;
  const children = refs.appRoot?.current?.querySelectorAll('.tool-card--mcp-app') || el.children || [];
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (!child || child === currentCard || !(child.classList && child.classList.contains('tool-card--mcp-app'))) continue;
    const cardPath = child.dataset && child.dataset.mcpAppPath;
    if (cardPath === wantedPath) return child;
  }
  return null;
}

// unpinMcpAppCard(card, el)
//
// A newer app took the bottom slot: drop this card's bottom pin and put it
// back at its chronological place in the chat, where its view keeps running. An
// on-the-fly card keeps its path and name so a later `create_mcp_app` update
// still finds it.
function unpinMcpAppCard(card, el) {
  if (card.dataset) delete card.dataset.mcpAppCard;
  restoreSubagentCardToSlot(card, el);
}

// recordMcpAppSlot(card)
//
// Remember where a card sits in the conversation before it moves to the bottom:
// the row above it, and the row below it for a card with nothing above it yet.
function recordMcpAppSlot(card) {
  ensureSubagentSlotMarker(card);
  const next = card.nextElementSibling;
  const isRow = next && !isRunningSubagentCard(next) && !isMcpAppCard(next) && !isOverlayCard(next) && !isLiveAssistantRow(next);
  card._slotNext = isRow ? next : null;
}

// isOlderThanPinnedApp(refs, card) -> bool
//
// Whether `card` sits above the chat slot of the app holding the bottom, so it
// is the older of the two. An app pinned from a slot that is gone counts as
// older than anything.
function isOlderThanPinnedApp(refs, card) {
  const el = refs && refs.transcript && refs.transcript.current;
  if (!el) return false;
  const children = Array.from(el.children);
  const pinned = children.find((child) => child !== card && isMcpAppCard(child));
  if (!pinned || !pinned._slotRecorded) return false;
  const index = children.indexOf(card);
  const prevIndex = pinned._slotPrev ? children.indexOf(pinned._slotPrev) : -1;
  if (prevIndex >= 0) return index <= prevIndex;
  const nextIndex = pinned._slotNext ? children.indexOf(pinned._slotNext) : -1;
  return nextIndex >= 0 && index < nextIndex;
}

// pinLatestAppAfterOlderRows(refs)
//
// Settle the bottom slot after a pass painted older rows above an anchor. An app
// already holding it is newer than anything such a pass paints. Otherwise the
// slot goes to the newest created app on screen, which is the last in chat order.
function pinLatestAppAfterOlderRows(refs) {
  const el = refs.transcript.current;
  if (!el) return;
  let latest = null;
  for (const child of el.children) {
    if (isMcpAppCard(child)) return;
    if (child.dataset && child.dataset.mcpAppPath && !isInlineMcpApp(child)) latest = child;
  }
  if (latest) pinMcpAppCardToBottom(refs, latest);
}

// pinMcpAppCardToBottom(refs, card)
//
// Mark `card` as an interactive MCP App card and give it the bottom-pinned slot
// (after regular transcript rows, before any overlay card). MCP Apps take turns:
// only the latest stays at the bottom, and every other one goes back to the slot
// it was pinned from. If `card` is already in that slot, no DOM mutation occurs.
function pinMcpAppCardToBottom(refs, card) {
  if (!card) return;
  const el = refs && refs.transcript && refs.transcript.current;
  if (isInlineMcpApp(card)) {
    // An inline app keeps its place in the chat; it never takes the bottom slot.
    if (card.classList) card.classList.add('tool-card--mcp-app');
    if (isMcpAppCard(card) && el) unpinMcpAppCard(card, el);
    return;
  }
  if (el && card.parentNode === el && !isMcpAppCard(card)) recordMcpAppSlot(card);
  if (card.dataset) card.dataset.mcpAppCard = '1';
  if (card.classList) card.classList.add('tool-card--mcp-app');
  if (!el || card.parentNode !== el) return;
  // Older rows still to come are inserted above this anchor, so it can't leave
  // for the bottom with the card.
  if (refs._insertAnchor === card) refs._insertAnchor = card.nextElementSibling || null;
  for (const child of Array.from(el.children)) {
    if (child !== card && isMcpAppCard(child)) unpinMcpAppCard(child, el);
  }
  let needsMove = false;
  let seenCard = false;
  for (const child of el.children) {
    if (child === card) { seenCard = true; continue; }
    if (seenCard && !isOverlayCard(child)) { needsMove = true; break; }
  }
  if (needsMove) {
    moveTranscriptNode(el, card, firstOverlayCard(el));
    afterTranscriptAppend(refs, false);
  }
}

// isInlineMcpApp(card) -> bool
function isInlineMcpApp(card) {
  return !!(card && card.dataset && card.dataset.mcpAppInline === '1');
}

// setMcpAppInline(refs, card, on)
//
// Show an MCP App card transparent and inline (docs/features/mcp-apps.md): no
// tool head, frame border or title strip, and it stays at its place in the chat
// instead of the bottom slot. Turning it off makes it the pinned app again.
function setMcpAppInline(refs, card, on) {
  if (!card || !card.dataset || isInlineMcpApp(card) === !!on) return;
  if (on) card.dataset.mcpAppInline = '1';
  else delete card.dataset.mcpAppInline;
  card.classList.toggle('tool-card--mcp-app-inline', !!on);
  if (on) {
    if (isMcpAppCard(card)) unpinMcpAppCard(card, refs.transcript.current);
  } else if (card.classList.contains('tool-card--mcp-app') && !isOlderThanPinnedApp(refs, card)) {
    pinMcpAppCardToBottom(refs, card);
  }
}

// isMessageRowNode(el) -> bool
//
// A transcript row the reconciler may match, move, or remove. Header cards
// are excluded even though the system-prompt row is a `.chat-msg` bubble: it
// is a card with a fixed slot above the conversation, not a message from
// state.messages. Without the exclusion the reconciler saw it as an unkeyed
// row — culling it whenever it did not happen to be first (see
// reconcileTranscriptRows) and parking its row cursor on it, so real messages
// were inserted ABOVE the header block.
function isMessageRowNode(el) {
  if (!el || el.nodeType !== 1 || isOverlayCard(el) || isHeaderCardNode(el)) return false;
  return hasClass(el, 'chat-msg') || hasClass(el, 'tool-card');
}

// chatTranscriptKey(state) -> string
//
// The identity of the transcript currently mounted. A pass that sees a
// different key is looking at a different chat, so it must not reconcile
// against the rows of the chat the user just left.
function chatTranscriptKey(state) {
  const p = (state && state.props) || {};
  return (p.projectDir || '') + '::' + (p.chatId || '');
}

// transcriptRowKey(m) -> string | null
//
// Stable identity for one transcript row across passes:
//   - a row with a `clientId` is identified by it, saved or not (see
//     docs/features/chat-client-row-ids.md);
//   - a legacy persisted row is identified by its `seq`; the message store is
//     append-only, so a given seq's content never changes and reusing the
//     node is always correct;
//   - a tool row pairs its call id with its phase, because a call and its
//     result are two messages but two distinct rows;
//   - anything else — an optimistic user bubble, a live assistant row —
//     falls back to object identity, which survives the reconcile merge
//     because mergeServerRows keeps untouched rows by reference.
export function transcriptRowKey(m) {
  if (!m || typeof m !== 'object') return null;
  // A row with a clientId keeps ONE key from the moment it is drawn unsaved
  // to after its saved copy (same id, now with a seq) replaces it — so the
  // reconciler reuses the node instead of dropping and rebuilding it.
  if (typeof m.clientId === 'string' && m.clientId) return 'cid:' + m.clientId;
  if (typeof m.seq === 'number' && Number.isFinite(m.seq)) return 'seq:' + m.seq;
  if (m.role === 'tool' && m.toolCallId) return 'tool:' + m.toolCallId + ':' + (m.phase || '');
  let key = _rowKeys.get(m);
  if (!key) {
    key = 'obj:' + (++_rowKeyCounter);
    _rowKeys.set(m, key);
  }
  return key;
}

// findKeyedRow(el, key) -> Element | null
//
// The message row already mounted under `key`, or null. Used by the cheap
// append path to avoid drawing a row whose node is already on screen (see
// syncTranscriptAppend): the reconciler does the same lookup, but that path
// is only reached when the merge moved the prefix.
function findKeyedRow(el, key) {
  if (!el || !key) return null;
  for (const child of el.children) {
    if (isMessageRowNode(child) && child._rowKey === key) return child;
  }
  return null;
}

// hasMessageRows(el) -> bool
function hasMessageRows(el) {
  if (!el) return false;
  for (const child of el.children) if (isMessageRowNode(child)) return true;
  return false;
}

// reconcileTranscriptRows(state, refs, order) -> { reused, created, removed }
//
// Bring the transcript's message rows in line with `order` — the indices
// of the renderable messages, in display order — without re-creating a
// row that is already on screen under the same key. Header cards and
// overlay cards are left exactly where they are; only message rows take
// part.
//
// The walk keeps a `cursor` at the position the next row must occupy.
// A reused row that is already exactly at the cursor is left untouched —
// which is what makes the common case (nothing changed) a genuine no-op,
// with no insert, no removal and therefore no replayed animation.
export function reconcileTranscriptRows(state, refs, order) {
  const el = refs.transcript.current;
  const stats = { reused: 0, created: 0, removed: 0 };
  if (!el) return stats;

  // Index the rows already on screen by key. A duplicate key is a leftover
  // from an earlier overlapping pass: the first is kept, the rest go.
  const existing = new Map();
  for (const child of Array.from(el.children)) {
    if (!isMessageRowNode(child)) continue;
    const key = child._rowKey;
    if (!key) continue;
    if (!existing.has(key)) existing.set(key, child);
    else { child.remove(); stats.removed++; }
  }

  // The row block sits between the header cards and the bottom-pinned cards
  // (running subagent cards + MCP App cards + overlay cards), so an insert
  // with no cursor yet belongs just before the first bottom-pinned card (or
  // an unkeyed live assistant row).
  let cursor = null;
  for (const child of el.children) {
    if (isMessageRowNode(child) && !isRunningSubagentCard(child) && !isMcpAppCard(child) && !isLiveAssistantRow(child)) { cursor = child; break; }
    if (isLiveAssistantRow(child) || isRunningSubagentCard(child) || isMcpAppCard(child) || isOverlayCard(child)) { cursor = child; break; }
  }

  // Every node this pass put in position. A tool call and its result are two
  // messages but ONE card: the card takes the call's slot, and the result row
  // that follows must not move it again.
  const placed = new Set();
  const pinnedRunningSubagents = [];
  const pinnedMcpCards = [];
  for (let i = 0; i < order.length; i++) {
    const m = state.messages[order[i]];
    const key = transcriptRowKey(m);
    if (!key) continue;

    let node = null;
    if (m.role === 'tool' && m.toolCallId) {
      // Tool rows resolve through their card, not their row key: the card is
      // shared by the call and the result, and a card the live stream drew
      // carries no row key at all. Keying it by row made the reconciler miss
      // it (and build or cull the wrong node).
      node = findToolCard(refs, m.toolCallId);
      const needsResult = m.phase === 'result' && (!node || !hasClass(node, 'tool-card--result'));
      if (!node || needsResult) {
        // Builds a new card, or turns a waiting call card into its result
        // in place. A result's content never changes, so a card that already
        // shows one is left untouched.
        const had = !!node;
        const wasMcpApp = had && isMcpAppCard(node);
        renderMessageRow(state, refs, m);
        node = findToolCard(refs, m.toolCallId);
        if (node && !had) stats.created++;
        if (node && m.phase === 'result') {
          const runIdx = pinnedRunningSubagents.indexOf(node);
          if (runIdx >= 0) {
            pinnedRunningSubagents.splice(runIdx, 1);
            placed.delete(node);
          }
        }
        if (node && !wasMcpApp && isMcpAppCard(node) && !pinnedMcpCards.includes(node)) {
          pinnedMcpCards.push(node);
        }
      } else {
        stats.reused++;
      }
      if (node && (node.parentNode !== el || !isMessageRowNode(node))) node = null;
    } else {
      node = existing.get(key) || null;
      if (node) {
        stats.reused++;
        fillRowMeta(node, m, state);
      } else {
        // Build the row. Every builder inserts through transcriptInsert,
        // which records the node it placed. (This used to diff the child
        // list for an UNKEYED new node — but renderMessageRow stamps the
        // key itself, so the node was never found and never moved: it
        // stayed at the bottom, below rows that follow it.)
        renderMessageRow(state, refs, m);
        const built = refs._lastInsertedRow;
        if (built && built.parentNode === el && isMessageRowNode(built)) node = built;
        if (node) stats.created++;
      }
    }
    // Nothing to place (a row the builders render as nothing), or a card
    // already placed by an earlier row this pass: leave the cursor alone.
    if (!node || placed.has(node)) continue;
    placed.add(node);
    // A tool card keeps the key stamped by whichever row built it; findKeyedRow
    // (the cheap append path) only needs it to recognise the card as keyed.
    if (!node._rowKey || !hasClass(node, 'tool-card')) node._rowKey = key;

    // Running subagent cards stay pinned at the bottom while in flight; once
    // their result row arrives in `order`, they fall through and take their
    // call's chronological slot (or the slot marker left when they started).
    if (isRunningSubagentCard(node)) {
      const hasResultInOrder = m.phase !== 'result' && m.toolCallId && order.some((idx) => {
        const rm = state.messages[idx];
        return rm && rm.role === 'tool' && rm.phase === 'result' && rm.toolCallId === m.toolCallId;
      });
      if (!hasResultInOrder) {
        pinnedRunningSubagents.push(node);
        continue;
      }
    }

    // Interactive MCP App cards belong in the bottom-pinned slot below all
    // regular transcript rows, not at their mid-transcript call slot.
    if (isMcpAppCard(node)) {
      pinnedMcpCards.push(node);
      continue;
    }

    if (node === cursor) {
      cursor = node.nextElementSibling;
      continue;
    }
    moveTranscriptNode(el, node, cursor);
    cursor = node.nextElementSibling;
  }

  // Keep any unkeyed live assistant row (a follower's streaming bubble that
  // is not in state.messages yet) right after the persisted conversation rows
  // and ahead of the bottom-pinned cards, instead of culling it mid-stream.
  for (const child of Array.from(el.children)) {
    if (!isMessageRowNode(child) || placed.has(child) || !isLiveAssistantRow(child)) continue;
    placed.add(child);
    if (child === cursor) {
      cursor = child.nextElementSibling;
      continue;
    }
    moveTranscriptNode(el, child, cursor);
    cursor = child.nextElementSibling;
  }

  // Place running subagent cards after all regular transcript rows (and any
  // live assistant bubble) and before MCP App / overlay cards.
  for (let i = 0; i < pinnedRunningSubagents.length; i++) {
    const node = pinnedRunningSubagents[i];
    if (node === cursor) {
      cursor = node.nextElementSibling;
      continue;
    }
    moveTranscriptNode(el, node, cursor);
    cursor = node.nextElementSibling;
  }

  // Place bottom-pinned MCP App cards after running subagent cards and
  // before any overlay cards, without moving a card that is already in place.
  for (let i = 0; i < pinnedMcpCards.length; i++) {
    const node = pinnedMcpCards[i];
    // A newer app took the bottom slot while this pass ran and sent this
    // one back to its chat position.
    if (!isMcpAppCard(node)) continue;
    if (node === cursor) {
      cursor = node.nextElementSibling;
      continue;
    }
    moveTranscriptNode(el, node, cursor);
    cursor = node.nextElementSibling;
  }

  // Rows no message placed this pass (a deleted chat, a diverged prefix) are
  // the only nodes this pass removes.
  // A live generated image has no key; it stays until clearLiveImages() runs
  // at the end of the turn, when the saved row carries the same picture.
  for (const child of Array.from(el.children)) {
    if (!isMessageRowNode(child) || placed.has(child)) continue;
    if (child.dataset && child.dataset.liveImage === '1') continue;
    child.remove();
    stats.removed++;
  }
  return stats;
}

// ---- Header cards ---------------------------------------------------
//
// The four cards above the messages (system prompt, tools, agent files,
// skills) render from a handful of inputs that usually do not change
// between passes. Each card records the signature it was built from and
// is rebuilt only when that signature moves — otherwise the mounted node
// is left alone, so it cannot be destroyed and re-animated either.

function stableJson(value) {
  try { return JSON.stringify(value == null ? null : value); } catch { return ''; }
}

function headerSignatures(state, empty) {
  const t = state.tools || { catalog: [], filter: null };
  const af = state.agentFiles || {};
  const sk = state.skills || {};
  return {
    // The setup widget is a creation-time control: an empty chat shows it,
    // a chat with messages never does.
    setup: empty ? String((state.chat && state.chat.promptSize) || 'average') : 'hidden',
    sys: String((state.systemPrompt && state.systemPrompt.text) || ''),
    tools: stableJson([
      !!t.loading,
      (t.catalog || []).map((tool) => (tool && tool.name) || ''),
      t.filter == null ? null : t.filter,
      state.toolAuth || null,
      state.mcpAuth || null,
      state._mcpStartBusyServerId || null,
      (state.mcpServers || []).map((s) => (s && s.id) + ':' + (s && s.status)),
      Array.from(state.usedTools || [])
    ]),
    agentFiles: stableJson([af.files || [], af.disabled || [], !!af.enabled, !!af.explicit, !!af.projectLocked]),
    skills: stableJson([
      (sk.items || []).map((s) => [s && s.id, !!s.disabled, !!s.chatDisabled]),
      !!sk.enabled,
      !!sk.projectLocked
    ])
  };
}

// ensureEmptyState(refs, want)
//
// The "Start the conversation" block belongs to an empty chat only. It is
// kept across passes instead of being rebuilt, so its contents do not
// re-animate while the chat is still empty.
function ensureEmptyState(refs, want) {
  const el = refs.transcript.current;
  if (!el) return;
  const existing = el.querySelector ? el.querySelector('.chat-view__empty') : null;
  if (want) {
    if (existing && existing.parentNode === el) {
      placeHeaderCard(el, existing, HEADER_CARD_ORDER.empty);
      return;
    }
    if (existing) existing.remove();
    placeHeaderCard(el, buildEmptyState(), HEADER_CARD_ORDER.empty);
  } else if (existing && existing.parentNode === el) {
    existing.remove();
  }
}

// syncHeaderCards(state, refs, empty)
//
// Mount or refresh the header cards, in the order the transcript expects:
// [setup] [system prompt] [tools] [agent files] [skills]. A card whose
// signature and mounted node are both unchanged is skipped entirely.
function syncHeaderCards(state, refs, empty) {
  const el = refs.transcript.current;
  if (!el) return;
  const sigs = headerSignatures(state, empty);
  const prev = refs._cardSigs || (refs._cardSigs = {});

  const mounted = (selector) => !!(el.querySelector && el.querySelector(selector));

  // Setup control — removed outright once the chat has any message, which
  // is the transcript-cleaning contract documented on updateSetupVisibility.
  if (sigs.setup === 'hidden') {
    const host = refs.setupCard.current;
    if (host && host.parentNode) host.remove();
    refs.setupCard.current = null;
    prev.setup = '';
  } else if (prev.setup !== sigs.setup || !refs.setupCard.current || !refs.setupCard.current.parentNode) {
    if (refs.setupCard.current && refs.setupCard.current.parentNode) refs.setupCard.current.remove();
    const card = buildSetupCardForMount(refs, state);
    // The setup control owns slot 0 of the header block, where buildToolCard
    // expects to find it (it queries `.chat-view__setup`).
    placeHeaderCard(el, card, HEADER_CARD_ORDER.setup);
    refs.setupCard.current = card;
    prev.setup = sigs.setup;
  }

  if (prev.sys !== sigs.sys || !mounted('[data-sys-prompt="1"]')) {
    renderSystemPromptMessage(refs, state.systemPrompt);
    prev.sys = sigs.sys;
  }
  if (prev.tools !== sigs.tools || !mounted('[data-tools-card="1"]')) {
    mountToolsCard(refs, state);
    prev.tools = sigs.tools;
  }
  if (prev.agentFiles !== sigs.agentFiles || !mounted('[data-agent-files-card="1"]')) {
    mountAgentFilesCard(refs, state);
    prev.agentFiles = sigs.agentFiles;
  }
  if (prev.skills !== sigs.skills || !mounted('[data-skills-card="1"]')) {
    mountSkillsCard(refs, state);
    prev.skills = sigs.skills;
  }
  // Header cards keep their fixed order no matter which mounters ran this
  // pass, or which card one of them found or missed as an anchor. Only a card
  // already out of place is moved, so a settled pass performs no mutation.
  orderHeaderCards(refs);
  ensureEmptyState(refs, empty);
}

// refreshHeaderCards(state, refs)
//
// Re-sync only the header cards, leaving every message row alone. The chat
// load paints the transcript as soon as the chat record and its messages
// arrive, then calls this once the slower header inputs (system prompt,
// MCP servers, authorization, agent files, skills) land. Falls back to a
// full render when this chat's transcript has not been drawn yet.
export function refreshHeaderCards(state, refs) {
  const el = refs.transcript.current;
  if (!el) return;
  // When Preact's virtualized TranscriptView owns the transcript, never fall
  // back to the legacy imperative renderTranscript (which clears el and wipes
  // out the virtual spacer).
  if (!refs.liveTailStore && refs._transcriptKey !== chatTranscriptKey(state)) {
    renderTranscript(state, refs);
    return;
  }
  syncHeaderCards(state, refs, !state.messages.length);
  reanchorOverlayCards(refs);
}

// reconcileTranscript(state, refs)
//
// Incremental pass for a tail sync: the rows already on screen are reused by
// key and only genuinely new rows are built. This is a thin wrapper over
// reconcileTranscriptRows — the same pass renderTranscript falls through to —
// minus everything a rebuild needs and this path cannot: no expanded-state
// snapshot (nothing is destroyed, so nothing has to be restored), no
// header-card rebuild (the inputs cannot have changed when only the message
// tail grew), and no chat-identity check (the caller is the same-chat tail
// sync).
//
// The point is cost: renderTranscript re-walked every tool card twice
// (snapshotExpandedState + restoreExpandedState) and re-validated all four
// header-card signatures on every tail sync that moved the prefix. On resume
// with a running chat that path ran on the first frame back, which is what
// made the return feel slow. Here the cost is one keyed walk of the rows.
//
// Two cases still need the full render, because the incremental pass cannot
// paint them correctly:
//   - no message rows yet: reconcileTranscriptRows would build the entire
//     transcript synchronously instead of renderTranscript's latest-first tail
//     paint, back to the original blocking-open cost;
//   - a chunked pass is mid-backfill: it is placing rows above its anchor and
//     owns the scroll; a concurrent reconcile would fight it (and render only
//     the tail that renderTranscript's chunked branch would have covered).
export function reconcileTranscript(state, refs) {
  if (refs.liveTailStore) return state._reconcileTranscript?.();
  const el = refs.transcript.current;
  if (!el) return;
  syncAgentNetwork(state);
  if (refs._pendingTranscriptChunk || !hasMessageRows(el)) {
    renderTranscript(state, refs);
    return;
  }
  const order = [];
  for (let i = 0; i < state.messages.length; i++) {
    if (isRenderableMessage(state.messages[i])) order.push(i);
  }
  const stats = reconcileTranscriptRows(state, refs, order);
  reanchorOverlayCards(refs);
  // Follow new content exactly like the append path does: only a pass that
  // actually built or removed a row moves the scroll (and counts toward the
  // jump-to-bottom badge), so a no-op tick leaves the reading position alone.
  if (stats.created > 0 || stats.removed > 0) afterTranscriptAppend(refs, true);
  updateUsageSummary(state, null, refs);
}

export function renderTranscript(state, refs) {
if (refs.liveTailStore) return state._renderTranscript?.();
if (!refs.transcript.current) return;
// The agent network dock reads the same rows (agentNetworkState.js).
syncAgentNetwork(state);
// Preserve expand/collapse across the rebuild below: appending an
// element re-runs renderTranscript from disk, which would otherwise
// collapse every tool/result card the user had opened.
const expanded = snapshotExpandedState(refs.transcript.current);
// Cancel any in-flight chunked render before rebuilding — a stream
// reconcile can call renderTranscript while the previous chunked
// pass is still mid-flight, and without this the two would append
// the same rows twice.
resetTranscriptRender(refs);
// A pass for a DIFFERENT chat must not reconcile against the rows of the
// chat the user just left (same seqs would key onto the wrong rows), and
// it must drop the per-chat group-expansion memory so the new chat's tree
// starts collapsed. Everything else about the old transcript goes too:
// the mounted header-card signatures are keyed to the old chat's data.
const key = chatTranscriptKey(state);
if (refs._transcriptKey !== key) {
  refs._transcriptKey = key;
  refs._cardSigs = {};
  refs._toolTreeCollapsed = null;
  clearTranscriptRows(refs.transcript.current);
  refs._anonToolCalls = [];
  refs.setupCard.current = null;
  // Drop the tool-card index with the rows it indexed. It is keyed by the
  // transcript element and `findToolCard` prunes detached entries on read, so
  // a stale entry is never returned either way — this just frees the entries
  // and saves the prunes on a chat switch.
  const staleIndex = cardIndexFor(refs);
  if (staleIndex) staleIndex.cards.clear();
}
// Pending ask_user / authorization overlay cards are NOT part of
// state.messages (they're mounted from the pending-auth queue / SSE
// events), so a pass must carry them across rather than wipe an
// unanswered question the user is looking at. The reconciler never
// matches, moves, or removes them; reanchorOverlayCards puts them back
// at the bottom once the pass finishes.
const empty = !state.messages.length;
// Header cards first, in transcript order. Each is rebuilt only when the
// inputs it renders from actually changed — an unchanged card keeps the
// node it already has, so it is never destroyed and re-animated.
syncHeaderCards(state, refs, empty);
// Move the standing overlay cards below the header cards before any
// message row is placed. Without this they would sit above the headers,
// and findTranscriptContentStart (used by the pagination prepend) would
// treat the leading overlay card as the first message row and insert
// older history above the headers.
reanchorOverlayCards(refs);
// Rows are reused, not rebuilt. Long transcripts are the one case that
// cannot be a single pass: their rows are created progressively so the
// first screen paints immediately instead of blocking on a full
// DOM+markdown build. Everything already on screen is still reused — the
// chunked pass only creates the rows it has not reached yet.
if (state.messages.length >= TRANSCRIPT_CHUNK_THRESHOLD && !hasMessageRows(refs.transcript.current)) {
renderTranscriptChunked(state, refs, expanded);
return;
}
const order = [];
for (let i = 0; i < state.messages.length; i++) {
if (isRenderableMessage(state.messages[i])) order.push(i);
}
reconcileTranscriptRows(state, refs, order);
restoreExpandedState(expanded, refs.transcript.current);
reanchorOverlayCards(refs);
// An empty chat creates no rows, so nothing here has changed the viewport:
// leave the scroll position alone rather than re-pinning it on an idle
// reconcile tick.
if (order.length) scrollTranscriptToBottomImpl(refs);
updateUsageSummary(state, null, refs);
}




// findTranscriptContentStart(el) -> Element | null
//
// Locate the first non-header node in the transcript, i.e. the first
// chat/tool row the header cards (system prompt, tools, agent files,
// skills, setup, empty state) sit above. Older paginated rows must be
// inserted BEFORE this node so they land between the header cards and
// the currently-loaded messages.
function findTranscriptContentStart(el) {
if (!el) return null;
for (let i = 0; i < el.children.length; i++) {
const child = el.children[i];
// Shared classification (see headerCards.js) rather than a second list of
// classes and data attributes that could drift from the mounters'.
if (isHeaderCardNode(child)) continue;
return child;
}
return null;
}
// prependOlderTranscript(state, refs, messages) -> boolean
//
// Insert a page of older messages ABOVE the currently-loaded rows, in
// chronological order, preserving the user's reading position. Used by
// the scroll-up pagination loader. `messages` runs oldest -> newest
// (as the server window returns it). Returns true when any row was
// inserted.
export function prependOlderTranscript(state, refs, messages) {
  if (refs && refs.liveTailStore) return Array.isArray(messages) && messages.length > 0;
const el = refs.transcript.current;
if (!el || !Array.isArray(messages) || !messages.length) return false;
const contentStart = findTranscriptContentStart(el);
if (!contentStart) return false;
const prevScrollHeight = el.scrollHeight;
const prevScrollTop = el.scrollTop;
// Insert before the fixed content-start anchor so the rows land in the
// order they arrive (oldest first). Suppress per-row scroll pinning so
// the loading pass owns the scroll position and no jump-button flutter
// fires while the page fills in above the viewport.
refs._insertAnchor = contentStart;
refs._suspendScrollPin = true;
const beforeCount = el.childElementCount;
try {
for (const m of messages) renderMessageRow(state, refs, m);
} finally {
// A throw inside a row renderer must not leave scroll pinning disabled
// for the rest of the session, nor strand the prepend anchor.
refs._suspendScrollPin = false;
refs._insertAnchor = null;
}
if (el.childElementCount === beforeCount) return false;
pinLatestAppAfterOlderRows(refs);
// Preserve the viewport anchor: the inserted content raised the total
// height above the viewport, so bump scrollTop by exactly the delta to
// keep the rows the user was reading in place.
el.scrollTop = prevScrollTop + (el.scrollHeight - prevScrollHeight);
refs._lastScrollTop = el.scrollTop;
updateUsageSummary(state, null, refs);
return true;
}
// buildSetupCardForMount(refs, state)
//
// Build the prompt-size selector and wire its onChange to the meta
// module's setPromptSize.
function buildSetupCardForMount(refs, state) {
const sel = buildSetupCard();
sel._onChange = (v) => setPromptSize(v, state, refs);
return sel;
}

// buildEmptyState()
function buildEmptyState() {
  const empty = document.createElement('div');
  empty.className = 'chat-view__empty';
  const icon = document.createElement('span');
  icon.className = 'chat-view__empty-icon';
  icon.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M4 4h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-9.586a1.5 1.5 0 0 0-1.06.44l-2.122 2.12A.5.5 0 0 1 6.4 20.146V18H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm3 5a1 1 0 0 0 0 2h10a1 1 0 1 0 0-2H7Zm0 4a1 1 0 1 0 0 2h7a1 1 0 1 0 0-2H7Z"/></svg>';
  const title = document.createElement('p');
  title.className = 'chat-view__empty-title';
  title.textContent = 'Start the conversation';
  const text = document.createElement('p');
  text.className = 'chat-view__empty-text';
  text.textContent = "Type a message below. The model streams its reply in real time; everything you send is saved to this chat's transcript on disk.";
  empty.appendChild(icon); empty.appendChild(title); empty.appendChild(text);
  return empty;
}

// scrollTranscriptToBottomImpl — local copy used only by
// renderTranscript. Same semantics as the scroll.js helper, kept
// inline so renderTranscript doesn't need to import the whole
// module.
//
// Unlike a hard `scrollTop = scrollHeight` on every rebuild, only pin
// when the user was already pinned to the bottom (or near it) BEFORE
// the rebuild. A full render can be triggered mid-view by recovery /
// reconcile — force-pinning then yanks the user to the bottom and
// discards their reading position. `pinnedToBottom` defaults to true,
// so the initial load still pins.
function scrollTranscriptToBottomImpl(refs) {
  const el = refs.transcript.current;
  if (!el) return;
  const wasPinned = refs.pinnedToBottom.current;
  // The rebuild has already reflowed the transcript; judge "near
  // bottom" before we are allowed to pin, using the pre-rebuild state.
  // After a full innerHTML='' the scrollHeight is reset, so compare
  // against the saved decision from before clear instead of using the
  // new scroll geometry, which no longer reflects where the user was.
  if (!wasPinned) {
    // User had scrolled up — preserve their position. The innerHTML
    // wipe already reset scrollTop to 0; leave it and let the pin/
    // jump button reflect reality (don't fabricate a scroll change).
    refs.pendingCount.current = 0;
    updateJumpButton(refs);
    return;
  }
  el.scrollTop = el.scrollHeight;
  refs._lastScrollTop = el.scrollTop;
  refs.pendingCount.current = 0;
  updateJumpButton(refs);
  // Re-pin once layout settles: markdown code blocks and reflowing tool
  // cards can grow a frame after this synchronous pin, which would
  // otherwise strand the newest row a few pixels below the fold.
  pinTranscriptAfterSettle(refs);
}

// finalizeLiveMessage(message, refs)
//
// Promote the live row to a final state. Renders the assembled
// content as markdown and removes the data-live marker so the
// next deltas create a fresh live row.
export function finalizeLiveMessage(message, refs) {
  if (refs && refs.liveTailStore) {
    refs.liveTailStore.clearSegment();
    return;
  }
  if (!refs.transcript.current) return;
  const liveRow = refs.transcript.current.querySelector('[data-live="1"]');
  if (liveRow) {
    delete liveRow.dataset.live;
    liveRow.removeAttribute('aria-live');
    // Key the bubble by the saved row's id so the next sync reuses it.
    if (message && typeof message.clientId === 'string' && message.clientId) {
      liveRow._rowKey = 'cid:' + message.clientId;
    }
    if (liveRow._body && message && typeof message.content === 'string') {
      // Render the assembled assistant turn as markdown. Non-assistant
      // roles (and the rare "stream interrupted" sentinel) stay as
      // plain text so we never inject HTML into error placeholders.
      const isAssistant = liveRow.classList.contains('chat-msg--assistant');
      if (isAssistant) {
        renderAssistantBody(liveRow._body, message.content, message.reasoning || liveRow._reasoning || '', true);
      } else {
        liveRow._body.textContent = message.content;
      }
    }
  }
}
