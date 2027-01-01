/**
 * Small helpers behind the compose form: lib/when.ts, lib/phone.ts, lib/id.ts.
 *
 *   docker compose exec frontend npx tsx scripts/test-when-phone-id.ts
 */
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { newId } from '../src/lib/id';
import { chatUrl, guessE164, jidToPhone, nameOf } from '../src/lib/phone';
import { defaultSendTime, quickTimes } from '../src/lib/when';
import { check, finish } from './check';

const JAKARTA = 'Asia/Jakarta';

/** The quick times on offer at a moment, as "label = date and time there". */
function offered(iso: string, zone = JAKARTA): string[] {
  const now = DateTime.fromISO(iso, { zone }).toMillis();
  return quickTimes(now, zone).map(
    (q) => `${q.label} = ${DateTime.fromMillis(q.ms, { zone }).toFormat('ccc d HH:mm')}`,
  );
}

await check('quick times on an ordinary Wednesday', () => {
  assert.deepEqual(offered('2026-12-30T10:00:40'), [
    'In 5 minutes = Wed 30 10:05',
    'In 1 hour = Wed 30 11:00',
    'Tonight 19:00 = Wed 30 19:00',
    'Tomorrow 09:00 = Thu 31 09:00',
    'Monday 09:00 = Mon 4 09:00',
  ]);
});

await check('on a Sunday, Monday is not offered twice', () => {
  assert.deepEqual(offered('2027-01-03T12:00').slice(2), [
    'Tonight 19:00 = Sun 3 19:00',
    'Tomorrow 09:00 = Mon 4 09:00',
  ]);
});

await check('on a Monday, the next one is a week away and says so', () => {
  assert.equal(offered('2027-01-04T12:00').at(-1), 'Next Monday 09:00 = Mon 11 09:00');
});

await check('from 19:00 on, tonight is gone', () => {
  assert.ok(offered('2026-12-30T18:59').some((t) => t.startsWith('Tonight')));
  for (const late of ['2026-12-30T19:00', '2026-12-30T23:58']) {
    assert.ok(!offered(late).some((t) => t.startsWith('Tonight')), late);
  }
});

await check('in the small hours, 09:00 today is offered as well', () => {
  assert.deepEqual(offered('2026-12-30T01:00').slice(2, 5), [
    'Today 09:00 = Wed 30 09:00',
    'Tonight 19:00 = Wed 30 19:00',
    'Tomorrow 09:00 = Thu 31 09:00',
  ]);
});

await check('all of it follows the zone of the user, not of the phone', () => {
  const now = DateTime.fromISO('2026-12-30T10:00', { zone: JAKARTA }).toMillis();
  const zone = 'America/New_York';
  // There it is still Tuesday, 22:00.
  const tomorrow = quickTimes(now, zone).find((q) => q.label === 'Tomorrow 09:00')!;
  assert.equal(DateTime.fromMillis(tomorrow.ms, { zone }).toISO(), '2026-12-30T09:00:00.000-05:00');
  assert.equal(defaultSendTime(now, zone), tomorrow.ms);
  // The clocks go forward in this night, so it is not 24 hours later.
  assert.ok(offered('2027-03-13T12:00', zone).includes('Tomorrow 09:00 = Sun 14 09:00'));
});

await check('every quick time is in the future', () => {
  const start = DateTime.fromISO('2026-12-27T00:00', { zone: JAKARTA }).toMillis();
  for (let ms = start; ms < start + 8 * 86_400_000; ms += 13 * 60_000) {
    for (const q of quickTimes(ms, JAKARTA)) assert.ok(q.ms > ms, `${q.label} at ${ms}`);
  }
});

await check('phone numbers, as people type them', () => {
  const typed: Array<[string, string | null]> = [
    ['0812-3456-7890', '+6281234567890'],
    ['62812 3456 7890', '+6281234567890'],
    ['+62 0812 3456 7890', '+6281234567890'],
    ['812 3456 7890', '+6281234567890'],
    ['+1 (415) 555-2671', '+14155552671'],
    ['+65 9123 4567', '+6591234567'],
    ['0062 812 3456 7890', '+6281234567890'],
    ['00 65 9123 4567', '+6591234567'],
    ['0812', null],
    ['+1234567890123456', null],
    ['budi', null],
    ['budi 0812345678', null],
    ['', null],
  ];
  for (const [text, number] of typed) assert.equal(guessE164(text), number, text);
  assert.equal(jidToPhone('628123@s.whatsapp.net'), '+628123');
});

await check('someone without a name goes by their number, written one way', () => {
  const jid = '628123@s.whatsapp.net';
  for (const name of ['', '  ', '628123', '+628123']) assert.equal(nameOf(name, jid), '+628123');
  assert.equal(nameOf('Ibu', jid), 'Ibu');
  assert.equal(chatUrl(jid), 'https://wa.me/628123');
});

// The server only takes a real UUID, and one it has seen before means "again".
await check('ids are UUIDs and differ, with and without crypto.randomUUID', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  for (const have of [true, false]) {
    if (!have) Object.defineProperty(crypto, 'randomUUID', { value: undefined });
    const ids = Array.from({ length: 500 }, newId);
    for (const id of ids) assert.match(id, uuid);
    assert.equal(new Set(ids).size, ids.length);
  }
});

finish();
