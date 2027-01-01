import type { ReactNode } from 'react';
import { Button } from './Button';
import { Spinner } from './Spinner';

export function ListLoading() {
  return (
    <div role="status" className="flex items-center justify-center p-16 text-ink-muted">
      <Spinner size={24} />
      <span className="sr-only">Loading</span>
    </div>
  );
}

export function ListEmpty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="px-2 py-16 text-center">
      <p className="break-words text-base font-medium text-ink">{title}</p>
      {children && <div className="mt-2 text-sm text-ink-soft">{children}</div>}
    </div>
  );
}

/** Sits where the list would be, or above the rows that are still on screen. */
export function ListError({
  title,
  message,
  busy,
  onRetry,
}: {
  title: string;
  message: string;
  busy: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="my-4 flex flex-wrap items-center justify-between gap-3 border border-accent-warm/40 bg-accent-warm-soft px-4 py-3"
    >
      <div className="min-w-0 text-sm text-ink">
        <p className="font-medium">{title}</p>
        <p className="break-words text-ink-soft">{message}</p>
      </div>
      <Button variant="secondary" onClick={onRetry} disabled={busy}>
        {busy ? 'Trying…' : 'Retry'}
      </Button>
    </div>
  );
}

export function ShowMore({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <div className="flex justify-center py-6">
      {/* aria-disabled rather than disabled, which would drop keyboard focus. */}
      <Button variant="secondary" aria-disabled={busy} onClick={busy ? undefined : onClick}>
        {busy ? 'Loading…' : 'Show more'}
      </Button>
    </div>
  );
}
