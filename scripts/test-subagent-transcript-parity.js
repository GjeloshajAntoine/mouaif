'use strict';

// Regression test: the nested subagent transcript must render as chat rows.
//
// renderSubagentChat() rebuilt the delegated conversation with its own row
// markup: no `.chat-msg__head`, no timestamp element, a bare "assistant" role
// label, and the system turn dumped as `JSON.stringify(content)` because a
// nested system message carries an array of typed content parts instead of the
// string a top-level message carries. Paired with
// `.tool-card__subagent-msg { align-self: stretch }` and the accent-soft user
// bubble overrides in tool-cards.css, the expanded subagent card read as a
// different component than the transcript it lives in.
//
// transcript.js is loaded the way the other transcript tests load it: the
// import block is stripped and the body is executed in a VM whose globals
// auto-provide the module's helpers. The assertions are about the rows the
// renderer produces, not about source shape.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// ---- DOM stub --------------------------------------------------------

function classListOf(node) {
  return String(node.className || '').split(/\s+/).filter(Boolean);
}

function matchesSimple(node, sel) {
  if (sel.startsWith('[')) {
    const m = sel.match(/^\[data-([\w-]+)="([^"]*)"\]$/);
    if (!m) return false;
    const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return String(node.dataset[key] == null ? '' : node.dataset[key]) === m[2];
  }
  // A bare selector is a tag name; the renderer only needs `summary`/`details`.
  if (!sel.includes('.')) return node.tagName === sel.toUpperCase();
  const wanted = sel.split('.').filter(Boolean);
  if (!wanted.length) return false;
  const have = classListOf(node);
  return wanted.every((c) => have.includes(c));
}

function matches(node, sel) {
  const parts = String(sel).trim().split(/\s+/);
  if (!matchesSimple(node, parts[parts.length - 1])) return false;
  let node2 = node.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    let found = false;
    while (node2) {
      if (matchesSimple(node2, parts[i])) { found = true; node2 = node2.parentNode; break; }
      node2 = node2.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

function descendants(node, out) {
  out = out || [];
  for (const child of node.children) { out.push(child); descendants(child, out); }
  return out;
}

function createElement(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    children: [],
    parentNode: null,
    className: '',
    hidden: false,
    title: '',
    dataset: {},
    style: {},
    childElementCount: 0,
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 400,
    // `textContent` has to read back what was appended, because the streaming
    // paths build their text from child text nodes rather than assigning one
    // string. An own `_text` holds the directly-assigned value; child text
    // nodes contribute theirs, which is what a real element does.
    get textContent() {
      if (node._text) return node._text;
      let out = '';
      for (const child of node.children) {
        if (child.nodeType === 3) out += child._text || '';
        else if (child._text) out += child._text;
      }
      return out || '';
    },
    set textContent(value) {
      node._text = String(value == null ? '' : value);
      for (const child of node.children) child.parentNode = null;
      node.children = [];
      node.childElementCount = 0;
    },
    get classList() {
      const list = classListOf(node);
      return {
        add(c) { if (!list.includes(c)) list.push(c); node.className = list.join(' '); },
        remove(c) { const i = list.indexOf(c); if (i >= 0) list.splice(i, 1); node.className = list.join(' '); },
        contains(c) { return list.includes(c); },
        toggle(c) { if (list.includes(c)) list.splice(list.indexOf(c), 1); else list.push(c); node.className = list.join(' '); }
      };
    },
    appendChild(child) {
    child.parentNode = node;
    node.children.push(child);
    node.childElementCount = node.children.length;
    // Appending to an element that carried a directly-assigned string
    // replaces that string's content, matching the real DOM (where the
    // assignment is just text nodes).
    if (node._text) node._text = '';
    return child;
    },
    insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = node;
      const at = node.children.indexOf(ref);
      if (at === -1) node.children.push(child);
      else node.children.splice(at, 0, child);
      node.childElementCount = node.children.length;
      return child;
    },
    removeChild(child) {
      const i = node.children.indexOf(child);
      if (i >= 0) node.children.splice(i, 1);
      child.parentNode = null;
      node.childElementCount = node.children.length;
      return child;
    },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    querySelector(sel) { return descendants(node).find((n) => matches(n, sel)) || null; },
    querySelectorAll(sel) { return descendants(node).filter((n) => matches(n, sel)); },
    closest(sel) { let n = node; while (n) { if (matches(n, sel)) return n; n = n.parentNode; } return null; },
    attrs: {},
    listeners: {},
    setAttribute(k, v) { node.attrs[k] = String(v); },
    getAttribute(k) { return k in node.attrs ? node.attrs[k] : null; },
    addEventListener(type, fn) { (node.listeners[type] = node.listeners[type] || []).push(fn); },
    removeEventListener() {},
    // Test helper: fire a click whose target is this node, bubbling up.
    click() {
      const ev = { type: 'click', target: node, stopPropagation() { ev.stopped = true; } };
      for (let n = node; n && !ev.stopped; n = n.parentNode) {
        for (const fn of (n.listeners && n.listeners.click) || []) fn(ev);
      }
    }
  };
  // `body.innerHTML = ''` is the chat renderer's "clear this host" idiom;
  // the stub has to drop children for it or re-renders stack copies.
  let html = '';
  Object.defineProperty(node, 'innerHTML', {
    get() { return html; },
    set(value) {
      html = value == null ? '' : String(value);
      for (const child of node.children) child.parentNode = null;
      node.children = [];
      node.childElementCount = 0;
    }
  });
  return node;
}

