/**
 * Checks linking WhatsApp with a code: it works from the request to a working
 * connection, an account that is already linked can't be touched by it, there is
 * never more than one connection, and the code goes nowhere but to its user. Usage:
 *   tsx scripts/test-link-code.ts
 *
 * Runs against a throwaway SQLite file and sessions folder. The session manager,
 * the endpoint and Baileys are the real ones. WhatsApp and the phone are played by
 * helpers/fake-linking.ts, on this machine: nothing here reaches WhatsApp.
 *
 * The tests run in a child process with every log on. This process keeps what it
 * prints, and at the end looks for the codes in it.
 *
 * Exits non-zero on the first failure; everything it wrote is removed either way.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

type Report = { passed: string } | { code: string };

/** Every way a code could be written down. */
const spellings = (code: string): string[] => [
  code,
  `${code.slice(0, 4)}-${code.slice(4)}`,
  `${code.slice(0, 4)} ${code.slice(4)}`,
  Buffer.from(code).toString('base64').replace(/=+$/, ''),
  Buffer.from(code).toString('hex'),
  [...Buffer.from(code)].join(','),
];

if (!process.send) {
  const base = `./data/test-link-code-${process.pid}`;
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], {
    env: {
      ...process.env,
      DATABASE_PATH: `${base}.db`,
      SESSIONS_DIR: `${base}-sessions`,
      SESSION_SECRET: 'test-link-code-session-secret-000000000',
      NODE_ENV: 'test',
      LOG_LEVEL: 'trace',
      BAILEYS_LOG_LEVEL: 'trace',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let out = '';
  let err = '';
  child.stdout!.on('data', (chunk) => (out += chunk));
  child.stderr!.on('data', (chunk) => (err += chunk));
  let passed = 0;
  const codes: string[] = [];
  child.on('message', (report: Report) => {
    if ('code' in report) codes.push(report.code);
    else {
      passed += 1;
      console.log(`PASS ${report.passed}`);
    }
  });
  const exit = await new Promise<number | null>((resolve) => child.on('close', resolve));
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${base}.db${suffix}`, { force: true });
  rmSync(`${base}-sessions`, { recursive: true, force: true });
  if (exit !== 0) {
    console.error(err || out.slice(-3000));
    console.error(`FAIL after ${passed} passed`);
    process.exit(1);
  }

  // Only worth something if the logs really were on, ours and Baileys'.
  assert.ok(codes.length > 10, `only ${codes.length} codes were given`);
  assert.match(out, /wa link code given/);
  assert.match(out, /"msg":"xml send"/);
  assert.match(out, /\/api\/wa\/link-code/);
  for (const code of codes) {
    for (const text of spellings(code)) {
      assert.ok(!out.includes(text) && !err.includes(text), 'a code reached the logs');
    }
  }
  console.log(`PASS no log line has any of the ${codes.length} codes in it`);
  console.log(`OK ${passed + 1} tests passed`);
  process.exit(0);
}

// ---- from here on: the child ----

// The only thing here that would reach the internet: asking for the current
// WhatsApp Web version. Without an answer Baileys uses the one it shipped with.
const realFetch = globalThis.fetch;
globalThis.fetch = () => Promise.reject(new Error('no internet in tests'));

const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { eq } = await import('drizzle-orm');
const { BufferJSON, initAuthCreds } = await import('@whiskeysockets/baileys');
const { env } = await import('../src/config/env.js');
const { db, sqlite } = await import('../src/db/client.js');
const { users, waConnections } = await import('../src/db/schema.js');
const { normalizeToE164 } = await import('../src/lib/phone.js');
const { quietConsole } = await import('../src/lib/quiet-console.js');
const { signSessionId } = await import('../src/lib/cookie-signer.js');
const { computeCsrfToken } = await import('../src/lib/csrf.js');
const auth = await import('../src/modules/auth/service.js');
const manager = await import('../src/modules/wa-sessions/manager.js');
const { createApp } = await import('../src/server.js');
const { pairedCreds } = await import('./helpers/fake-whatsapp.js');
const { FakeLinking } = await import('./helpers/fake-linking.js');

type Manager = typeof manager.sessionManager;

quietConsole();
migrate(db, { migrationsFolder: './drizzle' });

const PHONE = '0812-3456-7890';
const E164 = '+6281234567890';
const MINUTE = 60_000;

// ---- fixtures ----

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, isTrue: () => boolean, ms = 60_000): Promise<void> {
  for (const end = performance.now() + ms; !isTrue(); await wait(5)) {
    if (performance.now() > end) throw new Error(`still waiting: ${what}`);
  }
}

function addUser(): string {
  const id = randomUUID();
  db.insert(users)
    .values({ id, email: `${id}@example.test`, passwordHash: 'x', timezone: 'Asia/Jakarta' })
    .run();
  return id;
}

let whatsapp: InstanceType<typeof FakeLinking>;
let me = '';
/** The manager, and what a restart puts in its place. */
let wa: any;

/** A process that has just started, as far as sessions are concerned. */
function boot(): void {
  wa = new (manager.sessionManager.constructor as new () => Manager)();
  wa.createSocket = whatsapp.connect;
}

const dir = (userId = me) => `${env.SESSIONS_DIR}/${userId}`;
const handle = (userId = me) => wa.handles.get(userId);
const status = (userId = me): string => wa.getSnapshot(userId).status;
const online = (userId = me): boolean => wa.isConnected(userId);
const row = (userId = me) =>
  db.select().from(waConnections).where(eq(waConnections.userId, userId)).get();
const exists = (path: string): boolean => {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
};
/** Everything in the user's auth folder, byte for byte. */
const onDisk = (userId = me): Record<string, string> =>
  exists(dir(userId))
    ? Object.fromEntries(
        readdirSync(dir(userId)).map((f) => [f, readFileSync(`${dir(userId)}/${f}`, 'base64')]),
      )
    : {};

async function askCode(phone = PHONE, userId = me): Promise<string> {
  const { code } = await wa.linkWithCode(userId, normalizeToE164(phone)!);
  process.send!({ code } satisfies Report);
  return code;
}

/** What an account that is already linked has on disk. */
function storeLink(userId = me): Record<string, string> {
  mkdirSync(dir(userId), { recursive: true });
  writeFileSync(`${dir(userId)}/creds.json`, JSON.stringify(pairedCreds(), BufferJSON.replacer));
  writeFileSync(`${dir(userId)}/session-628111222333.0.json`, '{"kept":true}');
  return onDisk(userId);
}

const setRow = (value: string, userId = me) =>
  db
    .insert(waConnections)
    .values({ userId, status: value as 'connected', updatedAt: new Date() })
    .onConflictDoUpdate({ target: waConnections.userId, set: { status: value as 'connected' } })
    .run();

/** Nothing that was ever handed out is on disk, whatever the test did. */
const given: string[] = [];
function assertNoCodeStored(): void {
  const files = [env.DATABASE_PATH, `${env.DATABASE_PATH}-wal`];
  for (const user of readdirSync(env.SESSIONS_DIR)) {
    for (const f of readdirSync(`${env.SESSIONS_DIR}/${user}`)) {
      files.push(`${env.SESSIONS_DIR}/${user}/${f}`);
    }
  }
  for (const file of files) {
    const text = readFileSync(file, 'latin1');
    for (const code of given) {
      for (const spelling of spellings(code)) {
        assert.ok(!text.includes(spelling), `a code is stored in ${file}`);
      }
    }
  }
}

// ---- tests ----

const tests: Array<[name: string, fn: () => void | Promise<void>, atOnce: number]> = [];
/** Every test starts with one user who has never linked anything. */
const test = (name: string, fn: () => void | Promise<void>, atOnce = 1) =>
  tests.push([name, fn, atOnce]);

// It works

test('a code links the number, and the connection works from then on', async () => {
  // What a page that is open hears, without repeats.
  const events: string[] = [];
  wa.subscribe(me, (e: any) => {
    const heard = e.type === 'status' ? e.value : `${e.type} ${e.value?.code ?? e.value}`;
    if (heard !== events.at(-1)) events.push(heard);
  });
  const code = await askCode();
  assert.match(code, /^[1-9A-HJKLMNP-TV-Z]{8}$/);
  assert.equal(status(), 'qr_pending');
  assert.deepEqual(onDisk(), {}, 'nothing is stored before the phone has confirmed');

  const left = wa.getLinkCode(me);
  assert.equal(left.code, code);
  assert.equal(left.phone, E164);
  assert.ok(left.expiresInMs > 155_000 && left.expiresInMs <= 160_000, `${left.expiresInMs}`);

  const jid = await whatsapp.last.typeOnPhone(code);
  await until('the connection', () => online());
  assert.deepEqual(wa.getSnapshot(me), {
    status: 'connected',
    jid: E164,
    lastError: null,
    code: null,
  });
  assert.equal(whatsapp.connections.length, 2, 'one to link, one after the restart');
  assert.equal(whatsapp.last.config.auth.creds.me.id, jid);

  const creds = JSON.parse(readFileSync(`${dir()}/creds.json`, 'utf8'));
  assert.equal(creds.me.id, jid);
  assert.ok(creds.account);
  assert.equal('pairingCode' in creds, false);
  assert.deepEqual(events, [
    'disconnected',
    'connecting',
    'qr_pending',
    `code ${code}`,
    'connecting',
    'code null',
    'connecting',
    'connected',
  ]);
});

test('WhatsApp gets a name it knows, whatever our own is', async () => {
  await askCode('+14155552671');
  const { hello, config } = whatsapp.last;
  const text = (tag: string) =>
    Buffer.from((hello!.content as any[]).find((c) => c.tag === tag).content).toString();
  assert.equal(hello!.attrs.jid, '14155552671@s.whatsapp.net');
  assert.equal(text('companion_platform_display'), 'Chrome (Mac OS)');
  assert.equal(text('companion_platform_id'), '1');
  assert.equal(text('link_code_pairing_nonce'), '\0');
  assert.deepEqual(config.browser, ['Promitto', 'Chrome', '1.0']);
});

test("under the name of an ordinary connection the request wouldn't get through", async () => {
  // Why there is a CODE_BROWSER. WhatsApp may well take this name, but nobody has
  // seen it do so. If this fails after an upgrade, Baileys asks differently now.
  await wa.connect(me);
  const { sock, config } = whatsapp.last;
  assert.deepEqual(config.browser, ['Promitto', 'Desktop', '1.0']);
  await assert.rejects(sock.requestPairingCode('6281234567890'), { data: 400 });
  const name = (whatsapp.last.hello!.content as any[]).find(
    (c) => c.tag === 'companion_platform_display',
  );
  assert.equal(Buffer.from(name.content).toString(), 'Desktop (Mac OS)');
});

test('a mistyped code links nothing, and does not use up the right one here', async () => {
  const code = await askCode();
  const typo = (code[0] === '2' ? '3' : '2') + code.slice(1);
  await assert.rejects(whatsapp.last.typeOnPhone(typo));
  assert.equal(status(), 'qr_pending');
  assert.deepEqual(onDisk(), {});
  await whatsapp.last.typeOnPhone(code);
  await until('the connection', () => online());
});

// An existing link

test('an account with a link is refused in every state, and nothing about it changes', async () => {
  const before = storeLink();
  for (const state of ['connected', 'connecting', 'failed', 'disconnected', 'qr_pending']) {
    setRow(state);
    boot();
    await assert.rejects(askCode(), { code: 'wa_already_linked', status: 409 }, state);
    assert.deepEqual(onDisk(), before, state);
    assert.equal(row()!.status, state);
    assert.equal(whatsapp.connections.length, 0, `${state}: no connection was opened`);
  }
});

test('a live connection is refused, and stays up', async () => {
  storeLink();
  await wa.connect(me);
  assert.ok(online());
  const before = onDisk();
  const { sock } = handle();
  await assert.rejects(askCode(), { code: 'wa_already_linked' });
  assert.equal(handle().sock, sock);
  assert.ok(online() && whatsapp.last.isOpen);
  assert.deepEqual(onDisk(), before);
});

test('a link that is still being restored at boot is refused, and is restored', async () => {
  storeLink();
  setRow('connected');
  const restoring = wa.restoreAll();
  await assert.rejects(askCode(), { code: 'wa_already_linked' });
  await restoring;
  assert.ok(online());
  assert.equal(whatsapp.connections.length, 1);
});

test('a link between two retries is refused, and its retry still comes', async () => {
  storeLink();
  await wa.connect(me);
  const drop = whatsapp.last.sock.end(new Error('dropped'));
  await until('the retry to be planned', () => handle().reconnectTimer !== null);
  await assert.rejects(askCode(), { code: 'wa_already_linked' });
  assert.notEqual(handle().reconnectTimer, null);
  await drop;
  await until('the retry', () => online());
});

test("files we can't make sense of are left alone, until the user logs out", async () => {
  mkdirSync(dir(), { recursive: true });
  const cases: Array<[file: string, content: string]> = [
    ['creds.json', '{"noiseKey":{"priv'],
    ['creds.json', ''],
    ['creds.json', 'null'],
    ['session-628111222333.0.json', '{}'],
  ];
  for (const [file, content] of cases) {
    writeFileSync(`${dir()}/${file}`, content);
    const before = onDisk();
    await assert.rejects(askCode(), { code: 'wa_already_linked' }, content);
    assert.deepEqual(onDisk(), before);
    rmSync(`${dir()}/${file}`);
  }
  writeFileSync(`${dir()}/creds.json`, '{"noiseKey":{"priv');
  await wa.disconnect(me, { logout: true });
  const moved = readdirSync(env.SESSIONS_DIR).filter((f) => f.startsWith(`${me}.revoked-`));
  assert.equal(moved.length, 1, 'moved aside, as ever');
  await whatsapp.last?.sock.end();
  await askCode();
});

test('after linking with a code, another code is refused like any other link', async () => {
  const code = await askCode();
  const { last } = whatsapp;
  // Confirmed on the phone, but WhatsApp has not restarted the connection yet.
  await last.typeOnPhone(code, { restart: false });
  await assert.rejects(askCode(), { code: 'wa_already_linked' });
  last.streamError(515);
  await until('the gap before the new connection', () => handle().sock === null);
  await assert.rejects(askCode(), { code: 'wa_already_linked' });
  await until('the connection', () => online());
  await assert.rejects(askCode(), { code: 'wa_already_linked' });
  assert.ok(online());
});

test('logging out while a code is waiting never asks WhatsApp to unlink the phone', async () => {
  await askCode();
  const { last } = whatsapp;
  await wa.disconnect(me, { logout: true });
  await until('the connection to close', () => !last.isOpen);
  assert.equal(JSON.stringify(last.received).includes('remove-companion-device'), false);
  assert.equal(status(), 'logged_out');
});

test("one user's code has nothing to do with another user's link", async () => {
  const other = addUser();
  const before = storeLink(other);
  await wa.connect(other);
  const code = await askCode();
  await whatsapp.last.typeOnPhone(code);
  await until('the connection', () => online());
  assert.ok(online(other));
  assert.deepEqual(onDisk(other), before);
}, 2);

// Every way it can end without a link

/** After any of them the account is as if nothing had happened, and can link. */
async function assertNothingLeft(error: RegExp | null): Promise<void> {
  await until('the end', () => status() === 'disconnected');
  const { lastError } = wa.getSnapshot(me);
  if (error) assert.match(lastError, error);
  else assert.equal(lastError, null);
  assert.equal(wa.getLinkCode(me), null);
  assert.equal(handle().pairing, null);
  assert.deepEqual(onDisk(), {});
  await until('every connection to close', () => whatsapp.connections.every((c) => !c.isOpen));
  assert.equal(handle().reconnectTimer, null, 'nothing goes on by itself');
  assert.equal(handle().openPromise, null);

  whatsapp.qrMs = 0;
  const count = whatsapp.connections.length;
  const code = await askCode();
  await whatsapp.last.typeOnPhone(code);
  await until('a new code to work', () => online());
  assert.equal(whatsapp.connections.length, count + 2);
}

test('a code that runs out ends there, and is not renewed by itself', async () => {
  // 4 seconds in all: even a slow machine has its code by then.
  whatsapp.qrs = 4;
  whatsapp.qrMs = 1_000;
  await askCode();
  handle().pairing.expiresAt = Date.now();
  await assertNothingLeft(/ran out/);
});

test('cancelling', async () => {
  await askCode();
  await wa.disconnect(me, { logout: false });
  await assertNothingLeft(null);
});

test('cancelling before there is a code', async () => {
  whatsapp.answer = 'nothing';
  const asking = assert.rejects(askCode(), { code: 'conflict' });
  await until('the question', () => Boolean(whatsapp.connections[0]?.hello));
  await wa.disconnect(me, { logout: false });
  await asking;
  whatsapp.answer = null;
  await assertNothingLeft(null);
});

test('the connection dropping', async () => {
  await askCode();
  void whatsapp.last.sock.end(new Error('dropped'));
  await assertNothingLeft(/no longer works/);
});

test('WhatsApp refusing the connection does not revoke anything', async () => {
  await askCode();
  whatsapp.last.deliver({ tag: 'failure', attrs: { reason: '401' }, content: [] });
  await assertNothingLeft(/no longer works/);
  assert.equal(readdirSync(env.SESSIONS_DIR).some((f) => f.startsWith(`${me}.revoked`)), false);
});

test('WhatsApp withdrawing the code', async () => {
  await askCode();
  whatsapp.last.notify('link_code_companion_reg', [
    { tag: 'link_code_companion_reg', attrs: { stage: 'refresh_code' }, content: [] },
  ]);
  await assertNothingLeft(/Get a new one/);
});

test('WhatsApp wanting a passkey', async () => {
  await askCode();
  whatsapp.last.notify('passkey_prologue_request');
  await assertNothingLeft(/passkey/);
});

test('a restart while a code is waiting', async () => {
  await askCode();
  await wa.shutdown();
  assert.equal(row()!.status, 'qr_pending');
  boot();
  await wa.restoreAll();
  assert.equal(whatsapp.connections.length, 1, 'nothing to restore');
  wa.ensureHandle(me);
  await assertNothingLeft(null);
});

test('a restart right after the phone confirmed comes back linked', async () => {
  const code = await askCode();
  await whatsapp.last.typeOnPhone(code, { restart: false });
  assert.equal(row()!.status, 'connecting');
  await wa.settleCredSaves(handle());
  await wa.shutdown();
  boot();
  await wa.restoreAll();
  assert.ok(online());
  assert.equal(wa.getSnapshot(me).jid, E164);
});

test('a confirmation that arrives while closing is not kept', async () => {
  const code = await askCode();
  const { last } = whatsapp;
  handle().intentionalClose = true;
  await last.typeOnPhone(code, { restart: false });
  await wa.disconnect(me, { logout: false });
  await assertNothingLeft(null);
});

// One connection at a time

test('from QR code to code and back: the old connection goes first', async () => {
  await wa.connect(me);
  assert.ok(wa.getLatestQr(me));
  await askCode();
  assert.equal(wa.getLatestQr(me), null, 'the QR code is gone with its connection');
  assert.equal(whatsapp.connections[0]!.isOpen, false);

  await wa.connect(me);
  assert.equal(whatsapp.connections[1]!.isOpen, false);
  assert.equal(wa.getLinkCode(me), null);
  assert.equal(status(), 'qr_pending');
  assert.ok(wa.getLatestQr(me));

  const code = await askCode();
  await whatsapp.last.typeOnPhone(code);
  await until('the connection', () => online());
  assert.equal(whatsapp.connections.length, 5);
});

test('a second request while the first is under way is turned away', async () => {
  const first = askCode();
  await assert.rejects(askCode(), { code: 'conflict' });
  await assert.rejects(wa.connect(me), { code: 'conflict' });
  await first;
  await assert.rejects(Promise.all([askCode(), wa.connect(me)]), { code: 'conflict' });
  await until('the new code', () => wa.getLinkCode(me) !== null);
});

test('the supervisor leaves an attempt alone', async () => {
  whatsapp.silent = true;
  const asking = assert.rejects(askCode());
  await until('the connection', () => whatsapp.connections.length === 1);
  await wa.reconcile();
  assert.equal(status(), 'connecting');
  assert.equal(wa.getSnapshot(me).lastError, null);
  await wa.disconnect(me, { logout: false });
  await asking;

  whatsapp.silent = false;
  const code = await askCode();
  await wa.reconcile();
  await whatsapp.last.typeOnPhone(code, { restart: false });
  await wa.reconcile();
  assert.equal(whatsapp.connections.length, 2, 'it must not replace the connection being linked');
  whatsapp.last.streamError(515);
  await until('the connection', () => online());
});

// WhatsApp saying no

test('a refused request says so instead of giving a code', async () => {
  const cases: Array<[answer: number, status: number, says: RegExp]> = [
    [400, 502, /didn't give a code/],
    [404, 502, /didn't give a code/],
  ];
  for (const [answer, httpStatus, says] of cases) {
    whatsapp.answer = answer;
    await assert.rejects(askCode(), { status: httpStatus, message: says });
    assert.equal(status(), 'disconnected');
    assert.equal(wa.getLinkCode(me), null);
  }
  whatsapp.answer = null;
  await assertNothingLeft(null);
});

test('no connection or no answer in time', async () => {
  const { codeReadyMs } = wa;
  const from = performance.now();
  await askCode();
  const usual = performance.now() - from;
  wa.codeReadyMs = 60;
  whatsapp.silent = true;
  await assert.rejects(askCode(), { status: 502, message: /didn't answer/ });
  whatsapp.silent = false;
  // Enough to get as far as asking, on any machine.
  wa.codeReadyMs = Math.max(1_000, 5 * usual);
  whatsapp.answer = 'nothing';
  const asked = performance.now();
  await assert.rejects(askCode(), { status: 502, message: /didn't answer/ });
  assert.ok(whatsapp.last.hello, 'it was asked');
  // Baileys itself gives up after a minute.
  assert.ok(performance.now() - asked < wa.codeReadyMs + 30_000);
  whatsapp.answer = null;
  wa.codeReadyMs = codeReadyMs;
  await assertNothingLeft(null);
});

test('after "too many" from WhatsApp the user has to wait an hour', async () => {
  whatsapp.answer = 429;
  await assert.rejects(askCode(), { status: 429, message: /Wait an hour/ });
  whatsapp.answer = null;
  await assert.rejects(askCode(), { status: 429, message: /in 60 minutes/ });
  assert.equal(whatsapp.connections.length, 1, 'WhatsApp is not asked again');
  at(Date.now() + 61 * MINUTE);
  await askCode();
});

test('three codes in half an hour, per user', async () => {
  for (let i = 0; i < 3; i += 1) await askCode();
  const live = wa.getLinkCode(me).code;
  await assert.rejects(askCode(), { code: 'rate_limited', status: 429, message: /in 30 minutes/ });
  assert.equal(whatsapp.connections.length, 3);
  assert.equal(wa.getLinkCode(me).code, live, 'and the code they have keeps working');
  await askCode(PHONE, addUser());
  at(Date.now() + 31 * MINUTE);
  await askCode();
}, 2);

// The endpoint

test('the endpoint: who may use it, what it takes and what it gives', async () => {
  const other = addUser();
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/wa`;
  const headers = (userId: string) => {
    const { id } = auth.createSession({ userId });
    return {
      Cookie: `promitto_sid=${signSessionId(id)}`,
      'X-CSRF-Token': computeCsrfToken(id),
      'Content-Type': 'application/json',
    };
  };
  const post = async (phone: unknown, h: Record<string, string> = headers(me)) => {
    const body = JSON.stringify({ phone });
    const res = await realFetch(`${base}/link-code`, { method: 'POST', headers: h, body });
    return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  };
  /** The first events of a stream, which are the state it starts with. */
  const stream = async (userId: string) => {
    const stop = new AbortController();
    const res = await realFetch(`${base}/events`, { headers: headers(userId), signal: stop.signal });
    const reader = res.body!.getReader();
    let text = '';
    while (!text.includes('"code"')) text += Buffer.from((await reader.read()).value!).toString();
    stop.abort();
    return [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]!));
  };
  // The app has the one manager it was built with.
  const real: any = manager.sessionManager;
  real.createSocket = whatsapp.connect;
  try {
    const { Cookie, ...noCookie } = headers(me);
    assert.equal((await post(PHONE, noCookie)).status, 401);
    assert.equal((await post(PHONE, { Cookie, 'Content-Type': 'application/json' })).status, 403);
    for (const bad of ['', '0812', 'budi', '+62 812 3456 7890 1234 5', undefined, 62812, '1'.repeat(99)]) {
      assert.equal((await post(bad)).status, 400, String(bad));
    }
    assert.equal(whatsapp.connections.length, 0);

    // The same number however it is written, as for contacts.
    const { status: ok, body, headers: got } = await post('62 812 3456 7890');
    process.send!({ code: body.code.code } satisfies Report);
    given.push(body.code.code);
    assert.equal(ok, 200);
    assert.equal(got.get('cache-control'), 'no-store');
    assert.equal(body.status, 'qr_pending');
    assert.equal(body.code.phone, E164);

    const mine = await stream(me);
    assert.deepEqual(mine.map((e) => e.type), ['status', 'code']);
    assert.equal(mine[1].value.code, body.code.code, 'a reloaded page gets the code back');
    assert.deepEqual((await stream(other)).at(-1), { type: 'code', value: null });

    await whatsapp.last.typeOnPhone(body.code.code);
    await until('the connection', () => real.isConnected(me));
    assert.deepEqual((await stream(me)).at(-1), { type: 'code', value: null });
    const refused = await post(PHONE);
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'wa_already_linked']);
  } finally {
    await real.disconnect(me, { logout: false });
    server.close();
    server.closeAllConnections();
  }
});

