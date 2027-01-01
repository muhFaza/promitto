/** Lists that come in pages. Behind hooks/useList.ts. */

export type Page<T, M> = {
  items: T[];
  hasMore: boolean;
  /** Where the next page starts, for APIs that page by cursor. */
  cursor?: string | null;
  meta: M;
};

export const PAGE_SIZE = 50;
/** The most the server gives at once. */
const MAX_SIZE = 200;

type Fetch<T, M> = (prev: Page<T, M> | null, limit: number) => Promise<Page<T, M>>;

export function append<T extends { id: string }, M>(
  prev: Page<T, M>,
  next: Page<T, M>,
): Page<T, M> {
  const seen = new Set(prev.items.map((r) => r.id));
  return { ...next, items: [...prev.items, ...next.items.filter((r) => !seen.has(r.id))] };
}

/** From the top again, as far down as the user had already gone. */
export async function loadAgain<T extends { id: string }, M>(
  fetchPage: Fetch<T, M>,
  shown: number,
): Promise<Page<T, M>> {
  const size = (left: number) => Math.min(Math.max(left, PAGE_SIZE), MAX_SIZE);
  let page = await fetchPage(null, size(shown));
  while (page.hasMore && page.items.length < shown) {
    const before = page.items.length;
    page = append(page, await fetchPage(page, size(shown - before)));
    // Nothing new, so asking on would never end.
    if (page.items.length === before) break;
  }
  return page;
}

/** Whether the same rows are in the same places. */
export function sameRows(a: Array<{ id: string }>, b: Array<{ id: string }>): boolean {
  return a.length === b.length && a.every((r, i) => r.id === b[i]!.id);
}
