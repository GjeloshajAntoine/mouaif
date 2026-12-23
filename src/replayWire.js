'use strict';

// replayWire — what a stored row looked like in the provider request.
//
// Every provider's prompt cache matches the request from its first byte, so a
// chat rebuilt from the database must equal what was sent live. The message
// columns are made for the transcript: they hold parsed tool arguments, card
// results and no thinking signatures. Where that is not enough to rebuild the
// request, the difference is stored as JSON in `message_store.wire`:
//
//   user row       { before: [content], context, artifacts }
//                  messages sent just before the prompt (mentions, the artifact
//                  list), hook context added to it, and the artifact note last
//                  announced
//   tool call row  { model, args, id, text, blocks, details, signature }
//                  the model's own argument text; `id` keeps a call id the
//                  portable form would rename; `text` / `blocks` belong to the
//                  round's assistant message and sit on its first call, like
//                  `details` (OpenRouter's reasoning_details); `signature` is
//                  the call's own (Gemini)
//   tool result    { model, content, images }
//                  the text sent, and whether its pictures were sent
//   final answer   { model, blocks }
//
// `model` limits a provider-specific form to the model that produced it. Any
// other model gets the portable form, whose cache would be cold anyway.
// See docs/agent/features/prompt-caching.md.

function modelKey(model) {
  return model && model.provider && model.id ? model.provider + '/' + model.id : '';
}

// rawImageBlocks(result) -> [{ type: 'image', data, mimeType }]
// Normalizes MCP images and embedded image resources.
function rawImageBlocks(result) {
  if (!result || !Array.isArray(result.content)) return [];
  const out = [];
  for (const block of result.content) {
    if (!block || typeof block !== 'object') continue;
    let data = null;
    let mimeType = null;
    if (block.type === 'image') {
      data = block.data || block.base64;
      mimeType = block.mimeType || block.mime_type || block.mediaType || block.media_type || 'image/png';
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource;
      const resMime = res.mimeType || res.mime_type || res.mediaType || res.media_type || '';
      const blob = res.blob || res.data || res.base64;
      if (typeof blob === 'string' && blob && /^image\//i.test(resMime)) {
        data = blob;
        mimeType = resMime;
      }
    }
    if (typeof data === 'string' && data) out.push({ type: 'image', data, mimeType });
  }
  return out;
}

function toolResultImageParts(result) {
  return rawImageBlocks(result).map(({ data, mimeType }) => {
    const url = data.startsWith('data:') ? data : 'data:' + mimeType + ';base64,' + data;
    return { type: 'image_url', image_url: { url } };
  });
}

// dataImage(part) -> { mimeType, data } of an inline image_url part in a format
// every provider reads, or null.
function dataImage(part) {
  const url = part && part.type === 'image_url' && part.image_url && part.image_url.url;
  const match = typeof url === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.exec(url.slice(0, 64));
  if (!match || url.length === match[0].length) return null;
  return { mimeType: 'image/' + match[1].toLowerCase().replace('jpg', 'jpeg'), data: url.slice(match[0].length) };
}

// The user message that carries a tool's pictures to the model.
function toolImageMessage(name, parts) {
  return { role: 'user', content: [{ type: 'text', text: 'Image result from tool `' + name + '`:' }, ...parts] };
}

// roundWire(rows, round, options, reconstruct) -> [[seq, wire]]
//
// `rows` are the stored rows from the round's text segment on. Replays them
// without help and keeps each field that comes out different from `round`, the
// messages the live request holds: { assistant, tools, images: [{ id, parts }] }.
function roundWire(rows, round, options, reconstruct) {
  const model = modelKey(options && options.model);
  const calls = (round && round.assistant && round.assistant.tool_calls) || [];
  if (!model || !calls.length) return [];
  const find = (phase, id) => rows.findIndex((r) => r && r.role === 'tool' && r.phase === phase && r.toolCallId === id);
  const plain = reconstruct(rows, null, Object.assign({}, options, { wire: null }));
  const plainAssistant = plain.find((m) => m.role === 'assistant' && m.tool_calls);
  const plainCalls = plainAssistant ? plainAssistant.tool_calls.slice() : [];
  const out = [];
  calls.forEach((call, index) => {
    const row = rows[find('call', call.id)];
    const result = rows[find('result', call.id)];
    if (!row) return;
    const wire = {};
    if (call.function.arguments !== JSON.stringify(row.args || {})) wire.args = call.function.arguments;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(call.id)) wire.id = true;
    if (index === 0) {
      const { content, anthropicBlocks, reasoning_details: details } = round.assistant;
      if (plainAssistant && content !== plainAssistant.content) wire.text = content;
      const blocks = slimBlocks(anthropicBlocks);
      if (blocks) wire.blocks = blocks;
      if (details) wire.details = details;
    }
    if (call.thoughtSignature) wire.signature = call.thoughtSignature;
    if (Object.keys(wire).length) out.push([row.seq, Object.assign({ model }, wire)]);

    // A background worker reports later; its result replaces the receipt.
    if (!result) return;
    const sent = (round.tools || []).find((m) => m.tool_call_id === call.id);
    // Replayed calls keep the round's order but may carry a renamed id.
    const plainCall = plainCalls.shift();
    const replayed = plainCall && plain.find((m) => m.role === 'tool' && m.tool_call_id === plainCall.id);
    const resultWire = {};
    if (sent && typeof sent.content === 'string' && (!replayed || replayed.content !== sent.content)) resultWire.content = sent.content;
    const image = (round.images || []).find((x) => x.id === call.id);
    if (image) {
      let stored = null;
      try { stored = JSON.parse(result.content); } catch { /* not a structured result */ }
      if (JSON.stringify(toolResultImageParts(stored)) === JSON.stringify(image.parts)) resultWire.images = true;
    }
    if (Object.keys(resultWire).length) out.push([result.seq, Object.assign({ model }, resultWire)]);
  });
  return out;
}

// slimBlocks(blocks) -> the blocks replay needs, or null. A tool_use slot only
// marks its place: the arguments live on the call.
function slimBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return null;
  return blocks.map((b) => (b && b.type === 'tool_use' ? { type: 'tool_use' } : b));
}

module.exports = { modelKey, dataImage, rawImageBlocks, toolResultImageParts, toolImageMessage, roundWire, slimBlocks };
