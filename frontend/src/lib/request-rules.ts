/** How long apiRequest waits, and what it says when no proper answer comes. */

// A phone on a weak signal can need several seconds just to connect, so these
// only catch requests that are never going to finish.
const READ_MS = 20_000;
const WRITE_MS = 30_000;
const SLOW_MS = 60_000;
// Quick on the server, and until it answers nothing on screen changes.
const LOGOUT_MS = 10_000;

// These really do take long on the server: connecting to WhatsApp waits up to
// 15s for an answer, passwords are checked two at a time and queue, and deleting
// an account logs out of WhatsApp first.
const SLOW_WRITES = [
  /^\/api\/wa\//,
  /^\/api\/auth\/login$/,
  /^\/api\/invite\//,
  /^\/api\/settings\/(password|purge-data|account)$/,
  /^\/api\/users(\/|$)/,
];

// Writes that leave nothing to go and check on.
const NOTHING_TO_CHECK = /^\/api\/(auth\/|scheduler\/preview$)/;

export function timeLimit(method: string, path: string): number {
  if (method === 'GET') return READ_MS;
  if (path === '/api/auth/logout') return LOGOUT_MS;
  return SLOW_WRITES.some((re) => re.test(path)) ? SLOW_MS : WRITE_MS;
}

/**
 * - `network`: the request failed outright.
 * - `timeout`: no answer in time. A write may still have gone through.
 * - `unavailable`: something answered, but not Promitto. The proxy does this
 *   for the seconds a deploy takes.
 */
export type NoAnswer = 'network' | 'timeout' | 'unavailable';

export function noAnswerMessage(
  why: NoAnswer,
  method: string,
  path: string,
  online: boolean,
): string {
  if (why === 'unavailable') {
    return "Promitto isn't answering right now. It may be restarting. Try again in a few seconds.";
  }
  if (why === 'timeout' && method !== 'GET' && !NOTHING_TO_CHECK.test(path)) {
    // A new message carries an id, so the server recognises a repeat of it.
    return method === 'POST' && path === '/api/scheduler'
      ? "Promitto didn't answer. This may be scheduled already. You can try again. It won't be scheduled twice."
      : "Promitto didn't answer. It may have worked. Check first, before you try again.";
  }
  if (!online) return "You're offline. Try again when you're back online.";
  return why === 'timeout'
    ? 'Promitto is taking too long to answer. Check your connection and try again.'
    : "Can't reach Promitto. Check your connection and try again.";
}
