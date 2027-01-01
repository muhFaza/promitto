import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ComposeScheduleForm } from '../components/ComposeScheduleForm';
import { InstallButton } from '../components/InstallButton';
import { Button } from '../components/ui/Button';
import { buttonClass } from '../components/ui/button-class';
import { Spinner } from '../components/ui/Spinner';
import { useNow } from '../hooks/useNow';
import { useStartMessage } from '../hooks/useStartMessage';
import { formatCountdown, formatFriendly, formatInZone } from '../lib/dates';
import { saveFailuresSeen } from '../lib/failures-seen';
import { chatUrl, jidToPhone, nameOf } from '../lib/phone';
import { describeRepeat } from '../lib/recurrence';
import { CONFIRMED_SINCE, describeFailure } from '../lib/send-errors';
import type { ScheduledMessage, SentMessage } from '../lib/types';
import { homeNotice } from '../lib/wa-words';
import { useAuthStore } from '../stores/auth';
import { useComposeStore } from '../stores/compose';
import { useContactsStore } from '../stores/contacts';
import { useScheduleStore } from '../stores/schedule';
import { useUiStore } from '../stores/ui';
import { useWaStore } from '../stores/wa';

// How long the page may wait for what sits above the form before showing anyway.
const MAX_WAIT_MS = 1_500;

const LINK =
  'inline-flex min-h-[44px] items-center text-[13px] font-medium text-ink underline underline-offset-4';

