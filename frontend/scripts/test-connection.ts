/**
 * What happens on a bad connection and across a deploy: api/client.ts and
 * api/sse.ts, with lib/request-rules.ts and lib/load-page.ts behind them.
 *
 *   docker compose exec frontend npx tsx scripts/test-connection.ts
 */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { ApiError, apiRequest, setUnauthorizedHandler } from '../src/api/client';
import { subscribeSse } from '../src/api/sse';
import { loadPage, PageLoadError } from '../src/lib/load-page';
import { timeLimit } from '../src/lib/request-rules';
import { check, fakeStorage, finish, setGlobal, settle } from './check';

const phone = { onLine: true };
const page = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });
setGlobal('navigator', phone);
setGlobal('window', new EventTarget());
setGlobal('document', page);

// ------------------------------------------------------------------- requests

async function failure(request: Promise<unknown>): Promise<ApiError> {
  const err: unknown = await request.then(
    () => new Error('it should have failed'),
    (e: unknown) => e,
  );
  if (err instanceof ApiError) return err;
  throw err;
}

const answerWith = (body: string | null, status: number) =>
  setGlobal('fetch', async () => new Response(body, { status }));

await check('time limits leave room for what is slow on the server', () => {
  const slow = [
    // Waits up to 15s for WhatsApp, on top of the phone's own delay.
    ['POST', '/api/wa/connect'],
    ['POST', '/api/auth/login'],
    ['POST', '/api/invite/token'],
    ['POST', '/api/settings/password'],
    ['POST', '/api/settings/purge-data'],
    ['DELETE', '/api/settings/account'],
    ['POST', '/api/users'],
    ['DELETE', '/api/users/1'],
  ] as const;
  for (const [method, path] of slow) assert.equal(timeLimit(method, path), 60_000, path);
  assert.equal(timeLimit('POST', '/api/scheduler'), 30_000);
  assert.equal(timeLimit('GET', '/api/wa/status'), 20_000);
  assert.equal(timeLimit('POST', '/api/auth/logout'), 10_000);
});

await check('a request that never finishes is given up, with a message that fits', async () => {
  setGlobal(
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
      }),
  );
  const cases = [
    ['GET', '/api/contacts?limit=5', 20_000, /taking too long/],
    ['POST', '/api/scheduler', 30_000, /may be scheduled already.*won't be scheduled twice/],
    ['POST', '/api/contacts', 30_000, /may have worked/],
    ['POST', '/api/auth/login', 60_000, /taking too long/],
  ] as const;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const [method, path, limit, words] of cases) {
      let over = false;
      const request = failure(apiRequest(path, { method })).finally(() => (over = true));
      mock.timers.tick(limit - 1);
      await settle();
      assert.equal(over, false, `${path} gave up early`);
      mock.timers.tick(1);
      const err = await request;
      assert.equal(err.code, 'timeout');
      assert.match(err.message, words);
    }
  } finally {
    mock.timers.reset();
  }
});

