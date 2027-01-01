import { DateTime } from 'luxon';

/**
 * The plain repeat controls and the 5-field cron they stand for. The server only
 * ever stores cron; everything here is pure so any screen can use it.
 */
export type RepeatKind = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'advanced';

/**
 * Every field is kept whichever kind is showing, so switching kinds and back
 * doesn't lose what was picked.
 */
export type Repeat = {
  kind: RepeatKind;
  /** "HH:mm", or "" while the field is empty. */
  time: string;
  /** Cron weekdays, 0 = Sunday. */
  days: number[];
  /** 1-31, or the last day whatever its number is. */
  monthDay: number | 'last';
  /** The raw expression. Only used by `advanced`. */
  cron: string;
};

// Monday first, the order they are shown and listed in.
export const WEEKDAYS: ReadonlyArray<{ value: number; short: string; long: string }> = [
  { value: 1, short: 'Mon', long: 'Monday' },
  { value: 2, short: 'Tue', long: 'Tuesday' },
  { value: 3, short: 'Wed', long: 'Wednesday' },
  { value: 4, short: 'Thu', long: 'Thursday' },
  { value: 5, short: 'Fri', long: 'Friday' },
  { value: 6, short: 'Sat', long: 'Saturday' },
  { value: 0, short: 'Sun', long: 'Sunday' },
];

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^(\d{1,2}):(\d{2})$/;

/** Weekly, on the weekday of the next full hour, at that hour. */
export function defaultRepeat(zone: string, nowMs = Date.now()): Repeat {
  const next = DateTime.fromMillis(nowMs).setZone(zone).startOf('hour').plus({ hours: 1 });
  return {
    kind: 'weekly',
    time: next.toFormat('HH:mm'),
    days: [next.weekday % 7],
    monthDay: next.day,
    cron: '',
  };
}

/** The cron for these controls, or null while something is still missing. */
export function buildCron(r: Repeat): string | null {
  if (r.kind === 'advanced') return r.cron.trim() || null;
  const t = TIME.exec(r.time);
  if (!t) return null;
  const at = `${Number(t[2])} ${Number(t[1])}`;
  switch (r.kind) {
    case 'daily':
      return `${at} * * *`;
    case 'weekdays':
      return `${at} * * 1-5`;
    case 'weekly':
      return r.days.length > 0
        ? `${at} * * ${[...r.days].sort((a, b) => a - b).join(',')}`
        : null;
    case 'monthly':
      // `L` is cron-parser's last day of the month.
      return `${at} ${r.monthDay === 'last' ? 'L' : r.monthDay} * *`;
  }
}

function intIn(s: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
}

function parseDay(s: string): number | null {
  const named = DAY_NAMES.indexOf(s.toLowerCase());
  return named >= 0 ? named : intIn(s, 0, 7);
}

/** `1,3,5`, `1-5`, `MON,fri`, `5-7`. Null for steps, `1#2`, `5L` and the like. */
function parseDays(field: string): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const [a, b, extra] = part.split('-');
    const from = parseDay(a ?? '');
    const to = b === undefined ? from : parseDay(b);
    if (from === null || to === null || extra !== undefined || from > to) return null;
    for (let d = from; d <= to; d += 1) out.add(d % 7);
  }
  return [...out].sort((x, y) => x - y);
}

/** The controls that mean the same as `cron`, or null when none of them do. */
export function parseCron(cron: string): Partial<Repeat> | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, dom, month, dow] = fields as [string, string, string, string, string];
  const minute = intIn(minuteField, 0, 59);
  const hour = intIn(hourField, 0, 23);
  if (minute === null || hour === null || month !== '*') return null;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  const anyDate = dom === '*' || dom === '?';
  const anyDay = dow === '*' || dow === '?';
  if (anyDate && anyDay) return { kind: 'daily', time };
  if (anyDate) {
    const days = parseDays(dow);
    if (!days) return null;
    if (days.length === 7) return { kind: 'daily', time };
    if (days.join() === '1,2,3,4,5') return { kind: 'weekdays', time };
    return { kind: 'weekly', time, days };
  }
  // Both set means "either", which no plain control says.
  if (!anyDay) return null;
  if (dom === 'L') return { kind: 'monthly', time, monthDay: 'last' };
  const monthDay = intIn(dom, 1, 31);
  return monthDay === null ? null : { kind: 'monthly', time, monthDay };
}

