# File tagging — annotate project files and inject them into a chat

## Overview

A user can attach **tags** to files inside a project. When a chat is sent, every tagged file is included in the upstream request as a synthetic message carrying the file's content (or a path/line-range excerpt) and the tags that pulled it in. Tags live in `<projectDir>/.mouaif.json` so the user can commit them with the project and edit them by hand. The picker is mobile-first: a list of files, a per-file tag chip strip, and an "Include in chat" toggle.

## Usage

### Tagging a file

From the project card's options menu or **Settings → This project → File tags**, the user opens **File tags** and sees every scanned project file. Each row shows the file name prominently and its project-relative folder underneath; root files show **Project root**. Binary files are labeled and cannot be newly tagged.

- **Tags** — type a name and press `,` or `Enter`. Tap a chip’s `×` to remove that tag, or **Remove** beside the file name to clear its whole tagging entry. This does not delete the file.
- **Excerpt** — the user can pin a specific line range (start/end inclusive) instead of including the whole file. Empty excerpt means "whole file."
- **Include in chat** — a single switch, on by default. Off means the file stays tagged but is not auto-injected into new messages; it can still be referenced explicitly with `@path/to/file` in the composer.

Tags are project-scoped. A tag named `api` on `src/api/users.js` is a different annotation from a tag named `api` on `frontend/api.js`; the chat injects both, each with its own context.

### In a chat

When the user sends a message, the server pre-appends the tagged files to the upstream `messages` array, before the user's history. A file `@`-mentioned in the message is sent right before that message instead, and later turns replay it there as it was sent. The shape of each injected message is:

```js
{
  role: 'system',                     // or 'user' if the user explicitly @-referenced the file
  content:
    '# File: src/api/users.js\n' +
    '# Tags: api, auth\n' +
    '# Excerpt: 1-120\n' +
    '\n' +
    '<file contents or excerpt>'
}
```

The leading header block lets the model reason about provenance. The role is `system` by default (the tagged files are project context); when the user types `@src/api/users.js` in the composer, the role is `user` so the model treats it as a direct reference. When that file is already included as project context, a short note points to it instead of sending it twice.

An `@` mention does not require a tag. Mentioning a file that has **no tag entry** attaches it too, in full, with a `# Tags: (none)` header and the `user` role. Every text file is attached this way, not only source code: a file counts as text when its extension is on the allowlist or its first 8 KB contain no NUL byte and few control characters (`LICENSE`, `data.csv`, `icon.svg`). Binary files are never attached. A mentioned file above the size cap (tagged without an excerpt, or untagged) is replaced by a short `# Not attached: … exceeds the …-byte mention limit` note, so the model knows to read it with a file tool.

A bare basename mention — `@users.js` instead of the full path — is also accepted. `parseReferences` resolves it against the tagged map first and the on-disk scan second, so `@users.js` promotes `src/api/users.js` when that basename is unambiguous (an ambiguous basename resolves to the shortest path rather than being dropped, and a mention with no match at all is silently ignored).

## Behavior

- **Storage: per-project `.mouaif.json`.** New top-level key `tags`, shaped exactly like the GET response above. The file is rewritten on every PUT; the scan and DELETE endpoints do not touch the map.
- **Path normalization.** Paths are stored as POSIX-style relative paths from the project root (`src/api/users.js`, never `src\\api\\users.js`). The chat loader resolves them with `path.join(projectDir, rel)` and refuses anything that escapes the project root (`..` segments or absolute paths yield `EOUTSIDE_PROJECT`).
- **Excerpt format.** `{ start, end }` are 1-indexed inclusive line numbers. An absent excerpt means the whole file; `{ start: 2, end: 2 }` injects line 2.
- **File size cap.** Files above a soft cap (default 256 KB, configurable via `app.fileTagMaxBytes`) are not auto-injected; the tagged entry stays in the project file with `includeInChat: false` and a `note: "exceeds fileTagMaxBytes"`. The user can pin a smaller excerpt to bypass the cap.
- **Hidden content.** Injected bodies (tagged or mentioned) use the same **Hide file content** redaction as `read_file`. Hidden lines and character spans become `[hidden]`, and excerpt line numbers match the file on disk.
- **Stale path handling.** If a tagged file is moved, renamed, or deleted, the entry is kept (the user may be in the middle of a refactor) but is silently skipped at injection time. The UI shows a `missing` badge on stale entries and offers a "Remove" action.
- **Commit-friendliness.** Because the tag map lives in `.mouaif.json`, the user can `git add` it next to the source. The chat injects the current working-tree version of each file at message-send time, not whatever was committed.
- **No tags on a missing project.** Tag CRUD requires the project to be registered; a PUT against an unregistered project returns `404`.
- **No project, no page.** Opened with neither a project path nor an id, **File tags** says **No project selected** and offers the project picker instead of an empty list and a Scan button with nothing to scan.
- **Binary files are out.** The scan filters by extension (configurable; defaults to a text-friendly list: `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.json`, `.json5`, `.md`, `.txt`, `.py`, `.rb`, `.go`, `.rs`, `.java`, `.kt`, `.swift`, `.c`, `.h`, `.cpp`, `.hpp`, `.css`, `.scss`, `.less`, `.html`, `.vue`, `.svelte`, `.astro`, `.yml`, `.yaml`, `.toml`, `.sh`, `.sql`, `.graphql`, `.gql`, `.proto`, `.ini`, `.conf`, `.cfg`, `.env`, `.lock`, `.map`, `.log`, `.lua`, `.pl`, `.pm`, `.r`, `.jl`, `.dart`, `.zig`, `.ex`, `.exs`, `.erl`, `.hrl`, `.fs`, `.fsx`, `.ml`, `.clj`, `.cljs`, `.scala`, `.groovy`, `.gradle`, `.tf`, `.hcl`, `.pug`, `.jade`, `.ejs`, `.hbs`, `.mustache`, `.tpl`, `.gitignore`, `.gitattributes`, `.editorconfig`, `.eslintrc`, `.prettierrc`, `.babelrc`, `.npmrc`, `.nvmrc`, `.yarnrc`, `.dockerignore`, `.gitmodules`, `.htaccess`, `.dockerfile`, `.makefile`). The check is against the file's **extension**, never the whole name, so dotted base names (`App.vue`, `webpack.config.js`) are never mistaken for extensionless binaries; extensionless build files (`Makefile`) are classified via the allowlist too. A file whose extension is not on the list is sniffed: the scan reads its first 8 KB and treats it as text unless it has a NUL byte or more than 10% control characters. Common binary extensions (images, archives, fonts, media, compiled objects) skip the sniff. Only files that fail it show up as `binary: true` and cannot be tagged or attached.

## Related

- [docs/features/folder-picker.md](./folder-picker.md) — the same home-allowlist rules.
- [docs/features/custom-prompts.md](./custom-prompts.md) — tags and prompts compose: a tagged file can sit under a custom system prompt in the same upstream array.
- [docs/features/chat-ui.md](./chat-ui.md) — composer and message rendering.
