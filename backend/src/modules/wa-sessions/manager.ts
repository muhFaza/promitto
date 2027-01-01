import type { Boom } from '@hapi/boom';
import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  isLidUser,
  jidDecode,
  jidNormalizedUser,
  useMultiFileAuthState,
  WAMessageStatus,
  type AuthenticationCreds,
  type BinaryNode,
  type Contact as BaileysContact,
  type ConnectionState,
  type UserFacingSocketConfig,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import { EventEmitter } from 'node:events';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { env } from '../../config/env.js';
import { isUserJid, phoneFromJid } from '../../lib/jid.js';
import { logger } from '../../lib/logger.js';
import type { NormalizedPhone } from '../../lib/phone.js';
import * as contactsService from '../contacts/service.js';
import { isNews, recordDelivery, type Delivery } from '../scheduler/delivery.js';
import {
  findLog,
  MESSAGE_ID_PREFIX,
  NO_RECIPIENT_ERROR,
  WA_REJECTED_ERROR,
} from '../scheduler/service.js';
import { isContactSyncEnabled } from '../users/service.js';
import { withoutMessageSecrets } from './auth-keys.js';
import { closeDetail, isRevoked, isTakenOver, isUnknownConflict } from './close-reason.js';
import {
  checkCodeLimit,
  CODE_BROWSER,
  CodePairing,
  countCode,
  explainRefusal,
  refusals,
  startAfresh,
  storedLink,
  watchForCode,
} from './pairing-code.js';
import {
  getConnection,
  listRestorable,
  resetOrphanQrPending,
  upsertStatus,
} from './service.js';
import type {
  LinkCode,
  LiveConnection,
  SendResult,
  SessionEvent,
  WaSnapshot,
  WaStatus,
} from './types.js';
import { WaVersionCache, type WaVersion } from './wa-version.js';

// 7 attempts is a 1,2,4,8,16,32,60s ladder ≈ 123s, which also makes the
// Math.min(60_000, …) cap below reachable — at 5 attempts it topped out at 16s
// and the cap was dead config. Exhausting the ladder is no longer terminal:
// the supervisor keeps retrying on a much slower clock.
const MAX_RECONNECT_ATTEMPTS = 7;

// restartRequired (515) is an instruction, not a failure, so it must not spend
// a rung of the ladder above. Capped anyway so a server that keeps asking for
// a restart can't spin us in a tight open/close loop. The cap only bounds
// *consecutive* 515s, so it needs both halves below to be a real bound: a
// non-zero floor on the retry, and a budget that only refills once a connection
// has actually held (see STABLE_CONNECTION_MS). Without those, an
// open→515-close flap reconnects at delay 0 forever.
const MAX_IMMEDIATE_RESTARTS = 3;
const IMMEDIATE_RESTART_DELAY_MS = 1_000;

// How long a connection must stay open before it counts as "held" rather than
// part of a flap. Used to decide when the 515 budget refills and when the
// down-clock below is allowed to reset.
const STABLE_CONNECTION_MS = 60_000;

// The supervisor is the backstop for every path that could otherwise strand a
// session: a missed close event, a reconnect timer lost to a process death, a
// ladder that ran out. It reconciles DB intent against live sockets once a
// minute, on a deliberately slow backoff so it can never become a hot loop.
const RECONCILE_INTERVAL_MS = 60_000;
const RECONCILE_BASE_BACKOFF_MS = 60_000;
const RECONCILE_MAX_BACKOFF_MS = 15 * 60_000;
// Baileys keeps the number and LID of everyone it comes across in memory for three
// days, group members included, with no limit: about 1MB for every 1,200 people.
// All of it is on disk as well, so it is dropped once an hour.
const LID_CACHE_MS = 60 * 60_000;
// A session down longer than this is the signal that was missing entirely
// during the production incident: WhatsApp was dead for 1h15m behind a green
// health check because nothing ever logged the gap.
const SESSION_DOWN_WARN_MS = 5 * 60_000;
// How often to re-warn about a session that stays down. Some causes (440
// replaced, missing creds) wait on a human indefinitely, so the warning has to
// keep firing to stay useful — just not once a minute forever.
const SESSION_DOWN_WARN_INTERVAL_MS = 15 * 60_000;

// Baileys' file auth state is created by this process well after boot, by which
// point main.ts's process.umask(0o077) is in force, so every one of those files
// is 0600 at birth — verified against 7.3.1, which writes a `.tmp` and renames
// it into place (keeping the previous file as `.bak`), so the umask covers all
// three. The full-directory sweep only exists to fix files written before that
// guarantee — and in production one auth dir holds ~10k pre-key files,
// where the sweep measured 801ms and ~18.5MB of allocation per run at roughly
// 6 runs/hour. That churn is a prime suspect for the heap-limit aborts, so the
// sweep now runs at most once per directory per process.
const sweptAuthDirs = new Set<string>();

const baileysLogger = pino({
  level:
    env.BAILEYS_LOG_LEVEL !== 'silent'
      ? env.BAILEYS_LOG_LEVEL
      : env.NODE_ENV === 'development'
        ? 'debug'
        : 'silent',
});

type PendingContact = { jid: string; displayName: string; phone: string };

// Baileys hands timestamps over as seconds, typed `number | Long | null`. Long
// is matched structurally rather than imported — it is a transitive dep, not
// part of baileys' own export surface.
type WaTimestamp = number | { toString(): string } | null | undefined;

// The shape shared by `Chat`, `ChatUpdate` and the chats carried on
// `messaging-history.set`; only the recency and pin fields are of interest.
//
// Inbound, `pinned` is always `number | null` in 7.3.1 — a pin timestamp in
// seconds, which is what app-state pin actions produce and what the only
// inbound emit path normalizes to. The `boolean` in the type (and the matching
// branch in pinToMs) is defensive only: 7.3.1's boolean pin site,
// Utils/chat-utils.js:542, builds an *outbound* patch and is never emitted back
// to us. The distinction that actually matters is *present and falsy* (an
// unpin) versus *absent* (this event says nothing about pinning) — which is why
// the field is optional and read by key presence, never truthiness.
type ChatLike = {
  id?: string | null;
  conversationTimestamp?: WaTimestamp;
  lastMessageRecvTimestamp?: WaTimestamp;
  timestamp?: WaTimestamp;
  pinned?: number | boolean | null;
  // proto.IConversation's phone-addressed twin of `id`, present on some chats
  // of a LID-migrated account. Unlike `pinned` this is read by truthiness, not
  // key presence: protobufjs (the `protococktail` package) puts the default
  // `null` on the prototype, and absent, null and empty all mean the same
  // thing here — no PN form — so there is nothing for key presence to tell
  // apart.
  pnJid?: string | null;
};

// A recency signal routed through the ordering queue. Primitives only: the
// chat objects and messages behind these are read and dropped in the same
// tick, exactly as on the non-LID path, so nothing waits on the store holding
// a WA payload.
//
// `ms` null means "this entry is not an interaction"; `pin` undefined means
// "this entry says nothing about pinning" — the same two-level distinction the
// synchronous path draws, carried through the queue unflattened.
//
// `resolved` marks an entry whose `jid` is already the phone form. Those are
// queued rather than recorded inline only to hold their place in line behind
// an untranslated entry for the same chat; the drain replays them without
// touching the mapping store.
type PendingRecency = {
  jid: string;
  resolved: boolean;
  ms: number | null;
  pin: number | null | undefined;
};

type Handle = {
  userId: string;
  sock: WASocket | null;
  status: WaStatus;
  jid: string | null;
  lastError: string | null;
  latestQr: string | null;
  events: EventEmitter;
  authStatePath: string;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectAttempts: number;
  immediateRestarts: number;
  // Epoch ms of the most recent 'open'; 0 until this handle has ever connected.
  // Distinguishes a connection that held from one that flapped, which is the
  // only way to tell a legitimate reconnect from a loop feeding itself.
  lastOpenAt: number;
  // Sockets this handle has deliberately abandoned. Their close/open/qr events
  // are inert: acting on one would null the pointer to the *live* socket, and a
  // 401 from a socket we already replaced would take wipeAuthState() to the
  // credentials the live socket is using. Weak so an abandoned socket is still
  // collectable.
  abandonedSocks: WeakSet<WASocket>;
  // Supervisor bookkeeping. nextReconcileAt is epoch ms; 0 means eligible now.
  // downSince is when this session was first *observed* down by a reconcile
  // tick, which is what the down-duration warning is measured from.
  reconcileAttempts: number;
  nextReconcileAt: number;
  downSince: number | null;
  lastDownWarnAt: number;
  connectPromise: Promise<void> | null;
  disconnectPromise: Promise<void> | null;
  // In-flight openSocket() call. shutdown() awaits this so a SIGTERM during
  // restoreAll() can't race openSocket's `h.sock = sock` assignment and leak
  // a live Baileys connection.
  openPromise: Promise<void> | null;
  // Linking with a code: the attempt h.sock is being used for, if any, and the
  // request that is still getting one.
  pairing: CodePairing | null;
  codeRequest: Promise<LinkCode> | null;
  syncDebounceTimer: NodeJS.Timeout | null;
  pendingContacts: Map<string, PendingContact>;
  // jid → newest interaction seen, epoch ms. Nothing else from the WA payloads
  // is retained: message bodies and chat objects are read and dropped in the
  // same tick.
  pendingInteractions: Map<string, number>;
  // jid → WhatsApp's pin timestamp (epoch ms), or null for an unpin. Unlike
  // pendingInteractions this is LATEST-WINS, not max: pin state is a fact
  // being mirrored, and the newest event is simply the current one. A max
  // would make an unpin unrepresentable.
  pendingPins: Map<string, number | null>;
  // Recency signals in arrival order — those awaiting a lid → phone
  // translation, plus any already-resolved pin queued behind them to keep its
  // place in line. Order is load-bearing for pins: pendingPins is latest-wins,
  // so replaying a pin and a later unpin out of order would leave the row
  // pinned. Hence one FIFO drained by a single non-reentrant loop
  // (lidResolving), rather than a fire-and-forget promise per event.
  pendingLid: PendingRecency[];
  lidResolving: boolean;
  // Latched when the queue cap is hit, so an overflow logs once per episode
  // rather than once per dropped event. Cleared when the drain catches up.
  lidOverflowed: boolean;
  // Set by disconnect() before it flushes the recency buffers, so a drain that
  // wakes during `await sock.end()` — h.sock still non-null, this.stopped
  // still false — drops its batch instead of arming a debounce timer behind
  // the flush. Cleared by connect().
  tearingDown: boolean;
  interactionDebounceTimer: NodeJS.Timeout | null;
  // jid → last profile-picture lookup. Only the URL string and the fetch time
  // are kept; the image itself is never proxied or buffered through this
  // process. Cleared with the credentials, since a new pairing may see a
  // different set of pictures.
  avatarCache: Map<string, AvatarCacheEntry>;
  intentionalClose: boolean;
  // The message on its way out, and how to end the wait for it: with null when
  // WhatsApp has it, else with an error. One at a time, the scheduler sees to that.
  sending: { id: string; settle: (error: string | null) => void } | null;
  // Sends in a row that got stuck, each of which cost a connection.
  stuckSends: number;
  // Answers the database refused when they came, by message id. WhatsApp says each
  // only once.
  unstoredAnswers: Map<string, Delivery>;
  // Epoch ms when WhatsApp said this connection has everything that arrived while
  // we were away; 0 until then. See liveConnection().
  caughtUpAt: number;
  // Writes to the auth folder still running: creds.json, and the keys that change
  // with every message. Baileys waits for neither when a connection ends, so a
  // teardown and the next connection have to. Exiting between the two renames of a
  // save leaves only its .bak: no creds.json, or a key that is one step behind.
  credSaves: Set<Promise<void>>;
};

type AvatarCacheEntry = { url: string | null; at: number };

