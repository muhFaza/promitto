/** Showing a code that links WhatsApp, and which phone it is going to be typed on. */

/** For screen readers: `A, B, C, D, 1, 2, 3, 4`. Read as a word, it is no use. */
export function spellCode(code: string): string {
  return [...code].join(', ');
}

/** `2:05` */
export function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** What a screen reader hears of the countdown. Every second would be too much. */
export function timeLeftNotice(seconds: number): string {
  if (seconds > 60) return '';
  return seconds > 20 ? 'This code works for one more minute.' : 'This code is about to run out.';
}

/** `+6281234567890` → `+62 812-3456-7890`. Other countries group in their own ways. */
export function spacedPhone(e164: string): string {
  const id = /^\+62(\d{3})(\d{3,4})(\d{3,5})$/.exec(e164);
  return id ? `+62 ${id[1]}-${id[2]}-${id[3]}` : e164;
}

/**
 * Whether this is a phone, so most likely the one WhatsApp is on. It can't scan a
 * QR code from its own screen.
 */
export function isPhone(userAgent = navigator.userAgent): boolean {
  return /iPhone|iPod|Android.+Mobile/.test(userAgent);
}

export type PhoneKind = 'android' | 'iphone';

export function phoneKind(userAgent = navigator.userAgent): PhoneKind {
  return /iPhone|iPod|iPad|Macintosh/.test(userAgent) ? 'iphone' : 'android';
}
