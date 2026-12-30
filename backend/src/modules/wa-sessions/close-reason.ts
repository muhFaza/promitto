import { DisconnectReason } from '@whiskeysockets/baileys';

// What the close handler needs to know about `lastDisconnect.error`. Baileys 7.3
// reports 401 for more than a logout, and moving the credentials aside costs the
// user a QR scan, so only the two cases where WhatsApp says the pairing is gone
// count as one.

type CloseError = {
  message?: string;
  output?: { statusCode?: number };
  data?: unknown;
};

type StreamNode = { tag?: unknown; attrs?: Record<string, unknown> };

const statusOf = (err: unknown): number | undefined => (err as CloseError)?.output?.statusCode;
const messageOf = (err: unknown): string => (err as CloseError)?.message ?? '';
const nodeOf = (err: unknown): StreamNode => ((err as CloseError)?.data ?? {}) as StreamNode;

const isConflict = (err: unknown): boolean => messageOf(err) === 'Stream Errored (conflict)';

/**
 * WhatsApp refused the login, or said this device was removed.
 *
 * Not a 401 from a refused WebSocket upgrade (whatever answered it came before
 * any login), nor stream error 516, which Baileys also reports as 401. Those
 * retry with the same login: if the pairing really is gone, the next login is
 * refused and lands here.
 */
export function isRevoked(err: unknown): boolean {
  if (statusOf(err) !== DisconnectReason.loggedOut) return false;
  if (messageOf(err) === 'Connection Failure') return true;
  const node = nodeOf(err);
  return isConflict(err) && node.tag === 'conflict' && node.attrs?.type === 'device_removed';
}

/** Another client took the session over. */
export function isTakenOver(err: unknown): boolean {
  return statusOf(err) === DisconnectReason.connectionReplaced;
}

/** A conflict that is neither of the above, so we can't tell what WhatsApp wants. */
export function isUnknownConflict(err: unknown): boolean {
  return isConflict(err) && !isRevoked(err) && !isTakenOver(err);
}

/** The server's own words for the log: the node's tag and attributes, no content. */
export function closeDetail(err: unknown): object | undefined {
  const { tag, attrs } = nodeOf(err);
  if (typeof tag === 'string') return { tag, attrs };
  return messageOf(err) === 'Connection Failure' ? (nodeOf(err) as object) : undefined;
}