test('an unused QR code leaves nothing that is in the way of a code', async () => {
  const unused = initAuthCreds();
  const text = JSON.stringify(unused, BufferJSON.replacer);
  // Saved once, saved more than once, and stopped halfway through a save.
  const cases = [['creds.json'], ['creds.json', 'creds.json.bak'], ['creds.json.bak']];
  for (const files of cases) {
    me = addUser();
    mkdirSync(dir(), { recursive: true });
    for (const file of files) writeFileSync(`${dir()}/${file}`, text);
    const code = await askCode();
    const { creds } = whatsapp.last.config.auth;
    assert.notDeepEqual(creds.noiseKey, unused.noiseKey, 'a code starts with its own keys');
    await whatsapp.last.typeOnPhone(code);
    await until('the connection', () => online());
  }
}, 3);

test('a link that only survives as .bak is still a link', async () => {
  const before = storeLink();
  renameSync(`${dir()}/creds.json`, `${dir()}/creds.json.bak`);
  await assert.rejects(askCode(), { code: 'wa_already_linked', message: /still has a WhatsApp link/ });
  assert.deepEqual(Object.values(onDisk()), Object.values(before));
  assert.equal(whatsapp.connections.length, 0);
});

// ---- runner ----

const realNow = Date.now;
/** Move the clock, for limits that take an hour to pass. */
function at(ms: number): void {
  const shift = ms - realNow();
  Date.now = () => realNow() + shift;
}

