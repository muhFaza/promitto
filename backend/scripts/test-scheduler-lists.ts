/**
 * Checks what the Schedule page is built on: the Sent and Failed lists (names,
 * folding of retries, search, paging), cancelled repeating messages (resume,
 * delete), undoing a cancel, and who may touch what. Usage:
 *   tsx scripts/test-scheduler-lists.ts
 *
 * Runs against a throwaway SQLite file. The endpoint checks go through the real
 * app over HTTP, signed in as two different users. Exits non-zero on the first
 * failure; the temp DB is removed either way.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

// Must be set before anything that reads its environment at import time.
const dbPath = `./data/test-scheduler-lists-${process.pid}.db`;
process.env.DATABASE_PATH = dbPath;
process.env.SESSION_SECRET ||= 'test-scheduler-lists-session-secret-0000';
process.env.LOG_LEVEL = 'silent';

const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { eq } = await import('drizzle-orm');
const { db, sqlite } = await import('../src/db/client.js');
const schema = await import('../src/db/schema.js');
const { scheduledMessages, sentMessages, contacts, users } = schema;
const service = await import('../src/modules/scheduler/service.js');
const history = await import('../src/modules/scheduler/history.js');
const stopped = await import('../src/modules/scheduler/stopped.js');
const { recordDelivery } = await import('../src/modules/scheduler/delivery.js');
const contactsService = await import('../src/modules/contacts/service.js');
const auth = await import('../src/modules/auth/service.js');
const { serializeSent } = await import('../src/lib/scheduled-message.js');
const { signSessionId } = await import('../src/lib/cookie-signer.js');
const { computeCsrfToken } = await import('../src/lib/csrf.js');
const { createApp } = await import('../src/server.js');

type Scheduled = typeof scheduledMessages.$inferSelect;
type Sent = typeof sentMessages.$inferSelect;

migrate(db, { migrationsFolder: './drizzle' });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** When the logged sends in most tests happened. */
const T0 = Date.now() - 20 * DAY;

const JID = '628111222333@s.whatsapp.net';
const DAILY = '0 9 * * *';
const HOURLY = '0 * * * *';
const EVERY_5_MIN = '*/5 * * * *';

// ---- fixtures ----

function addUser(): string {
  const id = randomUUID();
  db.insert(users)
    .values({ id, email: `${id}@example.test`, passwordHash: 'x', timezone: 'Asia/Jakarta' })
    .run();
  return id;
}

const me = addUser();
const other = addUser();

function addContact(userId: string, displayName: string, jid = JID): void {
  contactsService.insertManual({
    userId,
    jid,
    displayName,
    phone: `+${jid.split('@')[0]}`,
    verifiedOnWhatsapp: true,
  });
}

/** A schedule that is no longer active, unless told otherwise. */
function addSchedule(
  userId: string,
  { cron, ...columns }: { cron?: string } & Partial<Scheduled> = {},
): string {
  const id = randomUUID();
  db.insert(scheduledMessages)
    .values({
      id,
      userId,
      recipientJid: JID,
      recipientNameSnapshot: 'Snapshot name',
      messageText: 'hi',
      scheduleType: cron ? 'recurring' : 'once',
      cronExpression: cron ?? null,
      timezone: 'Asia/Jakarta',
      nextRunAt: new Date(Date.now() + HOUR),
      isActive: false,
      ...columns,
    })
    .run();
  return id;
}

function addLog(
  userId: string,
  scheduledMessageId: string,
  at: number,
  status: 'sent' | 'failed',
  columns: Partial<Sent> = {},
): string {
  const id = randomUUID();
  db.insert(sentMessages)
    .values({
      id,
      scheduledMessageId,
      userId,
      recipientJid: JID,
      messageTextSnapshot: 'hi',
      status,
      error: status === 'failed' ? 'boom' : null,
      sentAt: new Date(at),
      ...columns,
    })
    .run();
  return id;
}

/** The three tries of one send, spaced like the poller's. Returns the last id. */
function addThreeFailures(
  userId: string,
  scheduledMessageId: string,
  at: number,
  columns: Partial<Sent> = {},
): string {
  addLog(userId, scheduledMessageId, at, 'failed', columns);
  addLog(userId, scheduledMessageId, at + 40_000, 'failed', columns);
  return addLog(userId, scheduledMessageId, at + 3 * MINUTE, 'failed', columns);
}

/** What recordDelivery() does to a log row when WhatsApp turns the message down later. */
function reject(logId: string): void {
  db.update(sentMessages)
    .set({
      status: 'failed',
      error: service.WA_REJECTED_ERROR,
      deliveryStatus: 'rejected',
      deliveryAt: new Date(),
    })
    .where(eq(sentMessages.id, logId))
    .run();
}

const row = (id: string): Scheduled | undefined =>
  db.select().from(scheduledMessages).where(eq(scheduledMessages.id, id)).get();
const allSchedules = (): Scheduled[] =>
  db.select().from(scheduledMessages).orderBy(scheduledMessages.id).all();
const logOf = (id: string): Sent[] =>
  db.select().from(sentMessages).where(eq(sentMessages.scheduledMessageId, id)).all();

const listFailed = (userId: string, input: { q?: string } = {}) =>
  history.listFailed(userId, input).items.map(serializeSent);
const listSent = (userId: string, input: { q?: string } = {}) =>
  history.listHistory(userId, input).items.map(serializeSent);

/** Start a try at every message of mine that is due, as the poller does. */
function startSending(): Sent[] {
  const started: Sent[] = [];
  for (let next; (next = service.nextDue(me, true)) && !next.pickedAt; ) {
    const attempt = service.startAttempt(next, '+628');
    if (attempt) started.push(attempt);
  }
  return started;
}

