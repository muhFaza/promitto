/**
 * Checks when WaVersionCache looks the WhatsApp Web version up again. No
 * database, no network. Usage:
 *   tsx scripts/test-wa-version.ts
 *
 * Getting this wrong is invisible until WhatsApp retires the cached version,
 * weeks after a deploy, and then every session is down until a restart.
 *
 * Exits non-zero on the first failed assertion.
 */

import assert from 'node:assert/strict';

import {
  WaVersionCache,
  type WaVersion,
  type WaVersionLookup,
} from '../src/modules/wa-sessions/wa-version.js';

const OLD: WaVersion = [2, 3000, 100];
const NEW: WaVersion = [2, 3000, 200];
const BUNDLED: WaVersion = [2, 3000, 1];

const found = (version: WaVersion): WaVersionLookup => ({ version, isLatest: true });
const failed = (): WaVersionLookup => ({
  version: BUNDLED,
  isLatest: false,
  error: new Error('offline'),
});

// Each lookup takes the next answer; running out of them is a failed assertion.
function cacheWith(...answers: WaVersionLookup[]) {
  const state = { lookups: 0 };
  const cache = new WaVersionCache(
    async () => {
      const answer = answers[state.lookups];
      state.lookups += 1;
      assert.ok(answer, 'unexpected extra lookup');
      return answer;
    },
    { info: () => {}, warn: () => {} },
  );
  return { cache, state };
}

function pass(label: string): void {
  console.log(`PASS ${label}`);
}

{
  const { cache, state } = cacheWith(found(OLD), found(NEW));
  assert.deepEqual(await Promise.all([cache.get(), cache.get()]), [OLD, OLD]);
  assert.deepEqual(await cache.get(), OLD);
  assert.equal(state.lookups, 1);
  pass('(1) one lookup is shared and kept');

  cache.reject(OLD);
  assert.deepEqual(await cache.get(), NEW);
  assert.equal(state.lookups, 2);
  pass('(2) a refused version is looked up again');

  cache.reject(OLD);
  cache.reject(null);
  assert.deepEqual(await cache.get(), NEW);
  assert.equal(state.lookups, 2);
  pass('(3) a late refusal of the old version keeps the new one');
}

{
  const { cache, state } = cacheWith(failed(), found(NEW));
  assert.equal(await cache.get(), null);
  assert.deepEqual(await cache.get(), NEW);
  assert.equal(state.lookups, 2);
  pass('(4) a failed lookup is not cached');
}

{
  const { cache, state } = cacheWith(found(OLD), failed(), found(NEW));
  await cache.get();
  cache.reject(OLD);
  assert.equal(await cache.get(), null, 'the refused version is not handed out again');
  assert.deepEqual(await cache.get(), NEW);
  assert.equal(state.lookups, 3);
  pass('(5) a lookup that fails after a refusal is tried again');
}

{
  const { cache, state } = cacheWith(found(OLD), found(OLD), found(NEW));
  await cache.get();
  cache.reject(OLD);
  assert.deepEqual(await cache.get(), OLD);
  assert.deepEqual(await cache.get(), NEW);
  assert.equal(state.lookups, 3);
  pass('(6) a lookup that returns the refused version again does not settle');
}

{
  let lookups = 0;
  const cache = new WaVersionCache(
    async () => {
      lookups += 1;
      if (lookups === 1) throw new Error('boom');
      return found(NEW);
    },
    { info: () => {}, warn: () => {} },
  );
  assert.equal(await cache.get(), null);
  assert.deepEqual(await cache.get(), NEW);
  pass('(7) a lookup that throws never rejects get()');
}

{
  let finish: (r: WaVersionLookup) => void = () => {};
  let lookups = 0;
  const cache = new WaVersionCache(
    () => {
      lookups += 1;
      if (lookups === 1) return Promise.resolve(found(OLD));
      return new Promise((resolve) => (finish = resolve));
    },
    { info: () => {}, warn: () => {} },
  );
  await cache.get();
  cache.reject(OLD);
  const first = cache.get();
  cache.reject(OLD);
  const second = cache.get();
  finish(found(NEW));
  assert.deepEqual(await Promise.all([first, second]), [NEW, NEW]);
  assert.deepEqual(await cache.get(), NEW);
  assert.equal(lookups, 2);
  pass('(8) a second refusal during a lookup shares it');
}

console.log('\nAll WhatsApp version checks passed.');
