import type { WaStatus } from '../api/wa';

/*
 * What the WhatsApp connection is doing, in words. `linked` is whether this account
 * has a number. Without one nothing gets better by itself, and with one it usually
 * does, so the two must never sound alike.
 */

/** Next to the dot in the header. */
export function shortStatus(status: WaStatus, linked: boolean): string {
  if (status === 'connected') return 'WhatsApp connected';
  if (status === 'qr_pending') return 'Linking WhatsApp';
  if (!linked && status !== 'connecting') return 'WhatsApp not linked';
  return status === 'connecting' ? 'WhatsApp connecting' : 'WhatsApp not connected';
}

export type HomeNotice = { title: string; text: string; action: string };

const LATE = 'A message that is more than 6 hours late is not sent.';

/** On the home screen, above the form. Null when there is nothing to do or know. */
export function homeNotice(status: WaStatus, linked: boolean): HomeNotice | null {
  if (status === 'connected') return null;
  if (status === 'qr_pending' || (status === 'connecting' && !linked)) {
    return {
      title: 'WhatsApp is not linked yet.',
      text: 'Finish linking it. Until then, no messages are sent.',
      action: 'Finish linking',
    };
  }
  if (!linked) {
    return status === 'logged_out'
      ? {
          title: 'WhatsApp is not linked any more.',
          text: `Link it again, or your messages are not sent. ${LATE}`,
          action: 'Link WhatsApp',
        }
      : {
          title: 'WhatsApp is not linked yet.',
          text: 'You can write and schedule messages now. They are only sent after you link WhatsApp.',
          action: 'Link WhatsApp',
        };
  }
  if (status === 'connecting' || status === 'failed') {
    return {
      title: status === 'failed' ? 'WhatsApp is not connected.' : 'WhatsApp is connecting.',
      text: `Promitto tries again by itself. Your messages wait and are sent when it is connected. ${LATE}`,
      action: 'See details',
    };
  }
  return {
    title: 'WhatsApp is disconnected.',
    text: `It stays off until you connect it again. ${LATE}`,
    action: 'Connect WhatsApp',
  };
}

/**
 * The server's last error. Its own are sentences for the user. The rest comes from
 * the connection ("WebSocket Error (connect ECONNREFUSED…)") and is only kept for
 * who wants the details.
 */
export function describeWaError(
  error: string,
  status: WaStatus,
): { text: string; technical: string | null } {
  if (error === 'Logged out from phone') {
    return { text: 'WhatsApp ended the link with Promitto. Link your number again.', technical: null };
  }
  if (error.startsWith('Session was replaced')) {
    return {
      text: 'This WhatsApp link was used in another place, so Promitto stopped. Press Connect to use it here again.',
      technical: null,
    };
  }
  if (error.startsWith('WhatsApp reported a conflict')) {
    return {
      text: 'WhatsApp stopped the connection. Promitto tries again in 15 minutes. You can also press Connect.',
      technical: null,
    };
  }
  const own = /^[A-Z][^()]*\.$/.test(error) && !error.startsWith('Reconnect failed');
  if (own) return { text: error, technical: null };
  return {
    text:
      status === 'connecting' || status === 'failed'
        ? 'Promitto can’t reach WhatsApp right now. It tries again by itself.'
        : 'The connection to WhatsApp stopped.',
    technical: error,
  };
}
