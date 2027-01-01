import { create } from 'zustand';
import { sessionChanged } from '../api/client';
import { subscribeSse } from '../api/sse';
import * as waApi from '../api/wa';
import type { LinkCode, WaEvent, WaSnapshot, WaStatus } from '../api/wa';

/** `until` is by this device's own clock, which may not agree with the server's. */
export type ShownCode = { code: string; phone: string; until: number };

const shown = (c: LinkCode | null | undefined): ShownCode | null =>
  c ? { code: c.code, phone: c.phone, until: Date.now() + c.expiresInMs } : null;

type WaState = {
  status: WaStatus;
  // False until the server has answered once. Before that `status` is only a
  // placeholder and must not be shown as "not connected".
  known: boolean;
  jid: string | null;
  lastError: string | null;
  latestQr: string | null;
  // The code waiting to be typed into WhatsApp. Null as soon as it is no use.
  linkCode: ShownCode | null;
  subscribed: boolean;
  // True once the event stream has given up reconnecting. `status` is then a
  // snapshot from whenever the stream died, not live state — the UI has to say
  // so rather than keep presenting it as current.
  streamStale: boolean;

  fetchStatus: () => Promise<void>;
  connect: () => Promise<void>;
  linkWithCode: (phone: string) => Promise<void>;
  disconnect: () => Promise<void>;
  logout: () => Promise<void>;
  subscribe: () => () => void;
  reset: () => void;
};

// Module-scoped handle to the active SSE connection, so `reset()` can close it
// without the caller needing to hold the unsub closure.
let activeSseUnsub: (() => void) | null = null;

// Bumped by reset(), so an answer to a request from before it can't write the
// previous user's number into the next session.
let session = 0;

export const useWaStore = create<WaState>()((set, get) => {
  async function apply(request: Promise<WaSnapshot>, extra: Partial<WaState> = {}) {
    const mine = session;
    const { status, jid, lastError, code } = await request;
    if (mine !== session) return;
    set({ known: true, status, jid, lastError, linkCode: shown(code), ...extra });
  }

  return {
    status: 'disconnected',
    known: false,
    jid: null,
    lastError: null,
    latestQr: null,
    linkCode: null,
    subscribed: false,
    streamStale: false,

    fetchStatus: () => apply(waApi.getStatus()),
    connect: () => apply(waApi.connect()),
    linkWithCode: (phone) => apply(waApi.linkWithCode(phone), { latestQr: null }),
    disconnect: () => apply(waApi.disconnect(), { latestQr: null }),
    logout: () => apply(waApi.logout(), { latestQr: null }),

    subscribe() {
      if (get().subscribed) return () => {};
      set({ subscribed: true, streamStale: false });
      const unsub = subscribeSse<WaEvent>('/api/wa/events', {
        onOpen: () => set({ streamStale: false }),
        onError: (_err, { willRetry }) => {
          if (willRetry) return;
          // The wrapper has stopped retrying and closed the source, so nothing
          // will update `status` again. Release the subscription slot as well as
          // flagging it — that way a later mount can open a fresh stream instead
          // of being turned away by the `subscribed` guard. The identity check in
          // the unsub closure below keeps this stale one from clobbering it.
          activeSseUnsub = null;
          set({ subscribed: false, streamStale: true });
        },
        onMessage: (ev) => {
          // It was opened again after someone else signed in in another tab. Asking
          // for the status finds that out, see api/client.ts.
          if (sessionChanged()) {
            void get()
              .fetchStatus()
              .catch(() => {});
            return;
          }
          if (ev.type === 'status') {
            set({
              known: true,
              status: ev.value,
              jid: ev.jid,
              lastError: ev.error,
              ...(ev.value !== 'qr_pending' && ev.value !== 'connecting'
                ? { latestQr: null }
                : {}),
              ...(ev.value !== 'qr_pending' ? { linkCode: null } : {}),
            });
          } else if (ev.type === 'qr') {
            set({ latestQr: ev.value });
          } else if (ev.type === 'code') {
            set({ linkCode: shown(ev.value) });
          }
        },
      });
      activeSseUnsub = unsub;
      return () => {
        unsub();
        // Only clear the flag if we're still the live subscription. A stale
        // unmount cleanup firing after a newer subscribe() would otherwise leave
        // subscribed=false alongside a live EventSource, and the next
        // subscribe() would open a second one.
        if (activeSseUnsub === unsub) {
          activeSseUnsub = null;
          set({ subscribed: false });
        }
      };
    },

    reset() {
      session += 1;
      if (activeSseUnsub) {
        activeSseUnsub();
        activeSseUnsub = null;
      }
      set({
        status: 'disconnected',
        known: false,
        jid: null,
        lastError: null,
        latestQr: null,
        linkCode: null,
        subscribed: false,
        streamStale: false,
      });
    },
  };
});
