import assert from 'node:assert/strict';
import fields from '../src/model-fields.js';
import preferences from '../src/model-preferences.js';
import { activeContextWindow, updateUsageSummary } from '../frontend/src/components/chat/usage.js';

const row = { id: 'model', contextWindow: 128000, maxContextWindow: 256000 };
const descriptor = (model, type = 'codex') => fields.describe(type, model).find(f => f.key === 'contextWindow');
for (const maxContextWindow of [undefined, 0, 100000, 128000, Infinity]) {
  assert.equal(descriptor({ ...row, maxContextWindow }), undefined);
}
assert.equal(descriptor(row, 'openai-compatible'), undefined);
const field = descriptor(row);
assert.deepEqual(field.values, ['128000', '256000']);
assert.equal(fields.valid(field, '200000'), false);
const saved = { app: { contextWindow: '256000' }, chat: { contextWindow: '128000' } };
const resolve = () => preferences.resolve([field], saved).effective.contextWindow;
assert.equal(resolve(), '128000');
delete saved.chat;
assert.equal(resolve(), '256000');
const chat = { providerId: 'custom', modelId: row.id };
const state = { chat, liveByProvider: { custom: [row] }, messages: [{ role: 'assistant', usage: { promptTokens: 64000 } }] };
assert.equal(activeContextWindow(state), 128000);
state.contextMeter = { ...chat, tokens: Number(resolve()) };
const element = () => ({ children: [], appendChild(el) { this.children.push(el); } });
globalThis.document = { createElement: element };
const current = element();
updateUsageSummary(state, null, { usageSummary: { current } });
assert.equal(current.children[0].children[1].textContent, '64K/256K (25%)');
chat.providerId = 'other';
assert.equal(activeContextWindow(state), null);
