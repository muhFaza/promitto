/**
 * Checks the sending path: a due message goes out exactly once, whatever WhatsApp,
 * the connection, the user or the process does in between. Usage:
 *   tsx scripts/test-scheduler-send.ts
 *
 * Runs against a throwaway SQLite file. The poller, the services and the session
 * manager are the real ones; only the object Baileys returns is replaced (see
 * helpers/fake-whatsapp.ts). The last tests use the real Baileys with a local
 * server, and some kill a real process at the worst moments.
 *
 * Exits non-zero on the first failure; everything it wrote is removed either way.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

// Roles of the child processes that some tests start, on a database of their own.
type Role = 'killed-sending' | 'killed-after' | 'boot' | 'main' | 'backlog';
const role = process.argv[2] as Role | undefined;

// Must be set before anything that reads its environment at import time.
const base = `./data/test-scheduler-send-${process.pid}`;
process.env.DATABASE_PATH = role ? process.env.DATABASE_PATH : `${base}.db`;
process.env.SESSIONS_DIR = role ? process.env.SESSIONS_DIR : `${base}-sessions`;
process.env.SESSION_SECRET ||= 'test-scheduler-send-session-secret-0000';
process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';
process.env.UPDATE_CHECK = 'false';

// The only thing here that would reach the internet: asking for the current
// WhatsApp Web version. Without an answer Baileys uses the one it shipped with.
const realFetch = globalThis.fetch;
globalThis.fetch = () => Promise.reject(new Error('no internet in tests'));

const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { and, eq } = await import('drizzle-orm');
const { BufferJSON, DEFAULT_CONNECTION_CONFIG } = await import('@whiskeysockets/baileys');
const { db, sqlite } = await import('../src/db/client.js');
const { scheduledMessages, sentMessages, users } = await import('../src/db/schema.js');
const { computeNextRun } = await import('../src/lib/cron.js');
const service = await import('../src/modules/scheduler/service.js');
const delivery = await import('../src/modules/scheduler/delivery.js');
const history = await import('../src/modules/scheduler/history.js');
const stopped = await import('../src/modules/scheduler/stopped.js');
const manager = await import('../src/modules/wa-sessions/manager.js');
const { schedulerPoller } = await import('../src/modules/scheduler/poller.js');
const { createApp } = await import('../src/server.js');
const { FakeSocket, pairedCreds, realBaileys, THEIR_LID } = await import('./helpers/fake-whatsapp.js');

type Scheduled = typeof scheduledMessages.$inferSelect;
type Socket = InstanceType<typeof FakeSocket>;

// Both are singletons with private parts, and the tests need some of those.
const wa: any = manager.sessionManager;
const poller: any = schedulerPoller;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAILY = '0 9 * * *';
const JID = '628111222333@s.whatsapp.net';

migrate(db, { migrationsFolder: './drizzle' });

// ---- fixtures ----

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, isTrue: () => boolean, ms = 60_000): Promise<void> {
  for (const end = performance.now() + ms; !isTrue(); await wait(5)) {
    if (performance.now() > end) throw new Error(`still waiting: ${what}`);
  }
}

/** What happens next has a later time than what happened before. */
async function nextMs(): Promise<void> {
  const now = Date.now();
  await until('the clock to move', () => Date.now() > now);
}

/** Something that has to be held up. If it isn't, it is done long before this ends. */
async function assertPending(what: Promise<unknown>): Promise<void> {
  const first = await Promise.race([what.then(() => 'done'), wait(400).then(() => 'pending')]);
  assert.equal(first, 'pending');
}

/** The sockets the manager asked for, oldest first. */
let sockets: Socket[] = [];
/** What the next sockets do on their own. Off: the test opens them itself. */
let autoOpen = true;
/** The number the next sockets belong to. */
let account = '628999000111';
/** What every message does once it is out, on any socket. */
let onSend: (sent: { id: string; text: string }, socket: Socket) => unknown = () => undefined;

wa.createSocket = (config: unknown) => {
  const socket = new FakeSocket(config, account);
  socket.onSend = (sent) => onSend(sent, socket);
  sockets.push(socket);
  if (autoOpen) setImmediate(() => socket.open());
  return socket;
};
const sent = (text?: string) =>
  sockets.flatMap((s) => s.sent).filter((s) => text === undefined || s.text === text);
const texts = () => sent().map((s) => s.text);
const ids = (text?: string) => new Set(sent(text).map((s) => s.id));
const socketOf = (userId: string): Socket => wa.handles.get(userId).sock;
const online = (userId: string): boolean => wa.isConnected(userId);

function addUser(): string {
  const id = randomUUID();
  db.insert(users)
    .values({ id, email: `${id}@example.test`, passwordHash: 'x', timezone: 'Asia/Jakarta' })
    .run();
  return id;
}

async function addOnlineUser(): Promise<string> {
  const id = addUser();
  await wa.connect(id);
  await until('the connection to open', () => online(id));
  return id;
}

/** A message that came due a second ago. */
function add(
  userId: string,
  text: string,
  { cron, ago = 1000, ...columns }: { cron?: string; ago?: number } & Partial<Scheduled> = {},
): string {
  const row = service.create({
    userId,
    recipientJid: JID,
    recipientNameSnapshot: 'A',
    messageText: text,
    scheduleType: cron ? 'recurring' : 'once',
    cronExpression: cron ?? null,
    timezone: 'Asia/Jakarta',
    nextRunAt: new Date(Date.now() - ago),
  })!;
  if (Object.keys(columns).length > 0) set(row.id, columns);
  return row.id;
}

const set = (id: string, columns: Partial<Scheduled>) =>
  db.update(scheduledMessages).set(columns).where(eq(scheduledMessages.id, id)).run();
/** The next occurrence comes due. */
const makeDue = (id: string) => set(id, { nextRunAt: new Date(Date.now() - 1000) });
/** The wait before the next try is over. */
const retryNow = (id: string) => set(id, { retryAt: null });
const row = (id: string): Scheduled =>
  db.select().from(scheduledMessages).where(eq(scheduledMessages.id, id)).get()!;
const logOf = (id: string) =>
  db.select().from(sentMessages).where(eq(sentMessages.scheduledMessageId, id)).all();
const outcomes = (id: string) => logOf(id).map((l) => [l.status, l.error, l.deliveryStatus]);
const idle = () => until('every lane to finish', () => poller.lanes.size === 0);

/** One tick, and everything that follows from it. */
async function tick(): Promise<void> {
  await poller.tick();
  await idle();
}

/** Do something in the pause between looking for a message and sending it. */
function inThePause(act: () => unknown): void {
  poller.jitterMs = () => {
    poller.jitterMs = () => 1;
    act();
    return 1;
  };
}

/** Runs `act` while the database refuses `what`. */
async function whileRefusing(what: string, act: () => unknown): Promise<void> {
  sqlite.exec(`CREATE TRIGGER refuse BEFORE ${what} BEGIN SELECT RAISE(ABORT, 'disk'); END`);
  try {
    await act();
  } finally {
    sqlite.exec('DROP TRIGGER refuse');
  }
}

/** Something WhatsApp has confirmed. Without one, nothing is ever repeated. */
async function confirmSomething(userId = me): Promise<void> {
  const id = add(userId, 'confirmed');
  await tick();
  socketOf(userId).ack(logOf(id)[0]!.waMessageId!);
}

/** If the connection is going, or gone: on to the next, without the second in between. */
async function nextConnection(): Promise<void> {
  const h = wa.handles.get(me);
  await until('a retry to be planned', () => online(me) || h.reconnectTimer !== null);
  if (online(me)) return;
  clearTimeout(h.reconnectTimer);
  h.reconnectTimer = null;
  await wa.openSocket(h);
  if (autoOpen) await until('the new connection', () => online(me));
}

/** The connection goes away without an answer, and a new one opens. */
async function reconnect(userId = me): Promise<void> {
  await socketOf(userId).end();
  await wa.connect(userId);
  await until('the new connection', () => online(userId));
  await nextMs();
}

/** Time passes for a message that went out. Its id is made from the time it was due. */
function later(id: string, ms: number): void {
  const { dueAt, sentAt } = logOf(id)[0]!;
  const due = new Date(dueAt!.getTime() - ms);
  const waMessageId = service.messageIdFor(row(id), due, wa.handles.get(me).jid);
  db.update(sentMessages)
    .set({ dueAt: due, sentAt: new Date(sentAt.getTime() - ms), waMessageId })
    .where(eq(sentMessages.scheduledMessageId, id))
    .run();
}

/** What a connection closes with once the user has unlinked it on the phone. */
const REFUSED = Object.assign(new Error('Connection Failure'), { output: { statusCode: 401 } });

const never = () => new Promise(() => {});
const fail = (message: string) => () => {
  throw new Error(message);
};

// ---- tests ----

const tests: Array<[name: string, fn: () => void | Promise<void>, limitMs: number]> = [];
/** Every test starts with one connected user, nothing scheduled and no sockets seen. */
const test = (name: string, fn: () => void | Promise<void>, limitMs = 120_000) =>
  tests.push([name, fn, limitMs]);
let me = '';

async function clear(): Promise<void> {
  await until('the last test to let go', () => poller.lanes.size === 0);
  // Nothing of the last test may open a connection during this one.
  for (const h of wa.handles.values()) {
    await h.openPromise?.catch(() => {});
    h.intentionalClose = true;
    if (h.reconnectTimer) clearTimeout(h.reconnectTimer);
  }
  db.delete(scheduledMessages).run();
  db.delete(sentMessages).run();
  wa.handles.clear();
  wa.connectedListener = null;
  wa.sendTimeoutMs = 80;
  wa.catchUpMs = 0;
  poller.stopped = false;
  poller.jitterMs = () => 1;
  poller.stopWaitMs = 150;
  poller.writeRetryMs = 5;
  sockets = [];
  autoOpen = true;
  account = '628999000111';
  onSend = () => undefined;
  me = await addOnlineUser();
}

// The numbers, which every other test makes smaller

test('pauses, limits and waits are what they should be', () => {
  const freshPoller = new poller.constructor();
  for (let i = 0; i < 100; i += 1) {
    const pause = freshPoller.jitterMs();
    assert.ok(pause >= 2_000 && pause <= 8_000, `a pause of ${pause}ms`);
  }
  const freshManager = new wa.constructor();
  // Baileys gives up on a lookup after this long. Ours comes first, or a send that
  // is stuck would look like one that failed, on a connection that is still in use.
  assert.ok(freshManager.sendTimeoutMs < DEFAULT_CONNECTION_CONFIG.defaultQueryTimeoutMs!);
  assert.equal(freshManager.sendTimeoutMs, 45_000);
  assert.equal(freshManager.catchUpMs, 2 * MINUTE);
  assert.equal(service.WAIT_FOR_WORD_MS, 15 * MINUTE);
  assert.ok(freshPoller.stopWaitMs < 30_000, 'main.ts gives everything 30s to stop');
});

test('every message waits its pause', async () => {
  for (let i = 0; i < 3; i += 1) add(me, `m${i}`);
  const steps: string[] = [];
  poller.jitterMs = () => {
    steps.push('pause');
    return 1;
  };
  onSend = () => void steps.push('send');
  await tick();
  assert.deepEqual(steps, ['pause', 'send', 'pause', 'send', 'pause', 'send']);
});