/** An active row that came due a moment ago. */
const addDue = (columns: { cron?: string } & Partial<Scheduled> = {}): string =>
  addSchedule(me, { isActive: true, nextRunAt: new Date(Date.now() - 1000), ...columns });

const set = (id: string, columns: Partial<Scheduled>) =>
  db.update(scheduledMessages).set(columns).where(eq(scheduledMessages.id, id)).run();

const conflict = { code: 'conflict', status: 409 };
const notFound = { code: 'not_found', status: 404 };

// ---- HTTP ----

let baseUrl = '';

async function call(
  userId: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const session = auth.createSession({ userId });
  const res = await fetch(`${baseUrl}/api/scheduler${path}`, {
    method,
    headers: {
      Cookie: `promitto_sid=${signSessionId(session.id)}`,
      'X-CSRF-Token': computeCsrfToken(session.id),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// ---- tests ----

const tests: Array<[name: string, fn: () => void | Promise<void>]> = [];
/** Every test starts with two users and nothing else. */
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

function clear(): void {
  db.delete(sentMessages).run();
  db.delete(scheduledMessages).run();
  db.delete(contacts).run();
}

// Names and tenancy

test('two users with the same recipient never see each other', () => {
  addContact(me, 'Mine');
  addContact(other, 'Theirs');
  addLog(me, addSchedule(me), T0, 'sent');
  const theirs = addSchedule(other);
  addLog(other, theirs, T0, 'sent');
  addLog(other, theirs, T0 + 1, 'failed');

  assert.deepEqual(listSent(me).map((x) => x.recipientName), ['Mine']);
  assert.deepEqual(listSent(other).map((x) => x.recipientName), ['Theirs']);
  assert.equal(listFailed(me).length, 0);
  assert.equal(listSent(me, { q: 'Theirs' }).length, 0);

  // A log row of mine that points at their schedule must not show their snapshot.
  addLog(me, theirs, T0 + 5, 'sent', { recipientJid: '629@s.whatsapp.net' });
  assert.equal(listSent(me)[0]!.recipientName, '+629');
});

test('the name falls back to the snapshot, then to the phone', () => {
  addLog(me, addSchedule(me), T0, 'sent');
  assert.equal(listSent(me)[0]!.recipientName, 'Snapshot name');
  clear();
  addLog(me, addSchedule(me, { recipientNameSnapshot: '628111222333' }), T0, 'sent');
  assert.equal(listSent(me)[0]!.recipientName, '+628111222333');
  assert.equal(listSent(me)[0]!.attempts, 1);
});

// Failed: one-offs

test('three tries of a one-off fold into one entry', () => {
  const last = addThreeFailures(me, addSchedule(me), T0);
  assert.deepEqual(
    listFailed(me).map((x) => [x.id, x.attempts, x.sentAt]),
    [[last, 3, T0 + 3 * MINUTE]],
  );
});

test('tries that ended in success are left out', () => {
  const id = addSchedule(me);
  addLog(me, id, T0, 'failed');
  addLog(me, id, T0 + MINUTE, 'failed');
  addLog(me, id, T0 + 3 * MINUTE, 'sent');
  assert.equal(listFailed(me).length, 0);
  assert.equal(listSent(me).length, 1);
});

test('a one-off still being retried is left out, and shows once cancelled', () => {
  const id = addSchedule(me, { isActive: true, retryCount: 2 });
  addLog(me, id, T0, 'failed');
  addLog(me, id, T0 + MINUTE, 'failed');
  assert.equal(listFailed(me).length, 0);
  stopped.cancel(me, id);
  assert.equal(listFailed(me)[0]!.attempts, 2);
});

test('a one-off whose schedule is gone still folds into one entry', () => {
  addLog(me, 'gone', T0, 'failed');
  addLog(me, 'gone', T0 + MINUTE, 'failed', { error: 'last' });
  assert.deepEqual(
    listFailed(me).map((x) => [x.attempts, x.error, x.recipientName]),
    [[2, 'last', '+628111222333']],
  );
});

test('a one-off that failed and then ran out of time is one entry', () => {
  const id = addSchedule(me);
  addLog(me, id, T0, 'failed');
  addLog(me, id, T0 + 8 * HOUR, 'failed', { error: 'missed_window' });
  assert.deepEqual(listFailed(me).map((x) => [x.attempts, x.error]), [[2, 'missed_window']]);
});

// Failed: repeating

test('repeating: failures on two dates are two entries, a later success hides neither', () => {
  const id = addSchedule(me, { cron: DAILY, isActive: true });
  const first = addThreeFailures(me, id, T0);
  const second = addThreeFailures(me, id, T0 + DAY);
  addLog(me, id, T0 + 2 * DAY, 'sent');
  assert.deepEqual(listFailed(me).map((x) => [x.id, x.attempts]), [[second, 3], [first, 3]]);
});

test('repeating every 5 minutes: back to back failures split, the current retry is left out', () => {
  const id = addSchedule(me, { cron: EVERY_5_MIN, isActive: true, retryCount: 1 });
  const first = addThreeFailures(me, id, T0);
  const second = addThreeFailures(me, id, T0 + 5 * MINUTE);
  addLog(me, id, T0 + 10 * MINUTE, 'failed');
  assert.deepEqual(listFailed(me).map((x) => x.id), [second, first]);
});

test('repeating: each missed window is its own entry', () => {
  const id = addSchedule(me, { cron: HOURLY, isActive: true });
  addLog(me, id, T0, 'failed');
  addLog(me, id, T0 + MINUTE, 'sent');
  addLog(me, id, T0 + HOUR, 'failed', { error: 'missed_window' });
  addLog(me, id, T0 + 2 * HOUR, 'failed', { error: 'missed_window' });
  assert.deepEqual(listFailed(me).map((x) => x.attempts), [1, 1]);
});

test('repeating: an occurrence cut short by an edit still shows', () => {
  const id = addSchedule(me, { cron: DAILY, isActive: true });
  addLog(me, id, T0, 'failed', { messageTextSnapshot: 'v1' });
  addLog(me, id, T0 + HOUR, 'sent', { messageTextSnapshot: 'v2' });
  addLog(me, id, T0 + 5 * DAY, 'failed');
  addLog(me, id, T0 + 6 * DAY, 'sent');
  assert.deepEqual(listFailed(me).map((x) => x.messageTextSnapshot), ['hi', 'v1']);
});

test('a log written by the real record functions folds the same way', () => {
  const id = addDue({ cron: DAILY });
  for (let i = 0; i < 4; i += 1) {
    const [sending] = startSending();
    assert.equal(listFailed(me).length, i < 3 ? 0 : 1, 'a try that is under way has not failed');
    service.finishAttempt(sending!, `error ${i}`);
    const retryAt = null;
    // The third ends this occurrence, and the next one comes due.
    const due = i === 2 ? { nextRunAt: new Date(Date.now() - 1000) } : {};
    set(id, { retryAt, ...due });
  }
  // The fourth is the first try of the next occurrence, still being retried.
  assert.deepEqual(listFailed(me).map((x) => [x.attempts, x.error]), [[3, 'error 2']]);
});

test('repeating: the WhatsApp message id decides what belongs together', () => {
  // Hourly and cancelled after one try, then resumed: too close together for the
  // time rule, and three in a row, so only the id tells the two apart.
  const id = addSchedule(me, { cron: HOURLY });
  const first = addLog(me, id, T0, 'failed', { waMessageId: 'A' });
  addLog(me, id, T0 + HOUR, 'failed', { waMessageId: 'B' });
  const second = addLog(me, id, T0 + HOUR + MINUTE, 'failed', { waMessageId: 'B' });
  assert.deepEqual(listFailed(me).map((x) => [x.id, x.attempts]), [[second, 2], [first, 1]]);
});

test('repeating and since deleted: every occurrence keeps its own entry', () => {
  const id = addSchedule(me, { cron: DAILY });
  addThreeFailures(me, id, T0);
  addThreeFailures(me, id, T0 + DAY);
  addLog(me, id, T0 + 2 * DAY, 'failed', { error: 'missed_window' });
  addLog(me, id, T0 + 3 * DAY, 'failed', { error: 'missed_window' });
  addThreeFailures(me, id, T0 + 4 * DAY, { waMessageId: 'A' });
  addThreeFailures(me, id, T0 + 4 * DAY + HOUR, { waMessageId: 'B' });
  addLog(me, id, T0 + 5 * DAY, 'sent', { waMessageId: 'C' });
  const before = listFailed(me).map((x) => [x.id, x.attempts]);
  assert.deepEqual(before.map(([, attempts]) => attempts), [3, 3, 1, 1, 3, 3]);

  stopped.deleteStopped(me, id);
  assert.deepEqual(listFailed(me).map((x) => [x.id, x.attempts]), before);
  assert.equal(listSent(me).length, 1);
});

// Delivery

test('the delivery field tells "no answer yet" from "before we tracked this"', () => {
  const id = addSchedule(me);
  addLog(me, id, T0, 'sent');
  addLog(me, id, T0 + 1, 'sent', { waMessageId: 'A' });
  addLog(me, id, T0 + 2, 'sent', { waMessageId: 'B', deliveryStatus: 'accepted' });
  addLog(me, id, T0 + 3, 'sent', {
    waMessageId: 'C',
    deliveryStatus: 'delivered',
    deliveryAt: new Date(T0 + 9),
  });
  assert.deepEqual(
    listSent(me).map((x) => [x.delivery, x.deliveryAt]),
    [['delivered', T0 + 9], ['accepted', null], ['waiting', null], [null, null]],
  );
  clear();
  addLog(me, id, T0, 'failed', { waMessageId: 'A' });
  assert.equal(listFailed(me)[0]!.delivery, null);
});

test('a failed send says when it may have arrived all the same', () => {
  const doubt = (...errors: string[]): boolean => {
    clear();
    const id = addSchedule(me);
    errors.forEach((error, i) => addLog(me, id, T0 + i * MINUTE, 'failed', { error }));
    const [entry, ...more] = history.listFailed(me).items;
    assert.equal(more.length, 0);
    return serializeSent(entry!).mayHaveSent;
  };
  for (const known of ['wa_not_connected', 'missed_window', 'no_recipient', 'wa_rejected']) {
    assert.equal(doubt(known), false, known);
  }
  // The last is what older rows have: an error from WhatsApp in its own words.
  for (const open of ['send_timeout', 'connection_lost', 'interrupted', 'unconfirmed', 'Timed Out']) {
    assert.equal(doubt(open), true, open);
    // Any of its tries counts, not only the last one.
    assert.equal(doubt(open, 'wa_not_connected', 'missed_window'), true, `${open}, then late`);
    // Unless WhatsApp itself said no to it afterwards.
    assert.equal(doubt(open, 'wa_rejected'), false, `${open}, then refused`);
  }
});

test('a send confirmed after all leaves Failed, whichever of its tries it was', () => {
  for (const cron of [undefined, HOURLY]) {
    for (const confirmed of [0, 1, 2]) {
      clear();
      const id = addSchedule(me, { cron });
      const earlier = addThreeFailures(me, id, T0 - DAY, { waMessageId: 'earlier' });
      if (!cron) db.delete(sentMessages).run();
      const tries = [0, 1, 2].map((i) =>
        addLog(me, id, T0 + i * MINUTE, 'failed', { waMessageId: 'A' }),
      );
      db.update(sentMessages)
        .set({ status: 'sent', error: null, deliveryStatus: 'delivered' })
        .where(eq(sentMessages.id, tries[confirmed]!))
        .run();
      assert.deepEqual(listFailed(me).map((x) => x.id), cron ? [earlier] : []);
      assert.deepEqual(listSent(me).map((x) => x.id), [tries[confirmed]]);
    }
  }
});

test('a rejected one-off shows once in Failed, with its earlier tries, never in Sent', () => {
  const id = addSchedule(me);
  addLog(me, id, T0, 'failed', { waMessageId: 'A' });
  const last = addLog(me, id, T0 + MINUTE, 'sent', { waMessageId: 'A' });
  assert.equal(listSent(me).length, 1);
  reject(last);
  assert.equal(listSent(me).length, 0);
  assert.deepEqual(
    listFailed(me).map((x) => [x.id, x.attempts, x.error, x.delivery]),
    [[last, 2, 'wa_rejected', 'rejected']],
  );
});

test('a rejected repeat is not merged with its neighbours, with or without its schedule', () => {
  const id = addSchedule(me, { cron: HOURLY });
  const first = addLog(me, id, T0, 'sent', { waMessageId: 'A' });
  const second = addLog(me, id, T0 + HOUR, 'sent', { waMessageId: 'B' });
  const third = addThreeFailures(me, id, T0 + 2 * HOUR, { waMessageId: 'C' });
  const fourth = addLog(me, id, T0 + 3 * HOUR, 'sent', { waMessageId: 'D' });
  // This one has no id, so nothing but the rejection before it says it is new.
  const fifth = addLog(me, id, T0 + 4 * HOUR, 'failed', { error: 'missed_window' });
  addLog(me, id, T0 + 5 * HOUR, 'sent', { waMessageId: 'F' });
  for (const logId of [first, second, fourth]) reject(logId);

  const expected = [[fifth, 1], [fourth, 1], [third, 3], [second, 1], [first, 1]];
  assert.deepEqual(listFailed(me).map((x) => [x.id, x.attempts]), expected);
  assert.equal(listSent(me).length, 1);
  stopped.deleteStopped(me, id);
  assert.deepEqual(listFailed(me).map((x) => [x.id, x.attempts]), expected);
});

test('a rejection shows even while the next occurrence is being retried', () => {
  const id = addSchedule(me, { cron: HOURLY, isActive: true, retryCount: 1 });
  const rejected = addLog(me, id, T0, 'sent', { waMessageId: 'A' });
  addLog(me, id, T0 + HOUR, 'failed', { waMessageId: 'B' });
  reject(rejected);
  assert.deepEqual(listFailed(me).map((x) => x.id), [rejected]);
});

test('a rejection reported by WhatsApp ends up in Failed, once, for either kind', () => {
  for (const cron of [undefined, DAILY]) {
    clear();
    const id = addDue({ cron });
    const [sending] = startSending();
    service.finishAttempt(sending!, null);
    assert.deepEqual(listSent(me).map((x) => x.delivery), ['waiting']);
    recordDelivery(me, sending!.waMessageId!, 'rejected');
    recordDelivery(me, sending!.waMessageId!, 'rejected');
    assert.deepEqual(listSent(me), []);
    assert.deepEqual(
      listFailed(me).map((x) => [x.scheduledMessageId, x.error, x.attempts]),
      [[id, 'wa_rejected', 1]],
    );
  }
});

// Search and paging

test('search covers name, phone and text, and takes wildcards literally', () => {
  addContact(me, 'Budi 100%');
  addContact(me, 'Ani_x', '628999@s.whatsapp.net');
  const id = addSchedule(me);
  addLog(me, id, T0, 'sent', { messageTextSnapshot: 'pay 50% now' });
  addLog(me, id, T0 + 1, 'sent', { messageTextSnapshot: 'pay 500 now' });
  addLog(me, id, T0 + 2, 'sent', {
    messageTextSnapshot: 'a\\b',
    recipientJid: '628999@s.whatsapp.net',
  });
  const expected: Array<[q: string, found: number]> = [
    ['50%', 1],
    ['%', 2],
    ['_', 1],
    ['\\', 1],
    ['budi', 2],
    ['PAY', 2],
    ['0811-1222', 2],
    ['+62 811 1222', 2],
    ['  ', 3],
    ['whatsapp', 0],
    ["' or 1=1 --", 0],
  ];
  for (const [q, found] of expected) {
    assert.equal(listSent(me, { q }).length, found, `searching for "${q}"`);
  }

  clear();
  addContact(me, 'Budi');
  addThreeFailures(me, addSchedule(me), T0, { messageTextSnapshot: 'rent' });
  assert.equal(listFailed(me, { q: 'rent' })[0]!.attempts, 3);
  assert.equal(listFailed(me, { q: 'bud' }).length, 1);
  assert.equal(listFailed(me, { q: 'zzz' }).length, 0);
});

test('paging survives equal timestamps and rows arriving in between', () => {
  const id = addSchedule(me);
  for (let i = 0; i < 25; i += 1) {
    addLog(me, id, T0, 'sent');
    const failing = addSchedule(me);
    addLog(me, failing, T0, 'failed');
    addLog(me, failing, T0, 'failed');
  }
  for (const list of [history.listHistory, history.listFailed]) {
    const seen: string[] = [];
    let cursor: { sentAt: number; id: string } | undefined;
    let pages = 0;
    for (;;) {
      const page = list(me, { limit: 10, cursor });
      seen.push(...page.items.map((x) => x.id));
      pages += 1;
      if (!page.hasMore) break;
      const last = page.items.at(-1)!;
      cursor = { sentAt: last.sentAt.getTime(), id: last.id };
      if (pages === 1) addLog(me, id, Date.now(), 'sent');
    }
    assert.equal(pages, 3);
    assert.equal(seen.length, 25);
    assert.equal(new Set(seen).size, 25);
  }
  assert.equal(history.listHistory(me, { limit: 27 }).hasMore, false);
});

test('the counts cover active schedules of one user', () => {
  addSchedule(me, { isActive: true });
  addSchedule(me);
  addSchedule(me, { isActive: true, cron: DAILY });
  addSchedule(me, { cron: DAILY });
  addSchedule(other, { isActive: true });
  assert.deepEqual(service.countActive(me), { upcoming: 1, recurring: 1 });
});

test('active messages: paging loses and repeats nothing, also with equal times', async () => {
  const at = new Date(Date.now() + DAY);
  for (let i = 0; i < 25; i += 1) {
    addSchedule(me, { isActive: true, nextRunAt: i % 3 ? at : new Date(at.getTime() + i) });
    addSchedule(me, { isActive: true, cron: DAILY, nextRunAt: at });
  }
  addSchedule(me, { cron: DAILY });
  addSchedule(other, { isActive: true, nextRunAt: at });
  for (const status of ['upcoming', 'recurring']) {
    const seen: Array<{ id: string; nextRunAt: number }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page += 1) {
      const query = `?status=${status}&limit=10${cursor ? `&cursor=${cursor}` : ''}`;
      const { body } = await call(me, 'GET', query);
      // What was cancelled comes once, with the first page.
      assert.equal(body.stopped?.length, status === 'recurring' && page === 0 ? 1 : undefined);
      assert.equal(body.hasMore, page < 2);
      seen.push(...body.items);
      cursor = body.nextCursor;
    }
    assert.equal(cursor, null);
    assert.deepEqual([seen.length, new Set(seen.map((m) => m.id)).size], [25, 25], status);
    const times = seen.map((m) => m.nextRunAt);
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
  }
});

test('contacts: paging, the true total, and search', () => {
  for (let i = 0; i < 230; i += 1) {
    addContact(me, i % 2 ? 'same' : 'Zed', `62800${1000 + i}@s.whatsapp.net`);
  }
  addContact(me, 'ann%', '62811@s.whatsapp.net');
  addContact(other, 'other', '62811@s.whatsapp.net');

  const seen = new Set<string>();
  for (let offset = 0; offset < 231; offset += 100) {
    const page = contactsService.list({ userId: me, limit: 100, offset });
    assert.equal(page.total, 231);
    for (const c of page.rows) seen.add(c.id);
  }
  assert.equal(seen.size, 231);
  assert.equal(contactsService.list({ userId: me }).rows[0]!.displayName, 'ann%');
  const total = (search: string, limit?: number) =>
    contactsService.list({ userId: me, search, limit }).total;
  assert.equal(total('%'), 1);
  assert.equal(total('0811'), 1);
  assert.equal(total('whatsapp'), 0);
  assert.equal(total('zed', 5), 115);
});

// Cancelled repeating messages: list, resume, delete

test('only cancelled repeating messages of one user are listed, newest first', () => {
  const old = addSchedule(me, { cron: DAILY, updatedAt: new Date(T0) });
  const recent = addSchedule(me, { cron: DAILY, updatedAt: new Date(T0 + DAY) });
  addSchedule(me, { cron: DAILY, isActive: true });
  addSchedule(me);
  addSchedule(other, { cron: DAILY });
  assert.deepEqual(stopped.listStopped(me).map((r) => r.id), [recent, old]);
});

test('resume starts at the next time from now, in the timezone of the message', () => {
  const missed = new Date(T0);
  const id = addSchedule(me, {
    cron: DAILY,
    timezone: 'America/New_York',
    nextRunAt: missed,
    retryCount: 2,
    waMessageId: 'A',
    pickedAt: missed,
  });
  // 13:59 UTC is 08:59 in New York, one minute before it is due there.
  const r = stopped.resume(me, id, new Date('2030-01-15T13:59:00Z'));
  assert.equal(r.nextRunAt.toISOString(), '2030-01-15T14:00:00.000Z');
  assert.equal(r.isActive, true);
  assert.equal(r.retryCount, 0);
  assert.equal(r.pickedAt, null);
  assert.equal(r.waMessageId, null);

  // Exactly on time counts as passed: it may have been sent already.
  db.update(scheduledMessages).set({ isActive: false }).where(eq(scheduledMessages.id, id)).run();
  const again = stopped.resume(me, id, new Date('2030-01-15T14:00:00Z'));
  assert.equal(again.nextRunAt.toISOString(), '2030-01-16T14:00:00.000Z');
});

test('resume never sends what came due while it was cancelled', async () => {
  const id = addSchedule(me, { cron: DAILY, nextRunAt: new Date(T0) });
  stopped.resume(me, id);
  assert.equal(await service.expireOverdue(), 0);
  assert.deepEqual(startSending(), []);
  assert.equal(logOf(id).length, 0);
});

test('resuming twice changes nothing, and a one-off or a broken cron is refused', () => {
  const id = addSchedule(me, { cron: DAILY });
  const first = stopped.resume(me, id);
  assert.deepEqual(stopped.resume(me, id), first);
  assert.throws(() => stopped.resume(me, addSchedule(me)), notFound);
  const broken = addSchedule(me, { cron: 'nonsense' });
  assert.throws(() => stopped.resume(me, broken), { status: 400 });
  assert.equal(row(broken)!.isActive, false);
});

test('delete removes exactly one cancelled repeating message and keeps its log', () => {
  const target = addSchedule(me, { cron: DAILY });
  addLog(me, target, T0, 'sent');
  const active = addSchedule(me, { cron: DAILY, isActive: true });
  const cancelledOnce = addSchedule(me);
  const theirs = addSchedule(other, { cron: DAILY });
  addSchedule(me, { cron: DAILY });
  addSchedule(me, { isActive: true });
  addSchedule(other, { cron: DAILY, isActive: true });
  const before = allSchedules();

  assert.throws(() => stopped.deleteStopped(me, active), conflict);
  assert.throws(() => stopped.deleteStopped(me, theirs), notFound);
  assert.throws(() => stopped.deleteStopped(me, cancelledOnce), notFound);
  assert.throws(() => stopped.deleteStopped(me, 'missing'), notFound);
  assert.deepEqual(allSchedules(), before);

  stopped.deleteStopped(me, target);
  assert.deepEqual(allSchedules(), before.filter((r) => r.id !== target));
  assert.equal(listSent(me).length, 1);
  assert.throws(() => stopped.deleteStopped(me, target), notFound);
});

test('deleting while its last send is still finishing keeps the log of it', () => {
  const id = addDue({ cron: DAILY });
  const [sending] = startSending();
  stopped.cancel(me, id);
  stopped.deleteStopped(me, id);
  service.finishAttempt(sending!, null);
  assert.equal(row(id), undefined);
  assert.equal(listSent(me).length, 1);
});

// Undo

/** What cancel and undo leave behind, apart from the time of the last change. */
const untimed = (r: Scheduled) => ({ ...r, updatedAt: null, changedAt: null });

test('undo puts a message back exactly as it was, whether it is due or between tries', () => {
  const states: Array<{ cron?: string } & Partial<Scheduled>> = [
    { nextRunAt: new Date(Date.now() + HOUR) },
    { nextRunAt: new Date(Date.now() + HOUR), cron: DAILY },
    { nextRunAt: new Date(Date.now() - 1000) },
    { nextRunAt: new Date(Date.now() - 1000), retryCount: 1, retryAt: new Date(), waMessageId: 'A' },
    { nextRunAt: new Date(Date.now() - 1000), retryCount: 1, retryAt: new Date(), waMessageId: 'A', cron: DAILY },
  ];
  for (const state of states) {
    clear();
    const id = addSchedule(me, { isActive: true, ...state });
    const before = row(id)!;
    assert.deepEqual(stopped.cancel(me, id), { canUndo: true, mayHaveSent: false });
    assert.equal(row(id)!.isActive, false);
    assert.deepEqual(startSending(), []);
    // Cancelled twice, because the first answer got lost.
    assert.equal(stopped.cancel(me, id).canUndo, true);
    const after = stopped.undoCancel(me, id);
    assert.deepEqual(untimed(after), untimed(before));
    assert.deepEqual(stopped.undoCancel(me, id), after);
  }
});

test('undo of a repeat whose time passed before anything was sent skips that time', () => {
  const due = new Date(Date.now() - 1000);
  const id = addDue({ cron: DAILY, nextRunAt: due });
  stopped.cancel(me, id);
  assert.ok(stopped.undoCancel(me, id).nextRunAt.getTime() > Date.now());
  assert.deepEqual(startSending(), []);
});

test('race: cancelled and undone while it is being sent, a message goes out once', () => {
  for (const cron of [undefined, DAILY]) {
    for (const [undone, outcome] of [
      ['before', null],
      ['before', 'boom'],
      ['after', null],
      ['after', 'boom'],
    ] as const) {
      clear();
      const what = `${cron ? 'repeat' : 'one-off'}, undone ${undone} it ended with ${outcome}`;
      const id = addDue({ cron });
      const [sending] = startSending();
      assert.deepEqual(stopped.cancel(me, id), { canUndo: true, mayHaveSent: true });
      if (undone === 'before') stopped.undoCancel(me, id);
      service.finishAttempt(sending!, outcome);
      assert.equal(row(id)!.pickedAt, null);
      if (undone === 'after') {
        assert.equal(row(id)!.isActive, false, what);
        const undo = () => stopped.undoCancel(me, id);
        if (cron || outcome) undo();
        else assert.throws(undo, { ...conflict, message: /already sent/ });
      }

      // Nothing more is due now: it went out, or its retry has yet to come.
      assert.deepEqual(startSending(), [], what);
      set(id, { retryAt: null });
      const retry = startSending();
      assert.equal(retry.length, outcome ? 1 : 0, what);
      if (outcome) assert.equal(retry[0]!.waMessageId, sending!.waMessageId, what);
      else if (cron) assert.ok(row(id)!.nextRunAt.getTime() > Date.now(), what);
    }
  }
});

test('a one-off that is over can be neither cancelled nor undone', async () => {
  const sent = addDue();
  service.finishAttempt(startSending()[0]!, null);
  const missed = addSchedule(me, { isActive: true, nextRunAt: new Date(Date.now() - DAY) });
  assert.equal(await service.expireOverdue(), 1);
  for (const [id, message] of [
    [sent, /already sent/],
    [missed, /failed/],
  ] as const) {
    assert.throws(() => stopped.cancel(me, id), { ...conflict, message });
    assert.throws(() => stopped.undoCancel(me, id), { ...conflict, message });
  }
});

test('race: a failed try is confirmed as sent, and its retry never goes out', () => {
  for (const cron of [undefined, DAILY]) {
    for (const when of ['while cancelled', 'after Undo']) {
      clear();
      const id = addDue({ cron });
      const [sending] = startSending();
      service.finishAttempt(sending!, 'send_timeout');
      assert.equal(stopped.cancel(me, id).mayHaveSent, true);
      if (when === 'after Undo') stopped.undoCancel(me, id);
      recordDelivery(me, sending!.waMessageId!, 'delivered');
      if (when === 'while cancelled') {
        if (cron) stopped.undoCancel(me, id);
        else assert.throws(() => stopped.undoCancel(me, id), conflict);
      }
      set(id, { retryAt: null });
      assert.deepEqual(startSending(), []);
      assert.deepEqual(logOf(id).map((l) => l.status), ['sent']);
    }
  }
});

// Endpoints

test('endpoints: cancel, undo, resume and delete, from start to finish', async () => {
  const id = addSchedule(me, { cron: DAILY, isActive: true });
  const refused = await call(me, 'DELETE', `/stopped/${id}`);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'conflict']);

  const cancelled = await call(me, 'DELETE', `/${id}`);
  assert.deepEqual(cancelled, { status: 200, body: { canUndo: true, mayHaveSent: false } });
  const list = await call(me, 'GET', '?status=recurring');
  assert.deepEqual(list.body.items, []);
  assert.deepEqual(list.body.stopped.map((r: { id: string }) => r.id), [id]);
  assert.equal(list.body.stopped[0].waMessageId, undefined);
  assert.equal('stopped' in (await call(me, 'GET', '?status=upcoming')).body, false);

  assert.equal((await call(me, 'POST', `/${id}/undo-cancel`)).body.isActive, true);
  await call(me, 'DELETE', `/${id}`);
  const resumed = await call(me, 'POST', `/stopped/${id}/resume`);
  assert.equal(resumed.body.isActive, true);
  assert.ok(resumed.body.nextRunAt > Date.now());
  await call(me, 'DELETE', `/${id}`);
  assert.equal((await call(me, 'DELETE', `/stopped/${id}`)).status, 204);
  assert.equal(row(id), undefined);
});

test('endpoints: an edit says whether the old version may be out, and waits its turn', async () => {
  const id = addDue();
  const edit = (body: object) => call(me, 'PATCH', `/${id}`, body);
  assert.equal((await edit({ messageText: 'v2' })).body.mayHaveSent, false);
  const [sending] = startSending();
  const refused = await edit({ messageText: 'v3' });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'conflict']);
  service.finishAttempt(sending!, 'send_timeout');

  // Its time has passed, which only matters if it is moved.
  const { nextRunAt } = row(id)!;
  const same = await edit({ messageText: 'v2', nextRunAt: nextRunAt.getTime() });
  assert.deepEqual([same.status, same.body.mayHaveSent], [200, false]);
  assert.equal((await edit({ nextRunAt: nextRunAt.getTime() + 1 })).status, 400);
  const edited = await edit({ messageText: 'v3' });
  assert.deepEqual([edited.body.messageText, edited.body.mayHaveSent], ['v3', true]);
});

