/**
 * Editing a scheduled message (lib/edit.ts), the clock the forms go by
 * (lib/clock.ts), and Back while a dialog is open (lib/dialog-back.ts).
 *
 *   docker compose exec frontend npx tsx scripts/test-edit.ts
 */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { page } from './fake-browser';
import { clock } from '../src/lib/clock';
import { closeOnBack } from '../src/lib/dialog-back';
import { changesTo, fieldsOf, mergeInto } from '../src/lib/edit';
import type { ScheduledMessage } from '../src/lib/types';
import { stillAsShown } from '../src/lib/when';
import { check, finish } from './check';

const MINUTE = 60_000;
const NINE = Date.UTC(2030, 0, 1, 2);
const once = {
  messageText: 'hi ',
  scheduleType: 'once',
  cronExpression: null,
  timezone: 'Asia/Jakarta',
  // Older rows have seconds, which the field can't show.
  nextRunAt: NINE + 12_345,
} as ScheduledMessage;
const repeat = {
  ...once,
  scheduleType: 'recurring',
  cronExpression: '0 9 * * MON-FRI',
} as ScheduledMessage;

// --------------------------------------------------------------------- edits

await check('an edit sends only what was changed, with what it was', () => {
  for (const m of [once, repeat]) assert.deepEqual(changesTo(m, fieldsOf(m)), { to: {}, was: {} });

  const f = fieldsOf(once);
  assert.deepEqual(changesTo(once, { ...f, messageText: ' new ' }), {
    to: { messageText: 'new' },
    was: { messageText: 'hi ' },
  });
  assert.deepEqual(changesTo(once, { ...f, when: NINE + MINUTE }), {
    to: { nextRunAt: NINE + MINUTE },
    was: { nextRunAt: once.nextRunAt },
  });
  const r = fieldsOf(repeat);
  assert.deepEqual(changesTo(repeat, { ...r, when: 5, repeat: { ...r.repeat, time: '10:00' } }), {
    to: { cronExpression: '0 10 * * 1-5' },
    was: { cronExpression: '0 9 * * MON-FRI' },
  });
});

await check('changed elsewhere: their changes are taken over, mine are kept', () => {
  const theirs = { ...once, messageText: 'theirs', nextRunAt: NINE + 60 * MINUTE };
  const f = fieldsOf(once);
  const mine = mergeInto(theirs, once, { ...f, when: NINE + MINUTE });
  assert.deepEqual([mine.messageText, mine.when], ['theirs', NINE + MINUTE]);
  // Saving again now says what it replaces.
  assert.deepEqual(changesTo(theirs, mine), {
    to: { nextRunAt: NINE + MINUTE },
    was: { nextRunAt: theirs.nextRunAt },
  });
  const text = mergeInto(theirs, once, { ...f, messageText: 'mine' });
  assert.deepEqual([text.messageText, text.when], ['mine', theirs.nextRunAt]);
});

// --------------------------------------------------------------------- clock

await check('a time that reads differently by now is not what was agreed to', () => {
  const zone = 'Asia/Jakarta';
  const lateLastNight = NINE - 11 * 60 * MINUTE;
  assert.ok(stillAsShown(NINE, zone, lateLastNight, lateLastNight + 5 * MINUTE));
  // "Tomorrow" is today now.
  assert.ok(!stillAsShown(NINE, zone, lateLastNight, NINE - 60 * MINUTE));
  assert.ok(!stillAsShown(NINE, zone, NINE - MINUTE, NINE));
});

await check('the clock is right again as soon as the app is back in front', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: NINE });
  try {
    let told = 0;
    const stop = clock.subscribe(() => (told += 1));
    clock.refresh();
    told = 0;
    mock.timers.tick(30_000);
    assert.deepEqual([clock.read(), told], [NINE + 30_000, 1]);
    // Asleep: hours go by, and no timer runs.
    Date.now = () => NINE + 8 * 60 * MINUTE;
    assert.equal(clock.read(), NINE + 30_000);
    page.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual([clock.read(), told], [NINE + 8 * 60 * MINUTE, 2]);
    stop();
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------- Back

/** As in a browser: going back is not immediate. */
function fakeHistory() {
  const states: unknown[] = [{ page: 'home' }, { page: 'list' }];
  let at = 1;
  const go = () => {
    at -= 1;
    window.dispatchEvent(new Event('popstate'));
  };
  const history = {
    get state() {
      return states[at];
    },
    pushState(state: unknown) {
      states.length = at + 1;
      states.push(state);
      at += 1;
    },
    back: () => void setTimeout(go, 0),
  };
  Object.assign(window, { history });
  return { go, at: () => states[at] as { page: string; dialog?: true }, depth: () => at, history };
}
const later = () => new Promise((resolve) => setTimeout(resolve, 20));

await check('Back closes the dialog and stays on the page', async () => {
  const h = fakeHistory();
  let closed = 0;
  const gone = closeOnBack(() => {
    closed += 1;
    gone();
  });
  assert.equal(h.depth(), 2);
  h.go();
  await later();
  assert.deepEqual([closed, h.depth(), h.at().page], [1, 1, 'list']);
});

await check('a dialog that refuses is still there for the next Back', async () => {
  const h = fakeHistory();
  let asked = 0;
  const gone = closeOnBack(() => (asked += 1));
  for (const n of [1, 2]) {
    h.go();
    await later();
    assert.deepEqual([asked, h.depth()], [n, 2]);
  }
  gone();
  await later();
  assert.deepEqual([h.depth(), h.at().dialog], [1, undefined]);
});

await check('closed by a button, the extra step goes too; one dialog can follow another', async () => {
  const h = fakeHistory();
  let closed = 0;
  closeOnBack(() => {})();
  const gone = closeOnBack(() => (closed += 1));
  await later();
  assert.deepEqual([h.depth(), closed], [2, 0]);
  gone();
  // Opened while the browser is still going back.
  setTimeout(() => {
    const last = closeOnBack(() => last());
  }, 0);
  await later();
  assert.equal(h.depth(), 2);
  h.go();
  await later();
  assert.equal(h.depth(), 1);
});

await check('a page that moved on by itself is not taken back', async () => {
  const h = fakeHistory();
  const gone = closeOnBack(() => {});
  h.history.pushState({ page: 'sign in' });
  gone();
  await later();
  assert.equal(h.at().page, 'sign in');
});

finish();
