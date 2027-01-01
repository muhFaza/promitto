/**
 * The code that links WhatsApp, as the page keeps and shows it: it goes away as
 * soon as it is no use, and its countdown doesn't trust the phone's clock.
 *
 *   docker compose exec frontend npx tsx scripts/test-link-code.ts
 */
import assert from 'node:assert/strict';
import { check, fakeStorage, finish, setGlobal, settle } from './check';

setGlobal('localStorage', fakeStorage());
setGlobal('window', new EventTarget());
setGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' }));
setGlobal('navigator', { onLine: true, userAgent: '' });

let source: { onmessage?: (e: { data: string }) => void; close: () => void };
setGlobal(
  'EventSource',
  class {
    constructor() {
      source = this as never;
    }
    close() {}
  },
);

let answer: { status: number; body: unknown };
let asked: { url: string; body: unknown } | null = null;
setGlobal('fetch', async (url: string, init: RequestInit) => {
  asked = { url, body: init.body ? JSON.parse(init.body as string) : null };
  return new Response(JSON.stringify(answer.body), { status: answer.status });
});

const { useWaStore } = await import('../src/stores/wa');
const link = await import('../src/lib/link-code');
const wa = () => useWaStore.getState();

const CODE = { code: 'ABCD1234', phone: '+6281234567890', expiresInMs: 160_000 };
const event = (e: unknown) => source.onmessage!({ data: JSON.stringify(e) });
const status = (value: string) => event({ type: 'status', value, jid: null, error: null });
const snapshot = (over: object) => ({
  status: 200,
  body: { status: 'qr_pending', jid: null, lastError: null, code: null, ...over },
});

function start() {
  wa().reset();
  wa().subscribe();
}

await check('asking for a code sends the number as typed and shows the answer', async () => {
  start();
  answer = snapshot({ code: CODE });
  await wa().linkWithCode('0812 3456 7890');
  assert.deepEqual(asked, { url: '/api/wa/link-code', body: { phone: '0812 3456 7890' } });
  assert.equal(wa().linkCode?.code, 'ABCD1234');
});

await check('the time left counts from now, whatever the clock says', async () => {
  start();
  const { now } = Date;
  try {
    // A phone that is a day off.
    Date.now = () => now() + 86_400_000;
    status('qr_pending');
    event({ type: 'code', value: CODE });
    const left = wa().linkCode!.until - Date.now();
    assert.ok(left > 159_000 && left <= 160_000, String(left));
  } finally {
    Date.now = now;
  }
});

await check('a reloaded page gets its code back, from the stream or the status', async () => {
  start();
  status('qr_pending');
  event({ type: 'code', value: { ...CODE, expiresInMs: 30_000 } });
  assert.equal(wa().linkCode?.code, 'ABCD1234');
  start();
  answer = snapshot({ code: CODE });
  await wa().fetchStatus();
  assert.equal(wa().linkCode?.code, 'ABCD1234');
});

await check('the code goes as soon as it is no use', async () => {
  const ends: Array<[string, () => void | Promise<void>]> = [
    ['the server says so', () => event({ type: 'code', value: null })],
    ['confirmed on the phone', () => status('connecting')],
    ['linked', () => status('connected')],
    ['ran out', () => status('disconnected')],
    [
      'cancelled',
      () => {
        answer = snapshot({ status: 'disconnected' });
        return wa().disconnect();
      },
    ],
    [
      'the stream was away and the status is newer',
      () => {
        answer = snapshot({ status: 'connected', jid: '+6281234567890' });
        return wa().fetchStatus();
      },
    ],
    ['signed out', () => wa().reset()],
  ];
  for (const [why, end] of ends) {
    start();
    status('qr_pending');
    event({ type: 'code', value: CODE });
    assert.ok(wa().linkCode, why);
    await end();
    await settle();
    assert.equal(wa().linkCode, null, why);
  }
});

await check('a refused new code leaves the one on screen', async () => {
  start();
  status('qr_pending');
  event({ type: 'code', value: CODE });
  answer = { status: 429, body: { error: { code: 'rate_limited', message: 'wait' } } };
  await assert.rejects(wa().linkWithCode('0812'), { message: 'wait' });
  assert.equal(wa().linkCode?.code, 'ABCD1234');
});

await check('how it is written, and read out', () => {
  assert.equal(link.spellCode('ABCD1234'), 'A, B, C, D, 1, 2, 3, 4');
  assert.deepEqual([160, 125, 60, 9, 0].map(link.clock), ['2:40', '2:05', '1:00', '0:09', '0:00']);
  assert.equal(link.spacedPhone('+6281234567890'), '+62 812-3456-7890');
  assert.equal(link.spacedPhone('+628123456789'), '+62 812-3456-789');
  assert.equal(link.spacedPhone('+14155552671'), '+14155552671');
});

await check('a phone gets the code first, anything else the QR code', () => {
  const agents: Array<[boolean, 'android' | 'iphone', string]> = [
    [true, 'iphone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Version/26.1 Mobile/15E148 Safari/604.1'],
    [true, 'android', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/143.0.0.0 Mobile Safari/537.36'],
    [false, 'android', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/143.0.0.0 Safari/537.36'],
    [false, 'iphone', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0 Safari/537.36'],
    [false, 'android', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0.0.0 Safari/537.36'],
  ];
  for (const [phone, kind, agent] of agents) {
    assert.equal(link.isPhone(agent), phone, agent);
    assert.equal(link.phoneKind(agent), kind, agent);
  }
});

finish();
