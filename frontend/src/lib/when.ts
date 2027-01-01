import { DateTime } from 'luxon';
import { formatFriendly } from './dates';

export type QuickTime = { label: string; ms: number };

const at = (d: DateTime, hour: number) =>
  d.set({ hour, minute: 0, second: 0, millisecond: 0 });

/** One-tap send times in the user's zone. Ones already past are left out. */
export function quickTimes(nowMs: number, zone: string): QuickTime[] {
  const now = DateTime.fromMillis(nowMs).setZone(zone);
  const minute = now.startOf('minute');
  const tomorrow = now.plus({ days: 1 });
  // Always a later Monday, never today's.
  const daysToMonday = 8 - now.weekday;

  const all = [
    { label: 'In 5 minutes', dt: minute.plus({ minutes: 5 }) },
    { label: 'In 1 hour', dt: minute.plus({ hours: 1 }) },
    // Only around in the small hours, when "tomorrow 09:00" is a day too late.
    { label: 'Today 09:00', dt: at(now, 9) },
    { label: 'Tonight 19:00', dt: at(now, 19) },
    { label: 'Tomorrow 09:00', dt: at(tomorrow, 9) },
    // On a Sunday that is the same as "Tomorrow".
    ...(daysToMonday > 1
      ? [
          {
            label: daysToMonday === 7 ? 'Next Monday 09:00' : 'Monday 09:00',
            dt: at(now.plus({ days: daysToMonday }), 9),
          },
        ]
      : []),
  ];
  return all
    .map(({ label, dt }) => ({ label, ms: dt.toMillis() }))
    .filter((q) => q.ms > nowMs);
}

/**
 * Tomorrow at 09:00. Far enough out that a default nobody looked at can still
 * be fixed, and it doesn't go stale while the message is being written.
 */
export function defaultSendTime(nowMs: number, zone: string): number {
  return at(DateTime.fromMillis(nowMs).setZone(zone).plus({ days: 1 }), 9).toMillis();
}

/**
 * Whether a time still reads as it did when it was last shown. Overnight
 * "Tomorrow" turns into "Today", and then it isn't what the user agreed to.
 */
export function stillAsShown(ms: number, zone: string, shownAt: number, now: number): boolean {
  return ms > now && formatFriendly(ms, zone, shownAt) === formatFriendly(ms, zone, now);
}
