// Typed wrapper around EventSource, used for the WhatsApp QR + status stream.

// EventSource only retries by itself when a connection drops. Any answer other
// than 200 closes it for good, and that is what the proxy gives for the ~13s a
// deploy takes, so those are retried here.
//
// After GIVE_UP_MS without a connection it stops and says so, because the status
// on screen is then old. The limit is sized against a deploy, not a network
// blip: shorter than one, and every open tab would read "old" on each push.
// hooks/useCatchUp.ts opens a new stream once Promitto answers again.
const GIVE_UP_MS = 30_000;
const RETRY_MS = [2_000, 4_000, 8_000];

// Phones cut connections of apps in the background, and not always with an
// error. After this long out of sight, the stream is assumed dead.
const ASLEEP_MS = 30_000;

export type SseErrorInfo = {
  /** False once the wrapper has given up; the stream is closed for good. */
  willRetry: boolean;
};

export type SseHandlers<T = unknown> = {
  onMessage?: (data: T) => void;
  onError?: (err: unknown, info: SseErrorInfo) => void;
  onOpen?: () => void;
};

export function subscribeSse<T = unknown>(
  path: string,
  handlers: SseHandlers<T>,
): () => void {
  const url = path.startsWith('/') ? path : `/${path}`;
  let source: EventSource | null = null;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // Runs for as long as there is no connection.
  let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
  let hiddenAt: number | null = null;

  function stop() {
    source?.close();
    source = null;
    clearTimeout(retryTimer);
    clearTimeout(giveUpTimer);
    window.removeEventListener('online', restart);
    document.removeEventListener('visibilitychange', onVisibility);
  }

  function startGiveUpTimer() {
    giveUpTimer ??= setTimeout(() => {
      stop();
      handlers.onError?.(new Error('Event stream lost'), { willRetry: false });
    }, GIVE_UP_MS);
  }

  function connected() {
    retries = 0;
    clearTimeout(giveUpTimer);
    giveUpTimer = undefined;
  }

  function open() {
    clearTimeout(retryTimer);
    source?.close();
    const es = new EventSource(url, { withCredentials: true });
    source = es;
    // From the start, so a connection that hangs counts too.
    startGiveUpTimer();

    es.onopen = () => {
      if (es !== source) return;
      connected();
      handlers.onOpen?.();
    };

    es.onmessage = (ev) => {
      // Closed already: the event belongs to a stream nobody follows any more.
      if (es !== source) return;
      try {
        handlers.onMessage?.(JSON.parse(ev.data) as T);
      } catch (err) {
        // A malformed frame is a payload bug; the connection is still healthy.
        handlers.onError?.(err, { willRetry: true });
      }
    };

    es.onerror = (err) => {
      if (es !== source) return;
      startGiveUpTimer();
      if (es.readyState === EventSource.CLOSED) {
        retryTimer = setTimeout(open, RETRY_MS[Math.min(retries, RETRY_MS.length - 1)]);
        retries += 1;
      }
      handlers.onError?.(err, { willRetry: true });
    };
  }

  /** A fresh stream with a full 30s. The server starts it with the current status. */
  function restart() {
    connected();
    open();
  }

  function onVisibility() {
    if (document.visibilityState !== 'visible') {
      hiddenAt = Date.now();
      return;
    }
    const asleep = hiddenAt !== null && Date.now() - hiddenAt > ASLEEP_MS;
    hiddenAt = null;
    if (asleep || giveUpTimer !== undefined) restart();
  }

  window.addEventListener('online', restart);
  document.addEventListener('visibilitychange', onVisibility);
  open();

  return stop;
}
