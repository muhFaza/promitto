import {
  getBinaryNodeChild,
  getBinaryNodeChildren,
  initAuthCreds,
  type AuthenticationCreds,
  type BinaryNode,
  type WASocket,
} from '@whiskeysockets/baileys';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AppError, errors } from '../../lib/errors.js';
import type { LinkCode } from './types.js';

/**
 * Linking a WhatsApp number with a code the user types into WhatsApp, instead of
 * a QR code. The sockets belong to manager.ts; this is everything about the code.
 */

// ---- what is on disk ----

/**
 * What a user's auth folder holds. `unknown` is anything we can't make sense of,
 * such as a creds.json cut off mid-write. It may still be somebody's link, so it
 * is treated like one: left alone.
 */
export async function storedLink(dir: string): Promise<'none' | 'linked' | 'unknown'> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unknown';
  }
  if (names.length === 0) return 'none';
  // Baileys keeps the version before the last save as .bak, and reads that one when
  // it was stopped halfway through a save.
  const [current, previous] = ['creds.json', 'creds.json.bak'];
  const latest = names.includes(current) ? current : previous;
  try {
    const creds: unknown = JSON.parse(await fs.readFile(path.join(dir, latest), 'utf8'));
    if (creds === null || typeof creds !== 'object') return 'unknown';
    if ('me' in creds || 'account' in creds) return 'linked';
    // A QR code nobody scanned leaves credentials without an account in them.
    return names.every((n) => n === current || n === previous) ? 'none' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const refusals = {
  linked: () =>
    new AppError(
      'wa_already_linked',
      409,
      'WhatsApp is already linked. Log out of WhatsApp first to link a different number.',
    ),
  stored: () =>
    new AppError(
      'wa_already_linked',
      409,
      'This account still has a WhatsApp link. Connect again, or log out of WhatsApp first to link a different number.',
    ),
  unknown: () =>
    new AppError(
      'wa_already_linked',
      409,
      "Promitto can't read the WhatsApp link it has for this account. Log out of WhatsApp, then link it again.",
    ),
  busy: () => errors.conflict('Promitto is still getting your code. Try again in a moment.'),
};

/** Forget whatever was read from disk. A code always starts with its own keys. */
export function startAfresh(creds: AuthenticationCreds): void {
  for (const key of Object.keys(creds)) delete (creds as Record<string, unknown>)[key];
  Object.assign(creds, initAuthCreds());
}

// ---- how often ----

// WhatsApp counts these requests per number. Past its limit, which it doesn't
// publish, it refuses for well over 15 minutes, and asking again makes that
// longer (Baileys PR #2769). Every request also puts a notification on the phone
// with that number, which doesn't have to be the user's own.
const CODES_MAX = 3;
const CODES_WINDOW_MS = 30 * 60_000;
const HOLD_MS = 60 * 60_000;

// In memory, like the other limits: a restart clears it.
const asked = new Map<string, number[]>();
const heldUntil = new Map<string, number>();

/** Throws while this user has to wait. */
export function checkCodeLimit(userId: string): void {
  const now = Date.now();
  const recent = (asked.get(userId) ?? []).filter((at) => at > now - CODES_WINDOW_MS);
  if (recent.length > 0) asked.set(userId, recent);
  else asked.delete(userId);

  const held = heldUntil.get(userId) ?? 0;
  const free = recent.length < CODES_MAX ? 0 : recent[0]! + CODES_WINDOW_MS;
  const until = Math.max(held, free);
  if (until <= now) {
    heldUntil.delete(userId);
    return;
  }
  const minutes = Math.ceil((until - now) / 60_000);
  throw errors.tooManyRequests(
    `That's enough codes for now: WhatsApp blocks numbers that ask too often. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}, or use the QR code.`,
  );
}

export function countCode(userId: string): void {
  asked.set(userId, [...(asked.get(userId) ?? []), Date.now()]);
}

// ---- one attempt ----

/**
 * One attempt to link with a code: from the request until the phone has confirmed
 * it, it ran out, or somebody stopped it. It lives in memory only. Nothing about
 * it is stored, and after a restart it is simply gone.
 */
export class CodePairing {
  /** Null until WhatsApp has accepted it, and again once it has been used. */
  code: string | null = null;
  expiresAt = 0;
  /** The phone has confirmed. From here on this is a connection like any other. */
  linked = false;
  /** Rejects when the attempt is over. */
  readonly over: Promise<never>;
  private reject!: (err: AppError) => void;

  constructor(readonly phone: string) {
    this.over = new Promise<never>((_, reject) => {
      this.reject = reject;
    });
    // Mostly nobody is waiting for it any more, and main.ts treats a rejection
    // nobody handles as fatal.
    this.over.catch(() => {});
  }

  end(why = this.whyClosed()): void {
    this.code = null;
    this.reject(errors.conflict(why));
  }

  /** What to tell the user when the connection closed before the phone confirmed. */
  whyClosed(): string {
    if (this.expiresAt === 0) return "Couldn't reach WhatsApp. Try again in a moment.";
    return Date.now() >= this.expiresAt - 5_000
      ? 'The code ran out before it was used.'
      : 'The connection to WhatsApp closed, so that code no longer works.';
  }

  toJSON(): LinkCode | null {
    if (this.code === null) return null;
    return {
      code: this.code,
      phone: this.phone,
      expiresInMs: Math.max(0, this.expiresAt - Date.now()),
    };
  }
}

const PASSKEY_NEEDED =
  "WhatsApp asked for a passkey to link this number, and Promitto can't do that yet.";
const CODE_WITHDRAWN = 'WhatsApp withdrew that code. Get a new one.';

// How long Baileys shows each QR code (genPairQR in socket.js). It closes the
// connection after the last one, and the pairing code dies with it: 160 seconds
// for the 6 that WhatsApp sends.
const FIRST_QR_MS = 60_000;
const NEXT_QR_MS = 20_000;
const USUAL_QRS = 6;

/**
 * Follow a connection that is going to be linked with a code. Resolves once it can
 * take the request, with how long it will last from then.
 *
 * `onDead` hears of the two ways WhatsApp ends an attempt without closing the
 * connection. Baileys ignores both, so the user would be left looking at a code
 * that can't work.
 */
export function watchForCode(sock: WASocket, onDead: (why: string) => void): Promise<number> {
  let qrs = USUAL_QRS;
  sock.ws.on('CB:iq,type:set,pair-device', (node: BinaryNode) => {
    qrs = getBinaryNodeChildren(getBinaryNodeChild(node, 'pair-device'), 'ref').length || qrs;
  });
  sock.ws.on('CB:notification,type:passkey_prologue_request', () => onDead(PASSKEY_NEEDED));
  sock.ws.on('CB:notification,type:link_code_companion_reg', (node: BinaryNode) => {
    const stage = getBinaryNodeChild(node, 'link_code_companion_reg')?.attrs.stage;
    if (stage === 'refresh_code') onDead(CODE_WITHDRAWN);
  });
  return new Promise((resolve) => {
    // The first QR code is the sign that WhatsApp is ready to link this connection.
    sock.ev.on('connection.update', ({ qr }) => {
      if (qr) resolve(FIRST_QR_MS + (qrs - 1) * NEXT_QR_MS);
    });
  });
}

// What a connection says it is while it is being linked with a code. WhatsApp turns
// a code down for a browser it doesn't know. Baileys leaves "Desktop" as it is, and
// nobody has reported that to work. With "Chrome" it asks as "Chrome (Mac OS)",
// which others have linked real phones with (Baileys PR #2559).
export const CODE_BROWSER = 'Chrome';

/**
 * An error from asking for a code, in the user's words. If WhatsApp said the number
 * asks too often, this user has to wait from now on.
 */
export function explainRefusal(userId: string, err: unknown): AppError {
  if (err instanceof AppError) return err;
  // Baileys puts the number WhatsApp answered with in `data`.
  const status = (err as { data?: unknown } | null)?.data;
  if (status === 429) {
    heldUntil.set(userId, Date.now() + HOLD_MS);
    return errors.tooManyRequests(
      'WhatsApp says this number asked for too many codes. Wait an hour before trying again, or use the QR code.',
    );
  }
  if (typeof status === 'number') {
    return new AppError(
      'wa_code_refused',
      502,
      "WhatsApp didn't give a code for this number. Check that it's the number of your WhatsApp account, or use the QR code.",
    );
  }
  return new AppError(
    'wa_code_failed',
    502,
    "WhatsApp didn't answer. Try again in a moment, or use the QR code.",
  );
}
