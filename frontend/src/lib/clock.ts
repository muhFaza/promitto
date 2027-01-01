/**
 * The time every "Tomorrow" and countdown on screen goes by.
 *
 * Every 30s, because the finest thing shown is minutes. Also as soon as the app
 * comes back to the front: a phone doesn't run timers while it sleeps, and the
 * first thing seen in the morning would otherwise be last night's "Tomorrow".
 */
const EVERY_MS = 30_000;

let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function refresh(): number {
  now = Date.now();
  listeners.forEach((tell) => tell());
  return now;
}

const onVisible = () => {
  if (document.visibilityState === 'visible') refresh();
};

export const clock = {
  /** Look at the real time again, now. */
  refresh,

  read(): number {
    // Nothing kept it going since the last page that showed a time.
    if (listeners.size === 0 && Date.now() - now > 1_000) now = Date.now();
    return now;
  },

  subscribe(tell: () => void): () => void {
    if (listeners.size === 0) {
      timer = setInterval(refresh, EVERY_MS);
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('pageshow', refresh);
      window.addEventListener('focus', refresh);
    }
    listeners.add(tell);
    return () => {
      listeners.delete(tell);
      if (listeners.size > 0) return;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
    };
  },
};
