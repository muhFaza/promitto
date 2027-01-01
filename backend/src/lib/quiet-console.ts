import { logger } from './logger.js';

/**
 * Keep dependencies from writing objects to stdout, which in production is the
 * container log. The libsignal that Baileys used up to 7.0 called
 * `console.info('Closing session:', session)` with the whole Signal session, private
 * keys included, every time one changed. Anyone who could read a log line could then
 * read that chat's messages. The one in 7.3 prints nothing, but any update of any
 * package can bring such a line back, and nobody would notice.
 *
 * Only the leading text is kept, never the values after it. Our own code logs
 * through `logger`, so nothing of ours passes here.
 */
export function quietConsole(): void {
  for (const level of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir'] as const) {
    const to = level === 'error' || level === 'warn' ? 'warn' : 'debug';
    console[level] = (first?: unknown) => {
      logger[to]({ console: level }, typeof first === 'string' ? first : 'console output dropped');
    };
  }
}
