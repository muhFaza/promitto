/**
 * From "Schedule" to scheduled: nothing goes out twice, nothing is lost, and
 * nobody is told that something is scheduled when it isn't. lib/attempt.ts,
 * lib/submit.ts and stores/compose.ts.
 *
 *   docker compose exec frontend npx tsx scripts/test-compose.ts
 */
import assert from 'node:assert/strict';
import { next, page, storage, waiting } from './fake-browser';
import { endingOf, isRowOf, judge, NO_DRAFT, type Attempt, type Draft } from '../src/lib/attempt';
import { readSettled } from '../src/lib/failures-seen';
import { defaultRepeat } from '../src/lib/recurrence';
import { settleAttempt, submitDraft } from '../src/lib/submit';
import type { ScheduledMessage } from '../src/lib/types';
import { useAuthStore } from '../src/stores/auth';
import { useComposeStore } from '../src/stores/compose';
import { useUiStore } from '../src/stores/ui';
import { check, finish, settle } from './check';

const compose = () => useComposeStore.getState();
const said = () => useUiStore.getState().toasts.map((t) => t.message);
const ani = { jid: '1@s.whatsapp.net', displayName: 'Ani', phone: '+1' };
const budi = { jid: '2@s.whatsapp.net', displayName: 'Budi', phone: '+2' };
const NINE = Date.UTC(2030, 0, 1, 2);
const TEN = NINE + 3_600_000;
const NOT_FOUND = { error: { code: 'not_found', message: 'x' } };

function start(draft: Partial<Draft> = { recipient: ani, messageText: 'hi' }) {
  useAuthStore.getState().signedOut();
  waiting.length = 0;
  storage.kept.clear();
  useAuthStore.getState().setUser({ id: 'u', timezone: 'Asia/Jakarta' } as never);
  compose().restore('u');
  compose().prefill(draft);
}

/** Press Schedule, with this time on screen. */
function press(when = NINE) {
  const { recipient, messageText } = compose();
  return submitDraft(
    {
      recipientJid: recipient!.jid,
      messageText,
      timezone: 'Asia/Jakarta',
      scheduleType: 'once',
      nextRunAt: when,
    },
    { when, repeat: null },
  );
}

const rowFrom = (sent: object, over: Partial<ScheduledMessage> = {}) =>
  ({
    cronExpression: null,
    recipientNameSnapshot: 'Ani',
    isActive: true,
    lastRunAt: null,
    lastStatus: null,
    ...sent,
    ...over,
  }) as ScheduledMessage;

/** Press, and lose the answer. Returns what was asked for. */
async function lose(when = NINE) {
  const done = press(when);
  const request = next('/api/scheduler', 'POST');
  request.fail();
  assert.equal(await done, false);
  return request.body;
}
const posts = () => waiting.filter((w) => w.method === 'POST' && w.url === '/api/scheduler');

// --------------------------------------------------------------------- rules

await check('what is found under the id of a try decides what happens next', () => {
  const message = {
    recipientJid: ani.jid,
    messageText: 'hi',
    timezone: 'x',
    scheduleType: 'once',
    nextRunAt: NINE,
  } as const;
  const attempt: Attempt = { id: 'a1', message, recipientName: 'Ani', resendOf: null };
  const same: Draft = { ...NO_DRAFT, recipient: ani, messageText: 'hi', when: NINE };
  const drafts = {
    same,
    retimed: { ...same, when: TEN },
    retyped: { ...same, messageText: 'hi!' },
    repeating: { ...same, kind: 'recurring', repeat: defaultRepeat('UTC', NINE) } as Draft,
    other: { ...same, recipient: budi },
    empty: NO_DRAFT,
  };
  const over = { isActive: false, lastRunAt: 5 };
  const rows = {
    nothing: null,
    waiting: rowFrom(message),
    // Changed under Scheduled since. It is still that message.
    edited: rowFrom(message, { messageText: 'edited', nextRunAt: TEN }),
    sent: rowFrom(message, { ...over, lastStatus: 'sent' }),
    failed: rowFrom(message, { ...over, lastStatus: 'failed' }),
    cancelled: rowFrom(message, { isActive: false, lastStatus: 'failed' }),
  };
  for (const [found, row] of Object.entries(rows)) {
    for (const [now, draft] of Object.entries(drafts)) {
      const { worked, takeDraft, goOn, id } = judge(row, attempt, draft);
      const expected =
        found === 'nothing'
          ? [false, false, true, 'a1']
          : found === 'cancelled'
            ? [false, false, true, null]
            : now === 'same'
              ? [true, true, false, null]
              : [true, false, now === 'other' || now === 'empty', null];
      assert.deepEqual([worked, takeDraft, goOn, id], expected, `${found}, ${now}`);
    }
  }
});

