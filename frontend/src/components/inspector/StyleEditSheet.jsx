// StyleEditSheet — the single portal-based bottom sheet for editing an inline
// declaration, overriding a matched/inherited/computed value, or adding a new
// inline property (guided 2-step flow).
//
// Transaction model:
//   - All controls edit one local draft (`value`, `important`).
//   - Nothing is written to the page until the user taps Apply / Apply override
//     / Add property.
//   - Cancel or backdrop tap discards the draft.
//   - Validates via `validateDeclaration` before committing.
import { h, Fragment } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { sheetPortal } from './sheetPortal.js';
import { useBackClose } from '../../hooks/useBackClose.js';
import { validateDeclaration } from './declaration.js';
import { ValueHelpers } from './ValueHelpers.jsx';
import { AddPropertyBrowser } from './AddPropertyBrowser.jsx';

export function StyleEditSheet({
  mode,          // 'edit' | 'override' | 'add' | null
  prop,          // initial property name (for edit / override)
  value,         // initial value
  priority,      // 'important' | ''
  originSelector,// e.g. '.product-card' or 'Inherited from body' (for override)
  originValue,   // original value from the matched/computed rule
  isInline,      // whether this property already exists in element.style
  suggestions,   // COMMON_CSS list for AddPropertyBrowser
  computedMap,   // Map<prop, value>
  inlineMap,     // Map<prop, value>
  pageValuesFor, // (prop) => string[]
  onApply,       // async (prop, value, priority) => void
  onRemove,      // async (prop) => void
  onCopy,        // (value) => void
  onClose
}) {
  const open = !!mode;
  useBackClose(open, onClose);

  // For 'add' mode, step 1 is 'pick', step 2 is 'value'.
  const [step, setStep] = useState(mode === 'add' ? 'pick' : 'value');
  const [draftProp, setDraftProp] = useState(prop || '');
  const [draftValue, setDraftValue] = useState(value || '');
  const [draftImportant, setDraftImportant] = useState(priority === 'important');
  const [seededFromComputed, setSeededFromComputed] = useState(false);
  const [existingInline, setExistingInline] = useState(!!isInline);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setStep(mode === 'add' ? 'pick' : 'value');
    setDraftProp(prop || '');
    setDraftValue(value || '');
    setDraftImportant(priority === 'important');
    setSeededFromComputed(false);
    setExistingInline(!!isInline);
    setBusy(false);
    setError('');
    setCopied(false);
  }, [open, mode, prop, value, priority, isInline]);

  useEffect(() => {
    if (open && step === 'value' && inputRef.current) {
      try { inputRef.current.focus(); } catch { /* ignore */ }
    }
  }, [open, step]);

  if (!open) return null;

  const isAdd = mode === 'add';
  const isOverride = mode === 'override';
  const showPick = isAdd && step === 'pick';

  const sheetTitle = showPick
    ? 'Add property'
    : (isOverride
        ? 'Override on this element'
        : (isAdd && !existingInline ? 'Add property' : 'Edit value'));

  const primaryLabel = isOverride
    ? 'Apply override'
    : (isAdd && !existingInline ? 'Add property' : 'Apply');

  const pageValues = draftProp && pageValuesFor ? pageValuesFor(draftProp) : [];
  const isMultiline = String(draftValue || '').length > 48 || String(draftValue || '').includes('\n');

  function handlePickProp(pickedProp, seedVal, alreadyInline) {
    setDraftProp(pickedProp);
    setDraftValue(seedVal || '');
    setDraftImportant(false);
    setExistingInline(!!alreadyInline);
    setSeededFromComputed(!alreadyInline && !!seedVal);
    setError('');
    setStep('value');
  }

  async function handleCommit(e) {
    if (e) e.preventDefault();
    if (busy) return;
    const verdict = validateDeclaration(
      draftProp,
      draftValue,
      typeof CSS !== 'undefined' && CSS.supports ? (p, v) => CSS.supports(p, v) : null
    );
    if (!verdict.ok) {
      setError(verdict.error || 'Invalid CSS declaration');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onApply(verdict.prop, verdict.value, draftImportant ? 'important' : '');
      onClose();
    } catch (err) {
      setError((err && err.message) || 'Could not apply value');
      setBusy(false);
    }
  }

  async function handleRemove() {
    if (busy || !draftProp || !onRemove) return;
    setBusy(true);
    setError('');
    try {
      await onRemove(draftProp);
      onClose();
    } catch (err) {
      setError((err && err.message) || 'Could not remove property');
      setBusy(false);
    }
  }

  async function handleCopy() {
    const text = draftProp ? (draftProp + ': ' + draftValue + (draftImportant ? ' !important' : '') + ';') : draftValue;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      if (onCopy) onCopy(text);
      setTimeout(() => setCopied(false), 1200);
    } catch { /* ignore */ }
  }

  return sheetPortal(
    h('div', { class: 'inspector__overlay', onClick: onClose },
      h('div', {
        class: 'inspector__sheet inspector__edit-sheet',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': sheetTitle,
        onClick: (e) => e.stopPropagation()
      },
      h('div', { class: 'inspector__edit-head' },
        isAdd && step === 'value'
          ? h('button', {
              type: 'button',
              class: 'inspector__edit-navbtn',
              disabled: busy,
              onClick: () => { setStep('pick'); setError(''); }
            }, '‹ Back')
          : h('button', {
              type: 'button',
              class: 'inspector__edit-navbtn',
              disabled: busy,
              onClick: onClose
            }, 'Cancel'),
        h('strong', { class: 'inspector__edit-title' }, sheetTitle),
        !showPick
          ? h('button', {
              type: 'button',
              class: 'inspector__edit-applybtn',
              disabled: busy || !draftProp.trim() || !draftValue.trim(),
              onClick: handleCommit
            }, busy ? 'Saving…' : primaryLabel)
          : h('span', { class: 'inspector__edit-spacer', 'aria-hidden': 'true' })
      ),

      h('div', { class: 'inspector__edit-body' },
        showPick
          ? h(AddPropertyBrowser, {
              suggestions,
              computedMap,
              inlineMap,
              onPick: handlePickProp
            })
          : h('form', { class: 'inspector__edit-form', onSubmit: handleCommit },
              h('div', { class: 'inspector__edit-context' },
                h('div', { class: 'inspector__edit-propname' }, draftProp),
                isOverride
                  ? h('div', { class: 'inspector__edit-origin' },
                      'From ', h('code', null, originSelector || 'matched rule'),
                      originValue ? h(Fragment, null, ' (', h('code', null, originValue), ')') : null,
                      ' · writes to ', h('code', null, 'element.style')
                    )
                  : h('div', { class: 'inspector__edit-origin' },
                      existingInline
                        ? 'element.style'
                        : (seededFromComputed ? 'element.style · seeded from current computed value' : 'element.style')
                    )
              ),

              h('label', { class: 'inspector__edit-field' },
                h('span', { class: 'inspector__edit-label' }, 'Value'),
                isMultiline
                  ? h('textarea', {
                      ref: inputRef,
                      class: 'input inspector__edit-input inspector__edit-textarea',
                      rows: 3,
                      value: draftValue,
                      placeholder: 'Enter CSS value…',
                      autocapitalize: 'off',
                      autocorrect: 'off',
                      spellcheck: false,
                      onInput: (e) => { setDraftValue(e.currentTarget.value); if (error) setError(''); }
                    })
                  : h('input', {
                      ref: inputRef,
                      type: 'text',
                      class: 'input inspector__edit-input',
                      value: draftValue,
                      placeholder: 'Enter CSS value…',
                      autocapitalize: 'off',
                      autocorrect: 'off',
                      spellcheck: false,
                      onInput: (e) => { setDraftValue(e.currentTarget.value); if (error) setError(''); }
                    })
              ),

              error
                ? h('p', { class: 'inspector__edit-error', role: 'alert' }, error)
                : null,

              h(ValueHelpers, {
                prop: draftProp,
                value: draftValue,
                pageValues,
                onChange: (next) => { setDraftValue(next); if (error) setError(''); }
              }),

              h('label', { class: 'inspector__edit-imp' },
                h('input', {
                  type: 'checkbox',
                  checked: draftImportant,
                  onChange: (e) => setDraftImportant(e.currentTarget.checked)
                }),
                h('span', null, '!important')
              ),

              h('div', { class: 'inspector__edit-actions' },
                h('button', {
                  type: 'button',
                  class: 'inspector__edit-secondary',
                  onClick: handleCopy
                }, copied ? '✓ Copied declaration' : 'Copy declaration'),
                existingInline && onRemove
                  ? h('button', {
                      type: 'button',
                      class: 'inspector__edit-danger',
                      disabled: busy,
                      onClick: handleRemove
                    }, 'Remove property')
                  : null
              )
            )
      )
    ))
  );
}
