'use strict';

// Lazy-loaded subagent transcript (frontend/src/components/chat/transcript.js).
//
// A migrated `subagent` tool result carries no inline `chat` — only
// `chatStored: true` and `chatCount` (src/subagent-chat-store.js). The card
// must therefore:
//
//   - stay inert while collapsed (that is the whole point of the store: a chat
//     with many delegations fetches none of them on open);
//   - fetch exactly one URL on first expand, and render the same chat rows a
//     non-migrated card renders;
//   - never re-fetch: a second expand re-renders from the cached array;
//   - keep the transcript recoverable when the request fails — a muted line
//     with a working retry, never an "error" about a run that succeeded.
//
// transcript.js is loaded the way the other transcript tests load it: the
// import block is stripped and the body runs in a VM whose globals provide
// the module's helpers, so the assertions are about DOM the renderer built.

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
  if (!sel.includes('.')) return node.tagName === sel.toUpperCase();
  const wanted = sel.split('.').filter(Boolean);
  if (!wanted.length) return false;
  const have = classListOf(node);
  return wanted.every((c) => have.includes(c));
}

function matches(node, sel) {
  // Only the simple selectors this renderer uses: `a.b`, `a.b, c.d`, `a b`.
  const group = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
  return group.some((one) => {
    const parts = one.split(/\s+/);
    if (!matchesSimple(node, parts[parts.length - 1])) return false;
    let cursor = node.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      let found = false;
      while (cursor) {
        if (matchesSimple(cursor, parts[i])) { found = true; cursor = cursor.parentNode; break; }
        cursor = cursor.parentNode;
      }
      if (!found) return false;
    }
    return true;
  });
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
    click() {
      const ev = { type: 'click', target: node, stopPropagation() { ev.stopped = true; } };
      for (let n = node; n && !ev.stopped; n = n.parentNode) {
        for (const fn of (n.listeners && n.listeners.click) || []) fn(ev);
      }
    }
  };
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
      createTextNode: (text) => {
        const n = createElement('#text');
        n.nodeType = 3;
        n._text = String(text == null ? '' : text);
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

// Every request the renderer makes, in order. `respond` decides what each one
// gets back, so a test can make the first call fail and the retry succeed.
let requests = [];
let respond = () => ({ status: 200, body: { chat: [] } });

function loadTranscript(timers = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../frontend/src/components/chat/transcript.js'), 'utf8');
  const body = source
    .replace(/^import[\s\S]*?from\s+'[^']+';$/gm, '')
    .replace(/^export /gm, '');
  const base = Object.assign({
    console,
    ...require('../frontend/src/components/chat/subagentRetry.js'),
    JSON, Math, Date, Number, String, Boolean, Array, Object, Set, Map, WeakMap, Promise, Error,
    isFinite, parseFloat, parseInt, encodeURIComponent, decodeURIComponent, AbortController, setTimeout, clearTimeout, ...timers,
    renderMarkdown: (s) => String(s || ''),
    coerceToolResult: (raw) => {
      if (typeof raw !== 'string') return raw;
      try { return JSON.parse(raw); } catch { return raw; }
    },
    normalizeToolName: (n) => String(n || '').replace(/^functions\./, ''),
    isSubagentTool: (n) => n === 'subagent' || n === 'functions.subagent',
    formatToolArgs: (args) => (args && typeof args === 'object' ? (args.task || JSON.stringify(args)) : String(args == null ? '' : args)),
    TOOL_ARGS_PREVIEW_CHARS: 220,
    formatResultSummary: () => null,
    isExpectedToolFailure: () => false,
    cssEscape: (s) => String(s == null ? '' : s).replace(/["\\]/g, '\\$&'),
    formatCost: (n) => '$' + Number(n).toFixed(4),
    formatTokens: (n) => String(n),
    afterTranscriptAppend() {},
    scrollToolBodyToBottomSoon() {},
    cancelToolBodyScroll() {},
    updateUsageSummary() {},
    pinTranscriptAfterSettle() {},
    updateJumpButton() {},
    renderToolResultBody(body) { body.textContent = ''; },
    // The only request the card makes.
    fetchJson: (url, init) => {
    requests.push(url);
    return Promise.resolve(respond(url, init));
    }
  }, installDom());
  const context = vm.createContext(new Proxy(base, {
    has: () => true,
    get: (target, key) => (key in target ? target[key] : () => undefined)
  }));
  vm.runInContext(body + ';'
    + ' this.renderSubagentChat = renderSubagentChat;'
    + ' this.appendToolResultCard = appendToolResultCard;'
    + ' this.snapshotExpandedState = snapshotExpandedState;'
    + ' this.restoreExpandedState = restoreExpandedState;', context);
  return context;
}

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed++; console.log('  ok   - ' + name); }
  else { failed++; console.log('  FAIL - ' + name + (detail ? '  -- ' + detail : '')); }
}

const CHAT = [
  { role: 'system', content: [{ type: 'text', text: 'You are a focused subagent.' }] },
  { role: 'user', content: 'Read the file.' },
  { role: 'assistant', content: 'It logs 1.' }
];

function makeRefs() {
  return { mcpAppContext: { projectDir: '/tmp/project', chatId: 'chat1' } };
}

// A card laid out the way appendToolResultCard builds one.
function makeCard(extra) {
  const card = createElement('div');
  card.className = 'tool-card tool-card--call tool-card--result tool-card--subagent';
  card.dataset.toolId = 'call_1';
  card._messageSeq = 42;
  card._toolArgs = { task: 'Read the file' };
  const body = createElement('div');
  body.className = 'tool-card__body';
  card.appendChild(body);
  if (extra && extra.expanded) card.classList.add('is-expanded');
  return card;
}

function storedResult(extra) {
  return Object.assign({ ok: true, text: 'done', chatStored: true, chatCount: CHAT.length }, extra || {});
}

function rowsOf(wrap) {
  if (!wrap) return [];
  return wrap.children.filter((c) => classListOf(c).includes('chat-msg') || classListOf(c).includes('tool-card__subagent-tool'));
}

function noteOf(card) {
  return card.querySelector('.tool-card__subagent-chat-note');
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function main() {
  const mod = loadTranscript();

  // ---- collapsed: nothing is fetched --------------------------------
  requests = [];
  respond = () => ({ status: 200, body: { chat: CHAT } });
  {
    const card = makeCard();
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    await flush();
    check('a collapsed stored card makes no request', requests.length === 0, JSON.stringify(requests));
    check('a collapsed stored card draws no chat yet', !card.querySelector('.tool-card__subagent-chat'));
    check('an expanded-later hook is armed', typeof card._lazySubagentChat === 'function');
  }

  // ---- expanding fetches once, then renders the rows ---------------
  requests = [];
  respond = () => ({ status: 200, body: { chat: CHAT, stored: true } });
  {
    const card = makeCard();
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    card.classList.add('is-expanded');
    card._lazySubagentChat();
    check('first expand shows the saved answer immediately',
    card.querySelector('.tool-card__subagent-summary')?.textContent === 'done' && !noteOf(card));
    card._lazySubagentChat();
    await flush();
    check('the first expand makes exactly one request', requests.length === 1, JSON.stringify(requests));
    check('the request names the row seq and the project',
      requests[0] === '/api/chats/chat1/messages/42/subagent-chat?projectDir=%2Ftmp%2Fproject',
      requests[0]);
    check('the full chat replaces the summary', !card.querySelector('.tool-card__subagent-summary') && !noteOf(card));
    const wrap = card.querySelector('.tool-card__subagent-chat');
    check('the nested chat is rendered', !!wrap);
    check('every turn is drawn', rowsOf(wrap).length === CHAT.length, String(rowsOf(wrap).length));
    check('the system prompt keeps its own card', !!wrap.querySelector('.chat-msg--system'));
    check('the user turn is a user bubble', !!wrap.querySelector('.chat-msg--user'));
    check('an assistant turn is labelled with the model that ran it',
      /assistant|gpt/.test((wrap.querySelector('.chat-msg--assistant .chat-msg__role') || {}).textContent || ''));
    check('the turns are cached on the card', Array.isArray(card._subagentChat) && card._subagentChat.length === CHAT.length);
    // A second expand must not re-request.
    card.classList.remove('is-expanded');
    card.classList.add('is-expanded');
    if (typeof card._lazySubagentChat === 'function') card._lazySubagentChat();
    await flush();
    check('a second expand does not re-request', requests.length === 1, JSON.stringify(requests));
    check('a second expand keeps a single nested chat',
      card.querySelectorAll('.tool-card__subagent-chat').length === 1);
  }

  // The result body clears the live rows before the stored turns arrive.
  // Preserve deliberate opens AND folds, even across a failed first fetch.
  {
    const turns = [
      { role: 'tool', name: 'shell', tool_call_id: 'ok', content: '{"ok":true}' },
      { role: 'tool', name: 'shell', tool_call_id: 'err', content: '{"error":"failed"}' }
    ];
    const card = makeCard({ expanded: true });
    card._userCollapsed = false;
    const root = createElement('div');
    root.appendChild(card);
    mod.renderSubagentChat(card, { name: 'subagent', result: { chat: turns } }, makeRefs());
    const toggles = node => node.querySelectorAll('.tool-card__subagent-toggle');
    const choices = node => toggles(node).map(button => button.getAttribute('aria-expanded')).join(',');
    for (const button of toggles(card)) button.click();
    check('the user opened the success and folded the error', choices(card) === 'true,false');
    respond = () => ({ status: 500, body: {} });
    mod.appendToolResultCard({ name: 'subagent', id: 'call_1', seq: 42, ok: true, result: storedResult() },
      { ...makeRefs(), transcript: { current: root } });
    await flush();
    respond = () => ({ status: 200, body: { chat: turns } });
    card.querySelector('.tool-card__subagent-chat-retry').click();
    await flush();
    check('retried stored turns preserve both disclosure choices', choices(card) === 'true,false');
    card.classList.remove('is-expanded');
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    card.classList.add('is-expanded');
    await card._lazySubagentChat();
    check('a collapsed card restores choices when cached turns reopen', choices(card) === 'true,false');

    // Rebuild with the same nested ids in another delegation. Choices must
    // not cross cards, nor disappear if a second rebuild precedes the fetch.
    const rebuild = source => {
      const state = mod.snapshotExpandedState(source);
      const target = createElement('div');
      for (const id of ['call_1', 'call_2']) {
        const fresh = makeCard();
        fresh.dataset.toolId = id;
        target.appendChild(fresh);
        mod.renderSubagentChat(fresh, { name: 'subagent', result: storedResult() }, makeRefs());
      }
      mod.restoreExpandedState(state, target);
      return target;
    };
    const rebuilt = rebuild(rebuild(root));
    const [first, second] = rebuilt.children;
    await second._lazySubagentChat();
    await flush();
    check('stored rows recover their choices after repeated rebuilds', choices(first) === 'true,false');
    check('another delegation with the same nested ids keeps its defaults', choices(second) === 'false,true');
  }

  // ---- a card that is already expanded on first render -------------
  requests = [];
  respond = () => ({ status: 200, body: { chat: CHAT, stored: true } });
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    await flush();
    check('an already-expanded card fetches immediately', requests.length === 1, JSON.stringify(requests));
    check('and renders its rows', rowsOf(card.querySelector('.tool-card__subagent-chat')).length === CHAT.length);
  }

  // ---- a failed fetch stays recoverable ----------------------------
  requests = [];
  let attempt = 0;
  respond = () => {
    attempt++;
    return attempt === 1 ? { status: 500, body: { error: 'boom' } } : { status: 200, body: { chat: CHAT, stored: true } };
  };
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    await flush();
    check('a failed fetch leaves no loading line', !/Loading/.test((noteOf(card) || {}).textContent || ''));
    check('a failed fetch shows a muted note, not an error',
      !!noteOf(card) && !card.querySelector('.tool-card__subagent-error'), noteOf(card) && noteOf(card).textContent);
    const retry = card.querySelector('.tool-card__subagent-chat-retry');
    check('a failed fetch offers a retry button', !!retry && retry.tagName === 'BUTTON', retry && retry.tagName);
    // The retry is what a user taps; it must actually refetch.
    retry.click();
    await flush();
    check('the retry requests again', requests.length === 2, JSON.stringify(requests));
    check('the retry renders the transcript',
      rowsOf(card.querySelector('.tool-card__subagent-chat')).length === CHAT.length);
    check('the failed note is replaced', !noteOf(card));
  }

  // Simulate a fetch that never completes until the deadline aborts it.
  requests = [];
  {
    let expire;
    const timed = loadTranscript({ setTimeout: fn => { expire = fn; }, clearTimeout() {} });
    respond = (_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    const card = makeCard({ expanded: true });
    timed.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    expire();
    await flush();
    check('timeout keeps the saved answer', card.querySelector('.tool-card__subagent-summary')?.textContent === 'done');
    respond = () => ({ status: 200, body: { chat: CHAT } });
    card.querySelector('.tool-card__subagent-chat-retry').click();
    await flush();
    check('timeout releases the request for retry', requests.length === 2 && !!card.querySelector('.tool-card__subagent-chat'));
  }

  // A stale request must not replace the inline result that superseded it.
  requests = [];
  {
    let finish;
    respond = () => new Promise(resolve => { finish = resolve; });
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult() }, makeRefs());
    mod.renderSubagentChat(card, { name: 'subagent', result: { chat: CHAT } }, makeRefs());
    const current = card.querySelector('.tool-card__subagent-chat');
    finish({ status: 200, body: { chat: [] } });
    await flush();
    check('late response leaves newer rows intact', !!current && current === card.querySelector('.tool-card__subagent-chat'));
  }

  // ---- an inline (unmigrated) result never requests ----------------
  requests = [];
  respond = () => ({ status: 200, body: { chat: [] } });
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, { name: 'subagent', result: { ok: true, text: 'done', chat: CHAT } }, makeRefs());
    await flush();
    check('an inline result makes no request', requests.length === 0, JSON.stringify(requests));
    check('an inline result still renders its turns',
      rowsOf(card.querySelector('.tool-card__subagent-chat')).length === CHAT.length);
  }

  // ---- a row that is BOTH marked and inline renders inline ---------
  // (the shape between a rewrite and the next reload: the marker is there and
  // the array is too — the array is authoritative and costs no request).
  requests = [];
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult({ chat: CHAT }) }, makeRefs());
    await flush();
    check('inline turns win over the marker', requests.length === 0, JSON.stringify(requests));
    check('and are rendered', rowsOf(card.querySelector('.tool-card__subagent-chat')).length === CHAT.length);
  }

  // ---- an empty stored chat is a real answer -----------------------
  requests = [];
  respond = () => ({ status: 200, body: { chat: [], stored: true } });
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, { name: 'subagent', result: storedResult({ text: '' }) }, makeRefs());
    await flush();
    check('an empty stored chat is not an error', !card.querySelector('.tool-card__subagent-error'));
  }

  // ---- a failed run with nothing to fetch shows its error ----------
  // A delegation that failed AND produced no answer has no transcript to
  // load: its card must be the error line (with Retry), not a placeholder.
  requests = [];
  respond = () => ({ status: 200, body: { chat: [], stored: true } });
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, {
      name: 'subagent',
      result: { ok: false, text: '', chatStored: true, chatCount: 0, error: { code: 'EUPSTREAM', message: 'upstream exploded' } }
    }, makeRefs());
    await flush();
    check('a failed run with no transcript makes no request', requests.length === 0, JSON.stringify(requests));
    const err = card.querySelector('.tool-card__subagent-error');
    check('a failed run with no transcript shows its error', !!err && /upstream exploded/.test(err.textContent),
      err && err.textContent);
    check('and offers a retry', !!card.querySelector('.tool-card__subagent-retry'));
  }

  // ---- a failed run that DID get somewhere still shows its turns ----
  requests = [];
  respond = () => ({ status: 200, body: { chat: CHAT, stored: true } });
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, {
      name: 'subagent',
      result: { ok: false, text: '', chatStored: true, chatCount: CHAT.length, error: { code: 'ETRUNCATED', message: 'ran out' } }
    }, makeRefs());
    await flush();
    check('a failed run with a transcript still fetches it', requests.length === 1, JSON.stringify(requests));
    const wrap = card.querySelector('.tool-card__subagent-chat');
    check('and renders the partial turns', rowsOf(wrap).length === CHAT.length, String(rowsOf(wrap).length));
    check('and still reports the failure', !!card.querySelector('.tool-card__subagent-error'));
  }

  // ---- an aborted run draws no error -------------------------------
  requests = [];
  respond = () => ({ status: 200, body: { chat: [], stored: true } });
  {
    const card = makeCard({ expanded: true });
    mod.renderSubagentChat(card, {
      name: 'subagent',
      result: { ok: false, text: '', chatStored: true, chatCount: 0, error: { code: 'EABORTED', message: 'stopped' } }
    }, makeRefs());
    await flush();
    check('an aborted run draws no error line', !card.querySelector('.tool-card__subagent-error'));
  }

  console.log('\n  --- ' + passed + ' passed, ' + failed + ' failed ---');
  if (failed) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
