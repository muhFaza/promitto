import { ApiError } from '../api/client';

/** What to tell the user. Every failed request already comes with words for it. */
export function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : 'That didn’t work. Try again in a moment.';
}