export function Dashboard() {
  const user = useAuthStore((s) => s.user);
  const userId = user?.id;
  const tz = user?.timezone ?? 'UTC';

  // One timer for the whole page; per-row calls would multiply timers for nothing.
  const now = useNow();
  const nextUp = useScheduleStore((s) => s.nextUp);
  const allFailures = useScheduleStore((s) => s.failures);
  const load = useScheduleStore((s) => s.load);
  const resendOf = useComposeStore((s) => s.resendOf);
  const submitted = useComposeStore((s) => s.attempt?.resendOf);
  // The one being retried is in the form already, or on its way. It comes back if
  // they give up.
  const failures = allFailures.filter((f) => f.id !== resendOf && f.id !== submitted);
  const startMessage = useStartMessage();

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const composeRef = useRef<HTMLElement | null>(null);
  const location = useLocation();

  const refresh = useCallback(async () => {
    if (userId) await load(userId);
  }, [userId, load]);

  // Notices and recent contacts sit above the fields, so showing the form first
  // makes it jump just as someone reaches for it. Wait for them, briefly. All of
  // it is kept in stores, so this only happens on the first visit.
  const extrasLoaded = useScheduleStore((s) => s.loaded);
  const waKnown = useWaStore((s) => s.known);
  const recentLoaded = useContactsStore((s) => s.loaded);
  const loadRecent = useContactsStore((s) => s.load);
  const [waited, setWaited] = useState(false);
  const ready = waited || (extrasLoaded && waKnown && recentLoaded);

  useEffect(() => {
    if (!recentLoaded) void loadRecent();
  }, [recentLoaded, loadRecent]);

  useEffect(() => {
    const t = setTimeout(() => setWaited(true), MAX_WAIT_MS);
    return () => clearTimeout(t);
  }, []);

  // On open, and whenever the app comes back to the front.
  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  // Every half minute while something here can change by itself: a message that is
  // due gets sent, and WhatsApp may confirm one that seemed to have failed.
  const hasDue = nextUp.some((s) => s.nextRunAt <= now) || allFailures.length > 0;
  useEffect(() => {
    if (hasDue && document.visibilityState === 'visible') void refresh();
  }, [hasDue, now, refresh]);

  const showForm = useCallback(() => {
    composeRef.current?.scrollIntoView({ block: 'start' });
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  // `key` changes on every navigation, so following the link twice works.
  useEffect(() => {
    if (ready && location.hash === '#compose') showForm();
  }, [ready, location.key, location.hash, showForm]);

  function dismissFailures() {
    if (!userId || allFailures.length === 0) return;
    // The server's own newest time, so a wrong phone clock can't hide later ones.
    saveFailuresSeen(userId, Math.max(...allFailures.map((f) => f.sentAt)));
    useScheduleStore.getState().clearFailures();
  }

  async function sendAgain(f: SentMessage) {
    if (f.mayHaveSent) {
      // WhatsApp may have confirmed it since this was put on screen.
      await refresh();
      if (!useScheduleStore.getState().failures.some((x) => x.id === f.id)) {
        useUiStore.getState().pushToast({ message: CONFIRMED_SINCE, level: 'success' });
        return;
      }
    }
    startMessage(
      { jid: f.recipientJid, displayName: f.recipientName, phone: jidToPhone(f.recipientJid) },
      f.messageTextSnapshot,
      f.id,
    );
  }

  if (!ready) {
    return (
      <main className="flex min-h-[50vh] items-center justify-center text-ink-muted">
        <Spinner size={24} />
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-2xl px-4 pb-16 pt-6 sm:px-6 sm:pt-10">
      <WhatsAppNotice />
      <FailureNotice failures={failures} onSendAgain={(f) => void sendAgain(f)} onDismiss={dismissFailures} />

      <section
        id="compose"
        ref={composeRef}
        aria-labelledby="compose-title"
        className="scroll-mt-4"
      >
        <h1
          id="compose-title"
          ref={headingRef}
          tabIndex={-1}
          className="mb-5 font-display text-3xl italic leading-tight text-ink focus:outline-none"
        >
          New message
        </h1>
        <ComposeScheduleForm
          onCreated={() => {
            // The Schedule button has just been disabled, which drops focus.
            // After the confirm dialog has handed focus back, hence the timeout.
            setTimeout(() => headingRef.current?.focus({ preventScroll: true }), 0);
          }}
        />
      </section>

      {nextUp.length > 0 && (
        <section aria-labelledby="next-up-title" className="mt-12">
          <div className="flex items-center justify-between">
            <h2 id="next-up-title" className="text-base font-medium">
              Next up
            </h2>
            <Link to="/app/schedule" className={LINK}>
              See all
            </Link>
          </div>
          <ul className="divide-y divide-rule border-y border-rule">
            {nextUp.map((s) => (
              <NextUpRow key={s.id} message={s} tz={tz} now={now} />
            ))}
          </ul>
        </section>
      )}

      <div className="mt-10">
        <InstallButton />
      </div>
    </main>
  );
}

function NextUpRow({
  message: s,
  tz,
  now,
}: {
  message: ScheduledMessage;
  tz: string;
  now: number;
}) {
  const waOffline = useWaStore((st) => st.known && st.status !== 'connected');
  const due = s.nextRunAt <= now;

  // Recipient first in the DOM: it is what people scan for, and it keeps the
  // visual order and the reading order the same on phones and on desktop.
  return (
    <li className="grid gap-x-5 gap-y-1 py-3 sm:grid-cols-[1fr_auto]">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-ink">
          {nameOf(s.recipientNameSnapshot, s.recipientJid)}
        </div>
        <div className="truncate text-[13px] text-ink-soft">{s.messageText}</div>
        {s.cronExpression && (
          <div className="text-[12px] text-accent">
            {describeRepeat(s.cronExpression, s.timezone, tz)}
          </div>
        )}
      </div>
      {/* The exact timestamp stays one hover away. */}
      <div className="text-[13px] sm:text-right" title={formatInZone(s.nextRunAt, tz)}>
        <div className="text-ink-soft">{formatFriendly(s.nextRunAt, tz, now)}</div>
        <div className={due && waOffline ? 'text-amber-soft' : 'text-ink-muted'}>
          {due
            ? waOffline
              ? 'Waiting for WhatsApp'
              : 'Will be sent soon'
            : formatCountdown(s.nextRunAt, now, tz)}
        </div>
      </div>
    </li>
  );
}

function WhatsAppNotice() {
  const known = useWaStore((s) => s.known);
  const status = useWaStore((s) => s.status);
  const linked = useWaStore((s) => s.jid !== null);
  const notice = known ? homeNotice(status, linked) : null;
  if (!notice) return null;

  return (
    <div
      role="status"
      className="mb-4 border-l-2 border-amber-soft bg-amber-soft-bg px-4 py-3 text-[13px] text-ink"
    >
      <p className="text-sm font-medium">{notice.title}</p>
      <p className="mt-1">{notice.text}</p>
      <Link to="/app/wa" className={LINK}>
        {notice.action}
      </Link>
    </div>
  );
}

function FailureNotice({
  failures,
  onSendAgain,
  onDismiss,
}: {
  failures: SentMessage[];
  onSendAgain: (f: SentMessage) => void;
  onDismiss: () => void;
}) {
  const [first] = failures;
  if (!first) return null;
  const single = failures.length === 1;
  const { title, cause, advice } = describeFailure(first);
  const doubt = failures.some((f) => f.mayHaveSent);

  return (
    <div
      role="status"
      className="mb-4 border-l-2 border-accent-warm bg-accent-warm-soft px-4 py-3 text-[13px] text-ink"
    >
      <p className="break-words text-sm font-medium">
        {single
          ? title
          : `${failures.length} messages ${doubt ? 'may not have been sent' : 'were not sent'}.`}
      </p>
      {single && (
        <>
          <p className="mt-1 break-words">{cause}</p>
          {advice && <p className="mt-1">{advice}</p>}
          <p className="mt-1 truncate text-ink-soft">{first.messageTextSnapshot}</p>
        </>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!single && (
          // Looking at the list counts as having seen them.
          <Link to="/app/schedule?tab=failed" onClick={onDismiss} className={`${LINK} mr-2`}>
            See which ones
          </Link>
        )}
        {single && advice && (
          <a
            href={chatUrl(first.recipientJid)}
            target="_blank"
            rel="noreferrer"
            className={buttonClass('secondary')}
          >
            Open the chat
          </a>
        )}
        {single && (
          <Button
            variant={advice ? 'ghost' : 'secondary'}
            onClick={() => onSendAgain(first)}
          >
            Send again
          </Button>
        )}
        <Button variant="ghost" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
