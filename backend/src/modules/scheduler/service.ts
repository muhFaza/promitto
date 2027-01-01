import { createHash, randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, gt, gte, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db, sqlite } from '../../db/client.js';
import {
  scheduledMessages,
  sentMessages,
  users,
  type ScheduledMessage,
  type SentMessage,
} from '../../db/schema.js';
import { computeNextRun } from '../../lib/cron.js';
import { errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';

export const MAX_RETRIES = 3;
// How long to wait after the first failed try, and after the second.
const BACKOFF_MS = [30_000, 2 * 60_000];

// How late a message may still go out, counted from when it was due. Rows are held
// while their owner's WhatsApp is offline, so without a ceiling "running 10 min
// late" could land the next morning. Past this it is recorded as failed instead.
export const MAX_LATE_MS = 6 * 60 * 60_000;

// Sending something again waits until the connection has brought what we missed.
// On a link that never holds that long, this is as long as it waits.
export const WAIT_FOR_WORD_MS = 15 * 60_000;

// Codes the log keeps in place of a sentence. send-errors.ts in the frontend has
// the words for them.
export const MISSED_WINDOW_ERROR = 'missed_window';
// WhatsApp answered a message that had already left with an error.
export const WA_REJECTED_ERROR = 'wa_rejected';
// The process ended while it was being sent.
const INTERRUPTED_ERROR = 'interrupted';
// WhatsApp knows no phone for this number, so nothing was sent.
export const NO_RECIPIENT_ERROR = 'no_recipient';
// Nothing was handed over, because there was no connection. See sendText().
export const NOT_CONNECTED_ERROR = 'wa_not_connected';
// Its connection closed before WhatsApp answered, and it won't go out again.
export const UNCONFIRMED_ERROR = 'unconfirmed';

/** Every id from messageIdFor() starts like this, as do WhatsApp Web's own. */
export const MESSAGE_ID_PREFIX = '3EB0';

type CreateInput = {
  /** Chosen by the client so a repeated request can't schedule it twice. */
  id?: string;
  userId: string;
  recipientJid: string;
  recipientNameSnapshot: string;
  messageText: string;
  scheduleType: 'once' | 'recurring';
  cronExpression?: string | null;
  timezone: string;
  nextRunAt: Date;
};

// Far above what anyone needs. Without a ceiling one account could fill the disk
// and keep the scheduler busy for everyone.
export const MAX_ACTIVE = 1_000;

/**
 * Throws when the user can't have another active message. An account that is over
 * the limit from before keeps all it has.
 */
export function checkRoom(userId: string): void {
  const { upcoming, recurring } = countActive(userId);
  if (upcoming + recurring < MAX_ACTIVE) return;
  throw errors.conflict(
    `You have ${MAX_ACTIVE.toLocaleString('en')} messages scheduled. That is the most one account can have. Cancel some first.`,
  );
}

/**
 * Creating with an id that already exists returns that row unchanged: the phone
 * lost the first answer and asked again. Null when the id is someone else's.
 */
export function create(input: CreateInput): ScheduledMessage | null {
  if (input.id) {
    const existing = db
      .select()
      .from(scheduledMessages)
      .where(eq(scheduledMessages.id, input.id))
      .get();
    if (existing) return existing.userId === input.userId ? existing : null;
  }
  checkRoom(input.userId);
  const [created] = db
    .insert(scheduledMessages)
    .values({
      id: input.id ?? randomUUID(),
      userId: input.userId,
      recipientJid: input.recipientJid,
      recipientNameSnapshot: input.recipientNameSnapshot,
      messageText: input.messageText,
      scheduleType: input.scheduleType,
      cronExpression: input.cronExpression ?? null,
      timezone: input.timezone,
      nextRunAt: input.nextRunAt,
      isActive: true,
    })
    .returning()
    .all();
  if (!created) throw new Error('Failed to create scheduled message');
  return created;
}

export function findById(userId: string, id: string): ScheduledMessage | null {
  return (
    db
      .select()
      .from(scheduledMessages)
      .where(
        and(
          eq(scheduledMessages.userId, userId),
          eq(scheduledMessages.id, id),
        ),
      )
      .limit(1)
      .get() ?? null
  );
}

/** Position in the list below. The id settles equal times. */
export type ActiveCursor = { nextRunAt: number; id: string };

/** Active messages of one kind, the next one first. One more than `limit` tells of more. */
export function listActive(
  userId: string,
  scheduleType: 'once' | 'recurring',
  { limit = 50, cursor }: { limit?: number; cursor?: ActiveCursor } = {},
): { items: ScheduledMessage[]; hasMore: boolean } {
  const { nextRunAt, id } = scheduledMessages;
  const rows = db
    .select()
    .from(scheduledMessages)
    .where(
      and(
        eq(scheduledMessages.userId, userId),
        eq(scheduledMessages.scheduleType, scheduleType),
        eq(scheduledMessages.isActive, true),
        cursor ? sql`(${nextRunAt}, ${id}) > (${cursor.nextRunAt}, ${cursor.id})` : undefined,
      ),
    )
    .orderBy(asc(nextRunAt), asc(id))
    .limit(limit + 1)
    .all();
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** How many active schedules of each kind the user has. */
export function countActive(userId: string): { upcoming: number; recurring: number } {
  const counts = { upcoming: 0, recurring: 0 };
  const rows = db
    .select({ type: scheduledMessages.scheduleType, n: count() })
    .from(scheduledMessages)
    .where(and(eq(scheduledMessages.userId, userId), eq(scheduledMessages.isActive, true)))
    .groupBy(scheduledMessages.scheduleType)
    .all();
  for (const r of rows) counts[r.type === 'once' ? 'upcoming' : 'recurring'] = r.n;
  return counts;
}

type UpdateInput = {
  messageText?: string;
  cronExpression?: string | null;
  timezone?: string;
  nextRunAt?: Date;
};

/** What came of an edit. `mayHaveSent`: the version before it may be out already. */
export type Updated = { row: ScheduledMessage; mayHaveSent: boolean };

/**
 * Saving without a change changes nothing. Otherwise it is a new message: it gets
 * a full set of tries and its own WhatsApp id.
 *
 * While it is on its way the recipient is about to get the old version, and must
 * not get the new one on top. So a one-off can't be changed any more, and a repeat
 * is changed from its next time on.
 */
export function updateActive(userId: string, id: string, patch: UpdateInput): Updated | null {
  const existing = findById(userId, id);
  if (!existing || !existing.isActive) return null;

  const wanted = {
    messageText: patch.messageText ?? existing.messageText,
    cronExpression: patch.cronExpression ?? existing.cronExpression,
    timezone: patch.timezone ?? existing.timezone,
    nextRunAt: patch.nextRunAt ?? existing.nextRunAt,
  };
  const changed =
    wanted.messageText !== existing.messageText ||
    wanted.cronExpression !== existing.cronExpression ||
    wanted.timezone !== existing.timezone ||
    wanted.nextRunAt.getTime() !== existing.nextRunAt.getTime();
  if (!changed) return { row: existing, mayHaveSent: false };
  if (existing.pickedAt && !(existing.scheduleType === 'recurring' && patch.nextRunAt)) {
    const next = nextOccurrence(existing, existing.pickedAt);
    if (!next) {
      throw errors.conflict('This message is being sent right now. It goes out as it was.');
    }
    wanted.nextRunAt = next;
  }

  const mayHaveSent = mayBeOut(existing);
  const now = new Date();
  const row = db
    .update(scheduledMessages)
    .set({
      ...wanted,
      pickedAt: null,
      retryCount: 0,
      retryAt: null,
      waMessageId: null,
      changedAt: now,
      updatedAt: now,
    })
    .where(eq(scheduledMessages.id, id))
    .returning()
    .get();
  return { row, mayHaveSent };
}

/** Everything else stays as it is, so that an undo can put it back. */
export function cancel(userId: string, id: string): boolean {
  const now = new Date();
  const { changes } = db
    .update(scheduledMessages)
    .set({ isActive: false, changedAt: now, updatedAt: now })
    .where(and(eq(scheduledMessages.userId, userId), eq(scheduledMessages.id, id)))
    .run();
  return changes > 0;
}

/*
 * Sending. A message has an occurrence that is due (next_run_at) and gets up to
 * MAX_RETRIES tries at it. Each try is written to the log before it goes out, so
 * whatever happens next there is a line for WhatsApp's answer to land on. The
 * poller sends one message at a time per user, and nothing else sends.
 *
 * picked_at is set exactly while a try is under way.
 */

/**
 * The WhatsApp message id, worked out from everything that makes this send this
 * send. The same one always gets the same id, across retries, restarts, undo and
 * even a lost database write, so WhatsApp can tell a repeat. Any other never does:
 * a new text under an old id could be dropped as a repeat while we show it as sent.
 *
 * The form is that of WhatsApp Web (generateMessageIDV2 in Baileys).
 */
export function messageIdFor(
  message: Pick<ScheduledMessage, 'id' | 'recipientJid' | 'messageText'>,
  dueAt: Date,
  account: string,
): string {
  const { id, recipientJid, messageText } = message;
  const hash = createHash('sha256')
    .update(JSON.stringify([id, dueAt.getTime(), recipientJid, account, messageText]))
    .digest('hex');
  return `${MESSAGE_ID_PREFIX}${hash.slice(0, 18).toUpperCase()}`;
}

/** Also true for a user who no longer exists. */
export function isDisabled(userId: string): boolean {
  const user = db
    .select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return !user || user.disabledAt !== null;
}

/**
 * The message this user should send next. A disabled user's are held: their
 * WhatsApp stays linked, but they can no longer sign in to stop anything.
 *
 * `caughtUp` false leaves out what was tried just before. WhatsApp may still be
 * about to tell us that it arrived.
 */
export function nextDue(
  userId: string,
  caughtUp: boolean,
  now = new Date(),
): ScheduledMessage | null {
  if (isDisabled(userId)) return null;
  return (
    db
      .select()
      .from(scheduledMessages)
      .where(
        and(
          eq(scheduledMessages.userId, userId),
          eq(scheduledMessages.isActive, true),
          lte(scheduledMessages.nextRunAt, now),
          gt(scheduledMessages.nextRunAt, new Date(now.getTime() - MAX_LATE_MS)),
          or(isNull(scheduledMessages.retryAt), lte(scheduledMessages.retryAt, now)),
          caughtUp
            ? undefined
            : or(
                eq(scheduledMessages.retryCount, 0),
                lte(scheduledMessages.retryAt, new Date(now.getTime() - WAIT_FOR_WORD_MS)),
              ),
        ),
      )
      .orderBy(asc(scheduledMessages.nextRunAt))
      .limit(1)
      .get() ?? null
  );
}

/** A try at a send: its line in the log. */
export type Attempt = SentMessage;

/**
 * Open a try, right before it goes out. Until something better is known the log
 * says that it was interrupted, which is what it was if the process dies now.
 *
 * Null when this very send is over already. That takes a clock that was set back,
 * and the row is settled instead of sent again.
 */
export function startAttempt(
  row: ScheduledMessage,
  account: string,
  now = new Date(),
): Attempt | null {
  const waMessageId = messageIdFor(row, row.nextRunAt, account);
  return sqlite
    .transaction(() => {
      const known = findLog(row.userId, waMessageId);
      if (known?.status === 'sent') {
        settleSent(row, known.sentAt);
        return null;
      }
      if (known?.deliveryStatus === 'rejected') {
        settleFailed(row, known.sentAt, WA_REJECTED_ERROR);
        return null;
      }
      db.update(scheduledMessages)
        .set({ pickedAt: now, waMessageId })
        .where(eq(scheduledMessages.id, row.id))
        .run();
      return logFailure({ ...row, waMessageId }, INTERRUPTED_ERROR, now);
    })
    .immediate();
}

/** What came of a try. No error means it was written to the connection. */
export function finishAttempt(attempt: Attempt, error: string | null): void {
  sqlite
    .transaction(() => {
      const log = db.select().from(sentMessages).where(eq(sentMessages.id, attempt.id)).get();
      // WhatsApp's own answer came first, and has settled everything.
      if (log?.deliveryStatus) return;
      if (log) {
        db.update(sentMessages)
          .set({ status: error ? 'failed' : 'sent', error })
          .where(eq(sentMessages.id, log.id))
          .run();
      }
      const row = findOpen(attempt);
      if (!row) return;
      if (!error) settleSent(row, attempt.sentAt);
      else if (row.retryCount + 1 >= MAX_RETRIES) settleFailed(row, attempt.sentAt, error);
      else retryLater(row, error);
    })
    .immediate();
}

/**
 * At boot: no try is under way, so any that looks like it was cut off by the end
 * of the last process. It may have gone out. It counts as a failed one, and the
 * next one uses the same id.
 */
export function closeInterrupted(): number {
  // At most one per user, or 50 left by the release before this one.
  const rows = db
    .select({
      id: scheduledMessages.id,
      userId: scheduledMessages.userId,
      waMessageId: scheduledMessages.waMessageId,
    })
    .from(scheduledMessages)
    .where(isNotNull(scheduledMessages.pickedAt))
    .all();
  for (const row of rows) {
    const log = row.waMessageId ? findLog(row.userId, row.waMessageId) : null;
    if (log?.error === INTERRUPTED_ERROR) finishAttempt(log, INTERRUPTED_ERROR);
    // Claimed by the release before this one, which kept no line for it.
    else {
      db.update(scheduledMessages)
        .set({ pickedAt: null })
        .where(eq(scheduledMessages.id, row.id))
        .run();
    }
  }
  return rows.length;
}

/** The log line of a send: the try that went out if one did, else the last. */
export function findLog(userId: string, waMessageId: string): SentMessage | null {
  return (
    db
      .select()
      .from(sentMessages)
      .where(and(eq(sentMessages.userId, userId), eq(sentMessages.waMessageId, waMessageId)))
      .orderBy(desc(eq(sentMessages.status, 'sent')), desc(sql`rowid`))
      .limit(1)
      .get() ?? null
  );
}

/**
 * The schedule row, if the send in this log line is still the one it stands for.
 * Null once that is over, or when the message was edited, restarted or deleted.
 * A cancelled row still counts, so that an undo knows how it ended.
 */
export function findOpen(log: SentMessage): ScheduledMessage | null {
  const row = findById(log.userId, log.scheduledMessageId);
  return row?.waMessageId === log.waMessageId &&
    row.nextRunAt.getTime() === log.dueAt?.getTime()
    ? row
    : null;
}

/**
 * Whether a try at the current occurrence may have reached WhatsApp although we
 * don't count it as sent: it is on its way, or it ended without us knowing how.
 */
export function mayBeOut(row: ScheduledMessage): boolean {
  if (row.pickedAt) return true;
  if (!row.waMessageId) return false;
  const inDoubt = db
    .select({ id: sentMessages.id })
    .from(sentMessages)
    .where(
      and(
        eq(sentMessages.userId, row.userId),
        eq(sentMessages.waMessageId, row.waMessageId),
        isNull(sentMessages.deliveryStatus),
        ne(sentMessages.error, NO_RECIPIENT_ERROR),
      ),
    )
    .limit(1)
    .get();
  return inDoubt !== undefined;
}

/** Active rows whose time has come and that have not gone out yet. */
export function countOverdue(now = new Date()): number {
  const row = db
    .select({ n: count() })
    .from(scheduledMessages)
    .where(and(eq(scheduledMessages.isActive, true), lte(scheduledMessages.nextRunAt, now)))
    .get();
  return row?.n ?? 0;
}

// A backlog is worked off in slices: at most this many rows, and no longer than
// this, before everything else gets a turn. There is no limit to how many can be
// overdue at once, and all of them come up together after a long outage.
const SLICE_ROWS = 100;
const SLICE_MS = 40;

const yieldToOthers = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Fail every message more than MAX_LATE_MS overdue. One-offs stop here; recurring
 * ones move on to their next occurrence.
 */
export async function expireOverdue(
  now = new Date(),
  isStopped: () => boolean = () => false,
): Promise<number> {
  const tooLate = and(
    eq(scheduledMessages.isActive, true),
    lte(scheduledMessages.nextRunAt, new Date(now.getTime() - MAX_LATE_MS)),
    isNull(scheduledMessages.pickedAt),
  );
  let missed = 0;
  let last = { nextRunAt: new Date(0), id: '' };
  while (!isStopped()) {
    // Ids only. The texts of a large backlog alone would fill the heap.
    const slice = db
      .select({ id: scheduledMessages.id, nextRunAt: scheduledMessages.nextRunAt })
      .from(scheduledMessages)
      .where(
        and(
          tooLate,
          gte(scheduledMessages.nextRunAt, last.nextRunAt),
          // Past the ones that couldn't be written, or they would come up forever.
          or(
            gt(scheduledMessages.nextRunAt, last.nextRunAt),
            gt(scheduledMessages.id, last.id),
          ),
        ),
      )
      .orderBy(asc(scheduledMessages.nextRunAt), asc(scheduledMessages.id))
      .limit(SLICE_ROWS)
      .all();
    if (slice.length === 0) break;

    const until = performance.now() + SLICE_MS;
    // One commit for the slice. Each row has a savepoint of its own: one that can't
    // be written must not stop everyone else's messages.
    sqlite
      .transaction(() => {
        for (const { id, nextRunAt } of slice) {
          last = { nextRunAt, id };
          try {
            sqlite.transaction(() => {
              // As it is now, not as it was before the last yield.
              const row = db
                .select()
                .from(scheduledMessages)
                .where(and(tooLate, eq(scheduledMessages.id, id)))
                .get();
              if (!row) return;
              const { sentAt } = logFailure(row, MISSED_WINDOW_ERROR, now);
              settleFailed(row, sentAt, MISSED_WINDOW_ERROR);
              missed += 1;
            })();
          } catch (err) {
            logger.error({ err, id }, 'marking a missed message as failed did not work');
          }
          if (performance.now() > until) break;
        }
      })
      .immediate();
    await yieldToOthers();
  }
  return missed;
}

function logFailure(row: ScheduledMessage, error: string, now: Date): SentMessage {
  return db
    .insert(sentMessages)
    .values({
      id: randomUUID(),
      scheduledMessageId: row.id,
      userId: row.userId,
      recipientJid: row.recipientJid,
      messageTextSnapshot: row.messageText,
      status: 'failed',
      error,
      sentAt: now,
      dueAt: row.nextRunAt,
      waMessageId: row.waMessageId,
    })
    .returning()
    .get();
}

/** End a send that went out. `at` is the time of its line in the log. */
export function settleSent(row: ScheduledMessage, at: Date): void {
  settle(row, { lastRunAt: at, lastStatus: 'sent', lastError: null, retryCount: 0 });
}

/** End a send that won't be tried again. */
export function settleFailed(row: ScheduledMessage, at: Date, error: string): void {
  const retryCount = row.retryCount + 1;
  settle(row, { lastRunAt: at, lastStatus: 'failed', lastError: error, retryCount });
}

function retryLater(row: ScheduledMessage, error: string): void {
  const now = new Date();
  db.update(scheduledMessages)
    .set({
      pickedAt: null,
      retryCount: row.retryCount + 1,
      retryAt: new Date(now.getTime() + BACKOFF_MS[row.retryCount]!),
      lastStatus: 'failed',
      lastError: error,
      updatedAt: now,
    })
    .where(eq(scheduledMessages.id, row.id))
    .run();
}

/**
 * This occurrence is over. A one-off stops here, a recurring row moves on to its
 * next one. Never switches a row back on: a cancelled one stays cancelled.
 */
function settle(
  row: ScheduledMessage,
  outcome: Pick<ScheduledMessage, 'lastStatus' | 'lastError' | 'retryCount'> & {
    lastRunAt: Date;
  },
): void {
  const nextRunAt = nextOccurrence(row, outcome.lastRunAt);
  db.update(scheduledMessages)
    .set({
      ...outcome,
      pickedAt: null,
      retryAt: null,
      waMessageId: null,
      updatedAt: new Date(),
      ...(nextRunAt ? { nextRunAt, retryCount: 0 } : { isActive: false }),
    })
    .where(eq(scheduledMessages.id, row.id))
    .run();
}

/**
 * The first time after the last try. Whatever came due while a message was held is
 * skipped, but not what came due while it was going out.
 *
 * Null for a one-off, or when the cron is broken. Either way the schedule ends.
 */
function nextOccurrence(row: ScheduledMessage, lastTry: Date): Date | null {
  if (!row.cronExpression) return null;
  // Never before the occurrence that just ended: with a clock that was set back,
  // the same one would come up a second time.
  const from = new Date(Math.max(lastTry.getTime(), row.nextRunAt.getTime()));
  try {
    return computeNextRun(row.cronExpression, row.timezone, from);
  } catch (err) {
    logger.error({ err, id: row.id }, 'recurring computeNextRun failed, deactivating');
    return null;
  }
}
