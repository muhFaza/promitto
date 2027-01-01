import type { ScheduledMessage, SentMessage } from '../../db/schema.js';
import { randomJitterMs } from '../../lib/jitter.js';
import { logger } from '../../lib/logger.js';
import { sessionManager } from '../wa-sessions/manager.js';
import {
  endRepeat,
  giveUpUnconfirmed,
  nextUnconfirmed,
  recordDelivery,
  startRepeat,
} from './delivery.js';
import * as service from './service.js';

const TICK_MS = 30_000;
// How long shutdown waits for sends that are under way. Has to leave room for
// closing the sockets inside main.ts's 30s, and a send may take longer than that.
const STOP_WAIT_MS = 15_000;
const WRITE_RETRY_MS = 5_000;

/** For /api/health, which anyone can read: nothing about anybody's messages. */
export type SchedulerStatus = {
  /** Start of the most recent tick. */
  lastStartedAt: number | null;
  /** End of the most recent tick that ran to completion. */
  lastCompletedAt: number | null;
};

/** For the log. */
export type SchedulerLoad = {
  /** Users whose messages are being sent right now. */
  sending: number;
  /** Messages whose time has come and that haven't gone out, held ones included. */
  overdue?: number;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a user should send next: a message that is due, or one to send again. */
type Next = { due: ScheduledMessage } | { again: SentMessage };

/**
 * Every connected user has a lane, and lanes run side by side: one message at a
 * time per user, with a pause before each, while a hung send, a backlog or a slow
 * link keeps nobody else waiting. There is no limit on lanes. Each belongs to a
 * WhatsApp connection that is open anyway, which weighs far more than the lane.
 *
 * A lane decides what to send at the last moment, after its pause. So an edit, a
 * cancel or a missed deadline counts right up to the send itself.
 */
class SchedulerPoller {
  private interval: NodeJS.Timeout | null = null;
  private stopped = false;
  private ticking = false;
  private lastStartedAt: number | null = null;
  private lastCompletedAt: number | null = null;
  private readonly lanes = new Set<string>();
  // Fields rather than constants so the test suite doesn't have to wait.
  private jitterMs = randomJitterMs;
  private stopWaitMs = STOP_WAIT_MS;
  private writeRetryMs = WRITE_RETRY_MS;

  start(): void {
    if (this.interval) return;
    this.stopped = false;

    try {
      const interrupted = service.closeInterrupted();
      if (interrupted > 0) {
        logger.warn({ interrupted }, 'sends were cut off by the end of the last process');
      }
    } catch (err) {
      // No reason not to start. Those messages are tried again all the same.
      logger.error({ err }, 'closing interrupted sends failed');
    }

    this.interval = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    // Held messages go out as soon as WhatsApp is back, not up to 30s later.
    sessionManager.onConnected((userId) => this.wake(userId));
    // Fire once immediately so near-due rows don't wait up to 30s on boot.
    void this.tick();
    logger.info({ intervalMs: TICK_MS }, 'scheduler poller started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    const deadline = Date.now() + this.stopWaitMs;
    while (this.lanes.size > 0 && Date.now() < deadline) {
      await sleep(100);
    }
    if (this.lanes.size > 0) {
      // Not lost: the try is in the log, and the next boot picks it up from there.
      logger.warn({ sending: this.lanes.size }, 'scheduler stopped with sends under way');
      return;
    }
    logger.info('scheduler poller stopped');
  }

  getStatus(): SchedulerStatus {
    return { lastStartedAt: this.lastStartedAt, lastCompletedAt: this.lastCompletedAt };
  }

  getLoad(): SchedulerLoad {
    const sending = this.lanes.size;
    try {
      return { sending, overdue: service.countOverdue() };
    } catch {
      // The rest of the telemetry line matters most when the database is in trouble.
      return { sending };
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    // Lanes first and every time. They skip what is too late by themselves, so they
    // don't have to wait for a large backlog to be worked off below.
    for (const userId of sessionManager.connectedUsers()) this.wake(userId);
    if (this.ticking) return;
    this.ticking = true;
    this.lastStartedAt = Date.now();
    try {
      sessionManager.storeAnswers();
      const missed = await service.expireOverdue(new Date(), () => this.stopped);
      if (missed > 0) {
        logger.warn({ missed }, 'scheduled messages too late to send, marked failed');
      }
      this.lastCompletedAt = Date.now();
    } catch (err) {
      logger.error({ err }, 'scheduler tick error');
    } finally {
      this.ticking = false;
    }
  }

  /** Start the user's lane, unless it is running. It ends when nothing is left. */
  private wake(userId: string): void {
    if (this.lanes.has(userId)) return;
    this.lanes.add(userId);
    void this.runLane(userId)
      .catch((err: unknown) => {
        // Our own bookkeeping failed, before anything was sent. The next tick
        // tries again.
        logger.error({ err, userId }, 'scheduler lane failed');
      })
      .finally(() => this.lanes.delete(userId));
  }

  private async runLane(userId: string): Promise<void> {
    const connection = sessionManager.liveConnection(userId);
    if (connection?.caughtUp) {
      const lost = giveUpUnconfirmed(userId, connection.account, connection.openedAt);
      if (lost > 0) logger.warn({ userId, lost }, 'messages never confirmed, marked failed');
    }
    while (this.nextFor(userId)) {
      await sleep(this.jitterMs());
      const next = this.nextFor(userId);
      if (!next) return;
      if ('due' in next) await this.send(next.due);
      else await this.sendAgain(next.again);
    }
  }

  private nextFor(userId: string): Next | null {
    const connection = this.stopped ? null : sessionManager.liveConnection(userId);
    if (!connection) return null;
    const { account, openedAt, caughtUp } = connection;
    const due = service.nextDue(userId, caughtUp);
    if (due) return { due };
    const again = nextUnconfirmed(userId, account, openedAt, caughtUp);
    return again && { again };
  }

  private async send(row: ScheduledMessage): Promise<void> {
    const { userId, id } = row;
    const attempt = service.startAttempt(row, sessionManager.liveConnection(userId)!.account);
    if (!attempt) return;
    const { error } = await sessionManager.sendText(
      userId,
      attempt.recipientJid,
      attempt.messageTextSnapshot,
      attempt.waMessageId!,
    );
    if (error) logger.warn({ id, userId, error, tries: row.retryCount + 1 }, 'send failed');
    else logger.info({ id, userId }, 'scheduled message sent');

    // The try is over, and the log still says it was interrupted. Nothing else of
    // this user may go out until that is put right, or it would be tried again.
    for (;;) {
      try {
        // A rejection is WhatsApp's own answer, and normally stored by now.
        const answered =
          error === service.WA_REJECTED_ERROR &&
          recordDelivery(userId, attempt.waMessageId!, 'rejected');
        if (!answered) service.finishAttempt(attempt, error);
        return;
      } catch (err) {
        logger.error({ err, id, userId, error }, 'a send is over but recording it failed');
        if (this.stopped) return;
        await sleep(this.writeRetryMs);
      }
    }
  }

  private async sendAgain(log: SentMessage): Promise<void> {
    startRepeat(log);
    const { userId, waMessageId } = log;
    const { error } = await sessionManager.sendText(
      userId,
      log.recipientJid,
      log.messageTextSnapshot,
      waMessageId!,
    );
    // Otherwise there is nothing to record. It stays in Sent as not confirmed until
    // WhatsApp answers, or until this connection is gone as well.
    if (error && sessionManager.isConnected(userId)) endRepeat(log);
    logger.warn({ userId, waMessageId, error }, 'sent an unconfirmed message again');
  }
}

export const schedulerPoller = new SchedulerPoller();
