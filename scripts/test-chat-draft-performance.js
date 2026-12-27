'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../frontend/src/components/chat/useChatState.js'), 'utf8');
// Replay the initial restore after edits made while /messages was pending.
{
  const restore = source.slice(source.indexOf('        // Text and images are one draft.'), source.indexOf('persistedModelPair.current = (c.providerId'));
  for (const [version, text, images] of [[0, '', []], [1, 'caption', ['new']], [2, '', []]]) {
    const input = { value: text };
    let attachments = images;
    vm.runInNewContext(restore, {
      refs: { _draftVersion: version }, c: { draft: 'saved', draftAttachments: ['old'] },
      saveSession: { attachments: { adopt() { assert.equal(version, 0); } } },
      promptInput: { current: input }, setComposerText() {}, autoresize() {},
      setImageAttachments(next) { attachments = next; }
    });
    assert.equal(input.value, version ? text : 'saved');
    assert.deepEqual(attachments, version ? images : ['old']);
  }
  console.log('PASS initial restoration respects newer edits and deletions');
}
const start = source.indexOf('  const saveSession = useMemo(');
const useMemo = fn => fn();
let createAttachmentDraft;
const end = source.indexOf('\n  function updateModelTriggerLocal()', start);

async function checkDraftCleanup() {
  const marker = source.indexOf('  // Composer draft is per chat');
  const cleanupStart = source.indexOf('  useEffect(() => {', marker);
  const cleanupEnd = source.indexOf('  useEffect(() => () => {', cleanupStart);
  for (const [name, text, attachments, pending, expected, backlog] of [
    ['navigation saves latest draft after queued autosaves', 'latest', [], 1, 3, true],
    ['empty pending draft is flushed on navigation', '', [], 1, 1],
    ['untouched empty composer needs no save', '', [], null, 0],
    ['nonempty text is flushed', 'latest text', [], null, 1],
    ['image draft is flushed', '', [{ type: 'image', dataUrl: 'image' }], null, 1]
  ]) {
    let cleanup, release;
    const gate = new Promise(resolve => { release = resolve; });
    const saves = [];
    const cancelled = [];
    const refs = { promptInput: { current: { value: text } } };
    const timer = { current: pending };
    const context = vm.createContext({
      projectDir: '/outgoing', chatId: 'outgoing', refs, useMemo, createAttachmentDraft,
      imageAttachmentsRef: { current: attachments }, draftSaveTimer: timer,
      toPublicImageAttachments: (items) => items,
      useEffect: (fn) => { cleanup = fn(); },
      clearTimeout: (id) => { cancelled.push(id); },
      state: { props: { projectDir: '/outgoing', chatId: 'outgoing' }, chat: {} },
      useCallback: fn => fn,
      async fetchJson(url, options) {
        const chat = JSON.parse(options.body);
        if (chat.draft === 'first') await gate;
        saves.push([url, chat.projectDir, chat.draft, chat.draftAttachments]);
        return { status: 200, body: { chat } };
      },
      autoresize() {}, setComposerText() {}, setImageAttachments() {}
    });
    vm.runInContext(source.slice(start, end) + source.slice(cleanupStart, cleanupEnd) + '; this.save = updateChatBound;', context);
    if (backlog) {
      context.save({ draft: 'first' });
      context.save({ draft: 'older' });
      await new Promise(setImmediate);
    }
    context.state.props = { projectDir: '/incoming', chatId: 'incoming' };
    cleanup();
    release();
    await new Promise(setImmediate);
    assert.equal(saves.length, expected);
    if (expected) assert.deepEqual(saves.at(-1), ['/api/chats/outgoing', '/outgoing', text, attachments]);
    assert.equal(context.state.chat.draft, undefined, 'late saves leave the incoming chat untouched');
    assert.equal(cancelled.length, pending == null ? 0 : 1);
    assert.equal(timer.current, null);
    assert.equal(refs.promptInput.current.value, '');
    console.log('PASS ' + name);
  }
}
// Use the real handler and write queue without starting a server. Save an
// optimistic selection, then race it against the tool's synchronous append.
async function checkAttachments() {
  const { Readable } = require('node:stream');
  const { addImagesFromFiles } = await import('../frontend/src/components/chat/imageInput.js');
  const { toPublicImageAttachments } = await import('../frontend/src/components/chat/annotation.js');
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mouaif-draft-'));
  process.env.MOUAIF_HOME = home;
  const settings = require('../src/settings.js');
  const chats = require('../src/chats.js');
  const { handleChats } = require('../src/server-handlers-chats.js');
  try {
    settings.runMigrations();
    const projectDir = fs.mkdtempSync(path.join(home, 'project-'));
    const chatId = chats.createChat(projectDir, {}).id;
    const pathname = '/api/chats/' + chatId;
    const image = name => ({ type: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA', name });
    const original = image('original'), tool = image('tool'), local = image('local');
    const writes = [];
    async function fetchJson(url, options = {}) {
      assert.equal(url.split('?')[0], pathname);
      if (options.body) writes.push(JSON.parse(options.body));
      const req = Readable.from([options.body || '']);
      req.method = options.method || 'GET';
      const result = {};
      await handleChats(req, { writeHead(status) { result.status = status; }, end(text) { result.body = JSON.parse(text); } },
        { pathname, query: { projectDir } });
      return result;
    }
    function patch(data) { return fetchJson(pathname, { method: 'PATCH', body: JSON.stringify(data) }); }
    require('../src/chatdb.js').updateChat(projectDir, chatId, { draftAttachments: [null, {}, original] });
    const before = (await fetchJson(pathname)).body.chat;
    assert.deepEqual(before.draftAttachments, [original]);
    assert.match(before.draftAttachmentsRevision, /^[a-f0-9]{64}$/);
    const revision = before.draftAttachmentsRevision;
    const appended = [original, tool];
    chats.updateChat(projectDir, chatId, { draft: 'caption', draftAttachments: appended });
    const stale = await patch({ draft: '', draftAttachments: null, draftAttachmentsRevision: revision });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'EDRAFTCONFLICT');
    assert.equal(stale.body.chat.draft, 'caption', 'rejected clear is atomic');
    assert.deepEqual(stale.body.chat.draftAttachments, appended);
    const state = { props: { projectDir, chatId }, chat: before };
    const refs = { promptInput: { current: { value: 'caption' } } };
    const imageAttachmentsRef = { current: [local] };
    let cleanup, updates = 0;
    const statuses = [];
    const context = vm.createContext({ projectDir, chatId, state, refs, imageAttachmentsRef, status: { current: {} },
      useMemo, createAttachmentDraft, toPublicImageAttachments, addImagesFromFiles, fetchJson, allowAudio: false,
      useCallback: fn => fn, useEffect(fn) { cleanup = fn(); }, draftSaveTimer: { current: null },
      setImageAttachments(fn) { updates++; imageAttachmentsRef.current = typeof fn === 'function' ? fn(imageAttachmentsRef.current) : fn; },
      setChatStatus(_, text, kind) { statuses.push([text, kind]); }, setComposerText() {}, autoresize() {}
    });
    const cleanupStart = source.indexOf('  // Composer draft is per chat');
    const fileStart = source.indexOf('  const addFiles = files');
    vm.runInContext(source.slice(start, end) + source.slice(cleanupStart, source.indexOf('  useEffect(() => () => {', cleanupStart))
      + source.slice(fileStart, source.indexOf('  return {', fileStart)) + '; this.save = updateChatBound; this.pick = addFiles;', context);
    const queue = state._chatSaveSession;
    queue.attachments.adopt(before);
    writes.length = 0;
    const first = context.save({ draftAttachments: [original, local] });
    const second = context.save({ draftAttachments: [local] });
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(writes.length, 3, 'one conflict, one rebase and one later edit');
    assert.equal(writes[0].draftAttachmentsRevision, revision);
    assert.equal(JSON.stringify(writes[0]).split(original.name).length, 2, 'base is only a token');
    assert.deepEqual(writes[2].draftAttachments, [local, tool]);
    assert.deepEqual(imageAttachmentsRef.current, [local, tool]);
    const stored = () => chats.getChat(projectDir, chatId).draftAttachments;
    assert.deepEqual(stored(), [local, tool]);
    chats.updateChat(projectDir, chatId, { draftAttachments: [...stored(), original] });
    assert.equal(await context.save({ draft: '', draftAttachments: null }), false, 'never authorize a send clear against unseen files');
    assert.deepEqual(imageAttachmentsRef.current, [local, tool, original]);
    assert.deepEqual(stored(), imageAttachmentsRef.current);
    assert.equal(await context.save({ draftAttachments: [] }), true, 'explicit removal after review');
    assert.equal(stored(), undefined);
    assert.equal((await patch({ draftAttachments: [original] })).status, 200, 'legacy unconditional writer');
    console.log('PASS attachment revision, malformed rows, stale tool append, queued removal and send clear');

    const craft = fs.readFileSync(path.join(__dirname, '../frontend/src/components/DraftCraftSheet.jsx'), 'utf8');
    let craftStatus, added;
    const craftContext = { projectDir, chatId, hasText: false, hasImage: true, payload: { image: local }, saving: false,
      SAVE_TIMEOUT_MS: 1, setSaving() {}, setStatus(text) { craftStatus = text; }, onAdded(result) { added = result; }, toPublicImageAttachments,
      fetchDraftJson(url, options) {
        if (options) chats.updateChat(projectDir, chatId, { draftAttachments: appended });
        return fetchJson(url, options);
      }
    };
    await vm.runInNewContext(craft.slice(craft.indexOf('async function addToDraft()'), craft.indexOf("return h('div', { class: 'draft-craft__overlay")) + 'addToDraft()', craftContext);
    assert.equal(writes.at(-1).draftAttachmentsRevision, revision);
    assert.match(craftStatus, /changed/i);
    assert.equal(added, undefined);
    assert.deepEqual(stored(), appended);
    console.log('PASS Draft Craft rejects stale attachment hand-off');

    const reads = [];
    global.FileReader = class {
      readAsDataURL() { this.result = local.dataUrl; reads.push(this); }
    };
    const file = { type: 'image/png', name: 'local' };
    for (const [count, status] of [[0, '2 images attached'], [6, '2 images attached'], [7, 'image attached'], [8, 'Up to 8 attachments per message']]) {
      const pending = context.pick([file, file]);
      const existing = Array(count).fill(original);
      imageAttachmentsRef.current = existing;
      const saved = await patch({ draftAttachments: existing });
      queue.attachments.adopt(saved.body.chat);
      const total = writes.length;
      reads.splice(0).forEach(reader => reader.onload());
      await pending;
      await queue.tail;
      assert.deepEqual(statuses.at(-1), [status, count === 8 ? 'error' : 'success']);
      assert.equal(writes.length, total + Number(count !== 8));
      assert.equal(stored().length, Math.min(8, count + 2));
    }
    const pending = context.pick([file]);
    const failed = context.pick([file]);
    cleanup();
    await queue.tail;
    const totals = [writes.length, updates, statuses.length];
    reads[0].onload(); reads[1].onerror();
    await Promise.all([pending, failed]);
    await queue.tail;
    assert.deepEqual([writes.length, updates, statuses.length], totals, 'no late state updates, PATCH or status after cleanup');
    assert.equal(stored().length, 8);
    console.log('PASS accurate picker counts with live capacity; late reads ignored after outgoing flush');
  } finally {
    delete global.FileReader;
    settings.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
(async () => {
  ({ createAttachmentDraft } = await import('../frontend/src/components/chat/draftAttachments.js'));
  await checkDraftCleanup();
  await checkAttachments();
  let credit = 0, picker = 0, meta = 0, requests = 0;
  let response = { status: 200, body: { chat: { providerId: 'old', modelId: 'old', draft: 'saved', draftAttachments: null, title: 'old title' } } };
  const state = { props: { projectDir: '/test', chatId: 'test' }, chat: { providerId: 'new', modelId: 'new', title: 'new title' }, _persistedModelPair: 'new|new' };
  const context = vm.createContext({
    projectDir: '/test', chatId: 'test', state, refs: {}, status: { current: {} }, useMemo, createAttachmentDraft,
    useCallback: (fn) => fn,
    toPublicImageAttachments: (attachments) => attachments.map(({ type, dataUrl }) => ({ type, dataUrl })),
    fetchJson: async () => { requests++; return response; },
    updateMetaLine: () => { meta++; }, refreshProviderCredit: () => { credit++; }, syncPickerState: () => { picker++; }
  });
  vm.runInContext(source.slice(start, end) + '; this.save = updateChatBound;', context);
  assert.equal(await context.save({ draft: 'saved' }), true);
  assert.equal(state.chat.draft, 'saved');
  assert.equal(state.chat.modelId, 'new');
  assert.equal(state.chat.title, 'new title');
  assert.equal(state._persistedModelPair, 'new|new');
  assert.equal(await context.save({ draftAttachments: null }), true);
  assert.equal(await context.save({ draft: '', draftAttachments: null }), true);
  assert.equal(requests, 3);
  assert.equal(credit, 0);
  assert.equal(picker, 0);
  assert.equal(meta, 0);
  console.log('PASS text, image and clear-draft saves skip credit and header refreshes; stale metadata is ignored');
  assert.equal(await context.save({ modelId: 'old', providerId: 'old' }), true);
  assert.equal(state.chat.modelId, 'old');
  assert.equal(state._persistedModelPair, 'old|old');
  assert.equal(credit, 1);
  assert.equal(picker, 1);
  assert.equal(meta, 1);
  response.body.chat.trace = true;
  await context.save({ draft: 'saved', trace: true });
  assert.equal(credit, 2);
  console.log('PASS model changes and mixed metadata patches retain normal refresh behavior');
  const previous = state.chat;
  response = { status: 503, body: {} };
  assert.equal(await context.save({ draft: 'failed' }), false);
  assert.equal(state.chat, previous);
  assert.equal(credit, 2);
  console.log('PASS rejected draft saves preserve state and report failure');

  // Use deferred responses to exercise the production PATCH queue.
  const pending = [];
  const orderedState = {
    props: { projectDir: '/test', chatId: 'test' },
    chat: { providerId: 'p', modelId: 'initial', thinkingLevel: 'high' },
    _persistedModelPair: 'p|initial'
  };
  let refreshes = 0;
  const ordered = vm.createContext({
    projectDir: '/test', chatId: 'test', state: orderedState, refs: {}, status: { current: {} }, useMemo, createAttachmentDraft,
    useCallback: (fn) => fn, toPublicImageAttachments: (items) => items,
    fetchJson: (url, options) => new Promise((resolve, reject) => {
      pending.push({ patch: JSON.parse(options.body), resolve, reject });
    }),
    updateMetaLine() {}, refreshProviderCredit() {}, syncPickerState() { refreshes++; }
  });
  vm.runInContext(source.slice(start, end) + '; this.save = updateChatBound;', ordered);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const reply = (index, chat) => pending[index].resolve({ status: 200, body: { chat } });
  const first = ordered.save({ providerId: 'p', modelId: 'first' });
  orderedState.chat.modelId = 'second';
  const second = ordered.save({ providerId: 'p', modelId: 'second' });
  await flush();
  assert.equal(pending.length, 1, 'second model write waits for the first');
  reply(0, { providerId: 'p', modelId: 'first', thinkingLevel: 'low' });
  await first;
  assert.equal(orderedState.chat.modelId, 'second', 'old echo cannot replace the optimistic choice');
  assert.equal(refreshes, 0);
  await flush();
  assert.equal(pending.length, 2);
  reply(1, { providerId: 'p', modelId: 'second', thinkingLevel: 'low' });
  await second;
  assert.equal(orderedState.chat.modelId, 'second');
  assert.equal(orderedState.chat.thinkingLevel, 'high', 'model echo cannot reset unrelated metadata');
  assert.equal(orderedState._persistedModelPair, 'p|second');
  console.log('PASS model writes are ordered and old echoes cannot revert newer or unrelated choices');

  const thinking = ordered.save({ thinkingLevel: 'medium' });
  await flush();
  reply(2, { providerId: 'p', modelId: 'initial', thinkingLevel: 'medium' });
  await thinking;
  assert.equal(orderedState.chat.modelId, 'second');
  assert.equal(orderedState._persistedModelPair, 'p|second');
  assert.equal(orderedState.chat.thinkingLevel, 'medium');

  const failed = ordered.save({ trace: true });
  const afterFailure = ordered.save({ draft: 'new draft' });
  await flush();
  pending[3].reject(new Error('offline'));
  await assert.rejects(failed, /offline/);
  await flush();
  reply(4, { draft: 'new draft', modelId: 'initial' });
  assert.equal(await afterFailure, true);
  assert.equal(orderedState.chat.draft, 'new draft');
  assert.equal(orderedState.chat.modelId, 'second');
  console.log('PASS unrelated metadata and draft saves preserve model choice; network failures release the queue');

  const prompt = ordered.save({ promptId: 'preset' });
  await flush();
  reply(5, { promptId: 'preset', promptSnapshot: { content: 'pinned' }, modelId: 'initial' });
  await prompt;
  assert.equal(orderedState.chat.promptSnapshot.content, 'pinned');
  const switched = ordered.save({ modelId: 'late' });
  await flush();
  orderedState.props = { projectDir: '/test', chatId: 'other' };
  reply(6, { modelId: 'late' });
  await switched;
  assert.equal(orderedState.chat.modelId, 'second');
  console.log('PASS prompt snapshots follow prompt writes and acknowledgements stay in their original chat');
})().catch((error) => { console.error(error); process.exitCode = 1; });
