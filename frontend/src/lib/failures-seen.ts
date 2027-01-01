// Which failed sends this user has already been told about, per device.
const keyFor = (userId: string) => `promitto:failures-seen:${userId}`;

// Without a stored time (new phone, first visit) only recent ones are news;
// failures are kept for up to 180 days.
const FIRST_VISIT_MS = 7 * 24 * 60 * 60_000;

export function readFailuresSeen(userId: string): number {
  try {
    const n = Number(localStorage.getItem(keyFor(userId)));
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
    /* treated as a first visit */
  }
  return Date.now() - FIRST_VISIT_MS;
}

const settledKeyFor = (userId: string) => `promitto:failures-settled:${userId}`;

/** Failed sends that were scheduled again, by id. */
export function readSettled(userId: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(settledKeyFor(userId)) ?? '[]');
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function markSettled(userId: string, id: string): void {
  try {
    // Older ones have long dropped behind the "seen" time.
    const ids = [...readSettled(userId), id].slice(-50);
    localStorage.setItem(settledKeyFor(userId), JSON.stringify(ids));
  } catch {
    /* it will be shown again */
  }
}

/** At logout. */
export function forgetFailures(userId: string): void {
  try {
    localStorage.removeItem(keyFor(userId));
    localStorage.removeItem(settledKeyFor(userId));
  } catch {
    /* there was nothing to forget */
  }
}

export function saveFailuresSeen(userId: string, at: number): void {
  try {
    localStorage.setItem(keyFor(userId), String(at));
  } catch {
    /* it will be shown again */
  }
}