await check('a repeat that was switched off is cancelled, whatever it did before', () => {
  const message = {
    recipientJid: 'x',
    messageText: 'y',
    timezone: 'z',
    scheduleType: 'recurring',
    cronExpression: '0 9 * * *',
  } as const;
  const row = rowFrom(message, { nextRunAt: 7 });
  assert.equal(endingOf(row), 'waiting');
  assert.equal(
    endingOf({ ...row, isActive: false, lastRunAt: 5, lastStatus: 'sent' }),
    'cancelled',
  );
  assert.ok(isRowOf(row, message));
  assert.ok(!isRowOf({ ...row, cronExpression: '0 8 * * *' }, message));
});

// ------------------------------------------------------------- lost answers

await check('nothing new is made before it is known what became of the last try', async () => {
  for (const change of [
    () => compose().setMessageText('hi!'),
    () => compose().setWhen(TEN),
    () => {},
  ]) {
    start();
    const first = await lose();
    change();
    const { messageText, when } = compose();
    const done = press(when as number);
    assert.equal(posts().length, 0);
    next(`/api/scheduler/${first.id}`).reply(200, rowFrom(first));
    const changed = messageText !== 'hi' || when !== NINE;
    assert.equal(await done, !changed);
    await settle();
    assert.equal(posts().length, 0, 'made a second one');
    assert.match(said().at(-1)!, /to Ani is scheduled/);
    // Theirs to decide, with what they wrote still there.
    assert.deepEqual([compose().messageText, compose().attempt], [changed ? messageText : '', null]);
    assert.equal(compose().note !== null, changed);
  }
});

await check('after being told, pressing again sends the changed one too, under a new id', async () => {
  start();
  const first = await lose();
  compose().setMessageText('hi!');
  const told = press();
  next(`/api/scheduler/${first.id}`).reply(200, rowFrom(first));
  await told;
  waiting.length = 0;
  const done = press();
  const { body, reply } = next('/api/scheduler', 'POST');
  assert.notEqual(body.id, first.id);
  assert.equal(compose().note, null);
  reply(201, rowFrom(body));
  assert.equal(await done, true);
});

await check('if it never arrived, the next one goes under the same id', async () => {
  start();
  const first = await lose();
  compose().setMessageText('hi!');
  const done = press();
  next(`/api/scheduler/${first.id}`).reply(404, NOT_FOUND);
  await settle();
  const { body, reply } = next('/api/scheduler', 'POST');
  assert.deepEqual([body.id, body.messageText], [first.id, 'hi!']);
  reply(201, rowFrom(body));
  assert.equal(await done, true);
  assert.match(said().at(-1)!, /^Scheduled for Ani/);
});

await check('the first request arriving late is noticed, and not called a success', async () => {
  start();
  const first = await lose();
  compose().setMessageText('hi!');
  const done = press();
  next(`/api/scheduler/${first.id}`).reply(404, NOT_FOUND);
  await settle();
  next('/api/scheduler', 'POST').reply(201, rowFrom(first));
  assert.equal(await done, false);
  assert.match(said().at(-1)!, /to Ani is scheduled/);
  assert.deepEqual([compose().messageText, compose().note !== null], ['hi!', true]);
});

await check('without a connection to ask, it says so and makes nothing', async () => {
  for (const answer of ['fail', 'proxy'] as const) {
    start();
    const first = await lose();
    const done = press();
    const question = next(`/api/scheduler/${first.id}`);
    if (answer === 'fail') question.fail();
    // A 404 that isn't from Promitto says nothing about the message.
    else question.reply(404, 'page not found');
    assert.equal(await done, false);
    assert.equal(posts().length, 0);
    assert.deepEqual([compose().attempt?.id, compose().messageText], [first.id, 'hi']);
    if (answer === 'fail') assert.match(said().at(-1)!, /Nothing new was scheduled/);
  }
});

