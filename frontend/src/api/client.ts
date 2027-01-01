import { noAnswerMessage, timeLimit, type NoAnswer } from '../lib/request-rules';

/**
 * Every failure of apiRequest. `status` is 0 when nothing answered (`code` is
 * then `network` or `timeout`), and 503 `unavailable` when something other than
 * Promitto did.
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
};

const CSRF_COOKIE_NAME = 'promitto_csrf';
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** It belongs to one session, so it also tells whose cookies the browser has now. */
export function readCsrfCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const prefix = `${CSRF_COOKIE_NAME}=`;
  for (const raw of document.cookie.split(';')) {
    const c = raw.trim();
    if (c.startsWith(prefix)) return decodeURIComponent(c.slice(prefix.length));
  }
  return null;
}

// Set by the auth store. A callback, because that store imports this module.
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

// Cookies are shared: someone else can sign in in another tab while this one still
// shows the first user. So every tab holds on to the token of the session it was
// opened with. The server refuses a write with any other, which means that nothing
// done here can end up in an account that isn't the one on screen.
let myToken: string | null = null;
let checkSession: (() => Promise<void>) | null = null;

export function keepToken(token: string | null): void {
  myToken = token;
}

/** Another tab signed in, as someone else or as the same person again. */
export function sessionChanged(): boolean {
  const now = readCsrfCookie();
  return myToken !== null && now !== null && now !== myToken;
}

/** `check` settles who it is now, and signs this tab out if that is someone else. */
export function setSessionCheck(check: () => Promise<void>): void {
  checkSession = check;
}

// Counts sign-outs, to tell which of them a request was started before.
let session = 0;

/**
 * At sign-out: answers still on their way are never delivered. They belong to
 * someone who has left, and would otherwise fill a store or raise a toast in
 * front of the next person. The server still gets the requests.
 */
export function forgetPending(): void {
  session += 1;
}

export async function apiRequest<T = unknown>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const mine = session;
  // These are about the session itself; the auth store sorts them out.
  const wanted = () => mine === session || path.startsWith('/api/auth/');
  // These start a session, or ask about it.
  const own = /^\/api\/(auth\/(login|me)$|invite\/)/.test(path);
  try {
    if (!own && sessionChanged()) {
      await checkSession?.();
      // It was someone else. Not even a sign-out may go: it would be theirs.
      if (mine !== session) return await new Promise<never>(() => {});
    }
    const answer = await send<T>(path, options);
    if (!own && sessionChanged()) {
      // What was read with someone else's cookies isn't for this screen. A write
      // that was accepted can only have been ours.
      const check = checkSession?.();
      if (SAFE_METHODS.has(options.method ?? 'GET')) await check;
      else void check?.catch(() => {});
    }
    if (wanted()) return answer;
  } catch (err) {
    if (wanted()) throw err;
  }
  return new Promise<never>(() => {});
}

async function send<T>(
  path: string,
  { method = 'GET', body, headers = {} }: RequestOptions,
): Promise<T> {
  const url = path.startsWith('/') ? path : `/${path}`;

  const csrfHeader: Record<string, string> = {};
  if (!SAFE_METHODS.has(method)) {
    const token = myToken ?? readCsrfCookie();
    if (token) csrfHeader['X-CSRF-Token'] = token;
  }

  const route = path.split('?')[0]!;
  const json = body !== undefined ? JSON.stringify(body) : undefined;
  const noAnswer = (why: NoAnswer) =>
    new ApiError(
      why === 'unavailable' ? 503 : 0,
      why,
      noAnswerMessage(why, method, route, navigator.onLine),
    );

  // Without a limit, a request on a dead connection can stay pending for good,
  // and so does the button that is waiting for it.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeLimit(method, route));
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      credentials: 'include',
      headers: {
        ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...csrfHeader,
        ...headers,
      },
      body: json,
      signal: abort.signal,
    });
    text = await res.text();
  } catch {
    throw noAnswer(abort.signal.aborted ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 204) return undefined as T;

  // Promitto only answers in JSON. Anything else came from the proxy in front of
  // it, which answers 404 or 502 in plain text while a deploy restarts it.
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw noAnswer('unavailable');
  }
  if (res.ok) return answer as T;

  const error = (answer as { error?: { code?: string; message?: string; details?: unknown } } | null)
    ?.error;
  // Sign-in and the session check itself handle their own 401s.
  if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
  throw new ApiError(
    res.status,
    error?.code ?? 'unknown_error',
    error?.message ?? `Request failed (${res.status})`,
    error?.details,
  );
}
