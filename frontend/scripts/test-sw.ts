/**
 * public/sw.js, run against a pretend network and cache. It decides what opens
 * on a phone with no signal, and a mistake in it stays on phones after a fix.
 *
 *   docker compose exec frontend npx tsx scripts/test-sw.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { check, finish, settle } from './check';

const SITE = 'https://promitto.test';
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const pathOf = (r: string | { url: string }) =>
  new URL(typeof r === 'string' ? r : r.url, SITE).pathname;

const ONE: Record<string, string> = {
  '/': '<script src="/assets/index-aaaaaaa1.js"></script><link href="/assets/index-bbbbbbb1.css">',
  '/assets/index-aaaaaaa1.js': 'import("./WhatsApp-ccccccc1.js")',
  '/assets/index-bbbbbbb1.css': 'url(/assets/geist-latin-ddddddd1.woff2)',
  '/assets/WhatsApp-ccccccc1.js': 'page one',
  '/assets/geist-latin-ddddddd1.woff2': 'font',
};
const TWO: Record<string, string> = {
  '/': '<script src="/assets/index-aaaaaaa2.js"></script><link href="/assets/index-bbbbbbb1.css">',
  '/assets/index-aaaaaaa2.js': 'import("./WhatsApp-ccccccc2.js")',
  '/assets/index-bbbbbbb1.css': 'url(/assets/geist-latin-ddddddd1.woff2)',
  '/assets/WhatsApp-ccccccc2.js': 'page two',
  '/assets/geist-latin-ddddddd1.woff2': 'font',
};

/** Like a real answer, it remembers what it was for, and so do its copies. */
function withAddress(res: Response, url: string): Response {
  const { clone } = res;
  return Object.defineProperties(res, {
    url: { value: url },
    clone: { value: () => withAddress(clone.call(res), url) },
  });
}

function makeWorker() {
  const caches = new Map<string, Map<string, Response>>();
  const handlers: Record<string, (event: unknown) => void> = {};
  const net = {
    files: ONE,
    mode: 'ok' as 'ok' | 'down' | 'hang' | 'proxy404',
    asked: [] as string[],
  };
  /** Ends the wait for the network. */
  const timers: Array<() => void> = [];

  function openCache(name: string) {
    if (!caches.has(name)) caches.set(name, new Map());
    const kept = caches.get(name)!;
    return {
      match: async (r: string) => kept.get(pathOf(r))?.clone(),
      put: async (r: string, res: Response) => void kept.set(pathOf(r), res),
      delete: async (r: string) => kept.delete(pathOf(r)),
      keys: async () => [...kept.keys()].map((path) => ({ url: SITE + path })),
    };
  }

  async function fetch(r: string | { url: string }) {
    const path = pathOf(r);
    net.asked.push(path);
    if (net.mode === 'down') throw new TypeError('Failed to fetch');
    if (net.mode === 'hang') return new Promise(() => {});
    const isFile = path.startsWith('/assets/');
    const body = net.files[isFile ? path : '/'];
    if (net.mode === 'proxy404' || body === undefined) {
      return new Response('404 page not found', { status: 404 });
    }
    return withAddress(
      new Response(body, { headers: { 'content-type': isFile ? 'text/plain' : 'text/html' } }),
      SITE + path,
    );
  }

  vm.runInNewContext(source, {
    self: {
      location: { origin: SITE },
      addEventListener: (type: string, fn: (event: unknown) => void) => (handlers[type] = fn),
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async (name: string) => openCache(name),
      keys: async () => [...caches.keys()],
      delete: async (name: string) => caches.delete(name),
    },
    setTimeout: (fn: () => void) => timers.push(fn),
    fetch,
    Response,
    URL,
  });

  async function fire(type: 'install' | 'activate') {
    const work: Promise<unknown>[] = [];
    handlers[type]!({ waitUntil: (p: Promise<unknown>) => work.push(p) });
    await Promise.all(work);
  }

  /** The text the worker answers with, or null if it leaves the request alone. */
  async function get(path: string, { method = 'GET', mode = 'cors' } = {}) {
    let answer: Promise<Response> | undefined;
    const work: Promise<unknown>[] = [];
    handlers.fetch!({
      request: { url: SITE + path, method, mode },
      respondWith: (p: Promise<Response>) => (answer = p),
      waitUntil: (p: Promise<unknown>) => work.push(p),
    });
    if (!answer) return null;
    if (net.mode === 'hang') {
      await settle();
      timers.forEach((fn) => fn());
    } else {
      await Promise.all(work);
    }
    return (await answer).text();
  }
  const open = (path: string) => get(path, { mode: 'navigate' });
  const saved = () => [...(caches.get('promitto-v2')?.keys() ?? [])].sort();

  return { net, caches, openCache, fire, get, open, saved };
}