test('endpoints: nobody can cancel, undo, resume or delete what isn’t theirs', async () => {
  const active = addSchedule(other, { isActive: true });
  const cancelledOnce = addSchedule(other);
  const cancelledRepeat = addSchedule(other, { cron: DAILY });
  const before = allSchedules();
  for (const [method, path] of [
    ['GET', `/${active}`],
    ['DELETE', `/${active}`],
    ['POST', `/${cancelledOnce}/undo-cancel`],
    ['POST', `/${cancelledRepeat}/undo-cancel`],
    ['POST', `/stopped/${cancelledRepeat}/resume`],
    ['DELETE', `/stopped/${cancelledRepeat}`],
  ] as const) {
    assert.equal((await call(me, method, path)).status, 404, `${method} ${path}`);
  }
  assert.deepEqual((await call(me, 'GET', '?status=recurring')).body.stopped, []);
  assert.deepEqual(allSchedules(), before);
});

test('endpoints: signed out, or without the CSRF token, nothing happens', async () => {
  const id = addSchedule(me, { cron: DAILY });
  const cookie = `promitto_sid=${signSessionId(auth.createSession({ userId: me }).id)}`;
  for (const [method, path] of [
    ['POST', `/${id}/undo-cancel`],
    ['POST', `/stopped/${id}/resume`],
    ['DELETE', `/stopped/${id}`],
  ] as const) {
    const url = `${baseUrl}/api/scheduler${path}`;
    assert.equal((await fetch(url, { method })).status, 401);
    assert.equal((await fetch(url, { method, headers: { Cookie: cookie } })).status, 403);
  }
  assert.equal(row(id)!.isActive, false);
});