const SWEEP_BATCH = 64;
const CONNECT_SETTLE_TIMEOUT_MS = 15_000;
const CONTACT_SYNC_DEBOUNCE_MS = 2_000;
const CONTACT_SYNC_MAX_BUFFER = 200;
// Backstop on the untranslated-lid queue, not a working limit: a drain reads
// the whole queue in one batched store lookup, so it empties about as fast as
// a history replay can fill it. This only bounds the heap if a drain stalls —
// on a 195MB heap, 2k primitive triples is the ceiling worth paying.
const LID_QUEUE_MAX = 2_000;
const AVATAR_TIMEOUT_MS = 5_000;
// Baileys applies AVATAR_TIMEOUT_MS to the IQ round trip only; the awaits ahead
// of it (tc-token fetch, LID resolution) are unbounded, so the call as a whole
// has no ceiling without this outer one.
const AVATAR_CALL_TIMEOUT_MS = 7_000;
// Bounded in practice by the user's contact count, which is small. This is a
// backstop against an unforeseen jid firehose on a 195MB heap, not a working
// eviction policy — hence clear-all rather than LRU.
const AVATAR_CACHE_MAX = 1_000;
// A picture that exists changes rarely, so it is cached for the day's work. A
// miss — disconnected session, privacy-blocked contact, no picture set — is
// cached far shorter but still cached: without it every dashboard render would
// pay a round trip per row to learn the same nothing.
const AVATAR_TTL_MS = 6 * 60 * 60 * 1_000;
const AVATAR_MISS_TTL_MS = 10 * 60 * 1_000;

// How long one send may take before we give up on it. Baileys has no overall limit
// on sendMessage(): each of its lookups may take a minute, one after another, and
// they don't notice when the connection closes under them.
const SEND_TIMEOUT_MS = 45_000;
const SEND_TIMEOUT = 'send_timeout';
const CONNECTION_LOST = 'connection_lost';
const WA_NOT_CONNECTED = 'wa_not_connected';

// A backstop: answers arrive one by one, and are stored at once unless the
// database is broken.
const UNSTORED_ANSWERS_MAX = 200;

// WhatsApp says when it has sent everything we missed, but Baileys may still be
// working through it, one item after the other, and some of those wait on the
// network. Until the receipts among them are in, sending something again could be
// for nothing.
const CATCH_UP_MS = 2 * 60_000;
// And if it never says so, this long after connecting is taken as caught up.
const CATCH_UP_WITHOUT_WORD_MS = 10 * 60_000;

// How long it may take to get a code, from opening the connection to the answer.
const CODE_READY_MS = 35_000;
const STOPPED = 'Stopped before the code was used.';

// The lookup is a plain fetch with no timeout of its own, and openSocket() waits
// on it: without a ceiling, one that hangs would leave the session "connecting"
// with nothing to retry it.
const WA_VERSION_TIMEOUT_MS = 10_000;
// Not in Baileys' DisconnectReason: WhatsApp refusing the client version.
const WA_VERSION_REJECTED = 405;

const waVersion = new WaVersionCache(
  () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(WA_VERSION_TIMEOUT_MS) }),
  logger,
);

class SessionManager {
  private readonly handles = new Map<string, Handle>();
  private supervisorTimer: NodeJS.Timeout | null = null;
  private reconciling = false;
  private supervisorStopped = false;
  // Set once by shutdown() and never cleared — the process is on its way out.
  // Distinct from supervisorStopped, which only gates the reconcile loop.
  private stopped = false;
  private connectedListener: ((userId: string) => void) | null = null;
  // Epoch ms of the last reconcile tick; 0 until the supervisor has run once.
  private lastReconcileAt = 0;
  private lidCachesDroppedAt = Date.now();
  // Fields rather than constants so the test suite doesn't have to wait.
  private sendTimeoutMs = SEND_TIMEOUT_MS;
  private catchUpMs = CATCH_UP_MS;
  private codeReadyMs = CODE_READY_MS;

  ensureHandle(userId: string): Handle {
    let h = this.handles.get(userId);
    if (h) return h;

    const existing = getConnection(userId);
    h = {
      userId,
      sock: null,
      status: existing?.status ?? 'disconnected',
      jid: existing?.jid ?? null,
      lastError: existing?.lastError ?? null,
      latestQr: null,
      events: new EventEmitter(),
      authStatePath: path.join(env.SESSIONS_DIR, userId),
      reconnectTimer: null,
      reconnectAttempts: 0,
      immediateRestarts: 0,
      lastOpenAt: 0,
      abandonedSocks: new WeakSet<WASocket>(),
      reconcileAttempts: 0,
      nextReconcileAt: 0,
      downSince: null,
      lastDownWarnAt: 0,
      connectPromise: null,
      disconnectPromise: null,
      openPromise: null,
      pairing: null,
      codeRequest: null,
      syncDebounceTimer: null,
      pendingContacts: new Map(),
      pendingInteractions: new Map(),
      pendingPins: new Map(),
      pendingLid: [],
      lidResolving: false,
      lidOverflowed: false,
      tearingDown: false,
      interactionDebounceTimer: null,
      avatarCache: new Map(),
      intentionalClose: false,
      sending: null,
      stuckSends: 0,
      unstoredAnswers: new Map(),
      caughtUpAt: 0,
      credSaves: new Set(),
    };
    h.events.setMaxListeners(32);
    this.handles.set(userId, h);
    return h;
  }

  getSnapshot(userId: string): WaSnapshot {
    const h = this.handles.get(userId);
    const code = this.getLinkCode(userId);
    if (h) return { status: h.status, jid: h.jid, lastError: h.lastError, code };
    const row = getConnection(userId);
    if (row) return { status: row.status, jid: row.jid, lastError: row.lastError, code };
    return { status: 'disconnected', jid: null, lastError: null, code };
  }

  getLatestQr(userId: string): string | null {
    return this.handles.get(userId)?.latestQr ?? null;
  }

  subscribe(userId: string, listener: (ev: SessionEvent) => void): () => void {
    const h = this.ensureHandle(userId);
    h.events.on('event', listener);
    return () => h.events.off('event', listener);
  }

