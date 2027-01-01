import { buildCron, repeatFromCron, type Repeat } from './recurrence';
import type { ScheduledMessage } from './types';

/** What the edit dialog shows. */
export type EditFields = {
  messageText: string;
  /** Null when the field is empty. Not used by a repeat. */
  when: number | null;
  /** Not used by a one-off. */
  repeat: Repeat;
};

const MINUTE = 60_000;
/** The field holds whole minutes. */
const minuteOf = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;

export function fieldsOf(m: ScheduledMessage): EditFields {
  return {
    messageText: m.messageText,
    when: minuteOf(m.nextRunAt),
    repeat: repeatFromCron(m.cronExpression ?? '', m.timezone),
  };
}

type Changes = Partial<Pick<ScheduledMessage, 'messageText' | 'nextRunAt' | 'cronExpression'>>;

/**
 * Only what the user changed. The rest could be out of date: sending it would
 * undo what was changed on another device. `was` lets the server notice when the
 * same field was changed there.
 */
export function changesTo(base: ScheduledMessage, f: EditFields): { to: Changes; was: Changes } {
  const to: Changes = {};
  const was: Changes = {};
  const messageText = f.messageText.trim();
  if (messageText !== base.messageText.trim()) {
    to.messageText = messageText;
    was.messageText = base.messageText;
  }
  const start = fieldsOf(base);
  if (base.scheduleType === 'once') {
    if (f.when !== null && f.when !== start.when) {
      to.nextRunAt = f.when;
      was.nextRunAt = base.nextRunAt;
    }
  } else {
    // The controls may spell the same schedule differently (`MON-FRI` comes back
    // as `1-5`), and a new cron moves the next run.
    const cron = buildCron(f.repeat);
    if (cron !== buildCron(start.repeat)) {
      to.cronExpression = cron;
      was.cronExpression = base.cronExpression;
    }
  }
  return { to, was };
}

/** The message changed elsewhere: take that over, except where the user changed it too. */
export function mergeInto(
  fresh: ScheduledMessage,
  base: ScheduledMessage,
  f: EditFields,
): EditFields {
  const { to } = changesTo(base, f);
  const theirs = fieldsOf(fresh);
  return {
    messageText: 'messageText' in to ? f.messageText : theirs.messageText,
    when: 'nextRunAt' in to || f.when === null ? f.when : theirs.when,
    repeat: 'cronExpression' in to ? f.repeat : theirs.repeat,
  };
}
