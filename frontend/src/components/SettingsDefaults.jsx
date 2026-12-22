// mouaif web — SettingsDefaultsView
//
// Renders Settings → App defaults → Chat defaults. Eight settings:
//
//   - Default prompt style       (very-small / average / extensive / chat)
//   - Enter inserts a newline    (boolean switch)
//   - Auto-retry failed sends    (boolean switch)
//   - Glass orb file button      (boolean switch)
//   - Icons on Settings page     (boolean switch, off by default)
//   - Dictation microphone       (boolean switch — hides the composer mic)
//   - Image button               (boolean switch — hides the attach button)
//   - Status line                (boolean switch — hides the composer status row text)
//
// The last two only decide whether the composer *draws* a control: the routes
// behind them stay open and a pasted image still attaches (see
// ./chat/composerTools.js and docs/features/composer-tool-buttons.md).
//
// All eight auto-save on change via the shared `saveApp` helper, matching
// the rest of the app (Settings → Project toggles, Settings → Agents, etc.).
// No Save button: the previous version required a manual commit, which was
// inconsistent and an extra tap for the user.
//
// Layout follows the standard row-card pattern used by SettingsHome and
// SettingsProject: a `.group` with a title and a `.group__list` of
// `.settings-project__item` cards. The first row is a select-in-a-card
// (mirrors SettingsProject's "Prompt style" row); the rest are
// switch-in-a-card rows with title / note / per-row status.
import { h, Fragment } from 'preact';
import { Icon } from './Icon.jsx';
import { useState, useEffect, useRef } from 'preact/hooks';
import { loadApp, saveApp } from '../api.js';
import { fileOrbFromApp } from './chat/fileOrb.js';
import { composerToolsFromApp } from './chat/composerTools.js';

const PROMPT_SIZE_OPTIONS = [
  { value: 'very-small', label: 'Very small — tool names only, no schemas' },
  { value: 'average',    label: 'Average — full tools, recommended' },
  { value: 'extensive',  label: 'Extensive — full tools + best-practice guidance' },
  { value: 'chat',       label: 'Chat — empty prompt' }
];

// Localised human label for the prompt-size value, used by the live-region
// status line and the SettingsHome detail text.
function promptSizeLabel(v) {
  const opt = PROMPT_SIZE_OPTIONS.find(o => o.value === v);
  return opt ? opt.label.split(' — ')[0].toLowerCase() : (v || 'average');
}

