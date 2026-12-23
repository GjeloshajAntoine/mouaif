// Regression test: match the subagent mockup's inline head and full-height
// conversation panel. Agent/task previews are capped so cost/status
// remain visible, and nested messages keep a full-width row. Ordinary tool
// cards keep their existing compact header and bounded output body.
//
// A DOM stub cannot evaluate CSS, so — like
// scripts/test-subagent-expand-state.js — the cascade is resolved from the
// real stylesheet against a modelled head, in both the collapsed AND
// expanded states (the expanded state is where the generic
// `.tool-card.is-expanded .tool-card__args` rule lives).

const fs = require('node:fs');
const path = require('node:path');

const CSS_PATH = path.join(__dirname, '../frontend/src/tool-cards.css');

// ---- Minimal CSS cascade resolver ------------------------------------
//
// Covers the selector constructs the head rules use: descendant compounds
// made of `.class`, `:not(<compound>)`, `:where(<compound>)` and `:empty`.

function splitRules(css) {
  const out = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) out.push({ selector: m[1].trim(), body: m[2] });
  return out;
}

function parseCompound(text) {
  const tokens = [];
  let i = 0;
  const readInner = (openIdx) => {
    let depth = 0;
    for (let j = openIdx; j < text.length; j++) {
      if (text[j] === '(') depth++;
      else if (text[j] === ')') {
        depth--;
        if (depth === 0) return { inner: text.slice(openIdx + 1, j), end: j + 1 };
      }
    }
    return { inner: text.slice(openIdx + 1), end: text.length };
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '.') {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) j++;
      tokens.push({ kind: 'class', name: text.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (ch === ':') {
      const nameMatch = /^:([a-z-]+)/i.exec(text.slice(i));
      if (!nameMatch) {
      tokens.push({ kind: 'pseudo', name: 'unsupported' });
      i++;
      continue;
      }
      const name = nameMatch[1];
      const after = i + nameMatch[0].length;
      if ((name === 'not' || name === 'where') && text[after] === '(') {
        const { inner, end } = readInner(after);
        tokens.push({ kind: name, inner });
        i = end;
        continue;
      }
      if (name === 'empty') { tokens.push({ kind: 'empty' }); i = after; continue; }
      tokens.push({ kind: 'pseudo', name });
      i = after;
      continue;
    }
    let j = i;
    while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) j++;
    if (j === i) { i++; continue; }
    tokens.push({ kind: 'tag', name: text.slice(i, j).toUpperCase() });
    i = j;
  }
  return tokens;
}

function parseSelector(selector) {
  // The fixture tree uses the direct hierarchy from these selectors.
  return selector.split(/\s+/).filter((part) => part && part !== '>').map(parseCompound);
}

function splitTopLevel(text, sep) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out;
}

function compoundMatches(node, tokens) {
  for (const t of tokens) {
    if (t.kind === 'class' && !node.classes.has(t.name)) return false;
    if (t.kind === 'tag' && node.tagName !== t.name) return false;
    if (t.kind === 'empty' && node.childElementCount !== 0) return false;
    if (t.kind === 'pseudo' && t.name !== 'empty') return false;
    if (t.kind === 'not') {
      const inner = splitTopLevel(t.inner, ',').map((s) => s.trim()).filter(Boolean);
      if (inner.some((sel) => compoundMatches(node, parseCompound(sel)))) return false;
    }
    if (t.kind === 'where') {
      const inner = splitTopLevel(t.inner, ',').map((s) => s.trim()).filter(Boolean);
      if (!inner.some((sel) => compoundMatches(node, parseCompound(sel)))) return false;
    }
  }
  return true;
}

