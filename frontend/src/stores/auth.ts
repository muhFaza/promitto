import { create } from 'zustand';
import * as authApi from '../api/auth';
import {
  ApiError,
  forgetPending,
  keepToken,
  sessionChanged,
  setSessionCheck,
  setUnauthorizedHandler,
} from '../api/client';
import { forgetFailures } from '../lib/failures-seen';
import type { UserPublic } from '../lib/types';
import { useComposeStore } from './compose';
import { useContactsStore } from './contacts';
import { useScheduleStore } from './schedule';
import { useUiStore } from './ui';
import { useWaStore } from './wa';

type Status = 'idle' | 'loading' | 'authenticated' | 'unauthorized';

type AuthState = {
  user: UserPublic | null;
  status: Status;
  /** `request` signs in: with a password, or by using an invite. */
  signIn: (request: Promise<unknown>) => Promise<void>;
  /** Rejects, still signed in, unless the server confirmed it. Says so itself. */
  logout: () => Promise<void>;
  fetchMe: () => Promise<void>;
  setUser: (u: UserPublic | null) => void;
  /** The account is gone or was signed out: forget everything about its user. */
  signedOut: () => void;
};

/**
 * Per-user data held in memory. Leaving a session is an SPA transition with no
 * reload, so anything missed here is shown to the next person on this tab. Every
 * way out of a session goes through this; add new per-user stores here.
 */
function clearUserStores({ keepDraft }: { keepDraft: boolean }): void {
  const userId = useAuthStore.getState().user?.id;
  useWaStore.getState().reset();
  useContactsStore.getState().reset();
  useScheduleStore.getState().reset();
  // They name contacts, and an Undo in one acts on this user's message.
  useUiStore.setState({ toasts: [] });
  forgetPending();
  keepToken(null);
  if (keepDraft) {
    useComposeStore.getState().release();
    return;
  }
  // By id: the draft may never have been opened on this page.
  useComposeStore.getState().reset(userId);
  if (userId) forgetFailures(userId);
}

const isSignedOut = (err: unknown) => err instanceof ApiError && err.status === 401;

// Shared by a second tap, so there is one request and one outcome.
let leaving: Promise<void> | null = null;

export const useAuthStore = create<AuthState>()((set, get) => ({
  user: null,
  status: 'idle',

  async fetchMe() {
    set({ status: 'loading' });
    try {
      const user = await authApi.me();
      set({ user, status: 'authenticated' });
    } catch {
      set({ user: null, status: 'unauthorized' });
    }
  },

  async signIn(request) {
    await request;
    const user = await authApi.me();
    set({ user, status: 'authenticated' });
    tellOtherTabs();
  },

  logout() {
    // Only the server can end the session: the cookie is out of reach here. So
    // without its answer this can't claim to have signed anyone out, or the next
    // person to open the app would find themselves in this account.
    leaving ??= authApi
      .logout()
      .catch((err: unknown) => {
        if (isSignedOut(err)) return;
        useUiStore.getState().pushToast({
          message:
            "Couldn't sign you out, so you're still signed in. Check your connection and try again.",
          level: 'error',
        });
        throw err;
      })
      .then(() => get().signedOut())
      .finally(() => {
        leaving = null;
      });
    return leaving;
  },

  setUser(user) {
    set({ user, status: user ? 'authenticated' : 'unauthorized' });
  },

  signedOut() {
    clearUserStores({ keepDraft: false });
    set({ user: null, status: 'unauthorized' });
    tellOtherTabs();
  },
}));

// Tells the other tabs that someone signed in or out. They would find out with
// their next request, but until then they show the wrong user.
const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel('promitto:session') : null;
const tellOtherTabs = () => tabs?.postMessage(null);

/**
 * Asks who is signed in, and acts on it when that isn't the user on screen any
 * more. A 401 elsewhere can also mean "wrong current password", so this comes
 * before signing anyone out. When the session really is gone, RequireAuth sends
 * them to sign in. The draft stays on the device for when they come back.
 */
async function askWhoIsIt(): Promise<void> {
  const { status, user } = useAuthStore.getState();
  if (status !== 'authenticated') return;
  // Someone else may have signed in here while this was being asked.
  const outdated = () => useAuthStore.getState().user?.id !== user?.id;
  let now: UserPublic;
  try {
    now = await authApi.me();
  } catch (err) {
    if (!isSignedOut(err)) throw err;
    if (outdated()) return;
    clearUserStores({ keepDraft: true });
    useAuthStore.setState({ user: null, status: 'unauthorized' });
    return;
  }
  if (outdated() || now.id === user?.id) return;
  // Someone else, in another tab. Start over as them.
  clearUserStores({ keepDraft: true });
  window.location.reload();
}

let asking: Promise<void> | null = null;
const checkWhoIsIt = () => (asking ??= askWhoIsIt().finally(() => (asking = null)));

setSessionCheck(checkWhoIsIt);
const checkQuietly = () => void checkWhoIsIt().catch(() => {});
setUnauthorizedHandler(checkQuietly);
if (tabs) tabs.onmessage = checkQuietly;
document.addEventListener('visibilitychange', () => {
  if (sessionChanged()) checkQuietly();
});
