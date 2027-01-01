/**
 * Lists that come in pages and load themselves again: lib/pages.ts.
 *
 *   docker compose exec frontend npx tsx scripts/test-pages.ts
 */
import assert from 'node:assert/strict';
import { append, loadAgain, sameRows, type Page } from '../src/lib/pages';
import { check, finish } from './check';

type Row = { id: string };
const rows = (n: number, from = 0): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(i + from) }));

/** A server with this many rows, and what it was asked for. */
function server(total: number) {
  const asked: number[] = [];
  const fetchPage = async (prev: Page<Row, null> | null, limit: number) => {
    assert.ok(limit >= 1 && limit <= 200, `limit ${limit}`);
    asked.push(limit);
    const start = prev ? Number(prev.cursor) : 0;
    const end = Math.min(start + limit, total);
    return {
      items: rows(end - start, start),
      hasMore: end < total,
      cursor: String(end),
      meta: null,
    };
  };
  return { asked, fetchPage };
}

await check('loading again goes as far down as was shown', async () => {
  for (const [total, shown, expected, requests] of [
    [30, 0, 30, 1],
    [500, 0, 50, 1],
    [500, 50, 50, 1],
    [500, 120, 120, 1],
    [500, 450, 450, 3],
    // Fewer than there were.
    [100, 450, 100, 1],
  ] as const) {
    const s = server(total);
    const page = await loadAgain(s.fetchPage, shown);
    assert.equal(page.items.length, expected, `${total}, ${shown}`);
    assert.equal(new Set(page.items.map((r) => r.id)).size, expected);
    assert.equal(page.hasMore, expected < total);
    assert.equal(s.asked.length, requests);
  }
});

await check('a server that keeps saying there is more does not keep it busy', async () => {
  let asked = 0;
  const page = await loadAgain(async () => {
    asked += 1;
    return { items: rows(50), hasMore: true, meta: null };
  }, 300);
  assert.deepEqual([asked, page.items.length], [2, 50]);
});

await check('a row that slid onto the next page is not shown twice', () => {
  const page = (items: Row[]): Page<Row, null> => ({ items, hasMore: false, meta: null });
  assert.deepEqual(append(page(rows(3)), page(rows(3, 2))).items, rows(5));
});

await check('rows that only changed have not moved', () => {
  assert.ok(sameRows([{ id: 'a' }], [{ id: 'a', status: 'delivered' } as Row]));
  assert.ok(!sameRows(rows(2), rows(3)));
  assert.ok(!sameRows([{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'a' }]));
});

finish();
