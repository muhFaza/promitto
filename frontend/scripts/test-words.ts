/**
 * What people are told about a failed message and about WhatsApp. A wrong sentence
 * here makes someone send twice, or wait for something that won't happen.
 * lib/send-errors.ts and lib/wa-words.ts.
 *
 *   docker compose exec frontend npx tsx scripts/test-words.ts
 */
import assert from 'node:assert/strict';
import type { WaStatus } from '../src/api/wa';
import { describeCron, repeatWords } from '../src/lib/recurrence';
import { causeOf, describeFailure, rawError } from '../src/lib/send-errors';
import { describeWaError, homeNotice, shortStatus } from '../src/lib/wa-words';
import { check, finish } from './check';

const words = (error: string | null, mayHaveSent: boolean) => {
  const f = describeFailure({ recipientName: 'Ani', error, mayHaveSent });
  return { ...f, all: [f.title, f.short, f.cause, f.advice].join(' ') };
};

await check('when it may have been sent, no sentence says that it was not', () => {
  const errors = ['send_timeout', 'connection_lost', 'interrupted', 'unconfirmed', 'Timed Out'];
  // Late in the end, but an earlier try may have arrived.
  for (const error of [...errors, 'missed_window', 'wa_not_connected', null]) {
    const { title, all, advice } = words(error, true);
    assert.match(title, /don’t know/, String(error));
    assert.doesNotMatch(all, /not sent|n’t sent/i, String(error));
    assert.match(advice!, /^Look in the chat first\..*twice/, String(error));
  }
});

await check('when it was not sent, that is said, and nothing else', () => {
  for (const error of ['wa_not_connected', 'missed_window', 'no_recipient', 'wa_rejected']) {
    const { title, all, advice } = words(error, false);
    assert.equal(title, 'Your message to Ani was not sent.');
    assert.equal(advice, null);
    assert.doesNotMatch(all, /may|maybe|know if/i, error);
  }
});

await check('errors in WhatsApp’s own words are not shown as if everyone knew them', () => {
  assert.equal(causeOf('Timed Out'), 'WhatsApp gave an error.');
  assert.deepEqual([rawError('Timed Out'), rawError('send_timeout'), rawError(null)], ['Timed Out', null, null]);
});

const ALL: WaStatus[] = [
  'connected',
  'connecting',
  'qr_pending',
  'disconnected',
  'logged_out',
  'failed',
];

await check('only a linked number that is trying again is said to do so by itself', () => {
  for (const linked of [true, false]) {
    for (const status of ALL) {
      const notice = homeNotice(status, linked);
      const what = `${status}, linked: ${linked}`;
      assert.equal(notice === null, status === 'connected', what);
      const waits = linked && (status === 'connecting' || status === 'failed');
      assert.equal(/by itself/.test(notice?.text ?? ''), waits, what);
      if (notice && !linked) assert.match(notice.title, /not linked/, what);
    }
  }
});

await check('next to "Sign out" it always says that this is about WhatsApp', () => {
  for (const linked of [true, false]) {
    for (const status of ALL) assert.match(shortStatus(status, linked), /WhatsApp/);
  }
});

await check('connection errors become a sentence, and are kept for the details', () => {
  for (const raw of [
    'WebSocket Error (connect ECONNREFUSED 1.2.3.4:443)',
    'disconnected',
    'Connection Terminated',
    'Reconnect failed after 7 attempts: Timed Out. Automatic retries continue in the background.',
  ]) {
    for (const status of ALL) {
      const { text, technical } = describeWaError(raw, status);
      assert.equal(technical, raw);
      assert.match(text, /^[A-Z][^()]*\.$/);
      assert.doesNotMatch(text, /ECONN|WebSocket|attempts|disconnected/);
    }
  }
  // What the server wrote for the user stays as it is.
  const own = 'The WhatsApp link saved for this account is gone. Link your number again.';
  assert.deepEqual(describeWaError(own, 'disconnected'), { text: own, technical: null });
  for (const known of [
    'Logged out from phone',
    'Session was replaced by another WhatsApp Web login. Press Connect to reclaim it.',
    'WhatsApp reported a conflict. Retrying in 15 minutes, or press Connect.',
  ]) {
    const { text, technical } = describeWaError(known, 'disconnected');
    assert.equal(technical, null);
    assert.doesNotMatch(text, /[Ss]ession|reclaim|Logged out|conflict/);
  }
});

await check('a repeat that has no words is not shown as code', () => {
  assert.equal(describeCron('15 3 */2 * *'), '15 3 */2 * *');
  assert.equal(repeatWords('15 3 */2 * *'), 'Custom repeat');
  assert.equal(repeatWords('0 9 * * *'), 'Every day at 09:00');
});

finish();
