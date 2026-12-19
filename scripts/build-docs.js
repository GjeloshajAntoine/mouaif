// scripts/build-docs.js
// Build a static HTML site from docs/. No external dependencies; CommonJS so
// it runs under plain `node` like every other script in this repo.
//
// Source layout (public site — everything a user of the tool may see):
//   docs/features/<slug>.md   -> docs-dist/features/<slug>.html
//   docs/features/_<x>.md     -> skipped (templates / drafts)
//   landing page + documentation index -> markup in this file (buildLandingPage,
//   buildDocumentationPage); the public guide list is PUBLIC_GUIDE_SLUGS.
//
// Maintainer-only pages. These document the code and the architectural
// decisions, so they are written to docs-dist/ ONLY with --with-internal and
// are never linked from the public navigation:
//   docs/decisions.md         -> docs-dist/decisions.html
//   docs/agent/features/*.md  -> docs-dist/agent/<slug>.html + agent-notes.html
//
// Output layout (public build):
//   docs-dist/
//     index.html                  (presentation landing page)
//     documentation.html          (public guide index)
//     assets/site.css
//     features/<slug>.html
//     features/images/...          (recursively copied from docs/features/images/)
//
// Usage:
//   node scripts/build-docs.js                   # public site only
//   node scripts/build-docs.js --with-internal   # + decisions and agent notes
//   node scripts/build-docs.js --out <dir>       # write somewhere else
//   # or
//   npm run docs:build            / npm run docs:build:internal
//
// The published site is a branch deploy served from docs/ on master (GitHub
// Pages, "Deploy from a branch"). This script only renders; scripts/
// publish-docs.js builds into a scratch dir and copies the public output into
// docs/ itself. docs-dist/ is a local inspection target only.
//
// The renderer is intentionally small and safe for innerHTML: every text node
// is HTML-escaped before inline patterns are re-introduced. It is not a full
// CommonMark implementation — it covers the subset used by docs/:
//   - ATX headings (# … ######) with stable slug anchors
//   - fenced code blocks (3+ backticks OR tildes, matched by the same fence
//     length, so 4-backtick wrappers around 3-backtick bodies render correctly)
//   - blockquotes (> …)
//   - ordered (1. …) and unordered (- / * / +) lists, with one or more
//     levels of nesting (a deeper-indented list starts a nested <ul>/<ol>)
//   - GFM-style tables (| … | header | … |, | --- | … | separator, body rows)
//     with `:`-marked column alignment
//   - paragraphs and <br> for hard line breaks
//   - inline: **bold**, *italic*, ~~strike~~, `code`, [text](url), ![alt](url)
//     and image/link titles (`[text](url "title")`)

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const OUT_DIR = path.join(ROOT, 'docs-dist');
const PUBLIC_GUIDE_SLUGS = ['getting-started', 'cli-commands', 'authentication', 'app-abilities', 'draft-craft'];
// Short labels for the top navigation; the sidebar uses each page's H1.
const PUBLIC_GUIDE_TITLES = {
  'getting-started': 'Getting started',
  'cli-commands': 'CLI',
  authentication: 'Authentication',
  'app-abilities': 'App abilities',
  'draft-craft': 'Draft Craft'
};
// Feature pages that were merged into another page. GitHub Pages has no
// server-side redirects, so the build writes a tiny features/<old>.html that
// forwards to the new page and keeps old links and bookmarks working.
const REDIRECTED_SLUGS = {
  // The former auth.md (provider credentials) moved out of authentication.md
  // into its own providers.md page; access-authentication.md stayed behind and
  // is now the whole of authentication.md.
  'auth': 'providers',
  'access-authentication': 'authentication'
};
// Set by main(). When false (the default, published build) the maintainer
// pages are not written and links to them are rendered as plain text.
let includeInternalPages = false;
// Absolute origin the published site is served from. Link previews (og:image,
// twitter:image) are read by scrapers that fetch the page out of context, so
// those URLs must be absolute — a relative one is simply ignored. GitHub Pages
// for a project repo lives under /<repo>/, so the repository name is part of
// the origin. A CNAME domain would change it: edit this one line.
const SITE_ORIGIN = 'https://gjeloshajantoine.github.io/mouaif';
// Every phone capture is shot at 390 × 700 @2x (see capture-landing-shots.js).
// The real size is declared on og:image:width/height so a first-fetch scraper
// does not have to download the PNG to lay out its card.
const PREVIEW_IMAGE_WIDTH = 780;
const PREVIEW_IMAGE_HEIGHT = 1400;
// GitHub Pages serves only docs/, so a link to a repository file outside the
// built site (src/…, scripts/…, .github/…, docs/README.md) is sent to the file
// on GitHub instead of a relative path that would 404 on the published site.
const SOURCE_BRANCH = 'master';
const REPO_URL = repoUrl();
// `owner/repo`, the label the landing page's GitHub button shows beside the
// mark, so a reader sees the repository they are about to open.
const REPO_SLUG = REPO_URL ? REPO_URL.replace(/^https:\/\/github\.com\//, '') : '';
const REPO_BLOB_BASE = REPO_URL ? REPO_URL + '/blob/' + SOURCE_BRANCH + '/' : '';

// The repository URL from package.json, normalized to a plain
// https://github.com/<owner>/<repo> link (or '' when it is not a GitHub repo).
function repoUrl() {
  let url = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    url = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository && pkg.repository.url) || '';
  } catch (_e) {
    return '';
  }
  url = url.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/');
  return /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(url) ? url : '';
}

// ---- Markdown renderer ------------------------------------------------

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(s) {
  return escapeHtml(s);
}

// Inline pass. Operates on already-escaped text.
function renderInline(text, ctx) {
  let s = text;
  // Inline code: extract into placeholders so the bold/italic/strike
  // passes below do not touch the contents (e.g. `**not bold**`), and the
  // link / image passes do not turn a literal `[text](url)` into an anchor.
  const codeStash = [];
  // A run of N backticks closes on the next run of exactly N, so a double-
  // backtick span can hold a single backtick; one padding space is trimmed.
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks, code) => {
    const idx = codeStash.length;
    const inner = /^ [\s\S]* $/.test(code) && code.trim() ? code.slice(1, -1) : code;
    codeStash.push('<code>' + inner + '</code>');
    return '\u0000CODE' + idx + '\u0000';
  });
  // Images first (before links so ![…](…) wins). Match the title
  // separator in either raw `"` (if the input didn't go through the
  // escaper, e.g. when renderInline is called on raw text) or the
  // escaped form `&quot;` (the normal case after escapeHtml).
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+(?:"([^"]*)"|&quot;([^&]*)&quot;))?\)/g,
    (_m, alt, url, t1, t2) => {
      const title = t1 != null ? t1 : (t2 != null ? t2 : '');
      const safeUrl = sanitizeUrl(url, ctx);
      if (!safeUrl) return escapeHtml(alt);
      return '<img src="' + escapeAttr(safeUrl) + '" alt="' + escapeAttr(alt) + '"' +
        (title ? ' title="' + escapeAttr(title) + '"' : '') + ' loading="lazy" />';
    });
  // Links: [text](url) — also support a "title" after the url in quotes.
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+(?:"([^"]*)"|&quot;([^&]*)&quot;))?\)/g,
    (_m, label, url, t1, t2) => {
      const title = t1 != null ? t1 : (t2 != null ? t2 : '');
      const safeUrl = sanitizeUrl(url, ctx);
      if (!safeUrl) return escapeHtml(label);
      const isExternal = /^[a-z][a-z0-9+.-]*:/i.test(safeUrl) && !safeUrl.startsWith('docs/');
      const attrs = ' href="' + escapeAttr(safeUrl) + '"' +
        (title ? ' title="' + escapeAttr(title) + '"' : '') +
        (isExternal ? ' target="_blank" rel="noopener noreferrer"' : '');
      return '<a' + attrs + '>' + label + '</a>';
    });
  // Strikethrough, then bold, then italic. The italic rules require the
  // delimiter to be preceded by a non-letter (or BOL) and followed by a
  // non-letter (or EOL); that stops `snake_case` identifiers inside a
  // paragraph from being half-italicised.
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_\w])_([^_\s][^_\n]*?)_(?!\w)/g, '$1<em>$2</em>');
  // Restore inline code spans.
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, n) => codeStash[Number(n)]);
  return s;
}

