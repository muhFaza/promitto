import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { useUiStore, type Toast, type ToastAction, type ToastLevel } from '../../stores/ui';

const TONES: Record<ToastLevel, string> = {
  info: 'border-rule bg-paper-raised text-ink',
  success: 'border-accent/40 bg-paper-raised text-accent',
  error: 'border-accent-warm/40 bg-paper-raised text-accent-warm',
};

const SHOW_MS = 5_000;
// Errors say what to do next, and an action has to be reached first.
const SHOW_ERROR_MS = 8_000;
const SHOW_ACTION_MS = 15_000;

export function ToastContainer() {
  const toasts = useUiStore((s) => s.toasts);

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-50 flex flex-col gap-2 md:inset-x-auto md:bottom-4 md:right-4 md:max-w-sm"
    >
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}

function ToastItem({ toast }: { toast: Toast }) {
  const { id, message, level, action, returnFocus } = toast;
  const remove = useUiStore((s) => s.removeToast);
  const ref = useRef<HTMLDivElement>(null);
  const [held, setHeld] = useState(false);

  // Someone pointing at it, or who got to it by keyboard, is still using it. The
  // time starts over once they leave. A tap doesn't count, or it would never go.
  useEffect(() => {
    if (held) return;
    const ms = action ? SHOW_ACTION_MS : level === 'error' ? SHOW_ERROR_MS : SHOW_MS;
    const timer = setTimeout(() => remove(id), ms);
    return () => clearTimeout(timer);
  }, [held, action, level, id, remove]);

  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el?.contains(document.activeElement)) {
        setTimeout(() => returnFocus?.()?.focus({ preventScroll: true }), 0);
      }
    };
  }, [returnFocus]);

  return (
    <div
      ref={ref}
      onPointerEnter={(e) => e.pointerType === 'mouse' && setHeld(true)}
      onPointerLeave={(e) => e.pointerType === 'mouse' && setHeld(false)}
      onFocus={(e) => setHeld(e.target.matches(':focus-visible'))}
      onBlur={() => setHeld(false)}
      className={cn('pointer-events-auto flex items-center border text-sm', TONES[level])}
    >
      {action ? (
        <>
          <p className="min-w-0 flex-1 px-4 py-3">{message}</p>
          <ActionButton action={action} onDone={() => remove(id)} />
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => remove(id)}
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center self-stretch text-lg text-ink-muted -outline-offset-2 hover:text-ink"
          >
            ×
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => remove(id)}
          className="min-h-[44px] w-full px-4 py-3 text-left -outline-offset-2"
        >
          {message}
        </button>
      )}
    </div>
  );
}

function ActionButton({ action, onDone }: { action: ToastAction; onDone: () => void }) {
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      await action.run();
      onDone();
    } catch {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      data-toast-action
      // aria-disabled rather than disabled, which would drop keyboard focus.
      aria-disabled={busy}
      onClick={busy ? undefined : () => void run()}
      className="min-h-[44px] shrink-0 self-stretch px-4 font-medium text-ink underline underline-offset-4 -outline-offset-2 hover:bg-paper-deep"
    >
      {busy ? 'Working…' : action.label}
    </button>
  );
}