function selectorMatches(node, compounds) {
  const last = compounds[compounds.length - 1];
  if (!compoundMatches(node, last)) return false;
  let cursor = node.parentNode;
  for (let k = compounds.length - 2; k >= 0; k--) {
    let found = false;
    while (cursor) {
      if (compoundMatches(cursor, compounds[k])) { found = true; cursor = cursor.parentNode; break; }
      cursor = cursor.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

function countSpecificity(tokens) {
  let s = 0;
  for (const t of tokens) {
    if (t.kind === 'class' || t.kind === 'empty') s += 1;
    if (t.kind === 'pseudo') s += 1;
    if (t.kind === 'not') {
      const inner = splitTopLevel(t.inner, ',').map((x) => x.trim()).filter(Boolean);
      s += Math.max(0, ...inner.map((sel) => countSpecificity(parseCompound(sel))));
    }
  }
  return s;
}

function selectorSpecificity(compounds) {
  return compounds.reduce((sum, c) => sum + countSpecificity(c), 0);
}

// ---- Node model ------------------------------------------------------

function modelNode(tagName, classes, parent) {
  return { tagName: String(tagName).toUpperCase(), classes: new Set(classes), childElementCount: 1, parentNode: parent || null };
}

// `.tool-card__head > .tool-card__args` inside a card, with or without the
// subagent marker. `expanded` toggles `is-expanded` — the state the generic
// `.tool-card.is-expanded .tool-card__args` rule targets.
function headArgs({ subagent, expanded }) {
  const cardClasses = ['tool-card', 'tool-card--result'];
  if (subagent) cardClasses.push('tool-card--subagent');
  if (expanded) cardClasses.push('is-expanded');
  const card = modelNode('div', cardClasses);
  const head = modelNode('span', ['tool-card__head'], card);
  return modelNode('pre', ['tool-card__args'], head);
}

function costLabel() {
  const card = modelNode('div', ['tool-card', 'tool-card--subagent']);
  const head = modelNode('span', ['tool-card__head'], card);
  return modelNode('span', ['tool-card__cost'], head);
}

function agentChip() {
  const card = modelNode('div', ['tool-card', 'tool-card--subagent']);
  const head = modelNode('span', ['tool-card__head'], card);
  return modelNode('span', ['tool-card__agent'], head);
}

// Resolve the winning declaration for one property against `node`,
// comparing by specificity and breaking ties by source order.
function resolveProp(css, node, prop) {
  let winner = null;
  for (const rule of splitRules(css)) {
    if (!rule.selector.includes('.tool-card')) continue;
    const re = new RegExp('(?:^|;)\\s*' + prop + '\\s*:\\s*([^;]+)', 'g');
    // CSS keeps the LAST declaration of a property within a rule (the
    // progressive-enhancement `max-height: 60vh; max-height: 60dvh;` pair
    // depends on it), so match all of them and take the final one.
    let m;
    let value = null;
    while ((m = re.exec(rule.body))) value = m[1].trim();
    if (value == null) continue;
    for (const one of splitTopLevel(rule.selector, ',')) {
      const compounds = parseSelector(one.trim());
      if (!compounds.length) continue;
      if (!selectorMatches(node, compounds)) continue;
      const spec = selectorSpecificity(compounds);
      if (!winner || spec >= winner.spec) winner = { spec, value, selector: one.trim() };
    }
  }
  return winner;
}

const valueOf = (css, node, prop) => {
  const w = resolveProp(css, node, prop);
  return w ? w.value : '(unset)';
};

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed++; console.log('  ok   - ' + name); }
  else { failed++; console.log('  FAIL - ' + name + (detail ? '  -- ' + detail : '')); }
}

function main() {
  const css = fs.readFileSync(CSS_PATH, 'utf8');

  // ---- 1. Match the mockup's single-line header ----------------------
  for (const expanded of [false, true]) {
    const state = expanded ? 'expanded' : 'collapsed';
    const args = headArgs({ subagent: true, expanded });
    check('[' + state + '] the task preview stays on one line',
      valueOf(css, args, 'white-space') === 'nowrap', valueOf(css, args, 'white-space'));
    check('[' + state + '] the task preview ellipsizes',
      valueOf(css, args, 'text-overflow') === 'ellipsis', valueOf(css, args, 'text-overflow'));
    check('[' + state + '] the task can shrink within the head',
      valueOf(css, args, 'min-width') === '0', valueOf(css, args, 'min-width'));
  }
  {
    const card = modelNode('div', ['tool-card', 'tool-card--subagent']);
    const head = modelNode('span', ['tool-card__head'], card);
    check('the subagent head uses one flex row',
      valueOf(css, head, 'display') === 'flex', valueOf(css, head, 'display'));
    check('the subagent head is as tall as any other tool card head',
      valueOf(css, head, 'min-height') === '(unset)',
      valueOf(css, head, 'min-height'));
  }

  // ---- 2. Capped previews leave room for cost/status -----------------
  {
    const chip = agentChip();
    check('the agent chip leaves room for cost and status',
      valueOf(css, chip, 'max-width') === '30%', valueOf(css, chip, 'max-width'));
    check('the capped agent chip is not squeezed away by a long task',
    valueOf(css, chip, 'flex') === '0 0 auto', valueOf(css, chip, 'flex'));
    check('the agent chip preview ellipsizes',
      valueOf(css, chip, 'text-overflow') === 'ellipsis', valueOf(css, chip, 'text-overflow'));
  }
  {
    const cost = costLabel();
    check('the cost never shrinks away',
      valueOf(css, cost, 'flex') === '0 0 auto', valueOf(css, cost, 'flex'));
    check('the cost is never ellipsized',
      valueOf(css, cost, 'text-overflow') === 'clip', valueOf(css, cost, 'text-overflow'));
    check('the cost is not hidden when it overflows',
      valueOf(css, cost, 'overflow') === 'visible', valueOf(css, cost, 'overflow'));
  }

  // ---- 3. Every other tool card is untouched -------------------------
  for (const expanded of [false, true]) {
    const state = expanded ? 'expanded' : 'collapsed';
    const args = headArgs({ subagent: false, expanded });
    check('[generic ' + state + '] the argument stays on one line',
      valueOf(css, args, 'white-space') === 'nowrap', valueOf(css, args, 'white-space'));
    check('[generic ' + state + '] the argument still ellipsizes',
      valueOf(css, args, 'text-overflow') === 'ellipsis', valueOf(css, args, 'text-overflow'));
  }
  {
    const card = modelNode('div', ['tool-card', 'tool-card__result']);
    const head = modelNode('span', ['tool-card__head'], card);
    const full = modelNode('pre', ['tool-card__args', 'tool-card__args--full'],
      modelNode('span', ['tool-card__head'], modelNode('div', ['tool-card', 'is-expanded'])));
    check('an open card unclips the request in its head',
      valueOf(css, full, 'white-space') === 'pre-wrap' && valueOf(css, full, 'overflow') === 'visible',
      valueOf(css, full, 'white-space') + ' / ' + valueOf(css, full, 'overflow'));
    check('a generic head does not wrap its lines',
      valueOf(css, head, 'flex-wrap') === '(unset)', valueOf(css, head, 'flex-wrap'));
  }

  // ---- 4. Bounded conversation panel, one scroller -------------------
  //
  // The panel used to be uncapped (`max-height: none`) so the main
  // transcript owned every scroll. A long delegated run then grew the card
  // past the viewport with no way back to the rest of the conversation, so
  // the panel now carries the cap and is the ONE scroller inside the card:
  // the nested prompt's own 50dvh scroller is neutralised below it, because
  // a second box inside the first swallowed the swipe.
  const expandedCard = modelNode('div', ['tool-card', 'tool-card--subagent', 'is-expanded']);
  const body = modelNode('div', ['tool-card__body'], expandedCard);
  check('the delegated panel is height-capped',
    valueOf(css, body, 'max-height') === '60dvh', valueOf(css, body, 'max-height'));
  check('the panel cap uses dvh, not vh',
    valueOf(css, body, 'max-height').endsWith('dvh'), valueOf(css, body, 'max-height'));
  check('the delegated panel owns the card\'s scrolling',
    valueOf(css, body, 'overflow-y') === 'auto', valueOf(css, body, 'overflow-y'));
  // A cap must sit next to the selector that WINS, or it silently loses the
  // cascade to the generic expanded-body rule. Both the cap and the panel
  // surface live on the `.tool-card`-qualified selector for that reason.
  const shortSelectorRule = /(?:^|\})\s*\.tool-card--subagent \.tool-card__body\s*\{([^}]*)\}/m.exec(css);
  check('the subagent panel rules are not split across two selectors',
    !shortSelectorRule || !/max-height|overflow-y/.test(shortSelectorRule[1]),
    shortSelectorRule ? shortSelectorRule[1].trim() : 'no shorter selector');
  // The nested prompt must not nest a scroller inside the panel's own. The
  // modelled row keeps its `.chat-msg--system` wrapper, so the override has
  // to beat chat-transcript.css's own 50dvh rule at equal specificity by
  // source order (tool-cards.css is imported after it in style.css).
  const sysRow = modelNode('div', ['chat-msg', 'chat-msg--system', 'tool-card__subagent-msg'], body);
  const nestedPrompt = modelNode('pre', ['chat-msg__system-body'], sysRow);
  check('the nested prompt does not nest a second scroller',
    valueOf(css, nestedPrompt, 'overflow') === 'visible', valueOf(css, nestedPrompt, 'overflow'));
  check('the nested prompt is not height-clipped inside the panel',
    valueOf(css, nestedPrompt, 'max-height') === 'none', valueOf(css, nestedPrompt, 'max-height'));
  const genericCard = modelNode('div', ['tool-card', 'is-expanded']);
  const genericBody = modelNode('div', ['tool-card__body'], genericCard);
  check('other tool outputs retain their height cap',
    valueOf(css, genericBody, 'max-height') === '40dvh', valueOf(css, genericBody, 'max-height'));

  const nestedChat = modelNode('div', ['tool-card__subagent-chat'], body);
  for (const role of ['user', 'assistant', 'system']) {
    const row = modelNode('div', ['chat-msg', 'chat-msg--' + role, 'tool-card__subagent-msg'], nestedChat);
    check(role + ' has a full-width nested row', valueOf(css, row, 'width') === '100%', valueOf(css, row, 'width'));
    check(role + ' stretches rather than shrinking to content',
      valueOf(css, row, 'align-self') === 'stretch', valueOf(css, row, 'align-self'));
  }

  console.log('--- ' + passed + ' passed, ' + failed + ' failed ---');
  if (failed) process.exitCode = 1;
}

main();
