import type { ScheduledMessage, SentMessage } from '../lib/types';
import { apiRequest } from './client';

export type TabStatus = 'upcoming' | 'recurring' | 'history' | 'failed';

export type NewMessage = {
  recipientJid: string;
  messageText: string;
  timezone: string;
} & (
  | { scheduleType: 'once'; nextRunAt: number }
  | { scheduleType: 'recurring'; cronExpression: string }
);

/** With the same id again it is only scheduled once. */
export function create(input: NewMessage & { id: string }) {
  return apiRequest<ScheduledMessage>('/api/scheduler', {
    method: 'POST',
    body: input,
  });
}

/** Active schedules of each kind, sent with every list. */
export type ScheduleCounts = { upcoming: number; recurring: number };

/** The longest search the server takes. */
export const MAX_SEARCH = 60;

/** `q` applies to history and failed only. */
export function list(
  status: TabStatus,
  params: { q?: string; cursor?: string; limit?: number } = {},
) {
  const qs = new URLSearchParams({ status });
  if (params.q) qs.set('q', params.q);
  if (params.cursor) qs.set('cursor', params.cursor);
  if (params.limit) qs.set('limit', String(params.limit));
  return apiRequest<
    { counts: ScheduleCounts; hasMore: boolean; nextCursor: string | null } & (
      | {
          items: ScheduledMessage[];
          kind: 'scheduled';
          /** With the first page of `recurring`: repeating messages that were cancelled. */
          stopped?: ScheduledMessage[];
        }
      | { items: SentMessage[]; kind: 'sent' }
    )
  >(`/api/scheduler?${qs.toString()}`);
}

/** `mayHaveSent`: it was already on its way, and that can't be called back. */
export function cancel(id: string) {
  return apiRequest<{ canUndo: boolean; mayHaveSent: boolean }>(`/api/scheduler/${id}`, {
    method: 'DELETE',
  });
}

export function undoCancel(id: string) {
  return apiRequest<ScheduledMessage>(`/api/scheduler/${id}/undo-cancel`, { method: 'POST' });
}

/** Start a cancelled repeating message again, from its next time. */
export function resume(id: string) {
  return apiRequest<ScheduledMessage>(`/api/scheduler/stopped/${id}/resume`, { method: 'POST' });
}

/** Delete a cancelled repeating message for good. */
export function deleteStopped(id: string) {
  return apiRequest<void>(`/api/scheduler/stopped/${id}`, { method: 'DELETE' });
}

/** One message, whatever became of it. */
export function get(id: string) {
  return apiRequest<ScheduledMessage>(`/api/scheduler/${id}`);
}

type Editable = Partial<Pick<ScheduledMessage, 'messageText' | 'nextRunAt' | 'cronExpression'>>;

/** `was`: what the changed fields were. Refused as `changed_elsewhere` if that is outdated. */
export function update(id: string, input: Editable & { was: Editable }) {
  return apiRequest<ScheduledMessage & { mayHaveSent: boolean }>(`/api/scheduler/${id}`, {
    method: 'PATCH',
    body: input,
  });
}

export function preview(cronExpression: string, timezone: string, count = 5) {
  return apiRequest<{ runs: number[] }>('/api/scheduler/preview', {
    method: 'POST',
    body: { cronExpression, timezone, count },
  });
}
