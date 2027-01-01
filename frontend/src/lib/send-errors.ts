import type { SentMessage } from './types';

// Codes the backend stores in place of a sentence.
const CAUSES: Record<string, string> = {
  wa_not_connected: 'WhatsApp was not connected.',
  missed_window: 'It was more than 6 hours late.',
  send_timeout: 'WhatsApp didn’t answer in time.',
  connection_lost: 'The connection stopped while it was being sent.',
  interrupted: 'Promitto restarted while it was being sent.',
  unconfirmed: 'WhatsApp never confirmed it.',
  no_recipient: 'WhatsApp doesn’t know this number.',
  wa_rejected: 'WhatsApp refused it.',
};

/** Why it failed, in one sentence. */
export function causeOf(error: string | null): string {
  if (!error) return 'There was no reason given.';
  return CAUSES[error] ?? 'WhatsApp gave an error.';
}

/** An error in WhatsApp's own words, for who wants to know. Null for our codes. */
export function rawError(error: string | null): string | null {
  return error && !(error in CAUSES) ? error : null;
}

/** What to say about a failed send, on the home screen and in Failed. */
export function describeFailure(f: Pick<SentMessage, 'recipientName' | 'error' | 'mayHaveSent'>): {
  title: string;
  short: string;
  cause: string;
  /** Only when it may have arrived. Then the chat comes before sending it again. */
  advice: string | null;
} {
  const cause = causeOf(f.error);
  return f.mayHaveSent
    ? {
        title: `We don’t know if your message to ${f.recipientName} was sent.`,
        short: 'Maybe sent.',
        cause,
        advice:
          'Look in the chat first. Send it again only if it isn’t there. Otherwise they get it twice.',
      }
    : {
        title: `Your message to ${f.recipientName} was not sent.`,
        short: 'Not sent.',
        cause,
        advice: null,
      };
}

export const CONFIRMED_SINCE =
  'WhatsApp has now confirmed this message. It was sent, so you don’t need to send it again.';
