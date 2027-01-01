/**
 * The one check that needs the real WhatsApp. Everything else in this folder plays
 * WhatsApp's part itself, and can't tell whether WhatsApp plays along.
 *
 * Run it by hand on your own machine before a deploy that touches Baileys or the
 * sending path. It is not part of `npm run verify`. You need a SPARE number, which
 * gets linked and unlinked again, and a second one that gets 3 short messages.
 *
 *   docker compose run --rm -e DATABASE_PATH= -e SESSIONS_DIR= backend \
 *     npx tsx scripts/real-whatsapp-check.ts --spare 0812… --to 0813… [--nobody 0800…]
 *
 * `--nobody` is a number that isn't on WhatsApp. Leave it out if you have none.
 *
 * It works in a new temporary folder with a database of its own and deletes both at
 * the end. It won't start anywhere near real data: not in production, and not where
 * DATABASE_PATH or SESSIONS_DIR point to something that exists.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

type Options = {
  spare: string;
  to: string;
  nobody?: string;
  say: (line: string) => void;
  ask: (question: string) => Promise<string>;
  /** For trying this script itself out without WhatsApp. */
  createSocket?: (config: unknown) => unknown;
  /** How long WhatsApp gets to answer, and the pause between two messages. */
  answerMs?: number;
  pauseMs?: number;
  /** Stops it wherever it is. It still cleans up. */
  signal?: AbortSignal;
};

/** Why this must not run here, or null. */
export function refusal(env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_ENV === 'production') return 'This is a production environment.';
  for (const name of ['DATABASE_PATH', 'SESSIONS_DIR']) {
    const value = env[name];
    if (value && existsSync(value)) {
      return `${name} points to ${path.resolve(value)}, which exists. Run this where there is no real data, or with -e ${name}= in front.`;
    }
  }
  return null;
}