test('creating twice with one id makes one message; someone else’s id is refused', async () => {
  const body = {
    id: randomUUID(),
    recipientJid: JID,
    messageText: 'first',
    scheduleType: 'once',
    nextRunAt: Date.now() + HOUR,
  };
  const first = await call(me, 'POST', '', body);
  const second = await call(me, 'POST', '', { ...body, messageText: 'second' });
  assert.equal(first.status, 201);
  assert.deepEqual(second.body, first.body);
  assert.equal(allSchedules().length, 1);

  const theirs = await call(other, 'POST', '', body);
  assert.equal(theirs.status, 400);
  assert.equal(JSON.stringify(theirs.body).includes('first'), false);
  assert.equal(allSchedules().length, 1);
  assert.equal(row(body.id)!.userId, me);
});

// What a phone asks when the answer to a create got lost.
test('endpoints: one message can be looked up, whatever became of it', async () => {
  const over = { lastRunAt: new Date(T0), lastStatus: 'sent' } as const;
  const waiting = addSchedule(me, { isActive: true });
  const cancelled = addSchedule(me);
  const sent = addSchedule(me);
  set(sent, over);
  for (const [id, isActive, lastRunAt] of [
    [waiting, true, null],
    [cancelled, false, null],
    [sent, false, T0],
  ] as const) {
    const { status, body } = await call(me, 'GET', `/${id}`);
    assert.deepEqual([status, body.id, body.isActive, body.lastRunAt], [200, id, isActive, lastRunAt]);
    assert.equal('waMessageId' in body, false);
  }
  const missing = await call(me, 'GET', `/${randomUUID()}`);
  assert.deepEqual([missing.status, missing.body.error.code], [404, 'not_found']);
  const undo = await call(me, 'POST', `/${randomUUID()}/undo-cancel`);
  assert.deepEqual([undo.status, undo.body.error.code], [404, 'not_found']);
  assert.match(undo.body.error.message, /too late to undo/);
});

