import type { WaStatus } from '../../db/schema.js';

export type { WaStatus };

export type SessionEvent =
  | { type: 'status'; value: WaStatus; jid: string | null; error: string | null }
  | { type: 'qr'; value: string }
  | { type: 'code'; value: LinkCode | null }
  | { type: 'error'; code: string; message: string };

/**
 * A code to type into WhatsApp. Anyone who has it can link that number to this
 * account, so it is only ever sent to the user who asked for it.
 */
export type LinkCode = {
  code: string;
  /** The number it is for, as +62… */
  phone: string;
  /** How much longer it works. Not a time of day: a phone's clock may be off. */
  expiresInMs: number;
};

export type WaSnapshot = {
  status: WaStatus;
  jid: string | null;
  lastError: string | null;
  /** The code that is waiting to be typed into WhatsApp, if there is one. */
  code: LinkCode | null;
};

/** No error means written to the connection or answered, not received. */
export type SendResult = { error: string | null };

/** What the scheduler needs to know about an open connection. */
export type LiveConnection = {
  /** The user's own number. */
  account: string;
  openedAt: Date;
  /** WhatsApp has told us everything that happened while we were away. */
  caughtUp: boolean;
};