export async function check(options: Options): Promise<boolean> {
  const { say, ask, signal, answerMs = 45_000, pauseMs = 8_000 } = options;
  const wait = (ms: number) => sleep(ms, undefined, { signal });
  const folder = mkdtempSync(path.join(tmpdir(), 'promitto-real-check-'));
  // Before anything that reads its environment at import time.
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_PATH: path.join(folder, 'check.db'),
    SESSIONS_DIR: path.join(folder, 'sessions'),
    SESSION_SECRET: randomBytes(32).toString('hex'),
    LOG_LEVEL: 'silent',
    BAILEYS_LOG_LEVEL: 'silent',
  });

  const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
  const { db, sqlite } = await import('../src/db/client.js');
  const { users } = await import('../src/db/schema.js');
  const { normalizeToE164 } = await import('../src/lib/phone.js');
  const { quietConsole } = await import('../src/lib/quiet-console.js');
  const { messageIdFor } = await import('../src/modules/scheduler/service.js');
  const manager: any = (await import('../src/modules/wa-sessions/manager.js')).sessionManager;
  // The migrations are found from here, wherever this is started.
  const drizzle = fileURLToPath(new URL('../drizzle', import.meta.url));
  if (options.createSocket) manager.createSocket = options.createSocket;
  else quietConsole();

  const results: string[] = [];
  let allGood = true;
  const result = (good: boolean | null, line: string) => {
    if (good === false) allGood = false;
    results.push(`${good === null ? 'look' : good ? 'ok  ' : 'BAD '}  ${line}`);
    say(`${good === null ? 'LOOK' : good ? 'OK' : 'BAD'}: ${line}`);
  };
  const seconds = (from: number) => `${((performance.now() - from) / 1000).toFixed(1)}s`;

  const userId = randomUUID();
  const status = (): string => manager.getSnapshot(userId).status;
  const online = (): boolean => manager.isConnected(userId);
  const until = async (isTrue: () => boolean, ms: number): Promise<boolean> => {
    for (const end = performance.now() + ms; !isTrue(); await wait(100)) {
      if (performance.now() > end) return false;
    }
    return true;
  };

  /** Sends one message, and says as it happens what WhatsApp answers to it. */
  const send = async (jid: string, text: string, id: string) => {
    // WhatsApp may close a connection at any time, and the manager opens the next.
    if (!(await until(online, 60_000))) throw new Error('The connection did not come back.');
    const { sock } = manager.handles.get(userId);
    const from = performance.now();
    const heard = new Set<string>();
    const hear = (what: string) => {
      if (!heard.has(what)) say(`  after ${seconds(from)}: ${what}`);
      heard.add(what);
    };
    const onAck = ({ attrs }: any) => {
      if (attrs.id === id) hear(attrs.error ? `refused, code ${attrs.error}` : 'accepted');
    };
    const onReceipt = ({ attrs }: any) => {
      if (attrs.id !== id) return;
      const device = /:[1-9]\d*@/.test(attrs.from) ? 'a computer' : 'the phone';
      hear(`${attrs.type ?? 'delivered'}, from ${device}`);
    };
    sock.ws.on('CB:ack,class:message', onAck);
    sock.ws.on('CB:receipt', onReceipt);
    try {
      const { error } = await manager.sendText(userId, jid, text, id);
      say(`  after ${seconds(from)}: ${error ? `not sent, ${error}` : 'handed over'}`);
      if (!error) {
        await until(() => [...heard].some((what) => /^delivered|^refused/.test(what)), answerMs);
        // Whatever else belongs to it.
        await wait(Math.min(3_000, answerMs));
      }
      return { error, heard: [...heard].join('; ') || 'nothing' };
    } finally {
      sock.ws.off('CB:ack,class:message', onAck);
      sock.ws.off('CB:receipt', onReceipt);
    }
  };

  let linked = false;
  const cleanUp = async (): Promise<void> => {
    const reachable = online();
    say(linked ? '\nUnlinking the spare number and deleting everything.' : '\nCleaning up.');
    await manager.disconnect(userId, { logout: true }).catch(() => {});
    // The request to unlink has left. Give the connection a moment to close.
    await sleep(linked ? 1_000 : 0);
    await manager.shutdown();
    sqlite.close();
    rmSync(folder, { recursive: true, force: true });
    if (linked && reachable) {
      result(null, 'under Linked devices on the spare phone it must be gone. Else remove it there.');
    } else if (linked) {
      result(false, 'there was no connection to unlink over. Remove it under Linked devices yourself.');
    }
  };

  try {
    const [spare, to] = [options.spare, options.to].map((number) => normalizeToE164(number));
    const nobody = options.nobody ? normalizeToE164(options.nobody) : null;
    if (!spare || !to || (options.nobody && !nobody)) {
      say('One of these is not a phone number.');
      return false;
    }
    if (spare.jid === to.jid || spare.jid === nobody?.jid) {
      say('The spare number has to be another one than those that get a message.');
      return false;
    }
    say(`This links ${spare.e164} to this machine, and unlinks it at the end.`);
    say(`${to.e164} gets 3 short messages from it.`);
    if (nobody) say(`It also tries to send one to ${nobody.e164}, which should fail.`);
    say('If this stops halfway, remove Promitto under Linked devices on the spare phone.');
    if (!/^y(es)?$/i.test(await ask('\nGo on? (yes/no) '))) return false;

    migrate(db, { migrationsFolder: drizzle });
    db.insert(users)
      .values({ id: userId, email: 'check@example.test', passwordHash: 'x', timezone: 'UTC' })
      .run();

    say('\n1. Linking with a code');
    let asked = performance.now();
    let code = '';
    try {
      ({ code } = await manager.linkWithCode(userId, spare));
    } catch (err) {
      result(false, `no code: ${(err as Error).message}`);
      return false;
    }
    say(`  after ${seconds(asked)}: WhatsApp gave a code`);
    say('  On the spare phone: Settings, Linked devices, Link a device,');
    say('  Link with phone number instead. Then type:');
    say(`\n      ${code.slice(0, 4)}-${code.slice(4)}\n`);
    asked = performance.now();
    await until(() => online() || status() === 'disconnected', 170_000);
    // From the moment the phone has confirmed, even if the connection isn't back yet.
    linked = existsSync(path.join(folder, 'sessions', userId, 'creds.json'));
    result(online(), online() ? `linked ${seconds(asked)} later` : 'the code was not used, or not taken');
    if (!online()) {
      const { lastError } = manager.getSnapshot(userId);
      if (lastError) say(`  ${lastError}`);
      return false;
    }
    const name = await ask('  What is it called in the list of linked devices? ');
    result(null, `in the list of linked devices it is called "${name.trim()}"`);

    // As the scheduler does it.
    const tag = randomBytes(2).toString('hex');
    const idOf = (jid: string, text: string) =>
      messageIdFor(
        { id: randomUUID(), recipientJid: jid, messageText: text },
        new Date(),
        spare.e164,
      );
    const first = `Promitto check ${tag}, 1 of 2`;
    const firstId = idOf(to.jid, first);

    say('\n2. A message');
    await wait(pauseMs);
    const once = await send(to.jid, first, firstId);
    result(once.heard.includes('accepted'), `WhatsApp's answers: ${once.error ?? once.heard}`);
    const read = await ask('  Can you read it on the second phone? (yes/no) ');
    result(/^y/i.test(read), 'the second phone can read it');

    say('\n3. The same message again, under the same id');
    await wait(pauseMs);
    const again = await send(to.jid, first, firstId);
    result(again.error ? false : null, `answers to the repeat: ${again.error ?? again.heard}`);
    const times = await ask('  How many times is it in the chat on the second phone? ');
    result(times.trim() === '1', `sent twice under one id, it shows ${times.trim()} time(s)`);
    const own = await ask('  And in the same chat on the spare phone? ');
    result(own.trim() === '1', `on the spare phone it shows ${own.trim()} time(s)`);

    if (nobody) {
      say('\n4. A number that is not on WhatsApp');
      await wait(pauseMs);
      const text = `Promitto check ${tag}`;
      const { error } = await send(nobody.jid, text, idOf(nobody.jid, text));
      result(error === 'no_recipient', `the reason given is ${error ?? 'none, it counts as sent'}`);
    }

    say(`\n${nobody ? 5 : 4}. A restart`);
    await wait(pauseMs);
    let wantedCode = false;
    const stop = manager.subscribe(userId, (event: any) => {
      if (event.type === 'qr' || event.type === 'code') wantedCode ||= event.value !== null;
    });
    await manager.disconnect(userId, { logout: false });
    asked = performance.now();
    await manager.connect(userId);
    const back = await until(online, 60_000);
    stop();
    result(
      back && !wantedCode,
      back ? `connected again after ${seconds(asked)}, without a code` : 'it did not come back',
    );
    if (!back) return false;
    const second = `Promitto check ${tag}, 2 of 2`;
    await wait(pauseMs);
    const after = await send(to.jid, second, idOf(to.jid, second));
    result(after.heard.includes('accepted'), `answers after the restart: ${after.error ?? after.heard}`);
    const readable = await ask('  Can you read "2 of 2" on the second phone? (yes/no) ');
    result(/^y/i.test(readable), 'the second phone can read a message from after the restart');
    return allGood;
  } finally {
    await cleanUp();
    if (results.length > 1) say(`\nAll together:\n${results.join('\n')}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { spare: { type: 'string' }, to: { type: 'string' }, nobody: { type: 'string' } },
  });
  const why = refusal(process.env);
  if (why || !values.spare || !values.to) {
    console.error(why ?? 'Give both numbers: --spare <number to link> --to <number that gets messages>');
    process.exit(1);
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const stop = new AbortController();
  terminal.on('SIGINT', () => stop.abort());
  const say = (line: string) => void process.stdout.write(`${line}\n`);
  try {
    const good = await check({
      spare: values.spare,
      to: values.to,
      nobody: values.nobody,
      say,
      signal: stop.signal,
      ask: (question) => terminal.question(question, { signal: stop.signal }),
    });
    process.exit(good ? 0 : 1);
  } catch (err) {
    say(stop.signal.aborted ? '\nStopped.' : `\n${(err as Error).stack}`);
    process.exit(1);
  }
}