// Holding, lateness, edits and cancels

test('a message is held while WhatsApp is offline, then sent once on reconnect', async () => {
  await wa.disconnect(me, { logout: false });
  const id = add(me, 'held');
  for (let i = 0; i < 5; i += 1) await tick();
  assert.deepEqual(logOf(id), []);
  assert.equal(row(id).isActive, true);
  assert.equal(row(id).retryCount, 0);

  // Nobody calls tick() here, and the real one is 30s away: the new connection has
  // to start it.
  poller.start();
  await wa.connect(me);
  await until('the held message', () => logOf(id)[0]?.status === 'sent', 20_000);
  await poller.stop();
  assert.deepEqual(texts(), ['held']);
  assert.equal(row(id).isActive, false);
  assert.equal(row(id).pickedAt, null);
});

test('more than 6h late is failed, not sent; 5h late is still held', async () => {
  await wa.disconnect(me, { logout: false });
  const old = add(me, 'old', { ago: 7 * HOUR });
  const oldRepeat = add(me, 'old repeat', { ago: 7 * HOUR, cron: DAILY });
  const fresh = add(me, 'fresh', { ago: 5 * HOUR });
  await tick();
  assert.equal(row(old).isActive, false);
  assert.equal(row(old).lastError, 'missed_window');
  assert.equal(logOf(old).length, 1);
  assert.equal(row(oldRepeat).isActive, true);
  assert.ok(row(oldRepeat).nextRunAt.getTime() > Date.now());
  assert.equal(logOf(oldRepeat).length, 1);
  assert.equal(row(fresh).isActive, true);
  assert.equal(logOf(fresh).length, 0);
});

test('the 6h count from when it was due, not from the last try', async () => {
  const due = new Date(Date.now() - 6 * HOUR + MINUTE);
  const id = add(me, 'late', { nextRunAt: due });
  onSend = fail('boom');
  await tick();
  assert.equal(row(id).nextRunAt.getTime(), due.getTime(), 'a failed try must not move it');
  assert.ok(row(id).retryAt!.getTime() > Date.now());
  // Held for the rest of the time, as if WhatsApp had been offline.
  set(id, { retryAt: null, nextRunAt: new Date(due.getTime() - 2 * MINUTE) });
  await tick();
  assert.equal(sent().length, 1);
  assert.equal(row(id).lastError, 'missed_window');
});

test('the 6h are checked again right before sending', async () => {
  const id = add(me, 'late', { ago: 6 * HOUR - 10_000 });
  inThePause(() => set(id, { nextRunAt: new Date(Date.now() - 6 * HOUR) }));
  await tick();
  assert.deepEqual(sent(), []);
});

test('one missed message that cannot be written does not stop the others', async () => {
  const bad = add(me, 'bad', { ago: 7 * HOUR });
  const good = add(me, 'good');
  await whileRefusing(`INSERT ON sent_messages WHEN new.scheduled_message_id = '${bad}'`, tick);
  assert.equal(logOf(good)[0]!.status, 'sent');
});

test('a last-second edit wins', async () => {
  const id = add(me, 'typo');
  const later = new Date(Date.now() + HOUR);
  inThePause(() => service.updateActive(me, id, { messageText: 'fixed', nextRunAt: later }));
  await tick();
  await tick();
  assert.deepEqual(sent(), []);
  assert.equal(row(id).messageText, 'fixed');
  assert.equal(row(id).isActive, true);
  makeDue(id);
  await tick();
  assert.deepEqual(texts(), ['fixed']);
});

test('a last-second cancel wins', async () => {
  const id = add(me, 'no');
  inThePause(() => service.cancel(me, id));
  await tick();
  await tick();
  assert.deepEqual(sent(), []);
  assert.equal(logOf(id).length, 0);
});

test('a one-off can not be changed while it is going out, only saved as it is', async () => {
  const id = add(me, 'v1');
  let tried = 0;
  onSend = () => {
    const refused = { code: 'conflict', message: /goes out as it was/ };
    assert.throws(() => service.updateActive(me, id, { messageText: 'v2' }), refused);
    const later = new Date(Date.now() + HOUR);
    assert.throws(() => service.updateActive(me, id, { nextRunAt: later }), refused);
    assert.equal(service.updateActive(me, id, { messageText: 'v1' })!.mayHaveSent, false);
    tried += 1;
  };
  await tick();
  await tick();
  assert.equal(tried, 1);
  assert.deepEqual(texts(), ['v1']);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
});

test('a repeat that is changed while it is going out changes from the next time on', async () => {
  for (const how of ['sent', 'failed', 'unknown'] as const) {
    await clear();
    const id = add(me, 'v1', { cron: DAILY });
    onSend = (_, socket) => {
      assert.equal(service.updateActive(me, id, { messageText: 'v1' })!.row.pickedAt !== null, true);
      const { row: edited, mayHaveSent } = service.updateActive(me, id, { messageText: 'v2' })!;
      assert.equal(mayHaveSent, true);
      assert.ok(edited.nextRunAt.getTime() > Date.now());
      if (how === 'failed') throw new Error('boom');
      if (how === 'unknown') void socket.end();
      return how === 'unknown' ? never() : undefined;
    };
    await tick();
    onSend = () => undefined;
    await wa.connect(me);
    await until('a connection', () => online(me));
    await tick();
    assert.deepEqual(texts(), ['v1'], how);
    assert.equal(logOf(id)[0]!.messageTextSnapshot, 'v1');
    assert.equal(logOf(id)[0]!.status, how === 'sent' ? 'sent' : 'failed');
    makeDue(id);
    await tick();
    assert.deepEqual(texts(), ['v1', 'v2'], how);
  }
});

test('saving without a change changes nothing at all', async () => {
  const id = add(me, 'hi', { cron: DAILY });
  onSend = never;
  await tick();
  const before = row(id);
  const { messageText, cronExpression, timezone, nextRunAt } = before;
  assert.deepEqual(
    service.updateActive(me, id, { messageText, cronExpression, timezone, nextRunAt }),
    { row: before, mayHaveSent: false },
  );
  assert.deepEqual(row(id), before);
  onSend = () => undefined;
  await nextConnection();
  retryNow(id);
  await tick();
  assert.equal(sent().length, 2);
  assert.equal(ids().size, 1);
});

test('an edit or a cancel says so when an earlier version may have gone out', async () => {
  const cases: Array<[why: string, onSend: () => unknown, mayHaveSent: boolean]> = [
    ['nobody knows', never, true],
    ['the connection failed', fail('Connection Closed'), true],
    ['WhatsApp has no such number', never, false],
  ];
  for (const [why, how, expected] of cases) {
    await clear();
    const [edited, cancelled] = [add(me, 'a'), add(me, 'b')];
    onSend = how;
    if (!expected) socketOf(me).devices = [];
    await tick();
    await nextConnection();
    await tick();
    assert.equal(logOf(cancelled).length, 1);
    const edit = service.updateActive(me, edited, { messageText: 'a2' })!;
    assert.equal(edit.mayHaveSent, expected, why);
    assert.equal(stopped.cancel(me, cancelled).mayHaveSent, expected, why);
    // The new version has not been tried.
    assert.equal(service.updateActive(me, edited, { messageText: 'a3' })!.mayHaveSent, false);
  }
  // Given up on: that was the last occurrence, and the edit is about the next.
  await clear();
  const repeat = add(me, 'r', { cron: DAILY, retryCount: 2 });
  onSend = fail('boom');
  await tick();
  assert.equal(row(repeat).lastStatus, 'failed');
  assert.equal(service.updateActive(me, repeat, { messageText: 'r2' })!.mayHaveSent, false);

  const fresh = add(me, 'c', { ago: -HOUR });
  assert.equal(service.updateActive(me, fresh, { messageText: 'd' })!.mayHaveSent, false);
  assert.equal(stopped.cancel(me, fresh).mayHaveSent, false);
});

test('an account can have 1,000 active messages, and keeps what it had above that', () => {
  const full = { code: 'conflict', message: /1,000 messages/ };
  const kept = add(me, 'kept', { ago: -HOUR });
  const cancelled = add(me, 'cancelled', { ago: -HOUR });
  const repeat = add(me, 'repeat', { cron: DAILY });
  stopped.cancel(me, cancelled);
  stopped.cancel(me, repeat);
  const copy = sqlite.prepare(
    `insert into scheduled_messages (id, user_id, recipient_jid, recipient_name_snapshot,
       message_text, schedule_type, timezone, next_run_at)
     select ?, user_id, recipient_jid, 'A', 'x', 'once', timezone, next_run_at
     from scheduled_messages where id = ?`,
  );
  for (let i = 1; i < 1_000; i += 1) copy.run(randomUUID(), kept);
  assert.throws(() => add(me, 'one too many'), full);
  assert.throws(() => stopped.undoCancel(me, cancelled), full);
  assert.throws(() => stopped.undoCancel(me, repeat), full);
  assert.throws(() => stopped.resume(me, repeat), full);
  assert.equal(row(cancelled).isActive, false);
  // Asking again for one that exists is not one more.
  assert.equal(service.create({ ...row(kept), id: kept })!.id, kept);
  // From before there was a limit.
  copy.run(randomUUID(), kept);
  assert.equal(service.countActive(me).upcoming, 1_001);
  service.updateActive(me, kept, { messageText: 'still mine' });
  assert.throws(() => stopped.undoCancel(me, cancelled), full);
  assert.doesNotThrow(() => add(addUser(), 'someone else'));

  stopped.cancel(me, kept);
  db.delete(scheduledMessages).where(eq(scheduledMessages.messageText, 'x')).run();
  assert.equal(stopped.undoCancel(me, cancelled).isActive, true);
});

// Users don't wait for each other

test("a hung send keeps nobody else's messages waiting", async () => {
  const other = await addOnlineUser();
  wa.sendTimeoutMs = 60_000;
  for (let i = 0; i < 5; i += 1) {
    add(me, 'mine', { ago: MINUTE });
    add(other, `theirs ${i}`);
  }
  onSend = ({ text }) => (text === 'mine' ? never() : undefined);
  poller.tick();
  await until('all of theirs', () => texts().filter((t) => t !== 'mine').length === 5);
  assert.equal(poller.lanes.size, 1);
  assert.equal(sent('mine').length, 1);

  // Someone whose connection only opens now doesn't have to wait for a tick.
  wa.onConnected((userId: string) => poller.wake(userId));
  const third = addUser();
  add(third, 'held');
  await wa.connect(third);
  await until('the held message', () => texts().includes('held'));
  await socketOf(me).end();
});

test("a user's own backlog delays only themselves, and goes out in order", async () => {
  const other = await addOnlineUser();
  for (let i = 0; i < 30; i += 1) add(me, `mine ${i}`, { ago: HOUR - i * 1000 });
  add(other, 'theirs');
  const order: string[] = [];
  onSend = ({ text }) => void order.push(text);
  poller.jitterMs = () => 5;
  await tick();
  assert.ok(order.indexOf('theirs') < 5, `sent as number ${order.indexOf('theirs') + 1}`);
  const mine = order.filter((t) => t !== 'theirs');
  assert.deepEqual(mine, Array.from({ length: 30 }, (_, i) => `mine ${i}`));
});

