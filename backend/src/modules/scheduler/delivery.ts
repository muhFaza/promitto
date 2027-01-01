import { and, asc, desc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db, sqlite } from '../../db/client.js';
import { scheduledMessages, sentMessages, type SentMessage } from '../../db/schema.js';
import {
  findById,
  findLog,
  findOpen,
  isDisabled,
  MAX_LATE_MS,
  messageIdFor,
  settleFailed,
  settleSent,
  UNCONFIRMED_ERROR,
  WA_REJECTED_ERROR,
  WAIT_FOR_WORD_MS,
} from './service.js';

/*
 * What WhatsApp says about our messages after they left, and what to do when it
 * says nothing. Everything goes by the message id in the log.
 */

export type Delivery = NonNullable<SentMessage['deliveryStatus']>;

/**
 * Whether an answer adds to what we know. Delivered is final: the recipient's own
 * device said so. A rejection counts only while there is no other answer. Once
 * WhatsApp took a message, an error under its id is about a copy that Baileys sent
 * for a device that couldn't read the first one.
 */
export function isNews(known: Delivery | null, answer: Delivery): boolean {
  return answer === 'delivered' ? known !== 'delivered' : known === null;
}

/**
 * Store WhatsApp's answer and bring the schedule in line with it. Being told twice
 * is normal and changes nothing. False when no message of ours has this id.
 *
 * An answer also settles a send we were unsure about: if a try timed out or was
 * interrupted, a confirmation ends that send as sent and no retry follows.
 */
export function recordDelivery(userId: string, waMessageId: string, answer: Delivery): boolean {
  const log = findLog(userId, waMessageId);
  if (!log) return false;
  if (!isNews(log.deliveryStatus, answer)) return true;

  const rejected = answer === 'rejected';
  sqlite
    .transaction(() => {
      db.update(sentMessages)
        .set({ deliveryStatus: answer, deliveryAt: new Date() })
        .where(eq(sentMessages.id, log.id))
        .run();
      settleLog(log, rejected ? WA_REJECTED_ERROR : null);
    })
    .immediate();
  return true;
}

/** The last word on a send, for its line in the log and for its schedule. */
function settleLog(log: SentMessage, error: string | null): void {
  const status = error ? 'failed' : 'sent';
  db.update(sentMessages).set({ status, error }).where(eq(sentMessages.id, log.id)).run();
  const open = findOpen(log);
  if (open) {
    if (error) settleFailed(open, log.sentAt, error);
    else settleSent(open, log.sentAt);
    return;
  }
  // Over, and nothing has run since, so the row still speaks of this send.
  db.update(scheduledMessages)
    .set({ lastStatus: status, lastError: error })
    .where(
      and(
        eq(scheduledMessages.id, log.scheduledMessageId),
        eq(scheduledMessages.userId, log.userId),
        eq(scheduledMessages.lastRunAt, log.sentAt),
      ),
    )
    .run();
}

// How often a message may be sent again because nobody confirmed it. Each time
// takes a connection that closed without a word about it.
const MAX_REPEATS = 3;
// How many of a user's latest messages are looked at for a sign that WhatsApp's
// answers reach us at all.
const PROOF_WITHIN = 20;
// Older ones are left as they are. Long enough for any time the server was down.
const LOOK_BACK_MS = 7 * 24 * 60 * 60_000;
// How many are looked at in one go. The rest wait their turn.
const AT_ONCE = 50;

const lastTry = sql<number>`coalesce(${sentMessages.repeatedAt}, ${sentMessages.sentAt})`;

/**
 * "Sent" only means written to the connection, and a dead link keeps taking data
 * for up to a minute. So when that connection is gone and WhatsApp never answered,
 * the message may be lost. These are the ones that are still open like that.
 *
 * `openedAt` is when the present connection opened. What was written to it may
 * still be answered. Something from the future was sent while the clock was wrong.
 */
const unconfirmed = (userId: string, openedAt: Date, now: Date) =>
  and(
    eq(sentMessages.userId, userId),
    gt(sentMessages.sentAt, new Date(now.getTime() - LOOK_BACK_MS)),
    eq(sentMessages.status, 'sent'),
    isNotNull(sentMessages.waMessageId),
    isNull(sentMessages.deliveryStatus),
    or(lt(lastTry, openedAt.getTime()), gt(lastTry, now.getTime())),
  );

