import type { UserPublic } from '../lib/types';
import { apiRequest, keepToken, readCsrfCookie } from './client';

export function login(email: string, password: string) {
  return apiRequest<UserPublic>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
}

export function logout() {
  return apiRequest<void>('/api/auth/logout', { method: 'POST' });
}

/**
 * Who is signed in. Ties this tab to that session: the token was the same before
 * and after, so it is the one of the user in the answer. The first time there is
 * no token yet, and the answer brings it.
 */
export async function me(): Promise<UserPublic> {
  for (let tries = 1; ; tries += 1) {
    const before = readCsrfCookie();
    const user = await apiRequest<UserPublic>('/api/auth/me');
    const token = readCsrfCookie();
    // Without cookies to read there is nothing to compare. Writes fail then anyway.
    if ((token !== null && token === before) || tries === 3) {
      keepToken(token);
      return user;
    }
  }
}
