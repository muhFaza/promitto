/**
 * Checks that a logout never leaves a WhatsApp socket behind, and that a
 * shutdown never cuts off a credentials write. Uses a throwaway
 * SQLite file and sessions directory, and never touches the network: fetch and
 * https.request are replaced. Usage:
 *   tsx scripts/test-wa-logout.ts
 *
 * A socket that outlives its logout connects later, marks the session
 * 'connected' again and writes its credentials back.
 *
 * Exits non-zero on the first failed assertion; the temp files are removed
 * either way.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

// Must be set before ../src/db/client.js is loaded. Hence the dynamic imports.
const dbPath = `./data/test-wa-logout-${process.pid}.db`;
const sessionsDir = `./data/test-wa-logout-sessions-${process.pid}`;
process.env.DATABASE_PATH = dbPath;
process.env.SESSIONS_DIR = sessionsDir;
process.env.SESSION_SECRET ||= 'test-wa-logout-session-secret-000000000000';
process.env.LOG_LEVEL = 'silent';

let sockets = 0;
https.request = (() => {
  sockets += 1;
  throw new Error('no network in this test');
}) as typeof https.request;

let finishLookup: () => void = () => {};
const lookupStarted = new Promise<void>((started) => {
  globalThis.fetch = () =>
    new Promise<Response>((resolve) => {
      finishLookup = () => resolve(new Response('"client_revision":200'));
      started();
    });
});

const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { db, sqlite } = await import('../src/db/client.js');
const { users } = await import('../src/db/schema.js');
const { sessionManager } = await import('../src/modules/wa-sessions/manager.js');
const { getConnection } = await import('../src/modules/wa-sessions/service.js');

migrate(db, { migrationsFolder: './drizzle' });

function addUser(): string {
  const id = randomUUID();
  db.insert(users)
    .values({
      id,
      email: `${id}@example.test`,
      passwordHash: 'not-a-real-hash',
      role: 'user',
      timezone: 'Asia/Jakarta',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .run();
  return id;
}

async function run(): Promise<void> {
  {
    const userId = addUser();
    const connecting = sessionManager.connect(userId);
    await lookupStarted;
    const loggingOut = sessionManager.disconnect(userId, { logout: true });
    finishLookup();
    await Promise.all([connecting, loggingOut]);
    await sleep(50);
    assert.equal(sockets, 0, 'a logout during the version lookup must stop the open');
    assert.equal(getConnection(userId)?.status, 'logged_out');
    console.log('PASS (1) a logout during the version lookup opens no socket');
  }

  {
    const userId = addUser();
    const h = sessionManager.ensureHandle(userId);
    let ended = 0;
    // What Baileys does when logout() is called before the socket is open.
    const sock = {
      logout: () => Promise.reject(new Error('Connection Closed')),
      end: () => {
        ended += 1;
        return Promise.resolve();
      },
    } as unknown as NonNullable<typeof h.sock>;
    h.sock = sock;
    await sessionManager.disconnect(userId, { logout: true });
    assert.equal(ended, 1, 'the socket must still be closed');
    assert.ok(h.abandonedSocks.has(sock), 'its later events must be ignored');
    assert.equal(getConnection(userId)?.status, 'logged_out');
    console.log('PASS (2) a socket whose logout() throws is closed and ignored');
  }

  // Last: a stopped manager opens nothing more.
  {
    const h = sessionManager.ensureHandle(addUser());
    let finishSave: () => void = () => {};
    const save = new Promise<void>((resolve) => (finishSave = resolve)).finally(() =>
      h.credSaves.delete(save),
    );
    h.credSaves.add(save);
    let stopped = false;
    const stopping = sessionManager.shutdown().then(() => (stopped = true));
    await sleep(50);
    assert.equal(stopped, false, 'shutdown must wait for a credentials write');
    finishSave();
    await stopping;
    console.log('PASS (3) shutdown waits for a credentials write in progress');
  }
}

let failure: unknown = null;
try {
  await run();
} catch (err) {
  failure = err;
} finally {
  sqlite.close();
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
  rmSync(sessionsDir, { recursive: true, force: true });
}

if (failure) {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exit(1);
}
console.log('\nAll WhatsApp logout checks passed.');
process.exit(0);