test('a drop in the pause before a send costs no try', async () => {
  const id = add(me, 'drop');
  autoOpen = false;
  inThePause(() => void socketOf(me).end());
  await tick();
  assert.deepEqual(sent(), []);
  assert.equal(logOf(id).length, 0);
  assert.equal(row(id).retryCount, 0);
});

test('nothing is sent on a connection that is closing', async () => {
  const id = add(me, 'hi');
  // On a dead link Baileys takes up to 30s to report that it closed.
  socketOf(me).startClosing();
  await tick();
  assert.equal(logOf(id).length, 0);
  assert.equal(row(id).retryCount, 0);
});

test("a disabled user's messages are held, even if disabled at the last second", async () => {
  const disable = (at: Date | null) =>
    db.update(users).set({ disabledAt: at }).where(eq(users.id, me)).run();
  const id = add(me, 'hi');
  inThePause(() => disable(new Date()));
  await tick();
  await tick();
  assert.deepEqual(sent(), []);
  assert.equal(logOf(id).length, 0);
  disable(null);
  await tick();
  assert.equal(sent().length, 1);
});

test('a user deleted during the send leaves nothing behind and stops nobody', async () => {
  const other = await addOnlineUser();
  add(me, 'bye');
  add(other, 'hello', { ago: 0 });
  onSend = ({ text }) => {
    if (text === 'bye') db.delete(users).where(eq(users.id, me)).run();
  };
  await tick();
  assert.deepEqual(texts().sort(), ['bye', 'hello']);
  assert.equal(db.select().from(sentMessages).all().length, 1);
});

test('history wiped during the send: the message is not sent again', async () => {
  const id = add(me, 'hi');
  onSend = () => void db.delete(sentMessages).run();
  await tick();
  await tick();
  assert.equal(sent().length, 1);
  assert.equal(logOf(id).length, 0);
  assert.equal(row(id).isActive, false);
});

test('enabled again within 6h, a user gets what was held, once', async () => {
  const disable = (at: Date | null) =>
    db.update(users).set({ disabledAt: at }).where(eq(users.id, me)).run();
  await confirmSomething();
  const unanswered = add(me, 'unanswered');
  await tick();
  disable(new Date());
  await reconnect();
  const once = add(me, 'once', { ago: 5 * HOUR });
  const daily = add(me, 'daily', { ago: 5 * HOUR, cron: DAILY });
  const late = add(me, 'late', { ago: 7 * HOUR });
  for (let i = 0; i < 3; i += 1) await tick();
  assert.deepEqual(texts(), ['confirmed', 'unanswered']);
  assert.deepEqual(outcomes(unanswered), [['sent', null, null]]);

  disable(null);
  for (let i = 0; i < 3; i += 1) await tick();
  assert.deepEqual(texts().slice(2), ['once', 'daily', 'unanswered']);
  assert.deepEqual(outcomes(late), [['failed', 'missed_window', null]]);
  assert.equal(row(once).isActive, false);
  assert.ok(row(daily).nextRunAt.getTime() > Date.now());
});

test('disabled for weeks, a repeat moves on by itself and starts again without a burst', async () => {
  const start = new Date('2030-01-15T02:00:00Z').getTime();
  const daily = add(me, 'daily', { cron: DAILY, nextRunAt: new Date(start) });
  const often = add(me, 'often', { cron: '*/5 * * * *', nextRunAt: new Date(start) });
  db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, me)).run();
  // Three weeks of ticks, an hour apart to keep it short.
  let now = new Date(start);
  for (let hour = 0; hour < 21 * 24; hour += 1) {
    now = new Date(start + hour * HOUR);
    assert.equal(service.nextDue(me, true, now), null);
    await service.expireOverdue(now);
  }
  // One line for every time it was held for 6h, not for every time it came due.
  assert.equal(logOf(daily).length, 21);
  assert.ok(logOf(often).length <= (21 * 24) / 6);
  assert.ok(row(daily).isActive && row(often).isActive);

  db.update(users).set({ disabledAt: null }).where(eq(users.id, me)).run();
  now = new Date(now.getTime() + 10 * MINUTE);
  const next = service.nextDue(me, true, now);
  assert.equal(next?.id, often);
  service.finishAttempt(service.startAttempt(next!, '+628', now)!, null);
  assert.equal(service.nextDue(me, true, now), null, 'one message, not three weeks of them');
});

// Failing and retrying

test('a real error stops after 3 tries, all under one message id', async () => {
  const id = add(me, 'bad');
  onSend = fail('boom');
  for (let i = 0; i < 4; i += 1) {
    retryNow(id);
    await tick();
  }
  assert.deepEqual(outcomes(id), Array(3).fill(['failed', 'boom', null]));
  assert.equal(row(id).isActive, false);
  assert.equal(row(id).lastStatus, 'failed');
  assert.deepEqual(new Set(logOf(id).map((l) => l.waMessageId)), ids());
  assert.match([...ids()][0]!, /^3EB0[0-9A-F]{18}$/);
});

test('tries are 30s and 2 minutes apart', async () => {
  const id = add(me, 'bad');
  onSend = fail('boom');
  const waits: number[] = [];
  for (let i = 0; i < 2; i += 1) {
    await tick();
    waits.push(Math.round((row(id).retryAt!.getTime() - Date.now()) / 1000));
    await tick();
    assert.equal(sent().length, i + 1, 'too early');
    retryNow(id);
  }
  assert.deepEqual(waits, [30, 120]);
});

test('a try is in the log, with its id, before anything goes out', async () => {
  const id = add(me, 'hi');
  let seen: unknown;
  onSend = () => {
    seen = [outcomes(id), row(id).waMessageId, row(id).pickedAt !== null];
    // Not over, so it must not show up as failed.
    assert.equal(history.listFailed(me).items.length, 0);
    stopped.cancel(me, id);
    assert.equal(history.listFailed(me).items.length, 0);
  };
  await tick();
  assert.deepEqual(seen, [[['failed', 'interrupted', null]], sent()[0]!.id, true]);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
  assert.equal(row(id).pickedAt, null);
});

test('a number without WhatsApp has a reason of its own', async () => {
  // No devices at all, or only a computer without the phone it belongs to.
  for (const devices of [[], [3]]) {
    const id = add(me, 'hi');
    socketOf(me).devices = devices;
    await tick();
    assert.deepEqual(outcomes(id), [['failed', 'no_recipient', null]]);
    assert.deepEqual(sent(), []);
  }
});

// The message id

test('the id belongs to one text, one time, one recipient and one account', () => {
  const due = new Date('2030-01-15T02:00:00Z');
  const message = { id: 'a', recipientJid: JID, messageText: 'hi' };
  const id = service.messageIdFor(message, due, '+628');
  // Pinned. A release that works it out differently can't recognise what the one
  // before it was in the middle of sending.
  assert.equal(id, '3EB0F2610B8617811A22B5');
  const others = [
    service.messageIdFor({ ...message, id: 'b' }, due, '+628'),
    service.messageIdFor({ ...message, recipientJid: '629@s.whatsapp.net' }, due, '+628'),
    service.messageIdFor({ ...message, messageText: 'hi ' }, due, '+628'),
    service.messageIdFor(message, new Date(due.getTime() + 1), '+628'),
    service.messageIdFor(message, due, '+629'),
  ];
  assert.equal(new Set([id, ...others]).size, 6);
});

test('the id is the same even if everything we wrote about the first try is gone', async () => {
  const id = add(me, 'hi');
  const before = row(id);
  await tick();
  // A power cut can take the last few writes with it.
  db.delete(sentMessages).run();
  set(id, before);
  await tick();
  assert.equal(sent().length, 2);
  assert.equal(ids().size, 1);
});

test('every occurrence of a repeat gets its own id', async () => {
  const id = add(me, 'daily', { cron: DAILY });
  await tick();
  makeDue(id);
  await tick();
  assert.equal(ids().size, 2);
  assert.deepEqual(logOf(id).map((l) => l.waMessageId), [...ids()]);
});

test('what comes due while a repeat is going out is not skipped, what it was held for is', () => {
  const cases: Array<[due: string, started: string, next: string]> = [
    ['02:00:00', '02:00:05', '02:01:00'],
    // Stuck for 45 seconds, and the next one came due meanwhile.
    ['02:00:00', '02:00:50', '02:01:00'],
    // Held for two hours.
    ['02:00:00', '04:00:05', '04:01:00'],
  ];
  const at = (time: string) => new Date(`2020-01-15T${time}Z`);
  for (const [due, started, next] of cases) {
    const id = add(me, 'every minute', { cron: '* * * * *', nextRunAt: at(due) });
    const attempt = service.startAttempt(row(id), '+628', at(started))!;
    service.finishAttempt(attempt, null);
    assert.equal(row(id).nextRunAt.toISOString(), at(next).toISOString());
  }
});

test('a failed try that is then edited goes out under a new id, and back under the old', async () => {
  const id = add(me, 'v1');
  onSend = fail('boom');
  await tick();
  assert.equal(row(id).retryCount, 1);
  service.updateActive(me, id, { messageText: 'v2' });
  assert.equal(row(id).retryCount, 0, 'the new version gets all of its tries');
  await tick();
  service.updateActive(me, id, { messageText: 'v1' });
  await tick();
  assert.deepEqual(texts(), ['v1', 'v2', 'v1']);
  assert.equal(sent()[0]!.id, sent()[2]!.id);
  assert.notEqual(sent()[0]!.id, sent()[1]!.id);
});

test('cancel, then undo: the retry of a timed-out try keeps its id', async () => {
  for (const cron of [undefined, DAILY]) {
    await clear();
    const id = add(me, 'hi', { cron });
    onSend = never;
    await tick();
    assert.equal(logOf(id)[0]!.error, 'send_timeout');
    stopped.cancel(me, id);
    stopped.undoCancel(me, id);
    onSend = () => undefined;
    await nextConnection();
    retryNow(id);
    await tick();
    assert.equal(sent().length, 2);
    assert.equal(ids().size, 1);
  }
});

test('cancel, then resume: a repeat starts over with a new id', async () => {
  const id = add(me, 'daily', { cron: DAILY });
  onSend = never;
  await tick();
  stopped.cancel(me, id);
  stopped.resume(me, id);
  assert.equal(row(id).retryCount, 0);
  onSend = () => undefined;
  await nextConnection();
  makeDue(id);
  await tick();
  assert.equal(sent().length, 2);
  assert.equal(ids().size, 2);
});

test('whatever the previous release left behind, a new message has a new id', async () => {
  // It knows none of the new columns. This is all its own statements write.
  const old = {
    edit: (id: string) =>
      sqlite
        .prepare('update scheduled_messages set message_text = ?, updated_at = ? where id = ?')
        .run('v2', Date.now(), id),
    sent: (id: string) =>
      sqlite
        .prepare(
          `update scheduled_messages set picked_at = null, last_run_at = ?, last_status = 'sent',
             retry_count = 0, next_run_at = ? where id = ?`,
        )
        .run(Date.now(), Date.now() - 1000, id),
  };
  for (const what of ['edit', 'sent'] as const) {
    await clear();
    const id = add(me, 'v1', { cron: DAILY });
    onSend = never; // It went out, but we never heard.
    await tick();
    old[what](id);
    onSend = () => undefined;
    await nextConnection();
    retryNow(id);
    await tick();
    assert.equal(sent().length, 2, what);
    assert.equal(ids().size, 2, what);
  }
});

