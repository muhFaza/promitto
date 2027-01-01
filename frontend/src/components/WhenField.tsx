import { useId } from 'react';
import {
  epochToLocalInput,
  formatCountdown,
  formatFriendly,
  parseLocalInputInZone,
} from '../lib/dates';
import { chip, LABEL } from '../lib/field-styles';
import { quickTimes } from '../lib/when';
import { Input } from './ui/Input';

type Props = {
  /** Null while the field is empty. */
  value: number | null;
  onChange: (ms: number | null) => void;
  timezone: string;
  now: number;
  disabled?: boolean;
  /** Shown instead of the warning when a past time is fine as it is. */
  pastNote?: string;
};

export function WhenField({ value, onChange, timezone, now, disabled, pastNote }: Props) {
  const id = useId();
  const past = value !== null && value <= now;

  return (
    <div>
      <div id={`${id}-quick`} className={LABEL}>
        When
      </div>
      <div role="group" aria-labelledby={`${id}-quick`} className="flex flex-wrap gap-2">
        {quickTimes(now, timezone).map((q) => (
          <button
            key={q.label}
            type="button"
            disabled={disabled}
            aria-pressed={q.ms === value}
            onClick={() => {
              // `now` can be half a minute old, which matters for "In 5 minutes".
              const fresh = quickTimes(Date.now(), timezone).find((f) => f.label === q.label);
              onChange((fresh ?? q).ms);
            }}
            className={`${chip(q.ms === value)} px-3`}
          >
            {q.label}
          </button>
        ))}
      </div>

      <label htmlFor={`${id}-exact`} className={`${LABEL} mt-4`}>
        Exact date and time <span className="font-normal text-ink-muted">({timezone})</span>
      </label>
      <Input
        id={`${id}-exact`}
        type="datetime-local"
        value={value === null ? '' : epochToLocalInput(value, timezone)}
        onChange={(e) => onChange(parseLocalInputInZone(e.target.value, timezone))}
        disabled={disabled}
        aria-describedby={`${id}-echo`}
      />
      <p
        // Read with the field. Not a live region: the countdown changes every minute.
        id={`${id}-echo`}
        className={`mt-1.5 text-[13px] ${past && !pastNote ? 'text-accent-warm' : 'text-ink-soft'}`}
      >
        {value === null
          ? 'Pick a date and a time.'
          : past
            ? `${formatFriendly(value, timezone, now)}. ${pastNote ?? 'That time has already passed.'}`
            : `Will be sent: ${formatFriendly(value, timezone, now)} (${formatCountdown(value, now, timezone)})`}
      </p>
    </div>
  );
}
