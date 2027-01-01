/**
 * Private keys must never reach the container log, whatever a dependency prints.
 * `quietConsole()` is what stops them. This prints a Signal session in a child
 * process, the way libsignal did until Baileys 7.0, and reads the output. (The
 * libsignal that comes with 7.3 prints nothing any more.)
 *
 *   docker compose exec backend npx tsx scripts/test-quiet-console.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SECRET = 'do-not-print-this-key';
// However Node prints a Buffer: as text, or as hex pairs.
const HEX = Buffer.from(SECRET).toString('hex').match(/../g)!.slice(0, 8).join(' ');

if (process.argv[2]) {
  if (process.argv[2] === 'quiet') {
    const { quietConsole } = await import('../src/lib/quiet-console.js');
    quietConsole();
  }
  const session = { registrationId: 1, currentRatchet: { rootKey: Buffer.from(SECRET), note: SECRET } };
  console.info('Closing session:', session);
  console.warn('Session already closed', session);
  console.log({ session });
  console.error('failed:', session);
  console.dir(session);
  process.exit(0);
}

function run(mode: 'loud' | 'quiet'): string {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(import.meta.url), mode],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LOG_LEVEL: 'debug',
        SESSION_SECRET: 'test-quiet-console-session-secret-00000',
      },
    },
  );
  assert.equal(status, 0, stderr);
  return stdout + stderr;
}

const leaks = (out: string): boolean => out.includes(SECRET) || out.includes(HEX);

// Proves that the check can see a leak.
assert.ok(leaks(run('loud')));
console.log('PASS without quietConsole, the key is printed');

const quiet = run('quiet');
assert.ok(!leaks(quiet), 'a private key reached the log');
console.log('PASS with it, no key is printed');

assert.match(quiet, /Closing session:/);
console.log('PASS the message itself is still logged');

console.log('OK 3/3 assertions passed');
