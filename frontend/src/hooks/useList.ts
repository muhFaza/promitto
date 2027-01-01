import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '../lib/error-text';
import { append, loadAgain, PAGE_SIZE, sameRows, type Page } from '../lib/pages';

export type { Page };

type Loaded<T, M> = Page<T, M> & { query: string };

/**
 * A list that keeps its rows on screen while it reloads.
 *
 * Rows are remembered per `scope` (a tab, say), so going back to one shows what
 * was there straight away. A new `query` keeps the old rows until its answer
 * arrives. Only the newest request may write, so a slow answer for an earlier
 * tab or search never lands in the current one.
 *
 * Loading again goes as far down as was shown, so nobody loses their place.
 *
 * `fetchPage` must be a stable function. `prev` is null for the first page.
 */
export function useList<T extends { id: string }, M>(
  fetchPage: (
    scope: string,
    query: string,
    prev: Page<T, M> | null,
    limit: number,
  ) => Promise<Page<T, M>>,
  scope = '',
  query = '',
) {
  const [lists, setLists] = useState<Record<string, Loaded<T, M>>>({});
  // The same, for code that runs between two renders.
  const latest = useRef(lists);
  const write = useCallback((of: string, list: Loaded<T, M>) => {
    latest.current = { ...latest.current, [of]: list };
    setLists(latest.current);
  }, []);
  const [meta, setMeta] = useState<M | null>(null);
  const [busy, setBusy] = useState<'load' | 'more' | null>('load');
  const working = useRef(false);
  const [error, setError] = useState<{ scope: string; message: string; more: boolean } | null>(
    null,
  );
  const seq = useRef(0);
  const data = lists[scope] ?? null;

  const again = useCallback(() => {
    const shown = latest.current[scope];
    const depth = shown?.query === query ? shown.items.length : 0;
    return loadAgain<T, M>((prev, limit) => fetchPage(scope, query, prev, limit), depth);
  }, [fetchPage, scope, query]);

  const run = useCallback(
    async (prev: Page<T, M> | null) => {
      const mine = ++seq.current;
      working.current = true;
      setBusy(prev ? 'more' : 'load');
      try {
        const page = prev
          ? append(prev, await fetchPage(scope, query, prev, PAGE_SIZE))
          : await again();
        if (mine !== seq.current) return;
        setMeta(page.meta);
        write(scope, { ...page, query });
        setError(null);
      } catch (err) {
        if (mine !== seq.current) return;
        setError({ scope, message: errorText(err), more: prev !== null });
      }
      working.current = false;
      setBusy(null);
    },
    [fetchPage, again, write, scope, query],
  );

  /**
   * Bring it up to date without anyone having asked: no spinner, no error, and
   * never in the way of something they did ask for. Rows that only changed are
   * always updated. `mayMove` is asked before any of them changes place, and true
   * comes back when they did.
   */
  const refresh = useCallback(
    async (mayMove: () => boolean): Promise<boolean> => {
      const before = latest.current[scope];
      if (working.current || !before || before.query !== query) return false;
      const mine = ++seq.current;
      const page = await again().catch(() => null);
      if (!page || mine !== seq.current) return false;
      const moves = !sameRows(before.items, page.items);
      if (moves && !mayMove()) {
        const fresh = new Map(page.items.map((r) => [r.id, r]));
        write(scope, { ...before, items: before.items.map((r) => fresh.get(r.id) ?? r) });
        return false;
      }
      setMeta(page.meta);
      write(scope, { ...page, query });
      return moves;
    },
    [again, write, scope, query],
  );

  const reload = useCallback(() => run(null), [run]);

  useEffect(() => {
    void reload();
    // Whatever failed or went out of date while there was no connection.
    const back = () => void reload();
    window.addEventListener('online', back);
    return () => window.removeEventListener('online', back);
  }, [reload]);

  /** Change the rows on screen without asking the server again. */
  const setItems = useCallback(
    (fn: (items: T[]) => T[]) => {
      const cur = latest.current[scope];
      if (cur) write(scope, { ...cur, items: fn(cur.items) });
    },
    [write, scope],
  );

  const shownError = error?.scope === scope ? error : null;
  return {
    /** Null until the first page has arrived. */
    items: data?.items ?? null,
    /** The search the rows on screen belong to. */
    itemsQuery: data?.query ?? '',
    hasMore: data?.hasMore ?? false,
    meta,
    loading: busy === 'load',
    loadingMore: busy === 'more',
    error: shownError,
    reload,
    refresh,
    /** What it holds right now, also between two renders. */
    peek: () => latest.current[scope]?.items ?? [],
    loadMore: () => run(data),
    retry: () => run(shownError?.more ? data : null),
    setItems,
    setMeta,
  };
}
