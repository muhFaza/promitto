import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import * as authApi from '../api/auth';
import { Button } from '../components/ui/Button';
import { Field } from '../components/ui/Field';
import { Input } from '../components/ui/Input';
import { Spinner } from '../components/ui/Spinner';
import { errorText } from '../lib/error-text';
import { REPO_URL } from '../lib/repo';
import { useAuthStore } from '../stores/auth';

type LocationState = { from?: string } | null;

export function Login() {
  const signIn = useAuthStore((s) => s.signIn);
  const status = useAuthStore((s) => s.status);
  const fetchMe = useAuthStore((s) => s.fetchMe);
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (status === 'idle') void fetchMe();
  }, [status, fetchMe]);

  useEffect(() => {
    if (status === 'authenticated') {
      const state = location.state as LocationState;
      navigate(state?.from ?? '/app', { replace: true });
    }
  }, [status, navigate, location.state]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await signIn(authApi.login(email, password));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center p-6">
      <div
        className="w-full max-w-md animate-fadeInUp"
        style={{ animationDelay: '0ms' }}
      >
        {/* Masthead */}
        <div className="mb-12 text-center">
          <h1 className="font-display text-[72px] italic leading-none tracking-tight text-ink">
            Promitto
          </h1>
          <div className="mt-3 flex items-center justify-center gap-3 text-[12px] text-ink-muted">
            <span className="h-px w-8 bg-rule" />
            <span>Scheduled WhatsApp messages</span>
            <span className="h-px w-8 bg-rule" />
          </div>
        </div>

        <form
          className="space-y-5 border border-rule bg-paper-raised px-7 py-8"
          onSubmit={handleSubmit}
          noValidate
        >
          <div className="eyebrow mb-1">Sign in</div>

          <Field label="Email">
            <Input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              autoFocus
            />
          </Field>
          <Field label="Password">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="current-password"
            />
          </Field>

          {error && (
            <div
              className="border-l-2 border-accent-warm bg-accent-warm-soft/40 px-3 py-2 text-[12px] text-accent-warm"
              role="alert"
            >
              {error}
            </div>
          )}

          <Button type="submit" disabled={busy} className="w-full">
            {busy ? <Spinner /> : 'Sign in →'}
          </Button>

          <p className="border-t border-rule pt-4 text-[12px] text-ink-muted">
            Forgot your password? Ask the person who runs this Promitto for a new link.
          </p>
        </form>

        <div className="mt-8 text-center">
          <Link
            className="inline-block text-[12px] text-ink-muted underline underline-offset-4 hover:text-ink"
            to="/privacy"
          >
            What Promitto stores about you
          </Link>
          <p className="mt-3 text-[12px] text-ink-muted">
            Promitto is open source.{' '}
            <a
              className="underline underline-offset-4 hover:text-ink"
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
            >
              See the code
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}
