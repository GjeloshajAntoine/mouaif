'use strict';

// Agent files — well-known instruction files at the project root that
// coding assistants read (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md).
//
// When enabled for a chat, the content of every agent file found at the
// project root is injected into the upstream system context, after the
// prompt-size profile and before the custom prompt. Each file rides as
// its own `system` message so the model can see the file boundary.
//
// Discovery is read-only: we never create, modify, or delete these files.
// Missing files are silently skipped. Files larger than MAX_BYTES are
// truncated so a huge AGENTS.md does not blow the context budget.
//
// Public surface:
//   DEFAULT_AGENT_FILE_NAMES         : ordered list of basenames we look for
//   MAX_BYTES                        : per-file size cap (default 64 KiB)
//   discover(projectDir, names?)     -> [{ name, absPath, size, entry }]
//   match(projectDir, names)         -> { [entry]: [{ name, size }] }
//   isPattern(name)                  -> boolean
//   load(projectDir)                 -> [{ name, role, content }]
//   isEnabledForChat(chat)           -> boolean
//   resolveEnabled({chat, projectDir}) -> boolean
//   resolveFileNames({chat, projectDir}) -> string[]
//   chatDisabledNames(chat)          -> Set<string>
//   resolveActiveFileNames({chat, projectDir}) -> string[]

const fs = require('fs');
const path = require('path');
const settings = require('./settings.js');

// Basenames we look for, in priority order. First match wins per slot;
// all matches are injected (they are complementary, not exclusive).
// The project-level `agentFileNames` setting can override this list.
const DEFAULT_AGENT_FILE_NAMES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.github/copilot-instructions.md'
];

// A name with `*` or `?` is a pattern matched against project-relative
// paths: `*` and `?` stay inside one folder, `**` spans folders, and
// `**/` also matches the project root (`**/AGENTS.md` finds the root
// file too). The walk skips the same build and VCS folders as the file
// browser, and each pattern stops at MAX_MATCHES files so a broad one
// like `**/*.md` cannot flood the context.
const MAX_MATCHES = 20;
const MAX_WALK_ENTRIES = 20000;
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.mouaif', 'dist', 'build', '.next',
  '.cache', '.parcel-cache', '.turbo', '.vercel', '.nuxt',
  'coverage', '.pytest_cache', '__pycache__', 'target'
]);

function isPattern(name) {
  return /[*?]/.test(String(name || ''));
}

function patternToRegExp(pattern) {
  let src = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { i++; src += '(?:.*/)?'; } else src += '.*';
    } else if (c === '*') src += '[^/]*';
    else if (c === '?') src += '[^/]';
    else if ('.+^$()|{}[]\\'.includes(c)) src += '\\' + c;
    else src += c;
  }
  return new RegExp('^' + src + '$');
}

