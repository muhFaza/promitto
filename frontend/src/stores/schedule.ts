import { create } from 'zustand';
import * as schedulerApi from '../api/scheduler';
import { markSettled, readFailuresSeen, readSettled } from '../lib/failures-seen';
import type { ScheduledMessage, SentMessage } from '../lib/types';
import { useComposeStore } from './compose';

const NEXT_UP = 3;

export const ARRIVED_AFTER_ALL =
  'WhatsApp has now confirmed the first message. It was sent. If you press Schedule, they get it twice.';

type ScheduleState = {
  nextUp: ScheduledMessage[];
  /** How many one-off messages are waiting to go out. */
  pending: number;
  /** Failed sends this user hasn't dealt with or dismissed. */
  failures: SentMessage[];
  /** True once the first load finished, even if it failed. */
  loaded: boolean;
  load: (userId: string) => Promise<void>;
  /** That failed send was scheduled again, so it needs nothing any more. */
  settleFailure: (userId: string, id: string) => void;
  clearFailures: () => void;
  reset: () => void;
};

// Only the newest load may write, and none that started before a reset.
let seq = 0;

/** What the home screen shows around the form. Kept here so coming back is instant. */
export const useScheduleStore = create<ScheduleState>()((set, get) => ({
  nextUp: [],
  pending: 0,
  failures: [],
  loaded: false,

  async load(userId) {
    const mine = ++seq;
    // These are extras next to the form, so a failed load stays quiet and keeps
    // what was there.
    const [once, recurring, failed] = await Promise.all(
      (['upcoming', 'recurring', 'failed'] as const).map((s) =>
        schedulerApi.list(s).catch(() => null),
      ),
    );
    if (mine !== seq) return;
    const patch: Partial<ScheduleState> = { loaded: true };
    if (once?.kind === 'scheduled' && recurring?.kind === 'scheduled') {
      patch.nextUp = [...once.items, ...recurring.items]
        .sort((a, b) => a.nextRunAt - b.nextRunAt)
        .slice(0, NEXT_UP);
      patch.pending = once.counts.upcoming;
    }
    if (failed?.kind === 'sent') {
      const seen = readFailuresSeen(userId);
      const settled = new Set(readSettled(userId));
      patch.failures = failed.items.filter((f) => f.sentAt > seen && !settled.has(f.id));
      // WhatsApp can confirm a message long after we gave up on it. The one being
      // written again is then no longer needed.
      const { resendOf, setNote } = useComposeStore.getState();
      const confirmed = (f: SentMessage) =>
        f.id === resendOf && !failed.hasMore && !failed.items.some((x) => x.id === f.id);
      if (get().failures.some(confirmed)) setNote(ARRIVED_AFTER_ALL);
    }
    set(patch);
  },

  settleFailure(userId, id) {
    markSettled(userId, id);
    set((s) => ({ failures: s.failures.filter((f) => f.id !== id) }));
  },

  clearFailures: () => set({ failures: [] }),

  reset() {
    seq += 1;
    set({ nextUp: [], pending: 0, failures: [], loaded: false });
  },
}));