await check('one they cancelled is never called scheduled, and can be made again', async () => {
  start();
  const first = await lose();
  const done = press();
  next(`/api/scheduler/${first.id}`).reply(200, rowFrom(first, { isActive: false }));
  await settle();
  assert.ok(!said().some((t) => /cheduled for|is scheduled/.test(t)));
  const { body, reply } = next('/api/scheduler', 'POST');
  assert.notEqual(body.id, first.id);
  reply(201, rowFrom(body));
  assert.equal(await done, true);
});

await check('one that already went out is not sent again', async () => {
  start();
  const first = await lose();
  const settled = settleAttempt();
  const sent = { isActive: false, lastRunAt: NINE, lastStatus: 'sent' } as const;
  next(`/api/scheduler/${first.id}`).reply(200, rowFrom(first, sent));
  assert.equal(await settled, true);
  assert.match(said().at(-1)!, /was already sent/);
  assert.deepEqual([compose().messageText, compose().attempt], ['', null]);
});

await check('only a no from Promitto itself ends a try', async () => {
  for (const [status, code, stays] of [
    [409, 'conflict', false],
    [400, 'bad_request', false],
    [500, 'internal', true],
  ] as const) {
    start();
    const done = press();
    next('/api/scheduler', 'POST').reply(status, { error: { code, message: 'x' } });
    await done;
    assert.equal(compose().attempt !== null, stays, String(status));
    assert.equal(compose().messageText, 'hi');
  }
});

await check('the time on screen when it was pressed is the time that is meant', async () => {
  // "In 5 minutes" by default, which is another moment a minute later.
  start({ recipient: ani, messageText: 'hi', resendOf: 'f1' });
  assert.equal(compose().when, null);
  await lose();
  assert.equal(compose().when, NINE);

  start();
  compose().setKind('recurring');
  const repeat = defaultRepeat('Asia/Jakarta', NINE);
  const done = submitDraft(
    {
      recipientJid: ani.jid,
      messageText: 'hi',
      timezone: 'Asia/Jakarta',
      scheduleType: 'recurring',
      cronExpression: '0 10 * * 2',
    },
    { when: null, repeat },
  );
  next('/api/scheduler', 'POST').fail();
  await done;
  assert.deepEqual(compose().repeat, repeat);
});

await check('a resend settles the failure it was for, however it is found to have worked', async () => {
  for (const lost of [false, true]) {
    start({ recipient: ani, messageText: 'hi', resendOf: 'f1' });
    if (lost) {
      const first = await lose();
      assert.deepEqual(readSettled('u'), []);
      const settled = settleAttempt();
      next(`/api/scheduler/${first.id}`).reply(200, rowFrom(first));
      await settled;
    } else {
      const done = press();
      const { body, reply } = next('/api/scheduler', 'POST');
      reply(201, rowFrom(body));
      await done;
    }
    assert.deepEqual(readSettled('u'), ['f1'], `lost: ${lost}`);
  }
});

await check('a message WhatsApp confirms while it is being written again gets a warning', async () => {
  const { useScheduleStore, ARRIVED_AFTER_ALL } = await import('../src/stores/schedule');
  const failed = (id: string) => ({ id, sentAt: Date.now(), recipientJid: ani.jid });
  const look = async (items: object[], hasMore = false) => {
    const done = useScheduleStore.getState().load('u');
    const counts = { upcoming: 0, recurring: 0 };
    for (const s of ['upcoming', 'recurring']) {
      next(`/api/scheduler?status=${s}`).reply(200, { kind: 'scheduled', items: [], counts });
    }
    next('/api/scheduler?status=failed').reply(200, { kind: 'sent', items, counts, hasMore });
    await done;
  };
  start({ recipient: ani, messageText: 'hi', resendOf: 'f1' });
  await look([failed('f1'), failed('f2')]);
  assert.equal(compose().note, null);
  // Further down a long list is not gone.
  await look([failed('f2')], true);
  assert.equal(compose().note, null);
  await look([failed('f1'), failed('f2')]);
  await look([failed('f2')]);
  assert.equal(compose().note, ARRIVED_AFTER_ALL);
});