test('creating again with the id of a cancelled message is refused, of a sent one is not', async () => {
  const again = (id: string, more: object = {}) =>
    call(me, 'POST', '', {
      id,
      recipientJid: JID,
      messageText: 'x',
      scheduleType: 'once',
      nextRunAt: Date.now() + HOUR,
      ...more,
    });
  const repeat = { scheduleType: 'recurring', cronExpression: DAILY, nextRunAt: undefined };
  const once = addSchedule(me);
  const repeating = addSchedule(me, { cron: DAILY });
  for (const refused of [await again(once), await again(repeating, repeat)]) {
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'conflict']);
  }
  assert.deepEqual([row(once)!.isActive, row(repeating)!.isActive], [false, false]);

  set(once, { lastRunAt: new Date(T0), lastStatus: 'sent' });
  const sent = await again(once);
  assert.deepEqual([sent.status, sent.body.isActive, sent.body.lastStatus], [201, false, 'sent']);
  assert.equal(allSchedules().length, 2);
});

test('endpoints: an edit based on an old version is refused, field by field', async () => {
  const id = addSchedule(me, { isActive: true });
  const nextRunAt = Date.now() + HOUR;
  set(id, { messageText: 'theirs', nextRunAt: new Date(nextRunAt) });
  const edit = (body: object) => call(me, 'PATCH', `/${id}`, body);

  for (const body of [
    { messageText: 'mine', was: { messageText: 'old' } },
    { nextRunAt: nextRunAt + HOUR, was: { nextRunAt: nextRunAt - HOUR } },
  ]) {
    const refused = await edit(body);
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'changed_elsewhere']);
  }
  assert.deepEqual([row(id)!.messageText, row(id)!.nextRunAt.getTime()], ['theirs', nextRunAt]);

  // The text changed elsewhere, but only the time is being saved.
  const moved = await edit({ nextRunAt: nextRunAt + HOUR, was: { nextRunAt } });
  assert.deepEqual([moved.status, moved.body.messageText], [200, 'theirs']);
  assert.equal((await edit({ was: { messageText: 'theirs' } })).status, 400);

  const repeating = addSchedule(me, { cron: DAILY, isActive: true });
  const cron = await call(me, 'PATCH', `/${repeating}`, {
    cronExpression: HOURLY,
    was: { cronExpression: EVERY_5_MIN },
  });
  assert.equal(cron.status, 409);
  assert.equal(row(repeating)!.cronExpression, DAILY);
});

