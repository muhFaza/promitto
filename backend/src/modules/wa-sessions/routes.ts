import { Router } from 'express';
import { z } from 'zod';
import { errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { normalizeToE164 } from '../../lib/phone.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCsrf } from '../../middleware/csrf.js';
import { requirePasswordRotated } from '../../middleware/password-gate.js';
import { getSessionWithUser } from '../auth/service.js';
import { sessionManager } from './manager.js';
import type { SessionEvent } from './types.js';

export const waRouter: Router = Router();
waRouter.use(requireAuth, requirePasswordRotated, requireCsrf);
// Most answers can carry a code that links a WhatsApp number to this account.
waRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

waRouter.post('/connect', async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    await sessionManager.connect(req.user.id);
    res.json(sessionManager.getSnapshot(req.user.id));
  } catch (err) {
    next(err);
  }
});

const LinkCodeBody = z.object({ phone: z.string().max(40) });

// Link a number with a code typed into WhatsApp on the phone. The answer carries
// that code, so nothing on this path may log the body.
waRouter.post('/link-code', async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const phone = normalizeToE164(LinkCodeBody.parse(req.body).phone);
    if (!phone) {
      throw errors.badRequest("That isn't a complete phone number. Check it and try again.");
    }
    await sessionManager.linkWithCode(req.user.id, phone);
    res.json(sessionManager.getSnapshot(req.user.id));
  } catch (err) {
    next(err);
  }
});

waRouter.post('/disconnect', async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    await sessionManager.disconnect(req.user.id, { logout: false });
    res.json(sessionManager.getSnapshot(req.user.id));
  } catch (err) {
    next(err);
  }
});

waRouter.post('/logout', async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    await sessionManager.disconnect(req.user.id, { logout: true });
    res.json(sessionManager.getSnapshot(req.user.id));
  } catch (err) {
    next(err);
  }
});

waRouter.get('/status', (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    res.json(sessionManager.getSnapshot(req.user.id));
  } catch (err) {
    next(err);
  }
});

waRouter.get('/events', (req, res) => {
  if (!req.user || !req.session) {
    res.status(401).end();
    return;
  }
  const userId = req.user.id;
  const sessionId = req.session.id;

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  let closed = false;
  let unsubscribe = (): void => {};
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };

  // A stream can stay open for days, far longer than the check that let it in.
  // Without this, a signed-out or stolen session kept receiving QR and link
  // codes after its owner had changed the password. Ending it is enough: the
  // page asks again, gets a 401 and goes to sign-in.
  const stillAllowed = (): boolean => {
    try {
      const current = getSessionWithUser(sessionId);
      if (current && !current.user.disabledAt) return true;
    } catch (err) {
      // Runs from timers and WhatsApp events, where a throw would end the whole
      // process. If we can't tell, stop: the page simply opens a new stream.
      logger.warn({ err, userId }, 'could not check the session behind an event stream');
    }
    res.end();
    cleanup();
    return false;
  };

  const write = (ev: SessionEvent): void => {
    if (!closed && stillAllowed()) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  };

  // Before the first write: cleanup() needs it.
  const heartbeat = setInterval(() => {
    if (stillAllowed()) res.write(': ping\n\n');
  }, 30_000);

  const snap = sessionManager.getSnapshot(userId);
  write({ type: 'status', value: snap.status, jid: snap.jid, error: snap.lastError });
  const qr = sessionManager.getLatestQr(userId);
  if (qr) write({ type: 'qr', value: qr });
  // Also when there is none, so a page that was away lets go of an old one.
  write({ type: 'code', value: sessionManager.getLinkCode(userId) });

  unsubscribe = sessionManager.subscribe(userId, write);

  req.on('close', cleanup);
  res.on('close', cleanup);
});
