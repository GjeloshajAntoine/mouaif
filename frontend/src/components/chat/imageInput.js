// mouaif web — Chat image attachment helpers
//
// Pure-ish helpers for converting File objects (from <input> or
// paste) into the dataUrl payloads the chat composer attaches to
// the next user turn. The setImageAttachments setter is passed in
// because the state lives on the main view.
import { MAX_IMAGE_DATA_URL_CHARS, toPublicImageAttachment, toPublicImageAttachments } from './annotation.js';

const isAudio = file => /^audio\/(mpeg|mp3|wav|x-wav|wave)$/i.test(file?.type || '');

// fileToImageAttachment(file) -> Promise<{ type, mimeType, dataUrl, name } | null>
//
// Read a File as a data URL, returning null if the file is not one
// of the supported image types. The dataUrl is the same shape the
// API expects, so the same object can be uploaded as-is.
export function fileToImageAttachment(file, allowAudio = false) {
  return new Promise((resolve, reject) => {
    const audio = allowAudio && isAudio(file);
    if (audio && (!file.size || Math.ceil(file.size / 3) * 4 + file.type.length + 13 > MAX_IMAGE_DATA_URL_CHARS)) return resolve(null);
    if (!file || !audio && !/^image\/(png|jpe?g|webp|gif)$/i.test(file.type || '')) return resolve(null);
    const reader = new FileReader();
    reader.onload = () => resolve({
      type: audio ? 'audio' : 'image',
      mimeType: file.type,
      dataUrl: String(reader.result || ''),
      name: file.name || 'image'
    });
    reader.onerror = () => reject(reader.error || new Error('image read failed'));
    reader.readAsDataURL(file);
  });
}

// addImagesFromFiles(files, { setImageAttachments, setChatStatus, updateChat })
//
// Read a list of files, filter to images, and append the result to
// the image-attachments list (capped at 8). Surface a status pill
// so the user knows something happened. When updateChat is provided,
// the new list is persisted as the chat's image draft.
export async function addImagesFromFiles(files, { setImageAttachments, setChatStatus, updateChat, allowAudio = false }) {
  const selected = Array.from(files || []);
  if (selected.some(f => /^audio\//i.test(f?.type || '') && (!allowAudio || !isAudio(f)))) {
    setChatStatus('Choose WAV or MP3 with a ChatGPT audio model', 'error');
    return;
  }
  const list = selected.filter((f) => isAudio(f) || f && /^image\/(png|jpe?g|webp|gif)$/i.test(f.type || ''));
  if (!list.length) return;
  try {
    const readItems = (await Promise.all(list.slice(0, 8).map(f => fileToImageAttachment(f, allowAudio)))).filter(Boolean);
    const items = readItems.map(toPublicImageAttachment).filter(Boolean);
    if (list.some(isAudio) && items.length !== list.length) {
      setChatStatus('Use up to 8 attachments; audio must be nonempty and under 9 MiB', 'error');
      return;
    }
    if (!items.length) {
      setChatStatus('image is too large', 'error');
      return;
    }
    let full = false;
    setImageAttachments((prev) => {
      if (items.some(a => a.type === 'audio') && prev.length + items.length > 8) { full = true; return prev; }
      const next = prev.concat(items).slice(0, 8);
      if (updateChat) updateChat({ draftAttachments: toPublicImageAttachments(next) }).catch(() => {});
      return next;
    });
    if (full) return setChatStatus('Up to 8 attachments per message', 'error');
    if (items.some(a => a.type === 'audio')) return setChatStatus('audio attached', 'success');
    setChatStatus(
      items.length === 1 ? 'image attached' : (items.length + ' images attached'),
      'success'
    );
  } catch {
    setChatStatus('could not read attachment', 'error');
  }
}

// onComposerPaste(e, handlers)
//
// Paste handler that intercepts image files. preventDefault is only
// called when there is at least one image so a text paste still
// flows through normally.
export function onComposerPaste(e, handlers) {
  const files = e.clipboardData && e.clipboardData.files;
  if (files && Array.from(files).some((f) => /^image\//i.test(f.type || ''))) {
    e.preventDefault();
    addImagesFromFiles(files, handlers);
  }
}

// onImagePickerChange(e, handlers)
//
// Bound to the hidden <input type="file" accept="image/*">. The
// value is cleared inside `send()` (so this handler doesn't need
// to); clearing here would race with send()'s later reset.
export function onImagePickerChange(e, handlers) {
  addImagesFromFiles(e.currentTarget.files, handlers);
}

// removeImageAttachment(idx, setImageAttachments, updateChat)
export function removeImageAttachment(idx, setImageAttachments, updateChat) {
setImageAttachments((prev) => {
const next = prev.filter((_, i) => i !== idx);
if (updateChat) updateChat({ draftAttachments: toPublicImageAttachments(next) }).catch(() => {});
return next;
});
}