test('a clock set back does not repeat the occurrence', async () => {
  const realNow = Date.now;
  const id = add(me, 'daily', { cron: DAILY });
  // Due at 09:00:00 sharp, then the clock goes back to a minute before.
  const nine = new Date('2030-01-15T02:00:00Z');
  set(id, { nextRunAt: nine });
  const attempt = service.startAttempt(row(id), '+628', nine)!;
  Date.now = () => nine.getTime() - MINUTE;
  try {
    service.finishAttempt(attempt, null);
  } finally {
    Date.now = realNow;
  }
  assert.equal(row(id).nextRunAt.toISOString(), '2030-01-16T02:00:00.000Z');

  // And if the row does come up again, the log knows better.
  set(id, { nextRunAt: nine });
  assert.equal(service.startAttempt(row(id), '+628', nine), null);
  assert.equal(logOf(id).length, 1);
  assert.equal(row(id).nextRunAt.toISOString(), '2030-01-16T02:00:00.000Z');
});

// A send that hangs, and connections that go away

test('a send that never settles is given up, and tried again under the same id', async () => {
  const id = add(me, 'stuck');
  onSend = never;
  const stuckOn = socketOf(me);
  await tick();
  assert.deepEqual(outcomes(id), [['failed', 'send_timeout', null]]);
  assert.equal(row(id).retryCount, 1);

  // The old connection is closed for good, so the try can't wake up later.
  await until('a new connection', () => online(me));
  assert.equal(stuckOn.closed, true);
  assert.notEqual(socketOf(me), stuckOn);

  onSend = () => undefined;
  retryNow(id);
  await tick();
  assert.deepEqual(outcomes(id).at(-1), ['sent', null, null]);
  assert.equal(sent().length, 2);
  assert.equal(ids().size, 1);
});

test('a connection that closes during a send ends the wait at once', async () => {
  wa.sendTimeoutMs = 60_000;
  const id = add(me, 'hi');
  onSend = (_, socket) => {
    setTimeout(() => void socket.end(), 10);
    return never();
  };
  await tick();
  assert.deepEqual(outcomes(id), [['failed', 'connection_lost', null]]);

  onSend = () => undefined;
  await wa.connect(me);
  retryNow(id);
  await tick();
  assert.equal(sent().length, 2);
  assert.equal(ids().size, 1);
  assert.equal(row(id).isActive, false);
});

test('a logout during a send ends the wait at once', async () => {
  wa.sendTimeoutMs = 60_000;
  const id = add(me, 'hi');
  onSend = never;
  poller.tick();
  await until('the send', () => sent().length === 1);
  await wa.disconnect(me, { logout: true });
  await idle();
  assert.deepEqual(outcomes(id), [['failed', 'connection_lost', null]]);
});

test('a socket replaced during a send does not take the new one with it', async () => {
  const id = add(me, 'hi');
  wa.sendTimeoutMs = 60_000;
  onSend = async () => {
    await wa.openSocket(wa.handles.get(me));
    await never();
  };
  await tick();
  assert.equal(logOf(id)[0]!.error, 'connection_lost');
  await nextConnection();
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1]!.closed, false);
});

test('a stuck send does not hide that another device took the connection over', async () => {
  add(me, 'stuck');
  onSend = (_, socket) => {
    // Baileys has begun to close it, and will say why in a moment.
    socket.startClosing();
    setTimeout(() => socket.finishClosing({ output: { statusCode: 440 } }), 120);
    return never();
  };
  await tick();
  await until('the reason', () => wa.getSnapshot(me).status === 'disconnected');
  const { reconnectTimer, openPromise } = wa.handles.get(me);
  assert.deepEqual([reconnectTimer, openPromise], [null, null], 'it would fight the other device');
  assert.equal(sockets.length, 1);
});

test('a user whose sends keep getting stuck reconnects ever more slowly', async () => {
  onSend = never;
  wa.sendTimeoutMs = 5;
  const h = wa.handles.get(me);
  const left: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    add(me, 'stuck');
    await tick();
    await until('the stuck connection to close', () => h.sock === null);
    left.push(h.reconnectTimer?._idleTimeout ?? 0);
    if (h.reconnectTimer) clearTimeout(h.reconnectTimer);
    h.reconnectTimer = null;
    if (i < 7) await wa.openSocket(h);
    await until('the next connection', () => i === 7 || online(me));
  }
  assert.deepEqual(left, [1, 2, 4, 8, 16, 32, 60, 0].map((s) => s * 1000));
  assert.equal(h.status, 'failed', 'and then it is left to the supervisor');

  // One message that gets through, and the connection is fine again.
  await wa.openSocket(h);
  await until('the next connection', () => online(me));
  onSend = () => undefined;
  db.delete(scheduledMessages).run();
  add(me, 'through');
  await tick();
  assert.equal(h.stuckSends, 0);
});

test('after a 405, whoever connects next looks the WhatsApp Web version up again', async () => {
  let revision = 100;
  let lookups = 0;
  const offline = globalThis.fetch;
  globalThis.fetch = async () => {
    lookups += 1;
    return new Response(`"client_revision":${revision}`);
  };
  const refused = { output: { statusCode: 405 } };
  const h = wa.handles.get(me);
  const versions = () => sockets.map((s) => s.config.version?.[2]);
  try {
    await reconnect();
    assert.equal(versions().at(-1), 100);

    // A connection that is replaced because a send got stuck.
    autoOpen = false;
    onSend = never;
    add(me, 'stuck');
    revision = 200;
    await tick();
    await until('its replacement', () => sockets.length === 3);
    assert.equal(versions().at(-1), 100, 'kept for as long as it is accepted');
    await socketOf(me).end(refused);
    assert.equal(h.stuckSends, 1, 'a refused version is not a stuck send');
    await wa.openSocket(h);
    assert.equal(versions().at(-1), 200);

    // A connection for a code to link with.
    revision = 300;
    const other = addUser();
    const code = wa.linkWithCode(other, { e164: '+6281234567890', jid: '6281234567890@s.whatsapp.net' });
    await until('its connection', () => wa.handles.get(other)?.sock);
    await Promise.all([assert.rejects(code), socketOf(other).end(refused)]);
    await wa.openSocket(wa.handles.get(other));
    assert.equal(versions().at(-1), 300);
    assert.equal(lookups, 3);
  } finally {
    globalThis.fetch = offline;
  }
});

test('a disconnect while the version is looked up leaves no connection behind', async () => {
  const offline = globalThis.fetch;
  let answer: (() => void) | null = null;
  globalThis.fetch = () =>
    new Promise((resolve) => {
      answer = () => resolve(new Response('"client_revision":400'));
    });
  try {
    // Make it look: the version so far has been refused.
    await socketOf(me).end({ output: { statusCode: 405 } });
    const before = sockets.length;
    const opening = wa.openSocket(wa.handles.get(me));
    await until('the lookup', () => answer !== null);
    const leaving = wa.disconnect(me, { logout: false });
    answer!();
    await Promise.all([opening, leaving]);
    assert.equal(sockets.length, before);
    assert.equal(wa.getSnapshot(me).status, 'disconnected');
  } finally {
    globalThis.fetch = offline;
  }
});

test('a new connection waits for everything the old one is still writing', async () => {
  const h = wa.handles.get(me);
  const { keys } = socketOf(me).config.auth;
  await until('the saves of opening it', () => h.credSaves.size === 0);
  const written = keys.set({ 'lid-mapping': { a: 'b' } });
  assert.equal(h.credSaves.size, 1, 'keys count as well');
  await written;
  await until('it to be written', () => h.credSaves.size === 0);

  let stored = () => {};
  void wa.trackSave(h, new Promise<void>((resolve) => (stored = resolve)));
  await socketOf(me).end();
  const opening = wa.openSocket(h);
  await assertPending(opening);
  assert.equal(sockets.length, 1);
  stored();
  await opening;
  assert.equal(sockets.length, 2);

  // From here on the folder belongs to the new one.
  const file = `${process.env.SESSIONS_DIR}/${me}/lid-mapping-late.json`;
  await keys.set({ 'lid-mapping': { late: 'x' } });
  assert.equal(existsSync(file), false);
  await sockets[1]!.config.auth.keys.set({ 'lid-mapping': { late: 'x' } });
  assert.equal(existsSync(file), true);
});

test('connecting right after WhatsApp refused the login waits until that login is gone', async () => {
  let moved: (() => void) | null = null;
  wa.wipeAuthState = () => new Promise<void>((resolve) => (moved = resolve));
  try {
    await socketOf(me).end(REFUSED);
    // Only once saves still under way are done, which takes a slow machine a while.
    await until('the old login to be on its way out', () => moved !== null);
    const connecting = wa.connect(me);
    await assertPending(connecting);
    assert.equal(sockets.length, 1);
    moved!();
    await connecting;
    assert.equal(sockets.length, 2);
  } finally {
    delete wa.wipeAuthState;
  }
});

test('without word that we have heard everything, a retry waits 10 minutes', async () => {
  const id = add(me, 'hi');
  onSend = never;
  autoOpen = false;
  await tick();
  await nextConnection();
  sockets[1]!.open(false);
  onSend = () => undefined;
  retryNow(id);
  await tick();
  assert.equal(sent().length, 1);
  wa.handles.get(me).lastOpenAt -= 10 * MINUTE;
  await tick();
  assert.equal(sent().length, 2);
});

test('a retry waits for the receipts we missed while we were away', async () => {
  const id = add(me, 'hi');
  onSend = never;
  autoOpen = false;
  await tick();
  await nextConnection();
  wa.catchUpMs = HOUR;
  sockets[1]!.open(false);
  onSend = () => undefined;
  retryNow(id);
  // Something that was never tried doesn't have to wait.
  add(me, 'new');
  await tick();
  assert.deepEqual(texts(), ['hi', 'new']);

  // WhatsApp says that was all, but Baileys is still working through it. The first
  // copy had arrived after all.
  sockets[1]!.catchUp();
  await tick();
  assert.equal(sent('hi').length, 1);
  sockets[1]!.receipt(sent()[0]!.id, 'delivered');
  wa.catchUpMs = 0;
  await tick();
  assert.equal(sent('hi').length, 1);
  assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);
  assert.equal(row(id).isActive, false);
  assert.equal(row(id).lastStatus, 'sent');
  assert.equal(row(id).lastError, null);
});

test('on a link that never holds for long, a retry and a repeat wait 15 minutes at most', async () => {
  await confirmSomething();
  const lost = add(me, 'lost');
  await tick();
  wa.catchUpMs = HOUR;
  const failed = add(me, 'failed');
  onSend = fail('no');
  await tick();
  onSend = () => undefined;
  await reconnect();
  const at = (ago: number) => new Date(Date.now() - ago);
  const log = (id: string) => eq(sentMessages.scheduledMessageId, id);
  set(failed, { retryAt: at(14 * MINUTE) });
  db.update(sentMessages).set({ sentAt: at(14 * MINUTE) }).where(log(lost)).run();
  await tick();
  assert.deepEqual([sent('failed').length, sent('lost').length], [1, 1]);

  set(failed, { retryAt: at(15 * MINUTE) });
  db.update(sentMessages).set({ sentAt: at(15 * MINUTE + 1) }).where(log(lost)).run();
  await tick();
  assert.deepEqual([sent('failed').length, sent('lost').length], [2, 2]);
  // Counted from the last time, not from the first.
  await reconnect();
  await tick();
  assert.equal(sent('lost').length, 2);
});

