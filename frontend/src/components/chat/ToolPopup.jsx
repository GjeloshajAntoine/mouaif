// mouaif web — Tool popup: floating popover to toggle available tools
//
// A small trigger button in the chat top bar that opens a popup
// with the same hierarchical tool tree shown in the transcript's
// tools card. Changes are persisted immediately via the existing
// toggleTool / toggleToolGroup / toggleAgentFiles / toggleSkill
// callbacks. The popup re-uses the Preact ToolTree component and
// mirrors the state from the chat's tools/agentFiles/mcpServers
// objects.

import { h } from 'preact';
import { useState, useRef, useEffect, useCallback } from 'preact/hooks';
import { ToolTree, buildToolGroups, groupToolNames, childToolName } from '../ToolTree.jsx';
import { groupAuthKey, isBinaryTool, toolPermission } from '../../toolGroups.js';
import { applyToolView, isToolViewActive } from '../../toolView.js';
import { McpAuthSeg, ToolAuthSeg, TOOL_MODE_CHOICES, ASK_USER_MODE_CHOICES } from '../settings/toolAuth.js';
import { rowState, shownMode, pickThrough, pickedMcpMode } from './toolSwitch.js';
import { useClickOutside } from '../../hooks/useClickOutside.js';
import { useBackClose } from '../../hooks/useBackClose.js';
import { useVisualViewport } from '../../hooks/useVisualViewport.js';

// Segment control for Off / Ask / Allow, same model as cards.js.
// Picking Allow clears any allowlist; any other mode keeps it, so an
// ask→off→ask round-trip never loses the patterns. The control itself
// is the shared ToolAuthSeg (../settings/toolAuth.js) — the same
// component the chat tools card and project settings render, so every
// tool row (subagent included) is built by one code path.
// `row` (from toolSwitch.rowState) makes the switch the row's only control:
// it reads Off for a row left out of the chat, and a pick that turns the row
// on selects it first through `onSelect` (the checkbox's old path).
function AuthSegment({ toolName, groupId, current, onSave, row, onSelect }) {
if (!current || !current.mode) return null;
return h(ToolAuthSeg, {
tool: toolName,
name: toolName,
mode: row ? shownMode(row, current.mode) : current.mode,
allowlist: Array.isArray(current.allowlist) ? current.allowlist : [],
modes: isBinaryTool(toolName) || isBinaryTool(groupId) ? ASK_USER_MODE_CHOICES : TOOL_MODE_CHOICES,
namePrefix: 'popup-auth-' + groupId,
// Same contract as the transcript tools card: the popup's pick is a
// per-chat override, written in ONE request (decisions §17). The old
// clear-then-write pair raced, so a slow clear could revert the pick.
onPick: (mode, allowlist) => {
  const save = () => onSave && onSave(toolName, mode, allowlist);
  return row ? pickThrough(row, mode, onSelect, save) : save();
}
});
}

