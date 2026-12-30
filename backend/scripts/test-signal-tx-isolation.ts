/**
 * Guard for two properties of Baileys that this app depends on and does not own:
 *
 *  1. No AsyncLocalStorage per socket. On Node 20 an instance that has run once
 *     stays registered for the life of the process and tags every later async
 *     resource, so one per makeWASocket() leaks on every connect *and* every
 *     reconnect. 7.0.0-rc14 did that; we carried a patch until upstream shipped
 *     the same fix, which 7.3.1 has.
 *  2. Stores stay isolated. The fix is one shared AsyncLocalStorage, which is
 *     only safe because its value is a Map keyed by store. Without the key, store
 *     B running inside store A's transaction sees A's context and commits B's
 *     Signal keys into A's backing store. With one paired user that never
 *     happens; with several it is a silent cross-account key write.
 *
 * It runs against whatever is in node_modules, in `npm run verify` and again in
 * the Dockerfile. If a Baileys bump fails it, do not ship that version.
 *
 *   npx tsx scripts/test-signal-tx-isolation.ts
 */
import assert from 'node:assert/strict';
import asyncHooks from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';

// Counts every AsyncLocalStorage constructed from here on, by any package. Has
// to be in place before Baileys loads, hence the dynamic imports below.
let constructed = 0;
class CountingStorage<T> extends asyncHooks.AsyncLocalStorage<T> {
  constructor(...args: ConstructorParameters<typeof asyncHooks.AsyncLocalStorage<T>>) {
    super(...args);
    constructed++;
  }
}
// defineProperty, not assignment: newer Node versions expose it as a getter.
Object.defineProperty(asyncHooks, 'AsyncLocalStorage', { value: CountingStorage });
syncBuiltinESMExports();

const { initAuthCreds, makeWASocket } = await import('@whiskeysockets/baileys');
const { addTransactionCapability } = await import(
  '@whiskeysockets/baileys/lib/Utils/auth-utils.js'
);

type Bucket = Record<string, Record<string, unknown>>;

const silent = (): any => ({
  level: 'silent',
  child: () => silent(),
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
});

const opts = { maxCommitRetries: 3, delayBetweenTriesMs: 5 };

const memoryStore = (): any => {
  const d: Bucket = {};
  return {
    async get(t: string, ids: string[]) {
      const b = d[t] ?? {};
      const o: Record<string, unknown> = {};
      for (const i of ids) if (i in b) o[i] = b[i];
      return o;
    },
    async set(x: Bucket) {
      for (const t in x) {
        d[t] = d[t] ?? {};
        for (const i in x[t]) {
          const v = x[t][i];
          if (v === null) delete d[t][i];
          else d[t][i] = v;
        }
      }
    },
  };
};

const newStore = () => {
  const backing = memoryStore();
  return { backing, keys: addTransactionCapability(backing, silent(), opts) };
};
type Keys = ReturnType<typeof newStore>['keys'];

const key = (id: number) => ({ '1': { keyId: id } });
const TYPE = 'app-state-sync-key';
const stored = async (backing: any) => (await backing.get(TYPE, ['1']))['1'];

// Both ways into a transaction. Baileys' Signal code uses transactWith; the rest
// of it still uses the older transaction().
const entries: Record<string, (k: Keys, work: () => Promise<unknown>) => Promise<unknown>> = {
  transaction: (k, work) => k.transaction(work, TYPE),
  transactWith: (k, work) => k.transactWith({ records: [{ type: TYPE, id: '1' }] }, work),
};

let passed = 0;
const check = async (name: string, fn: () => Promise<void>): Promise<void> => {
  try {
    await fn();
  } catch (err) {
    console.error(`signal-tx-isolation FAILED: ${name} (after ${passed} passed)`);
    console.error(err);
    process.exit(1);
  }
  passed++;
};