// What WhatsApp says afterwards

test('accepted, delivered and read: status only moves forward, and read is not kept', async () => {
  const id = add(me, 'hi');
  await tick();
  const waId = sent()[0]!.id;
  const status = () => logOf(id)[0]!.deliveryStatus;
  assert.equal(status(), null);
  socketOf(me).ack(waId);
  assert.equal(status(), 'accepted');
  socketOf(me).receipt(waId, 'delivered');
  assert.equal(status(), 'delivered');
  const at = logOf(id)[0]!.deliveryAt!.getTime();
  await nextMs();
  socketOf(me).receipt(waId, 'read');
  socketOf(me).receipt(waId, 'accepted');
  socketOf(me).ack(waId);
  assert.equal(status(), 'delivered');
  assert.equal(logOf(id)[0]!.deliveryAt!.getTime(), at);
  assert.equal(logOf(id).length, 1);
});

test('read without a delivery receipt before it is stored as delivered', async () => {
  const id = add(me, 'hi');
  await tick();
  socketOf(me).receipt(sent()[0]!.id, 'read');
  assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);
});

test('a receipt that Baileys folded into the message itself counts too', async () => {
  const id = add(me, 'hi');
  await tick();
  const key = { id: sent()[0]!.id, fromMe: true, remoteJid: JID };
  socketOf(me).ev.emit('messages.upsert', { messages: [{ key, status: 1 }], type: 'append' });
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
  socketOf(me).ev.emit('messages.upsert', { messages: [{ key, status: 3 }], type: 'append' });
  assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);
});

test('an answer settles a send that Baileys never finishes, and keeps the connection', async () => {
  for (const [how, expected] of [
    ['ack', ['sent', null, 'accepted']],
    ['receipt', ['sent', null, 'delivered']],
    ['rejection', ['failed', 'wa_rejected', 'rejected']],
  ] as const) {
    await clear();
    const id = add(me, 'hi');
    onSend = ({ id: waId }, socket) => {
      if (how === 'ack') socket.ack(waId);
      else if (how === 'receipt') socket.receipt(waId, 'delivered');
      else socket.ack(waId, '463');
      return never();
    };
    await tick();
    assert.deepEqual(outcomes(id), [expected], how);
    assert.equal(row(id).isActive, false);
    assert.equal(row(id).pickedAt, null);
    // Longer than a send may take here. That timer would go off first, however slow
    // the machine is.
    await wait(100);
    assert.equal(sockets.length, 1, 'the connection is fine');
    assert.equal(online(me), true);
    await tick();
    assert.equal(sent().length, 1);
  }
});

test('a rejection is a failure, on the log and on the schedule, and is not retried', async () => {
  for (const cron of [undefined, DAILY]) {
    for (const early of [false, true]) {
      await clear();
      const id = add(me, 'hi', { cron });
      if (early) onSend = ({ id: waId }, socket) => socket.ack(waId, '463');
      await tick();
      if (!early) socketOf(me).ack(sent()[0]!.id, '463');
      await tick();
      assert.deepEqual(outcomes(id), [['failed', 'wa_rejected', 'rejected']]);
      assert.equal(row(id).lastStatus, 'failed');
      assert.equal(row(id).lastError, 'wa_rejected');
      assert.equal(row(id).isActive, Boolean(cron));
      assert.equal(sent().length, 1);
      if (cron) assert.ok(row(id).nextRunAt.getTime() > Date.now());
      // An accept can't undo it. That it arrived can.
      socketOf(me).ack(sent()[0]!.id);
      assert.equal(logOf(id)[0]!.status, 'failed');
      socketOf(me).receipt(sent()[0]!.id, 'delivered');
      assert.equal(logOf(id)[0]!.status, 'sent');
      assert.equal(row(id).lastStatus, 'sent');
    }
  }
});

test('a late rejection leaves a schedule alone that has run again since', async () => {
  const id = add(me, 'daily', { cron: DAILY });
  await tick();
  await nextMs();
  makeDue(id);
  await tick();
  socketOf(me).ack(sent()[0]!.id, '479');
  assert.deepEqual(logOf(id).map((l) => l.status), ['failed', 'sent']);
  assert.equal(row(id).lastStatus, 'sent');
});

test('once WhatsApp has a message, an error is about a copy of it', async () => {
  const id = add(me, 'hi');
  await tick();
  const waId = sent()[0]!.id;
  // For one of their devices.
  socketOf(me).ack(waId, '479', '628111222333:5@s.whatsapp.net');
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
  // For all of them.
  socketOf(me).ack(waId);
  socketOf(me).ack(waId, '479');
  assert.deepEqual(outcomes(id), [['sent', null, 'accepted']]);
  socketOf(me).receipt(waId, 'delivered');
  socketOf(me).ack(waId, '479');
  assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);
});

test('a confirmation during the wait for a retry calls the retry off', async () => {
  const id = add(me, 'daily', { cron: DAILY });
  onSend = never;
  await tick();
  await nextConnection();
  assert.equal(row(id).retryCount, 1);
  socketOf(me).receipt(sent()[0]!.id, 'delivered');
  assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);
  assert.equal(row(id).retryCount, 0);
  assert.equal(row(id).retryAt, null);
  assert.ok(row(id).nextRunAt.getTime() > Date.now());
  assert.equal(row(id).isActive, true);
});

test('a confirmation after we gave up turns the failure into a success', async () => {
  const id = add(me, 'hi');
  onSend = fail('boom');
  for (let i = 0; i < 3; i += 1) {
    retryNow(id);
    await tick();
  }
  assert.equal(row(id).lastStatus, 'failed');
  socketOf(me).receipt(sent()[0]!.id, 'delivered');
  assert.deepEqual(logOf(id).map((l) => l.status), ['failed', 'failed', 'sent']);
  assert.equal(row(id).lastStatus, 'sent');
  assert.equal(row(id).lastError, null);
  assert.equal(row(id).isActive, false);
});

test('a confirmation of the old version leaves the edited one to go out', async () => {
  const id = add(me, 'v1');
  onSend = never;
  await tick();
  await nextConnection();
  service.updateActive(me, id, { messageText: 'v2' });
  socketOf(me).receipt(sent()[0]!.id, 'delivered');
  assert.equal(row(id).isActive, true);
  onSend = () => undefined;
  await tick();
  assert.deepEqual(texts(), ['v1', 'v2']);
  assert.deepEqual(logOf(id).map((l) => [l.messageTextSnapshot, l.status]), [
    ['v1', 'sent'],
    ['v2', 'sent'],
  ]);
});

test('a confirmation after a cancel settles the row but leaves it cancelled', async () => {
  for (const cron of [undefined, DAILY]) {
    await clear();
    const id = add(me, 'hi', { cron });
    onSend = never;
    await tick();
    await nextConnection();
    stopped.cancel(me, id);
    socketOf(me).receipt(sent()[0]!.id, 'delivered');
    assert.equal(row(id).isActive, false);
    assert.equal(row(id).lastStatus, 'sent');
    if (cron) {
      // Undo now means the next occurrence, not a second copy of this one.
      stopped.undoCancel(me, id);
      assert.ok(row(id).nextRunAt.getTime() > Date.now());
    } else {
      assert.throws(() => stopped.undoCancel(me, id), { code: 'conflict' });
    }
    await tick();
    assert.equal(sent().length, 1);
  }
});

test("answers about anyone else's messages change nothing and cost nothing", async () => {
  const other = await addOnlineUser();
  const id = add(me, 'hi');
  await tick();
  const waId = sent()[0]!.id;
  // Another user can't touch it, not even with the right id.
  socketOf(other).ack(waId, '463');
  assert.equal(delivery.recordDelivery(other, waId, 'rejected'), false);
  // A receipt for a message we received says nothing about one we sent.
  socketOf(me).receipt(waId, 'read', false);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);

  // Typed on the user's phone: never reaches the database.
  const prepare = sqlite.prepare;
  let queries = 0;
  sqlite.prepare = ((sql: string) => ((queries += 1), prepare.call(sqlite, sql))) as any;
  try {
    for (let i = 0; i < 100; i += 1) socketOf(me).receipt(`3A${i}AC0FFEE`, 'read');
    socketOf(me).ev.emit('messages.update', [{ key: { fromMe: true }, update: {} }]);
    socketOf(me).ws.emit('CB:ack,class:message', { tag: 'ack', attrs: {} });
  } finally {
    sqlite.prepare = prepare;
  }
  assert.equal(queries, 0);
});

test('an answer the database refuses is stored later', async () => {
  const [a, b] = [add(me, 'a'), add(me, 'b')];
  await tick();
  const [first, second] = [sent('a')[0]!.id, sent('b')[0]!.id];
  await whileRefusing('UPDATE ON sent_messages', async () => {
    socketOf(me).ack(first, '463');
    socketOf(me).receipt(second, 'delivered');
    socketOf(me).ack(second);
    await tick();
  });
  assert.equal(online(me), true);
  assert.deepEqual([outcomes(a), outcomes(b)], [[['sent', null, null]], [['sent', null, null]]]);
  await tick();
  assert.deepEqual(outcomes(a), [['failed', 'wa_rejected', 'rejected']]);
  assert.deepEqual(outcomes(b), [['sent', null, 'delivered']], 'the later "accepted" is no news');
});

// No answer

test('no answer at all is no reason to send again while the connection is open', async () => {
  await confirmSomething();
  const id = add(me, 'hi');
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(sent('hi').length, 1);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
});

test('a connection that closed without answering: sent again under the same id', async () => {
  await confirmSomething();
  const id = add(me, 'hi');
  await tick();
  for (let copies = 2; copies <= 4; copies += 1) {
    await reconnect();
    await tick();
    await tick();
    assert.equal(sent('hi').length, copies, 'once per connection');
    assert.deepEqual(outcomes(id), [['sent', null, null]]);
  }
  assert.equal(ids('hi').size, 1);

  // Three times is enough. It may still be the answers that don't reach us.
  await reconnect();
  await tick();
  assert.equal(sent('hi').length, 4);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);

  // They do. Nobody knows where this one is, so it can't stay under Sent.
  await confirmSomething();
  await tick();
  assert.equal(sent('hi').length, 4);
  assert.deepEqual(outcomes(id), [['failed', 'unconfirmed', null]]);
  assert.equal(row(id).lastStatus, 'failed');
  assert.equal(row(id).lastError, 'unconfirmed');
  assert.deepEqual(history.listFailed(me).items.map((x) => x.attempts), [1]);

  // Unless WhatsApp says so after all.
  socketOf(me).receipt(sent('hi')[0]!.id, 'delivered');
  assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);
  assert.equal(row(id).lastStatus, 'sent');
});

