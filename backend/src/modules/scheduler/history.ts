import { and, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { contacts, scheduledMessages, sentMessages } from '../../db/schema.js';
import type { SentEntry } from '../../lib/scheduled-message.js';
import { contains, phoneDigits } from '../../lib/search.js';
import {
  MAX_LATE_MS,
  MAX_RETRIES,
  MISSED_WINDOW_ERROR,
  NO_RECIPIENT_ERROR,
  NOT_CONNECTED_ERROR,
  WA_REJECTED_ERROR,
} from './service.js';

// Position in a list ordered by (sentAt, id), newest first. Both halves are
// needed: several rows can share a millisecond.
export type SentCursor = { sentAt: number; id: string };
export type SentPageInput = { q?: string; cursor?: SentCursor; limit?: number };
export type SentPage = { items: SentEntry[]; hasMore: boolean };

// Straight from SQLite, so times are still numbers.
type SentRow = Omit<SentEntry, 'sentAt' | 'deliveryAt' | 'inDoubt'> & {
  inDoubt: 0 | 1;
  sentAt: number;
  deliveryAt: number | null;
};

/** Every message that went out, newest first. */
export function listHistory(userId: string, input: SentPageInput = {}): SentPage {
  return sentPage(
    userId,
    sql`
      select l.id, l.scheduled_message_id, l.recipient_jid, l.message_text_snapshot,
             l.status, l.error, l.sent_at, l.wa_message_id, l.delivery_status, l.delivery_at,
             s.recipient_name_snapshot, 1 as attempts, 0 as in_doubt
      from ${sentMessages} l
      left join ${scheduledMessages} s
        on s.id = l.scheduled_message_id and s.user_id = l.user_id
      where l.user_id = ${userId} and l.status = 'sent'`,
    input,
  );
}

// The longest two attempts at the same occurrence can be apart: a retry may be
// held for MAX_LATE_MS, then wait its turn behind others.
const MAX_RETRY_GAP_MS = MAX_LATE_MS + 15 * 60_000;

// Folding has to read every line in between, successes too, and nothing else runs
// meanwhile. So one page looks at no more than this many of the user's lines,
// counted back from where it starts. That is years of ordinary use. The list ends
// where a page finds no more failures within reach.
const FOLD_ROWS = 20_000;
// And at the ones shortly after, for a send whose last try is on the page before.
const FOLD_AFTER_MS = 24 * 60 * 60_000;

/**
 * One entry per send that finally failed, newest first. The log keeps one row
 * per attempt, so attempts are folded in the order they were written:
 *
 * - Tries with the same WhatsApp message id are one send. Any of them can turn
 *   into a success later, when WhatsApp confirms it after all.
 * - Otherwise a success, or a message WhatsApp turned down, ends its send.
 * - One-off: all other failures of the schedule are one entry.
 * - Repeating: a different id is a different occurrence. Rows without an id
 *   (older ones, and missed windows) go by the poller's rules: an occurrence
 *   ends after MAX_RETRIES failures or a missed window, and a changed text or a
 *   gap no retry can explain means an edit cut it short.
 * - Schedule gone: folded as repeating, because users delete those. Retention
 *   deletes one-offs, but takes their log along; if some of it is left, the
 *   repeating rules still keep the tries at one send together.
 *
 * An entry is dropped when one of its attempts went through, or while it is not
 * over: a try is under way, or the schedule is going to try again. (Older rows
 * have no due_at, so for those the last retry_count ones are taken to be it.) It
 * carries the id, text, time and reason of the last attempt.
 *
 * `inDoubt`: one of its attempts may have arrived all the same. Only a few reasons
 * rule that out, and only WhatsApp's own no rules it out for all of them.
 */
export function listFailed(userId: string, input: SentPageInput = {}): SentPage {
  const start = input.cursor?.sentAt ?? Date.now() + FOLD_AFTER_MS;
  const [oldest] = db.all<{ sentAt: number }>(sql`
    select sent_at as "sentAt" from ${sentMessages}
    where user_id = ${userId} and sent_at <= ${start}
    order by sent_at desc limit 1 offset ${FOLD_ROWS}`);
  const inReach = sql`sent_at > ${oldest?.sentAt ?? 0} and sent_at <= ${start + FOLD_AFTER_MS}`;
  return sentPage(
    userId,
    sql`
      with attempt as (
        select l.rowid as ord, l.id, l.scheduled_message_id, l.recipient_jid,
               l.message_text_snapshot, l.status, l.error, l.sent_at,
               l.wa_message_id, l.delivery_status, l.delivery_at,
               s.recipient_name_snapshot,
               coalesce(s.schedule_type, 'recurring') as schedule_type,
               coalesce(s.is_active, 0) as is_active,
               coalesce(s.retry_count, 0) as retry_count,
               l.due_at, s.next_run_at,
               coalesce(s.picked_at is not null and s.wa_message_id = l.wa_message_id, 0)
                 as under_way,
               row_number() over (
                 partition by l.scheduled_message_id order by l.rowid desc
               ) as from_end,
               lag(l.status) over w as prev_status,
               lag(l.error) over w as prev_error,
               lag(l.sent_at) over w as prev_sent_at,
               lag(l.message_text_snapshot) over w as prev_text,
               lag(l.wa_message_id) over w as prev_wa_message_id
        from ${sentMessages} l
        left join ${scheduledMessages} s
          on s.id = l.scheduled_message_id and s.user_id = l.user_id
        where l.user_id = ${userId} and ${inReach}
          and l.scheduled_message_id in (
            select scheduled_message_id from ${sentMessages}
            where user_id = ${userId} and status = 'failed' and ${inReach}
          )
        window w as (partition by l.scheduled_message_id order by l.rowid)
      ),
      run as (
        select *, sum(
          case
            when prev_status is null then 0
            when wa_message_id = prev_wa_message_id then 0
            when prev_status = 'sent' or prev_error = ${WA_REJECTED_ERROR} then 1
            when schedule_type = 'once' then 0
            when wa_message_id <> prev_wa_message_id then 1
            when prev_error = ${MISSED_WINDOW_ERROR} then 1
            when prev_text <> message_text_snapshot then 1
            when sent_at - prev_sent_at > ${MAX_RETRY_GAP_MS} then 1
            else 0
          end
        ) over (partition by scheduled_message_id order by ord) as run_no
        from attempt
      ),
      occurrence as (
        select *, case when schedule_type = 'once' then 0 else
          (row_number() over (
            partition by scheduled_message_id, run_no order by ord
          ) - 1) / ${sql.raw(String(MAX_RETRIES))}
        end as occurrence_no
        from run
      )
      -- SQLite takes the other columns from the row that holds the max(). That
      -- only works with a single max() here.
      select id, scheduled_message_id, recipient_jid, message_text_snapshot,
             status, error, sent_at, wa_message_id, delivery_status, delivery_at,
             recipient_name_snapshot,
             count(*) as attempts, max(ord),
             error not in (${WA_REJECTED_ERROR}, ${NO_RECIPIENT_ERROR})
               and sum(coalesce(error, '') not in (
                 ${NOT_CONNECTED_ERROR}, ${MISSED_WINDOW_ERROR},
                 ${WA_REJECTED_ERROR}, ${NO_RECIPIENT_ERROR}
               )) > 0 as in_doubt
      from occurrence
      where not under_way
        and not (is_active and (
          schedule_type = 'once'
          or due_at is next_run_at
          or (due_at is null and from_end <= retry_count)
        ))
      group by scheduled_message_id, run_no, occurrence_no
      having sum(status = 'sent') = 0`,
    input,
  );
}

/** Name, search and paging, shared by both lists. `source` must be scoped by user. */
function sentPage(
  userId: string,
  source: SQL,
  { q, cursor, limit = 50 }: SentPageInput,
): SentPage {
  // With no contact at the time, the snapshot is just the bare number.
  const name = sql`coalesce(
    nullif(trim(c.display_name), ''),
    nullif(e.recipient_name_snapshot, replace(e.recipient_jid, '@s.whatsapp.net', ''))
  )`;
  const where: SQL[] = [];
  const text = q?.trim();
  if (text) {
    const digits = phoneDigits(text);
    where.push(
      or(
        contains(name, text),
        contains(sql`e.message_text_snapshot`, text),
        digits ? contains(sql`e.recipient_jid`, digits) : undefined,
      )!,
    );
  }
  if (cursor) where.push(sql`(e.sent_at, e.id) < (${cursor.sentAt}, ${cursor.id})`);

  const rows = db.all<SentRow>(sql`
    select e.id, e.scheduled_message_id as "scheduledMessageId", ${userId} as "userId",
           e.recipient_jid as "recipientJid",
           e.message_text_snapshot as "messageTextSnapshot",
           e.status, e.error, e.sent_at as "sentAt", e.attempts,
           e.wa_message_id as "waMessageId", e.delivery_status as "deliveryStatus",
           e.delivery_at as "deliveryAt",
           ${name} as "recipientName", e.in_doubt as "inDoubt"
    from (${source}) e
    left join ${contacts} c on c.user_id = ${userId} and c.jid = e.recipient_jid
    ${where.length > 0 ? sql`where ${and(...where)}` : sql``}
    order by e.sent_at desc, e.id desc
    limit ${limit + 1}`);

  return {
    items: rows.slice(0, limit).map((r) => ({
      ...r,
      inDoubt: Boolean(r.inDoubt),
      sentAt: new Date(r.sentAt),
      deliveryAt: r.deliveryAt === null ? null : new Date(r.deliveryAt),
    })),
    hasMore: rows.length > limit,
  };
}
