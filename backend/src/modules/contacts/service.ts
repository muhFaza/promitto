import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db, sqlite } from '../../db/client.js';
import { contacts, scheduledMessages, type Contact } from '../../db/schema.js';
import { contains, phoneDigits } from '../../lib/search.js';

export type ListInput = {
  userId: string;
  search?: string;
  limit?: number;
  offset?: number;
};

export function list({
  userId,
  search,
  limit = 50,
  offset = 0,
}: ListInput): { rows: Contact[]; total: number } {
  const cappedLimit = Math.min(Math.max(1, limit), 200);
  const trimmed = search?.trim();
  const digits = trimmed ? phoneDigits(trimmed) : null;

  const where = and(
    eq(contacts.userId, userId),
    trimmed
      ? or(
          contains(contacts.displayName, trimmed),
          contains(contacts.phone, digits ?? trimmed),
        )
      : undefined,
  );

  const rows = db
    .select()
    .from(contacts)
    .where(where)
    // The id settles equal names, so no row repeats or goes missing across pages.
    .orderBy(sql`${contacts.displayName} collate nocase`, asc(contacts.id))
    .limit(cappedLimit)
    .offset(offset)
    .all();
  const total = db.select({ n: count() }).from(contacts).where(where).get()?.n ?? 0;
  return { rows, total };
}

// Quick-pick ordering: chats the user pinned *in WhatsApp* first (newest pin
// first, as WhatsApp itself orders them), then real interaction recency,
// falling back to the newest schedule created for that recipient so the list
// is useful before any WA traffic has accrued. A contact with none of the
// three signals is not "recent" and is left out entirely; a WA-pinned one
// always appears.
export function listRecent(userId: string, limit = 8): Contact[] {
  const cappedLimit = Math.min(Math.max(1, limit), 50);

  const lastScheduled = db
    .select({
      recipientJid: scheduledMessages.recipientJid,
      lastScheduledAt: sql<number | null>`max(${scheduledMessages.createdAt})`.as(
        'last_scheduled_at',
      ),
    })
    .from(scheduledMessages)
    .where(eq(scheduledMessages.userId, userId))
    .groupBy(scheduledMessages.recipientJid)
    .as('ls');

  const rows = db
    .select({ contact: contacts })
    .from(contacts)
    .leftJoin(lastScheduled, eq(contacts.jid, lastScheduled.recipientJid))
    .where(
      and(
        eq(contacts.userId, userId),
        or(
          sql`${contacts.waPinnedAt} is not null`,
          sql`${contacts.lastInteractionAt} is not null`,
          sql`${lastScheduled.lastScheduledAt} is not null`,
        ),
      ),
    )
    // SQLite has no NULLS LAST, so the `IS NULL` expression carries the block
    // ordering (0 = pinned first).
    .orderBy(
      sql`(${contacts.waPinnedAt} is null)`,
      sql`${contacts.waPinnedAt} desc`,
      sql`coalesce(${contacts.lastInteractionAt}, ${lastScheduled.lastScheduledAt}) desc`,
    )
    .limit(cappedLimit)
    .all();

  return rows.map((r) => r.contact);
}

export function findById(userId: string, id: string): Contact | null {
  return (
    db
      .select()
      .from(contacts)
      .where(and(eq(contacts.userId, userId), eq(contacts.id, id)))
      .limit(1)
      .get() ?? null
  );
}

export function findByJid(userId: string, jid: string): Contact | null {
  return (
    db
      .select()
      .from(contacts)
      .where(and(eq(contacts.userId, userId), eq(contacts.jid, jid)))
      .limit(1)
      .get() ?? null
  );
}

type InsertManualInput = {
  userId: string;
  jid: string;
  displayName: string;
  phone: string;
  verifiedOnWhatsapp: boolean | null;
};