async function installed() {
  const w = makeWorker();
  await w.fire('install');
  await w.fire('activate');
  w.net.asked = [];
  return w;
}

await check('installing saves the page and every file of the build', async () => {
  const w = await installed();
  assert.deepEqual(w.saved(), Object.keys(ONE).sort());
});

await check('it takes over from the old worker, and drops its cache only then', async () => {
  const w = makeWorker();
  await w.openCache('promitto-shell-v1').put('/', new Response('old page'));
  await w.fire('install');
  assert.ok(w.caches.has('promitto-shell-v1'));
  await w.fire('activate');
  assert.deepEqual([...w.caches.keys()], ['promitto-v2']);
});

await check('with nothing to save it does not install, so the old one stays', async () => {
  for (const mode of ['down', 'proxy404'] as const) {
    const w = makeWorker();
    w.net.mode = mode;
    await assert.rejects(w.fire('install'), undefined, mode);
  }
});

await check('it leaves the API, writes and plain files alone', async () => {
  const w = await installed();
  assert.equal(await w.get('/api/scheduler?status=upcoming'), null);
  assert.equal(await w.open('/api/contacts/1/avatar'), null);
  assert.equal(await w.get('/assets/x', { method: 'POST' }), null);
  assert.equal(await w.open('/robots.txt'), null);
});

await check('opening the app after a deploy gets the new build and drops the old files', async () => {
  const w = await installed();
  w.net.files = TWO;
  assert.equal(await w.open('/app/schedule'), TWO['/']);
  assert.deepEqual(w.saved(), Object.keys(TWO).sort());
});

await check('the address of an invite, which lets anyone set the password, is not saved', async () => {
  const w = await installed();
  w.net.files = TWO;
  await w.open('/invite/secret-token');
  const page = w.caches.get('promitto-v2')!.get('/')!;
  assert.deepEqual([page.url, await page.clone().text()], ['', TWO['/']]);
  assert.equal(page.headers.get('content-type'), 'text/html');

  // One saved with its address by an earlier version is replaced.
  const old = new Response(TWO['/'], { headers: { 'content-type': 'text/html' } });
  w.caches.get('promitto-v2')!.set('/', withAddress(old, `${SITE}/invite/secret-token`));
  await w.open('/app');
  assert.equal(w.caches.get('promitto-v2')!.get('/')!.url, '');
});

await check('no signal, or a proxy error mid-deploy: the saved build opens', async () => {
  for (const mode of ['down', 'proxy404'] as const) {
    const w = await installed();
    w.net.mode = mode;
    assert.equal(await w.open('/app'), ONE['/'], mode);
    for (const path of Object.keys(ONE)) {
      if (path !== '/') assert.equal(await w.get(path), ONE[path], `${mode} ${path}`);
    }
    assert.deepEqual(w.saved(), Object.keys(ONE).sort(), mode);
  }
});

await check('a network that never answers is not waited for', async () => {
  const w = await installed();
  w.net.mode = 'hang';
  assert.equal(await w.open('/app'), ONE['/']);
});

await check('a build that could not be saved completely leaves the old one alone', async () => {
  const w = await installed();
  w.net.files = { ...TWO };
  delete w.net.files['/assets/index-aaaaaaa2.js'];
  await w.open('/app');
  w.net.mode = 'down';
  assert.equal(await w.open('/app'), ONE['/']);
  assert.equal(await w.get('/assets/index-aaaaaaa1.js'), ONE['/assets/index-aaaaaaa1.js']);
});

await check('saved files are not downloaded again', async () => {
  const w = await installed();
  await w.open('/app');
  await w.get('/assets/index-aaaaaaa1.js');
  assert.deepEqual(w.net.asked, ['/app']);
});

finish();
