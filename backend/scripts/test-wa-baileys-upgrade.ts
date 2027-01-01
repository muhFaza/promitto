/**
 * Checks the Baileys behaviour this app depends on and that has broken before.
 * Run after any Baileys version bump. Throwaway SQLite file and sessions
 * directory; the only network is a WebSocket server on 127.0.0.1. Usage:
 *   tsx scripts/test-wa-baileys-upgrade.ts
 *
 * - Every contact status arrives as a `<status>` stanza and must be answered.
 *   rc14 answered none, the likely cause of the stream closing about every 50
 *   minutes with "Stream Errored (ack)".
 * - No `message-secret` record reaches the disk.
 * - Only a refused login or a removed device moves the credentials aside, not the
 *   other closes Baileys reports as 401.
 * - A login whose creds.json only survives as creds.json.bak is still restored,
 *   by this app and by the rollback script.
 * - Stored sessions can still be listed, which moving a contact to its LID needs.
 *
 * Exits non-zero on the first failed assertion; the temp files are removed
 * either way.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  decodeBinaryNode,
  getErrorCodeFromStreamError,
  proto,
  useMultiFileAuthState,
  type BinaryNode,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { WebSocketServer } from 'ws';

// Must be set before ../src/db/client.js is loaded. Hence the dynamic imports.
const dbPath = `./data/test-wa-baileys-${process.pid}.db`;
const sessionsDir = `./data/test-wa-baileys-sessions-${process.pid}`;
process.env.DATABASE_PATH = dbPath;
process.env.SESSIONS_DIR = sessionsDir;
process.env.SESSION_SECRET ||= 'test-wa-baileys-session-secret-00000000000';
process.env.LOG_LEVEL = 'silent';

const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { db, sqlite } = await import('../src/db/client.js');
const { users } = await import('../src/db/schema.js');
const { withoutMessageSecrets } = await import('../src/modules/wa-sessions/auth-keys.js');
const { sessionManager } = await import('../src/modules/wa-sessions/manager.js');

migrate(db, { migrationsFolder: './drizzle' });

// The two private methods under test, reached without widening their visibility.
const internals = sessionManager as unknown as {
  handleConnectionUpdate(h: unknown, sock: unknown, update: unknown, version: null): void;
  ensureAuthStatePresent(userId: string, context: string): Promise<boolean>;
};

const silent = pino({ level: 'silent' });
const ME = { id: '628111:5@s.whatsapp.net', lid: '999111:5@lid', name: 'me' };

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

async function checkStatusStanzas(): Promise<void> {
  // Frames are only encrypted after the login handshake, which this server
  // never finishes, so what the client sends can be read as is.
  const sent: BinaryNode[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.on('listening', resolve));
  server.on('connection', (client) => {
    let isHello = true;
    client.on('message', (raw: Buffer) => {
      if (isHello) {
        isHello = false;
        return;
      }
      void decodeBinaryNode(raw.subarray(3)).then((node) => sent.push(node));
    });
  });

  const dir = path.join(sessionsDir, 'status-stanzas');
  const { state } = await useMultiFileAuthState(dir);
  state.creds.me = ME;
  const sock = makeWASocket({
    auth: { creds: state.creds, keys: withoutMessageSecrets(state.keys) },
    logger: silent,
    waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    markOnlineOnConnect: false,
    retryRequestDelayMs: 0,
  });
  await new Promise<void>((resolve) => sock.ws.on('open', resolve));
  await sleep(100);
  // Known beforehand, or Baileys asks the server for it.
  await sock.signalRepository.lidMapping.storeLIDPNMappings([
    { lid: '777@lid', pn: '628222@s.whatsapp.net' },
  ]);

  const answerTo = async (
    id: string,
    content: BinaryNode[],
    extra: Record<string, string> = {},
  ): Promise<BinaryNode> => {
    const node: BinaryNode = {
      tag: 'status',
      attrs: {
        from: 'status@broadcast',
        type: 'media',
        id,
        participant: '777@lid',
        participant_pn: '628222@s.whatsapp.net',
        t: String(Math.floor(Date.now() / 1000)),
        ...extra,
      },
      content,
    };
    sock.ws.emit('CB:status', node);
    for (let i = 0; i < 200; i += 1) {
      const answer = sent.find((n) => n.attrs.id === id);
      if (answer) return answer;
      await sleep(50);
    }
    throw new Error(`status ${id} was never answered`);
  };

  const readable: BinaryNode = {
    tag: 'plaintext',
    attrs: {},
    content: proto.Message.encode({
      conversation: 'x',
      messageContextInfo: { messageSecret: Buffer.alloc(32, 7) },
    }).finish(),
  };
  const unreadable: BinaryNode = {
    tag: 'enc',
    attrs: { type: 'skmsg', v: '2' },
    content: Buffer.alloc(80, 1),
  };

  try {
    const live = await answerTo('LIVE', [readable]);
    assert.deepEqual([live.tag, live.attrs.class], ['receipt', 'status']);
    const offline = await answerTo('OFFLINE', [readable], { offline: '1' });
    assert.deepEqual([offline.tag, offline.attrs.class], ['receipt', 'status']);
    const retry = await answerTo('UNREADABLE', [unreadable]);
    assert.deepEqual([retry.tag, retry.attrs.type], ['receipt', 'retry']);
    const empty = await answerTo('EMPTY', []);
    assert.deepEqual([empty.tag, empty.attrs.class], ['ack', 'status']);
    console.log('PASS (1) every <status> stanza is answered');

    await sleep(100);
    const secrets = readdirSync(dir).filter((f) => f.startsWith('message-secret'));
    assert.deepEqual(secrets, []);
    assert.ok(
      readdirSync(dir).some((f) => f.startsWith('lid-mapping')),
      'other key types must still be stored',
    );
    console.log('PASS (2) message secrets are not written to disk');
  } finally {
    await sock.end(undefined);
    server.close();
  }
}

async function checkUpgradeRefusal(): Promise<void> {
  const server = createServer();
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { state } = await useMultiFileAuthState(path.join(sessionsDir, 'upgrade-refusal'));
  const sock = makeWASocket({
    auth: state,
    logger: silent,
    waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`,
  });
  const refusal = await new Promise<Error | undefined>((resolve) => {
    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'close') resolve(u.lastDisconnect?.error);
    });
  });
  server.close();

  const closeWith = async (error: unknown) => {
    const userId = addUser();
    const h = sessionManager.ensureHandle(userId);
    mkdirSync(h.authStatePath, { recursive: true });
    const fake = {} as WASocket;
    h.sock = fake;
    internals.handleConnectionUpdate(h, fake, { connection: 'close', lastDisconnect: { error } }, null);
    await sleep(50);
    // The folder moves a moment after the status changes.
    for (let i = 0; h.status === 'logged_out' && existsSync(h.authStatePath) && i < 100; i += 1) {
      await sleep(50);
    }
    if (h.reconnectTimer) clearTimeout(h.reconnectTimer);
    return { status: h.status, credsKept: existsSync(h.authStatePath) };
  };

  assert.deepEqual(await closeWith(refusal), { status: 'connecting', credsKept: true });
  const gone = { status: 'logged_out', credsKept: false };
  assert.deepEqual(await closeWith(new Boom('Connection Failure', { statusCode: 401 })), gone);

  // Built the way Baileys builds it, so a change in its mapping shows up here.
  const streamError = (attrs: Record<string, string>, ...content: BinaryNode[]) => {
    const node: BinaryNode = { tag: 'stream:error', attrs, content };
    const { reason, statusCode } = getErrorCodeFromStreamError(node);
    return new Boom(`Stream Errored (${reason})`, { statusCode, data: content[0] ?? node });
  };
  const conflict = (type?: string): BinaryNode => ({
    tag: 'conflict',
    attrs: type ? { type } : {},
  });
  const stopped = { status: 'disconnected', credsKept: true };
  const retried = { status: 'connecting', credsKept: true };
  // 'failed' is restored on boot and by a rollback; 'disconnected' is not.
  const retriedLater = { status: 'failed', credsKept: true };
  assert.deepEqual(await closeWith(streamError({ code: '401' }, conflict('device_removed'))), gone);
  assert.deepEqual(await closeWith(streamError({}, conflict('replaced'))), stopped);
  assert.deepEqual(await closeWith(streamError({}, conflict('something_new'))), retriedLater);
  assert.deepEqual(await closeWith(streamError({}, conflict())), retriedLater);
  assert.deepEqual(await closeWith(streamError({ code: '516' })), retried);
  assert.deepEqual(await closeWith(streamError({}, { tag: 'ack', attrs: {} })), retried);
  console.log('PASS (3) only a real logout moves the credentials aside');

  const h = sessionManager.ensureHandle(addUser());
  mkdirSync(h.authStatePath, { recursive: true });
  let finishSave: () => void = () => {};
  const save = new Promise<void>((resolve) => (finishSave = resolve)).finally(() =>
    h.credSaves.delete(save),
  );
  h.credSaves.add(save);
  const fake = {} as WASocket;
  h.sock = fake;
  const error = new Boom('Connection Failure', { statusCode: 401 });
  internals.handleConnectionUpdate(h, fake, { connection: 'close', lastDisconnect: { error } }, null);
  await sleep(50);
  assert.equal(existsSync(h.authStatePath), true, 'must wait for the save in progress');
  finishSave();
  for (let i = 0; existsSync(h.authStatePath) && i < 100; i += 1) await sleep(50);
  assert.equal(existsSync(h.authStatePath), false);
  console.log('PASS (3b) a logout waits for a credentials write before moving the folder');
}

async function checkInterruptedCredsWrite(): Promise<void> {
  const present = async (...files: string[]): Promise<boolean> => {
    const userId = addUser();
    const dir = path.join(sessionsDir, userId);
    mkdirSync(dir, { recursive: true });
    for (const file of files) writeFileSync(path.join(dir, file), '{}');
    return internals.ensureAuthStatePresent(userId, 'test');
  };
  assert.equal(await present('creds.json'), true);
  assert.equal(await present('creds.json.bak'), true);
  assert.equal(await present(), false);
  console.log('PASS (4) a login left as creds.json.bak is still restored');
}

async function checkKeyListing(): Promise<void> {
  const { state } = await useMultiFileAuthState(path.join(sessionsDir, 'listing'));
  await state.keys.set({
    session: { '628111.0': Buffer.from('a'), '628111.7': Buffer.from('b') },
    'message-secret': { x: Buffer.from('c') },
  } as Parameters<typeof state.keys.set>[0]);
  const { listIds } = withoutMessageSecrets(state.keys);
  assert.ok(listIds, 'Baileys needs it to move every device of a contact to its LID');
  const ids = async (type: 'session' | 'message-secret') => {
    const found: string[] = [];
    for await (const id of listIds(type)) found.push(id);
    return found.sort();
  };
  assert.deepEqual(await ids('session'), ['628111.0', '628111.7']);
  assert.deepEqual(await ids('message-secret'), []);
  console.log('PASS (5) stored sessions can still be listed');
}

function checkRollbackRepair(): void {
  const root = path.join(sessionsDir, 'rollback');
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write('healthy/creds.json', 'current');
  write('healthy/creds.json.bak', 'older');
  write('healthy/session-1.json', 'current');
  write('healthy/session-1.json.bak', 'older');
  write('killed/creds.json.bak', 'login');
  write('killed/creds.json.tmp', 'half');
  write('killed/session-1.json.bak', 'key');
  write('empty/creds.json', '');
  write('empty/creds.json.bak', 'login');
  write('old.revoked-1/creds.json.bak', 'login');
  execFileSync('sh', [path.resolve('../deploy/restore-auth.sh'), root]);
  const contents = (dir: string) =>
    Object.fromEntries(
      readdirSync(path.join(root, dir)).map((f) => [f, readFileSync(path.join(root, dir, f), 'utf8')]),
    );
  assert.deepEqual(contents('healthy'), {
    'creds.json': 'current',
    'creds.json.bak': 'older',
    'session-1.json': 'current',
  });
  assert.deepEqual(contents('killed'), {
    'creds.json': 'login',
    'creds.json.bak': 'login',
    'session-1.json': 'key',
  });
  assert.deepEqual(contents('empty'), { 'creds.json': 'login', 'creds.json.bak': 'login' });
  assert.deepEqual(contents('old.revoked-1'), { 'creds.json.bak': 'login' });
  console.log('PASS (6) a rollback gets every interrupted save back');
}

let failure: unknown = null;
try {
  await checkStatusStanzas();
  await checkUpgradeRefusal();
  await checkInterruptedCredsWrite();
  await checkKeyListing();
  checkRollbackRepair();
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
  console.error(failure);
  process.exit(1);
}
console.log('\nAll Baileys upgrade checks passed.');
process.exit(0);
