import { useId } from 'react';
import type { CronPreview } from '../hooks/useCronPreview';
import { formatFriendly, formatInZone } from '../lib/dates';
import { chip, LABEL } from '../lib/field-styles';
import {
  buildCron,
  describeCron,
  ordinal,
  skipsShortMonths,
  switchKind,
  WEEKDAYS,
  type Repeat,
  type RepeatKind,
} from '../lib/recurrence';
import { Input } from './ui/Input';
import { Select } from './ui/Select';

const KINDS: Array<{ value: RepeatKind; label: string }> = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Weekdays (Mon to Fri)' },
  { value: 'weekly', label: 'Chosen days of the week' },
  { value: 'monthly', label: 'Every month on a date' },
  { value: 'advanced', label: 'Advanced' },
];

const HOUR_MS = 60 * 60_000;

type Props = {
  value: Repeat;
  onChange: (r: Repeat) => void;
  timezone: string;
  now: number;
  preview: CronPreview;
  disabled?: boolean;
};

export function RepeatFields({ value, onChange, timezone, now, preview, disabled }: Props) {
  const id = useId();
  const advanced = value.kind === 'advanced';
  const cron = buildCron(value);

  function toggleDay(day: number) {
    onChange({
      ...value,
      days: value.days.includes(day)
        ? value.days.filter((d) => d !== day)
        : [...value.days, day],
    });
  }

  return (
    <div className="space-y-4">
      <div>
        <label htmlFor={`${id}-kind`} className={LABEL}>
          Repeat
        </label>
        <Select
          id={`${id}-kind`}
          value={value.kind}
          onChange={(e) => onChange(switchKind(value, e.target.value as RepeatKind))}
          disabled={disabled}
        >
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </Select>
      </div>

      {value.kind === 'weekly' && (
        <div>
          <div id={`${id}-days`} className={LABEL}>
            On
          </div>
          <div role="group" aria-labelledby={`${id}-days`} className="grid grid-cols-7 gap-1">
            {WEEKDAYS.map((d) => {
              const on = value.days.includes(d.value);
              return (
                <button
                  key={d.value}
                  type="button"
                  aria-label={d.long}
                  aria-pressed={on}
                  disabled={disabled}
                  onClick={() => toggleDay(d.value)}
                  className={chip(on)}
                >
                  {d.short}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {value.kind === 'monthly' && (
        <div>
          <label htmlFor={`${id}-date`} className={LABEL}>
            On the
          </label>
          <Select
            id={`${id}-date`}
            value={String(value.monthDay)}
            onChange={(e) =>
              onChange({
                ...value,
                monthDay: e.target.value === 'last' ? 'last' : Number(e.target.value),
              })
            }
            disabled={disabled}
          >
            {Array.from({ length: 31 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {ordinal(n)}
              </option>
            ))}
            <option value="last">Last day of the month</option>
          </Select>
          {skipsShortMonths(value.monthDay) && (
            <p className="mt-1.5 text-[13px] text-amber-soft">
              Months without a {ordinal(Number(value.monthDay))} are skipped. For every month, pick
              the last day.
            </p>
          )}
        </div>
      )}

      {advanced ? (
        <div>
          <label htmlFor={`${id}-cron`} className={LABEL}>
            Cron expression
          </label>
          <Input
            id={`${id}-cron`}
            type="text"
            value={value.cron}
            onChange={(e) => onChange({ ...value, cron: e.target.value })}
            placeholder="0 9 * * 1"
            maxLength={200}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={disabled}
            className="font-mono"
            aria-invalid={preview.invalid !== null}
            aria-describedby={`${id}-cron-note`}
          />
          <p
            id={`${id}-cron-note`}
            className={`mt-1.5 text-[13px] ${preview.invalid ? 'text-accent-warm' : 'text-ink-muted'}`}
          >
            {preview.invalid ?? 'Five fields: minute, hour, day of month, month, day of week.'}
          </p>
        </div>
      ) : (
        <div>
          <label htmlFor={`${id}-time`} className={LABEL}>
            At <span className="font-normal text-ink-muted">({timezone})</span>
          </label>
          <Input
            id={`${id}-time`}
            type="time"
            value={value.time}
            onChange={(e) => onChange({ ...value, time: e.target.value })}
            disabled={disabled}
          />
        </div>
      )}

      {cron && !preview.invalid && (
        <RepeatSummary cron={cron} runs={preview.runs} timezone={timezone} now={now} />
      )}
    </div>
  );
}

/** The repeat in words, the next few times, and a warning when they are close. */
export function RepeatSummary({
  cron,
  runs,
  timezone,
  now,
}: {
  cron: string;
  runs: number[];
  timezone: string;
  now: number;
}) {
  const sentence = describeCron(cron);
  // Asked for a while ago, so the first may have passed.
  const next = runs.filter((r) => r > now).slice(0, 3);
  const tooOften = runs.some((r, i) => i > 0 && r - runs[i - 1]! < HOUR_MS);

  return (
    <div className="space-y-2">
      <div className="border-l-2 border-accent bg-accent-soft/40 px-4 py-3 text-[13px] text-ink-soft">
        {sentence === cron ? (
          <p className="break-words font-mono text-ink">{cron}</p>
        ) : (
          <p className="text-sm font-medium text-ink">{sentence}</p>
        )}
        {next.length > 0 && (
          <>
            <p className="mt-2">Next times ({timezone}):</p>
            <ul>
              {next.map((r) => (
                <li key={r} title={formatInZone(r, timezone)}>
                  {formatFriendly(r, timezone, now)}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {tooOften && (
        <p className="border-l-2 border-amber-soft bg-amber-soft-bg px-4 py-3 text-[13px] text-ink">
          Some of these are less than an hour apart. If you send that often, WhatsApp may block your
          number.
        </p>
      )}
    </div>
  );
}
