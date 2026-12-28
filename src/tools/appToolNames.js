'use strict';

// Ordinary native functions. Metadata is shared by registration, schemas,
// prompt allowlists and the one-time migration of the retired action tool.
const DEFINITIONS = Object.freeze({
  list_chats: { action: 'list', source: 'chats', description: 'List this project’s chats, newest first, with bounded draft previews.', keys: ['limit'] },
  get_chat: { action: 'get', source: 'chats', description: 'Read a chat. With includeMessages: true, also returns a page of messages; truncated ones report truncated: true and totalChars. Pass seq to read one message in full.', keys: ['chatId', 'includeMessages', 'messageLimit', 'beforeSeq', 'seq', 'offset', 'limit'] },
  create_chat: { action: 'create', source: 'chats', description: 'Create a chat with an optional title, draft and model. Does not start an AI turn; use start_chat for that.', keys: ['title', 'draft', 'providerId', 'modelId'] },
  update_chat: { action: 'update', source: 'chats', description: 'Update a chat’s title, draft, model, custom prompt or prompt-size profile. A model change applies to the next turn.', keys: ['chatId', 'title', 'draft', 'providerId', 'modelId', 'subagentProviderId', 'subagentModelId', 'promptId', 'promptSize'], required: ['chatId'] },
  change_working_folder: { action: 'working_folder', source: 'chats', description: 'Change the folder a chat’s shell and file tools work in. The folder must already exist: this tool never creates one and never runs Git. For a new workspace or worktree, first create it under .mouaif/workspaces/<name> with an authorized shell command (never outside the project unless asked), then select it. Chat storage, permissions and project configuration stay in the original project.', keys: ['chatId', 'directory'], required: ['directory'] },
  search_models: { action: 'model_search', source: 'chats', description: 'Search project models and configured providers’ live catalogs. Returns providerId/modelId pairs for create_chat, update_chat or subagent, whether each is pinned and when it was last used, and any provider failures.', keys: ['query', 'providerId', 'limit', 'offset', 'includeLive', 'only'] },
  start_chat: { action: 'start', source: 'chats', description: 'Send a prompt to an existing chat and start its AI response in the background. Returns before the response exists; read it later with get_chat (includeMessages: true). For a new chat, call create_chat first.', keys: ['chatId', 'content'], required: ['chatId', 'content'] },
  delete_chat: { action: 'delete', source: 'chats', description: 'Permanently delete a chat and its transcript. Without confirm: true it deletes nothing and returns an ECONFIRM error naming the chat, so you can check it is the right one.', keys: ['chatId', 'confirm'], required: ['chatId'] },
  search_chats: { action: 'search', source: 'chats', description: 'Search this project’s chat titles, drafts, and message text.', keys: ['query', 'limit'], required: ['query'] },
  attach_chat_image: { action: 'attach', source: 'chats', description: 'Add an image to a chat’s draft, or append it as a user message. Does not start an AI turn.', keys: ['chatId', 'path', 'target', 'content'], required: ['path'] },
  list_chat_attachments: { action: 'list_attachments', source: 'chats', description: 'List a chat’s draft, message and subagent-generated images as metadata and imageRef values, without pixels. For the current chat, use export_artifact with imageRef and path to save an image as a file, or pass references to subagent.images.', keys: ['chatId', 'limit', 'beforeSeq'] },
  list_artifacts: { action: 'artifact_list', source: 'chats', description: 'List this chat’s artifacts, or the shared ones with prefix "project/". Refer to one as @artifact:<name> in messages and artifact:<name> in file tools and apps. If it has no path, use export_artifact for shell access.', keys: ['prefix'] },
  read_artifact: { action: 'artifact_read', source: 'chats', description: 'Read an artifact: text in pages, a PNG, JPEG, WebP or GIF as the picture. For another binary one use its `path`, or export_artifact if it has none.', keys: ['name', 'offset', 'limit'], required: ['name'] },
  save_artifact: { action: 'artifact_save', source: 'chats', description: 'Create or replace an artifact from content or a file. Apps linking artifact:<name> reload.', keys: ['name', 'content', 'path', 'description'], required: ['name'] },
  delete_artifact: { action: 'artifact_delete', source: 'chats', description: 'Permanently delete an artifact. Deleting a shared one affects all project chats.', keys: ['name'], required: ['name'] },
  export_artifact: { action: 'artifact_export', source: 'chats', description: 'Copy an artifact or attached image to a new file in the working folder for commands and file tools. Provide path and exactly one of name (artifact) or imageRef (current chat image from list_chat_attachments). Always asks for approval and never replaces a file.', keys: ['name', 'imageRef', 'path'], required: ['path'] },
  show_chat_app: { action: 'app_create', source: 'chats', description: 'Show an interactive single-file HTML or browser-JS app in this chat, such as a calculator, visualization, form or dashboard. Pick one mode: `source` + `filename` creates an app; `path` + `source` updates one in place; `path` alone opens it; `path` + `relink` swaps linked artifacts; `message` sends text to the app already shown; `request` prepares an unsent dev draft.', keys: ['name', 'path', 'filename', 'source', 'relink', 'message', 'request', 'inline'] },
  get_settings: { action: 'settings_get', source: 'mouaif', description: 'Read app or project settings. Credentials are redacted.', keys: ['scope', 'keys'], required: ['scope'] },
  update_settings: { action: 'settings_update', source: 'mouaif', description: 'Merge a patch into app or project settings, or remove project keys. Credentials are not writable.', keys: ['scope', 'patch', 'unset'], required: ['scope'] },
  list_projects: { action: 'project_list', source: 'mouaif', description: 'List registered projects with their names, paths, and costs.', keys: [] }
});
const TOOL_NAMES = Object.freeze(Object.keys(DEFINITIONS));
// Schemas that exist only so a retired shape still validates and migrates.
// They are never advertised, never listed in TOOL_NAMES (so selection,
// families and the action->name migration map stay legacy-free) and never
// reachable through runAppTool. `change_working_folder` used to take a
// `chatId` argument; the tool now owns its chat, and this row keeps
// `migrateAppTools` rewriting the old `mouaif:working_folder` permission row
// onto the live definition. The live `change_working_folder` accepts `chatId`
// again, but the legacy row stays: dropping it would change the migration map
// and stop `mouaif:working_folder` permission rows from being rewritten.
//
// `get_app_info` was list_features plus a list of these tool names, and was
// folded into list_features. Its row keeps the 2026-10-01 migration mapping
// `mouaif:info` as it did; the 2026-10-30 migration then renames the stored
// `get_app_info` rows to list_features.
const LEGACY_DEFINITIONS = Object.freeze({
  change_working_folder: { action: 'working_folder', source: 'chats', description: 'Legacy schema for change_working_folder.', keys: ['chatId', 'directory'] },
  get_app_info: { action: 'info', source: 'mouaif', description: 'Legacy schema for get_app_info, now list_features.', keys: [] }
});
module.exports = { DEFINITIONS, TOOL_NAMES, LEGACY_DEFINITIONS };
