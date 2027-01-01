import { Router } from 'express';
import { z } from 'zod';
import type { ScheduledMessage } from '../../db/schema.js';
import { previewNextRuns, validateCron } from '../../lib/cron.js';
import { AppError, errors } from '../../lib/errors.js';
import { isUserJid, phoneFromJid } from '../../lib/jid.js';
import {
  serializeScheduled,
  serializeSent,
} from '../../lib/scheduled-message.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCsrf } from '../../middleware/csrf.js';
import { requirePasswordRotated } from '../../middleware/password-gate.js';
import * as contactsService from '../contacts/service.js';
import * as history from './history.js';
import * as service from './service.js';
import * as stopped from './stopped.js';

export const schedulerRouter: Router = Router();
schedulerRouter.use(requireAuth, requirePasswordRotated, requireCsrf);

const CreateBody = z
  .object({
    id: z.string().uuid().optional(),
    recipientJid: z.string().min(1).max(256),
    messageText: z.string().min(1).max(4000),
    scheduleType: z.enum(['once', 'recurring']),
    nextRunAt: z.number().int().positive().optional(),
    cronExpression: z.string().min(1).max(200).optional(),
    timezone: z.string().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.scheduleType === 'once' && data.nextRunAt === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['nextRunAt'],
        message: 'nextRunAt required for once schedules',
      });
    }
    if (data.scheduleType === 'recurring' && !data.cronExpression) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cronExpression'],
        message: 'cronExpression required for recurring schedules',
      });
    }
  });

/** Switched off by the user, unlike a one-off that is simply over. */
const isCancelled = (row: ScheduledMessage) =>
  !row.isActive && (row.scheduleType === 'recurring' || row.lastRunAt === null);

schedulerRouter.post('/', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const body = CreateBody.parse(req.body);

    if (!isUserJid(body.recipientJid)) {
      throw errors.badRequest('recipientJid must be a user JID (no groups)');
    }

    // A repeat of a request whose answer got lost. Before the checks below: by
    // now its time may have passed, and "must be in the future" would tell the
    // user it was never scheduled.
    // One that has gone out comes back as it is, and says so itself.
    const existing = body.id ? service.findById(req.user.id, body.id) : null;
    if (existing) {
      if (isCancelled(existing)) {
        throw errors.conflict('This message was cancelled. Schedule it again to send it.');
      }
      res.status(201).json(serializeScheduled(existing));
      return;
    }

    const timezone = body.timezone ?? req.user.timezone;

    // Snapshot contact display name if we can find one.
    const contact = contactsService.findByJid(req.user.id, body.recipientJid);
    const recipientNameSnapshot =
      contact?.displayName.trim() || phoneFromJid(body.recipientJid) || body.recipientJid;

    let nextRunAt: Date;
    let cronExpression: string | null = null;

    if (body.scheduleType === 'once') {
      nextRunAt = new Date(body.nextRunAt!);
      if (nextRunAt.getTime() <= Date.now()) {
        throw errors.badRequest('That time has already passed. Pick a later one.');
      }
    } else {
      cronExpression = body.cronExpression!;
      const v = validateCron(cronExpression, timezone);
      if (!v.valid) {
        throw errors.badRequest(`This repeat doesn’t work: ${v.error}`);
      }
      nextRunAt = v.nextRunAt;
    }

    const created = service.create({
      id: body.id,
      userId: req.user.id,
      recipientJid: body.recipientJid,
      recipientNameSnapshot,
      messageText: body.messageText,
      scheduleType: body.scheduleType,
      cronExpression,
      timezone,
      nextRunAt,
    });

    if (!created) throw errors.badRequest('Something went wrong. Press Schedule again.');
    res.status(201).json(serializeScheduled(created));
  } catch (err) {
    next(err);
  }
});

const ListQuery = z.object({
  status: z.enum(['upcoming', 'recurring', 'history', 'failed']).default('upcoming'),
  // Applies to history and failed only.
  // Short, because every message this user ever sent is searched for it.
  q: z.string().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  // `<time>_<id>` of the last item of the previous page: when it was sent, or when
  // it is due.
  cursor: z
    .string()
    .regex(/^\d{1,15}_[\w-]{1,64}$/)
    .transform((c) => {
      const cut = c.indexOf('_');
      return { at: Number(c.slice(0, cut)), id: c.slice(cut + 1) };
    })
    .optional(),
});

schedulerRouter.get('/', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { status, q, limit, cursor } = ListQuery.parse(req.query);
    const nextCursor = (hasMore: boolean, last?: { id: string }, at?: Date) =>
      hasMore && last && at ? `${at.getTime()}_${last.id}` : null;
    const userId = req.user.id;
    const counts = service.countActive(userId);

    if (status === 'upcoming' || status === 'recurring') {
      const { items, hasMore } = service.listActive(
        userId,
        status === 'upcoming' ? 'once' : 'recurring',
        { limit, cursor: cursor && { nextRunAt: cursor.at, id: cursor.id } },
      );
      const last = items.at(-1);
      res.json({
        items: items.map(serializeScheduled),
        kind: 'scheduled',
        hasMore,
        nextCursor: nextCursor(hasMore, last, last?.nextRunAt),
        counts,
        // Cancelled repeating messages, which can still be resumed or deleted.
        // All of them come with the first page.
        ...(status === 'recurring' && !cursor && {
          stopped: stopped.listStopped(userId).map(serializeScheduled),
        }),
      });
      return;
    }

    const page = { q, limit, cursor: cursor && { sentAt: cursor.at, id: cursor.id } };
    const { items, hasMore } =
      status === 'history'
        ? history.listHistory(userId, page)
        : history.listFailed(userId, page);
    const last = items.at(-1);
    res.json({
      items: items.map(serializeSent),
      kind: 'sent',
      hasMore,
      nextCursor: nextCursor(hasMore, last, last?.sentAt),
      counts,
    });
  } catch (err) {
    next(err);
  }
});

