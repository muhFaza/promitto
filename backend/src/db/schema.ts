import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['user', 'superuser'] })
    .notNull()
    .default('user'),
  timezone: text('timezone').notNull(),
  disabledAt: integer('disabled_at', { mode: 'timestamp_ms' }),
  mustChangePassword: integer('must_change_password', { mode: 'boolean' })
    .notNull()
    .default(false),
  // 60 here is the DDL default and is deliberately stale: the product default
  // is DEFAULT_RETENTION_DAYS (180) in modules/privacy/retention.ts, which
  // createUser passes explicitly. Do not "fix" this to 180 — SQLite has no
  // ALTER COLUMN, so drizzle-kit would rebuild `users` (create/copy/DROP/rename)
  // with five cascading children and no recovery path, to change a value that
  // the one insert site never reads.
  retentionDays: integer('retention_days').notNull().default(60),
  contactSyncEnabled: integer('contact_sync_enabled', { mode: 'boolean' })
    .notNull()
    .default(true),
  createdAt: integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    userAgent: text('user_agent'),
    ip: text('ip'),
  },
  (t) => ({
    userIdIdx: index('sessions_user_id_idx').on(t.userId),
  }),
);

// Single-use invite links, the only way a password ever gets set on a new or
// admin-reset account. The PK is a SHA-256 of the raw token and the raw token is
// NEVER stored: a session cookie is already access, but an invite row is the
// power to SET a password, and this DB has no backups while heap snapshots dump
// process memory straight onto the bind mount. A leaked promitto.db must not
// hand over every pending account. SHA-256 rather than Argon2 because the token
// already carries 256 bits of entropy — there is nothing to brute-force, and
// Argon2 cannot be indexed.
export const invites = sqliteTable('invites', {
  tokenHash: text('token_hash').primaryKey(),
  // UNIQUE: one live invite per user, so reissuing replaces rather than
  // accumulating usable links.
  userId: text('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const waConnections = sqliteTable('wa_connections', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  jid: text('jid'),
  status: text('status', {
    enum: [
      'disconnected',
      'connecting',
      'qr_pending',
      'connected',
      'logged_out',
      'failed',
    ],
  })
    .notNull()
    .default('disconnected'),
  lastConnectedAt: integer('last_connected_at', { mode: 'timestamp_ms' }),
  lastError: text('last_error'),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const contacts = sqliteTable(
  'contacts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    jid: text('jid').notNull(),
    displayName: text('display_name').notNull(),
    phone: text('phone').notNull(),
    source: text('source', { enum: ['synced', 'manual'] }).notNull(),
    verifiedOnWhatsapp: integer('verified_on_whatsapp', { mode: 'boolean' }),
    lastInteractionAt: integer('last_interaction_at', { mode: 'timestamp_ms' }),
    // Read-only mirror of WhatsApp's own chat pin. Written only from WA chat
    // events; nothing in this app ever sets it on a user's behalf.
    waPinnedAt: integer('wa_pinned_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (t) => ({
    userJidUnique: uniqueIndex('contacts_user_jid_unique').on(t.userId, t.jid),
    userSearchIdx: index('contacts_user_search_idx').on(t.userId, t.displayName),
    userRecentIdx: index('contacts_user_recent_idx').on(
      t.userId,
      t.lastInteractionAt,
    ),
  }),
);

export const scheduledMessages = sqliteTable(
  'scheduled_messages',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    recipientJid: text('recipient_jid').notNull(),
    recipientNameSnapshot: text('recipient_name_snapshot').notNull(),
    messageText: text('message_text').notNull(),
    scheduleType: text('schedule_type', { enum: ['once', 'recurring'] }).notNull(),
    cronExpression: text('cron_expression'),
    timezone: text('timezone').notNull(),
    nextRunAt: integer('next_run_at', { mode: 'timestamp_ms' }).notNull(),
    lastRunAt: integer('last_run_at', { mode: 'timestamp_ms' }),
    lastStatus: text('last_status', { enum: ['sent', 'failed'] }),
    lastError: text('last_error'),
    retryCount: integer('retry_count').notNull().default(0),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    pickedAt: integer('picked_at', { mode: 'timestamp_ms' }),
    // The WhatsApp message id of the latest try at the occurrence that is due, to
    // find the row when WhatsApp answers. Null when there was no try, or when the
    // message has changed since. Never read to send: messageIdFor() works it out.
    waMessageId: text('wa_message_id'),
    // When a send that failed is tried again. next_run_at keeps the time the
    // message was due, which is what the 6h limit and the message id go by.
    retryAt: integer('retry_at', { mode: 'timestamp_ms' }),
    // When the user last edited, cancelled or restarted it. What was sent before
    // that is not repeated any more.
    changedAt: integer('changed_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (t) => ({
    dueIdx: index('scheduled_messages_due_idx').on(t.isActive, t.nextRunAt),
    userIdx: index('scheduled_messages_user_idx').on(t.userId),
  }),
);

export const sentMessages = sqliteTable(
  'sent_messages',
  {
    id: text('id').primaryKey(),
    scheduledMessageId: text('scheduled_message_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    recipientJid: text('recipient_jid').notNull(),
    messageTextSnapshot: text('message_text_snapshot').notNull(),
    status: text('status', { enum: ['sent', 'failed'] }).notNull(),
    error: text('error'),
    sentAt: integer('sent_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    // When it was due. sent_at is when this try began.
    dueAt: integer('due_at', { mode: 'timestamp_ms' }),
    // What WhatsApp said afterwards. All null on rows from before this existed,
    // and until an answer arrives, so null means "not confirmed", never "failed".
    waMessageId: text('wa_message_id'),
    deliveryStatus: text('delivery_status', {
      enum: ['accepted', 'delivered', 'rejected'],
    }),
    deliveryAt: integer('delivery_at', { mode: 'timestamp_ms' }),
    // How often it was sent again because its connection closed before WhatsApp
    // answered, and when last.
    repeats: integer('repeats'),
    repeatedAt: integer('repeated_at', { mode: 'timestamp_ms' }),
  },
  (t) => ({
    userSentIdx: index('sent_messages_user_idx').on(t.userId, t.sentAt),
    scheduledIdx: index('sent_messages_scheduled_idx').on(t.scheduledMessageId),
    waMessageIdx: index('sent_messages_wa_message_idx').on(t.userId, t.waMessageId),
  }),
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type WaConnection = typeof waConnections.$inferSelect;
export type WaStatus = WaConnection['status'];
export type Contact = typeof contacts.$inferSelect;
export type ContactSource = Contact['source'];
export type ScheduledMessage = typeof scheduledMessages.$inferSelect;
export type NewScheduledMessage = typeof scheduledMessages.$inferInsert;
export type SentMessage = typeof sentMessages.$inferSelect;
export type NewSentMessage = typeof sentMessages.$inferInsert;
export type ScheduleType = ScheduledMessage['scheduleType'];
export type SendStatus = SentMessage['status'];
export type Invite = typeof invites.$inferSelect;
export type NewInvite = typeof invites.$inferInsert;
