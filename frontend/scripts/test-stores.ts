/**
 * What one user leaves behind for the next on the same phone: signing out never
 * reloads the page, so anything a store forgets to clear is shown to them.
 *
 *   docker compose exec frontend npx tsx scripts/test-stores.ts
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import type { StoreApi } from 'zustand';
import { check, finish, setGlobal, settle } from './check';
import { next, page, reloads, storage, useSession, waiting, type Waiting } from './fake-browser';

class FakeEventSource {
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 1;
  onmessage?: (e: { data: string }) => void;
  constructor() {
    FakeEventSource.all.push(this);
  }
  close() {
    this.readyState = 2;
  }
}
setGlobal('EventSource', FakeEventSource);

const { apiRequest } = await import('../src/api/client');
const { useAuthStore } = await import('../src/stores/auth');
const { useComposeStore } = await import('../src/stores/compose');
const { useContactsStore } = await import('../src/stores/contacts');
const { useScheduleStore } = await import('../src/stores/schedule');
const { useUiStore } = await import('../src/stores/ui');
const { useWaStore } = await import('../src/stores/wa');

const auth = () => useAuthStore.getState();
const compose = () => useComposeStore.getState();
const wa = () => useWaStore.getState();
const toasts = () => useUiStore.getState().toasts;

const user = (id: string) => ({ id, email: `${id}@example.test`, role: 'user' }) as never;
const ani = { jid: '1@s.whatsapp.net', displayName: 'Ani', phone: '+1' };
const budi = { jid: '2@s.whatsapp.net', displayName: 'Budi', phone: '+2' };
const connectedAs = (jid: string) => ({ status: 'connected', jid, lastError: null });
const NO_SESSION = { error: { code: 'unauthorized', message: 'x' } };

/** Start clean, signed in as `id`. */
function signIn(id: string) {
  auth().signedOut();
  waiting.length = 0;
  storage.kept.clear();
  auth().setUser(user(id));
  compose().restore(id);
}

/** The session ends on the server, and the next request finds out. */
async function expireSession() {
  void apiRequest('/api/contacts').catch(() => {});
  next('/api/contacts').reply(401, NO_SESSION);
  await settle();
  next('/api/auth/me').reply(401, NO_SESSION);
  await settle();
  assert.equal(auth().status, 'unauthorized');
}

// ------------------------------------------------------------ clearing stores

// Signing out sets it to "nobody" rather than back to the start.
const NOT_CLEARED = ['auth'];

/**
 * Finds the stores itself and puts something in every field, so a new store that
 * clearUserStores doesn't know about fails here without anyone listing it.
 */
async function everyStoreIsCleared(leave: () => void | Promise<void>) {
  type AnyStore = StoreApi<Record<string, unknown>>;
  const stores: Array<{ file: string; store: AnyStore }> = [];
  for (const file of readdirSync(new URL('../src/stores/', import.meta.url))) {
    if (NOT_CLEARED.includes(file.replace(/\.ts$/, ''))) continue;
    const found = Object.values(await import(`../src/stores/${file}`)).filter(
      (x): x is AnyStore => typeof x === 'function' && 'getInitialState' in x,
    );
    assert.ok(found.length > 0, `stores/${file} exports no store`);
    stores.push(...found.map((store) => ({ file, store })));
  }

  const data = (s: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v !== 'function'));
  for (const { store } of stores) {
    const fields = Object.keys(data(store.getInitialState()));
    store.setState(Object.fromEntries(fields.map((f) => [f, 'left by the last user'])));
  }
  await leave();
  for (const { file, store } of stores) {
    assert.deepEqual(
      data(store.getState()),
      data(store.getInitialState()),
      `stores/${file} still holds data. Clear it in clearUserStores (stores/auth.ts).`,
    );
  }
}

await check('signing out or deleting the account clears every store', async () => {
  signIn('a');
  await everyStoreIsCleared(() => auth().signedOut());
});

await check('an expired session clears every store', async () => {
  signIn('a');
  await everyStoreIsCleared(expireSession);
});

// --------------------------------------------------------------------- drafts

