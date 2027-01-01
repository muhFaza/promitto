import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { closeOnBack } from '../../lib/dialog-back';

type Props = {
  open: boolean;
  /** Also for Escape, Back and a tap outside. May leave it open. */
  onClose: () => void;
  /** Something is running. It stays open, so that a failure can be shown. */
  busy?: boolean;
  title: string;
  children: ReactNode;
};

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ open, onClose, busy = false, title, children }: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // Every call site passes `onClose` as an inline arrow, so it is a fresh
  // function on each parent render. Depending on it directly re-ran the setup
  // effect below on every keystroke in the modal: it rewrote body.style.overflow
  // and then called focus(), which forces a synchronous layout and — worse —
  // yanks the caret back to the first field mid-typing. Reading it from a ref
  // lets the effect key on `open` alone while still calling the current handler.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = () => {
      if (!busy) onClose();
    };
  });

  useEffect(() => (open ? closeOnBack(() => onCloseRef.current()) : undefined), [open]);

  useEffect(() => {
    if (!open) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusables = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      );
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || !dialogRef.current.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';

    const focusables = dialogRef.current?.querySelectorAll<HTMLElement>(
      FOCUSABLE_SELECTOR,
    );
    (focusables && focusables.length > 0 ? focusables[0] : dialogRef.current)?.focus();

    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      previouslyFocused?.focus();
    };
  }, [open]);

  if (!open) return null;

  // Rendered into <body>: an ancestor with a transform (every animate-fadeInUp
  // section keeps one) becomes the containing block for `fixed` and pushes the
  // dialog off-screen.
  return createPortal(
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-ink/40 p-4 backdrop-blur-[1px]"
      onClick={() => onCloseRef.current()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="flex max-h-full w-full max-w-md animate-fadeInUp flex-col border border-rule bg-paper-raised"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 border-b border-rule px-6 py-4">
          <h2 id={titleId} className="font-display text-xl italic text-ink">
            {title}
          </h2>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-6">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