test('a message to someone who is no contact is named by their number', async () => {
  addContact(me, '  ', '628000000001@s.whatsapp.net');
  for (const jid of [JID, '628000000001@s.whatsapp.net']) {
    const { body } = await call(me, 'POST', '', {
      recipientJid: jid,
      messageText: 'x',
      scheduleType: 'once',
      nextRunAt: Date.now() + HOUR,
    });
    assert.equal(body.recipientNameSnapshot, `+${jid.split('@')[0]}`);
  }
});

test('endpoints: the preview doesn’t look further ahead than it has to', async () => {
  const runs = async (cronExpression: string) => {
    const { body } = await call(me, 'POST', '/preview', {
      cronExpression,
      timezone: 'Asia/Jakarta',
      count: 20,
    });
    return body.runs as number[];
  };
  // Enough of them to notice that some are close together.
  assert.equal((await runs(EVERY_5_MIN)).length, 20);
  // The next one always, however far away, but not those of the 80 years after.
  const leap = await runs('0 9 29 2 *');
  assert.ok(leap.length >= 1 && leap.length <= 2, String(leap.length));
  assert.ok(leap[0]! > Date.now());
});

// Speed

test('52,000 log rows stay quick to read', () => {
  const id = addSchedule(me, { cron: EVERY_5_MIN, isActive: true });
  sqlite.transaction(() => {
    for (let i = 0; i < 52_000; i += 1) {
      addLog(me, id, T0 + i * 20_000, i % 50 < 3 ? 'failed' : 'sent');
    }
  })();
  for (const list of [history.listFailed, history.listHistory]) {
    const start = Date.now();
    assert.equal(list(me).items.length, 50);
    const ms = Date.now() - start;
    console.log(`     ${list.name}: ${ms}ms`);
    // Far above the usual time, so a slow CI runner doesn't stop a deploy.
    assert.ok(ms < 5_000, `${list.name} took ${ms}ms`);
  }
});

// ---- run ----

let passed = 0;
let failure: unknown = null;
const server = createApp().listen(0, '127.0.0.1');
try {
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [name, fn] of tests) {
    clear();
    try {
      await fn();
    } catch (err) {
      console.error(`FAIL ${name}`);
      throw err;
    }
    passed += 1;
    console.log(`PASS ${name}`);
  }
} catch (err) {
  failure = err;
} finally {
  server.close();
  sqlite.close();
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

if (failure) {
  console.error(failure);
  console.error(`FAIL after ${passed}/${tests.length} tests`);
  process.exit(1);
}

console.log(`OK ${passed}/${tests.length} tests passed`);
process.exit(0);