// --------------------------------------------------------- meanwhile, elsewhere

await check('what is written while one is on its way stays', async () => {
  for (const [change, left] of [
    [() => compose().setMessageText('more'), 'more'],
    [() => compose().prefill({ recipient: budi, messageText: 'for Budi' }), 'for Budi'],
    [() => {}, ''],
  ] as const) {
    start();
    const done = press();
    const { body, reply } = next('/api/scheduler', 'POST');
    change();
    assert.equal(await press(), false, 'two at once');
    reply(201, rowFrom(body));
    await done;
    const { messageText, attempt, sending } = compose();
    assert.deepEqual([messageText, attempt, sending], [left, null, false]);
  }
});

await check('writing to someone else keeps the open question, and it is asked first', async () => {
  start();
  const first = await lose();
  compose().prefill({ recipient: budi, messageText: 'for Budi' });
  const done = press();
  next(`/api/scheduler/${first.id}`).reply(200, rowFrom(first));
  await settle();
  assert.match(said().at(-1)!, /to Ani is scheduled/);
  const { body, reply } = next('/api/scheduler', 'POST');
  assert.equal(body.recipientJid, budi.jid);
  assert.notEqual(body.id, first.id);
  reply(201, rowFrom(body));
  assert.equal(await done, true);
});

await check('leaving, or a reload halfway, comes back to the same', async () => {
  start();
  compose().setWhen(TEN);
  compose().setRepeat({ ...defaultRepeat('UTC', NINE), kind: 'daily', time: '07:15' });
  void press(TEN);
  const { body } = next('/api/scheduler', 'POST');
  const chosen = () => {
    const { recipient, messageText, kind, when, repeat, attempt } = compose();
    return { recipient, messageText, kind, when, repeat, attempt };
  };
  const before = chosen();
  assert.deepEqual([before.when, before.repeat?.time, before.attempt?.id], [TEN, '07:15', body.id]);
  compose().release();
  assert.equal(compose().attempt, null);
  compose().restore('u');
  assert.deepEqual(chosen(), before);
  assert.equal(compose().sending, false);
});

// The other tab is what it saves: it runs the same code on the same storage.
const KEY = 'promitto:draft:u';
const otherTab = (change: (d: object) => object | null, tell = true) => {
  const now = change(JSON.parse(storage.kept.get(KEY) ?? '{}'));
  if (now) storage.kept.set(KEY, JSON.stringify(now));
  else storage.kept.delete(KEY);
  if (tell) window.dispatchEvent(new Event('storage'));
};

await check('two tabs show the same draft, and one of them schedules it', () => {
  start();
  otherTab((d) => ({ ...d, messageText: 'typed there', when: TEN }));
  assert.deepEqual([compose().messageText, compose().when], ['typed there', TEN]);
  // Scheduled there.
  otherTab(() => null);
  assert.deepEqual([compose().recipient, compose().messageText], [null, '']);
});

await check('a tab that slept through it looks before it schedules', async () => {
  start();
  otherTab(() => null, false);
  assert.equal(await press(), false);
  assert.equal(posts().length, 0);
  assert.match(said().at(-1)!, /another tab/);
  assert.equal(compose().recipient, null);

  start();
  otherTab((d) => ({ ...d, messageText: 'there' }), false);
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(compose().messageText, 'there');
});

await check('a full or missing storage never takes a draft away', () => {
  start();
  const { setItem } = storage;
  storage.setItem = () => {
    throw new Error('full');
  };
  compose().setMessageText('not saved');
  window.dispatchEvent(new Event('storage'));
  assert.equal(compose().sync(), false);
  assert.equal(compose().messageText, 'not saved');
  storage.setItem = setItem;
});

await check('damaged settings in a draft are left out, the rest is kept', () => {
  start();
  compose().release();
  storage.kept.set(
    KEY,
    JSON.stringify({ messageText: 'ok', when: 'x', repeat: { kind: 'daily' }, attempt: { id: 1 } }),
  );
  compose().restore('u');
  const { messageText, when, repeat, attempt, kind } = compose();
  assert.deepEqual([messageText, when, repeat, attempt, kind], ['ok', null, null, null, 'once']);
});

finish();