// The project's files as [{ rel, absPath, size }], walked once per call.
function walkFiles(projectDir) {
  const out = [];
  let seen = 0;
  const stack = [''];
  while (stack.length && seen < MAX_WALK_ENTRIES) {
    const rel = stack.pop();
    let names;
    try { names = fs.readdirSync(path.join(projectDir, rel)); } catch { continue; }
    names.sort();
    for (const n of names) {
      if (++seen > MAX_WALK_ENTRIES) break;
      if (SKIP_DIRS.has(n)) continue;
      const childRel = rel ? rel + '/' + n : n;
      const absPath = path.join(projectDir, childRel);
      let st;
      try { st = fs.statSync(absPath); } catch { continue; }
      if (st.isDirectory()) stack.push(childRel);
      else if (st.isFile()) out.push({ rel: childRel, absPath, size: st.size });
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

// Normalize a pattern: forward slashes, no leading `./` or `/`. A pattern
// that climbs out of the project (`..`) matches nothing.
function cleanPattern(name) {
  const p = String(name).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  return p.split('/').includes('..') ? null : p;
}

// Per-file size cap. Files larger than this are truncated to the cap
// with a trailing note so the model knows it is not the whole file.
const MAX_BYTES = 64 * 1024;

// resolveFileNames({ chat, projectDir }) -> string[]
//
// Return the list of basenames to look for. Resolution order:
//   1. project.agentFileNames (array of strings) — explicit override
//   2. DEFAULT_AGENT_FILE_NAMES
// This is the full list a chat can pick from. The chat's own per-file
// opt-outs (`disabledAgentFiles`) are applied by resolveActiveFileNames.
function resolveFileNames({ chat, projectDir }) {
  void chat;
  if (projectDir) {
    try {
      const project = settings.getProject(projectDir);
      if (project && Array.isArray(project.agentFileNames)) {
        const names = project.agentFileNames.map(String).filter(Boolean);
        if (names.length) return names;
      }
    } catch { /* fall through to default */ }
  }
  return DEFAULT_AGENT_FILE_NAMES.slice();
}

// chatDisabledNames(chat) -> Set<string>
//
// The agent files this chat switched off one by one (`disabledAgentFiles`
// on the chat record). Anything that is not a list of names is ignored.
function chatDisabledNames(chat) {
  const list = chat && Array.isArray(chat.disabledAgentFiles) ? chat.disabledAgentFiles : [];
  return new Set(list.map((n) => String(n)).filter(Boolean));
}

// resolveActiveFileNames({ chat, projectDir }) -> string[]
//
// The names to inject for this chat: the project/default list minus the
// chat's per-file opt-outs. Whether anything is injected at all is still
// resolveEnabled's call.
function resolveActiveFileNames({ chat, projectDir }) {
  const off = chatDisabledNames(chat);
  const names = resolveFileNames({ chat, projectDir });
  // Patterns are expanded here so a chat can switch off one matched file:
  // the opt-outs hold file paths, the way the chat card lists them.
  if (projectDir && names.some(isPattern)) {
    return discover(projectDir, names).map((f) => f.name).filter((name) => !off.has(name));
  }
  return names.filter((name) => !off.has(name));
}

// discover(projectDir, names?) -> [{ name, absPath, size, entry }]
//
// Return the agent files that exist in the project. Missing files are
// skipped silently. The result is ordered by the names list so the most
// specific file (AGENTS.md) is first; a pattern adds its matches in path
// order, and a file already added by an earlier entry is not repeated.
// `name` is the file's project-relative path and `entry` the list entry
// that found it. If no names are given the project-level/default list is
// used.
function discover(projectDir, names) {
  if (!projectDir || typeof projectDir !== 'string') return [];
  // An explicit list is used as given, even when empty (a chat that
  // switched every file off); only a missing list falls back.
  const list = Array.isArray(names) ? names : resolveFileNames({ projectDir });
  const out = [];
  const added = new Set();
  let files = null;
  for (const entry of list) {
    if (isPattern(entry)) {
      const pattern = cleanPattern(entry);
      if (!pattern) continue;
      if (!files) files = walkFiles(projectDir);
      const re = patternToRegExp(pattern);
      let n = 0;
      for (const f of files) {
        if (n >= MAX_MATCHES) break;
        if (!re.test(f.rel)) continue;
        n++;
        if (added.has(f.rel)) continue;
        added.add(f.rel);
        out.push({ name: f.rel, absPath: f.absPath, size: f.size, entry });
      }
      continue;
    }
    const absPath = path.join(projectDir, entry);
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile() || added.has(entry)) continue;
      added.add(entry);
      out.push({ name: entry, absPath, size: st.size, entry });
    } catch { /* missing or unreadable — skip */ }
  }
  return out;
}

// match(projectDir, names) -> { [entry]: [{ name, size }] }
//
// What each list entry finds, for the settings page: a plain name maps
// to itself when the file exists, a pattern to its matches (at most
// MAX_MATCHES). Unlike discover, a file found by two entries is listed
// under both, so each row can say what it matches.
function match(projectDir, names) {
  const out = {};
  for (const entry of names) {
    out[entry] = discover(projectDir, [entry]).map((f) => ({ name: f.name, size: f.size }));
  }
  return out;
}

// load(projectDir, names?) -> [{ name, role, content }]
//
// Read every discovered agent file and return it as a system-message
// payload. Files larger than MAX_BYTES are truncated. Unreadable files
// are skipped. The content is wrapped in a small header so the model
// knows which file it came from. If no names are given the
// project-level/default list is used.
function load(projectDir, names) {
  const files = discover(projectDir, names);
  const out = [];
  for (const f of files) {
    let text;
    try {
      const buf = fs.readFileSync(f.absPath);
      if (buf.length > MAX_BYTES) {
        text = buf.slice(0, MAX_BYTES).toString('utf8')
          + '\n\n[... truncated at ' + MAX_BYTES + ' bytes ...]';
      } else {
        text = buf.toString('utf8');
      }
    } catch { continue; }
    if (!text.trim()) continue;
    out.push({
      name: f.name,
      role: 'system',
      content: 'Project agent instructions from ' + f.name + ':\n\n' + text
    });
  }
  return out;
}

// isEnabledForChat(chat) -> boolean
//
// Per-chat toggle. The chat record carries an `agentFiles` field:
//   true  -> inject agent files
//   false -> do not inject
//   undefined / null -> fall through to the profile default
// The profile default is: very-small = OFF, average/extensive/chat = ON.
function isEnabledForChat(chat) {
  if (!chat || typeof chat !== 'object') return true;
  if (chat.agentFiles === false) return false;
  if (chat.agentFiles === true) return true;
  // No explicit per-chat choice: fall back to the prompt-size profile.
  // very-small is meant to be the tightest context, so agent files are
  // off there. average, extensive, and chat get them by default.
  const size = chat.promptSize || 'average';
  return size !== 'very-small';
}

// resolveEnabled({ chat, projectDir }) -> boolean
//
// Full resolution: project-level gate -> per-chat override -> profile default.
// The project-level setting is the master switch: if it is explicitly `false`
// agent files are disabled regardless of the per-chat toggle. The per-chat
// toggle can only *disable* (set to false) when the project has it on.
// If neither is explicitly set the profile default applies.
function resolveEnabled({ chat, projectDir }) {
  // 1. Project-level master switch
  if (projectDir) {
    try {
      const project = settings.getProject(projectDir);
      if (project && typeof project.agentFiles === 'boolean') {
        if (project.agentFiles === false) return false;       // locked off
        // project is true — per-chat can still override to false
        if (chat && chat.agentFiles === false) return false;
        return true;
      }
    } catch { /* fall through */ }
  }
  // 2. Per-chat explicit (no project-level setting)
  if (chat && typeof chat.agentFiles === 'boolean') return chat.agentFiles;
  // 3. Profile default
  return isEnabledForChat(chat);
}

module.exports = {
  DEFAULT_AGENT_FILE_NAMES,
  MAX_BYTES,
  MAX_MATCHES,
  match,
  isPattern,
  discover,
  load,
  isEnabledForChat,
  resolveEnabled,
  resolveFileNames,
  chatDisabledNames,
  resolveActiveFileNames
};
