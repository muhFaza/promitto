import { and, desc, eq } from 'drizzle-orm';
import { db, sqlite } from '../../db/client.js';
import { scheduledMessages, type ScheduledMessage } from '../../db/schema.js';
import { computeNextRun } from '../../lib/cron.js';
import { AppError, errors } from '../../lib/errors.js';
import * as service from './service.js';

/*
 * What can be done with a schedule after it was cancelled: undo, resume, delete.
 *
 * A cancelled row keeps everything it had, and a try that is under way still
 * settles it: a one-off that goes out is over, a repeat moves to its next time.
 * So switching the row back on is always right, whenever it happens, and can't
 * make a message go out twice.
 */

const owned = (userId: string, id: string) =>
  and(eq(scheduledMessages.userId, userId), eq(scheduledMessages.id, id));

/** Cancelled repeating messages, most recently cancelled first. */
export function listStopped(userId: string, limit = 200): ScheduledMessage[] {
  return db
    .select()
    .from(scheduledMessages)
    .where(
      and(
        eq(scheduledMessages.userId, userId),
        eq(scheduledMessages.scheduleType, 'recurring'),
        eq(scheduledMessages.isActive, false),
      ),
    )
    .orderBy(desc(scheduledMessages.updatedAt), desc(scheduledMessages.id))
    .limit(limit)
    .all();
}

/** A one-off that went out or was given up on. Tries in between don't count. */
const isOver = (row: ScheduledMessage) =>
  row.scheduleType === 'once' && row.lastRunAt !== null;

const alreadyOver = (row: ScheduledMessage, tooLate: string) =>
  errors.conflict(
    row.lastStatus === 'sent'
      ? `${tooLate} This message was already sent.`
      : `${tooLate} This message has failed. You can find it under Failed.`,
  );

export type CancelResult = {
  canUndo: boolean;
  /** It is on its way, or an earlier try at it may have gone out. */
  mayHaveSent: boolean;
};

/** Cancelling again is fine. Cancelling a one-off that is over is not. */
export function cancel(userId: string, id: string): CancelResult {
  return sqlite
    .transaction(() => {
      const row = service.findById(userId, id);
      if (!row) throw errors.notFound('scheduled message');
      if (!row.isActive && isOver(row)) throw alreadyOver(row, 'It’s too late to cancel.');
      if (row.isActive) service.cancel(userId, id);
      return { canUndo: true, mayHaveSent: service.mayBeOut(row) };
    })
    .immediate();
}

/**
 * Take back a cancel. The row continues exactly as it was. The exception is a
 * repeat whose time passed before anything was sent: that time is skipped.
 */
export function undoCancel(userId: string, id: string, now = new Date()): ScheduledMessage {
  return sqlite
    .transaction(() => {
      const row = service.findById(userId, id);
      if (!row) {
        throw new AppError('not_found', 404, 'It’s too late to undo. This message was deleted.');
      }
      // The phone lost the first answer and asked again.
      if (row.isActive) return row;
      if (isOver(row)) throw alreadyOver(row, 'It’s too late to undo.');
      const untried = row.retryCount === 0 && !row.pickedAt;
      if (row.scheduleType === 'recurring' && row.nextRunAt <= now && untried) {
        return restart(row, now);
      }
      return activate(row, now);
    })
    .immediate();
}

/**
 * Start a cancelled repeating message again, from its next time after now.
 * Whatever came due while it was cancelled is skipped.
 */
export function resume(userId: string, id: string, now = new Date()): ScheduledMessage {
  return sqlite
    .transaction(() => {
      const row = service.findById(userId, id);
      if (!row || row.scheduleType !== 'recurring') {
        throw errors.notFound('repeating message');
      }
      return row.isActive ? row : restart(row, now);
    })
    .immediate();
}

/** A new occurrence, with its own tries. */
function restart(row: ScheduledMessage, now: Date): ScheduledMessage {
  let nextRunAt: Date;
  try {
    nextRunAt = computeNextRun(row.cronExpression ?? '', row.timezone, now);
  } catch {
    throw errors.badRequest('This repeat doesn’t work any more. Make a new one instead.');
  }
  return activate(row, now, {
    nextRunAt,
    pickedAt: null,
    retryAt: null,
    retryCount: 0,
    waMessageId: null,
  });
}

function activate(
  row: ScheduledMessage,
  now: Date,
  changes: Partial<ScheduledMessage> = {},
): ScheduledMessage {
  service.checkRoom(row.userId);
  return db
    .update(scheduledMessages)
    .set({ ...changes, isActive: true, changedAt: now, updatedAt: now })
    .where(owned(row.userId, row.id))
    .returning()
    .get();
}

/**
 * Delete one cancelled repeating message for good. There are no backups, so the
 * statement itself carries every condition instead of trusting an earlier read.
 * What it sent stays in the log until retention removes it.
 */
export function deleteStopped(userId: string, id: string): void {
  const { changes } = db
    .delete(scheduledMessages)
    .where(
      and(
        owned(userId, id),
        eq(scheduledMessages.scheduleType, 'recurring'),
        eq(scheduledMessages.isActive, false),
      ),
    )
    .run();
  if (changes > 0) return;
  const row = service.findById(userId, id);
  if (!row || row.scheduleType !== 'recurring') throw errors.notFound('repeating message');
  throw errors.conflict('This message is still repeating. Cancel it first.');
}