  async connect(userId: string): Promise<void> {
    const h = this.ensureHandle(userId);

    if (h.disconnectPromise) {
      try {
        await h.disconnectPromise;
      } catch {
        // ignored — we'll attempt a fresh connect below
      }
    }

    // They want a QR code instead of the code they have. That connection goes
    // first, so there is never a second one next to it.
    if (h.pairing && !h.pairing.linked && !h.codeRequest) {
      await this.disconnect(userId, { logout: false });
    }
    if (h.codeRequest) throw refusals.busy();

    // Already in a productive state *and* actually driving a socket — no new
    // one needed. Gating on status as well as connectPromise closes the race
    // where a caller arrives after runConnect's finally-block nulled
    // connectPromise but the handle is already live, which would spawn a
    // duplicate. The `h.sock` conjunct is load-bearing: on boot the handles map
    // is empty and ensureHandle() seeds status straight from the DB row, so a
    // restored 'connected' row would otherwise short-circuit restoreAll() into
    // a no-op and leave every paired session socketless.
    if (h.sock && (h.status === 'connected' || h.status === 'qr_pending')) return;

    if (h.connectPromise) return h.connectPromise;

    // Status is 'connecting' without a live connectPromise — runConnect's
    // 15s settle guard resolved but the socket never transitioned. Wait for
    // the next settle event rather than racing a second Baileys socket.
    // Bounded by the same settle timeout: a reconnect ladder re-emits
    // 'connecting' on every attempt and can run to a 60s backoff, so an
    // unbounded wait would park the HTTP request for minutes and leak one
    // listener per impatient retry onto the same emitter the SSE streams use.
    //
    // The `h.sock` conjunct is load-bearing for the same reason as the block
    // above: with no socket nothing will ever emit a settle event, so this
    // would park for 15s and then resolve having done nothing. That is exactly
    // the shape of a 'connecting' row restored on boot (ensureHandle seeds
    // status from the DB, the handles map is empty), which would have made
    // restoreAll() silently useless for the rows it was extended to cover.
    // Falling through instead is safe: runOpenSocket clears any armed
    // reconnect timer, so a manual Connect during a long backoff opens now
    // rather than waiting out the ladder.
    if (h.status === 'connecting' && h.sock) {
      h.reconnectAttempts = 0;
      this.resetReconcileState(h);
      return new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          h.events.off('event', handler);
          resolve();
        };
        const handler = (ev: SessionEvent): void => {
          if (ev.type === 'status' && ev.value !== 'connecting') done();
        };
        const timer: NodeJS.Timeout = setTimeout(done, CONNECT_SETTLE_TIMEOUT_MS);
        h.events.on('event', handler);
      });
    }

    h.reconnectAttempts = 0;
    h.stuckSends = 0;
    h.immediateRestarts = 0;
    this.resetReconcileState(h);
    h.connectPromise = this.runConnect(h);
    try {
      await h.connectPromise;
    } finally {
      h.connectPromise = null;
    }
  }

  getLinkCode(userId: string): LinkCode | null {
    return this.handles.get(userId)?.pairing?.toJSON() ?? null;
  }

  /**
   * Link a number with a code the user types into WhatsApp. Only for an account
   * without a link: anything on disk that is or may be one is refused before
   * anything else happens, so an existing link can't be touched from here.
   */
  async linkWithCode(userId: string, phone: NormalizedPhone): Promise<LinkCode> {
    const h = this.ensureHandle(userId);
    if (h.codeRequest) throw refusals.busy();
    h.codeRequest = this.runLinkWithCode(h, phone);
    try {
      return await h.codeRequest;
    } finally {
      h.codeRequest = null;
    }
  }

  private async runLinkWithCode(h: Handle, phone: NormalizedPhone): Promise<LinkCode> {
    if (h.disconnectPromise) await h.disconnectPromise.catch(() => {});
    await this.refuseIfLinked(h);
    checkCodeLimit(h.userId);
    // Closes whatever is showing a QR code or an older code, and stops its retries.
    await this.disconnect(h.userId, { logout: false });
    // Again, now that nothing else can still be linking.
    await this.refuseIfLinked(h);

    const pairing = new CodePairing(phone.e164);
    h.pairing = pairing;
    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('not ready in time')), this.codeReadyMs);
    });
    try {
      // The losers of these races are left to settle on their own, as in sendText().
      const { sock, lastsMs } = await Promise.race([
        this.openForCode(h, pairing),
        pairing.over,
        tooSlow,
      ]);
      const expiresAt = Date.now() + lastsMs;
      countCode(h.userId);
      // Baileys puts the code into creds.update as well. Nothing of that is stored
      // until the phone has confirmed, see secureSaveCreds().
      const code = await Promise.race([
        sock.requestPairingCode(phone.digits),
        pairing.over,
        tooSlow,
      ]);
      if (h.pairing !== pairing) throw refusals.busy();
      pairing.expiresAt = expiresAt;
      pairing.code = code;
    } catch (err) {
      // Not the error itself: it can carry what we sent.
      logger.warn({ userId: h.userId, reason: toMessage(err) }, 'wa link code not given');
      if (h.pairing === pairing) await this.disconnect(h.userId, { logout: false });
      throw explainRefusal(h.userId, err);
    } finally {
      clearTimeout(timer);
    }

    logger.info({ userId: h.userId }, 'wa link code given');
    const value = pairing.toJSON()!;
    this.trySetStatus(h, 'qr_pending', { error: null });
    h.events.emit('event', { type: 'code', value } satisfies SessionEvent);
    return value;
  }

  private async refuseIfLinked(h: Handle): Promise<void> {
    if (h.status === 'connected' || h.pairing?.linked) throw refusals.linked();
    // Confirmed on the phone a moment ago, and not stored yet.
    if (h.sock?.authState?.creds.account) throw refusals.linked();
    await this.settleCredSaves(h);
    const stored = await storedLink(h.authStatePath);
    if (stored === 'linked') throw refusals.stored();
    if (stored === 'unknown') throw refusals.unknown();
  }

  private async openForCode(
    h: Handle,
    pairing: CodePairing,
  ): Promise<{ sock: WASocket; lastsMs: number }> {
    await this.openSocket(h);
    const { sock } = h;
    if (!sock || h.pairing !== pairing) throw new Error('no connection');
    const lastsMs = await watchForCode(sock, (why) => {
      if (h.pairing !== pairing || pairing.linked) return;
      logger.info({ userId: h.userId, why }, 'wa link code ended by whatsapp');
      this.disconnect(h.userId, { logout: false })
        .then(() => this.trySetStatus(h, 'disconnected', { error: why }))
        .catch((err: unknown) => logger.error({ err, userId: h.userId }, 'wa link code end failed'));
    });
    return { sock, lastsMs };
  }

  // The phone has confirmed the code. Baileys calls this inside creds.update, so
  // the save that follows is the first one of this link.
  private codeAccepted(h: Handle, pairing: CodePairing, creds: AuthenticationCreds): void {
    pairing.linked = true;
    pairing.code = null;
    creds.pairingCode = undefined;
    logger.info({ userId: h.userId }, 'wa linked with a code');
    // 'connecting' is one of the statuses the next boot restores. From here on a
    // restart has to come back to this link, not forget it.
    this.trySetStatus(h, 'connecting', {
      error: null,
      jid: creds.me ? normalizeOwnJid(creds.me.id) : null,
    });
    h.events.emit('event', { type: 'code', value: null } satisfies SessionEvent);
  }

  private endPairing(h: Handle, why?: string): void {
    if (!h.pairing) return;
    h.pairing.end(why);
    h.pairing = null;
    h.events.emit('event', { type: 'code', value: null } satisfies SessionEvent);
  }

  // Resolves when the socket reaches a settled state (connected / qr_pending /
  // failed / logged_out / disconnected) or when CONNECT_SETTLE_TIMEOUT_MS
  // elapses. The Baileys `connection.update` event is what promotes the status
  // off 'connecting', so we listen to our own status events.
  private runConnect(h: Handle): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        h.events.off('event', onEvent);
        resolve();
      };
      const onEvent = (ev: SessionEvent): void => {
        if (ev.type === 'status' && ev.value !== 'connecting') done();
      };
      const timer: NodeJS.Timeout = setTimeout(done, CONNECT_SETTLE_TIMEOUT_MS);
      h.events.on('event', onEvent);

      this.openSocket(h).catch((err: unknown) => {
        logger.error({ err, userId: h.userId }, 'wa connect failed');
        // trySetStatus, not setStatus: this callback's rejection is unobserved
        // (the enclosing promise is already resolved by done()), so a SQLITE_BUSY
        // throw here would surface as an unhandledRejection — now fatal.
        this.trySetStatus(h, 'failed', { error: toMessage(err) });
        done();
      });
    });
  }

  // Public entrypoint: tracks the in-flight open so shutdown() can await it
  // and avoid leaking a Baileys socket if SIGTERM arrives mid-handshake.
  private openSocket(h: Handle): Promise<void> {
    if (h.openPromise) return h.openPromise;
    const promise = this.runOpenSocket(h).finally(() => {
      if (h.openPromise === promise) h.openPromise = null;
    });
    h.openPromise = promise;
    return promise;
  }

  private async runOpenSocket(h: Handle): Promise<void> {
    // Synchronous, before anything is created: an openSocket() suspended in one
    // of the awaits below when SIGTERM arrived would otherwise resume after
    // shutdown() has already walked the handles, leaving a live Baileys socket
    // with nothing left to close it. restoreAll() runs long before any shutdown,
    // so this cannot wedge a normal boot.
    if (this.stopped) return;

    h.intentionalClose = false;
    // Cleared here rather than in connect() because the reconnect timer and
    // the supervisor's recovery both open sockets without going through it;
    // leaving it latched would drop every LID-addressed recency signal for the
    // rest of the process's life. Safe against a concurrent disconnect(): that
    // path holds disconnectPromise, which connect() awaits before it gets
    // here, and the supervisor only fires on sessions the DB expects up.
    h.tearingDown = false;
    if (h.reconnectTimer) {
      clearTimeout(h.reconnectTimer);
      h.reconnectTimer = null;
    }

    // A socket is still attached. openPromise only dedupes opens that are still
    // in flight — it is nulled when the socket is *created*, not when it
    // connects — so a handle sitting at sock != null / status 'connecting'
    // passes every liveness check the supervisor makes and lands here. Two
    // Baileys sockets on one set of credentials is what WhatsApp treats as a
    // conflict, and it can invalidate the pairing, so the old one goes first.
    // Nulled before the await so nothing downstream can hand it out, and
    // recorded as abandoned so its close event stays inert (see
    // handleConnectionUpdate). A warn, not an info: reaching here means a guard
    // upstream let a duplicate through and that should be visible.
    if (h.sock) {
      const stale = h.sock;
      h.sock = null;
      h.abandonedSocks.add(stale);
      // Its close event is ignored from here on, so this is the only chance.
      h.sending?.settle(CONNECTION_LOST);
      logger.warn(
        { userId: h.userId, status: h.status },
        'wa opening over an existing socket — closing the old one first',
      );
      try {
        await stale.end(undefined);
      } catch (err) {
        // A close that fails must not abort the reopen: the point of getting
        // here is that this handle needs a working socket.
        logger.warn({ err, userId: h.userId }, 'wa stale socket end() failed');
      }
    }

    // The connection before this one may still be writing in there, or the folder is
    // being moved aside because WhatsApp refused that login.
    await this.settleCredSaves(h);
    await fs.mkdir(h.authStatePath, { recursive: true, mode: 0o700 });
    await fs.chmod(h.authStatePath, 0o700);
    const { state, saveCreds } = await useMultiFileAuthState(h.authStatePath);
    // Linking with a code. Once the phone has confirmed, what was just read is the
    // new link itself, and it is used like any other.
    const pairing = h.pairing?.linked ? null : h.pairing;
    if (pairing) {
      // Checked before we got here. This is the last moment it could still matter.
      if (state.creds.me) throw refusals.stored();
      startAfresh(state.creds);
    }
    // Only creds.json needs hardening after a save; every other file in here
    // (pre-keys, sender keys) is written by this process under the 0077 umask.
    const secureSaveCreds = async () => {
      // Until the phone has confirmed there is nothing to keep, only a code that
      // must not be stored.
      if (pairing && !pairing.linked) return;
      await saveCreds();
      await this.chmodAuthFile(h.authStatePath, 'creds.json');
    };
    await this.sweepAuthState(h.authStatePath);

    this.setStatus(h, 'connecting', { error: null });
    h.caughtUpAt = 0;

    const version = await waVersion.get();
    // That can take seconds. If a logout, disconnect or shutdown began
    // meanwhile, it is waiting on this open, so there must be no socket at all:
    // logout() on one that is still connecting throws instead of closing it.
    if (this.stopped || h.intentionalClose) return;

    // A socket that was logged out or replaced can still have something to save.
    // That would put a dead login back, or overwrite what the one in use has saved.
    let own: WASocket | null = null;
    const isStale = () => own !== null && (h.abandonedSocks.has(own) || (h.sock ?? own) !== own);
    const keys = withoutMessageSecrets(state.keys);
    const sock = this.createSocket({
      auth: {
        creds: state.creds,
        keys: {
          ...keys,
          set: async (data) => {
            if (!isStale()) await this.trackSave(h, Promise.resolve(keys.set(data)));
          },
        },
      },
      logger: baileysLogger,
      browser: ['Promitto', pairing ? CODE_BROWSER : 'Desktop', '1.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // Asked for when a recipient's phone could not decrypt a message. Baileys
      // remembers the last 256 it sent on the same connection; for older ones, or
      // after a reconnect, they would be stuck on "Waiting for this message".
      getMessage: async (key) => {
        const log = key.id && key.fromMe ? findLog(h.userId, key.id) : null;
        if (!log || !(await this.isChatWith(h, key.remoteJid, log.recipientJid))) return undefined;
        return { extendedTextMessage: { text: log.messageTextSnapshot } };
      },
      ...(version ? { version } : {}),
    });

    own = sock;
    h.sock = sock;

    sock.ev.on('creds.update', () => {
      if (isStale()) return;
      // Not once we are closing it: WhatsApp then never hears that we agreed, and
      // the link doesn't exist.
      if (pairing && h.pairing === pairing && !pairing.linked && !h.intentionalClose) {
        if (state.creds.account) this.codeAccepted(h, pairing, state.creds);
      }
      // Must not reject: an unhandled rejection is fatal to the process now,
      // and losing one creds write is far less bad than a restart loop that
      // never gets far enough to write them either.
      void this.trackSave(
        h,
        secureSaveCreds().catch((err: unknown) => {
          logger.error({ err, userId: h.userId }, 'wa creds save failed');
        }),
      );
    });

    // The socket goes in with the update so the handler can tell whether the
    // event came from the socket this handle currently owns.
    sock.ev.on('connection.update', (u) => {
      this.handleConnectionUpdate(h, sock, u, version);
    });

    sock.ev.on('contacts.upsert', (cs) => {
      this.handleContactsSync(h.userId, cs);
    });

    sock.ev.on('contacts.update', (cs) => {
      this.handleContactsSync(h.userId, cs);
    });

    // Recency signals. Chat events only arrive on a (re-)pair's history
    // replay; messages.upsert is what actually accrues on a session that is
    // already paired — and it fires for fromMe too, so the scheduler's own
    // sends count as interaction.
    sock.ev.on('messaging-history.set', ({ chats }) => {
      // A payload without `chats` must not throw inside an event handler.
      this.handleChatRecency(h, chats ?? []);
    });

    sock.ev.on('chats.upsert', (cs) => {
      this.handleChatRecency(h, cs);
    });

    sock.ev.on('chats.update', (cs) => {
      this.handleChatRecency(h, cs);
    });

    // WhatsApp's answers to our own messages. Baileys has an event for receipts
    // and for rejections, but none for a plain "accepted": handleMessageAck
    // (messages-recv.js:2509) says nothing about an ack that carries no error. So
    // acks are read where Baileys itself reads them, which covers both outcomes.
    sock.ws.on('CB:ack,class:message', ({ attrs }: BinaryNode) => {
      // Baileys repeats a message to a single device that couldn't read it, under
      // the same id. An error for such a copy says nothing about the message.
      if (attrs.error && jidDecode(attrs.from)?.device) return;
      this.handleAnswer(h, attrs.id, attrs.error ? 'rejected' : 'accepted');
    });
    sock.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) this.handleReceipt(h, key, update.status);
    });

    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) {
        // Baileys folds a receipt into the message when both wait in its buffer
        // (event-buffer.js:527), and then sends no messages.update for it.
        this.handleReceipt(h, m.key, m.status);
        const raw = m.key?.remoteJid;
        const ms = waTsToMs(m.messageTimestamp);
        if (!raw || !ms) continue;
        // remoteJidAlt is the PN twin of the *sender*, not of the chat:
        // extractAddressingContext derives it from `participant || from`, and
        // decode-wa-message.js:209 puts that on the key for any non-group chat
        // regardless of direction. On an inbound message the sender is the
        // counterpart, so it is exactly the chat's phone form and the
        // translation is free. On a fromMe message synced from the phone the
        // sender is *us* while remoteJid is the counterpart's LID, so trusting
        // it would file the interaction under our own number and lose it for
        // the real contact. The decoder does compute the right value there
        // (`recipientAlt`, from `recipient_pn`) but discards it, so outbound
        // LID chats have no synchronous answer and must take the queue.
        const jid = resolvePnJid(raw, m.key?.fromMe ? null : m.key?.remoteJidAlt);
        if (isLidUser(jid)) {
          this.queueRecency(h, { jid, resolved: false, ms, pin: undefined });
        } else {
          this.recordInteraction(h, jid, ms);
        }
      }
    });
  }

  // The one place a real socket is made, so the test suite can hand in its own.
  private createSocket(config: UserFacingSocketConfig): WASocket {
    return makeWASocket(config);
  }

  private handleReceipt(
    h: Handle,
    key: WAMessageKey | null | undefined,
    status: number | null | undefined,
  ): void {
    if (!key?.fromMe || !status) return;
    // READ and PLAYED are above DELIVERY_ACK. We only keep that it arrived.
    if (status >= WAMessageStatus.DELIVERY_ACK) this.handleAnswer(h, key.id, 'delivered');
    // A receipt from one of the user's own devices.
    else if (status === WAMessageStatus.SERVER_ACK) this.handleAnswer(h, key.id, 'accepted');
  }

  // Runs inside Baileys' event handlers, and for every message the user sends from
  // any of their devices. So it never throws, drops ids that can't be ours before
  // the database, and for the rest reads a row or two.
  private handleAnswer(h: Handle, id: string | null | undefined, answer: Delivery): void {
    if (!id?.startsWith(MESSAGE_ID_PREFIX)) return;
    try {
      recordDelivery(h.userId, id, answer);
    } catch (err) {
      logger.warn({ err, userId: h.userId, id, answer }, 'storing the delivery status failed');
      const known = h.unstoredAnswers.get(id) ?? null;
      if (isNews(known, answer) && h.unstoredAnswers.size < UNSTORED_ANSWERS_MAX) {
        h.unstoredAnswers.set(id, answer);
      }
    }
    // Whatever Baileys is still busy with, WhatsApp has spoken.
    if (h.sending?.id === id) {
      h.sending.settle(answer === 'rejected' ? WA_REJECTED_ERROR : null);
    }
  }

  /** Try again to store the answers the database refused. */
  storeAnswers(): void {
    for (const h of this.handles.values()) {
      const refused = [...h.unstoredAnswers];
      h.unstoredAnswers.clear();
      for (const [id, answer] of refused) this.handleAnswer(h, id, answer);
    }
  }

  // Whether `chat` may be the one a message went to. Baileys sends the text to
  // whoever asks for it, so it is refused to a chat we know to be someone else.
  private async isChatWith(
    h: Handle,
    chat: string | null | undefined,
    recipientJid: string,
  ): Promise<boolean> {
    let jid = jidNormalizedUser(chat ?? '');
    if (isLidUser(jid)) {
      // Only reads what is stored. No answer means we can't tell.
      const known = await h.sock?.signalRepository.lidMapping.getPNForLID(jid);
      jid = known ? jidNormalizedUser(known) : '';
    }
    return !jid || jid === recipientJid;
  }

  private handleChatRecency(h: Handle, cs: ReadonlyArray<ChatLike>): void {
    for (const c of cs) {
      if (!c.id) continue;
      const jid = resolvePnJid(c.id, c.pnJid);
      const ms =
        waTsToMs(c.conversationTimestamp) ??
        waTsToMs(c.lastMessageRecvTimestamp) ??
        waTsToMs(c.timestamp);

      // Presence of the key — not truthiness, not `!= null` — is the test: an
      // unpin arrives as `pinned: null`, while a chat event that isn't about
      // pinning omits it entirely, and collapsing those two would make every
      // unrelated chats.update silently unpin the row.
      //
      // hasOwnProperty rather than `in`, and the distinction is load-bearing:
      // chats decoded from protobuf (`messaging-history.set`, and the buffered
      // `chats.upsert` that carries decoded conversations) are proto.Conversation
      // instances whose *prototype* defines `pinned = null`, so `'pinned' in c`
      // is true for every one of them and a history sync would mass-unpin the
      // whole contact list. A real pin — decode-assigned, a chats.update literal,
      // or a value merged in by the event buffer's Object.assign — is always an
      // own property.
      const pin = Object.prototype.hasOwnProperty.call(c, 'pinned')
        ? pinToMs(c.pinned)
        : undefined;

      // A LID-addressed chat carries no phone form on the event that matters
      // most: the pin sync emits a bare `{ id, pinned, conditional }`
      // (chat-utils.js:885-893), so a re-pin on a LID-migrated account can
      // only be attributed by asking the mapping store.
      if (isLidUser(jid)) {
        if (ms !== null || pin !== undefined) {
          this.queueRecency(h, { jid, resolved: false, ms, pin });
        }
        continue;
      }

      // Resolved, but still queued when the queue is live: pendingPins is
      // latest-wins *by write order*, and a PN pin recorded inline would land
      // ahead of an older LID entry for the same chat that resolves a
      // microtask later — leaving the row in the stale state. Going through
      // the one FIFO makes write order match event order for both spellings
      // of the same chat.
      if (pin !== undefined && (h.pendingLid.length > 0 || h.lidResolving)) {
        this.queueRecency(h, { jid, resolved: true, ms, pin });
        continue;
      }

      // Interactions keep the fast path unconditionally: recordInteraction is
      // a high-water mark, so an out-of-order replay is a no-op rather than a
      // wrong value.
      if (ms) this.recordInteraction(h, jid, ms);
      if (pin !== undefined) this.recordPin(h, jid, pin);
    }
  }

  // Queues a signal for the drain — either awaiting translation, or already
  // resolved and queued only to keep its place in line. Synchronous and
  // allocation-light by design: this runs inside a Baileys event handler, and
  // the store lookup it feeds must not be on that handler's critical path.
  private queueRecency(h: Handle, entry: PendingRecency): void {
    if (h.pendingLid.length >= LID_QUEUE_MAX) {
      if (!h.lidOverflowed) {
        h.lidOverflowed = true;
        logger.debug(
          { userId: h.userId, cap: LID_QUEUE_MAX },
          'lid recency queue full: dropping until it drains',
        );
      }
      return;
    }
    h.pendingLid.push(entry);
    if (!h.lidResolving) void this.drainLidQueue(h);
  }

  // Translates queued LID jids to their phone form and replays them into the
  // ordinary recency buffers, which re-arm their own flush. Never throws: it
  // is entered fire-and-forget from an event handler, so an unhandled
  // rejection here would take the process down.
  //
  // No local lid → pn cache on purpose. LIDMappingStore already fronts the
  // auth state with an LRU (3-day TTL, updateAgeOnGet) *and* coalesces
  // concurrent lookups, and getPNsForLIDs collapses every cache miss in a
  // batch into a single keys.get. A second cache here would duplicate that for
  // no gain, cost heap on a 195MB budget, and — worse — outlive a re-pair that
  // changed the mapping.
  private async drainLidQueue(h: Handle): Promise<void> {
    if (h.lidResolving) return;
    h.lidResolving = true;
    try {
      // Re-reads the queue each pass rather than looping over one snapshot:
      // entries that arrive during the await are picked up here, which is what
      // keeps the ordering guarantee within the queue (queueRecency starts no
      // second drain while this flag is set, and the flag is cleared with no
      // await between it and the final empty check).
      //
      // That guarantee only covers what goes *through* the queue, which is why
      // handleChatRecency diverts resolved pins into it while it is live — a
      // pin written inline would not be ordered against these at all.
      while (h.pendingLid.length > 0) {
        const batch = h.pendingLid;
        h.pendingLid = [];
        h.lidOverflowed = false;

        // The mapping store belongs to the socket. Without one there is
        // nothing to translate against, and tearingDown/stopped mean the
        // recency buffers have already had their final flush — recording now
        // would arm a debounce timer behind it, against a closing database.
        if (!h.sock || h.tearingDown || this.stopped) {
          logger.debug(
            { userId: h.userId, dropped: batch.length },
            'lid recency dropped: no socket',
          );
          continue;
        }

        const lids = [...new Set(batch.filter((e) => !e.resolved).map((e) => e.jid))];
        let pairs: Awaited<
          ReturnType<typeof h.sock.signalRepository.lidMapping.getPNsForLIDs>
        > = null;
        if (lids.length > 0) {
          try {
            pairs = await h.sock.signalRepository.lidMapping.getPNsForLIDs(lids);
          } catch (err) {
            logger.debug(
              { err, userId: h.userId, count: lids.length },
              'lid mapping lookup failed',
            );
          }
        }

        // Re-checked after the await: disconnect() sets tearingDown *before*
        // its final flush but nulls h.sock only after `await sock.end()`, so
        // for the length of that await the socket check alone would still pass
        // and let this batch re-arm the debounce behind the flush.
        if (!h.sock || h.tearingDown || this.stopped) {
          logger.debug(
            { userId: h.userId, dropped: batch.length },
            'lid recency dropped: socket closed mid-lookup',
          );
          continue;
        }

        // getPNsForLIDs answers with `<user>:<device>@s.whatsapp.net` — the
        // device suffix is always present and would fail isUserJid, so the
        // result is normalized like every other jid on this path. Unmapped
        // lids are simply absent from the reply, never nulls.
        const pn = new Map<string, string>();
        for (const p of pairs ?? []) {
          const jid = jidNormalizedUser(p.pn);
          if (isUserJid(jid)) pn.set(p.lid, jid);
        }

        let dropped = 0;
        for (const e of batch) {
          const jid = e.resolved ? e.jid : pn.get(e.jid);
          if (!jid) {
            dropped++;
            continue;
          }
          if (e.ms) this.recordInteraction(h, jid, e.ms);
          if (e.pin !== undefined) this.recordPin(h, jid, e.pin);
        }
        if (dropped > 0) {
          logger.debug(
            { userId: h.userId, dropped, total: batch.length },
            'lid recency dropped: no phone mapping',
          );
        }
      }
    } catch (err) {
      logger.warn({ err, userId: h.userId }, 'lid recency resolve failed');
    } finally {
      h.lidResolving = false;
    }
  }

  // Same buffering deal as handleContactsSync: a quiet window, plus a hard cap
  // so a history replay that never pauses for 2s can't starve the flush.
  private recordInteraction(h: Handle, jid: string, ms: number): void {
    if (!isUserJid(jid)) return;

    const existing = h.pendingInteractions.get(jid);
    if (existing !== undefined && existing >= ms) return;
    h.pendingInteractions.set(jid, ms);

    this.armRecencyFlush(h);
  }

  // Latest-wins, deliberately unlike recordInteraction: this mirrors a state,
  // not a high-water mark, so the newest event always overwrites — including
  // an unpin (null), which no max-based rule could express.
  private recordPin(h: Handle, jid: string, at: number | null): void {
    if (!isUserJid(jid)) return;
    h.pendingPins.set(jid, at);
    this.armRecencyFlush(h);
  }

  private armRecencyFlush(h: Handle): void {
    if (
      h.pendingInteractions.size >= CONTACT_SYNC_MAX_BUFFER ||
      h.pendingPins.size >= CONTACT_SYNC_MAX_BUFFER
    ) {
      this.flushPendingRecency(h);
      return;
    }

    if (h.interactionDebounceTimer) clearTimeout(h.interactionDebounceTimer);
    h.interactionDebounceTimer = setTimeout(() => {
      this.flushPendingRecency(h);
    }, CONTACT_SYNC_DEBOUNCE_MS);
  }

  // Both buffers drain together: they are fed by the same events and share one
  // timer, so flushing them separately would only create a window where a
  // chat's pin state and its recency disagree.
  private flushPendingRecency(h: Handle): void {
    if (h.interactionDebounceTimer) {
      clearTimeout(h.interactionDebounceTimer);
      h.interactionDebounceTimer = null;
    }

    // Counts only, at debug: silent in prod by default, and the one line to
    // grep for under LOG_LEVEL=debug when asking whether WA recency is
    // reaching the database at all — the question that made the LID gap
    // invisible until pins were checked in production.
    if (h.pendingInteractions.size > 0 || h.pendingPins.size > 0) {
      logger.debug(
        {
          userId: h.userId,
          interactions: h.pendingInteractions.size,
          pins: h.pendingPins.size,
        },
        'wa recency flush',
      );
    }

    // Drain first, unconditionally, before anything that can throw. The events
    // keep arriving whatever our settings say or the database does, so any
    // early return or exception above this point grows both buffers for the
    // life of the process.
    const interactions =
      h.pendingInteractions.size > 0 ? new Map(h.pendingInteractions) : null;
    const pins = h.pendingPins.size > 0 ? new Map(h.pendingPins) : null;
    h.pendingInteractions.clear();
    h.pendingPins.clear();
    if (!interactions && !pins) return;

    // Read once per flush, not per batch, so recency and pins can't disagree
    // about the toggle within a single drain. A failed read drops this batch —
    // the buffers are already empty, and persisting on an unknown toggle would
    // be writing contact data the user may have opted out of.
    let syncEnabled: boolean;
    try {
      syncEnabled = isContactSyncEnabled(h.userId);
    } catch (err) {
      logger.warn(
        { err, userId: h.userId },
        'contact sync toggle read failed — dropping recency batch',
      );
      return;
    }
    if (!syncEnabled) return;

    if (interactions) {
      try {
        contactsService.recordInteractions(h.userId, interactions);
      } catch (err) {
        logger.warn(
          { err, userId: h.userId, count: interactions.size },
          'recordInteractions flush failed',
        );
      }
    }

    if (pins) {
      try {
        contactsService.recordPinStates(h.userId, pins);
      } catch (err) {
        logger.warn({ err, userId: h.userId, count: pins.size }, 'recordPinStates flush failed');
      }
    }
  }

  // Baileys emits contacts.upsert/update opportunistically with no "sync done"
  // event. We buffer incoming rows per-user and flush after a 2s quiet window
  // so one re-pair doesn't thrash SQLite with hundreds of single-row writes.
  private handleContactsSync(
    userId: string,
    cs: ReadonlyArray<Partial<BaileysContact>>,
  ): void {
    const h = this.handles.get(userId);
    if (!h) return;

    for (const c of cs) {
      const candidate = c.phoneNumber ?? c.id;
      if (!candidate || !isUserJid(candidate)) continue;
      const displayName = (c.name ?? c.notify ?? c.verifiedName ?? '').trim();
      if (!displayName) continue;
      const phone = phoneFromJid(candidate);
      if (!phone) continue;
      h.pendingContacts.set(candidate, { jid: candidate, displayName, phone });
    }

    if (h.pendingContacts.size === 0) return;

    // Hard cap on the buffer: the quiet window resets on every batch, and
    // Baileys streams the initial post-pair sync in batches faster than 2s
    // apart, so a pure debounce can be starved until the stream pauses. An
    // ungraceful exit in that window loses the whole address book, and a plain
    // reconnect won't re-emit it — only another re-pair would.
    if (h.pendingContacts.size >= CONTACT_SYNC_MAX_BUFFER) {
      this.flushPendingContacts(h);
      return;
    }

    if (h.syncDebounceTimer) clearTimeout(h.syncDebounceTimer);
    h.syncDebounceTimer = setTimeout(() => {
      this.flushPendingContacts(h);
    }, CONTACT_SYNC_DEBOUNCE_MS);
  }

  private flushPendingContacts(h: Handle): void {
    if (h.syncDebounceTimer) {
      clearTimeout(h.syncDebounceTimer);
      h.syncDebounceTimer = null;
    }
    if (h.pendingContacts.size === 0) return;

    const entries = Array.from(h.pendingContacts.values());
    h.pendingContacts.clear();

    // Gate is checked after the drain, never before it: Baileys keeps streaming
    // contacts.upsert regardless of our setting, so returning early would leave
    // the buffer to grow for the life of the process. The read is wrapped for
    // the same reason flushPendingRecency wraps its own: this runs from a timer
    // callback, so an exception here reaches the process-wide
    // uncaughtException handler and shuts the whole server down. A failed read
    // drops this batch — the buffer is already empty, and persisting on an
    // unknown toggle would be writing contact data the user may have opted out
    // of.
    let syncEnabled: boolean;
    try {
      syncEnabled = isContactSyncEnabled(h.userId);
    } catch (err) {
      logger.warn(
        { err, userId: h.userId, count: entries.length },
        'contact sync toggle read failed — dropping contact batch',
      );
      return;
    }
    if (!syncEnabled) return;

    for (const e of entries) {
      try {
        contactsService.upsertSynced({
          userId: h.userId,
          jid: e.jid,
          displayName: e.displayName,
          phone: e.phone,
        });
      } catch (err) {
        logger.warn(
          { err, userId: h.userId, jid: e.jid },
          'contacts upsertSynced failed',
        );
      }
    }
  }

  // Same liveness predicate the supervisor uses, deliberately: counting status
  // alone would let /api/health report a session as connected when the handle
  // has no socket behind it — which is precisely the divergence the number was
  // added to expose.
  // 0 means the supervisor has not completed a tick yet. A value older than
  // RECONCILE_INTERVAL_MS by any real margin means the timer is wedged and
  // nothing is watching the sessions any more.
  getLastReconcileAt(): number {
    return this.lastReconcileAt;
  }

  getConnectedCount(): number {
    let n = 0;
    for (const h of this.handles.values()) {
      if (h.sock && h.status === 'connected') n += 1;
    }
    return n;
  }

  isConnected(userId: string): boolean {
    return this.usableSock(this.handles.get(userId)) !== null;
  }

  /** Users whose messages can go out right now. */
  connectedUsers(): string[] {
    return [...this.handles.values()].filter((h) => this.usableSock(h)).map((h) => h.userId);
  }

  // The socket, if something can be sent on it. A connection that is closing still
  // counts as connected for a while: on a dead link Baileys takes up to 30s to say
  // so. During a disconnect or a shutdown nothing new may go out either.
  private usableSock(h: Handle | undefined): WASocket | null {
    if (!h?.sock || h.status !== 'connected' || h.disconnectPromise || this.stopped) return null;
    // `isOpen` is missing on the test suite's stand-in.
    return h.sock.ws.isOpen === false ? null : h.sock;
  }

  liveConnection(userId: string): LiveConnection | null {
    const h = this.handles.get(userId);
    if (!h?.jid || !this.usableSock(h)) return null;
    const heardAll = h.caughtUpAt
      ? h.caughtUpAt + this.catchUpMs
      : h.lastOpenAt + CATCH_UP_WITHOUT_WORD_MS;
    return {
      account: h.jid,
      openedAt: new Date(h.lastOpenAt),
      caughtUp: Date.now() >= heardAll,
    };
  }

  // A callback rather than an import: the poller already imports this module.
  onConnected(listener: (userId: string) => void): void {
    this.connectedListener = listener;
  }

  /**
   * Hand one message to WhatsApp. Always settles and never throws. One at a time
   * per user, and every try at the same message under the same id.
   */
  async sendText(
    userId: string,
    toJid: string,
    text: string,
    messageId: string,
  ): Promise<SendResult> {
    const h = this.handles.get(userId);
    const sock = this.usableSock(h);
    if (!h || !sock) return { error: WA_NOT_CONNECTED };

    let timer: NodeJS.Timeout | undefined;
    const settled = new Promise<string | null>((resolve) => {
      h.sending = { id: messageId, settle: resolve };
      timer = setTimeout(() => resolve(SEND_TIMEOUT), this.sendTimeoutMs);
    });
    let error: string | null;
    try {
      // The loser of the race is left to settle on its own. Its rejection counts
      // as handled, so it can't reach main.ts's fatal handler.
      error = await Promise.race([this.send(sock, toJid, text, messageId), settled]);
    } catch (err) {
      error = toMessage(err);
    } finally {
      clearTimeout(timer);
      h.sending = null;
    }

    if (error === SEND_TIMEOUT) this.closeStuck(h, sock);
    else if (error === null) h.stuckSends = 0;
    return { error };
  }

  // Baileys leaves out every device it can't encrypt for and reports the message as
  // sent, even when that was the recipient's phone, or all they have. WhatsApp
  // accepts it as usual, so nobody would ever hear of it. Hence the look at the
  // phone first. The send then uses the same device list and keys, both cached.
  private async send(sock: WASocket, jid: string, text: string, id: string): Promise<string | null> {
    const devices = await sock.getUSyncDevices([jid], true, false);
    const phone = devices.find(({ device }) => !device);
    if (!phone) return NO_RECIPIENT_ERROR;
    try {
      await sock.assertSessions([phone.jid]);
    } catch (err) {
      // The number WhatsApp answered with. In the 400s it is about this phone, and
      // 429 is about us.
      const code = Number((err as Partial<Boom>).data);
      if (code >= 400 && code < 500 && code !== 429) return NO_RECIPIENT_ERROR;
      throw err;
    }
    if (!(await sock.signalRepository.validateSession(phone.jid)).exists) return NO_RECIPIENT_ERROR;
    await sock.sendMessage(jid, { text }, { messageId: id });
    return null;
  }

  // Closing the socket is what makes giving up mean something. The old attempt
  // can't reach WhatsApp through a closed socket, however late it wakes up. And
  // when WhatsApp stops answering, a new connection is what helps.
  //
  // The rest is up to the close handler, like for any other drop. That keeps the
  // real reason if the socket was closing already, and `stuckSends` keeps a user
  // whose sends always get stuck from reconnecting every minute.
  private closeStuck(h: Handle, sock: WASocket): void {
    h.stuckSends += 1;
    logger.warn({ userId: h.userId, inARow: h.stuckSends }, 'wa send stuck, closing the connection');
    sock.end(new Error('A message got stuck')).catch((err: unknown) => {
      logger.warn({ err, userId: h.userId }, 'wa closing a stuck connection failed');
    });
  }

  async verifyOnWhatsapp(
    userId: string,
    phoneE164: string,
    timeoutMs: number,
  ): Promise<boolean | null> {
    const h = this.handles.get(userId);
    if (!h?.sock || h.status !== 'connected') return null;
    const sock = h.sock;
    try {
      const result = await Promise.race([
        sock.onWhatsApp(phoneE164),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
      ]);
      if (!result || !Array.isArray(result)) return null;
      const first = result[0];
      return first ? first.exists === true : false;
    } catch (err) {
      logger.warn({ err, userId, phoneE164 }, 'onWhatsApp verify failed');
      return null;
    }
  }

  // Resolves a contact's profile picture to a WhatsApp CDN URL for the caller to
  // redirect to; never fetches or proxies the image itself. 'preview' is the
  // small variant, which is all a 36px avatar needs.
  //
  // Returns null rather than throwing on every failure path — an avatar is
  // decoration, and a disconnected session is the common case, not an error.
  async getAvatarUrl(userId: string, jid: string): Promise<string | null> {
    const h = this.handles.get(userId);
    if (!h) return null;

    const now = Date.now();
    const cached = h.avatarCache.get(jid);
    if (cached && now - cached.at < (cached.url ? AVATAR_TTL_MS : AVATAR_MISS_TTL_MS)) {
      return cached.url;
    }

    // Cached as a miss, not skipped: otherwise a disconnected session makes
    // every row on every dashboard visit re-enter this path.
    if (!h.sock || h.status !== 'connected') {
      this.cacheAvatar(h, jid, null);
      return null;
    }

    const sock = h.sock;
    // The inner timeout only bounds the IQ; the race bounds the whole call,
    // including the pre-query awaits. The loser is left to settle on its own —
    // hence the attached catch, without which a late rejection would be
    // unhandled and the process-level fatal handler in main.ts would take the
    // process down over a decoration.
    const query = sock
      .profilePictureUrl(jid, 'preview', AVATAR_TIMEOUT_MS)
      .then((url) => url ?? null);
    query.catch(() => {});

    let timer: NodeJS.Timeout | undefined;
    try {
      const resolved = await Promise.race<string | null>([
        query,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            resolve(null);
          }, AVATAR_CALL_TIMEOUT_MS);
        }),
      ]);
      this.cacheAvatar(h, jid, resolved);
      return resolved;
    } catch (err) {
      // 404 (no picture) and 401 (hidden by privacy settings) both land here and
      // are entirely routine, so this stays at debug.
      logger.debug({ err, userId, jid }, 'profilePictureUrl failed');
      this.cacheAvatar(h, jid, null);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private cacheAvatar(h: Handle, jid: string, url: string | null): void {
    if (h.avatarCache.size >= AVATAR_CACHE_MAX) h.avatarCache.clear();
    h.avatarCache.set(jid, { url, at: Date.now() });
  }

  // Every status write in here goes through trySetStatus. This whole function
  // runs inside Baileys' ev.emit, so a synchronous SQLITE_BUSY would propagate
  // into the socket's message processing — and with the process-level fatal
  // handlers in main.ts, an escaped rejection now ends the process. A missed
  // mirror write is recoverable; losing the socket or the process over it is not.
  private handleConnectionUpdate(
    h: Handle,
    sock: WASocket,
    u: Partial<ConnectionState>,
    version: WaVersion | null,
  ): void {
    // Nothing this socket says counts once the handle has moved on. A stale
    // close would null h.sock out from under the *live* socket, a stale open
    // would write 'connected' for a connection that no longer exists, and a
    // stale qr would put a code on screen that pairs nothing — but the one that
    // matters is a stale 401: it would reach wipeAuthState() and revoke the
    // credentials the live socket is still using, and there are no backups.
    // Only a *mismatched* owner is stale. h.sock === null is the ordinary
    // post-disconnect case, where intentionalClose is what stops the handler
    // below, exactly as before.
    if (h.abandonedSocks.has(sock) || (h.sock !== null && h.sock !== sock)) {
      // Only worth a line when the event would have done something. A socket
      // winding down still emits routine updates (isOnline and friends) that
      // carry neither a connection nor a qr, and warning on those would bury
      // the case that matters.
      if (u.connection || u.qr) {
        logger.warn(
          { userId: h.userId, connection: u.connection ?? null, hasQr: Boolean(u.qr) },
          'wa ignoring connection.update from a stale socket',
        );
      }
      return;
    }

    // A connection being linked with a code gets QR codes as well. Nobody sees them.
    if (u.qr && !h.pairing) {
      h.latestQr = u.qr;
      this.trySetStatus(h, 'qr_pending', { error: null });
      h.events.emit('event', {
        type: 'qr',
        value: u.qr,
      } satisfies SessionEvent);
    }

    if (u.receivedPendingNotifications) h.caughtUpAt = Date.now();

    if (u.connection === 'open') {
      const now = Date.now();
      // Opening proves little when every send since has got stuck.
      h.reconnectAttempts = h.stuckSends;
      // The 515 budget only refills once a connection has actually held.
      // Refilling on every 'open' is what let an open→515-close flap reconnect
      // at the immediate delay indefinitely: each open handed back the full
      // budget the next close spent. lastOpenAt === 0 is the first open of the
      // process, which is the post-pair 515 handshake completing — that one
      // does count as success.
      if (h.lastOpenAt === 0 || now - h.lastOpenAt >= STABLE_CONNECTION_MS) {
        h.immediateRestarts = 0;
      }
      h.lastOpenAt = now;
      // Backoff only, not the down clock: whether this session is still "down"
      // depends on how long this connection lasts, which reconcile() decides.
      if (h.stuckSends === 0) this.resetReconcileBackoff(h);
      h.latestQr = null;
      this.endPairing(h);
      const rawJid = sock.user?.id ?? null;
      const jid = rawJid ? normalizeOwnJid(rawJid) : null;
      this.trySetStatus(h, 'connected', {
        jid,
        error: null,
        lastConnectedAt: new Date(),
      });
      this.connectedListener?.(h.userId);
    }

    if (u.connection === 'close') {
      const err = u.lastDisconnect?.error as Boom | Error | undefined;
      const statusCode =
        err && 'output' in err ? (err as Boom).output?.statusCode : undefined;
      const message = err?.message ?? null;
      h.sock = null;
      h.sending?.settle(CONNECTION_LOST);

      // A drop used to log nothing at all, which is why the production incident
      // could not be reconstructed after the fact: no statusCode, no timing, no
      // count. statusCode is undefined for an ordinary server-side close, so
      // this is often the only evidence the socket went away.
      logger.info(
        {
          userId: h.userId,
          statusCode,
          message,
          detail: closeDetail(err),
          intentional: h.intentionalClose,
          attempts: h.reconnectAttempts,
        },
        'wa connection closed',
      );

      const { pairing } = h;
      this.endPairing(h, h.intentionalClose ? STOPPED : undefined);

      if (h.intentionalClose) return;

      // The next connect, whoever makes it, then looks the version up again instead
      // of being refused with the same one forever.
      if (statusCode === WA_VERSION_REJECTED) waVersion.reject(version);

      // An attempt with a code ends with its connection. Trying again by itself
      // would ask WhatsApp for one code after another with nobody there to use
      // them. It also never had anything stored, so there is nothing to revoke.
      if (pairing && !pairing.linked) {
        this.trySetStatus(h, 'disconnected', { error: pairing.whyClosed() });
        return;
      }

      if (isRevoked(err)) {
        h.abandonedSocks.add(sock);
        // After any save still running, or the folder moves aside half-written.
        // Skipped if the user pressed Connect meanwhile: that login is refused
        // again and ends up back here.
        void this.settleCredSaves(h).then(() => {
          if (h.status !== 'logged_out' || h.sock || h.openPromise) return;
          return this.trackSave(h, this.wipeAuthState(h.authStatePath));
        });
        h.avatarCache.clear();
        h.latestQr = null;
        this.trySetStatus(h, 'logged_out', {
          error: 'Logged out from phone',
          jid: null,
        });
        return;
      }

      // 515 is WhatsApp instructing the client to restart — routine right after
      // pairing, not a failure. Reconnecting immediately without spending a rung
      // of the ladder keeps a fresh pair from burning half its retry budget on
      // protocol housekeeping.
      if (
        statusCode === DisconnectReason.restartRequired &&
        h.immediateRestarts < MAX_IMMEDIATE_RESTARTS
      ) {
        h.immediateRestarts += 1;
        // Not 0: a delay of 0 makes this a synchronous-in-practice loop, and the
        // budget above is the only thing standing between a server that keeps
        // asking for a restart and a hot reconnect spin. 1s is still far faster
        // than the ladder and costs a fresh pair nothing perceptible.
        this.scheduleReconnect(
          h,
          IMMEDIATE_RESTART_DELAY_MS,
          statusCode,
          message,
          'wa restart required',
        );
        return;
      }

      // 440: another WhatsApp Web login took this session over. Retrying now
      // actively fights the other session and repeated conflicts can get the
      // number flagged, so stop instead. 'disconnected' is deliberately not
      // supervisor-eligible, in memory or in the DB, so nothing auto-retries —
      // reclaiming the session is an explicit user action.
      if (isTakenOver(err)) {
        h.latestQr = null;
        h.reconnectAttempts = 0;
        this.trySetStatus(h, 'disconnected', {
          error:
            'Session was replaced by another WhatsApp Web login. Press Connect to reclaim it.',
        });
        return;
      }

      // Could be a takeover or a removed device. 'failed' and not 'disconnected',
      // so that a restart or a rollback restores it, but at the slowest pace in
      // case another session is involved. A removed device is refused on the next
      // login, which settles it.
      if (isUnknownConflict(err)) {
        h.reconnectAttempts = 0;
        h.nextReconcileAt = Date.now() + RECONCILE_MAX_BACKOFF_MS;
        this.trySetStatus(h, 'failed', {
          error: 'WhatsApp reported a conflict. Retrying in 15 minutes, or press Connect.',
        });
        return;
      }

      h.reconnectAttempts += 1;
      if (h.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
        logger.warn(
          { userId: h.userId, attempts: h.reconnectAttempts, statusCode, message },
          'wa fast reconnect ladder exhausted — handing off to supervisor',
        );
        this.trySetStatus(h, 'failed', {
          error: `Reconnect failed after ${MAX_RECONNECT_ATTEMPTS} attempts: ${message ?? 'disconnected'}. Automatic retries continue in the background.`,
        });
        return;
      }
      const delayMs = Math.min(60_000, 1_000 * 2 ** Math.max(0, h.reconnectAttempts - 1));
      this.scheduleReconnect(h, delayMs, statusCode, message, 'wa reconnect scheduled');
    }
  }

  // Arms the retry *before* writing status, deliberately. setStatus →
  // upsertStatus is synchronous better-sqlite3, and a SQLITE_BUSY throw
  // propagates out through Baileys' ev.emit — in the old order that meant the
  // timer was never armed and the session sat stranded until a human pressed
  // Connect. The status write is the expendable half of this pair.
  private scheduleReconnect(
    h: Handle,
    delayMs: number,
    statusCode: number | undefined,
    message: string | null,
    reason: string,
  ): void {
    logger.info(
      { userId: h.userId, attempt: h.reconnectAttempts, delayMs, statusCode },
      reason,
    );
    if (h.reconnectTimer) clearTimeout(h.reconnectTimer);
    h.reconnectTimer = setTimeout(() => {
      h.reconnectTimer = null;
      void this.openSocket(h).catch((e: unknown) => {
        logger.error({ err: e, userId: h.userId }, 'wa reconnect failed');
        this.trySetStatus(h, 'failed', { error: toMessage(e) });
      });
    }, delayMs);
    this.trySetStatus(h, 'connecting', { error: message ?? 'disconnected' });
  }

  async disconnect(userId: string, opts: { logout: boolean }): Promise<void> {
    const h = this.handles.get(userId);

    if (!h) {
      if (opts.logout) {
        await this.wipeAuthState(path.join(env.SESSIONS_DIR, userId));
      }
      upsertStatus({
        userId,
        status: opts.logout ? 'logged_out' : 'disconnected',
        jid: opts.logout ? null : undefined,
        lastError: null,
      });
      return;
    }

    if (h.disconnectPromise) return h.disconnectPromise;

    h.disconnectPromise = (async (): Promise<void> => {
      // Let an in-flight open finish before we tear down: it either assigns
      // h.sock or sees intentionalClose and gives up. runOpenSocket awaits
      // waVersion.get() *before* `h.sock = sock`, so a logout that didn't wait
      // would skip the `if (h.sock)` block
      // entirely — never calling sock.logout(), wiping the auth dir, and then
      // having the resolving handshake write the creds straight back and flip
      // the row to 'connected'. No deadlock: runOpenSocket never awaits us.
      h.intentionalClose = true;
      if (h.openPromise) {
        try {
          await h.openPromise;
        } catch {
          // open failed on its own — nothing left to tear down from it
        }
      }
      h.reconnectAttempts = 0;
      h.immediateRestarts = 0;
      this.resetReconcileState(h);
      if (h.reconnectTimer) {
        clearTimeout(h.reconnectTimer);
        h.reconnectTimer = null;
      }
      // Dropped rather than resolved: translating them needs the socket we are
      // about to close. Emptying the queue is not enough on its own — a drain
      // already past the check above holds its batch in a local, and `await
      // sock.end()` below gives it a chance to run — so tearingDown is what
      // actually stops a late resolution arming a timer behind this flush.
      h.tearingDown = true;
      h.pendingLid.length = 0;
      this.flushPendingContacts(h);
      this.flushPendingRecency(h);

      if (h.sock) {
        const sock = h.sock;
        try {
          // Not while waiting for a code to be used: Baileys would ask WhatsApp to
          // unlink the number itself, which is the phone.
          if (opts.logout && !(h.pairing && !h.pairing.linked)) {
            await sock.logout();
            // It resolves before the socket is closed, so later events still come.
            // They are ignored from here on, the close included.
            h.abandonedSocks.add(sock);
            h.sending?.settle(CONNECTION_LOST);
          } else {
            await sock.end(undefined);
          }
        } catch (err) {
          logger.warn({ err, userId }, 'wa disconnect error');
          // logout() throws before it closes anything when the socket is not
          // open yet. Left running, that socket would connect later, mark the
          // session 'connected' again and write its credentials back.
          h.abandonedSocks.add(sock);
          h.sending?.settle(CONNECTION_LOST);
          try {
            await sock.end(undefined);
          } catch (endErr) {
            logger.warn({ err: endErr, userId }, 'wa socket end() failed after logout error');
          }
        }
        h.sock = null;
      }
      h.latestQr = null;
      this.endPairing(h, STOPPED);

      await this.settleCredSaves(h);

      if (opts.logout) {
        await this.wipeAuthState(h.authStatePath);
        h.avatarCache.clear();
        h.latestQr = null;
        this.setStatus(h, 'logged_out', { error: null, jid: null });
      } else {
        this.setStatus(h, 'disconnected', { error: null });
      }
    })();

    try {
      await h.disconnectPromise;
    } finally {
      h.disconnectPromise = null;
    }
  }

  async restoreAll(): Promise<void> {
    const cleared = resetOrphanQrPending();
    if (cleared > 0) {
      logger.info({ cleared }, 'reset orphan wa rows left in qr_pending');
    }
    const rows = listRestorable();
    await Promise.allSettled(
      rows.map(async (row) => {
        if (!(await this.ensureAuthStatePresent(row.userId, 'boot restore'))) return;
        try {
          await this.connect(row.userId);
          // `from` is the whole point of the log line: a restore out of
          // 'connecting' or 'failed' is a recovery that used to be impossible,
          // and the only way to tell it happened is to see it here.
          logger.info(
            { userId: row.userId, from: row.status, to: this.getSnapshot(row.userId).status },
            'wa session restored',
          );
        } catch (err) {
          logger.error(
            { err, userId: row.userId, from: row.status },
            'wa session restore failed',
          );
        }
      }),
    );
  }

  startSupervisor(): void {
    if (this.supervisorTimer) return;
    this.supervisorStopped = false;
    this.supervisorTimer = setInterval(() => {
      void this.reconcile();
    }, RECONCILE_INTERVAL_MS);
    // No immediate tick: restoreAll() has just run, so the first useful pass is
    // one interval out.
    logger.info({ intervalMs: RECONCILE_INTERVAL_MS }, 'wa session supervisor started');
  }

  stopSupervisor(): void {
    this.supervisorStopped = true;
    if (!this.supervisorTimer) return;
    clearInterval(this.supervisorTimer);
    this.supervisorTimer = null;
    logger.info('wa session supervisor stopped');
  }

  // Reconciles desired state (the DB) against actual state (live sockets). The
  // DB is the input on purpose: it is what survives a process restart, and the
  // whole class of bug this exists for is an in-memory retry that vanished with
  // the process. Every skip below is a case where acting would be worse than
  // waiting.
  async reconcile(): Promise<void> {
    if (this.supervisorStopped || this.reconciling) return;
    this.reconciling = true;
    // A tick with nothing to do is silent, which makes a healthy supervisor
    // indistinguishable from a dead timer — the same shape of blind spot this
    // whole mechanism exists to close. Stamped here rather than logged so it
    // costs nothing per tick; /api/health surfaces it as wa.lastCheckAt.
    this.lastReconcileAt = Date.now();
    try {
      if (this.lastReconcileAt - this.lidCachesDroppedAt >= LID_CACHE_MS) {
        this.lidCachesDroppedAt = this.lastReconcileAt;
        // Despite its name this only empties the cache.
        for (const { sock } of this.handles.values()) sock?.signalRepository.lidMapping.close();
      }
      for (const row of listRestorable()) {
        if (this.supervisorStopped) break;
        const h = this.ensureHandle(row.userId);

        if (h.sock && h.status === 'connected') {
          // The down clock is only cleared once this connection has held for
          // the warn window. Clearing it on every healthy tick meant a
          // drop→recover cycle shorter than SESSION_DOWN_WARN_MS reset the
          // clock before it could fire, so a session flapping every few minutes
          // — the exact failure this warning exists for — never warned at all.
          // The cost is that downMs then spans the flap rather than a single
          // outage, which is the number you want when reading a flap anyway.
          if (h.lastOpenAt > 0 && Date.now() - h.lastOpenAt >= SESSION_DOWN_WARN_MS) {
            this.resetReconcileState(h);
          }
          continue;
        }

        // The down clock runs regardless of whether we are allowed to act on
        // this session. A session stuck waiting on a human for an hour is
        // exactly what went unnoticed in production, so it has to be visible
        // even in the cases we deliberately skip below.
        const now = Date.now();
        if (h.downSince === null) h.downSince = now;
        const downMs = now - h.downSince;
        // Re-warns on a slow clock rather than every tick. A session that needs
        // a human can stay down indefinitely, and the host has no Docker log
        // rotation configured, so a per-tick warn would write ~1.4k lines/day
        // into a file nothing ever truncates.
        if (
          downMs >= SESSION_DOWN_WARN_MS &&
          now - h.lastDownWarnAt >= SESSION_DOWN_WARN_INTERVAL_MS
        ) {
          h.lastDownWarnAt = now;
          logger.warn(
            {
              userId: h.userId,
              status: h.status,
              dbStatus: row.status,
              downMs,
              lastError: h.lastError,
            },
            'wa session has been down past the warning threshold',
          );
        }

        // Work already in flight, or a fast-ladder retry already armed —
        // opening a second socket would race it.
        if (this.isBusy(h)) continue;

        // In-memory status beats the DB row while this process lives. A DB row
        // still saying 'connected' here just means a status write lost a race,
        // not that we should reconnect.
        if (this.awaitsHuman(h)) continue;

        if (now < h.nextReconcileAt) continue;

        if (!(await this.ensureAuthStatePresent(h.userId, 'supervisor'))) continue;

        // Every guard above is re-evaluated after the await, not just
        // supervisorStopped. A close landing in that window arms reconnectTimer
        // and bumps reconnectAttempts, and resuming past it would zero the
        // ladder it just started and open a second socket alongside the armed
        // timer; a 440 in the same window moves the handle to 'disconnected',
        // where reconnecting fights the login that replaced us. Ahead of the
        // counter writes below, because those are the clobber. Nothing between
        // here and openSocket() awaits, so this check holds all the way down.
        if (this.supervisorStopped) break;
        if (this.isBusy(h) || this.awaitsHuman(h)) continue;

        // Cooldown is committed before the attempt, not after it, so a throw
        // anywhere below still costs a backoff step. Counting every attempt
        // (not just thrown ones) is what makes the ladder actually escalate:
        // openSocket resolves once the socket is *created*, so a session that
        // connects and drops again would otherwise retry at the base delay
        // forever. A genuine 'open' resets this to 0.
        h.reconcileAttempts += 1;
        h.nextReconcileAt = now + reconcileBackoffMs(h.reconcileAttempts);
        // The supervisor goes through openSocket() rather than connect(), so the
        // fast reconnect ladder is ours to clear: a session it revives must get a
        // fresh ladder, or the exhausted count from last time sends the very next
        // drop straight back to 'failed' with no quick retry at all.
        // immediateRestarts is deliberately NOT cleared here — it is spent by 515
        // flaps, and refilling it once a minute from out here would hand a
        // flapping session an unbounded supply of immediate retries. It refills
        // on a connection that holds, or when a human presses Connect.
        h.reconnectAttempts = 0;
        logger.warn(
          {
            userId: h.userId,
            status: h.status,
            dbStatus: row.status,
            attempt: h.reconcileAttempts,
            downMs,
          },
          'wa supervisor recovering stranded session',
        );

        try {
          await this.openSocket(h);
        } catch (err) {
          logger.error(
            { err, userId: h.userId, attempt: h.reconcileAttempts },
            'wa supervisor recovery attempt failed',
          );
          this.trySetStatus(h, 'failed', { error: toMessage(err) });
        }
      }
    } catch (err) {
      logger.error({ err }, 'wa supervisor reconcile error');
    } finally {
      this.reconciling = false;
    }
  }

  // Opening a socket with no creds on disk emits a QR nobody is watching and
  // spends a pairing attempt for nothing, so a missing auth dir is recorded as
  // a dead row instead. Returns false when the caller should skip this user.
  private async ensureAuthStatePresent(userId: string, context: string): Promise<boolean> {
    const credsPath = path.join(env.SESSIONS_DIR, userId, 'creds.json');
    try {
      await fs.access(credsPath, fsConstants.R_OK).catch(async (err: unknown) => {
        // Baileys replaces creds.json by renaming it to .bak first, so a crash
        // between the two renames leaves only the .bak, which it reads back.
        if (errnoCode(err) !== 'ENOENT') throw err;
        await fs.access(`${credsPath}.bak`, fsConstants.R_OK);
      });
      return true;
    } catch (err) {
      // Only ENOENT means the credentials are gone. EACCES, EIO, EMFILE and
      // friends are transient or environmental, and 'disconnected' is
      // deliberately not restorable — writing it for a passing I/O blip would
      // drop the user out of auto-recovery until a human noticed, and overwrite
      // lastError with a cause that isn't true. Skip the attempt instead; the
      // next tick retries, and the row keeps whatever it already said.
      if (errnoCode(err) !== 'ENOENT') {
        logger.warn(
          { err, userId, credsPath, context },
          'wa auth state check failed — skipping this attempt',
        );
        return false;
      }
      // No `err`: a missing creds file is an expected, self-explanatory state,
      // and serializing the ENOENT stack on every supervisor tick buries the
      // signal in a log the host never rotates.
      logger.warn({ userId, credsPath, context }, 'wa auth state missing — not connecting');
      const h = this.ensureHandle(userId);
      this.resetReconcileState(h);
      // jid goes with the credentials: leaving it would show a paired phone
      // number next to a message saying there are no credentials.
      this.trySetStatus(h, 'disconnected', {
        jid: null,
        error: 'The WhatsApp link saved for this account is gone. Link your number again.',
      });
      return false;
    }
  }

  async shutdown(): Promise<void> {
    // Before even stopping the supervisor: awaiting the in-flight opens below
    // is not enough on its own, because a caller that has not reached
    // runOpenSocket yet has no openPromise to await. This flag is what stops
    // that one — it is checked synchronously at the top of runOpenSocket, so a
    // socket created after this point is impossible rather than merely unlikely.
    this.stopped = true;

    // First, before anything else: a supervisor tick that started a socket
    // while we tear down would leave a live Baileys connection behind with
    // intentionalClose reset to false. reconcile() re-checks this flag with no
    // await between the check and openSocket(), so setting it here is enough.
    this.stopSupervisor();

    // Mark everything intentional first so any in-flight openSocket that
    // settles after this point won't trigger a reconnect loop via the close
    // handler.
    const inFlightOpens: Promise<void>[] = [];
    for (const h of this.handles.values()) {
      h.intentionalClose = true;
      if (h.reconnectTimer) {
        clearTimeout(h.reconnectTimer);
        h.reconnectTimer = null;
      }
      if (h.openPromise) inFlightOpens.push(h.openPromise);
    }

    // Wait for any openSocket() calls that are mid-handshake so their
    // `h.sock = sock` assignment happens before we try to close sockets.
    if (inFlightOpens.length > 0) {
      await Promise.allSettled(inFlightOpens);
    }

    for (const h of this.handles.values()) {
      // Explicit: flushPendingContacts clears this today, but the invariant
      // shouldn't depend on that — a dangling timer firing during exit would
      // try to write to a closing DB handle.
      if (h.syncDebounceTimer) {
        clearTimeout(h.syncDebounceTimer);
        h.syncDebounceTimer = null;
      }
      if (h.interactionDebounceTimer) {
        clearTimeout(h.interactionDebounceTimer);
        h.interactionDebounceTimer = null;
      }
      h.pendingLid.length = 0;
      this.flushPendingContacts(h);
      this.flushPendingRecency(h);
      if (h.sock) {
        try {
          await h.sock.end(undefined);
        } catch (err) {
          logger.warn({ err, userId: h.userId }, 'shutdown: end() error');
        }
        h.sock = null;
      }
      await this.settleCredSaves(h);
    }
  }

  private trackSave<T>(h: Handle, save: Promise<T>): Promise<T> {
    const done: Promise<void> = save
      .then(
        () => {},
        () => {},
      )
      .finally(() => h.credSaves.delete(done));
    h.credSaves.add(done);
    return save;
  }

  // Closing a socket can trigger one more save, hence the loop. A write that
  // never returns blocks a disconnect, but not an exit: main.ts bounds that.
  private async settleCredSaves(h: Handle): Promise<void> {
    while (h.credSaves.size > 0) await Promise.all(h.credSaves);
  }

  private setStatus(
    h: Handle,
    status: WaStatus,
    extra?: {
      jid?: string | null;
      error?: string | null;
      lastConnectedAt?: Date | null;
    },
  ): void {
    h.status = status;
    if (extra?.jid !== undefined) h.jid = extra.jid;
    if (extra?.error !== undefined) h.lastError = extra.error;

    upsertStatus({
      userId: h.userId,
      status,
      jid: h.jid,
      lastError: h.lastError,
      lastConnectedAt: extra?.lastConnectedAt,
    });

    h.events.emit('event', {
      type: 'status',
      value: status,
      jid: h.jid,
      error: h.lastError,
    } satisfies SessionEvent);
  }

  // Swallows a failed status write instead of throwing. Every call site is one
  // reached from inside a Baileys ev.emit handler, or from a callback whose
  // rejection nobody observes: upsertStatus is synchronous better-sqlite3, so a
  // SQLITE_BUSY there propagates into the socket's own event processing, and
  // with main.ts's fatal handlers an escaped rejection now ends the process. A
  // stale mirror row is recoverable — the next status write or a supervisor
  // tick corrects it — and losing the socket or the process over one is not.
  // setStatus stays raw where the caller owns the stack and can afford to fail:
  // connect/disconnect and runOpenSocket, whose throws are caught upstream.
  private trySetStatus(
    h: Handle,
    status: WaStatus,
    extra?: { jid?: string | null; error?: string | null; lastConnectedAt?: Date | null },
  ): void {
    try {
      this.setStatus(h, status, extra);
    } catch (err) {
      logger.error({ err, userId: h.userId, status }, 'wa setStatus failed');
    }
  }

  // Any of these means some other path already owns this handle's next socket.
  // Shared by both of reconcile()'s check sites — before and after its await —
  // so the two cannot drift apart, which is how a second socket got opened
  // alongside an armed reconnect timer.
  private isBusy(h: Handle): boolean {
    return Boolean(
      h.connectPromise ||
        h.openPromise ||
        h.disconnectPromise ||
        h.reconnectTimer ||
        h.codeRequest ||
        h.pairing,
    );
  }

  // Statuses the supervisor must never act on: two need a human (qr_pending
  // wants a phone, logged_out had its credentials revoked) and one is an
  // explicit user choice — 'disconnected' is also where a 440 lands, and
  // reconnecting into that fights the WhatsApp Web login that replaced us.
  // Shared by reconcile()'s two check sites for the same reason as isBusy: a
  // close landing during the await can move a handle into any of them.
  private awaitsHuman(h: Handle): boolean {
    return (
      h.status === 'qr_pending' || h.status === 'logged_out' || h.status === 'disconnected'
    );
  }

  // Retry bookkeeping only. Split out from resetReconcileState because 'open'
  // earns a fresh backoff ladder immediately but does not yet earn a cleared
  // down clock — that takes a connection that holds. See reconcile().
  private resetReconcileBackoff(h: Handle): void {
    h.reconcileAttempts = 0;
    h.nextReconcileAt = 0;
  }

  private resetReconcileState(h: Handle): void {
    this.resetReconcileBackoff(h);
    h.downSince = null;
    h.lastDownWarnAt = 0;
  }

  // See sweptAuthDirs: historical files only, so once per directory per process.
  private async sweepAuthState(dir: string): Promise<void> {
    const key = path.resolve(dir);
    if (sweptAuthDirs.has(key)) return;
    try {
      const entries = await fs.readdir(dir);
      // In batches: the folder holds ~10k files, plus a .bak for each rewritten one.
      for (let i = 0; i < entries.length; i += SWEEP_BATCH) {
        await Promise.all(
          entries.slice(i, i + SWEEP_BATCH).map((e) =>
            fs.chmod(path.join(dir, e), 0o600).catch((err: unknown) => {
              logger.warn({ err, entry: e }, 'chmod auth state file failed');
            }),
          ),
        );
      }
      sweptAuthDirs.add(key);
    } catch (err) {
      // Not marked swept: a transient readdir failure shouldn't permanently
      // skip hardening. Retried on the next open, never per creds.update.
      logger.warn({ err, dir }, 'chmod auth state dir failed');
    }
  }

  private async chmodAuthFile(dir: string, name: string): Promise<void> {
    try {
      await fs.chmod(path.join(dir, name), 0o600);
    } catch (err) {
      logger.warn({ err, dir, name }, 'chmod auth state file failed');
    }
  }

  // Renames rather than deletes. Baileys only needs the directory gone from the
  // path it reads, and this deployment has no backups of any kind: an rm here
  // is the one operation in the process that permanently destroys a paired
  // session. The 401 that triggers it is not always trustworthy — it can arrive
  // from a socket we already replaced, or from a transient server-side state —
  // so the credentials are moved aside for a human instead of erased. Nothing
  // prunes the leftovers on purpose; silent deletion is the thing being removed.
  /**
   * The one path that actually erases credentials: account deletion, where the
   * user has asked in as many words for everything to be gone. Removes the live
   * auth dir *and* every `{userId}.revoked-*` copy wipeAuthState moved aside on
   * earlier revocations — those are exactly the Baileys creds the user is
   * asking us to stop holding, and nothing else prunes them.
   *
   * Deliberately not a regex over `userId`: plain string comparison on the
   * directory listing, so an id containing regex metacharacters can never widen
   * the match to another user's directory.
   *
   * Runs *before* the row is deleted, on both delete paths (the user's own
   * DELETE /api/settings/account and the admin's DELETE /api/users/:id), and
   * that order is deliberate — do not "tidy" it to run after. A crash between
   * the two steps has to leave something inconsistent; this direction leaves a
   * live account whose pairing is gone, which re-pairing or deleting again
   * fixes. The reverse leaves credentials on disk with no row pointing at them,
   * no retry path and nothing that ever prunes them.
   *
   * Never throws, precisely because it is now the step in front of the delete:
   * a filesystem failure here must not block the account from being removed. It
   * logs loudly instead.
   */
  async purgeAuthState(userId: string): Promise<void> {
    const root = env.SESSIONS_DIR;
    const revokedPrefix = `${userId}.revoked-`;

    let entries: string[];
    try {
      entries = await fs.readdir(root);
    } catch (err) {
      // A missing SESSIONS_DIR means there is nothing to purge.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn({ err, root, userId }, 'read sessions dir failed during auth state purge');
      }
      return;
    }

    const targets = entries.filter((e) => e === userId || e.startsWith(revokedPrefix));
    for (const entry of targets) {
      try {
        await fs.rm(path.join(root, entry), { recursive: true, force: true });
      } catch (err) {
        logger.error({ err, root, entry, userId }, 'purge auth state entry failed');
      }
    }
    if (targets.length > 0) {
      logger.info({ userId, removed: targets.length }, 'wa auth state purged for deleted account');
    }
  }

  private async wipeAuthState(dir: string): Promise<void> {
    const target = `${dir}.revoked-${basicIsoStamp(new Date())}`;
    try {
      await fs.rename(dir, target);
      logger.warn({ dir, target }, 'wa auth state revoked — moved aside, not deleted');
    } catch (err) {
      // Never throws. Nothing to move (ENOENT) is the common case, and every
      // caller is mid-teardown: a wipe that does not happen is recoverable, a
      // throw escaping a Baileys event handler is not.
      logger.warn({ err, dir, target }, 'wipe auth state failed');
    }
  }
}