for (const [entry, run] of Object.entries(entries)) {
  await check(`${entry}: a commit reaches the backing store`, async () => {
    const s = newStore();
    await run(s.keys, async () => { await s.keys.set({ [TYPE]: key(1) } as never); });
    assert.deepEqual(await stored(s.backing), { keyId: 1 });
  });

  // THE ONE THAT MATTERS. Two stores = two users' sockets. The trip back into A
  // from inside B has to land in A's transaction, not B's and not a new one.
  await check(`${entry}: nested stores do not write into each other`, async () => {
    const a = newStore();
    const b = newStore();
    await run(a.keys, async () => {
      await a.keys.set({ [TYPE]: key(1) } as never);
      await run(b.keys, async () => {
        assert.equal(a.keys.isInTransaction(), true, 'a should still be in its transaction');
        assert.equal(b.keys.isInTransaction(), true, 'b should see its own transaction');
        assert.deepEqual(await b.keys.get(TYPE, ['1']), {}, "b must not read a's buffered write");
        await b.keys.set({ [TYPE]: key(2) } as never);
        await run(a.keys, async () => {
          assert.deepEqual((await a.keys.get(TYPE, ['1']))['1'], { keyId: 1 }, 'a must read its own');
        });
      });
      assert.deepEqual(await stored(b.backing), { keyId: 2 }, 'b commits when b ends');
      assert.equal(await stored(a.backing), undefined, 'a has not committed yet');
    });
    assert.deepEqual(await stored(a.backing), { keyId: 1 }, "a must NOT receive b's write");
    assert.deepEqual(await stored(b.backing), { keyId: 2 }, 'b must keep its own write');
  });

  await check(`${entry}: nesting on one store reads its own buffered write`, async () => {
    const s = newStore();
    await run(s.keys, async () => {
      await s.keys.set({ [TYPE]: key(7) } as never);
      await run(s.keys, async () => {
        assert.deepEqual((await s.keys.get(TYPE, ['1']))['1'], { keyId: 7 });
      });
    });
    assert.equal(s.keys.isInTransaction(), false, 'a transaction must not outlive its scope');
  });

  await check(`${entry}: a bystander store sees no transaction`, async () => {
    const s = newStore();
    const other = newStore();
    await run(other.keys, async () => {
      assert.equal(s.keys.isInTransaction(), false);
      await s.keys.set({ [TYPE]: key(3) } as never);
      assert.deepEqual(await stored(s.backing), { keyId: 3 }, 'its write must go straight through');
    });
    assert.equal(await stored(other.backing), undefined);
  });
}

// Real sockets, because the leak could come back anywhere in Baileys and not
// only in the file that had it. The URL is a closed local port: nothing leaves
// this machine, and each socket goes through connect, close and end().
await check('sockets do not each construct an AsyncLocalStorage', async () => {
  const openAndClose = async (): Promise<void> => {
    const sock = makeWASocket({
      auth: { creds: initAuthCreds(), keys: memoryStore() },
      logger: silent(),
      waWebSocketUrl: 'ws://127.0.0.1:9',
    });
    const closed = new Promise<void>((resolve) => {
      sock.ev.on('connection.update', (u) => { if (u.connection === 'close') resolve(); });
    });
    await sock.authState.keys.transaction(async () => {
      await sock.authState.keys.set({ [TYPE]: key(1) } as never);
    }, TYPE);
    await closed;
    await sock.end(undefined);
  };

  // The first socket may set up module-level state lazily; that is not growth.
  await openAndClose();
  const before = constructed;
  // Zero would mean the counter no longer sees Baileys and proves nothing.
  assert.ok(before > 0, 'no AsyncLocalStorage seen at all: this check has gone blind');
  for (let i = 0; i < 10; i++) await openAndClose();
  assert.equal(constructed - before, 0, '10 more sockets must construct 0 more instances');
});

console.log(`signal-tx-isolation: ${passed} checks passed`);
// A socket's own timers may still be pending; none of them matter here.
process.exit(0);