// quietConsole() has taken console.error.
function fail(err: unknown, where: string): never {
  writeSync(2, `${inspect(err)}\n${where}\n`);
  process.exit(1);
}

process.on('unhandledRejection', (err) => {
  // Fatal in main.ts too.
  fail(err, 'nobody handled this rejection');
});

const send = process.send!.bind(process);
process.send = (report: Report) => {
  if ('code' in report) given.push(report.code);
  return send(report);
};

let name = '';
try {
  mkdirSync(env.SESSIONS_DIR, { recursive: true });
  for (const [title, fn, atOnce] of tests) {
    name = title;
    whatsapp = await FakeLinking.start();
    db.delete(waConnections).run();
    boot();
    me = addUser();
    await Promise.race([
      fn(),
      wait(120_000).then(() => {
        throw new Error('the test never finished');
      }),
    ]);
    assert.ok(whatsapp.mostAtOnce <= atOnce, `${whatsapp.mostAtOnce} connections at once`);
    assertNoCodeStored();
    await wa.shutdown();
    whatsapp.close();
    Date.now = realNow;
    process.send({ passed: title } satisfies Report);
  }
} catch (err) {
  fail(err, `in "${name}"`);
}
sqlite.close();
// Timers inside Baileys would keep this process going for minutes. The reports are
// delivered in order, so once this one is through all of them are.
send({ passed: 'nothing was left behind in a file or the database' }, () => process.exit(0));
