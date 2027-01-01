import { useEffect, useState, type ReactNode } from 'react';
import * as authApi from '../api/auth';
import { ApiError } from '../api/client';
import { useOnline } from '../hooks/useOnline';
import { useAuthStore } from '../stores/auth';
import { Button } from './ui/Button';
import { Spinner } from './ui/Spinner';

/**
 * Finds out who is signed in when the app opens. Only the server saying "not
 * signed in" leads to the sign-in page. Without a connection, or while Promitto
 * restarts, it keeps trying: sending someone to sign in then looks as if they
 * had been logged out.
 */
export function SessionCheck({ children }: { children: ReactNode }) {
  const idle = useAuthStore((s) => s.status === 'idle');
  return idle ? <Checking /> : <>{children}</>;
}

function Checking() {
  const setUser = useAuthStore((s) => s.setUser);
  const online = useOnline();
  const [tries, setTries] = useState(0);
  const [stuck, setStuck] = useState(false);

  useEffect(() => {
    let done = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    const slow = setTimeout(() => setStuck(true), 5_000);
    authApi
      .me()
      .then((user) => {
        if (!done) setUser(user);
      })
      .catch((err: unknown) => {
        if (done) return;
        if (err instanceof ApiError && err.status === 401) {
          setUser(null);
          return;
        }
        setStuck(true);
        again = setTimeout(() => setTries((n) => n + 1), Math.min(2_000 * 2 ** tries, 15_000));
      });
    return () => {
      done = true;
      clearTimeout(slow);
      clearTimeout(again);
    };
    // `online` is here so coming back online tries again straight away.
  }, [tries, online, setUser]);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center text-ink-muted">
      <Spinner size={24} />
      {stuck && (
        <div role="status" className="max-w-sm">
          <p className="text-base font-medium text-ink">
            {online ? "Can't reach Promitto yet" : "You're offline"}
          </p>
          <p className="mt-2 text-sm leading-relaxed text-ink-soft">
            It tries again by itself. If you were writing a message, it is saved on this device.
            {!online && ' This does not stop messages you already scheduled.'}
          </p>
          <Button variant="secondary" className="mt-4" onClick={() => setTries((n) => n + 1)}>
            Try now
          </Button>
        </div>
      )}
    </main>
  );
}