// Decide whether a URL is safe to render as href / src.
//   - Reject anything that isn't a relative path, a fragment, or a
//     http(s)/mailto scheme. This blocks javascript:, data:, vbscript:,
//     file:, etc. from slipping into a static doc.
//   - For .md links inside docs/, rewrite to .html so the static site
//     navigates to the generated page instead of the raw source.
//   - In a public build, links to maintainer pages (the decisions log and the
//     agent notes) are dropped, so an anchor to a page that is not published
//     never reaches the site. Returning '' leaves the link label as plain text.
function sanitizeUrl(url, ctx) {
  if (!url) return '';
  // Strip any leading/trailing whitespace and angle brackets already in the
  // text (markdown spec allows <…> wrappers, but they should be inert here).
  url = url.replace(/^<+|>+$/g, '').trim();
  if (!url) return '';
  // Allow in-page anchors.
  if (url.startsWith('#')) return url;
  // Allow http(s) and mailto.
  if (/^(https?:|mailto:)/i.test(url)) return url;
  // Allow protocol-relative URLs only when the scheme is http(s).
  if (url.startsWith('//')) return url;
  // Reject any other explicit scheme.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return '';
  // Pages that know their own source and output paths resolve the target
  // against the repository (see resolveDocLink).
  if (ctx && ctx.srcRel && ctx.outRel) return resolveDocLink(url, ctx);
  // Maintainer pages (decisions log, agent notes) are not part of a public
// build: render the label as plain text instead of a dead href.
if (!includeInternalPages && isMaintainerPagePath(url)) return '';
// Relative path. If it points to a .md file under docs/, rewrite to .html
// (only when we are inside a docs/ page — the caller sets ctx.rewriteMd).
if (ctx && ctx.rewriteMd && /\.md(#|$)/.test(url)) {
url = url.replace(/\.md(?=#|$)/, '.html');
}
return url;
}
// Resolve a relative link written in docs/<ctx.srcRel> for the page written
// at <out>/<ctx.outRel>:
//   - a page or image the build writes -> a relative href to its output file;
//   - a maintainer page in a public build -> '' (the label stays plain text);
//   - any other repository file -> its GitHub URL (or '' with no GitHub remote);
//   - a path that climbs out of the repository -> ''.
function resolveDocLink(url, ctx) {
  const m = /^([^?#]*)([?#].*)?$/.exec(url);
  const rel = m[1];
  const suffix = m[2] || '';
  if (!rel) return url;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname('docs/' + ctx.srcRel), rel));
  if (target === '..' || target.startsWith('../') || path.posix.isAbsolute(target)) return '';
  if (!fs.existsSync(path.join(ROOT, target))) {
    process.stderr.write('[docs] warning: docs/' + ctx.srcRel + ' links to missing ' + target + '\n');
  }
  const out = outputPathFor(target);
  if (out === null) return '';
  if (out) {
    const from = path.posix.dirname(ctx.outRel);
    return path.posix.relative(from, out) + suffix;
  }
  return REPO_BLOB_BASE ? REPO_BLOB_BASE + target.replace(/\/$/, '') + suffix : '';
}

// The site-relative output path the build writes for a repository path, null
// for a maintainer page left out of this build, or undefined when the file is
// not part of the site at all.
function outputPathFor(target) {
  let m = /^docs\/features\/([^/_][^/]*)\.md$/.exec(target);
  if (m && REDIRECTED_SLUGS[m[1]]) return 'features/' + REDIRECTED_SLUGS[m[1]].replace(/(#|$)/, '.html$1');
  if (m) return 'features/' + m[1] + '.html';
  if (/^docs\/features\/images\/./.test(target)) return target.slice('docs/'.length);
  if (target === 'docs/decisions.md') return includeInternalPages ? 'decisions.html' : null;
  m = /^docs\/agent\/features\/([^/]+)\.md$/.exec(target);
  if (m) return includeInternalPages ? 'agent/' + m[1] + '.html' : null;
  if (target === 'docs/agent' || target.startsWith('docs/agent/')) return includeInternalPages ? undefined : null;
  return undefined;
}

// True for a relative target inside docs/agent/... or the decisions log.
function isMaintainerPagePath(url) {
const p = url.replace(/^\.\//, '');
return /(^|\/)decisions\.md(#|$)/.test(p) || /(^|\/)agent\//.test(p);
}

// Block parser. Splits the source on blank lines (and a few other block
// boundaries) and dispatches to a per-block renderer.
function renderMarkdown(src, ctx) {
  if (!src) return '';
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines between blocks.
    if (!line.trim()) { i++; continue; }

    // Fenced code block. Match the leading run of ` or ~ (3 or more);
    // the closing fence must use the same char and be at least the same
    // length. Indentation of 0-3 spaces is allowed per CommonMark.
    const fenceMatch = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (fenceMatch) {
      const indent = fenceMatch[1].length;
      const fence = fenceMatch[2];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const info = fenceMatch[3].trim();
      const lang = info.split(/\s+/)[0] || '';
      const codeLines = [];
      i++;
      while (i < lines.length) {
        const closeMatch = new RegExp('^( {0,3})(' + fenceChar + '{' + fenceLen + ',})\\s*$').exec(lines[i]);
        if (closeMatch) { i++; break; }
        // Strip up to `indent` leading spaces from each code line.
        if (lines[i].length >= indent) codeLines.push(lines[i].slice(indent));
        else codeLines.push(lines[i]);
        i++;
      }
      out.push('<pre><code' + (lang ? ' class="language-' + escapeAttr(lang) + '"' : '') + '>' +
        escapeHtml(codeLines.join('\n')) + '</code></pre>');
      continue;
    }

    // ATX heading. The trailing # run and trailing whitespace are stripped.
    const headingMatch = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (headingMatch && !/^#{7,}/.test(line)) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const slug = slugify(text);
      out.push('<h' + level + (slug ? ' id="' + escapeAttr(slug) + '"' : '') + '>' +
        renderInline(escapeHtml(text), ctx) + '</h' + level + '>');
      i++;
      continue;
    }

    // Horizontal rule.
    if (/^ {0,3}([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      out.push('<hr />');
      i++;
      continue;
    }

    // GFM table. Header row, separator row, then zero or more body rows.
    // A row is a `|`-delimited line; a leading/trailing `|` is optional.
    if (isTableStart(lines, i)) {
      const consumed = renderTable(lines, i, out, ctx);
      i += consumed;
      continue;
    }

    // Blockquote (one or more consecutive lines starting with `>`).
    if (/^ {0,3}>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && (/^ {0,3}>/.test(lines[i]) || (quoteLines.length && lines[i].trim() && !isBlockStart(lines[i])))) {
        if (/^ {0,3}>/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^ {0,3}> ?/, ''));
        } else {
          // Lazy continuation inside a blockquote.
          quoteLines.push(lines[i]);
        }
        i++;
      }
      const inner = renderMarkdown(quoteLines.join('\n'), ctx);
      out.push('<blockquote>' + inner + '</blockquote>');
      continue;
    }

    // Ordered list. Detect at any indent so a nested list inside a
    // paragraph or another block is recognised. The actual list parser
    // decides what to do with the indent.
    if (/^\s*\d+\.\s+/.test(line)) {
      i = renderList(lines, i, out, ctx, 'ol', /^\s*(\d+)\.\s+(.*)/);
      continue;
    }

    // Unordered list. Same caveat as above: detect at any indent.
    if (/^\s*[-*+]\s+/.test(line)) {
      i = renderList(lines, i, out, ctx, 'ul', /^\s*[-*+]\s+(.*)/);
      continue;
    }

    // Paragraph. Collect lines until blank line or another block start.
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (isBlockStart(cur)) break;
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length) {
      const html = renderInline(escapeHtml(paraLines.join('\n')), ctx)
        .replace(/\n/g, '<br>');
      out.push('<p>' + html + '</p>');
    }
  }
  return out.join('\n');
}

function isBlockStart(line) {
  // Detect any block-level construct the top-level renderer cares about.
  // List items are detected at ANY indent so a deeply-nested list inside
  // a paragraph or another block is still recognised; the actual list
  // parser decides what to do with the indent.
  return (
    /^ {0,3}```/.test(line) ||
    /^ {0,3}~~~/.test(line) ||
    /^ {0,3}#{1,6}\s+/.test(line) ||
    /^ {0,3}>/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line)
  );
}

function isTableStart(lines, i) {
  // Need at least two more lines (separator) and a header line with `|`.
  if (i + 1 >= lines.length) return false;
  if (!lines[i].includes('|')) return false;
  const sep = lines[i + 1].trim();
  if (!/^\|?\s*:?-{3,}:?(\s*\|\s*:?-{3,}:?)+\s*\|?$/.test(sep)) return false;
  return true;
}

function splitTableRow(line) {
  // Trim leading/trailing whitespace and outer pipes, then split on `|`.
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  // Split on unescaped `|`. The docs don't use `\|` for escapes, so a plain
  // split is enough; we still trim each cell.
  return s.split('|').map((c) => c.trim());
}

function parseTableAlignment(sepCells) {
  return sepCells.map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
}

function renderTable(lines, i, out, ctx) {
  const headerCells = splitTableRow(lines[i]);
  const sepCells = splitTableRow(lines[i + 1]);
  const aligns = parseTableAlignment(sepCells);
  let rows = [];
  let j = i + 2;
  while (j < lines.length && lines[j].trim() && lines[j].includes('|') && !isBlockStart(lines[j])) {
    rows.push(splitTableRow(lines[j]));
    j++;
  }
  const head = headerCells.map((c, idx) =>
    '<th' + (aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '') + '>' +
    renderInline(escapeHtml(c), ctx) + '</th>').join('');
  const body = rows.map((row) => {
    const cells = headerCells.map((_, idx) => {
      const cell = row[idx] != null ? row[idx] : '';
      return '<td' + (aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '') + '>' +
        renderInline(escapeHtml(cell), ctx) + '</td>';
    }).join('');
    return '<tr>' + cells + '</tr>';
  }).join('');
  out.push('<div class="table-wrap"><table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>');
  return j - i;
}

function renderList(lines, i, out, ctx, tagName, itemRe) {
  // Render an ordered or unordered list, supporting one or more levels of
  // nesting. We re-parse the body of each item through renderMarkdown so
  // nested lists, code blocks, etc. all render the same way they would at
  // the top level. The collected item body preserves the original
  // indentation so the recursive call sees a nested list as a nested
  // list, not as a sibling.
  //
  // The `itemRe` regex matches `<indent>(-|\*|\+)<space>...` (or a digit
  // dot for ordered). The loop stops at the first non-blank line that is
  // either a list item at the same or shallower indent (a sibling), or a
  // new block start (heading, fence, blockquote, etc.). A list item at a
  // deeper indent is a nested list and is included in the current item's
  // body so the recursive renderMarkdown call can render it.
  const items = [];
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Blank line: peek ahead. A blank line followed by another list
      // item at the same indent is allowed (and is a list separator);
      // anything else closes the list.
      let k = i + 1;
      while (k < lines.length && !lines[k].trim()) k++;
      if (k >= lines.length) break;
      if (isBlockStart(lines[k])) break;
      if (itemRe.test(lines[k])) { i = k; continue; }
      break;
    }
    const m = itemRe.exec(line);
    if (!m) break;
    const itemIndent = line.length - line.replace(/^\s*/, '').length;
    const itemBody = [m[m.length - 1]];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      const nextIndent = next.length - next.replace(/^\s*/, '').length;
      if (!next.trim()) {
        let k = i + 1;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k >= lines.length) break;
        if (isBlockStart(lines[k])) break;
        if (itemRe.test(lines[k])) {
          const peekIndent = lines[k].length - lines[k].replace(/^\s*/, '').length;
          // A nested list item is at a deeper indent; treat as continuation
          // of the current item. A same-or-shallower-indent list item is
          // a sibling and ends the current item.
          if (peekIndent > itemIndent) {
            itemBody.push('');
            i = k;
            continue;
          }
          break;
        }
        // A non-list, non-block-start line that is at least as indented
        // as the current item is a continuation paragraph; include it.
        const peekIndent2 = lines[k].length - lines[k].replace(/^\s*/, '').length;
        if (peekIndent2 < itemIndent) break;
        itemBody.push('');
        i = k;
        continue;
      }
      if (itemRe.test(next)) {
        // A new list item at a deeper indent is a nested list; keep it.
        // A new list item at the same or shallower indent is a sibling
        // and ends the current item.
        if (nextIndent > itemIndent) {
          itemBody.push(next);
          i++;
          continue;
        }
        break;
      }
      if (isBlockStart(next)) break;
      if (nextIndent < itemIndent) break;
      itemBody.push(next);
      i++;
    }
    const inner = renderMarkdown(itemBody.join('\n'), ctx);
    items.push('<li>' + inner + '</li>');
  }
  out.push('<' + tagName + '>' + items.join('') + '</' + tagName + '>');
  return i;
}

// Heading anchors. Lowercase, ASCII-folded, non-alphanumerics -> `-`, collapse
// repeats, trim. Empty -> empty. Matches what the auto-linker would generate
// for in-page #fragments.
function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

// ---- Site model --------------------------------------------------------

function readDocFile(rel) {
  const abs = path.join(DOCS_DIR, rel);
  return fs.readFileSync(abs, 'utf8');
}

function listFeatureFiles() {
  if (!fs.existsSync(path.join(DOCS_DIR, 'features'))) return [];
  return fs.readdirSync(path.join(DOCS_DIR, 'features'))
    .filter((f) => f.endsWith('.md') && !f.startsWith('_'))
    .sort();
}
function listAgentFeatureFiles() {
  if (!fs.existsSync(path.join(DOCS_DIR, 'agent', 'features'))) return [];
  return fs.readdirSync(path.join(DOCS_DIR, 'agent', 'features'))
    .filter((f) => f.endsWith('.md') && !f.startsWith('_'))
    .sort();
}

// Recursively copy docs/features/images/ into docs-dist/features/images/.
// Features embed their screenshots as `./images/<feature>/<shot>.png` in
// markdown; without this step the static site has no PNGs to serve even
// though the HTML references them. We use fs.cpSync (Node ≥ 16.7) so the
// recursion, mtime preservation, and directory creation are handled by
// the runtime. The function is a no-op when the source dir is missing,
// so an empty `docs/features/images/` tree doesn't fail the build.
function copyFeatureImages(outDir) {
  const srcDir = path.join(DOCS_DIR, 'features', 'images');
  const dstDir = path.join(outDir, 'features', 'images');
  if (!fs.existsSync(srcDir)) return;
  fs.cpSync(srcDir, dstDir, { recursive: true, dereference: false });
}

function parseFeatureListItem(line) {
  // Matches the bullet shape used in docs/README.md:
  //   - [Title](features/foo.md) — short blurb.
  // Tolerates CRLF: strip a trailing \r so $ matches.
  const clean = line.replace(/\r$/, '');
  const m = /^\s*-\s+\[([^\]]+)\]\(([^)]+)\)\s*(?:\u2014\s*|\-\s+)?(.*)$/.exec(clean);
  if (!m) return null;
  let slug = m[2];
  slug = slug.replace(/^features\//, '').replace(/\.md$/, '');
  return { title: m[1].trim(), slug, blurb: m[3].trim() };
}

// ---- HTML template -----------------------------------------------------

const SITE_CSS = `
:root {
  color-scheme: dark;
  --bg: #0e1116;
  --surface: #161b22;
  --surface-2: #1c2230;
  --border: #2a3140;
  --text: #e6edf3;
  --muted: #8b96a8;
  --accent: #4f8cff;
  --accent-soft: rgba(79, 140, 255, 0.14);
  --code-bg: #0b0f15;
  --shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "Helvetica Neue", Arial, sans-serif;
  font-size: 15px;
  line-height: 1.55;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.9em;
  background: var(--code-bg);
  padding: 0.1em 0.35em;
  border-radius: 4px;
  border: 1px solid var(--border);
}
pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  overflow-x: auto;
  box-shadow: var(--shadow);
}
pre code {
  background: transparent;
  border: 0;
  padding: 0;
  font-size: 13px;
  line-height: 1.5;
}
hr { border: 0; border-top: 1px solid var(--border); margin: 24px 0; }
blockquote {
  margin: 16px 0;
  padding: 8px 14px;
  border-left: 3px solid var(--accent);
  background: var(--surface-2);
  border-radius: 0 6px 6px 0;
  color: var(--muted);
}
blockquote p:first-child { margin-top: 0; }
blockquote p:last-child { margin-bottom: 0; }
img { max-width: 100%; height: auto; border-radius: 6px; }
table { border-collapse: collapse; width: 100%; }
.table-wrap { overflow-x: auto; margin: 16px 0; border: 1px solid var(--border); border-radius: 8px; }
table th, table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
table th { background: var(--surface-2); text-align: left; font-weight: 600; }
table tr:last-child td { border-bottom: 0; }

/* Layout */
.site {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  min-height: 100vh;
}
/* Full-width layout (landing page has no sidebar). */
.site--full {
  grid-template-columns: minmax(0, 1fr);
}
/* Full-width layout (landing page has no sidebar). The page's own sections
   carry their spacing, so the shared .main padding — tuned for a Markdown
   page — is cancelled here; leaving it on stacked a second gap on top of the
   hero's padding between the bar and the eyebrow. */
.site--full .main {
  max-width: 1180px;
  width: 100%;
  margin: 0 auto;
  padding: 0;
}
.sidebar {
  background: var(--surface);
  border-right: 1px solid var(--border);
  padding: 20px 16px;
  position: sticky;
  top: 0;
  align-self: start;
  max-height: 100vh;
  overflow-y: auto;
}
.sidebar h1 {
  font-size: 18px;
  margin: 0 0 4px 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.sidebar .logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px; height: 24px;
  border-radius: 6px;
  background: var(--accent);
  color: #fff;
  font-weight: 700;
  font-size: 14px;
}
.sidebar .tag { color: var(--muted); font-size: 12px; margin-bottom: 16px; }
.sidebar h2 {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin: 18px 0 6px 0;
}
.sidebar ul { list-style: none; padding: 0; margin: 0; }
.sidebar li a {
  display: block;
  padding: 6px 8px;
  border-radius: 6px;
  color: var(--text);
  font-size: 14px;
  line-height: 1.3;
}
.sidebar li a:hover { background: var(--surface-2); text-decoration: none; }
.sidebar li a.is-active {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.main { padding: 28px 32px 64px 32px; max-width: 920px; min-width: 0; }
.main h1 { font-size: 28px; margin: 0 0 4px 0; }
.main h1 + p { color: var(--muted); margin-top: 0; }
.main h2 { font-size: 20px; margin-top: 32px; padding-top: 12px; border-top: 1px solid var(--border); }
.main h3 { font-size: 16px; margin-top: 24px; }
.main p, .main li { line-height: 1.6; }
.main p, .main li, .main a, .main td, .main th { overflow-wrap: break-word; word-break: break-word; }
.main ul, .main ol { padding-left: 22px; }
.main li + li { margin-top: 4px; }

/* Index page: feature cards. */
.features-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 14px;
  margin-top: 16px;
}
.feature-card {
  display: block;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  color: var(--text);
  transition: border-color 120ms ease, transform 120ms ease;
}
.feature-card:hover {
  border-color: var(--accent);
  text-decoration: none;
  transform: translateY(-1px);
}
.feature-card h3 { margin: 0 0 6px 0; font-size: 15px; color: var(--accent); }
.feature-card p { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.5; }

.footer {
  margin-top: 40px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}

/* Keep an anchored heading clear of the sticky top navigation. */
html { scroll-padding-top: 72px; }
/* Top navigation (shared across pages). */
.topnav {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 12px 24px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  z-index: 20;
  flex-wrap: wrap;
}
.topnav-brand {
  font-weight: 700;
  font-size: 16px;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}
.topnav-brand .logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px; height: 22px;
  border-radius: 6px;
  background: var(--accent);
  color: #fff;
  font-weight: 700;
  font-size: 13px;
}
.topnav-links {
  display: flex;
  gap: 4px;
  margin-left: auto;
  flex-wrap: wrap;
}
.topnav-links a {
  padding: 7px 10px;
  border-radius: 6px;
  color: var(--muted);
  font-size: 14px;
  white-space: nowrap;
}
.topnav-links a:hover {
  background: var(--surface-2);
  color: var(--text);
  text-decoration: none;
}
/* Landing page. */
.hero {
  padding: 56px 32px 40px;
  text-align: center;
}
.hero .eyebrow {
  margin: 0 0 12px;
  color: var(--accent);
  font-size: 13px;
  text-transform: uppercase;
  letter-spacing: 0.12em;
  font-weight: 600;
}
.hero h1 {
  font-size: 52px;
  margin: 0 0 14px;
  letter-spacing: -0.02em;
}
.hero .tagline {
  max-width: 640px;
  margin: 0 auto 24px;
  color: var(--muted);
  font-size: 17px;
  line-height: 1.6;
}
.hero-install {
  max-width: 640px;
  margin: 0 auto 24px;
  text-align: left;
}
.hero-actions {
  display: flex;
  gap: 10px;
  justify-content: center;
  flex-wrap: wrap;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 10px 18px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  font-size: 15px;
  font-weight: 600;
  text-decoration: none;
}
.btn:hover { text-decoration: none; border-color: var(--accent); }
.btn--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.btn--primary:hover { filter: brightness(1.06); }
/* GitHub action button: the mark sits before the label, none of the row's
  other buttons carry an icon, so it needs its own gap. */
.btn__icon { display: block; margin-right: 8px; flex: none; }
/* Feature sections with a screenshot + copy. */
.feature {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 32px;
  align-items: center;
  margin: 56px 0;
}
.feature--flip .shot { order: 2; }
.feature--flip .feature-copy { order: 1; }
.feature-copy h2 { margin-top: 0; padding-top: 0; border-top: 0; }
.feature-copy p, .feature-copy li { color: var(--muted); }
.shot {
  position: relative;
  margin: 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
}
.shot-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface);
  color: var(--muted);
  border: 1px dashed var(--border);
  border-radius: 11px;
  font-size: 13px;
  text-align: center;
  padding: 16px;
  z-index: 0;
}
.shot img {
  position: relative;
  z-index: 1;
  width: 100%;
  height: auto;
  display: block;
  border-radius: 12px;
}
.shot figcaption {
  padding: 10px 12px;
  font-size: 12px;
  color: var(--muted);
  border-top: 1px solid var(--border);
  background: var(--surface-2);
}
/* Landing-page per-screen sections: a title, one short paragraph and the
  phone-width capture of that screen. The capture sits beside the copy on a
  laptop and above it on a phone — one column at every width, so nothing is
  squeezed into an unreadable thumbnail. Centring the row keeps a short
  paragraph against the middle of its capture instead of the top edge. */
.screen {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 340px);
  gap: 28px;
  align-items: center;
  margin: 48px 0;
}
.screen--flip { grid-template-columns: minmax(0, 340px) minmax(0, 1fr); }
.screen--flip .screen-copy { order: 2; }
.screen--flip .shot { order: 1; }
.screen-copy h2 { margin-top: 0; padding-top: 0; border-top: 0; font-size: 22px; }
.screen-copy p { color: var(--muted); max-width: 46ch; }
/* The capture keeps its own corner radius: it is the only thing in its grid
   cell, so there is no card behind it to clip it. */
.screen .shot img { border-radius: 12px; }
.section {
  margin: 56px 0;
}
.section h2 {
  font-size: 22px;
  margin-top: 0;
  padding-top: 0;
  border-top: 0;
}
.section p, .section li { color: var(--muted); }
.section .lead { color: var(--text); }
@media (max-width: 760px) {
.site { grid-template-columns: minmax(0, 1fr); }
.site.site--full .main { margin: 0; max-width: none; }
.sidebar { position: static; max-height: none; order: 2; }
.main { padding: 20px 16px 48px 16px; order: 1; }
/* Compact top nav. With a brand, the brand always occupies its own
* full-width line, so the links reliably drop to a full-width second row
* beneath it at every mobile width (there is no awkward mid-range state where
* the links sit beside the brand but are no longer right-pushed). The landing
* page's minimal bar has no brand, so there the links are the whole bar: it
* drops the bar's vertical padding and stays a single 44px row. Both forms fill
* the available width; links stay on one horizontally-scrolling row with
* tap-friendly ≥44px height. */
.topnav { padding: 6px 14px; gap: 6px 14px; align-items: center; }
.topnav--minimal { padding-top: 0; padding-bottom: 0; }
.topnav-brand { flex: 1 0 100%; min-height: 44px; }
.topnav-links { flex: 1 1 100%; min-width: 0; gap: 4px; margin-left: 0; overflow-x: auto; flex-wrap: nowrap; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
.topnav-links::-webkit-scrollbar { display: none; }
.topnav-links a { display: inline-flex; align-items: center; min-height: 44px; padding: 10px 12px; font-size: 13px; }
/* The link row scrolls sideways; fade its trailing edge so a clipped label
   reads as "more to the right" instead of a cut-off word. */
.topnav-links { -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 28px), transparent); mask-image: linear-gradient(to right, #000 calc(100% - 28px), transparent); padding-right: 24px; }
/* Two rows of sticky navigation (~110 px). */
html { scroll-padding-top: 120px; }
.hero { padding: 24px 16px 32px; }
.hero h1 { font-size: 40px; }
.hero .tagline { font-size: 15px; }
.feature { grid-template-columns: 1fr; gap: 20px; }
.feature--flip .shot { order: 0; }
.feature--flip .feature-copy { order: 0; }
/* Landing screens: one column, copy above its capture, so each phone capture
  is readable at 360–430 px instead of shrinking beside the text. */
.screen, .screen--flip { grid-template-columns: minmax(0, 1fr); gap: 18px; }
.screen--flip .screen-copy { order: 1; }
.screen--flip .shot { order: 2; }
.screen .shot { max-width: 340px; margin: 0 auto; }
.screen-copy p { max-width: none; }
}
/* Landing screens between the phone and a laptop: one column with the copy
  first and the capture centred under it, rather than two tracks squeezing
  each other at tablet widths. Both orders are reset, flipped sections
  included, so a flipped section cannot leave its capture above its title
  once the tracks are gone. */
@media (min-width: 761px) and (max-width: 1040px) {
.screen, .screen--flip { grid-template-columns: minmax(0, 1fr); gap: 20px; justify-items: center; }
.screen .screen-copy, .screen--flip .screen-copy { order: 1; width: 100%; max-width: 520px; }
.screen .shot, .screen--flip .shot { order: 2; max-width: 340px; }
}
`;

// Intrinsic size of a PNG, read from the IHDR chunk (bytes 16–23) — no image
// decoder needed. Returns null for anything that is not a PNG or too short.
function pngSize(absPath) {
  let buf;
  try {
    buf = fs.readFileSync(absPath);
  } catch (_e) {
    return null;
  }
  if (buf.length < 24 || buf.toString('latin1', 1, 4) !== 'PNG') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// The site-root-relative URL of a preview image ('' when the file is missing),
// so a page never advertises an image the build does not ship.
function fullPreviewImage(rel) {
  rel = String(rel || '').replace(/^\.?\//, '');
  if (!rel) return '';
  return fs.existsSync(path.join(DOCS_DIR, rel)) ? rel : '';
}

// The first image a published Markdown page embeds, resolved to its site-root
// URL, used as that page's preview image. Feature pages are rendered from
// docs/features/<slug>.md, where images are written `./images/…`; a page with
// no image simply has no preview. The match mirrors the inline renderer's
// image rule, including an optional quoted title.
function firstPreviewImage(slug) {
  let src;
  try {
    src = readDocFile('features/' + slug + '.md');
  } catch (_e) {
    return '';
  }
  const m = /!\[[^\]]*\]\(([^)\s]+)(?:\s+(?:"[^"]*"|&quot;[^&]*&quot;))?\)/.exec(src);
  if (!m || /^[a-z][a-z0-9+.-]*:/i.test(m[1])) return '';
  // The .md sits at docs/features/<slug>.md, so `./images/...` lands at the
  // site-root path features/images/… — the same tree the build copies.
  return fullPreviewImage(path.posix.normalize(path.posix.join('features', m[1].replace(/^\.\//, ''))));
}

function htmlPage({ title, body, sidebar, description, topnav = '', fullWidth = false, previewImage = '', path: pagePath = '' }) {
  const siteClass = fullWidth ? ' class="site site--full"' : ' class="site"';
  // Absolute URL of this page, for og:url. The caller passes the output path
  // relative to the site root ('index.html', 'features/<slug>.html').
  const ogUrl = SITE_ORIGIN + '/' + String(pagePath || '').replace(/^\.?\//, '');
  // Link-preview tags. `previewImage` is a site-root-relative path
  // ('features/images/…'), the caller having checked that the file exists;
  // og:image needs an absolute URL, so it is prefixed with SITE_ORIGIN. The
  // pairing routes to twitter:image as well, and summary_large_image gives the
  // wide card these phone captures deserve.
  let preview = '';
  if (previewImage) {
    const abs = SITE_ORIGIN + '/' + previewImage.replace(/^\.?\//, '');
    const size = pngSize(path.join(DOCS_DIR, previewImage));
    preview = `  <meta property="og:image" content="${escapeAttr(abs)}" />
  <meta property="og:image:alt" content="${escapeAttr(description || title)}" />
${size ? `  <meta property="og:image:width" content="${size.width}" />
  <meta property="og:image:height" content="${size.height}" />
` : ''}  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="${escapeAttr(abs)}" />
  <meta name="twitter:image:alt" content="${escapeAttr(description || title)}" />
`;
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — mouaif docs</title>
  <meta name="description" content="${escapeAttr(description || title)}" />
  <meta property="og:site_name" content="mouaif docs" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escapeAttr(title)} — mouaif docs" />
  <meta property="og:description" content="${escapeAttr(description || title)}" />
  <meta property="og:url" content="${escapeAttr(ogUrl)}" />
${preview}  <link rel="stylesheet" href="./assets/site.css" />
</head>
<body>
  ${topnav}
  <div${siteClass}>
    ${sidebar}
    <main class="main">
      ${body}
      <div class="footer">Generated from <code>docs/</code> by <code>scripts/build-docs.js</code>. Open an issue on the repo to suggest changes.</div>
    </main>
  </div>
</body>
</html>
`;
}

// Shared public navigation. Maintainer references may still be generated for
// direct use, but they are intentionally absent from the user-facing menu.
//
// `brand: false` drops the brand row for callers that already show the name as
// the page's H1. The landing page does exactly that (a 52 px "mouaif" heading
// right under the bar), so repeating "m mouaif" in the bar wasted a full row
// on a phone; without the brand the bar is the link row alone. On mobile the
// brand was the only reason for the extra wrapping row, so the minimal bar
// stays a single sticky row that scrolls sideways like the rest of the links.
function renderTopNav({ brand = true } = {}) {
const brandHtml = brand ? '<a class="topnav-brand" href="index.html"><span class="logo">m</span> mouaif</a>\n' : '';
const navClass = brand ? 'topnav' : 'topnav topnav--minimal';
return `<nav class="${navClass}" aria-label="Primary">
${brandHtml}<div class="topnav-links">
<a href="index.html">Home</a>
${PUBLIC_GUIDE_SLUGS.map((slug) => '<a href="features/' + slug + '.html">' + escapeHtml(PUBLIC_GUIDE_TITLES[slug] || slug) + '</a>').join('\n')}
</div>
</nav>`;
}

// ---- Build orchestration ----------------------------------------------

function extractFirstH1(md) {
  const m = /^#\s+(.+?)\s*$/m.exec(md);
  return m ? m[1].trim() : '';
}

function extractBlurb(md, maxLen) {
  // The first paragraph after the H1, trimmed and clamped to maxLen chars.
  const after = md.replace(/^#\s+.+?\n+/, '');
  const para = after.split(/\n\n+/).find((p) => p.trim() && !/^#/.test(p.trim()));
  if (!para) return '';
  let cleaned = para.replace(/\s+/g, ' ').trim();
  // A paragraph that introduces a table or list ends with a colon; as a card
  // summary that reads as cut off, so drop that lead-in sentence when an
  // earlier sentence can stand on its own.
  if (/:$/.test(cleaned)) {
    const sentences = cleaned.split(/(?<=[.!?]["\u201d\u2019)]?)\s+/);
    if (sentences.length > 1) cleaned = sentences.slice(0, -1).join(' ');
  }
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).replace(/\s+\S*$/, '') + '…';
}

function buildFeaturePages(features, renderSidebar, outDir) {
  const featureDir = path.join(outDir, 'features');
  fs.mkdirSync(featureDir, { recursive: true });
  for (const f of features) {
    const src = readDocFile('features/' + f.slug + '.md');
    const ctx = { rewriteMd: true, srcRel: 'features/' + f.slug + '.md', outRel: 'features/' + f.slug + '.html' };
    const body = renderMarkdown(src, ctx);
    const html = htmlPage({
    title: f.title,
    body,
    sidebar: renderSidebar(f.slug),
    description: f.blurb || f.title,
    topnav: renderTopNav(),
    previewImage: firstPreviewImage(f.slug),
    path: 'features/' + f.slug + '.html'
    });
    // Feature pages are at features/<slug>.html, so the CSS path is
    // ../assets/site.css, and root-level links (index, documentation,
    // decisions) need a ../ prefix too. The sidebar already emits
    // features/<slug>.html links, which are correct from inside features/.
    const out = html
      .replace('href="./assets/site.css"', 'href="../assets/site.css"')
      .replace(/href="documentation\.html"/g, 'href="../documentation.html"')
      .replace(/href="index\.html(#|")/g, 'href="../index.html$1')
      .replace(/href="decisions\.html"/g, 'href="../decisions.html"')
      // Sidebar feature links are emitted as features/<slug>.html; from
      // inside features/<slug>.html they need a ../ prefix to resolve.
      .replace(/href="features\//g, 'href="../features/');
    fs.writeFileSync(path.join(featureDir, f.slug + '.html'), out);
  }
}
function buildRedirectPages(outDir) {
  const featureDir = path.join(outDir, 'features');
  fs.mkdirSync(featureDir, { recursive: true });
  for (const [from, to] of Object.entries(REDIRECTED_SLUGS)) {
    if (fs.existsSync(path.join(DOCS_DIR, 'features', from + '.md'))) {
      throw new Error('docs/features/' + from + '.md exists but is also listed in REDIRECTED_SLUGS');
    }
    const [slug, hash] = to.split('#');
    const href = slug + '.html' + (hash ? '#' + hash : '');
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Moved — mouaif docs</title>
  <meta name="robots" content="noindex" />
  <link rel="canonical" href="${escapeAttr(href)}" />
  <meta http-equiv="refresh" content="0; url=${escapeAttr(href)}" />
</head>
<body>
  <p>This page moved to <a href="${escapeAttr(href)}">${escapeHtml(href)}</a>.</p>
</body>
</html>
`;
    fs.writeFileSync(path.join(featureDir, from + '.html'), html);
  }
}

// Build the agent-facing implementation notes tree (docs/agent/features/*.md).
// These pages mirror the human feature pages but contain only the technical
// reference (REST, wire shapes, source paths). The docs-dist/agent/ prefix
// keeps the two audiences separate so the presentation site never bleeds
// implementation detail into the landing/docs pages.
function buildAgentFeaturePages(agentFeatures, outDir) {
  const agentDir = path.join(outDir, 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const linkItem = (slug, title) => {
    const href = slug + '.html';
    return '<li><a href="' + href + '">' + escapeHtml(title) + '</a></li>';
  };
  for (const f of agentFeatures) {
    const src = readDocFile('agent/features/' + f.slug + '.md');
    const ctx = { rewriteMd: true, srcRel: 'agent/features/' + f.slug + '.md', outRel: 'agent/' + f.slug + '.html' };
    const body = renderMarkdown(src, ctx);
    const sidebar = `<aside class="sidebar">
<h1><span class="logo">m</span> mouaif docs</h1>
<div class="tag">agent notes</div>
<h2>Overview</h2>
<ul>
<li><a href="../index.html">Home</a></li>
<li><a href="../documentation.html">Documentation</a></li>
<li><a href="../decisions.html">Architectural decisions</a></li>
<li><a href="../agent-notes.html">Agent notes</a></li>
</ul>
<h2>Implementation notes</h2>
<ul>
${agentFeatures.map((a) => linkItem(a.slug, a.title)).join('\n    ')}
</ul>
</aside>`;
    const html = htmlPage({
      title: f.title + ' — implementation notes',
      body,
      sidebar,
      description: 'Agent-facing implementation notes for ' + f.title,
      topnav: renderTopNav(),
      path: 'agent/' + f.slug + '.html'
      });
    // Agent pages are at agent/<slug>.html (one level deep), so root-level
    // links need a ../ prefix, and sibling agent pages are relative.
    const out = html
      .replace('href="./assets/site.css"', 'href="../assets/site.css"')
      .replace(/href="documentation\.html"/g, 'href="../documentation.html"')
      .replace(/href="index\.html(#|")/g, 'href="../index.html$1')
      .replace(/href="decisions\.html"/g, 'href="../decisions.html"')
      .replace(/href="agent-notes\.html"/g, 'href="../agent-notes.html"')
      // The shared top navigation emits root-relative features/<slug>.html.
      .replace(/href="features\//g, 'href="../features/');
    fs.writeFileSync(path.join(agentDir, f.slug + '.html'), out);
  }
}
// Build the agent-notes index page listing all implementation-note pages.
function buildAgentNotesPage(agentFeatures, outDir) {
  const cards = agentFeatures.map((f) => {
    return `<a class="feature-card" href="agent/${f.slug}.html"><h3>${escapeHtml(f.title)}</h3><p>${escapeHtml(f.blurb || '')}</p></a>`;
  }).join('\n        ');
  const body = `
<h1>Agent notes — implementation reference</h1>
<p>Agent-facing implementation notes, wire shapes, and source paths. Each page mirrors a human-facing feature page in <code>docs/features/*.md</code>; the technical reference lives here.</p>
<div class="features-grid">
${cards}
</div>
`;
  const sidebar = `<aside class="sidebar">
<h1><span class="logo">m</span> mouaif docs</h1>
<div class="tag">agent notes</div>
<h2>Overview</h2>
<ul>
<li><a href="index.html">Home</a></li>
<li><a href="documentation.html">Documentation</a></li>
<li><a href="decisions.html">Architectural decisions</a></li>
</ul>
</aside>`;
  const html = htmlPage({
    title: 'Agent notes',
    body,
    sidebar,
    description: 'mouaif — agent-facing implementation notes index',
    topnav: renderTopNav(),
    path: 'agent-notes.html'
  });
  fs.writeFileSync(path.join(outDir, 'agent-notes.html'), html);
}

// Screenshot placeholder markup. When a real PNG lands at the path (or the
// caller passes a src), the <img> renders on top of the dashed fallback slot.
//
// The <img> carries `width`/`height` (read from the PNG header below) so a
// `loading="lazy"` capture has its box reserved before it loads. Without them
// a below-the-fold image has no intrinsic size until it decodes, so the page
// reflows — and every later section jumps — as the reader scrolls past it.
function shotFigure(src, alt, caption) {
  const size = src ? pngSize(path.join(DOCS_DIR, src)) : null;
  const dims = size ? ` width="${size.width}" height="${size.height}"` : '';
  const img = src ? `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt || caption || '')}"${dims} loading="lazy" />` : '';
  const fallback = img ? escapeHtml(alt || caption || 'Screenshot placeholder') : '';
  const spacer = img ? '' : '<div style="min-height:220px"></div>';
  const cap = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : '';
  return `<figure class="shot">
  <div class="shot-fallback">${fallback}</div>
  ${spacer}${img}
  ${cap}
</figure>`;
}

// One screen of the running app: the page's H2 title, one short paragraph, and
// the phone-width capture beside (laptop) or above (phone) the copy. Used by
// buildLandingPage() to give every page its own section instead of one bare
// screenshot grid.
function screenSection({ id, title, text, src, alt, caption }, flip) {
  const klass = 'screen' + (flip ? ' screen--flip' : '');
  return `<section class="${klass}" id="${escapeAttr(id)}">
<div class="screen-copy">
<h2>${escapeHtml(title)}</h2>
<p>${renderInline(escapeHtml(text))}</p>
</div>
${shotFigure(src, alt, caption)}
</section>`;
}

function buildLandingPage(outDir) {
// One entry per app screen: the section title, its one-sentence description,
// then the capture. Titles are the page's H2s; `id` is the anchor a link can
// point at. General captures use `scripts/capture-landing-shots.js`, which
// boots a throwaway app home and demo project. The selected-image fixture
// uses `scripts/capture-subagent-image-shot.mjs` with the production renderer.
// Both shoot over CDP; rerun after UI changes instead of capturing by hand.
//
// A new screen means a new entry here plus (when it needs its own frame) a
// shot in scripts/capture-landing-shots.js — the section, its title and its
// copy are generated from this list, so the page cannot drift from the shots.
const landingScreens = [
  {
    id: 'chat',
    title: 'Follow a fix from the first search to the test run',
    text: 'Open a tool card to see what the assistant read, changed or ran. The chat shows context usage and estimated costs as you work.',
    src: 'features/images/landing/chat-view.png',
    alt: 'A chat on Claude Opus 5.5 at 390 px: the Context, Total and Balance chips across the header, an assistant turn with its per-turn cost line, and the Read, Searched, Wrote and Ran tool cards above the composer.',
    caption: 'Chat — Claude Opus 5.5 fixing a bug end to end'
  },
  {
    id: 'agent-network',
    title: 'See your agents work as a team',
    text: 'When a run splits work across subagents, the chat draws it as a live graph: who delegated to whom, who is still running, and every message passed between them. Tap a node to jump to its card.',
    src: 'features/images/landing/agent-network.png',
    alt: 'The agent network dock at 390 px over a release-check chat: the main agent with reviewer, tester and writer subagents, the tester delegating to a fuzzer, and the message feed under the graph.',
    caption: 'Agent network — a release check split across four agents'
  },
  {
    id: 'terminal',
    title: 'Your shell, in your pocket',
    text: 'A persistent shell in the project folder, not a log viewer. Esc, Tab, ^C, arrows and PgUp are one tap away, and Ctrl or Fn turns the next key into any control or function key — so less, vim, htop or a sudo prompt all work from a phone keyboard.',
    src: 'features/images/landing/terminal.png',
    alt: 'The CLI sheet at 390 px running npm test inside the project directory: the live shell output, suggestion chips for the session command and the project files, the command field, and two rows of small terminal keys (Esc, Tab, ^C, ^D, ^Z, ^L, Ctrl, arrows, Fn, PgUp, PgDn) above the line naming what the modifiers do.',
    caption: 'Terminal — a real shell, driven by touch'
  },
  {
    id: 'inspector',
    title: 'Debug a page from your phone',
    text: 'Connect Inspector to a Chrome tab. Pick a button in the preview, try a CSS change and check the result without editing a file. If a click fails, add the request or console error to a chat draft.',
    src: 'features/images/inspector/mobile-360-all-on.png',
    alt: 'Inspector showing Trail notes and the Save trail button in the Phone preview, with Styles, Console, Network and Info available above it.',
    caption: 'Inspector — Trail notes in the Phone preview'
  },
  {
    id: 'recurring',
    title: 'Jobs that come back on their own',
    text: 'Ask for something every weekday at 9 and the chat schedules itself. Each run starts fresh with its own prompt, the dock shows when the next one is due, and you can edit, pause or stop it from there.',
    src: 'features/images/landing/recurring.png',
    alt: 'A recurring task at 390 px: the chat that set up a weekday 09:00 dependency check, the last run with its report, and the Recurring dock with Prompt, Pause and Stop above the composer.',
    caption: 'Recurring task — a weekday dependency report'
  },
  {
    id: 'artifacts',
    title: 'Files that belong to the chat',
    text: 'Reports, data and images a run produces are kept with the chat as artifacts. Open them, edit them, or mention one with @ to hand it back to the agent.',
    src: 'features/images/landing/artifacts.png',
    alt: 'The artifacts sheet of a chat at 390 px: deps-report.md and outdated.json with their descriptions, plus Upload files and New text.',
    caption: 'Artifacts — what each run left behind'
  },
  {
    id: 'extensions',
    title: 'Add your own panels to the chat',
    text: 'An extension is one file: a sandboxed view, the hooks behind it and an optional MCP server. Dock it above the composer, put it in a sheet or a settings page, and switch it off with one toggle.',
    src: 'features/images/landing/extension-dock.png',
    alt: 'A Release checklist extension docked above the composer of the bug-fix chat at 390 px, opened to show its checklist inside the chat.',
    caption: 'Extensions — a release checklist docked in the chat'
  },
  {
    id: 'draft-craft',
    title: "Circle the bug, don't describe it",
    text: 'Draw on a screenshot, drop numbered pins that carry notes, and the marked-up image lands in your draft. Code selections and Inspector entries go in the same way. Nothing is sent until you press send.',
    src: 'features/images/landing/draft-craft.png',
    alt: 'The Draft Craft annotator over an image attached to a chat draft, with one pen stroke and one numbered pin carrying the text "Header wraps here", plus the marker list and toolbar beneath the canvas.',
    caption: 'Draft Craft — mark it up, then ask'
  },
  {
    id: 'subagent-images',
    title: 'Hand off one picture, not the whole chat',
    text: 'The main model picks exactly which attachments a subagent sees — nothing transfers by default. A vision or image model works on that one file, and the artwork it returns stays in the parent chat next to its answer.',
    src: 'features/images/landing/subagent-images.png',
    alt: 'Illustrative fixture using the real chat renderer at 390 px: the main model shares only blue-bird.png with Artist, the nested user bubble previews that input, and the image-model reply contains refined artwork and accompanying text.',
    caption: 'Subagents — one image in, artwork back (illustrative fixture)'
  },
  {
    id: 'approvals',
    title: 'Choose which tools need approval',
    text: 'A call that needs you pauses the run and shows the exact command, file or delegated task. For a subagent you choose its model and thinking level for that run, then allow once, for the session, always — or deny.',
    src: 'features/images/landing/subagent-auth.png',
    alt: 'A subagent authorization card at 390 px: the delegated task, the per-run model picker and thinking select, and the Allow once / Allow session / Always allow / Deny buttons.',
    caption: 'Approvals — choose the model, then allow'
  },
  {
    id: 'editor',
    title: 'A code editor that fits the screen',
    text: 'Browse the tree, open a file with syntax highlighting, edit and save — or select a few lines and send them to the chat as context instead of pasting.',
    src: 'features/images/landing/editor.png',
    alt: 'The file editor at 390 px showing src/store.js: the folder path and file list above, the Draft Craft, Revert and Save actions, highlighted JavaScript with three lines selected, and the byte count in the footer.',
    caption: 'Editor — open, select, edit, save'
  },
  {
    id: 'git',
    title: 'Review and commit without a laptop',
    text: "Stage per file, read the diff, write the message, commit, pull and push. The agent's changes land in your working tree, and you decide what ships.",
    src: 'features/images/landing/git.png',
    alt: 'The Git sheet at 390 px: the branch picker with pull, push, refresh and close, one staged file above the commit bar, and unstaged files each with a Stage button.',
    caption: 'Git — stage, diff, commit, push'
  },
  {
    id: 'themes',
    title: 'Make it look like yours',
    text: 'Built-in themes go from Parchment and Yellow Paper to a flickering CRT, and your own themes can bring custom CSS and JavaScript effects.',
    src: 'features/images/landing/theme-crt.png',
    alt: 'The bug-fix chat at 390 px in the built-in CRT theme: green phosphor text on black with scanlines.',
    caption: 'Themes — the same chat in CRT'
  },
  {
    id: 'new-chat',
    title: 'Decide what the agent may touch',
    text: 'Every tool is listed with Off, Ask or Allow before the first message. Project instructions are already loaded and the model is picked, so the chat starts with the access you chose and no more.',
    src: 'features/images/landing/chat-tools.png',
    alt: 'An empty chat at 390 px: the Context, Total and Balance pills and the model picker, then the tools list — Progress updates, File tools with its seven leaf tools, Agent files and Skills — each row carrying an Off / Ask / Allow control, above the "Start the conversation" state.',
    caption: 'New chat — Off / Ask / Allow per tool'
  },
  {
    id: 'dictate',
    title: 'Talk instead of type',
    text: 'Record a voice note and edit the transcript before it goes in the draft, or keep the mic on and let the chat transcribe while you walk.',
    src: 'features/images/landing/dictation.png',
    alt: 'The Dictate page at 390 px: the model picker with its request-shape summary, the record button with the timer and level meter, and the transcript with its Copy, Insert and Send actions.',
    caption: 'Dictate — speak, edit, send'
  },
  {
    id: 'chats',
    title: 'One workspace per project',
    text: 'Each project keeps its own chats, models, agents and instructions, so switching repos switches the whole setup — not just a filter on a single list.',
    src: 'features/images/landing/chats-list.png',
    alt: 'The Chats tab at 390 px: two project cards, each holding its own scrolling chat list with a New chat button under it.',
    caption: 'Chats — grouped by project'
  },
  {
    id: 'providers',
    title: 'Bring any model, keep your keys',
    text: 'Anthropic, OpenAI-compatible endpoints, Gemini, Ollama, OpenRouter, Mistral, Groq or a GitHub Copilot sign-in. Connect once for every project; keys stay on your server and never reach the browser.',
    src: 'features/images/landing/providers.png',
    alt: 'Settings → Providers at 390 px: seven connected providers, each row naming its endpoint and whether a key is stored.',
    caption: 'Providers — connected once, app-wide'
  }
];

// The section list, flipped on every other section so the captures alternate
// sides on a laptop. On a phone the copy always comes first (see the
// `screen` rule in SITE_CSS), so the reading order is title → text → capture.
const landingSections = landingScreens
  .map((screen, i) => screenSection(screen, i % 2 === 1))
  .join('\n');

const body = `
<section class="hero">
<p class="eyebrow">Self-hosted AI coding assistant</p>
<h1>mouaif</h1>
<p class="tagline">Work on your local repo from a phone or desktop browser. Ask a model to fix a bug, review the commands it proposes and check the diff before you commit.</p>
<div class="hero-install">
<p>On the computer that holds your code, run this with Node.js 20 or newer:</p>
<pre><code class="language-bash">npx mouaif serve --auth</code></pre>
<p>Open the setup link in your terminal. Using a phone? Follow the <a href="features/getting-started.html#use-mouaif-from-your-phone">Wi-Fi setup instructions</a>.</p>
</div>
<div class="hero-actions">
<a class="btn btn--primary" href="features/getting-started.html">Get started</a>
<a class="btn" href="features/providers.html">Connect a provider</a>${REPO_URL ? `\n<a class="btn" href="${escapeAttr(REPO_URL)}" target="_blank" rel="noopener noreferrer" aria-label="Repo: ${escapeAttr(REPO_SLUG)}" title="${escapeAttr(REPO_SLUG)}"><svg class="btn__icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.42 7.42 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>Repo</a>` : ''}
</div>
</section>
<section class="section" id="screens">
${landingSections}
<p><a href="features/app-abilities.html">See every app ability →</a> · <a href="features/mouaif-features.html">Feature reference for agents →</a></p>
</section>
<section class="section" id="start">
<h2>Install and run</h2>
<p>Node.js 20 or newer is required. Run mouaif straight from npm, with a login:</p>
<pre><code class="language-bash">npx mouaif serve --auth</code></pre>
<p>Use the setup link or QR code printed in the terminal to create your username and password, then open <code>http://127.0.0.1:5732/</code>, add a project folder, connect a provider in <strong>Settings → Providers</strong>, and create your first chat.</p>
<p>Or install from a checkout of the repository:</p>
<pre><code class="language-bash">git clone https://github.com/GjeloshajAntoine/mouaif.git
cd mouaif
npm install
npm link
mouaif serve --auth</code></pre>
<p><a href="features/getting-started.html">Read the complete getting-started guide →</a></p>
</section>
<section class="section" id="auth">
<h2>Protect app access</h2>
<p>Generate an expiring setup link, QR code, and short code:</p>
<pre><code class="language-bash">mouaif serve --auth-setup</code></pre>
<p>For scripted setup, supply <code>MOUAIF_PASSWORD</code> through your secret manager. The value below is a placeholder. Avoid typing a real password into shell history.</p>
<pre><code class="language-bash">MOUAIF_PASSWORD='a-long-password' \\
  mouaif serve --auth --user alice</code></pre>
<p><a href="features/authentication.html">Read the full authentication guide →</a></p>
</section>
<section class="section" id="abilities">
<h2>Also built in</h2>
<p>More than fits in a screenshot:</p>
<ul>
<li>Let CI, an alert or a form <strong>start a chat turn</strong> by calling a secret webhook link. <a href="features/webhook-turns.html">Webhook turns</a></li>
<li>Give a run a <strong>budget and a watchdog</strong> so it can work for hours and stop on its own. <a href="features/long-running-runs.html">Long-running runs</a></li>
<li>Have a second model <strong>review each shell command</strong> and auto-approve the safe ones. <a href="features/shell-review.html">CLI auto-approve</a></li>
<li><strong>Share a project</strong> with another mouaif instance. <a href="features/share-project.html">Share a project</a></li>
<li>Connect extra tools through <strong>MCP</strong> — stdio, HTTP or SSE, with OAuth sign-in, from the built-in store or by hand. <a href="features/mcp.html">MCP</a></li>
<li>Delegate work to named <strong>agents</strong>, each with its own instructions, tool allowlist, model and thinking level. <a href="features/agents.html">Agents</a></li>
<li>Reusable <strong>custom prompts</strong> and <strong>Agent Skills</strong> that matching chats pull in on their own.</li>
<li>Redact secrets with <strong>hide file content</strong> rules for the agent file tools. <a href="features/hide-file-content.html">Hide file content</a></li>
<li>Write every event of a chat to an <strong>NDJSON trace</strong> you can commit next to the project.</li>
<li>Reach the app through <strong>push notifications</strong> and an installable PWA when a long run finishes while you are away.</li>
<li>Hand the full feature list to your own AI agent — <a href="features/mouaif-features.html">mouaif feature reference</a>.</li>
</ul>
<p><a href="features/app-abilities.html">See all app abilities and safety tips →</a></p>
</section>
<section class="section" id="at-a-glance">
<h2>Why mouaif</h2>
<ul>
<li><strong>Runs on your machine.</strong> mouaif stores chats and settings locally. Your chosen provider receives prompts and tool results, which can include code.</li>
<li><strong>No account, no cloud required.</strong> Connect a local model server to run without a hosted provider. You can also use an API key or sign in to a provider.</li>
<li><strong>Phone first, for real.</strong> Use the same chats, terminal and project files on your phone and desktop.</li>
<li><strong>Nothing runs unnamed.</strong> Choose Off, Ask or Allow for each project tool. Ask pauses a call for review.</li>
<li><strong>Your repo stays yours.</strong> Changes land in your working tree for you to review and commit, not in a hosted sandbox.</li>
</ul>
</section>
`;
const html = htmlPage({
title: 'mouaif',
body,
sidebar: '',
description: 'Install, configure, and use the mouaif AI coding assistant.',
topnav: renderTopNav({ brand: false }),
fullWidth: true,
previewImage: fullPreviewImage('features/images/landing/chat-tools.png'),
path: 'index.html'
});
fs.writeFileSync(path.join(outDir, 'index.html'), html);
}
function buildDocumentationPage(features, sidebarHtmlStr, outDir) {
const publicFeatures = PUBLIC_GUIDE_SLUGS
.map((slug) => features.find((f) => f.slug === slug))
.filter(Boolean);
const cards = publicFeatures.map((f) => {
const blurbHtml = renderInline(escapeHtml(f.blurb || ''), { rewriteMd: true });
return `<a class="feature-card" href="features/${f.slug}.html"><h3>${escapeHtml(f.title)}</h3><p>${blurbHtml}</p></a>`;
}).join('\n        ');
const body = `
<h1>Documentation</h1>
<p class="lead">Start with <a href="features/getting-started.html">your first chat</a> or <a href="features/getting-started.html#use-mouaif-from-your-phone">connect from a phone</a>.</p>
<p>Already running mouaif? <a href="features/providers.html">Connect a provider</a>, <a href="features/folder-picker.html">add a project</a> or <a href="features/inspector.html">inspect a web page</a>.</p>
<div class="features-grid">
${cards}
</div>
`;
  const html = htmlPage({
    title: 'Documentation',
    body,
    sidebar: sidebarHtmlStr,
    description: 'mouaif — feature documentation index',
    topnav: renderTopNav(),
    previewImage: fullPreviewImage('features/images/landing/chat-tools.png'),
    path: 'documentation.html'
  });
  fs.writeFileSync(path.join(outDir, 'documentation.html'), html);
}

function buildDecisionsPage(sidebarHtmlStr, outDir) {
  const src = readDocFile('decisions.md');
  const body = renderMarkdown(src, { rewriteMd: true, srcRel: 'decisions.md', outRel: 'decisions.html' });
  const html = htmlPage({
    title: 'Architectural decisions',
    body,
    sidebar: sidebarHtmlStr,
    description: 'Locked-in stack, storage, and build order for mouaif.',
    topnav: renderTopNav(),
    path: 'decisions.html'
  });
  fs.writeFileSync(path.join(outDir, 'decisions.html'), html);
}

function main() {
  // Parse args: --out <dir> overrides the default docs-dist/; --with-internal
  // also emits the maintainer pages (decisions + agent notes), which are never
  // part of the published site.
  const args = process.argv.slice(2);
  let outDir = OUT_DIR;
  let withInternal = false;
  for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && i + 1 < args.length) {
  outDir = path.resolve(args[++i]);
  } else if (args[i] === '--with-internal' || args[i] === '--internal') {
  withInternal = true;
  } else if (args[i] === '-h' || args[i] === '--help') {
  process.stdout.write('Usage: node scripts/build-docs.js [--out <dir>] [--with-internal]\n');
  process.stdout.write('  Builds the public docs site from docs/. Default output: docs-dist/.\n');
  process.stdout.write('  --with-internal  also write the maintainer pages (decisions, agent notes).\n');
  process.exit(0);
  }
  }
  if (!fs.existsSync(DOCS_DIR)) {
  process.stderr.write('error: docs/ directory not found at ' + DOCS_DIR + '\n');
  process.exit(2);
  }
  includeInternalPages = withInternal;
// Resolve feature links from docs/README.md when a maintainer source index is
// present. Public guide order is defined separately by PUBLIC_GUIDE_SLUGS.
const readmeSrc = readDocFile('README.md');
const indexSection = readmeSrc.split(/^##\s+(?:Feature source index|Index)\s*$/m)[1] || '';
const indexBlock = indexSection.split(/\n##\s+/)[0] || '';
  const parsed = indexBlock.split('\n')
    .map(parseFeatureListItem)
    .filter(Boolean);
  // Merge: README order wins, but the file list on disk is the source of
  // truth for existence. Drop README entries that no longer have a file,
  // and append any on-disk files missing from the README (with a generic
  // blurb from the file's first paragraph).
  const onDisk = listFeatureFiles().map((f) => ({
    slug: f.replace(/\.md$/, ''),
    file: f
  }));
  const diskSlugs = new Set(onDisk.map((x) => x.slug));
  const readmeSlugs = new Set(parsed.map((x) => x.slug));
  const features = [];
  for (const item of parsed) {
    if (!diskSlugs.has(item.slug)) continue; // stale README entry
    const src = readDocFile('features/' + item.slug + '.md');
    const h1 = extractFirstH1(src) || item.title;
    features.push({
      slug: item.slug,
      title: h1,
      blurb: item.blurb || extractBlurb(src, 160)
    });
  }
  for (const disk of onDisk) {
    if (readmeSlugs.has(disk.slug)) continue;
    const src = readDocFile('features/' + disk.slug + '.md');
    features.push({
      slug: disk.slug,
      title: extractFirstH1(src) || disk.slug,
      blurb: extractBlurb(src, 160)
    });
  }

  // Agent-facing implementation notes (docs/agent/features/*.md). Each page
  // mirrors a human feature page; the file list on disk is the source of truth.
  const agentFeatures = listAgentFeatureFiles().map((f) => {
    const slug = f.replace(/\.md$/, '');
    const src = readDocFile('agent/features/' + f);
    return {
      slug,
      title: extractFirstH1(src) || slug,
      blurb: extractBlurb(src, 160)
    };
  });

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'assets', 'site.css'), SITE_CSS);
  // The site is deployed from a gh-pages branch (branch deploy, no GitHub
  // Actions). A `.nojekyll` file stops GitHub Pages from running Jekyll over
  // the branch, which would otherwise rewrite asset paths, drop files whose
  // names start with an underscore, and re-render the HTML with its own
  // theme. The published site is already static HTML, so it is served as-is.
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');
  copyFeatureImages(outDir);

  // Sidebar HTML is shared across every page. The active link class is
  // applied inline so each page can highlight its own entry. Feature
  // pages are at features/<slug>.html, so the CSS link target is
  // ../assets/site.css from inside a feature page (root pages use
  // ./assets/site.css).
const publicFeatures = PUBLIC_GUIDE_SLUGS
.map((slug) => features.find((f) => f.slug === slug))
.filter(Boolean);
const renderSidebar = (activeSlug) => {
const linkItem = (slug, title) => {
const cls = activeSlug === slug ? ' class="is-active"' : '';
return '<li><a' + cls + ' href="features/' + slug + '.html">' + escapeHtml(title) + '</a></li>';
};
return `<aside class="sidebar">
<h1><span class="logo">m</span> mouaif docs</h1>
<div class="tag">user guide</div>
<h2>Setup and usage</h2>
<ul>
<li><a href="index.html"${activeSlug === 'home' ? ' class="is-active"' : ''}>Home</a></li>
${publicFeatures.map((f) => linkItem(f.slug, f.title)).join('\n')}
</ul>
</aside>`;
};

  buildLandingPage(outDir);
  buildDocumentationPage(features, renderSidebar('documentation'), outDir);
  buildFeaturePages(features, renderSidebar, outDir);
  buildRedirectPages(outDir);

  let summary = 'landing + documentation + ' + features.length + ' feature page(s)';
  if (withInternal) {
    // Maintainer pages: documentation of the code and of the architectural
    // decisions. Local builds only — the published site is the public subset.
    buildDecisionsPage(renderSidebar('decisions'), outDir);
    buildAgentNotesPage(agentFeatures, outDir);
    buildAgentFeaturePages(agentFeatures, outDir);
    summary += ' + decisions + ' + agentFeatures.length + ' agent note page(s)';
  }

  process.stdout.write('[docs] built ' + summary + ' -> ' + path.relative(ROOT, outDir) + '/\n');

}

main();
