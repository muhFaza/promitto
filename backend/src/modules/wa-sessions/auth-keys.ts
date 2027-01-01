import { AuthFileCorruptError, type SignalKeyStore } from '@whiskeysockets/baileys';
import { logger } from '../../lib/logger.js';

async function* none(): AsyncGenerator<never> {}

/**
 * The key store Baileys gets, minus its `message-secret` records.
 *
 * Since 7.2.0 Baileys stores one for every message it sends, receives or syncs,
 * with no age limit. In the file store that is one file per message, forever,
 * named after the chat, the sender and the message id. That would outlive every
 * retention setting we offer and grow a directory that sweepAuthState() reads
 * whole at boot. They only serve to decrypt poll votes, edits and the like,
 * which this app never reads.
 *
 * A key that can't be read counts as missing. Since 7.3 Baileys throws when a file
 * and its .bak are both cut off, and as nothing ever replaces that file, no message
 * would reach that phone again. Without a key it asks WhatsApp for a new one and
 * writes the file anew, as earlier versions did.
 */
export function withoutMessageSecrets(keys: SignalKeyStore): SignalKeyStore {
  const { list, listIds } = keys;
  return {
    get: async (type, ids) => {
      if (type === 'message-secret') return {};
      // One by one, so that one bad file doesn't take the others with it.
      const found = ids.map(async (id) => {
        try {
          return await keys.get(type, [id]);
        } catch (err) {
          if (!(err instanceof AuthFileCorruptError)) throw err;
          logger.warn({ type }, 'wa key file is unreadable, going on without it');
          return {};
        }
      });
      return Object.assign({}, ...(await Promise.all(found)));
    },
    set: async (data) => {
      const kept = { ...data };
      delete kept['message-secret'];
      if (Object.keys(kept).length > 0) await keys.set(kept);
    },
    clear: () => keys.clear?.(),
    // Baileys lists the stored sessions to move all of a contact's devices to its
    // LID, and moves only the first one if the store can't.
    ...(list && { list: (type) => (type === 'message-secret' ? none() : list(type)) }),
    ...(listIds && { listIds: (type) => (type === 'message-secret' ? none() : listIds(type)) }),
  };
}