/** Without this, a WhatsApp that stopped answering would get everything again. */
function answersArrive(userId: string): boolean {
  return db
    .select({ answer: sentMessages.deliveryStatus })
    .from(sentMessages)
    .where(and(eq(sentMessages.userId, userId), isNotNull(sentMessages.waMessageId)))
    .orderBy(desc(sentMessages.sentAt))
    .limit(PROOF_WITHIN)
    .all()
    .some((log) => log.answer !== null);
}

/**
 * Whether it may go out again: not too late, not too often, and still what the
 * user wants. Nobody has edited, cancelled or restarted it since, and it would
 * leave from the same WhatsApp account. The id covers the text and the account.
 */
function mayRepeat(log: SentMessage, account: string, now: Date): boolean {
  if (!log.dueAt || log.dueAt.getTime() <= now.getTime() - MAX_LATE_MS) return false;
  if ((log.repeats ?? 0) >= MAX_REPEATS) return false;
  const row = findById(log.userId, log.scheduledMessageId);
  if (!row || (row.scheduleType === 'recurring' && !row.isActive)) return false;
  if (row.changedAt && row.changedAt > log.sentAt) return false;
  return messageIdFor(row, log.dueAt, account) === log.waMessageId;
}

/**
 * A message to send again, or null. The id stays the same: if the first copy did
 * arrive, WhatsApp shows only one.
 */
export function nextUnconfirmed(
  userId: string,
  account: string,
  openedAt: Date,
  caughtUp: boolean,
  now = new Date(),
): SentMessage | null {
  if (isDisabled(userId) || !answersArrive(userId)) return null;
  const candidates = db
    .select()
    .from(sentMessages)
    .where(
      and(
        unconfirmed(userId, openedAt, now),
        gt(sentMessages.dueAt, new Date(now.getTime() - MAX_LATE_MS)),
        caughtUp ? undefined : lt(lastTry, now.getTime() - WAIT_FOR_WORD_MS),
      ),
    )
    .orderBy(asc(sentMessages.sentAt))
    .limit(AT_ONCE)
    .all();
  return candidates.find((log) => mayRepeat(log, account, now)) ?? null;
}

/** Counted before it goes out, so that a crash can't make it one more. */
export function startRepeat(log: SentMessage, now = new Date()): void {
  db.update(sentMessages)
    .set({ repeats: (log.repeats ?? 0) + 1, repeatedAt: now })
    .where(eq(sentMessages.id, log.id))
    .run();
}

/**
 * It didn't go out after all, on a connection that is still there. The time is put
 * back, or it would wait for an answer that can't come. The count stays.
 */
export function endRepeat(log: SentMessage): void {
  db.update(sentMessages)
    .set({ repeatedAt: log.repeatedAt })
    .where(eq(sentMessages.id, log.id))
    .run();
}

/**
 * The others won't go out again, so they can't stay under Sent as if all was well.
 * They count as failed, with a reason that says we don't know. If WhatsApp does
 * confirm one later, recordDelivery() turns it back.
 *
 * Only once WhatsApp has answered for something newer. Until then it may be the
 * answers that don't reach us, not the messages.
 */
export function giveUpUnconfirmed(
  userId: string,
  account: string,
  openedAt: Date,
  now = new Date(),
): number {
  const answered = db
    .select({ sentAt: sentMessages.sentAt })
    .from(sentMessages)
    .where(
      and(
        eq(sentMessages.userId, userId),
        gt(sentMessages.sentAt, new Date(now.getTime() - LOOK_BACK_MS)),
        isNotNull(sentMessages.deliveryStatus),
      ),
    )
    .orderBy(desc(sentMessages.sentAt))
    .limit(1)
    .get();
  if (!answered) return 0;
  const lost = db
    .select()
    .from(sentMessages)
    .where(and(unconfirmed(userId, openedAt, now), lt(sentMessages.sentAt, answered.sentAt)))
    .limit(AT_ONCE)
    .all()
    .filter((log) => !mayRepeat(log, account, now));
  for (const log of lost) {
    sqlite.transaction(() => settleLog(log, UNCONFIRMED_ERROR)).immediate();
  }
  return lost.length;
}
