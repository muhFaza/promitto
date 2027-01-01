import { create } from 'zustand';
import { NO_DRAFT, type Attempt, type Draft, type Recipient } from '../lib/attempt';
import type { Repeat, RepeatKind } from '../lib/recurrence';

type Saved = Draft & {
  /** The last thing submitted, until it is known what became of it. */
  attempt: Attempt | null;
};

type ComposeState = Saved & {
  /** This page is waiting for an answer about `attempt`. */
  sending: boolean;
  /** Something to decide before pressing Schedule again. */
  note: string | null;
  /** Load the draft this user left behind. Safe to call on every mount. */
  restore: (userId: string) => void;
  /**
   * Take over what another tab saved. True if that changed anything here.
   * Happens by itself too, but a tab that was asleep may have missed it.
   */
  sync: () => boolean;
  setRecipient: (r: Recipient | null) => void;
  setMessageText: (t: string) => void;
  setKind: (kind: Draft['kind']) => void;
  /** Null when the field was cleared. */
  setWhen: (ms: number | null) => void;
  setRepeat: (r: Repeat) => void;
  /** Start another message ("Send again", "Duplicate"), then go to /app#compose. */
  prefill: (d: Partial<Draft>) => void;
  setAttempt: (a: Attempt | null) => void;
  setSending: (sending: boolean) => void;
  setNote: (note: string | null) => void;
  /** The message is scheduled: start an empty one. */
  clear: () => void;
  /** At logout: deletes this user's draft, even if it was never opened here. */
  reset: (userId?: string) => void;
  /** When a session expires: forget it here, keep it saved for its owner. */
  release: () => void;
};

const EMPTY: Saved = { ...NO_DRAFT, attempt: null };
const KEYS = Object.keys(EMPTY) as Array<keyof Saved>;
const keyFor = (userId: string) => `promitto:draft:${userId}`;

// Keyed by user so a second person on the same phone never sees it.
let owner: string | null = null;
// What storage held when this page last wrote or read it. Anything else there is
// from another tab.
let known: string | null = null;

// Storage can be missing or full (private mode). A draft is a convenience, so
// every failure just means it isn't remembered.
function read(): string | null {
  if (!owner) return null;
  try {
    return localStorage.getItem(keyFor(owner));
  } catch {
    return known;
  }
}

function save(s: Saved): void {
  if (!owner) return;
  const empty = KEYS.every((k) => s[k] === EMPTY[k]);
  try {
    if (empty) localStorage.removeItem(keyFor(owner));
    else localStorage.setItem(keyFor(owner), JSON.stringify(s));
  } catch {
    /* not remembered */
  }
  known = read();
}

// Whatever is in storage may be damaged, or from another version of the app.
type Loose = Record<string, unknown>;
const object = (x: unknown): Loose | null => (x && typeof x === 'object' ? (x as Loose) : null);
const text = (x: unknown): string | null => (typeof x === 'string' ? x : null);
const REPEAT_KINDS: RepeatKind[] = ['daily', 'weekdays', 'weekly', 'monthly', 'advanced'];

function parseRecipient(x: unknown): Recipient | null {
  const { jid, displayName, phone } = object(x) ?? {};
  return typeof jid === 'string' && typeof displayName === 'string' && typeof phone === 'string'
    ? { jid, displayName, phone }
    : null;
}

function parseRepeat(x: unknown): Repeat | null {
  const r = object(x) as Repeat | null;
  return r &&
    REPEAT_KINDS.includes(r.kind) &&
    typeof r.time === 'string' &&
    typeof r.cron === 'string' &&
    Array.isArray(r.days) &&
    r.days.every((d) => typeof d === 'number') &&
    (r.monthDay === 'last' || typeof r.monthDay === 'number')
    ? { kind: r.kind, time: r.time, days: r.days, monthDay: r.monthDay, cron: r.cron }
    : null;
}

function parseAttempt(x: unknown): Attempt | null {
  const a = object(x) as Attempt | null;
  const m = object(a?.message) as Attempt['message'] | null;
  return a &&
    m &&
    typeof a.id === 'string' &&
    typeof m.recipientJid === 'string' &&
    typeof m.messageText === 'string' &&
    (m.scheduleType === 'once' || m.scheduleType === 'recurring')
    ? {
        id: a.id,
        message: m,
        recipientName: text(a.recipientName) ?? '',
        resendOf: text(a.resendOf),
      }
    : null;
}

function parse(raw: string | null): Saved {
  try {
    const d = object(JSON.parse(raw ?? 'null'));
    if (!d) return EMPTY;
    return {
      recipient: parseRecipient(d.recipient),
      messageText: text(d.messageText) ?? '',
      kind: d.kind === 'recurring' ? 'recurring' : 'once',
      when: d.when === 'empty' || Number.isFinite(d.when) ? (d.when as Draft['when']) : null,
      repeat: parseRepeat(d.repeat),
      resendOf: text(d.resendOf),
      attempt: parseAttempt(d.attempt),
    };
  } catch {
    return EMPTY;
  }
}

export const useComposeStore = create<ComposeState>()((set, get) => {
  function update(patch: Partial<Saved>) {
    set(patch);
    const s = get();
    save(Object.fromEntries(KEYS.map((k) => [k, s[k]])) as Saved);
  }
  const forgotten = { ...EMPTY, sending: false, note: null };
  return {
    ...forgotten,
    restore(userId) {
      if (owner === userId) return;
      owner = userId;
      // Always from storage: whatever is in memory could be someone else's.
      known = read();
      set({ ...forgotten, ...parse(known) });
    },
    sync() {
      const raw = read();
      if (!owner || raw === known) return false;
      known = raw;
      set({ ...parse(raw), note: null });
      return true;
    },
    // Someone else, or a message started over, is no longer another try of the
    // failed one, so that one goes back to being unhandled.
    setRecipient: (recipient) =>
      update(
        recipient?.jid === get().recipient?.jid ? { recipient } : { recipient, resendOf: null },
      ),
    setMessageText: (messageText) =>
      update(messageText.trim() === '' ? { messageText, resendOf: null } : { messageText }),
    setKind: (kind) => update({ kind }),
    setWhen: (ms) => update({ when: ms ?? 'empty' }),
    setRepeat: (repeat) => update({ repeat }),
    // The attempt stays: it is about what was submitted before this.
    prefill(d) {
      set({ note: null });
      update({ ...NO_DRAFT, ...d });
    },
    setAttempt: (attempt) => update({ attempt }),
    setSending: (sending) => set({ sending }),
    setNote: (note) => set({ note }),
    clear() {
      set({ note: null });
      update(EMPTY);
    },
    release() {
      owner = null;
      set(forgotten);
    },
    reset(userId) {
      owner = userId ?? owner;
      save(EMPTY);
      owner = null;
      set(forgotten);
    },
  };
});

const sync = () => void useComposeStore.getState().sync();
// Another tab saved something, or this one may have slept through it.
window.addEventListener('storage', sync);
document.addEventListener('visibilitychange', sync);
