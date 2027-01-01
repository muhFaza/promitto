const PHONE = /^\+?[\d\s\-().]+$/;

/**
 * What a typed phone number will become, mirroring the server's default of
 * Indonesia (`0812…` and `62812…` are both +62812…). `00` in front is a `+`.
 * The server does the real validation. Null when the text isn't a
 * complete-looking number.
 */
export function guessE164(text: string): string | null {
  const typed = text.trim().replace(/^00/, '+');
  if (!PHONE.test(typed)) return null;
  let digits = typed.replace(/\D/g, '');
  if (!typed.startsWith('+') && !digits.startsWith('62')) {
    digits = `62${digits.replace(/^0/, '')}`;
  }
  // "+62 0812…" is a common way to write it.
  digits = digits.replace(/^620/, '62');
  // An explicit country code can belong to a country with shorter numbers.
  const min = typed.startsWith('+') ? 9 : 10;
  return digits.length >= min && digits.length <= 15 ? `+${digits}` : null;
}

/** Opens the chat in WhatsApp: the app on a phone, the website on a computer. */
export function chatUrl(jid: string): string {
  return `https://wa.me/${jid.replace(/@.*$/, '')}`;
}

/** The name, or the number when there is none. Older rows have it without the +. */
export function nameOf(name: string, jid: string): string {
  const phone = jidToPhone(jid);
  return !name.trim() || name === phone.slice(1) ? phone : name;
}

/** `628123@s.whatsapp.net` → `+628123` */
export function jidToPhone(jid: string): string {
  return `+${jid.replace(/@.*$/, '')}`;
}