export function insertManual(input: InsertManualInput): Contact {
  const now = new Date();
  const [created] = db
    .insert(contacts)
    .values({
      id: randomUUID(),
      userId: input.userId,
      jid: input.jid,
      displayName: input.displayName.trim(),
      phone: input.phone,
      source: 'manual',
      verifiedOnWhatsapp: input.verifiedOnWhatsapp,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .all();
  if (!created) throw new Error('Failed to insert contact');
  return created;
}

type SyncedInput = {
  userId: string;
  jid: string;
  displayName: string;
  phone: string;
};

export function upsertSynced(input: SyncedInput): void {
  const existing = findByJid(input.userId, input.jid);

  if (!existing) {
    db.insert(contacts)
      .values({
        id: randomUUID(),
        userId: input.userId,
        jid: input.jid,
        displayName: input.displayName,
        phone: input.phone,
        source: 'synced',
        verifiedOnWhatsapp: true,
      })
      .run();
    return;
  }

  if (existing.source === 'manual') {
    // preserve manual display name; just confirm existence on WA
    db.update(contacts)
      .set({ verifiedOnWhatsapp: true, updatedAt: new Date() })
      .where(eq(contacts.id, existing.id))
      .run();
    return;
  }

  // synced → refresh display name + phone
  db.update(contacts)
    .set({
      displayName: input.displayName,
      phone: input.phone,
      verifiedOnWhatsapp: true,
      updatedAt: new Date(),
    })
    .where(eq(contacts.id, existing.id))
    .run();
}

export function rename(userId: string, id: string, displayName: string): Contact | null {
  db.update(contacts)
    .set({ displayName: displayName.trim(), updatedAt: new Date() })
    .where(and(eq(contacts.userId, userId), eq(contacts.id, id)))
    .run();
  return findById(userId, id);
}

// Fed by the WA session manager's debounced interaction buffer. UPDATE-only by
// design: chats arrive from numbers that were never saved as contacts and carry
// no usable display name, so contact creation stays with contacts.upsert. The
// timestamp guard makes a late-arriving older event a no-op.
export function recordInteractions(
  userId: string,
  interactions: ReadonlyMap<string, number>,
): void {
  if (interactions.size === 0) return;

  sqlite
    .transaction(() => {
      for (const [jid, ms] of interactions) {
        const at = new Date(ms);
        // Deliberately does NOT touch updated_at — that column means "last user
        // edit", and bumping it here would silently redefine it as "last WA
        // message" for every contact the user talks to.
        db.update(contacts)
          .set({ lastInteractionAt: at })
          .where(
            and(
              eq(contacts.userId, userId),
              eq(contacts.jid, jid),
              or(
                isNull(contacts.lastInteractionAt),
                lt(contacts.lastInteractionAt, at),
              ),
            ),
          )
          .run();
      }
    })
    .immediate();
}

// The write half of the read-only WhatsApp pin mirror: read-only means the
// *user* never sets this through the app, not that it never changes. Fed by
// the session manager's pin buffer, UPDATE-only for the same reason as
// recordInteractions, and deliberately NOT monotonic — the newest event is the
// current state, so a null (unpin) must be able to overwrite a timestamp, and
// a re-pin with an older stamp than the last one still applies.
export function recordPinStates(
  userId: string,
  pins: ReadonlyMap<string, number | null>,
): void {
  if (pins.size === 0) return;

  sqlite
    .transaction(() => {
      for (const [jid, ms] of pins) {
        // Same reasoning as recordInteractions: updated_at means "last user
        // edit", and this is not one.
        db.update(contacts)
          .set({ waPinnedAt: ms === null ? null : new Date(ms) })
          .where(and(eq(contacts.userId, userId), eq(contacts.jid, jid)))
          .run();
      }
    })
    .immediate();
}

/**
 * Remove everything contact syncing produced. Synced rows go entirely; manual
 * rows are kept but stripped of the behavioural fields, because interaction
 * recency and WhatsApp pin state are fed by WA events on manual contacts too
 * and would otherwise survive a "delete my synced data" as a standing record of
 * who the user talks to and when.
 *
 * One transaction: a half-applied purge that deleted the synced rows but left
 * the recency on the manual ones is exactly the leak this closes.
 */
export function purgeSynced(userId: string): { deleted: number; cleared: number } {
  return sqlite
    .transaction((): { deleted: number; cleared: number } => {
      const deleted = db
        .delete(contacts)
        .where(and(eq(contacts.userId, userId), eq(contacts.source, 'synced')))
        .run();
      // updatedAt is deliberately left alone — it means "last user edit", and
      // this is not one (same reasoning as recordInteractions/recordPinStates).
      const cleared = db
        .update(contacts)
        .set({ lastInteractionAt: null, waPinnedAt: null })
        .where(
          and(
            eq(contacts.userId, userId),
            or(isNotNull(contacts.lastInteractionAt), isNotNull(contacts.waPinnedAt)),
          ),
        )
        .run();
      return { deleted: deleted.changes, cleared: cleared.changes };
    })
    .immediate();
}

export function remove(userId: string, id: string): boolean {
  const row = findById(userId, id);
  if (!row) return false;
  db.delete(contacts)
    .where(and(eq(contacts.userId, userId), eq(contacts.id, id)))
    .run();
  return true;
}
