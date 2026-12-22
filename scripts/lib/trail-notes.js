'use strict';
// The "Trail notes" page the Inspector guides walk through
// (docs/features/inspector.md, inspector-styles.md, inspector-js-console.md,
// inspector-non-destructive-editing.md). Shared by capture-landing-shots.js
// and capture-inspector-shots.js.
//
// The guides name these details, so keep them: the title, one `button#save`
// labelled "Save trail" with an inline `border-radius: 13px`, 12px and 14px as
// the radii used elsewhere on the page, and one "Trail notes ready" log line.

const TRAIL_TITLE = 'Trail notes';

const TRAIL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TRAIL_TITLE}</title>
<link rel="icon" href="data:,">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f5f6ea; color: #173f3a; font: 16px/1.5 ui-monospace, 'DejaVu Sans Mono', monospace; }
  svg { display: block; width: 100%; height: 130px; }
  main { padding: 18px 20px 28px; }
  .eyebrow { margin: 0; font-size: 11px; font-weight: 700; letter-spacing: 3px; }
  h1 { margin: 6px 0; font-size: 28px; line-height: 1.2; letter-spacing: -1px; }
  .meta { margin: 0 0 16px; }
  button { padding: 12px 20px; border: 0; border-radius: 12px; background-color: #166358; color: #ffffff; font: inherit; font-weight: 700; }
  hr { margin: 22px 0; border: 0; border-top: 1px solid #d5d9c4; }
  .note { padding: 14px; border-radius: 14px; background: #e6ead4; }
</style>
</head>
<body>
<svg viewBox="0 0 390 130" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
  <path fill="#a5dcd5" d="M0 0h390v130H0z"/><circle cx="280" cy="50" r="38" fill="#ffdc84"/>
  <path fill="#659f8d" d="M0 80l80-65 62 55 68-50 70 60 60-40 50 35v55H0z"/>
  <path fill="#397166" d="M0 100l95-42 80 40 75-35 70 35 70-25v57H0z"/>
  <path fill="#164d47" d="M0 118l90-12 110 14 90-20 100 16v14H0z"/>
  <path fill="none" stroke="#ffc36b" stroke-width="9" stroke-linecap="round" d="M215 126c-12-12 12-16-6-24-16-7-36-6-34-16"/>
</svg>
<main>
  <p class="eyebrow">WEEKEND WALK / 04</p>
  <h1>Cedar Ridge Loop</h1>
  <p class="meta">6.2 km · 2 h · Moderate</p>
  <button id="save" type="button" style="border-radius: 13px">Save trail</button>
  <hr>
  <p class="note">Park at the north gate. The ridge path is dry by mid-morning.</p>
  <script>console.info('Trail notes ready');</script>
</main>
</body>
</html>
`;

module.exports = { TRAIL_TITLE, TRAIL_HTML };