test('no message is called unconfirmed while no answers come at all', async () => {
  await confirmSomething();
  const rows = Array.from({ length: 4 }, (_, i) => add(me, `m${i}`));
  await tick();
  for (let i = 0; i < 5; i += 1) {
    await reconnect();
    await tick();
  }
  assert.equal(sent('m0').length, 4);
  for (const id of rows) assert.deepEqual(outcomes(id), [['sent', null, null]]);
});

test('one that can neither go out again nor be given up is not in the way of others', async () => {
  await confirmSomething();
  const edited = add(me, 'edited', { cron: DAILY });
  await tick();
  add(me, 'lost');
  await tick();
  service.updateActive(me, edited, { messageText: 'new' });
  await reconnect();
  await tick();
  assert.deepEqual(socketOf(me).sent.map((s) => s.text), ['lost']);
});

test('what was lost before days without a connection is still called unconfirmed', async () => {
  const old = add(me, 'old', { ago: 5 * HOUR });
  await tick();
  later(old, 6 * 24 * HOUR);
  await reconnect();
  await confirmSomething();
  await tick();
  assert.equal(sent('old').length, 1);
  assert.deepEqual(outcomes(old), [['failed', 'unconfirmed', null]]);
});

test('one that may still go out again is not given up, whatever came after it', async () => {
  const id = add(me, 'lost');
  await tick();
  await confirmSomething();
  await reconnect();
  await tick();
  assert.equal(sent('lost').length, 2);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
});

test('one that was sent while the clock was ahead is not forgotten', async () => {
  await confirmSomething();
  const id = add(me, 'hi');
  await tick();
  later(id, -20 * MINUTE);
  await reconnect();
  await tick();
  await tick();
  assert.equal(socketOf(me).sent.length, 1);
});

test('everything a dead link swallowed goes out again, in order', async () => {
  await confirmSomething();
  for (let i = 0; i < 5; i += 1) add(me, `m${i}`, { ago: 10_000 - i });
  await tick();
  await reconnect();
  await tick();
  assert.deepEqual(socketOf(me).sent.map((s) => s.text), ['m0', 'm1', 'm2', 'm3', 'm4']);
});

test('one that can not be sent again right now is not forgotten', async () => {
  await confirmSomething();
  const id = add(me, 'hi');
  await tick();
  await reconnect();
  // Counting it fails, so it doesn't go out.
  await whileRefusing('UPDATE ON sent_messages', tick);
  assert.equal(sent('hi').length, 1);
  // It goes out, but gets stuck.
  onSend = never;
  await tick();
  assert.equal(sent('hi').length, 2);
  assert.ok(logOf(id)[0]!.repeatedAt, 'it may have left');
  onSend = () => undefined;
  await nextConnection();
  await tick();
  assert.equal(sent('hi').length, 3);
});

test('one that could not go out again is tried again on the same connection', async () => {
  await confirmSomething();
  const once = add(me, 'fails once');
  const always = add(me, 'always fails');
  await tick();
  await reconnect();
  const socket = socketOf(me);
  const { getUSyncDevices } = socket;
  let lookups = 0;
  socket.getUSyncDevices = async (jids) => {
    lookups += 1;
    return lookups === 2 ? getUSyncDevices.call(socket, jids) : [];
  };
  await tick();
  assert.deepEqual(socket.sent.map((s) => s.text), ['fails once']);
  assert.deepEqual([logOf(once)[0]!.repeats, logOf(always)[0]!.repeats], [2, 3]);
  assert.equal(lookups, 5);
  assert.deepEqual(outcomes(always), [['sent', null, null]]);

  socket.getUSyncDevices = getUSyncDevices;
  await confirmSomething();
  await tick();
  assert.deepEqual(outcomes(always), [['failed', 'unconfirmed', null]]);
});

test('counted before it goes out, so a crash can not make it one more', async () => {
  await confirmSomething();
  const id = add(me, 'hi');
  await tick();
  await reconnect();
  let counted: number | null = null;
  onSend = () => {
    counted = logOf(id)[0]!.repeats;
  };
  await tick();
  assert.equal(counted, 1);
});

test('an unanswered message is not sent again when it should not be', async () => {
  // And once WhatsApp has answered for a later one it is over, except where that
  // isn't for us to say.
  const stays = ['wiped', 'disabled', 'answer', 'receipt'];
  const reasons: Record<string, (id: string, waId: string) => unknown> = {
    'its receipt came first': (_, waId) => socketOf(me).receipt(waId, 'delivered'),
    'the user cancelled it': (id) => stopped.cancel(me, id),
    'the user cancelled and resumed it': (id) => {
      stopped.cancel(me, id);
      stopped.resume(me, id);
    },
    'the user moved it': (id) => service.updateActive(me, id, { cronExpression: '0 10 * * *' }),
    'the user changed the text': (id) => service.updateActive(me, id, { messageText: 'new' }),
    'the text was changed by the previous release': (id) => set(id, { messageText: 'new' }),
    'it was cancelled by the previous release': (id) => set(id, { isActive: false }),
    'the user deleted it': (id) => {
      stopped.cancel(me, id);
      stopped.deleteStopped(me, id);
    },
    'the user wiped their history': (id) =>
      db.delete(sentMessages).where(eq(sentMessages.scheduledMessageId, id)).run(),
    'the user was disabled': () =>
      db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, me)).run(),
    'WhatsApp has never answered anything': () =>
      db.update(sentMessages).set({ deliveryStatus: null }).run(),
    'WhatsApp has stopped answering': () => {
      const [last] = db.select().from(sentMessages).where(eq(sentMessages.userId, me)).all();
      for (let i = 0; i < 20; i += 1) {
        const line = { ...last!, id: randomUUID(), sentAt: new Date(), deliveryStatus: null };
        db.insert(sentMessages).values(line).run();
      }
    },
  };
  for (const [reason, happens] of Object.entries(reasons)) {
    await clear();
    await confirmSomething();
    const id = add(me, 'daily', { cron: DAILY });
    await tick();
    await nextMs();
    await reconnect();
    happens(id, sent('daily')[0]!.id);
    await tick();
    assert.equal(sent('daily').length, 1, reason);
    if (stays.some((word) => reason.includes(word))) continue;
    assert.deepEqual(outcomes(id).slice(0, 1), [['sent', null, null]], reason);
    await confirmSomething();
    await tick();
    assert.equal(sent('daily').length, 1, reason);
    assert.deepEqual(outcomes(id).slice(0, 1), [['failed', 'unconfirmed', null]], reason);
  }
});

test('nor when it is more than 6h late by then, however late it first went out', async () => {
  await confirmSomething();
  const late = add(me, 'late', { ago: 6 * HOUR - MINUTE });
  await tick();
  assert.equal(sent('late').length, 1);
  later(late, MINUTE);
  await reconnect();
  await confirmSomething();
  await tick();
  assert.equal(sent('late').length, 1);
  assert.equal(logOf(late)[0]!.error, 'unconfirmed');
});

test('it is still sent again when only the next occurrence has run since', async () => {
  await confirmSomething();
  const id = add(me, 'often', { cron: DAILY });
  await tick();
  await reconnect();
  makeDue(id);
  await tick();
  assert.equal(sent('often').length, 3);
  assert.equal(ids('often').size, 2);
});

test('nothing goes out for another WhatsApp account than it was meant to', async () => {
  for (const how of ['logout', 'unlinked']) {
    await clear();
    await switchAccounts(how);
  }
});

async function switchAccounts(how: string): Promise<void> {
  await confirmSomething();
  const unanswered = add(me, 'unanswered');
  await tick();
  const stuck = add(me, 'stuck');
  onSend = never;
  await tick();
  onSend = () => undefined;
  const first = sent('stuck')[0]!.id;

  await nextConnection();
  if (how === 'logout') await wa.disconnect(me, { logout: true });
  else await socketOf(me).end(REFUSED);
  assert.equal(wa.getSnapshot(me).status, 'logged_out');
  account = '628777000222';
  await wa.connect(me);
  await until('the new account', () => online(me));
  await nextMs();
  retryNow(stuck);
  await tick();
  // Not again from a number that never sent it. And as nobody will ever hear of it
  // now, it can't stay under Sent.
  await confirmSomething();
  await tick();
  assert.equal(sent('unanswered').length, 1);
  assert.deepEqual(outcomes(unanswered), [['failed', 'unconfirmed', null]]);
  // This one is still to be sent, and to the new number it is a new message.
  assert.equal(sent('stuck').length, 2);
  assert.notEqual(sent('stuck')[1]!.id, first);
}

test('nothing new goes out once a disconnect has begun', async () => {
  let release: (() => void) | null = null;
  socketOf(me).logout = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const leaving = wa.disconnect(me, { logout: true });
  await until('the logout to be under way', () => release !== null);
  add(me, 'hi');
  await tick();
  assert.deepEqual(sent(), []);
  release!();
  await leaving;
});

// Giving a message out again

test("Baileys gets the text of a message only for the chat it went to", async () => {
  const other = await addOnlineUser();
  add(me, 'secret');
  await tick();
  const { id } = sent()[0]!;
  const text = { extendedTextMessage: { text: 'secret' } };
  const ask = (userId: string, key: object) => socketOf(userId).config.getMessage(key);
  assert.deepEqual(await ask(me, { id, fromMe: true, remoteJid: JID }), text);
  assert.deepEqual(await ask(me, { id, fromMe: true, remoteJid: '628111222333:4@s.whatsapp.net' }), text);
  assert.equal(await ask(me, { id, fromMe: true, remoteJid: '629@s.whatsapp.net' }), undefined);
  assert.equal(await ask(me, { id, fromMe: true, remoteJid: '1-2@g.us' }), undefined);
  // The same people under the ids WhatsApp uses internally.
  socketOf(me).lids.set('55@lid', '628111222333:0@s.whatsapp.net').set('66@lid', '629:0@s.whatsapp.net');
  assert.deepEqual(await ask(me, { id, fromMe: true, remoteJid: '55@lid' }), text);
  assert.equal(await ask(me, { id, fromMe: true, remoteJid: '66@lid' }), undefined);
  assert.deepEqual(await ask(me, { id, fromMe: true, remoteJid: '77@lid' }), text, 'can’t tell');

  assert.equal(await ask(other, { id, fromMe: true, remoteJid: JID }), undefined);
  assert.equal(await ask(me, { id, fromMe: false, remoteJid: JID }), undefined);
  assert.equal(await ask(me, { id: '3EB0NOPE', fromMe: true, remoteJid: JID }), undefined);
});

// Our own database, shutdown and restart

test('a late "it failed" of our own does not overrule what WhatsApp said', () => {
  const id = add(me, 'hi');
  const attempt = service.startAttempt(row(id), '+628')!;
  delivery.recordDelivery(me, attempt.waMessageId!, 'accepted');
  service.finishAttempt(attempt, 'send_timeout');
  assert.deepEqual(outcomes(id), [['sent', null, 'accepted']]);
  assert.equal(row(id).isActive, false);
});

test('a message is not called missed while it is going out', async () => {
  const id = add(me, 'hi', { ago: 6 * HOUR - 1000 });
  service.startAttempt(row(id), '+628');
  assert.equal(await service.expireOverdue(new Date(Date.now() + 2000)), 0);
  assert.equal(logOf(id).length, 1);
});

test('a try that can not be logged first does not go out', async () => {
  const id = add(me, 'hi');
  await whileRefusing('INSERT ON sent_messages', tick);
  assert.deepEqual(sent(), []);
  assert.equal(row(id).pickedAt, null);
  await tick();
  assert.equal(sent().length, 1);
});

