import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

// Someone who touched the page this recently may be about to again.
const TOUCHED_MS = 2_000;

/**
 * For a list that changes while someone is reading it. The answer says whether rows
 * may change places now: not while the page is being touched. If they do, the row
 * at the top of the screen stays where it is, and the rest moves around it.
 *
 * Rows are found by `data-row`.
 */
export function useSteadyRows(list: RefObject<HTMLElement>): () => boolean {
  const touchedAt = useRef(0);
  const held = useRef<{ row: string; top: number } | null>(null);

  useEffect(() => {
    const touched = () => {
      touchedAt.current = Date.now();
    };
    const events = ['pointerdown', 'touchmove', 'scroll', 'keydown'] as const;
    for (const e of events) window.addEventListener(e, touched, { passive: true });
    return () => {
      for (const e of events) window.removeEventListener(e, touched);
    };
  }, []);

  const rows = useCallback(
    () => [...(list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])],
    [list],
  );

  // After every render, but only when rows were just allowed to move.
  useLayoutEffect(() => {
    const before = held.current;
    if (!before) return;
    held.current = null;
    const row = rows().find((r) => r.dataset.row === before.row);
    const moved = row ? row.getBoundingClientRect().top - before.top : 0;
    if (moved !== 0) window.scrollBy({ top: moved, behavior: 'instant' });
  });

  return useCallback(() => {
    if (Date.now() - touchedAt.current < TOUCHED_MS) return false;
    const all = rows();
    // With the start of the list in view, new rows are meant to be seen there.
    const first = all[0]?.getBoundingClientRect().top ?? 0;
    const top = first < 0 ? all.find((r) => r.getBoundingClientRect().bottom > 0) : undefined;
    held.current = top?.dataset.row
      ? { row: top.dataset.row, top: top.getBoundingClientRect().top }
      : null;
    return true;
  }, [rows]);
}
