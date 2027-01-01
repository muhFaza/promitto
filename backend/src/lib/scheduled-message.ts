import type { ScheduledMessage, SentMessage } from '../db/schema.js';
import { phoneFromJid } from './jid.js';

export type ScheduledMessagePublic = {
  id: string;
  recipientJid: string;
  recipientNameSnapshot: string;
  messageText: string;
  scheduleType: 'once' | 'recurring';
  cronExpression: string | null;
  timezone: string;
  nextRunAt: number;
  lastRunAt: number | null;
  lastStatus: 'sent' | 'failed' | null;
  lastError: string | null;
  retryCount: number;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
};

export function serializeScheduled(m: ScheduledMessage): ScheduledMessagePublic {
  return {
    id: m.id,
    recipientJid: m.recipientJid,
    recipientNameSnapshot: m.recipientNameSnapshot,
    messageText: m.messageText,
    scheduleType: m.scheduleType,
    cronExpression: m.cronExpression,
    timezone: m.timezone,
    nextRunAt: m.nextRunAt.getTime(),
    lastRunAt: m.lastRunAt ? m.lastRunAt.getTime() : null,
    lastStatus: m.lastStatus,
    lastError: m.lastError,
    retryCount: m.retryCount,
    isActive: m.isActive,
    createdAt: m.createdAt.getTime(),
    updatedAt: m.updatedAt.getTime(),
  };
}

/** One line of the sent or failed list: a log row plus what the list adds to it. */
export type SentEntry = SentMessage & {
  // Contact name now, else the name saved with the schedule. Null when all we
  // have is the number.
  recipientName: string | null;
  attempts: number;
  // It counts as failed, but may have arrived all the same.
  inDoubt: boolean;
};

export type SentMessagePublic = {
  id: string;
  scheduledMessageId: string;
  recipientJid: string;
  recipientName: string;
  messageTextSnapshot: string;
  status: 'sent' | 'failed';
  error: string | null;
  sentAt: number;
  attempts: number;
  // It counts as failed, but may have arrived all the same.
  mayHaveSent: boolean;
  // What WhatsApp said about it. `waiting`: no answer yet, which is not a
  // failure. Null: it failed before that, or is older than this record.
  delivery: 'waiting' | 'accepted' | 'delivered' | 'rejected' | null;
  deliveryAt: number | null;
};

export function serializeSent(m: SentEntry): SentMessagePublic {
  return {
    id: m.id,
    scheduledMessageId: m.scheduledMessageId,
    recipientJid: m.recipientJid,
    recipientName: m.recipientName ?? phoneFromJid(m.recipientJid) ?? m.recipientJid,
    messageTextSnapshot: m.messageTextSnapshot,
    status: m.status,
    error: m.error,
    sentAt: m.sentAt.getTime(),
    attempts: m.attempts,
    mayHaveSent: m.inDoubt,
    delivery: m.deliveryStatus ?? (m.status === 'sent' && m.waMessageId ? 'waiting' : null),
    deliveryAt: m.deliveryAt ? m.deliveryAt.getTime() : null,
  };
}