// Whatever became of it: a phone that lost the answer to a create asks this
// before it schedules anything else.
schedulerRouter.get('/:id', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const row = service.findById(req.user.id, req.params.id);
    if (!row) throw errors.notFound('scheduled message');
    res.json(serializeScheduled(row));
  } catch (err) {
    next(err);
  }
});

const PreviewBody = z.object({
  cronExpression: z.string().min(1).max(200),
  timezone: z.string().min(1).max(128),
  count: z.number().int().min(1).max(20).default(5),
});

schedulerRouter.post('/preview', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const body = PreviewBody.parse(req.body);
    const v = validateCron(body.cronExpression, body.timezone);
    if (!v.valid) throw errors.badRequest(`This repeat doesn’t work: ${v.error}`);
    const runs = previewNextRuns(body.cronExpression, body.timezone, body.count);
    res.json({ runs: runs.map((d) => d.getTime()) });
  } catch (err) {
    next(err);
  }
});

const UpdateBody = z
  .object({
    messageText: z.string().min(1).max(4000).optional(),
    nextRunAt: z.number().int().positive().optional(),
    cronExpression: z.string().min(1).max(200).optional(),
    timezone: z.string().min(1).max(128).optional(),
    // What the changed fields were when the user opened the message. If one is
    // different by now, it was changed on another device and nothing is saved.
    was: z
      .object({
        messageText: z.string(),
        nextRunAt: z.number(),
        cronExpression: z.string().nullable(),
      })
      .partial()
      .optional(),
  })
  .refine(({ was: _was, ...fields }) => Object.keys(fields).length > 0, {
    message: 'no fields to update',
  });

schedulerRouter.patch('/:id', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const existing = service.findById(req.user.id, req.params.id);
    if (!existing) throw errors.notFound('scheduled message');
    if (!existing.isActive) {
      throw errors.badRequest(
        isCancelled(existing)
          ? 'This message was cancelled, so it can’t be changed.'
          : existing.lastStatus === 'sent'
            ? 'This message was already sent, so it can’t be changed.'
            : 'This message has failed. You can find it under Failed.',
      );
    }
    const body = UpdateBody.parse(req.body);
    const { messageText: text, nextRunAt: at, cronExpression: repeat } = body.was ?? {};
    if (
      (text !== undefined && text !== existing.messageText) ||
      (at !== undefined && at !== existing.nextRunAt.getTime()) ||
      (repeat !== undefined && repeat !== existing.cronExpression)
    ) {
      throw new AppError('changed_elsewhere', 409, 'This message was changed on another device.');
    }

    const tz = body.timezone ?? existing.timezone;
    let nextRunAt: Date | undefined;
    let cronExpression: string | undefined | null = undefined;

    if (existing.scheduleType === 'once') {
      if (body.nextRunAt !== undefined) {
        nextRunAt = new Date(body.nextRunAt);
        const moved = nextRunAt.getTime() !== existing.nextRunAt.getTime();
        if (moved && nextRunAt.getTime() <= Date.now()) {
          throw errors.badRequest('That time has already passed. Pick a later one.');
        }
      }
      if (body.cronExpression !== undefined) {
        throw errors.badRequest('Once schedules do not use a cron expression');
      }
    } else {
      // recurring
      if (body.nextRunAt !== undefined) {
        throw errors.badRequest('Recurring schedules derive nextRunAt from cron');
      }
      const cron = body.cronExpression ?? existing.cronExpression;
      if (!cron) throw errors.badRequest('cronExpression required');
      const v = validateCron(cron, tz);
      if (!v.valid) throw errors.badRequest(`This repeat doesn’t work: ${v.error}`);
      // Only a new schedule moves the next run. A row that is already due (held
      // while WhatsApp is offline, or between retries) would otherwise lose that
      // send when someone just fixes a typo.
      if (cron !== existing.cronExpression || tz !== existing.timezone) {
        cronExpression = cron;
        nextRunAt = v.nextRunAt;
      }
    }

    const updated = service.updateActive(req.user.id, req.params.id, {
      messageText: body.messageText,
      cronExpression: cronExpression === undefined ? undefined : cronExpression,
      timezone: body.timezone,
      nextRunAt,
    });
    if (!updated) throw errors.notFound('scheduled message');
    res.json({ ...serializeScheduled(updated.row), mayHaveSent: updated.mayHaveSent });
  } catch (err) {
    next(err);
  }
});

// Cancels. Deleting for good is DELETE /stopped/:id.
schedulerRouter.delete('/:id', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    res.json(stopped.cancel(req.user.id, req.params.id));
  } catch (err) {
    next(err);
  }
});

schedulerRouter.post('/:id/undo-cancel', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    res.json(serializeScheduled(stopped.undoCancel(req.user.id, req.params.id)));
  } catch (err) {
    next(err);
  }
});

schedulerRouter.post('/stopped/:id/resume', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    res.json(serializeScheduled(stopped.resume(req.user.id, req.params.id)));
  } catch (err) {
    next(err);
  }
});

schedulerRouter.delete('/stopped/:id', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    stopped.deleteStopped(req.user.id, req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
