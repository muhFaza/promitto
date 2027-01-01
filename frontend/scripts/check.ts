/** The few lines the suites share. Not a test framework: see CLAUDE.md. */

let failed = 0;
let running = '';

let finished = false;

// When a check waits for something that never comes, Node just ends, with code
// 13. That stops the deploy too, but without this it wouldn't say where.
process.on('exit', () => {
  if (!finished) console.log(`FAIL  ${running}\nIt never finished.`);
});

/** Runs one named check and prints how it went. Carries on after a failure. */
export async function check(name: string, run: () => void | Promise<void>): Promise<void> {
  running = name;
  try {
    await run();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}\n${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Last line of every suite: a failure has to stop the deploy. */
export function finish(): never {
  finished = true;
  console.log(failed === 0 ? '\nOK all checks passed' : `\n${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

/** Lets everything that is already resolved run. */
export const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A localStorage or sessionStorage that lives in memory. */
export function fakeStorage() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
}

export function setGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
