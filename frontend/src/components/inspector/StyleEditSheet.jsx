// StyleEditSheet — the single portal-based bottom sheet for editing an inline
// declaration, overriding a matched/inherited/computed value, or adding a new
// inline property (guided 2-step flow).
//
// Live writes share validation and debounce with the canvas and inline editor.
import { h, Fragment } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { sheetPortal } from './sheetPortal.js';
import { useModal } from '../../hooks/useModal.js';
import { useLiveDeclaration } from './useLiveDeclaration.js';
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
  const live = useLiveDeclaration(onApply, open ? draftProp : null);
  function back() {
    live.flush();
    onClose();
  }
  const sheetRef = useModal({ active: open, onClose: back });
  function change(next) {
    setDraftValue(next);
    setError('');
    live.change(draftProp, next, draftImportant);
  }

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

  const message = error || live.error;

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

  function handleCommit(e) {
    e.preventDefault();
    if (!busy && !message) back();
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
    h('div', { class: 'inspector__overlay', onClick: back },
      h('div', {
        class: 'inspector__sheet inspector__edit-sheet', ref: sheetRef,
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
              onClick: () => { live.flush(); setStep('pick'); setError(''); }
            }, '‹ Back')
          : h('button', {
              type: 'button',
              class: 'inspector__edit-navbtn',
              disabled: busy,
              onClick: back
              }, '‹ Back'),
              h('strong', { class: 'inspector__edit-title' }, sheetTitle),
              h('small', { role: 'status' }, live.saving ? 'Saving…' : showPick ? '' : 'Live')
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
                      onInput: e => change(e.currentTarget.value)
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
                      onInput: e => change(e.currentTarget.value)
                    })
              ),

              message
              ? h('p', { class: 'inspector__edit-error', role: 'alert' }, message)
                : null,

              h(ValueHelpers, {
                prop: draftProp,
                value: draftValue,
                pageValues,
                onChange: change
              }),

              h('label', { class: 'inspector__edit-imp' },
                h('input', {
                  type: 'checkbox',
                  checked: draftImportant,
                  onChange: e => {
                    setDraftImportant(e.currentTarget.checked);
                    live.change(draftProp, draftValue, e.currentTarget.checked, 0);
                  }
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
                      disabled: busy || live.saving,
                      onClick: handleRemove
                    }, 'Remove property')
                  : null
              )
            )
      )
    ))
  );
}
