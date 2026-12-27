// The write queue serializes this browser's edits, not edits from tools or
// other tabs. Only a snapshot actually adopted by the composer can seed a
// replacement. In particular a title refresh is not a new attachment base.
export function createAttachmentDraft() {
  let saved = [], revision = null, pending = 0;
  // Additions not visible yet when a later optimistic save was queued.
  let extras = [];
  function adopt(chat) {
    saved = chat.draftAttachments || [];
    revision = chat.draftAttachmentsRevision ?? null;
  }
  return {
    get pending() { return pending > 0; },
    adopt,
    enqueue(patch, send, publish) {
      pending++;
      return async () => {
        try {
          const local = patch.draftAttachments || [];
          // Rebase only append-only conflicts. Never retry a send's clear
          // with a new token: the user hasn't seen the new attachments.
          let candidate = local.concat(extras);
          let conflict;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (candidate.length > 8) {
            return { status: 409, body: { error: 'Draft full. Saved attachments restored; remove one and try again.' } };
            }
            if (patch.draftAttachments === null && extras.length) break;
            const response = await send({ ...patch, draftAttachments: candidate.length ? candidate : patch.draftAttachments,
              draftAttachmentsRevision: revision });
            if (response.status === 200) {
              adopt(response.body.chat);
              return response;
            }
            const chat = response.body?.chat;
            if (response.status !== 409 || response.body?.code !== 'EDRAFTCONFLICT' || !chat) return response;
            conflict = response;
            const latest = chat.draftAttachments || [];
            if (latest.length <= saved.length || !saved.every((a, i) => sameAttachment(a, latest[i]))) break;
            const additions = latest.slice(saved.length);
            extras = extras.concat(additions);
            candidate = candidate.concat(additions);
            adopt(chat);
          }
          return conflict || { status: 409, body: { error: 'Draft attachments changed. Review the draft and try again.' } };
        } finally {
          // A queued snapshot was built before these additions were known.
          // Carry them forward until the last write, even on navigation.
          pending--;
          if (!pending && extras.length) {
            const additions = extras;
            extras = [];
            publish(additions, saved);
          }
        }
      };
    }
  };
}

function sameAttachment(a, b) {
  return a && b && a.type === b.type && a.mimeType === b.mimeType && a.name === b.name && a.dataUrl === b.dataUrl;
}