test('failing to record a sent message does not send it again, or anything after it', async () => {
  const other = await addOnlineUser();
  const id = add(me, 'once', { cron: DAILY, ago: 2000 });
  add(me, 'after');
  let refused = 0;
  sqlite.function('refused_once_more', () => (refused += 1));
  const what = `UPDATE ON sent_messages WHEN old.user_id = '${me}' AND refused_once_more()`;
  await whileRefusing(what, async () => {
    poller.tick();
    await until('the send', () => sent().length === 1);
    add(other, 'theirs');
    poller.tick();
    await until('theirs', () => sent('theirs').length === 1);
    const before = refused;
    await until('a few more attempts at recording it', () => refused >= before + 3);
    assert.deepEqual(texts(), ['once', 'theirs']);
  });
  await idle();
  assert.deepEqual([sent('once').length, sent('after').length], [1, 1]);
  assert.deepEqual(outcomes(id), [['sent', null, null]]);
  assert.equal(row(id).pickedAt, null);
  assert.ok(row(id).nextRunAt.getTime() > Date.now());
});

test('a shutdown leaves the rest of the queue as it was', async () => {
  const queue = [1, 2, 3].map((n) => add(me, `m${n}`, { ago: 10_000 - n }));
  const before = queue.slice(1).map(row);
  onSend = () => void poller.stop();
  await tick();
  assert.equal(sent().length, 1);
  assert.deepEqual(outcomes(queue[0]!), [['sent', null, null]]);
  assert.deepEqual(queue.slice(1).map(row), before);
});

test('a shutdown does not wait for a stuck send, and the next start goes on from there', async () => {
  wa.sendTimeoutMs = 60_000;
  const id = add(me, 'stuck');
  onSend = never;
  poller.tick();
  await until('the send to start', () => sent().length === 1);
  const start = performance.now();
  await poller.stop();
  assert.ok(performance.now() - start < 5_000);

  // The process ends here. What the next one finds:
  assert.deepEqual(outcomes(id), [['failed', 'interrupted', null]]);
  assert.notEqual(row(id).pickedAt, null);
  assert.equal(service.closeInterrupted(), 1);
  assert.equal(row(id).pickedAt, null);
  assert.equal(row(id).retryCount, 1);
  await socketOf(me).end();
});

test('a database error at boot does not keep the scheduler from starting', async () => {
  const id = add(me, 'claimed', { pickedAt: new Date() });
  await whileRefusing('UPDATE ON scheduled_messages', () => poller.start());
  assert.notEqual(poller.interval, null);
  await until('the message', () => row(id).lastStatus === 'sent');
  await poller.stop();
});

test('a claim of the previous release is freed at boot', () => {
  const id = add(me, 'claimed', { pickedAt: new Date() });
  assert.equal(service.closeInterrupted(), 1);
  assert.equal(row(id).pickedAt, null);
  assert.equal(row(id).retryCount, 0);
  assert.equal(logOf(id).length, 0);
});