function installDom() {
  return {
    document: {
      createElement,
      // The streaming paths append deltas as text nodes (appendTextToAnswer),
      // so the stub has to provide them and fold their text into the host's
      // textContent the way the real element does.
      createTextNode: (text) => {
        const n = createElement('#text');
        n.nodeType = 3;
        n._text = String(text == null ? '' : text);
        n.textContent = n._text;
        return n;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    },
    window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }
  };
}

// ---- Module loader ---------------------------------------------------

function loadTranscript(globals) {
  const source = fs.readFileSync(path.join(__dirname, '../frontend/src/components/chat/transcript.js'), 'utf8');
  const body = source
    .replace(/^import[\s\S]*?from\s+'[^']+';$/gm, '')
    .replace(/^export /gm, '');
  const base = Object.assign({
    console,
    JSON, Math, Date, Number, String, Boolean, Array, Object, Set, Map, WeakMap, Promise, Error,
    isFinite, parseFloat, parseInt, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    // The paths under test only care about the rows this module builds, so
    // the imported helpers are reduced to deterministic stand-ins:
    // `coerceToolResult` parses a JSON string body the way the real one
    // does (a nested tool result arrives as a JSON string), and
    // `formatToolArgs` / `formatResultSummary` are reduced to stable
    // strings so an assertion can compare the live and settled rows.
    renderMarkdown: (s) => String(s || ''),
    coerceToolResult: (raw) => {
      if (typeof raw !== 'string') return raw;
      try { return JSON.parse(raw); } catch { return raw; }
    },
    normalizeToolName: (n) => n,
    ...require('../frontend/src/components/chat/subagentRetry.js'),
    isSubagentTool: (name) => name === 'subagent',
    formatToolArgs: (args) => (args && typeof args === 'object' ? JSON.stringify(args) : String(args == null ? '' : args)),
    // The head's one-line budget. transcript.js imports it (from tools.js,
    // which these harnesses do not load), so the stub must provide it.
    TOOL_ARGS_PREVIEW_CHARS: 220,
    formatResultSummary: (name, r) => (r && r.lines != null ? r.lines + ' lines' : null),
    isExpectedToolFailure: () => false,
    cssEscape: (s) => String(s == null ? '' : s).replace(/["\\]/g, '\\$&'),
    afterTranscriptAppend() {},
    scrollToolBodyToBottom() {},
    updateUsageSummary() {},
    pinTranscriptAfterSettle() {},
    updateJumpButton() {},
    import_meta: undefined
  }, globals);
  const context = vm.createContext(new Proxy(base, {
    has: () => true,
    get: (target, key) => (key in target ? target[key] : () => undefined)
  }));
  vm.runInContext(body + '; this.renderSubagentChat = renderSubagentChat; this.handleSubagentStreamEvent = handleSubagentStreamEvent; this.snapshotNestedRowState = snapshotNestedRowState; this.restoreNestedRowState = restoreNestedRowState;', context);
  return context;
}

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed++; console.log('  ok   - ' + name); }
  else { failed++; console.log('  FAIL - ' + name + (detail ? '  -- ' + detail : '')); }
}

function makeCard() {
  const card = createElement('div');
  card.className = 'tool-card tool-card--call tool-card--result tool-card--subagent is-expanded';
  card.dataset.toolId = 'call_1';
  const body = createElement('div');
  body.className = 'tool-card__body';
  card.appendChild(body);
  return card;
}

function chatRows(wrap) {
  return wrap.children.filter((c) => classListOf(c).includes('chat-msg'));
}

function nestedToolRows(wrap) {
  return wrap.children.filter((c) => classListOf(c).includes('tool-card__subagent-tool'));
}

function headLabel(row) {
  const head = row.querySelector('.chat-msg__head');
  if (!head) return null;
  const role = head.querySelector('.chat-msg__role');
  const ts = head.querySelector('.chat-msg__ts');
  return { role: role && role.textContent, hasTs: !!ts, tsHidden: !!(ts && ts.hidden) };
}

function assistantText(row) {
  const answer = row.querySelector('.chat-msg__answer');
  // Final renders put markdown HTML in `innerHTML`; streaming renders put the
  // raw text in `textContent`.
  return answer ? (answer.innerHTML || answer.textContent) : null;
}

// A result payload shaped like the one src/ai-stream.js builds for a
// subagent call: system (content parts), user task, assistant turn, tool
// turn, and the final assistant answer.
function subagentResult(extra) {
  return Object.assign({
    ok: true,
    text: 'All done.',
    model: { id: 'gpt-5-codex' },
    chat: [
      { role: 'system', content: [{ type: 'text', text: 'You are a focused subagent. Answer only the delegated task.' }] },
      { role: 'user', content: 'Read src/index.js and report the port.' },
      { role: 'assistant', content: 'Checking the port.' },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: '{"ok":true,"text":"const PORT = 5732"}' },
      { role: 'assistant', content: 'All done.' }
    ]
  }, extra || {});
}

