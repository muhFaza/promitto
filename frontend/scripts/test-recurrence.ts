/**
 * lib/recurrence.ts turns the repeat controls into cron and back. A mistake here
 * changes when someone's message goes out, and nothing else would notice.
 *
 *   docker compose exec frontend npx tsx scripts/test-recurrence.ts
 */
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import {
  buildCron,
  defaultRepeat,
  describeCron,
  missingFromRepeat,
  ordinal,
  parseCron,
  repeatFromCron,
  switchKind,
} from '../src/lib/recurrence';
import { check, finish } from './check';

const Z = 'Asia/Jakarta';
const at = (iso: string, zone = Z) => DateTime.fromISO(iso, { zone }).toMillis();
/** Open a stored cron in the controls and save it again without a change. */
const resave = (cron: string) => buildCron(repeatFromCron(cron, Z));

await check('every cron the controls can make survives opening and saving', () => {
  const dates = Array.from({ length: 31 }, (_, i) => String(i + 1));
  const daySets = Array.from({ length: 126 }, (_, i) =>
    [0, 1, 2, 3, 4, 5, 6].filter((d) => ((i + 1) >> d) & 1).join(','),
  ).map((d) => (d === '1,2,3,4,5' ? '1-5' : d));
  for (const time of ['0 0', '5 9', '30 17', '59 23']) {
    const crons = [
      `${time} * * *`,
      `${time} L * *`,
      ...dates.map((d) => `${time} ${d} * *`),
      ...daySets.map((d) => `${time} * * ${d}`),
    ];
    for (const cron of crons) assert.equal(resave(cron), cron);
  }
});

await check('other ways to write the same thing open in the plain controls', () => {
  const same: Array<[string, string]> = [
    ['0 9 * * 7', '0 9 * * 0'],
    ['0 9 * * 0,7', '0 9 * * 0'],
    ['0 9 * * 5-7', '0 9 * * 0,5,6'],
    ['0 9 * * MON-FRI', '0 9 * * 1-5'],
    ['0 9 * * MON,fri', '0 9 * * 1,5'],
    ['0 9 * * 1,2,3,4,5', '0 9 * * 1-5'],
    ['0 9 * * 0-6', '0 9 * * *'],
    ['0 9 * * 1-7', '0 9 * * *'],
    ['0 9 ? * 1', '0 9 * * 1'],
    ['00 09 * * 01', '0 9 * * 1'],
    ['  0  9 * *  * ', '0 9 * * *'],
  ];
  for (const [written, meaning] of same) assert.equal(resave(written), meaning, written);
});

await check('anything else goes to Advanced and is saved unchanged', () => {
  const odd = [
    '*/5 * * * *',
    '0 * * * *',
    '0,30 9 * * *',
    '0 9 13 * 5',
    '0 9 * 1 *',
    '0 9 1,15 * *',
    '0 9 1-1 * *',
    '0 9 LW * *',
    '0 9 * * 1-5/2',
    '0 9 * * 1#1',
    '0 9 * * 5L',
    '30 0 9 * * *',
    '@daily',
    // Not valid either. The server says so; the controls must not guess.
    '0 9',
    '60 9 * * *',
    '0 24 * * *',
    '0 9 32 * *',
    '0 9 0 * *',
    '0 9 * * 8',
    '0 9 * * 6-1',
    '0 9 * * 1,',
    'hello',
  ];
  for (const cron of odd) {
    assert.equal(parseCron(cron), null, cron);
    assert.equal(repeatFromCron(cron, Z).kind, 'advanced', cron);
    assert.equal(resave(cron), cron);
  }
});

await check('wording', () => {
  const says: Array<[string, string]> = [
    ['0 9 * * *', 'Every day at 09:00'],
    ['0 9 * * 1-5', 'Every weekday (Mon to Fri) at 09:00'],
    ['0 17 * * 5', 'Every Friday at 17:00'],
    ['0 9 * * 7', 'Every Sunday at 09:00'],
    ['0 9 * * 4,1', 'Every Monday and Thursday at 09:00'],
    ['5 9 * * 0,1,3', 'Every Mon, Wed and Sun at 09:05'],
    ['0 9 1 * *', 'Every month on the 1st at 09:00'],
    ['0 9 28 * *', 'Every month on the 28th at 09:00'],
    ['0 9 29 * *', 'Every month on the 29th at 09:00, skipping months without one'],
    ['0 9 30 * *', 'Every month on the 30th at 09:00, skipping months without one'],
    ['0 9 31 * *', 'Every month on the 31st at 09:00, skipping months without one'],
    ['0 9 L * *', 'Every month on the last day at 09:00'],
    ['0 * * * *', 'Every hour, on the hour'],
    ['*/15 * * * *', 'Every 15 minutes'],
    // Not "every 7 minutes": it starts over each hour.
    ['*/7 * * * *', '*/7 * * * *'],
    ['0 9 13 * 5', '0 9 13 * 5'],
  ];
  for (const [cron, words] of says) assert.equal(describeCron(cron), words);
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(ordinal), [
    '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd',
  ]);
});

await check('the default is the next full hour, on that day', () => {
  const pick = (iso: string) => {
    const { kind, time, days, monthDay } = defaultRepeat(Z, at(iso));
    return { kind, time, days, monthDay };
  };
  // Wednesday 23:30, so the next hour is already Thursday the 31st.
  assert.deepEqual(pick('2026-12-30T23:30'), { kind: 'weekly', time: '00:00', days: [4], monthDay: 31 });
  assert.deepEqual(pick('2027-01-03T10:00'), { kind: 'weekly', time: '11:00', days: [0], monthDay: 3 });
  // The same moment is another day elsewhere.
  assert.deepEqual(defaultRepeat('America/New_York', at('2026-12-30T23:30')).days, [3]);
});

await check('switching kinds keeps what fits', () => {
  const weekly = { ...defaultRepeat(Z, at('2026-12-30T10:00')), days: [1, 3] };
  assert.equal(switchKind(weekly, 'advanced').cron, '0 11 * * 1,3');
  assert.deepEqual(switchKind(switchKind(weekly, 'daily'), 'weekly').days, [1, 3]);
  const typed = { ...weekly, kind: 'advanced' as const, cron: '15 8 2 * *' };
  assert.equal(buildCron(switchKind(typed, 'monthly')), '15 8 2 * *');
  assert.equal(buildCron(switchKind({ ...typed, cron: '*/5 * * * *' }, 'weekly')), '0 11 * * 1,3');
});

await check('nothing is built, and it says why, while something is missing', () => {
  const weekly = defaultRepeat(Z, at('2026-12-30T10:00'));
  const incomplete = [
    [{ ...weekly, time: '' }, 'pick a time'],
    [{ ...weekly, days: [] }, 'pick at least one day'],
    [{ ...weekly, kind: 'advanced' as const, cron: '  ' }, 'fill in the repeat'],
  ] as const;
  for (const [repeat, why] of incomplete) {
    assert.equal(buildCron(repeat), null);
    assert.equal(missingFromRepeat(repeat), why);
  }
  assert.equal(missingFromRepeat(weekly), null);
});

finish();
