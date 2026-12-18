// mouaif web — shared popover menu trigger + panel with click-outside and Escape handling.
import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useClickOutside } from '../hooks/useClickOutside.js';

export function PopoverMenu({
  className = '',
  buttonClassName = '',
  menuClassName = '',
  ariaLabel,
  title,
  buttonAttrs,
  trigger,
  children,
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef(null);
  const close = () => setOpen(false);

  useClickOutside(menuRef, close, open);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  return h('div', { ref: menuRef, class: className },
    h('button', {
      ...buttonAttrs,
      class: buttonClassName,
      type: 'button',
      'aria-haspopup': 'menu',
      'aria-expanded': String(open),
      'aria-label': ariaLabel,
      title,
      onClick: (e) => { e.stopPropagation(); setOpen((v) => !v); },
    }, trigger),
    h('div', {
      class: menuClassName,
      hidden: !open,
      role: 'menu',
      onClick: (e) => e.stopPropagation(),
    }, typeof children === 'function' ? children(close) : children),
  );
}
