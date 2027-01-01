import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * A body express.json() could not read. Its error object carries the raw body,
 * which on these routes can be a password or a phone number, so it is answered
 * here and never logged.
 */
function unreadableBody(err: unknown): AppError | null {
  if (!(err instanceof Error) || !('type' in err) || !('status' in err)) return null;
  const { type, status } = err;
  if (typeof type !== 'string' || typeof status !== 'number') return null;
  if (status < 400 || status >= 500) return null;
  return type === 'entity.too.large'
    ? new AppError('too_large', 413, 'That’s too long. Make it shorter and try again.')
    : new AppError('bad_request', status, 'Something went wrong. Reload the page and try again.');
}

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof AppError) {
    if (err.status >= 500) logger.error({ err }, 'AppError (5xx)');
    res.status(err.status).json(err.toJSON());
    return;
  }

  if (err instanceof ZodError) {
    const appErr = new AppError(
      'validation_error',
      400,
      'Something isn’t filled in correctly. Check it and try again.',
      err.flatten(),
    );
    res.status(400).json(appErr.toJSON());
    return;
  }

  const unreadable = unreadableBody(err);
  if (unreadable) {
    res.status(unreadable.status).json(unreadable.toJSON());
    return;
  }

  logger.error({ err }, 'Unhandled error');
  const fallback = errors.internal();
  res.status(500).json(fallback.toJSON());
}
