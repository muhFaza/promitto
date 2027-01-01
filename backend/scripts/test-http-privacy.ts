/**
 * What must not leave the server by accident: request logs that quote what
 * someone typed, and an event stream that outlives the session it belongs to.
 * Runs the real app on a free port in a child process and reads its log.
 *
 *   docker compose exec backend npx tsx scripts/test-http-privacy.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

// Every one of these is sent to the server below, and none may be logged.
const TYPED = {
  search: 'ibu-tersayang',
  words: 'rahasia-kita',
  password: 'hunter2-do-not-log',
  invite: 'invite-token-do-not-log',
};

if (process.argv[2] === 'serve') await serve();

const dbPath = `./data/test-http-privacy-${process.pid}.db`;
let failure: unknown = null;
try {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(import.meta.url), 'serve'],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        LOG_LEVEL: 'debug',
        DATABASE_PATH: dbPath,
        SESSIONS_DIR: `${dbPath}-sessions`,
        SESSION_SECRET: 'test-http-privacy-session-secret-000000',
        UPDATE_CHECK: 'false',
      },
    },
  );
  const log = stdout + stderr;
  assert.equal(status, 0, log);
  process.stdout.write(
    log
      .split('\n')
      .filter((l) => l.startsWith('PASS'))
      .map((l) => `${l}\n`)
      .join(''),
  );
  // First that these requests were logged at all, or the check below proves nothing.
  assert.match(log, /\/api\/contacts\?search=<redacted>&limit=5/);
  assert.match(log, /status=failed&q=<redacted>/);
  assert.match(log, /\/api\/invite\/<redacted>/);
  for (const [what, text] of Object.entries(TYPED)) {
    assert.ok(!log.includes(text), `the ${what} someone sent is in the log`);
  }
  console.log('PASS searches, invite tokens and unreadable bodies are not in the log');
} catch (err) {
  failure = err;
} finally {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
  rmSync(`${dbPath}-sessions`, { recursive: true, force: true });
}
if (failure) {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exit(1);
}
console.log('OK all checks passed');
process.exit(0);

async function serve(): Promise<never> {
  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  const { eq } = await import('drizzle-orm');
  const { db } = await import('../src/db/client.js');
  const { sessions, users } = await import('../src/db/schema.js');
  const { createSession } = await import('../src/modules/auth/service.js');
  const { signSessionId } = await import('../src/lib/cookie-signer.js');
  const { hashPassword } = await import('../src/lib/password.js');
  const { sessionManager } = await import('../src/modules/wa-sessions/manager.js');
  const { createApp } = await import('../src/server.js');
  migrate(db, { migrationsFolder: './drizzle' });

  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const signIn = () => {
    const userId = randomUUID();
    db.insert(users)
      .values({
        id: userId,
        email: `${userId}@example.test`,
        passwordHash: 'not-a-real-hash',
        role: 'user',
        timezone: 'Asia/Jakarta',
      })
      .run();
    const session = createSession({ userId, ip: null, userAgent: null });
    return { userId, session, cookie: `promitto_sid=${signSessionId(session.id)}` };
  };

  for (const [ip, stored] of [
    ['203.0.113.77', '203.0.113.0/24'],
    [null, null],
  ] as const) {
    const { id } = createSession({ userId: signIn().userId, ip, userAgent: null });
    const row = db.select().from(sessions).where(eq(sessions.id, id)).get();
    assert.equal(row?.ip ?? null, stored, 'a session must not keep the full address');
  }
  console.log('PASS every new session stores only the network, not the address');

  const me = signIn();
  const get = (path: string) => fetch(base + path, { headers: { cookie: me.cookie } });
  assert.equal((await get(`/api/contacts?search=${TYPED.search}&limit=5`)).status, 200);
  assert.equal((await get(`/api/scheduler?status=failed&q=${TYPED.words}`)).status, 200);
  assert.equal((await get(`/api/invite/${TYPED.invite}`)).status, 404);
  const broken = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: `{"email":"a@example.test","password":"${TYPED.password}"`,
  });
  assert.equal(broken.status, 400);
  assert.ok(!(await broken.text()).includes(TYPED.password));
  console.log('PASS a body that is not JSON gets a 400 that does not repeat it');

  // Whether an account exists, or is disabled, is only for who knows its password.
  const passwordHash = await hashPassword(TYPED.password);
  for (const [name, disabledAt] of [
    ['on', null],
    ['off', new Date()],
  ] as const) {
    db.insert(users)
      .values({ id: name, email: `${name}@example.test`, passwordHash, timezone: 'UTC', disabledAt })
      .run();
  }
  const logIn = async (name: string, password: string) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${name}@example.test`, password }),
    });
    const { error } = (await res.json()) as { error?: { code: string; message: string } };
    return { status: res.status, error, cookie: res.headers.get('set-cookie') };
  };
  const stranger = await logIn('nobody', TYPED.password);
  assert.equal(stranger.status, 401);
  assert.deepEqual(await logIn('on', 'wrong'), stranger);
  assert.deepEqual(await logIn('off', 'wrong'), stranger);
  const off = await logIn('off', TYPED.password);
  assert.deepEqual([off.status, off.error?.code, off.cookie], [403, 'account_disabled', null]);
  assert.equal((await logIn('on', TYPED.password)).status, 200);
  console.log('PASS a disabled account is only told so with the right password');

  // Reads a stream to its end, telling `onEvent` about everything that arrives.
  async function listen(cookie: string, onEvent: (text: string) => void): Promise<void> {
    const res = await fetch(`${base}/api/wa/events`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      onEvent(decoder.decode(chunk, { stream: true }));
    }
  }
  const emit = (userId: string, value: string) =>
    sessionManager.ensureHandle(userId).events.emit('event', { type: 'qr', value });
  const within = <T>(p: Promise<T>, what: string): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, no) => setTimeout(() => no(new Error(`too slow: ${what}`)), 5_000)),
    ]);

  for (const [how, end] of [
    ['signed out', (s: typeof me) => db.delete(sessions).where(eq(sessions.id, s.session.id)).run()],
    ['disabled', (s: typeof me) =>
      db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, s.userId)).run()],
  ] as const) {
    const who = signIn();
    let seen = '';
    let opened: () => void = () => {};
    const open = new Promise<void>((r) => (opened = r));
    const done = listen(who.cookie, (text) => {
      seen += text;
      if (seen.includes('"type":"code"')) opened();
    });
    await within(open, 'the stream opening');
    emit(who.userId, 'QR-WHILE-ALLOWED');
    end(who);
    emit(who.userId, 'QR-AFTERWARDS');
    await within(done, 'the stream ending');
    assert.ok(seen.includes('QR-WHILE-ALLOWED'));
    assert.ok(!seen.includes('QR-AFTERWARDS'), 'a code reached a session that had ended');
    assert.equal(sessionManager.ensureHandle(who.userId).events.listenerCount('event'), 0);
    console.log(`PASS the event stream stops the moment its user is ${how}`);
  }
  process.exit(0);
}
