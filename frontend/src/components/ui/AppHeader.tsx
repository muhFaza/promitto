import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuthStore } from '../../stores/auth';
import { useWaStore } from '../../stores/wa';
import { HeaderNav } from './AppNav';
import { WaStatusDot, WaStatusLabel } from '../WaStatusIndicator';

export function AppHeader() {
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const status = useWaStore((s) => s.status);
  const linked = useWaStore((s) => s.jid !== null);
  const known = useWaStore((s) => s.known);
  const streamStale = useWaStore((s) => s.streamStale);
  const fetchStatus = useWaStore((s) => s.fetchStatus);
  const subscribe = useWaStore((s) => s.subscribe);
  const navigate = useNavigate();

  // Mounted once by AppLayout and kept alive across navigation, so this opens
  // exactly one event stream per visit rather than one per route change.
  useEffect(() => {
    void fetchStatus().catch(() => {});
    const unsub = subscribe();
    return () => unsub();
  }, [fetchStatus, subscribe]);

  const [leaving, setLeaving] = useState(false);

  async function handleLogout() {
    if (leaving) return;
    setLeaving(true);
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch {
      // Still signed in. The store has already said so.
      setLeaving(false);
    }
  }

  return (
    <header className="border-b border-rule bg-paper">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-4 px-4 py-2 sm:px-6">
        <Link
          to="/app"
          className="flex min-h-[44px] items-center font-display text-[22px] italic leading-none text-ink transition-colors hover:text-accent"
          aria-label="Promitto home"
        >
          Promitto
        </Link>

        <HeaderNav />

        {/* Wraps on the narrowest phones, where it can't all fit in one line. */}
        <div className="flex flex-wrap items-center justify-end gap-x-3 sm:gap-x-4">
          {/* Nothing until the server has answered: the store starts on
              "disconnected", and flashing that on every open is a false alarm. */}
          {known && (
            <Link
              to="/app/wa"
              className="flex min-h-[44px] items-center gap-2"
            >
              <WaStatusDot status={status} />
              <WaStatusLabel status={status} linked={linked} />
              {streamStale && (
                <span className="text-[12px] text-ink-muted">(may be old)</span>
              )}
            </Link>
          )}

          {/* useCatchUp does this by itself every 15s; this is for not waiting.
              Sibling of the Link: a button inside an anchor is invalid HTML. */}
          {streamStale && (
            <button
              type="button"
              onClick={() => {
                void fetchStatus().catch(() => {});
                subscribe();
              }}
              className="min-h-[44px] text-[13px] text-ink underline underline-offset-4"
            >
              Check again
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleLogout()}
            // aria-disabled rather than disabled, which would drop keyboard focus.
            aria-disabled={leaving}
            // On a phone there is no room for all of it.
            aria-label={leaving ? undefined : 'Sign out of Promitto'}
            title={user?.email}
            className="min-h-[44px] text-[13px] text-ink-muted transition-colors hover:text-ink"
          >
            {leaving ? (
              'Signing out…'
            ) : (
              <>
                Sign out<span className="hidden sm:inline"> of Promitto</span>
              </>
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
