'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.MOUAIF_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mouaif-audio-'));
const messages = require('../src/messages');
const audio = require('../src/chatAudio');
const stream = require('../src/ai-stream');
const fields = require('../src/model-fields');
const model = { provider: 'codex', id: 'audio-test', auth: 'oauth', __credential: {
  version: 2, clientId: 'oaiapp_official_test', hostId: 'urn:uuid:123e4567-e89b-42d3-a456-426614174000',
  account: 'me@example.com (subject; oaiapp_official_test)', accountId: 'validated-subject',
  accessToken: 'test-access-token', refreshToken: 'test-refresh-token', expiresAt: Date.now() + 3600000,
  scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
} };

async function run() {
  const { addImagesFromFiles } = await import('../frontend/src/components/chat/imageInput.js');
  let draft = [], saved, status;
  global.FileReader = class {
    readAsDataURL(file) {
      this.result = 'data:' + file.type + ';base64,' + file.data;
      this.onload();
    }
  };
  const handlers = { setImageAttachments(fn) { draft = fn(draft); },
    async updateChat(patch) { saved = patch.draftAttachments; },
    setChatStatus(_, kind) { status = kind; } };
  const wav = { type: 'audio/x-wav', size: 12, name: 'voice.wav', data: 'UklGRgAAAABXQVZF' };
  const mp3 = { type: 'audio/mpeg', size: 3, name: 'voice.mp3', data: 'SUQz' };
  await addImagesFromFiles([wav], handlers);
  assert.equal(status, 'error');
  handlers.allowAudio = true;
  await addImagesFromFiles([{ ...mp3, size: 10 * 1024 * 1024 }], handlers);
  assert.equal(draft.length, 0);
  await addImagesFromFiles([wav, mp3], handlers);
  assert.equal(status, 'success');
  assert.deepEqual(saved, draft);
  assert.equal(messages.normalizeAttachments(Array(9).fill(saved[0])).length, 8);
  for (const dataUrl of ['data:audio/x-wav;base64,!!!!', 'data:audio/mpeg;base64,SUQz',
    'data:audio/x-wav;base64,' + 'a'.repeat(12 * 1024 * 1024)]) {
    assert.deepEqual(messages.normalizeAttachments([{ ...saved[0], dataUrl }]), []);
  }
  const row = messages.normalizeMessage({ role: 'user', content: '', attachments: saved });
  const replay = messages.reconstructUpstreamHistory([row, { role: 'user', content: 'again' }], messages.upstreamContentForMessage);
  assert.equal(audio.hasAudio(replay), true);
  assert.throws(() => stream.buildUpstreamRequest(model, replay), { code: 'EUNSUPPORTED_AUDIO' });
  assert.throws(() => stream.buildUpstreamRequest({ provider: 'other' }, replay, [], {}, () => ({})), { code: 'EUNSUPPORTED_AUDIO' });
  const shared = require('../src/server-shared');
  fields.warm = async id => {
    assert.equal(id, 'codex');
    shared.MODEL_LIST_CACHE.set(shared.modelCacheKeyFor(id, 'chat'), {
      fetchedAt: Date.now(), models: [{ id: model.id, inputModalities: ['audio'] }]
    });
  };
  assert.equal(await audio.supportsAudio(model), true);
  const request = stream.buildUpstreamRequest(model, replay);
  assert.deepEqual(request.body.input[0].content, [
    { type: 'input_audio', input_audio: { format: 'wav', data: wav.data } },
    { type: 'input_audio', input_audio: { format: 'mp3', data: mp3.data } }
  ]);
  assert.equal(request.body.input[1].content[0].text, 'again');
  console.log('PASS ChatGPT audio composer, replay, capabilities and provider payload');
}
run().finally(() => fs.rmSync(process.env.MOUAIF_HOME, { recursive: true, force: true }));