await check('a draft belongs to one user', async () => {
  signIn('a');
  compose().prefill({ recipient: ani, messageText: 'for Ani' });
  await expireSession();
  compose().restore('b');
  assert.deepEqual([compose().recipient, compose().messageText], [null, '']);
});

await check('after an expired session the draft is back for its owner', async () => {
  signIn('a');
  compose().prefill({ recipient: ani, messageText: 'for Ani', resendOf: 'f1' });
  await expireSession();
  compose().restore('a');
  assert.deepEqual(
    [compose().recipient, compose().messageText, compose().resendOf],
    [ani, 'for Ani', 'f1'],
  );
});

await check('signing out deletes the draft from the phone', async () => {
  signIn('a');
  compose().setMessageText('private');
  assert.equal(storage.kept.size, 1);
  const done = auth().logout();
  next('/api/auth/logout').reply(204);
  await done;
  assert.equal(storage.kept.size, 0);
  compose().setMessageText('typed while signed out');
  assert.equal(storage.kept.size, 0);
});

await check('signing out forgets that user on this phone, also what was never opened', async () => {
  signIn('a');
  // As after a reload on another page: nothing has looked at the draft yet.
  compose().release();
  const mine = ['draft', 'failures-seen', 'failures-settled'].map((k) => `promitto:${k}:a`);
  for (const key of [...mine, 'promitto:draft:b']) storage.kept.set(key, '1');
  const done = auth().logout();
  next('/api/auth/logout').reply(204);
  await done;
  assert.deepEqual([...storage.kept.keys()], ['promitto:draft:b']);
});

await check('a damaged draft is ignored', () => {
  signIn('b');
  for (const bad of ['{', 'null', '7', '{"recipient":{"jid":1},"messageText":5}']) {
    compose().release();
    storage.kept.set('promitto:draft:b', bad);
    compose().restore('b');
    assert.deepEqual([compose().recipient, compose().messageText], [null, ''], bad);
  }
});

// Scheduling a draft with resendOf settles that failed send, so it may only stay
// while the draft really is another try of it.
await check('resendOf lasts until it is a different message', () => {
  signIn('a');
  const survives = (change: () => void) => {
    compose().prefill({ recipient: ani, messageText: 'hi', resendOf: 'f1' });
    change();
    return compose().resendOf === 'f1';
  };
  assert.ok(
    survives(() => compose().setMessageText('hi there')),
    'edited',
  );
  assert.ok(
    survives(() => compose().setRecipient({ ...ani })),
    'same person',
  );
  assert.ok(!survives(() => compose().setRecipient(budi)), 'someone else');
  assert.ok(!survives(() => compose().setRecipient(null)), 'nobody');
  assert.ok(!survives(() => compose().setMessageText(' ')), 'emptied');
  assert.ok(!survives(() => compose().prefill({ recipient: ani })), 'another message');
  assert.ok(!survives(() => compose().clear()), 'scheduled');
});

// --------------------------------------------------------------- late answers

await check('each store ignores an answer from before its reset', async () => {
  signIn('a');
  void useContactsStore.getState().load();
  void useScheduleStore.getState().load('a');
  void wa().fetchStatus();
  useContactsStore.getState().reset();
  useScheduleStore.getState().reset();
  wa().reset();
  next('/api/contacts/recent').reply(200, { contacts: [ani] });
  for (const s of ['upcoming', 'recurring']) {
    const items = [{ id: s, nextRunAt: 1 }];
    next(`/api/scheduler?status=${s}`).reply(200, { kind: 'scheduled', items });
  }
  next('/api/scheduler?status=failed').reply(200, { kind: 'sent', items: [] });
  next('/api/wa/status').reply(200, connectedAs('+1'));
  await settle();
  const { recent, loaded } = useContactsStore.getState();
  assert.deepEqual([recent, loaded], [[], false]);
  const schedule = useScheduleStore.getState();
  assert.deepEqual([schedule.nextUp, schedule.loaded], [[], false]);
  assert.deepEqual([wa().jid, wa().known], [null, false]);
});

