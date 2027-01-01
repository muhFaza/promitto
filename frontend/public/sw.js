// Keeps the app's own files on the phone, so it opens on a weak signal or none.
// Never touches /api/*: old scheduler state would be worse than none.
//
// The cache holds one whole build: the page plus every file it needs. The page
// is saved last, so a saved page never points at files that aren't there. Each
// time the page is opened and the server has a newer build, that one is saved
// and the files of the old one are dropped. Nothing here has to change per
// deploy.

const CACHE = 'promitto-v2';
// The server sends the same page for every address in the app.
const PAGE = '/';
// How long to wait for the network before opening the saved page.
const WAIT_MS = 3_000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    fetch(PAGE, { cache: 'no-cache' })
      .then((res) => {
        if (!isPage(res)) throw new Error('No page to save');
        return saveBuild(res);
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      // Includes `promitto-shell-v1`, from before this kept whole builds.
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    // An address with a dot is a file, like /robots.txt, not a page of the app.
    if (!url.pathname.split('/').pop().includes('.')) event.respondWith(openPage(event));
  } else if (url.pathname.startsWith('/assets/')) {
    event.respondWith(getFile(url.pathname));
  }
});

async function openPage(event) {
  const network = fetch(event.request);
  // Also when the answer comes too late for this visit: the next one gets it.
  event.waitUntil(
    network.then((res) => (isPage(res) ? saveBuild(res.clone()) : undefined)).catch(() => {}),
  );

  const cache = await caches.open(CACHE);
  const saved = await cache.match(PAGE);
  if (!saved) return network;

  const res = await Promise.race([
    network.catch(() => null),
    new Promise((resolve) => setTimeout(resolve, WAIT_MS)),
  ]);
  // While a deploy restarts Promitto, the proxy answers with a bare 404 or 502.
  return res && (res.ok || res.type === 'opaqueredirect') ? res : saved;
}

function isPage(res) {
  return res.ok && (res.headers.get('content-type') || '').includes('text/html');
}

// Shared, so saving a build doesn't download again what the page is loading.
const loading = new Map();

function getFile(path) {
  if (!loading.has(path)) {
    loading.set(
      path,
      loadFile(path).finally(() => loading.delete(path)),
    );
  }
  return loading.get(path).then((res) => res.clone());
}

// The names contain a hash of the content, so a saved file is never outdated.
async function loadFile(path) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(path);
  if (saved) return saved;
  const res = await fetch(path);
  // A full disk must not stop the file from being used now.
  if (res.ok) await cache.put(path, res.clone()).catch(() => {});
  return res;
}

// One at a time, so two builds can't drop each other's files.
let saving = Promise.resolve();

function saveBuild(res) {
  const job = Promise.all([res.text(), saving]).then(([html]) => saveFiles(html, res.headers));
  saving = job.catch(() => {});
  return job;
}

async function saveFiles(html, headers) {
  const cache = await caches.open(CACHE);
  const before = await cache.match(PAGE);
  // An address on it is from before it was saved without one.
  if (before && !before.url && (await before.text()) === html) return;

  const files = namesIn(html);
  if (files.length === 0) return;
  const keep = new Set(files);
  // What the page itself names is required; without it this build won't start.
  const texts = await Promise.all(files.map((f) => readFile(f, true)));

  // Those name the rest: fonts, and pages that are loaded when first opened.
  let more = texts.flatMap(namesIn).filter((f) => !keep.has(f));
  while (more.length > 0) {
    more.forEach((f) => keep.add(f));
    const found = await Promise.all([...new Set(more)].map((f) => readFile(f, false)));
    more = found.flatMap(namesIn).filter((f) => !keep.has(f));
  }

  // A new response, because the one from the network remembers the address it was
  // for. On an invite page that is all it takes to set someone's password.
  await cache.put(PAGE, new Response(html, { headers }));
  for (const { url } of await cache.keys()) {
    const path = new URL(url).pathname;
    if (path !== PAGE && !keep.has(path)) await cache.delete(path);
  }
}

/** Saves a file. Returns its text if it can name other files. */
async function readFile(path, required) {
  try {
    const res = await getFile(path);
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return /\.(js|css)$/.test(path) ? await res.text() : '';
  } catch (err) {
    if (required) throw err;
    return '';
  }
}

/** Files Vite built, as in `/assets/index-C3FQnZZN.js`. */
function namesIn(text) {
  const names = text.match(/[\w.-]+-[\w-]{8}\.(?:js|css|woff2)\b/g) || [];
  return [...new Set(names)].map((n) => `/assets/${n}`);
}
