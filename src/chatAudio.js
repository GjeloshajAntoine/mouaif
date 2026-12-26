'use strict';

// Match the image data-URL budget. Validate the public wire shape again at
// the provider boundary (borrowed requests need not originate in our UI).
const MAX_CHARS = 12 * 1024 * 1024;
const mimeFormats = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'], ['audio/wave', 'wav']
]);
function validAudio(data, format) {
  return (format === 'mp3' || format === 'wav') && typeof data === 'string' && data.length > 0 &&
    data.length <= MAX_CHARS && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}
function audioPart(attachment) {
  const { mimeType, dataUrl } = attachment;
  const format = mimeFormats.get(mimeType);
  if (!format || typeof dataUrl !== 'string' || dataUrl.length > MAX_CHARS) return null;
  const prefix = 'data:' + mimeType + ';base64,';
  if (!dataUrl.startsWith(prefix)) return null;
  const data = dataUrl.slice(prefix.length);
  return validAudio(data, format) ? { type: 'input_audio', input_audio: { data, format } } : null;
}
function hasAudio(messages) {
  return messages.some(m => Array.isArray(m?.content) && m.content.some(p => p?.type === 'input_audio'));
}
const unsupported = 'Audio attachments require a ChatGPT model with audio input support.';
async function supportsAudio(model) {
  if (model.provider !== 'codex') return false;
  const fields = require('./model-fields');
  await fields.warm(require('./providerConnections').connectionIdOf(model));
  return fields.withRequestCapabilities(model).supportsAudio === true;
}
module.exports = { validAudio, audioPart, hasAudio, supportsAudio, unsupported };