await check("the first user's WhatsApp answers don't reach the second", async () => {
  signIn('a');
  void wa().fetchStatus();
  void wa().connect();
  void wa().disconnect();
  void wa().logout();
  const old = ['status', 'connect', 'disconnect', 'logout'].map((r) => next(`/api/wa/${r}`));
  auth().signedOut();
  auth().setUser(user('b'));
  void wa().fetchStatus();
  next('/api/wa/status').reply(200, connectedAs('+2'));
  await settle();
  for (const request of old) {
    request.reply(200, connectedAs('+1'));
    await settle();
    assert.equal(wa().jid, '+2', request.url);
  }
});

await check("the first user's event stream is closed, and its late events dropped", () => {
  signIn('a');
  wa().subscribe();
  const old = FakeEventSource.all.at(-1)!;
  auth().signedOut();
  assert.equal(old.readyState, FakeEventSource.CLOSED);
  auth().setUser(user('b'));
  wa().subscribe();
  assert.notEqual(FakeEventSource.all.at(-1), old);
  const late = (event: unknown) => old.onmessage!({ data: JSON.stringify(event) });
  late({ type: 'status', value: 'connected', jid: '+1', error: null });
  late({ type: 'qr', value: 'code' });
  assert.deepEqual([wa().jid, wa().latestQr], [null, null]);
});

await check('an Undo tapped just before signing out says nothing to the next user', async () => {
  // As in pages/Schedule.tsx: ask, then say how it went.
  const pushToast = useUiStore.getState().pushToast;
  const undo = () =>
    apiRequest('/api/scheduler/m1/undo-cancel', { method: 'POST' }).then(
      () => pushToast({ message: 'It’s back', level: 'success' }),
      () => pushToast({ message: 'That didn’t work', level: 'error' }),
    );
  for (const status of [200, 404]) {
    signIn('a');
    pushToast({ message: 'Cancelled', level: 'success', action: { label: 'Undo', run: undo } });
    void undo();
    const request = next('/api/scheduler/m1/undo-cancel');
    auth().signedOut();
    auth().setUser(user('b'));
    request.reply(status, { error: { code: 'not_found', message: 'x' } });
    await settle();
    assert.deepEqual(toasts(), [], String(status));
  }
});

await check('an Undo goes away when its message changes, and only that one', () => {
  signIn('a');
  const { pushToast, dropActionsFor } = useUiStore.getState();
  const action = { label: 'Undo', run: async () => {} };
  for (const about of ['m1', 'm2']) pushToast({ message: about, level: 'success', action, about });
  pushToast({ message: 'Saved', level: 'success' });
  dropActionsFor('m1');
  dropActionsFor('m3');
  assert.deepEqual(toasts().map((t) => t.message), ['m2', 'Saved']);
});

await check("a late session check for the first user doesn't sign out the second", async () => {
  signIn('a');
  void apiRequest('/api/contacts').catch(() => {});
  next('/api/contacts').reply(401, NO_SESSION);
  await settle();
  const late = next('/api/auth/me');
  auth().signedOut();
  auth().setUser(user('b'));
  late.reply(401, NO_SESSION);
  await settle();
  assert.deepEqual(auth().user, user('b'));
});

// ------------------------------------------------- someone else, in another tab

/** Signed in as `id`, in the session with this token. */
async function signInWith(id: string, token: string) {
  auth().signedOut();
  waiting.length = 0;
  storage.kept.clear();
  useSession(token);
  const done = auth().fetchMe();
  next('/api/auth/me').reply(200, user(id));
  await done;
  compose().restore(id);
  reloads.count = 0;
}
const create = () =>
  void apiRequest('/api/scheduler', { method: 'POST', body: { x: 1 } }).catch(() => {});

await check('every write carries the token of the session this tab was opened with', async () => {
  await signInWith('a', 'token-a');
  // The other tab can do it at any moment, also right after this one looked. The
  // server refuses this write, because the token isn't of the session it came in.
  let looks = 0;
  Object.defineProperty(page, 'cookie', {
    configurable: true,
    get: () => `promitto_csrf=${(looks += 1) === 1 ? 'token-a' : 'token-b'}`,
  });
  create();
  Object.defineProperty(page, 'cookie', { configurable: true, writable: true, value: '' });
  assert.equal(next('/api/scheduler').token, 'token-a');
});