// Exponential, with up to 20% jitter on top so several stranded sessions that
// went down together don't retry in lockstep every tick. 2 ** n overflowing to
// Infinity is harmless — Math.min clamps it to the ceiling.
//
// The returned value is a *floor*, not a schedule: nextReconcileAt is only ever
// tested by a 60s tick, so each delay rounds up to the next tick boundary and
// the jitter pushes it past the boundary it would otherwise land on. Effective
// spacing between attempts is therefore roughly 120s, 180s, 300s, 600s, then
// the 15-minute ceiling (~16-18min) — one tick slower than the raw 60/120/240
// the constants suggest. Slower is the intent here; don't "fix" it by dropping
// the jitter.
function reconcileBackoffMs(attempts: number): number {
  const base = Math.min(
    RECONCILE_MAX_BACKOFF_MS,
    RECONCILE_BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1),
  );
  return base + Math.floor(Math.random() * base * 0.2);
}

// WA timestamps are seconds; anything already past 1e12 is milliseconds and is
// passed through, which keeps a future protocol change from inflating a date
// into the year 33000.
// Normalizes an event's chat jid towards the phone form the rest of this
// module speaks, using whatever synchronous alternative travelled with the
// event. Returns a `@lid` jid unchanged when only the mapping store can
// translate it — callers test with isLidUser and queue those.
//
// Normalizing both sides matters: WA addresses devices (`<user>:<device>@…`)
// and isUserJid accepts only the bare form, so an un-normalized alt would be
// dropped just as silently as the lid it replaced.
function resolvePnJid(raw: string, alt?: string | null): string {
  const jid = jidNormalizedUser(raw);
  // isLidUser is `@lid` only. `@hosted.lid` (WAJIDDomains.HOSTED_LID) is
  // knowingly out of scope: getPNsForLIDs skips it for the same reason, and
  // this app has never seen one. Such a jid still dies at the isUserJid gate.
  if (!isLidUser(jid)) return jid;
  const altJid = alt ? jidNormalizedUser(alt) : '';
  return altJid && !isLidUser(altJid) ? altJid : jid;
}

