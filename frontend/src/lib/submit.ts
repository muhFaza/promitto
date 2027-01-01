import { ApiError } from '../api/client';
import * as schedulerApi from '../api/scheduler';
import type { NewMessage } from '../api/scheduler';
import { useAuthStore } from '../stores/auth';
import { useComposeStore } from '../stores/compose';
import { useContactsStore } from '../stores/contacts';
import { useScheduleStore } from '../stores/schedule';
import { useUiStore, type ToastLevel } from '../stores/ui';
import {
  endingOf,
  isRowOf,
  judge,
  type Attempt,
  type Draft,
  type Ending,
  type Verdict,
} from './attempt';
import { formatFriendly } from './dates';
import { errorText } from './error-text';
import { newId } from './id';
import { repeatWords } from './recurrence';
import type { ScheduledMessage } from './types';

/*
 * Does what lib/attempt.ts decides. The form, the page around it and any other
 * tab only show what is in the store. After signing out none of this goes on:
 * api/client.ts never delivers those answers.
 */

const compose = () => useComposeStore.getState();
const say = (message: string, level: ToastLevel) =>
  useUiStore.getState().pushToast({ message, level });

/** The message under this id, whatever became of it. Throws if there is no telling. */
async function lookUp(id: string): Promise<ScheduledMessage | null> {
  try {
    return await schedulerApi.get(id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') return null;
    throw err;
  }
}

/** Only Promitto itself saying no means that nothing was scheduled. */
const isRefusal = (err: unknown) =>
  err instanceof ApiError && err.status >= 400 && err.status < 500;

/** The lists around the form, and the failure this was another try of. */
function afterScheduling(resendOf: string | null): void {
  const userId = useAuthStore.getState().user?.id;
  if (!userId) return;
  if (resendOf) useScheduleStore.getState().settleFailure(userId, resendOf);
  void useScheduleStore.getState().load(userId);
  void useContactsStore.getState().load();
}

const FOUND: Record<Exclude<Ending, 'cancelled'>, (name: string, at: string) => string> = {
  waiting: (name, at) => `Your message to ${name} is scheduled: ${at}`,
  sent: (name, at) => `Your message to ${name} was already sent: ${at}`,
  failed: (name) => `Your message to ${name} has failed. You can find it under Failed.`,
};

// The form holds something they changed since, to the same person.
const CHANGED_SINCE: Record<Exclude<Ending, 'cancelled'>, (at: string) => string> = {
  waiting: (at) =>
    `Your message was already scheduled before you changed it: ${at}. The new version is not scheduled. To change the first one, open Scheduled. To send both, press Schedule.`,
  sent: (at) =>
    `Your message was already sent before you changed it: ${at}. To send the new version too, press Schedule.`,
  failed: () =>
    'Your message failed before you changed it. You can see why under Failed. To send the new version, press Schedule.',
};

/** Promitto said what became of an attempt. */
function conclude(attempt: Attempt, row: ScheduledMessage | null): Verdict {
  const { clear, setAttempt, setNote } = compose();
  const verdict = judge(row, attempt, compose());
  // Not found settles nothing yet: the request may still arrive. See judge().
  if (!row) return verdict;
  setAttempt(null);
  const ending = endingOf(row);
  if (ending === 'cancelled') return verdict;

  const zone = useAuthStore.getState().user?.timezone ?? 'UTC';
  const at = formatFriendly(row.nextRunAt, zone);
  say(FOUND[ending](attempt.recipientName, at), ending === 'failed' ? 'error' : 'success');
  if (verdict.takeDraft) clear();
  else if (!verdict.goOn) setNote(CHANGED_SINCE[ending](at));
  afterScheduling(attempt.resendOf);
  return verdict;
}

/** Find out about an attempt without an answer. False if there is no telling yet. */
export async function settleAttempt(): Promise<boolean> {
  const { attempt, sending } = compose();
  if (!attempt || sending) return true;
  let row: ScheduledMessage | null;
  try {
    row = await lookUp(attempt.id);
  } catch {
    return false;
  }
  // Submitted again, or settled by another tab, while this was asked.
  const now = compose();
  if (now.attempt?.id === attempt.id && !now.sending) conclude(attempt, row);
  return true;
}

/**
 * Schedule what the form shows. `shown` is the time on screen, which from now on
 * is the one meant: trying again later is still the same message. True once the
 * message in the form is dealt with.
 */
export async function submitDraft(
  message: NewMessage,
  shown: Pick<Draft, 'when' | 'repeat'>,
): Promise<boolean> {
  if (compose().sending) return false;
  if (compose().sync()) {
    say('This message was changed in another tab. Check it. Then press Schedule again.', 'info');
    return false;
  }
  compose().setSending(true);
  try {
    return await run(message, shown);
  } finally {
    compose().setSending(false);
  }
}

async function run(
  message: NewMessage,
  { when, repeat }: Pick<Draft, 'when' | 'repeat'>,
): Promise<boolean> {
  const { recipient, resendOf, attempt: before, setAttempt } = compose();
  const recipientName = recipient?.displayName ?? '';
  if (typeof when === 'number') compose().setWhen(when);
  if (repeat) compose().setRepeat(repeat);
  compose().setNote(null);

  let id: string | null = null;
  if (before) {
    let found: ScheduledMessage | null;
    try {
      found = await lookUp(before.id);
    } catch (err) {
      const reason = isRefusal(err)
        ? errorText(err)
        : "There is no connection to Promitto. Nothing new was scheduled. Try again when you're connected.";
      say(reason, 'error');
      return false;
    }
    const verdict = conclude(before, found);
    if (!verdict.goOn) return verdict.takeDraft;
    id = verdict.id;
    if (!found && before.message.recipientJid !== message.recipientJid) {
      say(`Your message to ${before.recipientName} was not scheduled.`, 'error');
    }
  }

  const attempt: Attempt = { id: id ?? newId(), message, recipientName, resendOf };
  setAttempt(attempt);
  let row: ScheduledMessage;
  try {
    row = await schedulerApi.create({ ...message, id: attempt.id });
  } catch (err) {
    // Without a no from Promitto it stays: it may have worked.
    if (isRefusal(err)) setAttempt(null);
    say(errorText(err), 'error');
    return false;
  }

  if (endingOf(row) !== 'waiting' || !isRowOf(row, message)) {
    // The earlier request arrived after all, just before this one.
    return conclude(before ?? attempt, row).takeDraft;
  }
  const first = formatFriendly(row.nextRunAt, message.timezone);
  say(
    message.scheduleType === 'once'
      ? `Scheduled for ${recipientName}: ${first}`
      : `Repeats for ${recipientName}: ${repeatWords(message.cronExpression)}. First one: ${first}`,
    'success',
  );
  // Whatever was written meanwhile is another message, and stays.
  const { takeDraft } = judge(row, attempt, compose());
  if (takeDraft) compose().clear();
  else setAttempt(null);
  afterScheduling(resendOf);
  return takeDraft;
}
