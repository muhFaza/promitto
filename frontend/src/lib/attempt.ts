/**
 * The message being written, and what became of the last try to schedule it.
 *
 * A try is `sending` while this page waits for the answer. If none comes it is
 * unsure, and stays that way until Promitto has been asked about its id. Until
 * then nothing else is scheduled. What to do with the answer is decided here;
 * lib/submit.ts does it.
 */
import type { NewMessage } from '../api/scheduler';
import { buildCron, type Repeat } from './recurrence';
import type { Contact, ScheduledMessage } from './types';

export type Recipient = Pick<Contact, 'jid' | 'displayName' | 'phone'>;

/** Everything the user chose. */
export type Draft = {
  recipient: Recipient | null;
  messageText: string;
  kind: 'once' | 'recurring';
  /**
   * The moment picked, or `empty` when the field was cleared. Null until they
   * pick: the default then follows the clock, so an app left open overnight
   * doesn't come back with yesterday's.
   */
  when: number | 'empty' | null;
  /** Null until they touch it, for the same reason. */
  repeat: Repeat | null;
  /** The failed send this is another try of, so scheduling it settles that one. */
  resendOf: string | null;
};

export const NO_DRAFT: Draft = {
  recipient: null,
  messageText: '',
  kind: 'once',
  when: null,
  repeat: null,
  resendOf: null,
};

/** What was submitted, under an id that at most one message can ever have. */
export type Attempt = {
  id: string;
  message: NewMessage;
  recipientName: string;
  resendOf: string | null;
};

/** Whether the draft still is what was submitted. */
export function isUnchanged(draft: Draft, { message: m }: Attempt): boolean {
  return (
    draft.recipient?.jid === m.recipientJid &&
    draft.messageText === m.messageText &&
    draft.kind === m.scheduleType &&
    (m.scheduleType === 'once'
      ? draft.when === m.nextRunAt
      : draft.repeat !== null && buildCron(draft.repeat) === m.cronExpression)
  );
}

export type Ending = 'waiting' | 'sent' | 'failed' | 'cancelled';

/** Where a message stands. The server sets `lastRunAt` only once a send is over. */
export function endingOf(row: ScheduledMessage): Ending {
  if (row.isActive) return 'waiting';
  if (row.scheduleType === 'recurring' || row.lastRunAt === null) return 'cancelled';
  return row.lastStatus === 'sent' ? 'sent' : 'failed';
}

/** False for a row that an earlier version of the same try made. */
export function isRowOf(row: ScheduledMessage, m: NewMessage): boolean {
  return (
    row.recipientJid === m.recipientJid &&
    row.messageText === m.messageText &&
    row.scheduleType === m.scheduleType &&
    (m.scheduleType === 'once'
      ? row.nextRunAt === m.nextRunAt
      : row.cronExpression === m.cronExpression)
  );
}

export type Verdict = {
  /** It was scheduled, so say so. */
  worked: boolean;
  /** The draft is that message, so it goes too. */
  takeDraft: boolean;
  /** Pressing Schedule may go on and make the message now in the form. */
  goOn: boolean;
  /** Which id that has to use. Null for a new one. */
  id: string | null;
};

/**
 * What the row found under an attempt's id means. Null: there is none.
 *
 * | found                 | the draft now is | then                              |
 * | --------------------- | ---------------- | --------------------------------- |
 * | nothing               | anything         | go on, with the same id           |
 * | cancelled by the user | anything         | go on, with a new id              |
 * | anything else         | that message     | say so, take the draft            |
 * |                       | to someone else  | say so, go on                     |
 * |                       | changed since    | say so, stop, let the user decide |
 *
 * The same id again, because the first request may still be on its way. Whichever
 * arrives last then changes nothing.
 */
export function judge(row: ScheduledMessage | null, attempt: Attempt, draft: Draft): Verdict {
  if (!row) return { worked: false, takeDraft: false, goOn: true, id: attempt.id };
  if (endingOf(row) === 'cancelled') {
    return { worked: false, takeDraft: false, goOn: true, id: null };
  }
  const takeDraft = isUnchanged(draft, attempt);
  const goOn = !takeDraft && draft.recipient?.jid !== attempt.message.recipientJid;
  return { worked: true, takeDraft, goOn, id: null };
}