export function ToolPopup(props) {
  const {
    tools,
    mcpServers,
    usedTools,
    agentFiles,
    skills,
    toolAuth,
    mcpAuth,
    onToggleTool,
    onToggleToolGroup,
    onToggleAgentFiles,
    onToggleAgentFile,
    onToggleSkills,
    onToggleSkill,
    onSaveToolAuth,
    onSaveMcpAuth,
    onReloadMcpServer,
    mcpStartBusy,
    mcpStartErrors,
    projectDir,
    chatId,
    draftCommand,
    getDraftCommand,
  } = props;
  const [open, setOpen] = useState(false);
  const popupRef = useRef(null);
  const triggerRef = useRef(null);
  useClickOutside([popupRef, triggerRef], () => setOpen(false), open);
  useBackClose(open, () => setOpen(false));

  // Shell review (docs/features/shell-review.md). The sheet is lazy-loaded on
  // first open, the same way the CLI / Git modals are: it is a full-screen
  // surface, not something every chat render should pay for. The draft command
  // seeds its field, which is the whole point of the row — paste or type a
  // command in the composer, then ask a second model about it.
  const [reviewOpen, setReviewOpen] = useState(false);
  const [ShellReviewSheet, setShellReviewSheet] = useState(null);
  useEffect(() => {
    if (!reviewOpen || ShellReviewSheet) return;
    let cancelled = false;
    import('./ShellReviewSheet.jsx').then((mod) => {
      if (!cancelled) setShellReviewSheet(() => mod.ShellReviewSheet);
    }).catch(() => {
      if (!cancelled) setShellReviewSheet(null);
    });
    return () => { cancelled = true; };
  }, [reviewOpen, ShellReviewSheet]);

  function openReview(command) {
    // Closing the popup first keeps the sheet as the only dialog on screen;
    // two stacked sheets would fight over Escape (see hooks/modalStack.js).
    setOpen(false);
    setReviewCommand(typeof command === 'string' ? command : '');
    setReviewOpen(true);
  }
  const [reviewCommand, setReviewCommand] = useState('');

  // Anchor the fixed popover below the complete, wrapping chat header. Using
  // only the trigger bottom makes the top-bar variant overlap the model row.
  const [popupStyle, setPopupStyle] = useState({});
  const syncAvailableHeight = useCallback(() => {
    if (!triggerRef.current) return;
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const header = triggerRef.current.closest('.chat-view__head');
    const headerRect = header && header.getBoundingClientRect();
    const viewport = window.visualViewport;
    const viewportHeight = viewport ? viewport.height : window.innerHeight;
    const viewportBottom = (viewport ? viewport.offsetTop : 0) + viewportHeight;
    const anchorBottom = Math.max(triggerRect.bottom, headerRect ? headerRect.bottom : 0);
    const available = Math.max(0, Math.floor(viewportBottom - anchorBottom - 10));
    const maxHeight = Math.min(400, Math.floor(viewportHeight * 0.6), available);
    setPopupStyle({
      top: Math.floor(anchorBottom + 4) + 'px',
      right: Math.max(10, Math.floor(window.innerWidth - triggerRect.right)) + 'px',
      maxHeight: maxHeight + 'px'
    });
  }, []);
  useVisualViewport(syncAvailableHeight, open);

  // Build the groups for the tool tree only when the popup is open.
  // When closed, the trigger button renders alone, so rebuilding the
  // entire native + MCP tool tree and every AuthSegment VNode on every
  // ChatView re-render (e.g. while typing) is pure wasted work.
  let groups = [];
  let simplified = false;
  if (open) {
    const catalog = (tools && tools.catalog) || [];
    const filter = tools && tools.filter;
    const used = usedTools || new Set();
    const servers = mcpServers || [];
    groups = buildToolGroups(catalog, servers, filter, used, { native: toolAuth || {}, mcp: mcpAuth || {} });
    // Simplified tool view (docs/features/simplified-tool-view.md): the
    // project's own categories, with a switch back to every tool.
    simplified = isToolViewActive(tools && tools.view);

    // Inject auth segments on known groups and their child tools
    const auth = toolAuth || {};
    function segMode(m) { return m === 'allowlist' ? 'ask' : m; }
    for (const g of groups) {
      // Same app-wide group model as the transcript card and project settings:
      // the row resolves its own authorization key, so no surface keeps a
      // parallel map of "which group means which tool".
      const authName = groupAuthKey(g.id);
      if (authName) {
        const cur = auth[authName] || { mode: 'ask' };
        g.control = h(AuthSegment, {
          toolName: authName,
          groupId: g.id,
          current: { mode: segMode(cur.mode), allowlist: Array.isArray(cur.allowlist) ? cur.allowlist : [] },
          onSave: onSaveToolAuth,
          row: rowState(g),
          onSelect: onToggleToolGroup
        });
        for (const child of (g.tools || [])) {
          const leafBinary = isBinaryTool(child.id);
          const inherited = cur.mode || 'ask';
          const leafCur = auth[child.id];
          const rawMode = inherited === 'off'
            ? 'off'
            : ((leafCur && leafCur.mode) || inherited);
          const leafMode = leafBinary && rawMode === 'allow' ? 'ask' : rawMode;
          child.control = h(AuthSegment, {
            toolName: child.id,
            groupId: g.id + '-' + child.id,
            current: { mode: segMode(leafMode), allowlist: Array.isArray(leafCur && leafCur.allowlist) ? leafCur.allowlist : (Array.isArray(cur.allowlist) ? cur.allowlist : []) },
            onSave: onSaveToolAuth,
            row: rowState(child, g),
            onSelect: onToggleToolGroup
          });
        }
      }
    }

    // MCP authorization — same layered model as the chat Tools card and
    // the project settings tree: one Off/Ask/Allow segment per MCP server
    // group (the per-server override, showing the effective mode), plus one
    // segment per MCP child tool. Writes go through onSaveMcpAuth so the
    // card and settings page stay in sync.
    const mcpAuthState = mcpAuth || { mode: 'ask', allowlist: [], servers: {}, tools: {} };
    for (const g of groups) {
      if (!g.id.startsWith('mcp-')) continue;
      const slug = g.id.slice(4);
      const serverRow = rowState(g);
      g.control = h(McpAuthSeg, {
        name: g.name,
        slug,
        servers: mcpAuthState.servers,
        shared: mcpAuthState,
        namePrefix: 'popup-mcp',
        shownMode: serverRow.on ? null : 'off',
        onSave: (patch) => pickThrough(serverRow, pickedMcpMode(patch, slug), onToggleToolGroup,
          () => onSaveMcpAuth && onSaveMcpAuth(patch))
      });
      for (const child of (g.tools || [])) {
        const eff = toolPermission(child.id, auth, mcpAuthState);
        const childMode = eff && eff.mode ? eff.mode : 'ask';
        const childList = eff && Array.isArray(eff.allowlist) ? eff.allowlist : [];
        const leafRow = rowState(child, g);
        child.control = h(ToolAuthSeg, {
          tool: child.id,
          name: child.name,
          mode: shownMode(leafRow, childMode),
          allowlist: childList,
          modes: TOOL_MODE_CHOICES,
          namePrefix: 'popup-mcp-' + slug + '-leaf',
          onPick: (mode, allowlist) => pickThrough(leafRow, mode, onToggleToolGroup,
            () => onSaveMcpAuth && onSaveMcpAuth({ tools: { [child.id]: { mode, allowlist } } }))
        });
      }
      // Busy marker for the row's "…" start control. Without it the button
      // looked dead for the whole multi-second MCP cold start.
      if (g.serverId && g.serverId === mcpStartBusy) g.reloadBusy = true;
      if (g.serverId && mcpStartErrors && mcpStartErrors[g.serverId]) g.startError = mcpStartErrors[g.serverId];
    }
  }

  // Start a stopped-but-enabled MCP server on demand, exactly like the
  // transcript tools card does — the popup used to render ToolTree
  // without any handler, so its "…" control silently did nothing.
  function handleReloadServer(group) {
    const id = group && group.serverId;
    if (!id || !onReloadMcpServer) return;
    onReloadMcpServer(id);
  }

  function handleToggleGroup(groupId, checked) {
    if (groupId === 'agent-files') {
      if (onToggleAgentFiles) onToggleAgentFiles(checked);
      return;
    }
  if (groupId === 'skills') {
    if (onToggleSkills) onToggleSkills(checked);
    return;
  }
    if (onToggleToolGroup) {
      const group = groups.find((g) => g.id === groupId);
      // The filter stores tool NAMES: a category's children share one tool and
      // key their rows by action (see groupToolNames). A stopped MCP server with
      // no cached tools yet still toggles its server gate via mcp__<slug>__*.
      if (group) {
        const names = groupToolNames(group);
        if (!names.length && group.id.startsWith('mcp-')) {
          onToggleToolGroup(['mcp__' + group.id.slice(4) + '__*'], checked);
        } else {
          onToggleToolGroup(names, checked);
        }
      }
    }
  }

  function handleToggleTool(groupId, toolId, checked) {
    if (groupId === 'agent-files') {
      // A file row switches that file only; the group checkbox above is
      // the all-on / all-off shortcut (handleToggleGroup).
      if (onToggleAgentFile) onToggleAgentFile(toolId, checked);
      return;
    }
    if (groupId === 'skills') {
      // A row switch stays on its row; the group checkbox above is
      // the all-on / all-off shortcut (handleToggleGroup).
      if (onToggleSkill) onToggleSkill(toolId, checked);
      return;
    }
    // Every child row toggles its own function name.
    const group = groups.find((g) => g.id === groupId);
    if (onToggleTool) onToggleTool(childToolName(group, toolId), checked);
  }

  // Regroup after the controls are attached; the handlers above read
  // `groups` when they run. Agent files and Skills below stay as they are.
  if (open) {
    if (simplified) groups = applyToolView(groups, tools.view);

    // If agent files are available, add a synthetic group for them
    const af = agentFiles || { files: [], disabled: [], enabled: true, projectLocked: false };
    if (af.files.length) {
      // Same group-checkbox convention as skills below: `checked` means every
      // file is on, so a partial selection shows the indeterminate dash.
      const afOff = new Set(Array.isArray(af.disabled) ? af.disabled : []);
      const afOn = af.enabled ? af.files.filter((f) => !afOff.has(f)).length : 0;
      groups.push({
        id: 'agent-files',
        name: 'Agent files',
        description: !afOn ? 'off' : (afOn === af.files.length ? 'all selected' : afOn + ' of ' + af.files.length + ' selected'),
        checked: afOn === af.files.length,
        disabled: !!af.projectLocked,
        disabledReason: af.projectLocked ? 'Locked off by Settings → Project.' : '',
        alwaysExpanded: true,
        tools: af.files.map((f) => ({
          id: f,
          name: f,
          description: '',
          checked: !!af.enabled && !afOff.has(f),
          disabled: !!af.projectLocked
        }))
      });
    }

    const sk = skills || { items: [], enabled: true, projectLocked: false };
    if (sk.items.length) {
      // Group checkbox follows the ToolTree convention (see buildToolGroups):
      // `checked` means every child is on, so a partial selection renders as an
      // indeterminate dash whose next tap turns the whole family ON. With
      // `checked: sk.enabled` a half-selected group showed a dash but flipped
      // everything OFF on tap — the opposite of what the dash promises.
      const selectable = sk.items.filter((s) => !s.disabled);
      const allOn = selectable.length > 0 && selectable.every((s) => !s.chatDisabled);
      groups.push({
        id: 'skills',
        name: 'Skills',
        description: sk.enabled ? 'available metadata' : 'off',
        checked: !!sk.enabled && allOn,
        disabled: !!sk.projectLocked || !selectable.length,
        disabledReason: sk.projectLocked ? 'Locked off by Settings → Project.' : (!selectable.length ? 'Every skill is disabled by the project.' : ''),
        alwaysExpanded: true,
        tools: sk.items.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description || '',
          checked: sk.enabled && !s.disabled && !s.chatDisabled,
          disabled: !!sk.projectLocked || !!s.disabled,
          disabledReason: s.disabled ? 'Disabled in Settings → Project' : ''
        }))
      });
    }
  }

  return h('div', { class: 'tool-popup' },
    h('button', {
      ref: triggerRef,
      class: 'glyph-btn chat-view__toolbar-btn tool-popup__trigger',
      type: 'button',
      onClick: () => setOpen(!open),
      'aria-label': 'Toggle available tools',
      'aria-haspopup': 'true',
      'aria-expanded': String(open),
      title: 'Tool settings'
    },
      h('svg', {
      viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': 'true',
      fill: 'none', stroke: 'currentColor', 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round'
      },
      h('path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0L21.4 5.6a6 6 0 0 1-7.9 7.9l-6.8 6.8a2.1 2.1 0 0 1-3-3l6.8-6.8a6 6 0 0 1 7.9-7.9l-3.7 3.7Z' })
      )
    ),
    open && h('div', {
      ref: popupRef,
      class: 'tool-popup__layer',
      'aria-label': 'Tool settings'
    },
      h('div', {
        class: 'tool-popup__popup',
        role: 'dialog',
        'aria-label': 'Tool settings',
        style: popupStyle
      },
        h('div', { class: 'tool-popup__head' },
        h('span', { class: 'tool-popup__title' }, 'Tools'),
        h('button', {
        class: 'glyph-btn tool-popup__close',
        type: 'button',
        onClick: () => setOpen(false),
        'aria-label': 'Close'
        }, '\u00D7')
        ),
        h('div', { class: 'tool-popup__body' },
          h(ToolTree, {
            groups,
            onToggleGroup: handleToggleGroup,
            onToggleTool: handleToggleTool,
            onReloadServer: handleReloadServer,
            // Rows with a switch show only the switch, and a category of
            // switched tools has no checkbox (toolSwitch.js); agent files
            // and skills have no switch, so they keep their checkboxes.
            hideControlledCheckboxes: true,
            // Remount on a view switch so each view starts collapsed.
            key: simplified ? 'view' : 'all',
            collapsedByDefault: true,
            class: 'tool-popup__tree'
          })
        ),
        // Shell review — a second model reads a command before it is run.
        // Its own action row, above the footer: it is not a tool toggle (it
        // grants nothing and runs nothing), so it does not belong in the tree.
        h('div', { class: 'tool-popup__actions' },
        h('button', {
        class: 'tool-popup__action',
        type: 'button',
        onClick: () => openReview(typeof getDraftCommand === 'function' ? (getDraftCommand() || '') : (draftCommand || '')),
        'aria-haspopup': 'dialog',
        title: 'Ask a second model what a shell command would do'
        },
        h('span', { class: 'tool-popup__action-icon', 'aria-hidden': 'true' },
        h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
          h('path', { d: 'M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z' }),
          h('circle', { cx: '12', cy: '12', r: '2.8' })
        )
        ),
        h('span', { class: 'tool-popup__action-body' },
        h('span', { class: 'tool-popup__action-label' }, 'Review a command'),
        h('span', { class: 'tool-popup__action-sub' }, 'Ask a second model what it would do — nothing runs')
        ),
        h('span', { class: 'tool-popup__action-chev', 'aria-hidden': 'true' }, '›')
        )
        ),
        h('div', { class: 'tool-popup__foot' },
        h('span', { class: 'tool-popup__foot-note' },
        'Actions run immediately. Off / Ask / Allow here applies to this chat only; project-wide modes live in Settings → Project. Tools marked \u25CF have been used in this chat.'
        )
        )
      )
    ),
    // The review sheet renders outside the popup's fixed card so it can own the
    // whole viewport (a sheet inside a positioned popover would be clipped by
    // the popup's max-height). Lazy component: null until its chunk has loaded.
    reviewOpen && ShellReviewSheet
      ? h(ShellReviewSheet, {
        projectDir: projectDir || '',
        chatId: chatId || '',
        initialCommand: reviewCommand,
        onClose: () => setReviewOpen(false)
      })
      : null
  );
}
