/**
 * What the stores need of a browser, with every request answered by the test.
 * Import this before anything from src/, which looks for it while loading.
 */
import assert from 'node:assert/strict';
import { fakeStorage, setGlobal } from './check';

export const storage = fakeStorage();
export const page = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });
export const reloads = { count: 0 };
setGlobal('localStorage', storage);
setGlobal(
  'window',
  Object.assign(new EventTarget(), { location: { reload: () => (reloads.count += 1) } }),
);
setGlobal('document', page);
setGlobal('navigator', { onLine: true });

// Node's keeps the process running. A check that waits for something that never
// comes has to end the suite, see check.ts.
const NodeChannel = globalThis.BroadcastChannel as unknown as new (name: string) => EventTarget & {
  unref: () => void;
};
setGlobal(
  'BroadcastChannel',
  class extends NodeChannel {
    constructor(name: string) {
      super(name);
      setTimeout(() => this.unref(), 0);
    }
  },
);

/** The cookie that belongs to a session. Shared by all tabs. */
export const useSession = (token: string | null) => {
  page.cookie = token === null ? '' : `promitto_csrf=${token}`;
};

// Every request waits here until a check answers it.
export type Waiting = {
  url: string;
  method: string;
  token: string | undefined;
  body: { id: string; recipientJid: string; messageText: string };
  reply: (status: number, body?: unknown) => void;
  fail: () => void;
};
export const waiting: Waiting[] = [];
setGlobal(
  'fetch',
  (url: string, init: RequestInit) =>
    new Promise((resolve, reject) => {
      waiting.push({
        url,
        method: init.method ?? 'GET',
        token: (init.headers as Record<string, string>)['X-CSRF-Token'],
        body: init.body ? JSON.parse(init.body as string) : undefined,
        reply: (status, body) =>
          resolve(new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status })),
        fail: () => reject(new TypeError('Failed to fetch')),
      });
    }),
);

export function next(url: string, method?: string): Waiting {
  const i = waiting.findIndex((w) => w.url.startsWith(url) && (!method || w.method === method));
  assert.ok(i >= 0, `no request to ${url}, only: ${waiting.map((w) => w.url).join(', ')}`);
  return waiting.splice(i, 1)[0]!;
}
