import { useId, useState, type ReactNode } from 'react';
import { cn } from '../lib/cn';

export type RowNote = { text: string; tone?: 'plain' | 'warning' | 'danger' };

export type RowDetail = [label: string, value: string];

const NOTE_TONE = {
  plain: 'text-ink-soft',
  warning: 'text-amber-soft',
  danger: 'text-accent-warm',
};

type Props = {
  /** Finds the row again after others came or went, see useSteadyRows. */
  id: string;
  name: string;
  time: string;
  text: string;
  notes?: RowNote[];
  /** Shown under the full text once the row is open. */
  details: RowDetail[];
  actions: ReactNode;
  /** For rows that aren't live any more. */
  quiet?: boolean;
};

/** One scheduled or sent message. Stacked up to `lg`, columns above it. */
export function MessageRow({ id, name, time, text, notes = [], details, actions, quiet }: Props) {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  return (
    <li data-row={id} className="border-b border-rule py-3">
      <div className="lg:flex lg:items-start lg:gap-4">
        <button
          type="button"
          aria-expanded={open}
          {...(open ? { 'aria-controls': panelId } : {})}
          onClick={() => setOpen((o) => !o)}
          className="flex min-h-[44px] w-full min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-sm py-1 text-left transition-colors hover:bg-paper-raised lg:grid lg:grid-cols-[11rem_minmax(0,1fr)_13rem] lg:gap-x-4 lg:py-3"
        >
          <span
            className={cn(
              'min-w-0 break-words text-base lg:text-sm',
              quiet ? 'text-ink-soft' : 'font-medium text-ink',
            )}
          >
            {name}
          </span>
          <span className="text-[13px] text-ink-soft lg:order-3">{time}</span>
          {/* Open, the full text moves below: text inside a button can't be selected. */}
          <span
            className={cn(
              'w-full text-sm text-ink-soft lg:order-2',
              open ? 'text-ink-muted' : 'line-clamp-2 break-words',
            )}
          >
            {open ? 'Hide details' : text}
          </span>
          {notes.map((n) => (
            <span
              key={n.text}
              className={cn(
                'w-full break-words text-[13px] lg:order-4 lg:col-span-3',
                NOTE_TONE[n.tone ?? 'plain'],
              )}
            >
              {n.text}
            </span>
          ))}
        </button>
        <div className="-ml-4 flex flex-wrap lg:ml-0 lg:shrink-0">{actions}</div>
      </div>
      {open && (
        <div id={panelId} className="mt-2 border-l-2 border-rule-strong pl-4">
          <p className="whitespace-pre-wrap break-words text-sm text-ink">{text}</p>
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 pb-1 text-[13px]">
            {details.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-ink-muted">{label}</dt>
                <dd className="break-words text-ink-soft">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </li>
  );
}