/** Open a stored cron: in the plain controls when it fits, else in Advanced. */
export function repeatFromCron(cron: string, zone: string, nowMs = Date.now()): Repeat {
  return {
    ...defaultRepeat(zone, nowMs),
    ...(parseCron(cron) ?? { kind: 'advanced' as const, cron }),
  };
}

/** Change kind, carrying over whatever the other side can express. */
export function switchKind(r: Repeat, kind: RepeatKind): Repeat {
  if (kind === r.kind) return r;
  if (kind === 'advanced') return { ...r, kind, cron: buildCron(r) ?? r.cron };
  if (r.kind === 'advanced') return { ...r, ...parseCron(r.cron), kind };
  return { ...r, kind };
}

export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

/** cron-parser waits for the next month that has the date; it never moves it. */
export function skipsShortMonths(monthDay: number | 'last'): boolean {
  return monthDay !== 'last' && monthDay > 28;
}

/** What still has to be filled in, as the end of "To save: …". */
export function missingFromRepeat(r: Repeat): string | null {
  if (r.kind === 'advanced') return r.cron.trim() ? null : 'fill in the repeat';
  if (!TIME.test(r.time)) return 'pick a time';
  if (r.kind === 'weekly' && r.days.length === 0) return 'pick at least one day';
  return null;
}

function listDays(days: number[]): string {
  const picked = WEEKDAYS.filter((d) => days.includes(d.value));
  const names = picked.map((d) => (picked.length > 2 ? d.short : d.long));
  const last = names.pop() ?? '';
  return names.length > 0 ? `${names.join(', ')} and ${last}` : last;
}

/**
 * "Every Friday at 17:00". An expression with no plain wording comes back
 * unchanged, so `describeCron(c) === c` means "show it as cron".
 */
export function describeCron(cron: string): string {
  const r = parseCron(cron);
  if (r) {
    switch (r.kind) {
      case 'daily':
        return `Every day at ${r.time}`;
      case 'weekdays':
        return `Every weekday (Mon to Fri) at ${r.time}`;
      case 'weekly':
        return `Every ${listDays(r.days ?? [])} at ${r.time}`;
      case 'monthly': {
        const day = r.monthDay ?? 1;
        if (day === 'last') return `Every month on the last day at ${r.time}`;
        const tail = skipsShortMonths(day) ? ', skipping months without one' : '';
        return `Every month on the ${ordinal(day)} at ${r.time}${tail}`;
      }
    }
  }
  // The old presets offered these two, so existing rows have them.
  const fields = cron.trim().split(/\s+/);
  if (fields.length === 5 && fields.slice(1).every((f) => f === '*')) {
    if (fields[0] === '0') return 'Every hour, on the hour';
    const step = /^\*\/(\d{1,2})$/.exec(fields[0] ?? '');
    const n = step ? Number(step[1]) : 0;
    if (n > 1 && 60 % n === 0 && n < 60) return `Every ${n} minutes`;
  }
  return cron;
}

/** In words for everyone. What only cron can say has no words, so it is just named. */
export function repeatWords(cron: string): string {
  const text = describeCron(cron);
  return text === cron ? 'Custom repeat' : text;
}

/** In words. A repeat keeps the timezone it was made in, which may not be the user's now. */
export function describeRepeat(cron: string, madeIn: string, zone: string): string {
  const text = repeatWords(cron);
  return madeIn === zone ? text : `${text} (${madeIn})`;
}
