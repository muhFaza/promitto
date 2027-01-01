import { useEffect } from 'react';
import { settleAttempt } from '../lib/submit';
import { useAuthStore } from '../stores/auth';
import { useComposeStore } from '../stores/compose';
import { useContactsStore } from '../stores/contacts';
import { useScheduleStore } from '../stores/schedule';
import { useWaStore } from '../stores/wa';

const RETRY_MS = 15_000;

/**
 * Bring the app up to date after it was cut off, without anyone pressing
 * anything. Runs once, from the layout every signed-in page shares.
 */
export function useCatchUp(): void {
  const userId = useAuthStore((s) => s.user?.id);
  const stale = useWaStore((s) => s.streamStale);

  // The event stream stops after about 30s without a connection. Ask for the
  // status first: only an answer proves it is worth opening again, and if the
  // session has ended meanwhile, that request is what signs the user out.
  useEffect(() => {
    if (!stale) return;
    let gone = false;
    let asking = false;
    async function retry() {
      if (asking || document.visibilityState !== 'visible') return;
      asking = true;
      try {
        await useWaStore.getState().fetchStatus();
        // Not after a logout: that would open the next user's stream too early.
        if (!gone) useWaStore.getState().subscribe();
      } catch {
        /* next round */
      } finally {
        asking = false;
      }
    }
    void retry();
    const id = setInterval(() => void retry(), RETRY_MS);
    const now = () => void retry();
    window.addEventListener('online', now);
    document.addEventListener('visibilitychange', now);
    return () => {
      gone = true;
      clearInterval(id);
      window.removeEventListener('online', now);
      document.removeEventListener('visibilitychange', now);
    };
  }, [stale]);

  // A submitted message without an answer. Also on other pages: they may have left
  // the form because of it.
  const restoreDraft = useComposeStore((s) => s.restore);
  const unsure = useComposeStore((s) => (s.attempt && !s.sending ? s.attempt.id : null));
  useEffect(() => {
    if (userId) restoreDraft(userId);
  }, [userId, restoreDraft]);
  useEffect(() => {
    if (!unsure) return;
    let known = false;
    let asking = false;
    async function ask() {
      if (asking || document.visibilityState !== 'visible') return;
      asking = true;
      known = await settleAttempt();
      asking = false;
    }
    void ask();
    // Until there is an answer. After that only when something may be different.
    const id = setInterval(() => {
      if (!known) void ask();
    }, RETRY_MS);
    const now = () => void ask();
    window.addEventListener('online', now);
    document.addEventListener('visibilitychange', now);
    return () => {
      clearInterval(id);
      window.removeEventListener('online', now);
      document.removeEventListener('visibilitychange', now);
    };
  }, [unsure]);

  // Whatever failed to load while offline.
  useEffect(() => {
    if (!userId) return;
    const reload = () => {
      void useScheduleStore.getState().load(userId);
      void useContactsStore.getState().load();
    };
    window.addEventListener('online', reload);
    return () => window.removeEventListener('online', reload);
  }, [userId]);
}
