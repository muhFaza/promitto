import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * "column contains q", with `%` and `_` in q taken literally. SQLite has no
 * default escape character, so drizzle's own `like()` can't express this: a
 * backslash there is just a backslash.
 */
export function contains(column: SQLWrapper, q: string): SQL {
  const pattern = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
  return sql`${column} like ${pattern} escape '\\'`;
}

/**
 * The digits to look for when the search text is a phone number, however it was
 * typed: `+62 812-3456`, `0812 3456` and `628123456` all find the same person.
 * The leading 0 is dropped because numbers are stored with a country code.
 * Null when the text isn't a phone number.
 */
export function phoneDigits(q: string): string | null {
  if (!/^\+?[\d\s().-]+$/.test(q)) return null;
  const digits = q.replace(/\D/g, '');
  if (!digits) return null;
  return digits.replace(/^0(?=\d)/, '');
}