await check('after someone else signed in nothing is sent, and the page starts over', async () => {
  await signInWith('a', 'token-a');
  compose().setMessageText('from a');
  useSession('token-b');
  create();
  void apiRequest('/api/auth/logout', { method: 'POST' });
  await settle();
  assert.deepEqual(waiting.map((w) => w.url), ['/api/auth/me']);
  next('/api/auth/me').reply(200, user('b'));
  await settle();
  assert.deepEqual([waiting.length, reloads.count], [0, 1]);
  assert.equal(compose().messageText, '');
  assert.ok(storage.kept.get('promitto:draft:a')?.includes('from a'), 'the draft is still theirs');
});

await check('what was read with their cookies never reaches the screen', async () => {
  await signInWith('a', 'token-a');
  void useContactsStore.getState().load();
  const request = next('/api/contacts/recent');
  useSession('token-b');
  request.reply(200, { contacts: [budi] });
  await settle();
  assert.deepEqual(useContactsStore.getState().recent, []);
  next('/api/auth/me').reply(200, user('b'));
  await settle();
  assert.deepEqual([useContactsStore.getState().recent, reloads.count], [[], 1]);
});

await check('the same person signing in again in another tab changes nothing', async () => {
  await signInWith('a', 'token-a');
  useSession('token-a2');
  create();
  await settle();
  next('/api/auth/me').reply(200, user('a'));
  await settle();
  assert.equal(next('/api/scheduler').token, 'token-a2');
  assert.equal(reloads.count, 0);
});

await check('without a connection to find out who it is, nothing is sent either', async () => {
  await signInWith('a', 'token-a');
  useSession('token-b');
  const sent = assert.rejects(
    apiRequest('/api/scheduler', { method: 'POST' }),
    /Can't reach Promitto/,
  );
  await settle();
  next('/api/auth/me').fail();
  await sent;
  assert.equal(waiting.length, 0);
});

await check('a tab that is only looked at finds out as well', async () => {
  await signInWith('a', 'token-a');
  useSession('token-b');
  page.dispatchEvent(new Event('visibilitychange'));
  next('/api/auth/me').reply(200, user('b'));
  await settle();
  assert.equal(reloads.count, 1);

  await signInWith('a', 'token-a');
  useSession('token-b');
  const other = new BroadcastChannel('promitto:session');
  other.postMessage(null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  other.close();
  next('/api/auth/me').reply(200, user('b'));
  await settle();
  assert.equal(reloads.count, 1);
  useSession(null);
});

// ---------------------------------------------------------------- signing out

await check('signing out only counts once the server confirms it', async () => {
  const unconfirmed: Array<[string, (w: Waiting) => void]> = [
    ['no connection', (w) => w.fail()],
    ['server error', (w) => w.reply(500, { error: { code: 'internal', message: 'x' } })],
  ];
  for (const [why, answer] of unconfirmed) {
    signIn('a');
    compose().setMessageText('draft');
    useWaStore.setState({ jid: '+1' });
    const done = auth().logout();
    answer(next('/api/auth/logout'));
    await assert.rejects(done, undefined, why);
    assert.equal(auth().status, 'authenticated', why);
    assert.deepEqual([compose().messageText, wa().jid], ['draft', '+1'], why);
    assert.deepEqual(
      toasts().map((t) => /still signed in/.test(t.message)),
      [true],
      why,
    );
  }
});

await check('a session that had already ended counts as signed out', async () => {
  signIn('a');
  const done = auth().logout();
  next('/api/auth/logout').reply(401, NO_SESSION);
  await done;
  assert.equal(auth().status, 'unauthorized');
  assert.deepEqual(toasts(), []);
});

await check('tapping sign out twice is one request, and it can be tried again', async () => {
  signIn('a');
  const taps = Promise.allSettled([auth().logout(), auth().logout()]);
  next('/api/auth/logout').fail();
  assert.deepEqual(
    (await taps).map((t) => t.status),
    ['rejected', 'rejected'],
  );
  assert.equal(waiting.length, 0);
  assert.equal(toasts().length, 1);
  const again = auth().logout();
  next('/api/auth/logout').reply(204);
  await again;
  assert.equal(auth().status, 'unauthorized');
});

finish();
