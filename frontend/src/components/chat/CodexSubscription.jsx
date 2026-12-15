import { h, Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

function resetText(resetAt, now) {
  const minutes = Math.ceil((resetAt - now) / 60000);
  if (minutes <= 0) return 'Reset time passed · Refresh to check';
  const hours = Math.floor(minutes / 60);
  const left = hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
  const local = new Date(resetAt).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
  });
  return `Resets in ${left} · ${local}`;
}

function warning(used) {
  return used >= 100 ? 'Limit reached' : used >= 90 ? 'Near limit' : '';
}

export function CodexSubscription({ subscription, onRefresh }) {
  const { text, plan, windows, credits, limited } = subscription;
  const dialog = useRef(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [open]);
  const main = windows.filter(w => !w.group);
  const weeklyOnly = main.length === 1 && main[0].label === '7d';
  const alert = limited ? 'Limit reached' : warning(Math.max(...main.map(w => w.used)));
  const refresh = async () => {
    setBusy(true);
    try { await onRefresh(); }
    finally { setBusy(false); setNow(Date.now()); }
  };
  return h(Fragment, null,
    h('button', { type: 'button', class: 'codex-quota', 'aria-haspopup': 'dialog',
      'data-warning': alert || undefined, onClick: () => {
        dialog.current.showModal();
        setNow(Date.now());
        setOpen(true);
      } }, text, weeklyOnly && ' · 5h —', alert && ' · ' + alert, ' ›'),
    h('dialog', { ref: dialog, class: 'codex-details', 'aria-label': 'Codex subscription',
      onClose: () => setOpen(false), onPointerDown: e => e.stopPropagation() },
      h('h2', null, 'Codex', plan && ' · ' + plan),
      limited && h('strong', null, 'Plan limit reached'),
      weeklyOnly && h('p', null, 'Codex reports weekly usage only. No 5-hour percentage is available.'),
      windows.map(({ group, label, used, resetAt }, index) => {
        const title = [group, label].filter(Boolean).join(' · ');
        const status = warning(used);
        const remaining = 100 - used;
        return h('section', { key: `${title}:${index}`, 'data-warning': status || undefined },
          h('strong', null, title, status && ' · ' + status),
          h('progress', { max: 100, value: used, 'aria-label': title + ' used' }),
          h('div', null, `${used}% used · ${remaining > 0 && remaining < 0.1 ? '<0.1' : Number(remaining.toFixed(1))}% left`),
          resetAt && h('small', null, resetText(resetAt, now))
        );
      }),
      credits != null && h('p', null, 'Credits: ', credits),
      h('footer', null,
        h('button', { class: 'btn', type: 'button', disabled: busy, onClick: refresh }, busy ? 'Refreshing…' : 'Refresh'),
        h('button', { class: 'btn btn--primary', type: 'button', onClick: () => dialog.current.close() }, 'Close')
      )
    )
  );
}