function waTsToMs(ts: WaTimestamp): number | null {
  if (ts == null) return null;
  const n = typeof ts === 'number' ? ts : Number(ts.toString());
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

// The pin field, normalized to "pinned at this instant" or "not pinned".
// Callers must only reach this when the key is actually present as an *own*
// property — an absent key means the event says nothing about pinning, which is
// not the same as unpinned. The real inbound shape is `number | null` seconds;
// the boolean branch is belt-and-braces for a shape 7.3.1 does not currently
// emit inbound (its `!!mod.pin` site builds an outbound patch), and since a
// boolean carries no timestamp it is stamped with arrival time — which would
// only affect ordering within the pinned block, never whether a row is pinned.
function pinToMs(pinned: number | boolean | null | undefined): number | null {
  if (pinned === true) return Date.now();
  if (typeof pinned !== 'number') return null;
  return waTsToMs(pinned);
}

function toMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// The errno off a Node fs rejection, or null if this isn't one. Callers need to
// separate "the file is not there" from "the filesystem is unhappy right now" —
// those have opposite correct responses.
function errnoCode(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : null;
}

// ISO 8601 basic, UTC, second precision: 20260814T031500Z. Basic form because
// this ends up in a directory name and the extended form's colons are hostile
// to shells and to anything that later tars the sessions directory.
function basicIsoStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

// Baileys returns JIDs like "628xxxx:12@s.whatsapp.net"; strip the device suffix.
function normalizeOwnJid(raw: string): string {
  const at = raw.indexOf('@');
  const colon = raw.indexOf(':');
  const numEnd = colon > -1 && (at < 0 || colon < at) ? colon : at;
  if (numEnd <= 0) return raw;
  return '+' + raw.slice(0, numEnd);
}

export const sessionManager = new SessionManager();
