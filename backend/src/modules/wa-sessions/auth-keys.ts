import type { SignalKeyStore } from '@whiskeysockets/baileys';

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
 */
export function withoutMessageSecrets(keys: SignalKeyStore): SignalKeyStore {
  const { list, listIds } = keys;
  return {
    get: (type, ids) => (type === 'message-secret' ? {} : keys.get(type, ids)),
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
