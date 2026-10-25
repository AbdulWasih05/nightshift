'use client';

import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { LocalTime } from './LocalTime';

export interface NightOption {
  id: number;
  started_at: string;
  trigger: string;
  status: string;
}

const I = { size: 14, strokeWidth: 1.75, 'aria-hidden': true } as const;
const STATUS_TONE: Record<string, string> = { ok: 'green', partial: 'amber', failed: 'red', running: 'blue' };

function Pills({ n }: { n: NightOption }) {
  return (
    <span className="night-pills">
      <span className="badge">{n.trigger === 'scheduled' ? 'Scheduled' : 'Manual'}</span>
      <span className={`badge badge-${STATUS_TONE[n.status] ?? 'gray'}`}>{n.status === 'ok' ? 'Complete' : n.status[0]!.toUpperCase() + n.status.slice(1)}</span>
    </span>
  );
}

/** The night switcher: plain links to ?night=N, so it works without JavaScript too (the menu just stays open). */
export function NightMenu({ nights, current }: { nights: NightOption[]; current: number | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const sel = nights.find((n) => n.id === current) ?? nights[0];
  if (!sel) return null;
  return (
    <div className="night-menu" ref={ref}>
      <button type="button" className="night-menu-button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="night-menu-name">Night {sel.id}</span>
        <span className="night-menu-date">
          <LocalTime iso={sel.started_at} />
        </span>
        <Pills n={sel} />
        <ChevronDown {...I} className="night-menu-chev" />
      </button>
      {open && (
        <ul className="night-menu-list" role="listbox" aria-label="Choose a night">
          {nights.map((n) => (
            <li key={n.id} role="option" aria-selected={n.id === sel.id}>
              <a href={`?night=${n.id}`} className={n.id === sel.id ? 'is-current' : ''}>
                <span className="night-menu-name">Night {n.id}</span>
                <span className="night-menu-date">
                  <LocalTime iso={n.started_at} />
                </span>
                <Pills n={n} />
                <span className="night-menu-check">{n.id === sel.id && <Check {...I} />}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