function main() {
  const mod = loadTranscript(installDom());

  // ---- 1. Every nested turn is a real chat row ----------------------
  {
    const card = makeCard();
    mod.renderSubagentChat(card, { name: 'subagent', result: subagentResult() });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    check('the nested chat mounts inside the card body', !!wrap);

    const rows = chatRows(wrap);
    check('user, assistant and system turns render as chat rows', rows.length === 4, 'rows=' + rows.length);
    check('every nested chat row carries the subagent marker class',
      chatRows(wrap).every((r) => classListOf(r).includes('tool-card__subagent-msg')),
      chatRows(wrap).map((r) => r.className).join(' | '));

    const user = rows.find((r) => classListOf(r).includes('chat-msg--user'));
    const assistant = rows.filter((r) => classListOf(r).includes('chat-msg--assistant'));
    const system = rows.find((r) => classListOf(r).includes('chat-msg--system'));

    // ---- 2. Head + role label match appendMessageToTranscript --------
    check('the user row has the shared head/role/timestamp shape',
      JSON.stringify(headLabel(user)) === JSON.stringify({ role: 'user', hasTs: true, tsHidden: true }),
      JSON.stringify(headLabel(user)));
    check('nested assistant rows carry the head and the delegated model id',
      assistant.length === 2 && assistant.every((r) => {
        const h = headLabel(r);
        return h && h.role === 'gpt-5-codex' && h.hasTs && h.tsHidden;
      }),
      assistant.map((r) => JSON.stringify(headLabel(r))).join(' | '));
    check('the assistant answer renders through the chat answer container',
      assistantText(assistant[1]) === 'All done.', String(assistantText(assistant[1])));

    // ---- 3. A system turn is a system card, not a JSON dump ----------
    const details = system && system.querySelector('.chat-msg__system-details');
    const summary = details && details.querySelector('summary');
    check('the nested system prompt renders as the system card',
    !!details && !!summary && summary.textContent === 'System prompt · 1 line',
    summary && summary.textContent);
    check('the nested system prompt starts expanded',
    !!details && details.open === true,
    details && ('open=' + details.open));
    check('the nested system text is the prompt body, not serialized parts',
    !!details && details.querySelector('.chat-msg__system-body').textContent === 'You are a focused subagent. Answer only the delegated task.',
    details && details.querySelector('.chat-msg__system-body').textContent);

    // ---- 4. Tool turns stay compact rows -----------------------------
    check('the tool turn renders as a nested tool row, not a bubble',
      nestedToolRows(wrap).length === 1 && chatRows(wrap).length === 4,
      'tools=' + nestedToolRows(wrap).length + ' chats=' + chatRows(wrap).length);
  }

  // ---- 5. No nested model id falls back to the bare role ------------
  {
    const card = makeCard();
    const result = subagentResult({ model: null });
    mod.renderSubagentChat(card, { name: 'subagent', result });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    const assistant = chatRows(wrap).filter((r) => classListOf(r).includes('chat-msg--assistant'));
    check('an unknown delegated model labels the turn "assistant"',
    assistant.length === 2 && assistant.every((r) => { const h = headLabel(r); return h && h.role === 'assistant'; }),
    assistant.map((r) => (headLabel(r) || {}).role).join(' | '));
  }

  // ---- 6. A string-content chat still renders (direct @-mention) ----
  {
    const card = makeCard();
    mod.renderSubagentChat(card, { name: 'subagent', result: { ok: true, text: 'Answer text.' } });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    const rows = chatRows(wrap);
    check('a result without a chat transcript renders its text in an assistant row',
      rows.length === 1 && classListOf(rows[0]).includes('chat-msg--assistant') && assistantText(rows[0]) === 'Answer text.',
      rows.map((r) => r.className + ':' + assistantText(r)).join(' | '));
  }

  // ---- 7. Live deltas stream into the same assistant bubble ---------
  {
    const card = makeCard();
    const transcript = createElement('div');
    transcript.className = 'chat-view__transcript';
    transcript.appendChild(card);
    const refs = { transcript: { current: transcript } };

    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: null, delta: 'Work' }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: null, delta: 'ing…' }, refs);

    const live = card.querySelector('.tool-card__subagent-live');
    const rows = live ? live.querySelectorAll('.tool-card__subagent-live-msg') : [];
    check('live text streams into a single chat bubble',
      rows.length === 1 && classListOf(rows[0]).includes('chat-msg--assistant') && classListOf(rows[0]).includes('tool-card__subagent-msg'),
      rows.map((r) => r.className).join(' | '));
    check('the bubble accumulates the deltas',
      rows.length === 1 && rows[0].querySelector('.chat-msg__answer').textContent === 'Working…',
      rows.length === 1 && rows[0].querySelector('.chat-msg__answer').textContent);
  }

  // ---- 7b. The live bubble appends rather than re-renders ------------
  //
  // The nested delta path used to re-run renderAssistantBody with the WHOLE
  // accumulated reply on every chunk — `innerHTML = ''` plus a full re-set —
  // which is O(n^2) over a long nested answer and tore the bubble down and
  // rebuilt it on every token. It now appends a text node per delta, the same
  // shape the top-level reply uses. Counting rebuilds is what distinguishes
  // the two: a rebuild replaces the answer element, so a renderer that still
  // re-rendered would have rebuilt it once per delta.
  {
    const card = makeCard();
    const transcript = createElement('div');
    transcript.className = 'chat-view__transcript';
    transcript.appendChild(card);
    const refs = { transcript: { current: transcript } };

    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: null, delta: 'a' }, refs);
    const live = card.querySelector('.tool-card__subagent-live');
    const liveRow = live && live.querySelector('.tool-card__subagent-live-msg');
    const answer = liveRow && liveRow.querySelector('.chat-msg__answer');
    check('the live bubble has a single answer element', !!answer);
    const answerBefore = answer;

    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: null, delta: 'b' }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: null, delta: 'c' }, refs);
    check('a later delta reuses the same answer element instead of rebuilding it',
      liveRow.querySelector('.chat-msg__answer') === answerBefore,
      'answer element was replaced');
    check('the deltas accumulate in order',
      liveRow.querySelector('.chat-msg__answer').textContent === 'abc',
      liveRow.querySelector('.chat-msg__answer').textContent);
  }

  // ---- 8. A nested tool row is the main card's row, not a lookalike --
  //
  // The nested name/args/summary/status classes are the ones the main card
  // head uses, so a delegated call renders at the same type scale, casing,
  // truncation budget and dot size. The old nested row had its own
  // uppercase 0.7rem label class and a 160-char arg budget.
  {
    const card = makeCard();
    // A nested chat whose tool result carries a summarisable body (the
    // real `read_file` result reports `lines`, which the main card head
    // shows as "42 lines" without the user tapping the card open).
    mod.renderSubagentChat(card, { name: 'subagent', result: subagentResult({ chat: [
      { role: 'user', content: 'Read src/index.js and report the port.' },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: '{"ok":true,"lines":42,"text":"const PORT = 5732"}' },
      { role: 'assistant', content: 'The port is 5732.' }
    ] }) });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    const toolRow = wrap.querySelector('.tool-card__subagent-tool');
    check('the nested row keeps the shared row container class', !!toolRow);
    const label = toolRow.querySelector('.tool-card__name');
    check('the nested tool label uses the main card\'s .tool-card__name',
    !!label && !toolRow.querySelector('.tool-card__subagent-tool-name'),
    label ? label.className : 'no .tool-card__name');
    const result = toolRow.querySelector('.tool-card__subagent-preview') ? toolRow : null;
    const rowPill = toolRow.querySelector('.tool-card__pill');
    check('the nested row shows the status dot the live view shows',
    !!rowPill,
    toolRow.children.map((c) => c.className).join(' | '));
    const rowSummary = toolRow.querySelector('.tool-card__result-summary');
    check('a settled nested row gets the collapsed result summary',
    !!rowSummary && rowSummary.textContent === '42 lines',
    rowSummary ? rowSummary.textContent : 'no result summary');
    const pill = toolRow.querySelector('.tool-card__pill');
    check('the summary and the dot agree the call succeeded',
    !!pill && pill.classList.contains('tool-card__pill--ok'),
    pill ? pill.className : 'no status dot');
    check('the preview is a child of the row, below the label', !!result);
  }

  // ---- 9. Live and settled render of one call are the same row ------
  //
  // The live stream wraps a call and its result into ONE row (dot flips
  // busy → ok). The persisted nested chat splits them into two messages, so
  // the settled render must pair them by call id instead of appending a
  // second, status-less row. This compares the two paths field by field.
  {
    const callArgs = { path: 'src/index.js' };
    const resultBody = '{"ok":true,"lines":42,"text":"const PORT = 5732"}';

    // Live path: tool_call then tool_result into the same card.
    const liveCard = makeCard();
    const transcript = createElement('div');
    transcript.className = 'chat-view__transcript';
    transcript.appendChild(liveCard);
    const refs = { transcript: { current: transcript } };
    const callHandled = mod.handleSubagentStreamEvent(
      { eventName: 'tool_call' },
      { parentCallId: 'call_1', id: 'c1', name: 'read_file', args: callArgs },
      refs
    );
    const resultHandled = mod.handleSubagentStreamEvent(
      { eventName: 'tool_result' },
      { parentCallId: 'call_1', id: 'c1', name: 'read_file', ok: true, result: { ok: true, lines: 42, text: 'const PORT = 5732' } },
      refs
    );
    check('the live path consumes the nested call and result', callHandled && resultHandled);
    const liveRow = liveCard.querySelector('.tool-card__subagent-tool');

    // Settled path: the same call and result as two persisted messages.
    const settledCard = makeCard();
    mod.renderSubagentChat(settledCard, {
      name: 'subagent',
      result: {
        ok: true,
        text: 'done',
        chat: [
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(callArgs) } }] },
          { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: resultBody },
          { role: 'assistant', content: 'done' }
        ]
      }
    });
    const settledWrap = settledCard.querySelector('.tool-card__subagent-chat');
    const settledRows = nestedToolRows(settledWrap);
    check('a call and its result render as ONE nested row after settle',
      settledRows.length === 1,
      'rows=' + settledRows.length);
    const settledRow = settledRows[0];

    const rowFacts = (row) => ({
      label: row.querySelector('.tool-card__name') && row.querySelector('.tool-card__name').textContent,
      args: row.querySelector('.tool-card__args') && row.querySelector('.tool-card__args').textContent,
      pill: row.querySelector('.tool-card__pill') && row.querySelector('.tool-card__pill').className,
      summary: row.querySelector('.tool-card__result-summary') && row.querySelector('.tool-card__result-summary').textContent,
      order: row.children.map((c) => c.className).join('>')
    });
    const liveFacts = rowFacts(liveRow || createElement('div'));
    const settledFacts = rowFacts(settledRow || createElement('div'));
    check('the live nested row carries the shared row markup',
    liveFacts.label === 'Read'
    && liveFacts.args === JSON.stringify(callArgs)
    && liveFacts.pill === 'tool-card__pill tool-card__pill--ok'
    && liveFacts.order.startsWith('tool-card__subagent-toggle>tool-card__name>tool-card__args>'),
    JSON.stringify(liveFacts));
    check('live and settled rows are identical (label, args, dot, summary)',
      JSON.stringify(liveFacts) === JSON.stringify(settledFacts),
      'live=' + JSON.stringify(liveFacts) + ' settled=' + JSON.stringify(settledFacts));
    check('the settled row is no longer a label-only row without a status dot',
      settledFacts.pill === 'tool-card__pill tool-card__pill--ok' && settledFacts.summary === '42 lines',
      JSON.stringify(settledFacts));
    check('an assistant turn that only asks for tools adds no empty bubble',
      chatRows(settledWrap).length === 1,
      'chat rows=' + chatRows(settledWrap).length);
  }

  // Shell exits normally carry no `error` field. Replaying a failed command
  // must not change its status or fold the output the live row exposed.
  {
    const card = makeCard();
    mod.renderSubagentChat(card, { name: 'subagent', result: subagentResult({ chat: [
      { role: 'assistant', tool_calls: [{ id: 'exit7', function: { name: 'shell', arguments: '{"cmd":"exit 7"}' } }] },
      { role: 'tool', tool_call_id: 'exit7', name: 'shell', content: '{"ok":false,"exitCode":7}' },
      { role: 'tool', tool_call_id: 'legacy', name: 'shell', content: '{"exitCode":1}' },
      { role: 'tool', tool_call_id: 'clean', name: 'shell', content: '{"exitCode":0}' },
      { role: 'tool', tool_call_id: 'rejected', name: 'other', content: '{"ok":false}' }
    ] }) });
    const rows = nestedToolRows(card.querySelector('.tool-card__subagent-chat'));
    for (const [index, id] of ['exit7', 'legacy', 'clean', 'rejected'].entries()) {
      const row = rows[index];
      const failed = id !== 'clean';
      check(`replayed ${id} has the right status and disclosure`, row.dataset.nestedToolId === id
        && row.querySelector('.tool-card__pill').textContent === (failed ? 'error' : 'ok')
        && row.classList.contains('is-open') === failed
        && row.querySelector('.tool-card__subagent-toggle').getAttribute('aria-expanded') === String(failed));
    }
  }

  // ---- 10. A tool result whose call is absent still renders ---------
  {
    const card = makeCard();
    mod.renderSubagentChat(card, {
      name: 'subagent',
      result: {
        ok: true,
        text: 'done',
        chat: [
          { role: 'tool', tool_call_id: 'orphan', name: 'read_file', content: '{"ok":true,"lines":7}' },
          { role: 'assistant', content: 'done' }
        ]
      }
    });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    const rows = nestedToolRows(wrap);
    check('a result with no matching call row still appends one',
      rows.length === 1 && rows[0].querySelector('.tool-card__pill').classList.contains('tool-card__pill--ok'),
      rows.map((r) => r.children.map((c) => c.className).join('>')).join(' | '));
  }

  // ---- 11. Id-less calls still pair (providers may omit ids) --------
  {
    const card = makeCard();
    mod.renderSubagentChat(card, {
      name: 'subagent',
      result: {
        ok: true,
        text: 'done',
        chat: [
          { role: 'assistant', content: null, tool_calls: [{ id: undefined, type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] },
          { role: 'tool', name: 'list_files', content: '{"ok":true,"entryCount":3}' },
          { role: 'assistant', content: 'done' }
        ]
      }
    });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    const rows = nestedToolRows(wrap);
    check('a call without an id is still settled into one row',
      rows.length === 1 && rows[0].querySelector('.tool-card__pill').classList.contains('tool-card__pill--ok'),
      'rows=' + rows.length + ' ' + rows.map((r) => r.children.map((c) => c.className).join('>')).join(' | '));
  }

  // ---- 12. Nested rows fold like top-level cards -------------------
  //
  // A settled nested row used to paste its whole result preview inline,
  // with no way to hide it: a run that read five files showed five files.
  // Rows now fold — clean results closed, failures open — and the user's
  // own toggle wins, including across the live → settled rebuild.
  {
    const card = makeCard();
    mod.renderSubagentChat(card, { name: 'subagent', result: subagentResult({ chat: [
      { role: 'assistant', content: null, tool_calls: [
        { id: 'ok1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
        { id: 'err1', type: 'function', function: { name: 'read_file', arguments: '{"path":"missing.js"}' } }
      ] },
      { role: 'tool', tool_call_id: 'ok1', name: 'read_file', content: '{"ok":true,"lines":3,"text":"x"}' },
      { role: 'tool', tool_call_id: 'err1', name: 'read_file', content: '{"ok":false,"error":"ENOENT"}' },
      { role: 'assistant', content: 'done' }
    ] }) });
    const rows = nestedToolRows(card.querySelector('.tool-card__subagent-chat'));
    const [okRow, errRow] = rows;
    const toggleOf = (row) => row.querySelector('.tool-card__subagent-toggle');
    check('a nested row has a real toggle button', !!toggleOf(okRow) && toggleOf(okRow).tagName === 'BUTTON'
      && toggleOf(okRow).type === 'button');
    check('a clean nested result starts folded', !okRow.classList.contains('is-open')
      && toggleOf(okRow).getAttribute('aria-expanded') === 'false', okRow.className);
    check('a failed nested result starts open', errRow.classList.contains('is-open')
      && toggleOf(errRow).getAttribute('aria-expanded') === 'true', errRow.className);

    toggleOf(okRow).click();
    check('tapping the toggle opens the row', okRow.classList.contains('is-open')
      && toggleOf(okRow).getAttribute('aria-expanded') === 'true' && okRow._userOpen === true);
    okRow.querySelector('.tool-card__name').click();
    check('tapping the row line folds it again', !okRow.classList.contains('is-open') && okRow._userOpen === false);

    // The live rows are replaced by the settled render; the user's choice
    // is carried over by nested call id.
    toggleOf(okRow).click();
    const snap = mod.snapshotNestedRowState(card);
    check('the user choice is snapshotted by nested call id', snap.get('ok1') === true && !snap.has('err1'),
      JSON.stringify(Array.from(snap.entries())));
    const rebuilt = makeCard();
    mod.renderSubagentChat(rebuilt, { name: 'subagent', result: subagentResult({ chat: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'ok1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
      { role: 'tool', tool_call_id: 'ok1', name: 'read_file', content: '{"ok":true,"lines":3,"text":"x"}' }
    ] }) });
    const rebuiltRow = nestedToolRows(rebuilt.querySelector('.tool-card__subagent-chat'))[0];
    check('a rebuilt clean row is folded before restore', !rebuiltRow.classList.contains('is-open'));
    mod.restoreNestedRowState(rebuilt, snap);
    check('a rebuilt row adopts the user\'s open choice', rebuiltRow.classList.contains('is-open')
      && rebuiltRow._userOpen === true);
  }

  // The prompt is readable before any answer and replay does not duplicate it.
  {
    const card = makeCard();
    card.classList.remove('tool-card--result');
    const refs = { transcript: { current: createElement('div') } };
    refs.transcript.current.appendChild(card);
    const start = { parentCallId: 'call_1', agent: 'Search', model: { id: 'mock' }, chat: [
      { role: 'system', content: [{ type: 'text', text: 'Inspect the complete source.' }] },
      { role: 'user', content: 'Task with context' }
    ] };
    mod.handleSubagentStreamEvent({ eventName: 'start' }, start, refs);
    const prompt = card.querySelector('.chat-msg__system-body');
    check('the live prompt is visible before any answer', prompt && prompt.textContent === 'Inspect the complete source.');
    check('the live system disclosure starts open', card.querySelector('details').open === true);
    check('the resolved agent labels the live prompt', card.querySelector('.chat-msg__role').textContent === 'Search');
    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: 'call_1', delta: 'Working' }, refs);
    const answer = card.querySelector('.tool-card__subagent-live-msg');
    card.querySelector('details').open = false;
    mod.handleSubagentStreamEvent({ eventName: 'start' }, start, refs);
    check('a repeated start preserves the user prompt fold', card.querySelector('details').open === false);
    check('a replayed start keeps one prompt and existing live answer', card.querySelectorAll('.chat-msg__system-body').length === 1
      && card.querySelector('.tool-card__subagent-live-msg') === answer);
    const other = makeCard();
    other.classList.remove('tool-card--result');
    other.dataset.toolId = 'call_2';
    refs.transcript.current.appendChild(other);
    mod.handleSubagentStreamEvent({ eventName: 'start' }, { parentCallId: 'call_2', chat: [{ role: 'system', content: 'Other run' }] }, refs);
    check('parallel starts are routed to their own delegated card', card.querySelector('.chat-msg__system-body').textContent === 'Inspect the complete source.'
    && other.querySelector('.chat-msg__system-body').textContent === 'Other run');
    mod.renderSubagentChat(card, { name: 'subagent', result: start });
    check('settlement replaces the initial prompt instead of duplicating it', card.querySelectorAll('.chat-msg__system-body').length === 1);
    card.classList.add('tool-card--result');
    const settledPrompt = card.querySelector('.chat-msg__system-body');
    mod.handleSubagentStreamEvent({ eventName: 'start' }, start, refs);
    check('a late replay cannot replace a settled conversation', card.querySelector('.chat-msg__system-body') === settledPrompt);
  }

  // Reasoning-only turns must not disappear, live or after settlement.
  {
    const card = makeCard();
    const refs = { transcript: { current: createElement('div') } };
    refs.transcript.current.appendChild(card);
    mod.handleSubagentStreamEvent({ eventName: 'reasoning' }, { parentCallId: 'call_1', delta: 'Inspect first.' }, refs);
    const first = card.querySelector('.tool-card__subagent-live-msg');
    check('live reasoning renders even before answer text arrives',
      first.querySelector('.chat-msg__reasoning-body').textContent === 'Inspect first.');
    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: 'call_1', delta: 'Checking.' }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'assistant_turn_end' }, { parentCallId: 'call_1' }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: 'call_1', delta: 'Done.' }, refs);
    check('a nested tool-round boundary starts a separate answer bubble',
      card.querySelectorAll('.chat-msg--assistant').length === 2
      && first.querySelector('.chat-msg__answer').innerHTML === 'Checking.');
    mod.renderSubagentChat(card, { name: 'subagent', result: { chat: [
      { role: 'assistant', content: null, reasoning: 'Reasoning only.' },
      { role: 'assistant', content: 'Done.', reasoning: 'Final check.' }
    ] } });
    const rows = chatRows(card.querySelector('.tool-card__subagent-chat'));
    check('settled reasoning-only and answer turns both survive', rows.length === 2
      && rows[0].querySelector('.chat-msg__reasoning-body').innerHTML === 'Reasoning only.'
      && rows[1].querySelector('.chat-msg__reasoning-body').innerHTML === 'Final check.');
    check('events with an explicit missing parent never mutate another run',
      mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: 'missing', delta: 'Wrong run' }, refs) === false);
  }

  // Native image-only replies must remain visible live and after settle.
  {
    const image = { type: 'image', mimeType: 'image/png', data: 'AA==' };
    const images = loadTranscript(Object.assign(installDom(), {
      renderToolResultBody: (body, result) => {
      body.textContent = ''; // Production tool renderer clears its host.
      for (const block of result.result.content) {
          const img = createElement('img');
          img.src = 'data:' + block.mimeType + ';base64,' + block.data;
          body.appendChild(img);
        }
      }
    }));
    const card = makeCard();
    const root = createElement('div');
    root.appendChild(card);
    const refs = { transcript: { current: root } };
    images.handleSubagentStreamEvent({ eventName: 'image' }, { ...image, parentCallId: 'call_1' }, refs);
    check('native image event renders a live picture', card.querySelector('img')?.src === 'data:image/png;base64,AA==');
    images.renderSubagentChat(card, { name: 'subagent', result: { chat: [
    { role: 'assistant', content: 'Here is the drawing.', images: [image] }
    ] } });
    const wrap = card.querySelector('.tool-card__subagent-chat');
    check('image-only assistant turn survives settle', wrap.querySelector('img')?.src === 'data:image/png;base64,AA=='
      && wrap.querySelectorAll('.chat-msg--assistant').length === 1);
    check('generated artwork preserves accompanying answer text', wrap.querySelector('.chat-msg__answer').innerHTML === 'Here is the drawing.');
    // Current rows store pixels once on result.content; turns point by index.
    images.renderSubagentChat(card, { name: 'subagent', result: {
      content: [{ ...image, data: 'Ag==' }],
      chat: [{ role: 'assistant', content: 'Pointer.', images: [{ type: 'image', mimeType: 'image/png', contentIndex: 0 }] }]
    } });
    const pointed = card.querySelector('.tool-card__subagent-chat');
    check('image pointer resolves against result content', pointed.querySelector('img')?.src === 'data:image/png;base64,Ag==');
  }

  // The nested user prompt previews only its explicitly selected pixels.
  {
    const input = loadTranscript(Object.assign(installDom(), {
      zoomableImage: (img) => { const button = createElement('button'); button.appendChild(img); return button; }
    }));
    const card = makeCard();
    const root = createElement('div');
    root.appendChild(card);
    const chat = [{ role: 'user', content: [
      { type: 'text', text: 'Describe this one' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } }
    ] }];
    card.classList.remove('tool-card--result');
    input.handleSubagentStreamEvent({ eventName: 'start' }, { parentCallId: 'call_1', chat }, { transcript: { current: root } });
    check('live selected input renders as an image', card.querySelector('img')?.src === 'data:image/png;base64,AQ==');
    input.renderSubagentChat(card, { name: 'subagent', result: { chat } });
    const user = card.querySelector('.tool-card__subagent-chat').querySelector('.chat-msg--user');
    check('settled selected input remains zoomable', user.querySelector('button img')?.src === 'data:image/png;base64,AQ==');
    check('selected image bytes never become prompt text', !user.textContent.includes('AQ=='));
  }

  // A nested failure uses the child's call (not the successful parent's)
  // and survives the live -> inline -> stored transition exactly once.
  {
    const card = makeCard();
    const root = createElement('div');
    root.appendChild(card);
    card.classList.remove('tool-card--result');
    const refs = { transcript: { current: root } };
    const args = { task: 'Check the index', agent: 'Search', context: 'Only src' };
    const call = { id: 'c', name: 'subagent', args };
    const result = { ok: false, error: { code: 'EUPSTREAM', message: 'Upstream 503' } };
    const done = { id: 'c', name: 'subagent', ok: false, result };
    for (const [eventName, data] of [['tool_call', call], ['tool_result', done], ['tool_result', done]]) {
      mod.handleSubagentStreamEvent({ eventName }, { ...data, parentCallId: 'call_1' }, refs);
    }
    const prompt = card.querySelector('.tool-card__subagent-retry')?.dataset.prompt;
    check('live nested retry names only the failed task and preserves its agent and context',
      prompt?.includes(args.task) && prompt.includes(args.agent) && prompt.includes(args.context) && !prompt.includes('503'));
    check('a replayed error offers one retry', card.querySelectorAll('.tool-card__subagent-retry').length === 1);
    const chat = [
      { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'subagent', arguments: JSON.stringify(args) } }] },
      { role: 'tool', name: 'subagent', tool_call_id: 'c', content: JSON.stringify(result) }
    ];
    const settled = makeCard();
    mod.renderSubagentChat(settled, { name: 'subagent', result: { ok: true, chat } });
    check('the saved child row restores the same retry', !!prompt && settled.querySelector('.tool-card__subagent-retry')?.dataset.prompt === prompt);
    const toolEvents = [{ name: 'tool_call', data: call }, { name: 'tool_result', data: done }];
    const messages = [{ role: 'user' }, { role: 'tool', phase: 'call', name: 'subagent', toolCallId: 'outer', args: { task: 'Parent' } }];
    const failures = (body, extra = []) => mod.latestSubagentFailures([...messages,
      { role: 'tool', phase: 'result', toolCallId: 'outer', name: 'subagent', content: JSON.stringify(body) }, ...extra]);
    const stored = failures({ chatStored: true, toolEvents });
    check('collapsed stored card exposes its child before lazy fetch', stored.length === 1 && stored[0].id === 'outer' && stored[0].prompt === prompt);
    check('inline and event copies count once', failures({ chat, toolEvents }).length === 1);
    check('next user message clears the notice', !failures({ chat }, [{ role: 'user' }]).length);
    check('direct string failure is retryable', failures({ error: 'network' })[0]?.prompt.includes('Parent'));
    check('nested aborts are not retryable', !failures({ chat: [chat[0], { ...chat[1], content: { error: { code: 'EABORTED' } } }] }).length);
    check('grandchild failure survives a successful intermediate run', failures({ chat: [chat[0], { ...chat[1], content: { ok: true, chat } }] })[0]?.prompt === prompt);
  }

  // A subagent that delegates to its own background child subagents stays
  // pinned at the bottom of its parent's live container while running, then
  // returns to its chronological slot when done.
  {
    const card = makeCard();
    const root = createElement('div');
    root.appendChild(card);
    const refs = { transcript: { current: root } };
    card.classList.remove('tool-card--result');
    mod.handleSubagentStreamEvent({ eventName: 'tool_call' }, { parentCallId: 'call_1', id: 'child1', name: 'subagent', args: { task: 'bg 1', background: true } }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'tool_call' }, { parentCallId: 'call_1', id: 'child2', name: 'subagent', args: { task: 'bg 2', background: true } }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'message' }, { parentCallId: 'call_1', delta: 'Polling children.' }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'assistant_turn_end' }, { parentCallId: 'call_1' }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'tool_call' }, { parentCallId: 'call_1', id: 'status1', name: 'subagent_status', args: {} }, refs);
    mod.handleSubagentStreamEvent({ eventName: 'tool_result' }, { parentCallId: 'call_1', id: 'status1', name: 'subagent_status', ok: true, result: { runs: [] } }, refs);
    const live = card.querySelector('.tool-card__subagent-live');
    const liveOrder = () => live.children.map((c) => c.dataset?.nestedToolId || (c.classList.contains('chat-msg') ? 'msg' : 'other'));
    check('nested running subagents stay at the bottom of the live container while the parent subagent speaks and runs tools',
      JSON.stringify(liveOrder()) === JSON.stringify(['msg', 'status1', 'child1', 'child2']),
      JSON.stringify(liveOrder()));
    mod.handleSubagentStreamEvent({ eventName: 'tool_result' }, { parentCallId: 'call_1', id: 'child2', name: 'subagent', ok: true, result: { ok: true, text: 'c2' } }, refs);
    check('when nested child2 settles, it returns to its slot at the top while child1 stays at the bottom',
      JSON.stringify(liveOrder()) === JSON.stringify(['child2', 'msg', 'status1', 'child1']),
      JSON.stringify(liveOrder()));
    mod.handleSubagentStreamEvent({ eventName: 'tool_result' }, { parentCallId: 'call_1', id: 'child1', name: 'subagent', ok: true, result: { ok: true, text: 'c1' } }, refs);
    check('when nested child1 settles, it returns to its slot before child2',
      JSON.stringify(liveOrder()) === JSON.stringify(['child1', 'child2', 'msg', 'status1']),
      JSON.stringify(liveOrder()));
  }

  console.log('--- ' + passed + ' passed, ' + failed + ' failed ---');
  if (failed) process.exitCode = 1;
}

main();