test('/api/health reports the scheduler, and survives it failing', async () => {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const health = async () => {
    const res = await realFetch(`http://127.0.0.1:${port}/api/health`);
    return { code: res.status, body: (await res.json()) as any };
  };
  try {
    await tick();
    await wa.disconnect(me, { logout: false });
    add(me, 'held');
    const { body } = await health();
    assert.equal(body.status, 'ok');
    // Anyone can read this, so it says that the scheduler runs, and nothing about
    // anybody's messages. Those numbers go to the log.
    const { lastStartedAt, lastCompletedAt } = body.scheduler;
    assert.deepEqual(body.scheduler, { lastStartedAt, lastCompletedAt });
    assert.ok(lastCompletedAt >= lastStartedAt);
    assert.deepEqual(poller.getLoad(), { sending: 0, overdue: 1 });

    const getStatus = poller.getStatus;
    poller.getStatus = fail('no');
    try {
      const broken = await health();
      assert.equal(broken.code, 200);
      assert.equal(broken.body.status, 'ok');
      assert.equal('scheduler' in broken.body, false);
    } finally {
      poller.getStatus = getStatus;
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

// Real processes, ended for real

type ChildReport = { sent: { id: string; text: string }[]; log: unknown[][]; found?: unknown };

/** Runs this file in a child process and returns the line it prints. */
function runChild(
  as: Role,
  dbName: string,
  killOnReport: boolean,
  flags: string[] = [],
): Promise<ChildReport> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [...flags, ...process.execArgv, fileURLToPath(import.meta.url), as],
      {
        env: {
          ...process.env,
          DATABASE_PATH: `${base}-${dbName}.db`,
          SESSIONS_DIR: `${base}-${dbName}-sessions`,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (killOnReport && out.includes('\n')) child.kill('SIGKILL');
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (killOnReport ? signal !== 'SIGKILL' : code !== 0) {
        reject(new Error(`child "${as}" ended with ${signal ?? code}`));
      } else resolve(JSON.parse(out));
    });
  });
}

function report(id: string, found?: unknown): void {
  const line: ChildReport = { sent: sent('once only'), log: outcomes(id), found };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/** Sends one message and is killed: during the send, or after it was logged as sent. */
async function childKilled(when: 'during' | 'after'): Promise<void> {
  await clear();
  // Linked a moment ago, which a real one isn't.
  await wa.settleCredSaves(wa.handles.get(me));
  await confirmSomething();
  const id = add(me, 'once only');
  wa.sendTimeoutMs = 60_000;
  onSend = () => {
    if (when === 'after') return undefined;
    report(id);
    return never();
  };
  await tick();
  report(id);
  await never();
}

/** What main.ts does at boot, on what the killed process left behind. */
async function childBoot(): Promise<void> {
  wa.catchUpMs = 0;
  poller.jitterMs = () => 1;
  const mine = eq(scheduledMessages.messageText, 'once only');
  const { id } = db.select().from(scheduledMessages).where(mine).get()!;
  await wa.restoreAll();
  poller.start();
  const found = [row(id).retryCount, row(id).pickedAt];
  retryNow(id);
  await until('it to go out', () => {
    void poller.tick();
    return sent().length > 0;
  });
  for (let i = 0; i < 3; i += 1) await tick();
  await poller.stop();
  report(id, found);
}

test('killed during a send: the next boot tries again under the same id', async () => {
  const before = await runChild('killed-sending', 'a', true);
  assert.equal(before.sent.length, 1);
  assert.deepEqual(before.log, [['failed', 'interrupted', null]]);

  const after = await runChild('boot', 'a', false);
  assert.deepEqual(after.found, [1, null], 'it counts as a try that failed');
  assert.deepEqual(after.sent, before.sent);
  assert.deepEqual(after.log, [
    ['failed', 'interrupted', null],
    ['sent', null, null],
  ]);
});

test('killed after an unanswered send was logged: the next boot sends it again once', async () => {
  const before = await runChild('killed-after', 'b', true);
  assert.deepEqual(before.log, [['sent', null, null]]);

  const after = await runChild('boot', 'b', false);
  assert.deepEqual(after.sent, before.sent);
  assert.deepEqual(after.log, [['sent', null, null]]);
});

const BACKLOG = 8_000;
// 29 February takes long to work out: about 50ms, where any other takes one.
const SLOW = 100;

/** Boots on a backlog whose texts alone don't fit into the memory it has. */
async function childBacklog(): Promise<void> {
  const user = addUser();
  // More than anyone can type, so that fewer rows fill the memory.
  const text = 'ж'.repeat(14_000);
  const insert = sqlite.prepare(
    `insert into scheduled_messages (id, user_id, recipient_jid, recipient_name_snapshot,
       message_text, schedule_type, cron_expression, timezone, next_run_at)
     values (?, ?, ?, 'A', ?, ?, ?, 'Asia/Jakarta', ?)`,
  );
  sqlite.transaction(() => {
    for (let i = 0; i < BACKLOG; i += 1) {
      const cron = i < SLOW ? '0 0 29 2 *' : i % 5 ? null : DAILY;
      const due = Date.now() - 7 * HOUR + i;
      insert.run(randomUUID(), user, JID, text, cron ? 'recurring' : 'once', cron, due);
    }
  })();
  // Or the first small write afterwards has to move all of that into the database.
  sqlite.pragma('wal_checkpoint(TRUNCATE)');
  // Another user, whose messages must not have to wait for it.
  const other = await addOnlineUser();
  poller.jitterMs = () => 1;
  const theirs = add(other, 'theirs');

  // How long the slow ones take on this machine, each.
  const from = performance.now();
  for (let i = 0; i < 10; i += 1) computeNextRun('0 0 29 2 *', 'Asia/Jakarta');
  const each = (performance.now() - from) / 10;

  // How long everything else has to wait for its turn.
  const waits: number[] = [];
  let last = performance.now();
  const beat = setInterval(() => {
    waits.push(performance.now() - last);
    last = performance.now();
  }, 5);
  poller.start();
  await until('theirs', () => logOf(theirs).length === 1, 10_000);
  assert.equal(poller.lastCompletedAt, null, 'theirs had to wait for all of it');
  await until('the backlog to be worked off', () => poller.lastCompletedAt !== null, 100_000);
  clearInterval(beat);
  await poller.stop();
  waits.sort((a, b) => a - b);
  const count = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;
  const found = {
    each: Math.round(each),
    usual: Math.round(waits[Math.floor(waits.length * 0.95)]!),
    longest: Math.round(waits.at(-1)!),
    missed: count("select count(*) n from sent_messages where error = 'missed_window'"),
    left: count(`select count(*) n from scheduled_messages where is_active and next_run_at < ${Date.now()}`),
  };
  process.stdout.write(`${JSON.stringify({ sent: [], log: [], found } satisfies ChildReport)}\n`);
}

test('a huge backlog fits into memory, is worked off, and holds nobody up', async () => {
  const { found } = await runChild('backlog', 'd', false, ['--max-old-space-size=192']);
  const { each, usual, longest, missed, left } = found as Record<string, number>;
  console.log(`     others waited ${usual}ms, ${longest}ms at most; one slow message took ${each}ms`);
  assert.deepEqual({ missed, left }, { missed: BACKLOG, left: 0 });
  // At most about 100ms on an idle machine. The rest is for a slow or busy one, which
  // must not stop a deploy. Without the time limit it is all 100 of the slow ones.
  assert.ok(
    usual! < 400 && longest! < Math.max(600, 30 * each!),
    `others waited ${usual}ms, ${longest}ms at most, and one slow message takes ${each}ms`,
  );
}, 120_000);

/** main.ts, told to stop while it is still restoring connections. */
async function childMain(): Promise<void> {
  const order: string[] = [];
  let restored: (() => void) | null = null;
  wa.restoreAll = () =>
    new Promise<void>((resolve) => {
      restored = resolve;
    });
  // Restoring ends while the connections are being closed.
  wa.shutdown = async () => {
    restored!();
    await wait(200);
    order.push('closed');
  };
  poller.start = () => order.push('started');
  // Any free port: next to a running dev server 3000 is taken.
  const { env } = await import('../src/config/env.js');
  env.PORT = 0;
  process.on('exit', () => {
    process.stdout.write(`${JSON.stringify({ sent: [], log: [order] })}\n`);
  });
  await import('../src/main.js');
  await until('the boot to get that far', () => restored !== null);
  process.kill(process.pid, 'SIGTERM');
}

test('a shutdown during boot does not start the scheduler', async () => {
  const { log } = await runChild('main', 'c', false);
  assert.deepEqual(log, [['closed']]);
});

// The real Baileys

/** A new `me`, paired and connected through the real Baileys to a local server. */
async function withRealBaileys(
  act: (server: Awaited<ReturnType<typeof realBaileys>>) => Promise<void>,
): Promise<void> {
  me = addUser();
  const dir = `${process.env.SESSIONS_DIR}/${me}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/creds.json`, JSON.stringify(pairedCreds(), BufferJSON.replacer));
  const server = await realBaileys();
  const { createSocket } = wa;
  wa.createSocket = server.connect;
  wa.sendTimeoutMs = 10_000;
  try {
    await wa.connect(me);
    await until('the real connection', () => online(me));
    await act(server);
  } finally {
    await wa.disconnect(me, { logout: false });
    wa.createSocket = createSocket;
    server.close();
  }
}

test('real Baileys: our id is on the wire, and acks and receipts find their message', () =>
  withRealBaileys(async (server) => {
    const id = add(me, 'over the wire');
    await tick();
    assert.deepEqual(outcomes(id), [['sent', null, null]]);
    const waId = logOf(id)[0]!.waMessageId!;
    await until('the stanza', () => server.messages.length === 1);
    const [stanza] = server.messages;
    assert.equal(stanza!.attrs.id, waId);
    assert.equal(stanza!.attrs.to, JID);

    server.deliver({ tag: 'ack', attrs: { class: 'message', id: waId, from: JID, t: '1' } });
    assert.deepEqual(outcomes(id), [['sent', null, 'accepted']]);
    server.deliver({ tag: 'receipt', attrs: { id: waId, from: JID, t: '1' } });
    await until('delivered', () => logOf(id)[0]!.deliveryStatus === 'delivered');
    let read = false;
    socketOf(me).ev.on('messages.update', ([{ update }]: any) => (read ||= update.status === 4));
    server.deliver({ tag: 'receipt', attrs: { id: waId, from: JID, type: 'read', t: '2' } });
    await until('Baileys to say that it was read', () => read);
    assert.deepEqual(outcomes(id), [['sent', null, 'delivered']]);

    // Their phone couldn't read it, and Baileys no longer remembers the message.
    socketOf(me).messageRetryManager.clear();
    server.deliver({
      tag: 'receipt',
      attrs: { id: waId, from: JID, type: 'retry', t: '3' },
      content: [{ tag: 'retry', attrs: { count: '1', id: waId, t: '1', v: '1' } }],
    });
    await until('the message again', () => server.messages.length === 2);
    assert.equal(server.messages[1]!.attrs.id, waId);
    assert.ok(server.messages[1]!.content!.length > 0);

    const refused = add(me, 'refused');
    await tick();
    const refusedId = logOf(refused)[0]!.waMessageId!;
    server.deliver({
      tag: 'ack',
      attrs: { class: 'message', id: refusedId, from: JID, error: '463' },
    });
    assert.deepEqual(outcomes(refused), [['failed', 'wa_rejected', 'rejected']]);
  }));

test('real Baileys: a send stuck on a question nobody answers can never go out later', () =>
  withRealBaileys(async (server) => {
    server.silent = true;
    let ended = false;
    const { send } = wa;
    wa.send = (...args: unknown[]) => {
      const attempt = send.apply(wa, args);
      attempt.catch(() => {}).then(() => (ended = true));
      return attempt;
    };
    const id = add(me, 'stuck');
    poller.tick();
    await until('the question', () => server.unanswered() > 0);
    wa.handles.get(me).sending.settle('send_timeout'); // what the timer does
    await idle();
    assert.equal(logOf(id)[0]!.error, 'send_timeout');
    server.silent = false;
    // Answered on the connection that asked, which is closed by now.
    server.answerLate();
    await until('the old attempt to end', () => ended);
    delete wa.send;
    await nextConnection();
    assert.deepEqual(server.messages, []);

    retryNow(id);
    await tick();
    await until('the retry', () => server.messages.length === 1);
    assert.equal(server.messages[0]!.attrs.id, logOf(id)[0]!.waMessageId);
    assert.deepEqual(logOf(id).map((l) => l.status), ['failed', 'sent']);
  }));

test('real Baileys: a send given up on after it left is settled by its receipt', () =>
  withRealBaileys(async (server) => {
    // From here on Baileys knows their devices and keys, and only has to write.
    add(me, 'the first one');
    await tick();
    await until('it to arrive', () => server.messages.length === 1);
    const { id: firstId } = server.messages.pop()!.attrs;
    server.deliver({ tag: 'ack', attrs: { class: 'message', id: firstId!, from: JID } });

    // The message is on the wire, and Baileys isn't told.
    const first = add(me, 'answered in time');
    let told = () => {};
    const hold = () => {
      server.written = new Promise<void>((resolve) => {
        told = resolve;
      });
    };
    hold();
    const connection = socketOf(me);
    poller.tick();
    await until('the message to leave', () => server.messages.length === 1);
    const { id: waId } = server.messages[0]!.attrs;
    assert.equal(logOf(first)[0]!.error, 'interrupted');
    server.deliver({ tag: 'ack', attrs: { class: 'message', id: waId!, from: JID } });
    await idle();
    assert.deepEqual(outcomes(first), [['sent', null, 'accepted']]);
    assert.equal(socketOf(me), connection);
    told();

    const second = add(me, 'answered too late');
    hold();
    poller.tick();
    await until('the second one to leave', () => server.messages.length === 2);
    wa.handles.get(me).sending.settle('send_timeout'); // what the timer does
    await idle();
    assert.deepEqual(outcomes(second), [['failed', 'send_timeout', null]]);
    told();
    await until('the new connection', () => online(me) && socketOf(me) !== connection);
    assert.equal(connection.ws.isOpen, false);
    const { id: late } = server.messages[1]!.attrs;
    server.deliver({ tag: 'receipt', attrs: { id: late!, from: JID, t: '1' } });
    await until('the receipt', () => logOf(second)[0]!.deliveryStatus === 'delivered');
    retryNow(second);
    await tick();
    assert.equal(server.messages.length, 2, 'no second copy');
    assert.equal(row(second).lastStatus, 'sent');
  }));

test('real Baileys: a number WhatsApp has no device for is a failure, a note to self is not', () =>
  withRealBaileys(async (server) => {
    server.unknown.add(JID);
    const nobody = add(me, 'nobody there');
    await tick();
    assert.deepEqual(outcomes(nobody), [['failed', 'no_recipient', null]]);
    assert.deepEqual(server.messages, []);
    stopped.cancel(me, nobody);

    const self = add(me, 'to myself', { recipientJid: '628999000111@s.whatsapp.net' });
    await tick();
    assert.deepEqual(outcomes(self), [['sent', null, null]]);
    await until('the note', () => server.messages.length === 1);
  }));

test('real Baileys: a message that would miss their phone does not go out', () =>
  withRealBaileys(async (server) => {
    // Baileys on its own sends it to their computer and calls it sent.
    server.keyless.add(THEIR_LID);
    const id = add(me, 'hi');
    await tick();
    assert.deepEqual(outcomes(id), [['failed', 'no_recipient', null]]);
    assert.deepEqual(server.messages, []);
    server.keyless.clear();
    retryNow(id);
    await tick();
    assert.equal(logOf(id)[1]!.status, 'sent');
    await until('the message', () => server.messages.length === 1);
  }));

test('real Baileys: a key file that was cut off is replaced, and the message goes out', () =>
  withRealBaileys(async (server) => {
    add(me, 'first');
    await tick();
    const dir = `${process.env.SESSIONS_DIR}/${me}`;
    const torn = readdirSync(dir).filter((f) => /^(session|identity-key)-55566677788_1\.0\./.test(f));
    assert.ok(torn.length >= 2, `their phone's keys: ${torn}`);
    for (const file of torn) writeFileSync(`${dir}/${file}`, '{"cut');
    const id = add(me, 'second');
    await tick();
    assert.deepEqual(outcomes(id), [['sent', null, null]]);
    await until('both messages', () => server.messages.length === 2);
    const participants = (server.messages[1]!.content as any[]).find((c) => c.tag === 'participants');
    assert.ok(participants.content.some((to: any) => to.attrs.jid === JID), 'a copy for their phone');
  }));

test('real Baileys: the cache of who is who can be emptied, and is every hour', () =>
  withRealBaileys(async () => {
    const { lidMapping } = socketOf(me).signalRepository as any;
    await lidMapping.storeLIDPNMappings([{ lid: '777@lid', pn: JID }]);
    assert.ok(lidMapping.mappingCache.size > 0);
    await wa.reconcile();
    assert.ok(lidMapping.mappingCache.size > 0, 'not every minute');
    wa.lidCachesDroppedAt -= HOUR;
    await wa.reconcile();
    assert.equal(lidMapping.mappingCache.size, 0);
    assert.match(await lidMapping.getPNForLID('777@lid'), /^628111222333/);
  }));

test('real Baileys: a connection that breaks under its own handlers ends nothing else', () =>
  withRealBaileys(async () => {
    const { ws } = socketOf(me) as any;
    const failed: string[] = [];
    ws.onListenerError = (_err: unknown, event: string) => failed.push(event);
    Object.defineProperty(ws, 'isOpen', { value: false });
    const dirty = { tag: 'dirty', attrs: { type: 'groups' } };
    ws.emit('CB:ib,,dirty', { tag: 'ib', attrs: {}, content: [dirty] });
    ws.emit('CB:iq,type:set,pair-device', { tag: 'iq', attrs: { id: '1' }, content: [] });
    // Unhandled, either of them would end this process.
    await until('both to fail', () => failed.length === 2);
    assert.deepEqual(failed.sort(), ['CB:ib,,dirty', 'CB:iq,type:set,pair-device']);
  }));

// ---- runner ----

let passed = 0;

// On exit rather than in a finally: a crash inside an event handler skips those.
process.on('exit', () => {
  sqlite.close();
  if (role) return;
  for (const name of ['', '-a', '-b', '-c', '-d']) {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${base}${name}.db${suffix}`, { force: true });
    }
    rmSync(`${base}${name}-sessions`, { recursive: true, force: true });
  }
});

try {
  if (role === 'killed-sending') await childKilled('during');
  else if (role === 'killed-after') await childKilled('after');
  else if (role === 'boot') await childBoot();
  else if (role === 'main') await childMain();
  else if (role === 'backlog') await childBacklog();
  else {
    for (const [name, fn, limitMs] of tests) {
      await clear();
      // Much of this is about things that hang. A test that does must fail.
      await Promise.race([fn(), wait(limitMs).then(fail('the test never finished'))]);
      passed += 1;
      console.log(`PASS ${name}`);
    }
    console.log(`OK ${passed}/${tests.length} tests passed`);
  }
} catch (err) {
  console.error(err);
  if (!role) console.error(`FAIL in "${tests[passed]?.[0]}", after ${passed} passed`);
  process.exit(1);
}
if (role !== 'main') process.exit(0);