export function SettingsDefaultsView() {
  const [promptSize, setPromptSize] = useState('average');
  const [enterForNewline, setEnterForNewline] = useState(true);
  const [autoRetry, setAutoRetry] = useState(true);
const [fileOrb, setFileOrb] = useState(false);
  const [settingsIcons, setSettingsIcons] = useState(false);
  const [dictationButton, setDictationButton] = useState(true);
  const [imageButton, setImageButton] = useState(true);
  const [statusBar, setStatusBar] = useState(true);

  // Per-row status messages, mirroring SettingsProject's
  // `promptSizeStatusMsg` / `chatTraceStatusMsg` pattern. Empty string hides
  // the line (`.settings-project__item-status:empty { display: none; }`).
  const [promptSizeMsg, setPromptSizeMsg] = useState('');
  const [enterMsg, setEnterMsg] = useState('');
  const [retryMsg, setRetryMsg] = useState('');
const [fileOrbMsg, setFileOrbMsg] = useState('');
  const [settingsIconsMsg, setSettingsIconsMsg] = useState('');
  const [dictationButtonMsg, setDictationButtonMsg] = useState('');
  const [imageButtonMsg, setImageButtonMsg] = useState('');
  const [statusBarMsg, setStatusBarMsg] = useState('');

  // Bail flag for late save() responses if the component unmounts mid-save
  // (e.g. user navigates back). Mirrors the same pattern other views use.
  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  // Track in-flight saves per field so a fast toggle flip doesn't race
  // an earlier in-flight request. Latest write wins; older writes' status
  // messages are dropped so the user only sees the most recent outcome.
  const inflight = useRef({ promptSize: 0, enterForNewline: 0, autoRetry: 0, fileOrbButton: 0, settingsIcons: 0, dictationButton: 0, imageButton: 0, statusBar: 0 });

  useEffect(() => {
    (async () => {
      try {
        const app = await loadApp({ force: true });
        if (!aliveRef.current) return;
        setPromptSize((app.app && app.app.promptSize) || 'average');
        setEnterForNewline(app.app && typeof app.app.enterForNewline === 'boolean' ? app.app.enterForNewline : true);
        setAutoRetry(app.app && typeof app.app.autoRetry === 'boolean' ? app.app.autoRetry : true);
        setFileOrb(fileOrbFromApp(app));
        setSettingsIcons(!!(app.app && app.app.settingsIcons === true));
        // Both optional composer tools read from the same snapshot, so the switch and
        // the chat that obeys it cannot disagree about what the store says.
        const tools = composerToolsFromApp(app);
        setDictationButton(tools.dictation);
        setImageButton(tools.image);
        setStatusBar(tools.status);
      } catch (e) {
        if (aliveRef.current) setPromptSizeMsg('load failed: ' + e.message);
      }
    })();
  }, []);

  async function saveField(field, patch, setMsg, okMsg) {
    const seq = (inflight.current[field] || 0) + 1;
    inflight.current[field] = seq;
    setMsg('saving…');
    try {
      await saveApp(patch);
      if (!aliveRef.current) return;
      // Only surface the latest result for this field.
      if (inflight.current[field] !== seq) return;
      setMsg(okMsg);
    } catch (e) {
      if (!aliveRef.current) return;
      if (inflight.current[field] !== seq) return;
      setMsg('save failed: ' + e.message);
    }
  }

  function onPromptSizeChange(e) {
    const v = e.currentTarget.value;
    setPromptSize(v);
    saveField('promptSize', { promptSize: v }, setPromptSizeMsg, 'set to ' + promptSizeLabel(v));
  }

  function onEnterChange(e) {
    const v = e.currentTarget.checked;
    setEnterForNewline(v);
    saveField('enterForNewline', { enterForNewline: v }, setEnterMsg, v ? 'Enter now adds a newline' : 'Enter now sends');
  }

  function onAutoRetryChange(e) {
const v = e.currentTarget.checked;
setAutoRetry(v);
saveField('autoRetry', { autoRetry: v }, setRetryMsg, v ? 'auto-retry on' : 'auto-retry off');
}
function onFileOrbChange(e) {
const v = e.currentTarget.checked;
setFileOrb(v);
saveField('fileOrbButton', { fileOrbButton: v }, setFileOrbMsg,
v ? 'the file button is now a glass orb (open a chat to see it)' : 'the file button is back to the flat circle');
}

function onSettingsIconsChange(e) {
const v = e.currentTarget.checked;
setSettingsIcons(v);
saveField('settingsIcons', { settingsIcons: v }, setSettingsIconsMsg,
v ? 'the Settings page now shows icons' : 'the Settings page icons are hidden');
}

// The two optional composer tools. Off *hides* the button; nothing behind it
// is disabled (see composerTools.js), which is what the status line says so
// the effect of the switch is not something the user has to discover in a chat.
function onDictationButtonChange(e) {
const v = e.currentTarget.checked;
setDictationButton(v);
saveField('dictationButton', { dictationButton: v }, setDictationButtonMsg,
v ? 'the composer microphone is shown again' : 'the composer microphone is hidden (open a chat to see it)');
}
function onImageButtonChange(e) {
const v = e.currentTarget.checked;
setImageButton(v);
saveField('imageButton', { imageButton: v }, setImageButtonMsg,
v ? 'the composer image button is shown again' : 'the composer image button is hidden (open a chat to see it)');
}
function onStatusBarChange(e) {
const v = e.currentTarget.checked;
setStatusBar(v);
saveField('statusBar', { statusBar: v }, setStatusBarMsg,
v ? 'the status line under the composer is shown again' : 'the status line under the composer is hidden (errors still show)');
}

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: '#/settings', class: 'view-back', 'aria-label': 'Back to settings' }, h(Icon, { name: 'back', size: 20 })),
      h('h2', { class: 'view-title' }, 'App defaults')
    ),
    // The scroll container. Flush routes (no tab bar) only scroll when
    // <main> has a single root <section> child — `.app__main--flush >
    // section` is the rule that turns it into the internal scroll
    // container. A bare Fragment left every card below the fold clipped
    // with no way to reach it.
    h('section', null,
      h('div', { class: 'group' },
      h('div', { class: 'group__title' },
        'Chat defaults',
        h('span', { class: 'group__title-note' }, 'Apply to every project')
      ),
      h('ul', { class: 'group__list' },
        // ---- Default prompt style: select-in-a-card ---------------------
        h('li', { class: 'settings-project__item' },
          h('div', { class: 'settings-project__item-main' },
            h('label', { class: 'settings-project__item-title', for: 'sd-prompt-size' }, 'Default prompt style'),
            h('div', { class: 'settings-project__item-note' },
              'How much tool and instruction text the model receives. Smaller styles use less context.'),
            h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, promptSizeMsg)
          ),
          h('select', {
            class: 'input settings-project__select',
            id: 'sd-prompt-size',
            value: promptSize,
            onChange: onPromptSizeChange
          },
            PROMPT_SIZE_OPTIONS.map(o =>
              h('option', { value: o.value, key: o.value }, o.label)
            )
          )
        ),
        // ---- Enter inserts a newline: switch-in-a-card ------------------
        h('li', { class: 'settings-project__item settings-project__item--col' },
          h('div', { class: 'settings-project__item-row' },
            h('div', { class: 'settings-project__item-main' },
              h('label', { class: 'settings-project__item-title', for: 'sd-enter-newline' },
                'Enter inserts a newline instead of sending'),
              h('div', { class: 'settings-project__item-note' },
                'Send with the send button or Ctrl/Cmd+Enter. When off, Enter sends and Shift+Enter adds a line.'),
              h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, enterMsg)
            ),
            h('label', { class: 'switch' },
              h('input', {
                id: 'sd-enter-newline',
                type: 'checkbox',
                role: 'switch',
                'aria-checked': String(enterForNewline),
                checked: enterForNewline,
                onChange: onEnterChange
              }),
              h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                h('span', { class: 'switch__thumb' })
              )
            )
          )
        ),
        // ---- Auto-retry failed sends: switch-in-a-card -------------------
        h('li', { class: 'settings-project__item settings-project__item--col' },
          h('div', { class: 'settings-project__item-row' },
            h('div', { class: 'settings-project__item-main' },
              h('label', { class: 'settings-project__item-title', for: 'sd-auto-retry' },
                'Auto-retry failed sends'),
              h('div', { class: 'settings-project__item-note' },
                'Resends a message once if it fails before the reply starts.'),
              h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, retryMsg)
            ),
            h('label', { class: 'switch' },
              h('input', {
                id: 'sd-auto-retry',
                type: 'checkbox',
                role: 'switch',
                'aria-checked': String(autoRetry),
                checked: autoRetry,
                onChange: onAutoRetryChange
                }),
                h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                h('span', { class: 'switch__thumb' })
                )
                )
              )
              ),
              // ---- Glass orb file button: switch-in-a-card ---------------
              h('li', { class: 'settings-project__item settings-project__item--col' },
              h('div', { class: 'settings-project__item-row' },
                h('div', { class: 'settings-project__item-main' },
                h('label', { class: 'settings-project__item-title', for: 'sd-file-orb' },
                'Glass orb file button'),
                h('div', { class: 'settings-project__item-note' },
                'Shows the file button as an animated 3D orb instead of a flat circle.'),
                h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, fileOrbMsg)
                ),
                h('label', { class: 'switch' },
                h('input', {
                id: 'sd-file-orb',
                type: 'checkbox',
                role: 'switch',
                'aria-checked': String(fileOrb),
                checked: fileOrb,
                onChange: onFileOrbChange
                }),
                h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                h('span', { class: 'switch__thumb' })
                )
                )
              )
              ),
              // ---- Settings page icons: switch-in-a-card ---------------
              h('li', { class: 'settings-project__item settings-project__item--col' },
              h('div', { class: 'settings-project__item-row' },
                h('div', { class: 'settings-project__item-main' },
                h('label', { class: 'settings-project__item-title', for: 'sd-settings-icons' },
                'Icons on the Settings page'),
                h('div', { class: 'settings-project__item-note' },
                'Shows an icon beside each row on the Settings page.'),
                h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, settingsIconsMsg)
                ),
                h('label', { class: 'switch' },
                h('input', {
                id: 'sd-settings-icons',
                type: 'checkbox',
                role: 'switch',
                'aria-checked': String(settingsIcons),
                checked: settingsIcons,
                onChange: onSettingsIconsChange
                }),
                h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                h('span', { class: 'switch__thumb' })
                )
                )
              )
              ),
              // ---- Composer dictation button: switch-in-a-card -----------
              h('li', { class: 'settings-project__item settings-project__item--col' },
                h('div', { class: 'settings-project__item-row' },
                  h('div', { class: 'settings-project__item-main' },
                    h('label', { class: 'settings-project__item-title', for: 'sd-dictation-button' },
                    'Composer microphone'),
                    h('div', { class: 'settings-project__item-note' },
                      'Shows the microphone beside the message box. The Dictation page works either way.'),
                    h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, dictationButtonMsg)
                  ),
                  h('label', { class: 'switch' },
                    h('input', {
                      id: 'sd-dictation-button',
                      type: 'checkbox',
                      role: 'switch',
                      'aria-checked': String(dictationButton),
                      checked: dictationButton,
                      onChange: onDictationButtonChange
                    }),
                    h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                      h('span', { class: 'switch__thumb' })
                    )
                  )
                )
              ),
              // ---- Composer image button: switch-in-a-card ---------------
              h('li', { class: 'settings-project__item settings-project__item--col' },
                h('div', { class: 'settings-project__item-row' },
                  h('div', { class: 'settings-project__item-main' },
                    h('label', { class: 'settings-project__item-title', for: 'sd-image-button' },
                      'Image button in the composer'),
                    h('div', { class: 'settings-project__item-note' },
                      'Shows the attach button beside the message box. Pasting an image works either way.'),
                    h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, imageButtonMsg)
                  ),
                  h('label', { class: 'switch' },
                    h('input', {
                      id: 'sd-image-button',
                      type: 'checkbox',
                      role: 'switch',
                      'aria-checked': String(imageButton),
                      checked: imageButton,
                      onChange: onImageButtonChange
                    }),
                    h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                      h('span', { class: 'switch__thumb' })
                    )
                  )
                )
                ),
              // ---- Composer status line: switch-in-a-card ----------------
              h('li', { class: 'settings-project__item settings-project__item--col' },
                h('div', { class: 'settings-project__item-row' },
                  h('div', { class: 'settings-project__item-main' },
                    h('label', { class: 'settings-project__item-title', for: 'sd-status-bar' },
                      'Status line under the composer'),
                    h('div', { class: 'settings-project__item-note' },
                      'Shows progress and turn cost below the message box. Errors always appear.'),
                    h('div', { class: 'settings-project__item-status', 'aria-live': 'polite' }, statusBarMsg)
                  ),
                  h('label', { class: 'switch' },
                    h('input', {
                      id: 'sd-status-bar',
                      type: 'checkbox',
                      role: 'switch',
                      'aria-checked': String(statusBar),
                      checked: statusBar,
                      onChange: onStatusBarChange
                    }),
                    h('span', { class: 'switch__track', 'aria-hidden': 'true' },
                      h('span', { class: 'switch__thumb' })
                    )
                  )
                )
                )
                ),
                // Trailing hint about chat storage, kept outside the row list so the
              // cards stay clean (matches SettingsProject's "Chats and messages…"
              // placement at the foot of the tools section).
              h('p', { class: 'hint hint--compact' },
        'Chats and messages are stored in the app database. To keep a chat history you can commit, ' +
        'turn on tracing for that chat in project settings — it writes a project-local trace file you can add to source control.')
    )
    )
  );
}
