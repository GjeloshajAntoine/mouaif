'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const strip = (s) => s.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
(async () => {
  const panel = read('frontend/src/components/inspector/StylesPanel.jsx');
  const blockSource = read('frontend/src/components/inspector/RuleBlock.jsx');
  const editor = read('frontend/src/components/inspector/RuleEditor.jsx');
  assert.ok(panel.includes('h(RulesView, {') && blockSource.includes('h(RuleEditor, {'));
  assert.ok(!/sheetPortal|inspector__overlay|aria-modal/.test(editor), 'inline editor has no portal, backdrop or modal');
  assert.match(blockSource, /editable && editor && !draft && active === '\+' \? renderEditor\(null\)/);
  assert.match(blockSource, /onClose: \(\) => setActive\(null\)/);
  const field = editor.indexOf("'aria-label': 'CSS value'");
  const tools = editor.indexOf("class: 'rule-editor-buttons'");
  const choices = editor.indexOf("class: 'rule-editor-options'");
  const advanced = editor.indexOf('h(ValueHelpers,');
  assert.ok(field > 0 && tools > field && choices > tools && advanced > choices);
  assert.match(editor, /el\.focus\(\{ preventScroll: true \}\)/);
  assert.match(editor, /scrollIntoView\(\{ block: 'nearest' \}\)/);
  assert.match(editor, /if \(e\.key === 'Escape'\) \{ e\.stopPropagation\(\); onClose\(\); \}/);
  assert.match(editor, /function back\(\) \{\s*live\.flush\(\);\s*onClose\(\)/);
  const ctx = vm.createContext({
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (value) => [value, () => {}]
  });
  for (const file of ['valueKinds.js', 'touchValues.js', 'ValueUnitPicker.jsx']) vm.runInContext(strip(read('frontend/src/components/inspector/' + file)), ctx);
  let picked;
  const treeOut = ctx.ValueUnitPicker({ prop:'width', value:'16px', ctx:{rootFontSize:16}, onChange:v=>{picked=v;} });
  const walk = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n,...n.children.flatMap(walk)];
  const nodes = walk(treeOut);
  assert.equal(nodes.filter(n=>n.type==='input' && n.props.type==='checkbox').length, 1, 'conversion is one labelled checkbox, not another tab strip');
  assert.ok(nodes.some(n=>n.type==='details' && n.props.class==='inspector__value-other-units'), 'uncommon units collapse');
  const current = nodes.find(n=>n.type==='button' && n.children[0]==='px');
  assert.equal(current.props.disabled,false,'selected unit remains high contrast, not disabled-faded');
  nodes.find(n=>n.type==='button' && n.children[0]==='rem').props.onClick();
  assert.equal(picked,'16rem');
  const css = read('frontend/src/components/inspector/ruleEditor.css');
  const block = /\.rule-editor\s*\{([^}]+)\}/.exec(css)[1];
  assert.ok(!/position:\s*(fixed|absolute)|overflow-y|height:/.test(block), 'editor has no independent viewport/scroller');
  const theme = read('frontend/src/base.css') + read('frontend/src/inspector-styles-surface.css');
  const tokens = Object.fromEntries([...theme.matchAll(/^\s*--([\w-]+):\s*(#[\da-f]+)/igm)].map(m=>[m[1],m[2]]));
  assert.match(theme, /--muted-2: var\(--muted\)/);
  tokens['muted-2'] = tokens.muted;
  const { contrast } = await import('../frontend/src/components/inspector/contrast.js');
  for (const surface of ['surface','surface-2','surface-3']) {
    for (const text of ['fg','fg-soft','muted','muted-2']) assert.ok(contrast(tokens[surface],tokens[text]).ratio >= 4.5, text+' on '+surface+' meets AA');
    assert.ok(contrast(tokens[surface],tokens['border-strong']).ratio >= 3, 'control boundary meets 3:1 on '+surface);
  }
  console.log('PASS inline Inspector editor (no layers, ordered controls, return navigation, compact units, text/control contrast)');
})().catch(e=>{console.error(e);process.exitCode=1;});
