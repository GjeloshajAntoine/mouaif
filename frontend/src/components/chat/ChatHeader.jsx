// mouaif web — Chat view header + customizable header layout
import { h } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ModelPickerField } from '../ModelPickerField.jsx';
import { ToolPopup } from './ToolPopup.jsx';
import { HeaderEditPanel, useHeaderLongPress, useHeaderWysiwygDrag } from './HeaderEditPanel.jsx';
import {
  loadHeaderLayout,
  saveHeaderLayout,
  resetHeaderLayout,
  elementVariant,
  nextElementVariant,
  moveHeaderElement,
  HEADER_ELEMENT_MAP,
} from './headerLayout.js';
import {
  setThinkingCustomOpen,
  commitThinkingCustom,
  thinkingCustomOpen,
  syncThinkingSelect,
  saveRunSettings,
} from './thinking.js';
import { updateUsageSummary } from './usage.js';
import { updateMetaLine } from './meta.js';

export function ChatHeader({
  projectDir,
  chatId,
  refs,
  state,
  picker,
  composerText,
  runningVisible,
  authStamp,
  toolDataStamp,
  mcpStartBusy,
  chatSwitcherOpen,
  chatSwitcherList,
  chatSwitcherLoading,
  onBack,
  onToggleChatSwitcher,
  onChatSwitcherScroll,
  onSwitchChat,
  onPickerPick,
  onPickerTogglePin,
  onPickerOpen,
  onRefreshAllProviders,
  onPickerOpenChange,
  updateChat,
}) {
  const [headerLayout, setHeaderLayout] = useState(loadHeaderLayout);
  const [headerEditOpen, setHeaderEditOpen] = useState(false);
  const [chatHeadStamp, setChatHeadStamp] = useState(0);
  const [traceBusy, setTraceBusy] = useState(false);
  const headerRef = useRef(null);
  const headerTrayRef = useRef(null);

  const onChangeHeaderLayout = useCallback((next) => setHeaderLayout(saveHeaderLayout(next)), []);
  const onResetHeaderLayout = useCallback(() => setHeaderLayout(resetHeaderLayout()), []);
  const onCycleHeaderVariant = useCallback((id) => {
    setHeaderLayout((prev) => saveHeaderLayout(nextElementVariant(prev, id)));
  }, []);
  const onAddHeaderElement = useCallback((id) => {
    const meta = HEADER_ELEMENT_MAP[id];
    const zone = meta && meta.defaultRow === 'model' ? 'model' : 'top';
    setHeaderLayout((prev) => saveHeaderLayout(moveHeaderElement(prev, id, zone)));
  }, []);

  const chatRecord = state.chat || {};
  const activeChatTitle = chatRecord.title || '';
  const traceOn = chatRecord.trace === true;

  useEffect(() => {
    if (!chatHeadStamp) return;
    updateMetaLine(refs, state);
    updateUsageSummary(state, null, refs);
  }, [chatHeadStamp, refs, state]);

  useEffect(() => {
    if (refs.chatName.current && state.chat) {
    refs.chatName.current.textContent = activeChatTitle || chatId;
    }
    updateMetaLine(refs, state);
    updateUsageSummary(state, null, refs);
    syncThinkingSelect(refs, state);
    if (refs.maxOutputTokens && refs.maxOutputTokens.current) {
      refs.maxOutputTokens.current.value = (state.chat && state.chat.maxOutputTokens) || '';
    }
  }, [headerLayout, headerEditOpen, chatId, activeChatTitle, refs, state]);

  const headerDrag = useHeaderWysiwygDrag({
    active: headerEditOpen,
    layout: headerLayout,
    headerRef,
    trayRef: headerTrayRef,
    onChange: onChangeHeaderLayout,
  });
  const headerLongPress = useHeaderLongPress({
    enabled: !headerEditOpen,
    onTrigger: (e, slot) => {
      if (slot) headerDrag.startHeldDrag(e, slot);
      setHeaderEditOpen(true);
    },
  });

  const onToggleTrace = useCallback(() => {
    if (!chatId || traceBusy) return;
    setTraceBusy(true);
    updateChat({ trace: !traceOn })
      .then(() => setChatHeadStamp((v) => v + 1))
      .catch(() => {})
      .then(() => setTraceBusy(false));
  }, [chatId, traceBusy, traceOn, updateChat]);

  const headerSlots = {
    title: h('div', { key: 'title', class: 'chat-view__title-stack', 'data-switcher': '1' },
      h('button', {
        ref: refs.chatSwitcherTrigger,
        class: 'chat-view__chat-switcher-trigger',
        type: 'button',
        onClick: onToggleChatSwitcher,
        'aria-label': 'Switch chat',
        'aria-haspopup': 'true',
        'aria-expanded': String(chatSwitcherOpen),
      },
        h('div', { class: 'chat-view__chat-switcher-title' },
          h('div', { ref: refs.chatName, class: 'chat-view__name' }),
          h('div', { ref: refs.chatMeta, class: 'chat-view__meta' })
        ),
        h('svg', { class: 'chat-view__chat-switcher-caret', viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', { d: 'm4 6 4 4 4-4', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' })
        )
      ),
      h('div', {
        ref: refs.chatSwitcherPop,
        class: 'chat-view__chat-switcher-pop',
        hidden: !chatSwitcherOpen,
        role: 'listbox',
        'aria-label': 'Switch to a chat',
        onScroll: onChatSwitcherScroll,
      },
        chatSwitcherList.map((c) =>
          h('button', {
            key: c.id,
            class: 'chat-view__chat-switcher-item' + (c.id === chatId ? ' is-current' : ''),
            type: 'button',
            role: 'option',
            'aria-selected': String(c.id === chatId),
            onClick: () => onSwitchChat(c.id),
          },
            h('span', { class: 'chat-view__chat-switcher-item-title' }, (c.title && c.title.trim()) ? c.title : 'New chat'),
            h('span', { class: 'chat-view__chat-switcher-item-model' }, c.modelId || ''),
            c.id === chatId && runningVisible
              ? h('span', { class: 'chat-view__chat-switcher-running', 'aria-hidden': 'true' })
              : null
          )
        ),
        !chatSwitcherList.length ? h('div', { class: 'chat-view__chat-switcher-empty' }, 'No other chats') : null,
        h('div', {
          class: 'chat-view__chat-switcher-more',
          hidden: !chatSwitcherLoading,
        }, 'Loading more…')
      )
    ),
    usage: h('div', {
    key: 'usage',
    ref: refs.usageSummaryRef,
    class: 'chat-view__usage-summary',
    'aria-label': 'Chat usage and provider credit',
    }),
    model: h('div', { key: 'model', class: 'chat-view__model-slot' },
      h(ModelPickerField, {
        models: picker.models,
        value: picker.value,
        variant: 'chat',
        preferenceContext: { projectDir, chatId },
        open: picker.open,
        onOpenChange: onPickerOpenChange,
        noProviders: !state.providers.length,
        pinned: picker.pinned,
        onTogglePin: onPickerTogglePin,
        recent: picker.recent,
        extraProviders: picker.providers,
        refresh: onRefreshAllProviders,
        refreshEmpty: 'Refresh models',
        ariaLabel: 'Pick model',
        onOpen: onPickerOpen,
        onChange: onPickerPick,
      },
        h('div', { class: 'chat-view__picker-maxout' },
          h('label', null, 'Max output tokens · chat fallback',
            h('input', {
              ref: refs.maxOutputTokens,
              defaultValue: chatRecord.maxOutputTokens || '',
              class: 'input chat-view__picker-maxout-input',
              type: 'number',
              min: 1,
              inputMode: 'numeric',
              placeholder: 'Blank to inherit',
              onBlur: (e) => {
                const v = e.currentTarget.value.trim();
                if (state.chat && v !== (state.chat.maxOutputTokens || '')) {
                  saveRunSettings(state, { maxOutputTokens: v }, updateChat);
                }
              },
              onKeydown: (e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              },
            })
          ),
          h('small', null, 'For output and header thinking, Chat values in Model options win. Chat fallbacks override Project and App defaults.')
        )
      )
    ),
    thinking: h('div', { key: 'thinking', class: 'chat-view__thinking-slot' },
    h('select', {
      ref: refs.thinkingLevel,
      class: 'input chat-view__thinking-select tap-target',
        'aria-label': 'Thinking level · chat fallback',
        title: 'Thinking fallback: below this model’s Chat setting, above Project and App defaults.',
        'data-allow-custom': '1',
        onChange: (e) => {
          const v = e.currentTarget.value;
          setThinkingCustomOpen(refs, v === '__custom__');
          if (v !== '__custom__') saveRunSettings(state, { thinkingLevel: v }, updateChat);
        },
      }),
      h('input', {
        ref: refs.thinkingLevelCustom,
        class: 'input chat-view__thinking-custom',
        type: 'text',
        hidden: true,
        placeholder: 'e.g. 4096, minimal, low, high',
        'aria-label': 'Custom thinking level · chat fallback',
        onInput: () => {
          refs._thinkingCustomOpen = true;
        },
        onBlur: (e) => {
          const v = e.currentTarget.value.trim();
          if (!thinkingCustomOpen(refs)) return;
          if (!v) return;
          commitThinkingCustom(refs);
          saveRunSettings(state, { thinkingLevel: v }, updateChat);
          syncThinkingSelect(refs, state);
        },
        onKeydown: (e) => {
          if (e.key === 'Enter') {
            const v = e.currentTarget.value.trim();
            if (thinkingCustomOpen(refs)) {
              commitThinkingCustom(refs);
              saveRunSettings(state, { thinkingLevel: v }, updateChat);
              syncThinkingSelect(refs, state);
            }
            e.currentTarget.blur();
          }
        },
      })
    ),
    settings: h('a', {
      key: 'settings',
      class: 'glyph-btn chat-view__iconbtn chat-view__iconbtn--round tap-target',
      draggable: false,
      href: '#/settings/project?projectDir=' + encodeURIComponent(projectDir || '') + '&chatId=' + encodeURIComponent(chatId || ''),
      'aria-label': 'Project settings',
      title: 'Settings',
    },
      h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': 'true' },
        h('path', { d: 'M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.84a.5.5 0 0 0-.5.42l-.36 2.54a7.03 7.03 0 0 0-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.66 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88L2.78 14.16a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.5.39 1.05.71 1.63.94l.36 2.54a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.54c.58-.23 1.13-.55 1.63-.94l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.04-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z', fill: 'currentColor' })
      )
    ),
    tools: h('div', { key: 'tools', class: 'chat-view__tools-slot' },
      h(ToolPopup, {
        tools: state.tools,
        mcpServers: state.mcpServers,
        usedTools: state.usedTools,
        agentFiles: state.agentFiles,
        skills: state.skills,
        toolAuth: state.toolAuth,
        mcpAuth: state.mcpAuth,
        onToggleTool: state._toggleTool,
        onToggleToolGroup: state._toggleToolGroup,
        onToggleAgentFiles: state._toggleAgentFiles,
        onToggleAgentFile: state._toggleAgentFile,
        onToggleSkills: state._toggleSkills,
        onToggleSkill: state._toggleSkill,
        onSaveToolAuth: state._saveToolAuth,
        onSaveMcpAuth: state._saveMcpAuth,
        onReloadMcpServer: state._startMcpServer,
        mcpStartBusy,
        mcpStartErrors: state._mcpStartErrors,
        projectDir,
        chatId,
        getDraftCommand: () => (refs.promptInput.current ? refs.promptInput.current.value : composerText),
        authStamp,
        toolDataStamp,
      })
    ),
    trace: h('button', {
      key: 'trace',
      type: 'button',
      class: 'chat-view__headbtn chat-view__headbtn--trace'
        + (traceOn ? ' is-on' : '')
        + (elementVariant(headerLayout, 'trace') === 'icon' ? ' chat-view__headbtn--icon' : ''),
      onClick: onToggleTrace,
      disabled: traceBusy,
      'aria-pressed': String(traceOn),
      title: traceOn ? 'Trace file is being written — tap to stop' : 'Write this chat to a trace file',
      'aria-label': 'Trace to file: ' + (traceOn ? 'on' : 'off'),
    },
      h('span', { class: 'chat-view__headbtn-dot', 'aria-hidden': 'true' }),
      elementVariant(headerLayout, 'trace') === 'label'
        ? h('span', { class: 'chat-view__headbtn-text' }, traceOn ? 'trace on' : 'trace off')
        : null
    ),
  };

  const renderHeaderSlot = (id, zone) => {
    const content = headerSlots[id];
    if (!content) return null;
    const isDragging = headerEditOpen && headerDrag.drag && headerDrag.drag.id === id;
    const variant = elementVariant(headerLayout, id);
    return h('div', {
      key: id + '-' + variant,
      class: 'chat-view__head-slot chat-view__head-slot--' + id +
        (headerEditOpen ? ' is-editable' : '') +
        (isDragging ? ' is-dragging' : ''),
      'data-header-el': id,
      'data-header-variant': variant || undefined,
      onPointerDown: headerEditOpen ? (e) => headerDrag.startDrag(e, id, zone) : undefined,
      onClickCapture: headerEditOpen ? (e) => {
        e.preventDefault();
        e.stopPropagation();
      } : undefined,
    }, content);
  };

  const renderTopRowItems = (ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const next = ids[i + 1];
      if (headerLayout.stacks.title && id === 'title' && next === 'usage') {
        out.push(
          h('div', { key: 'col-title-usage', class: 'chat-view__head-col chat-view__head-col--title' },
            renderHeaderSlot('title', 'top'),
            renderHeaderSlot('usage', 'top')
          )
        );
        i++;
        continue;
      }
      const stackedIcons = headerLayout.stacks.icons &&
        ((id === 'settings' && next === 'tools') || (id === 'tools' && next === 'settings'));
      if (stackedIcons) {
        out.push(
          h('div', { key: 'col-icons', class: 'chat-view__head-col chat-view__head-icons' },
            renderHeaderSlot(id, 'top'),
            renderHeaderSlot(next, 'top')
          )
        );
        i++;
        continue;
      }
      out.push(renderHeaderSlot(id, 'top'));
    }
    return out;
  };

  const hasSeparatedLayout = headerLayout.top.join(',') === 'title,usage,settings,tools' &&
    headerLayout.model.join(',') === 'model,thinking' &&
    !headerLayout.stacks.title && !headerLayout.stacks.icons;
  const isTopDrop = headerEditOpen && headerDrag.drag && headerDrag.drag.target && headerDrag.drag.target.zone === 'top';
  const isModelDrop = headerEditOpen && headerDrag.drag && headerDrag.drag.target && headerDrag.drag.target.zone === 'model';

  return h('div', { class: 'chat-view__head-wrap', style: 'display:contents' },
    h('div', {
      ref: headerRef,
      class: 'chat-view__head' + (hasSeparatedLayout ? ' has-separated-layout' : '') +
      (headerEditOpen ? ' is-editing' : ''),
      onPointerDown: headerLongPress.onPointerDown,
      onContextMenu: (e) => { e.preventDefault(); },
    },
      h('div', {
        class: 'chat-view__head-row chat-view__head-row--top' + (isTopDrop ? ' is-drop-target' : ''),
        'data-header-row': 'top',
      },
        h('button', { ref: refs.back, class: 'chat-view__back', type: 'button', onClick: onBack, 'aria-label': 'Back to chats' },
        h('svg', { viewBox: '0 0 24 24', width: 22, height: 22, 'aria-hidden': 'true' },
        h('path', { d: 'M20 12H4m7-7-7 7 7 7', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' })
        )
        ),
        renderTopRowItems(headerLayout.top)
      ),
      (headerLayout.model.length > 0 || headerEditOpen)
        ? h('div', {
            class: 'chat-view__model-row chat-view__head-row chat-view__head-row--model' + (isModelDrop ? ' is-drop-target' : ''),
            'data-header-row': 'model',
          },
            headerLayout.model.length > 0
              ? headerLayout.model.map((id) => renderHeaderSlot(id, 'model'))
              : h('div', { class: 'chat-view__head-row-empty' }, 'Drop here for second row')
          )
        : null
    ),
    h(HeaderEditPanel, {
    open: headerEditOpen,
    layout: headerLayout,
    headerSlots,
    trayRef: headerTrayRef,
      drag: headerDrag.drag,
      onStartDrag: headerDrag.startDrag,
      onAdd: onAddHeaderElement,
      onCycleVariant: onCycleHeaderVariant,
      onChange: onChangeHeaderLayout,
      onReset: onResetHeaderLayout,
      onClose: () => setHeaderEditOpen(false),
    })
  );
}