await check('no connection', async () => {
  setGlobal('fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.match((await failure(apiRequest('/api/contacts'))).message, /Can't reach Promitto/);
  phone.onLine = false;
  const err = await failure(apiRequest('/api/contacts'));
  phone.onLine = true;
  assert.match(err.message, /You're offline/);
  assert.deepEqual([err.status, err.code], [0, 'network']);
});

await check('an answer from the proxy is never taken for one from Promitto', async () => {
  let signedOut = 0;
  setUnauthorizedHandler(() => (signedOut += 1));
  const answers = [
    // What a deploy looks like from outside.
    ['404 page not found\n', 404],
    ['Bad Gateway', 502],
    ['<html>sign in to this wifi</html>', 200],
    ['nope', 401],
  ] as const;
  for (const [body, status] of answers) {
    answerWith(body, status);
    const err = await failure(apiRequest('/api/contacts'));
    assert.deepEqual([err.status, err.code], [503, 'unavailable'], body);
  }
  assert.equal(signedOut, 0);
});

await check("Promitto's own answers come through", async () => {
  let signedOut = 0;
  setUnauthorizedHandler(() => (signedOut += 1));
  answerWith('{"ok":1}', 200);
  assert.deepEqual(await apiRequest('/api/contacts'), { ok: 1 });
  answerWith(null, 204);
  assert.equal(await apiRequest('/api/contacts/1', { method: 'DELETE' }), undefined);
  answerWith('{"error":{"code":"conflict","message":"Taken","details":1}}', 409);
  const err = await failure(apiRequest('/api/contacts', { method: 'POST' }));
  assert.deepEqual([err.status, err.code, err.message, err.details], [409, 'conflict', 'Taken', 1]);
  answerWith('{"error":{"code":"unauthorized","message":"x"}}', 401);
  await failure(apiRequest('/api/auth/me'));
  assert.equal(signedOut, 0);
  await failure(apiRequest('/api/contacts'));
  assert.equal(signedOut, 1);
});

// ----------------------------------------------------- pages with their own file

await check('a missing page file reloads once, and never in a loop', async () => {
  const storage = fakeStorage();
  setGlobal('sessionStorage', storage);
  const warn = mock.method(console, 'warn', () => {});
  let reloads = 0;
  const reload = () => void (reloads += 1);
  const missing = async () => {
    throw new TypeError('Failed to fetch dynamically imported module');
  };
  try {
    void loadPage(missing, reload);
    await settle();
    assert.equal(reloads, 1);
    // Still missing after the reload.
    await assert.rejects(loadPage(missing, reload), PageLoadError);
    await assert.rejects(loadPage(missing, reload), PageLoadError);
    assert.equal(reloads, 1);
    // It loads again, so the next deploy may reload once more.
    assert.equal(await loadPage(async () => 'page', reload), 'page');
    void loadPage(missing, reload);
    await settle();
    assert.equal(reloads, 2);

    storage.kept.clear();
    phone.onLine = false;
    await assert.rejects(loadPage(missing, reload), PageLoadError);
    phone.onLine = true;
    setGlobal('sessionStorage', undefined);
    await assert.rejects(loadPage(missing, reload), PageLoadError);
    assert.equal(reloads, 2, 'offline, or with no way to remember the reload');
  } finally {
    warn.mock.restore();
  }
});

// --------------------------------------------------------------- event stream

class FakeEventSource {
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 0;
  onopen: () => void = () => {};
  onerror: (e: unknown) => void = () => {};
  onmessage: (e: { data: string }) => void = () => {};
  constructor() {
    FakeEventSource.all.push(this);
  }
  close() {
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen();
  }
  /** Any answer but 200. The browser won't try again by itself. */
  refuse() {
    this.readyState = 2;
    this.onerror({});
  }
}
setGlobal('EventSource', FakeEventSource);
const streams = FakeEventSource.all;
const latest = () => streams.at(-1)!;

function look(visibilityState: 'visible' | 'hidden') {
  page.visibilityState = visibilityState;
  page.dispatchEvent(new Event('visibilitychange'));
}

type Stream = {
  wait: (ms: number) => void;
  gaveUp: () => boolean;
  close: () => void;
  got: unknown[];
};

/** One open stream, and a clock that only moves on `wait`. */
function withStream(run: (s: Stream) => void) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let gaveUp = false;
  const got: unknown[] = [];
  const close = subscribeSse('/api/wa/events', {
    onMessage: (m) => got.push(m),
    onError: (_e, { willRetry }) => (gaveUp ||= !willRetry),
  });
  try {
    latest().open();
    run({ wait: (ms) => mock.timers.tick(ms), gaveUp: () => gaveUp, close, got });
  } finally {
    close();
    mock.timers.reset();
  }
}

await check('the stream comes back by itself after a deploy', () =>
  withStream(({ wait, gaveUp }) => {
    latest().refuse();
    let seconds = 0;
    while (latest().readyState !== 1) {
      assert.ok(seconds < 25, 'not back within 25s');
      wait(1_000);
      seconds += 1;
      if (latest().readyState !== 0) continue;
      // Promitto is away for 13 seconds.
      if (seconds <= 13) latest().refuse();
      else latest().open();
    }
    wait(120_000);
    assert.equal(gaveUp(), false);
  }),
);

await check('it says so after 30s without a connection, and stops', () =>
  withStream(({ wait, gaveUp }) => {
    latest().refuse();
    wait(29_999);
    assert.equal(gaveUp(), false);
    wait(1);
    assert.equal(gaveUp(), true);
    const count = streams.length;
    window.dispatchEvent(new Event('online'));
    wait(600_000);
    assert.equal(streams.length, count);
  }),
);

await check('a phone that slept gets a new stream, a quick look away does not', () =>
  withStream(({ wait }) => {
    const first = latest();
    look('hidden');
    wait(5_000);
    look('visible');
    assert.equal(latest(), first);
    look('hidden');
    wait(3_600_000);
    look('visible');
    assert.notEqual(latest(), first);
    assert.equal(first.readyState, FakeEventSource.CLOSED);
  }),
);

await check('coming back online does not wait for the next retry', () =>
  withStream(() => {
    const first = latest();
    first.refuse();
    window.dispatchEvent(new Event('online'));
    assert.notEqual(latest(), first);
  }),
);

await check('after closing, nothing comes through and nothing reopens', () =>
  withStream(({ wait, close, got }) => {
    latest().onmessage({ data: '{"n":1}' });
    const count = streams.length;
    close();
    latest().onmessage({ data: '{"n":2}' });
    window.dispatchEvent(new Event('online'));
    look('hidden');
    wait(3_600_000);
    look('visible');
    assert.deepEqual(got, [{ n: 1 }]);
    assert.equal(streams.length, count);
  }),
);

finish();
