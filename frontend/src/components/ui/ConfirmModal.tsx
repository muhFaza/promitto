import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { errorText } from '../../lib/error-text';
import { Button } from './Button';
import { Modal } from './Modal';

type Props = {
  title: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** Resolve to close. Throw to stay open and show why. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
  /**
   * Takes focus when the button that opened this is gone, e.g. its row was
   * deleted. As a function it is asked once the dialog has closed.
   */
  fallbackFocus?: RefObject<HTMLElement> | (() => HTMLElement | null);
  children: ReactNode;
};

/** Ask before something the user would regret by accident. Render it only while asking. */
export function ConfirmModal({
  title,
  confirmLabel,
  cancelLabel = 'Go back',
  onConfirm,
  onClose,
  fallbackFocus,
  children,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Read when it is used: callers pass a new function on every render.
  const fallbackRef = useRef(fallbackFocus);
  useEffect(() => {
    fallbackRef.current = fallbackFocus;
  });

  useEffect(
    () => () => {
      // After Modal has tried to give focus back to the opener.
      setTimeout(() => {
        if (document.activeElement !== document.body) return;
        const to = fallbackRef.current;
        (typeof to === 'function' ? to() : to?.current)?.focus({ preventScroll: true });
      }, 0);
    },
    [],
  );

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} busy={busy} title={title}>
      <div className="space-y-5 text-sm text-ink-soft">
        {children}
        {error && (
          <p role="alert" className="text-accent-warm">
            {error}
          </p>
        )}
        {/* The safe choice comes first, so it is the one that gets focus. */}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant="danger" onClick={() => void confirm()} disabled={busy}>
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
