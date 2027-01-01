import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import * as schedulerApi from '../api/scheduler';
import type { ScheduleCounts, TabStatus } from '../api/scheduler';
import { EditScheduleModal } from '../components/EditScheduleModal';
import { MessageRow, type RowDetail, type RowNote } from '../components/MessageRow';
import { Button } from '../components/ui/Button';
import { buttonClass } from '../components/ui/button-class';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { Input } from '../components/ui/Input';
import { ListEmpty, ListError, ListLoading, ShowMore } from '../components/ui/ListParts';
import { useDebounced } from '../hooks/useDebounced';
import { useList, type Page } from '../hooks/useList';
import { useNow } from '../hooks/useNow';
import { useStartMessage } from '../hooks/useStartMessage';
import { useSteadyRows } from '../hooks/useSteadyRows';
import { cn } from '../lib/cn';
import { formatCountdown, formatFriendly } from '../lib/dates';
import { chatUrl, jidToPhone, nameOf } from '../lib/phone';
import { errorText } from '../lib/error-text';
import { describeRepeat } from '../lib/recurrence';
import { causeOf, CONFIRMED_SINCE, describeFailure, rawError } from '../lib/send-errors';
import type { ScheduledMessage, SentMessage } from '../lib/types';
import { useAuthStore } from '../stores/auth';
import { useUiStore } from '../stores/ui';
import { useWaStore } from '../stores/wa';

const TAB_LABELS: Record<TabStatus, string> = {
  upcoming: 'Upcoming',
  recurring: 'Repeating',
  history: 'Sent',
  failed: 'Failed',
};

const TAB_IDS = Object.keys(TAB_LABELS) as TabStatus[];

// How long taps on rows are ignored after rows have moved.
const QUIET_MS = 800;

const EMPTY_TITLES: Record<TabStatus, string> = {
  upcoming: 'Nothing scheduled',
  recurring: 'No repeating messages',
  history: 'Nothing sent yet',
  failed: 'No failed messages',
};

type Row =
  | { id: string; kind: 'scheduled' | 'stopped'; m: ScheduledMessage }
  | { id: string; kind: 'sent'; m: SentMessage };

async function fetchPage(
  tab: string,
  q: string,
  prev: Page<Row, ScheduleCounts> | null,
  limit: number,
): Promise<Page<Row, ScheduleCounts>> {
  const r = await schedulerApi.list(tab as TabStatus, {
    q,
    limit,
    cursor: prev?.cursor ?? undefined,
  });
  const items: Row[] =
    r.kind === 'scheduled'
      ? [
          ...r.items.map((m) => ({ id: m.id, kind: 'scheduled' as const, m })),
          ...(r.stopped ?? []).map((m) => ({ id: m.id, kind: 'stopped' as const, m })),
        ]
      : r.items.map((m) => ({ id: m.id, kind: 'sent', m }));
  return { items, hasMore: r.hasMore, cursor: r.nextCursor, meta: r.counts };
}

export function Schedule() {
  const tz = useAuthStore((s) => s.user?.timezone) ?? 'UTC';
  const waConnected = useWaStore((s) => s.known && !s.streamStale && s.status === 'connected');
  const pushToast = useUiStore((s) => s.pushToast);
  const startMessage = useStartMessage();
  const navigate = useNavigate();
  const now = useNow();

  const [params, setParams] = useSearchParams();
  const tab = TAB_IDS.find((t) => t === params.get('tab')) ?? 'upcoming';
  // Replace, so Back leaves the page instead of walking through the tabs.
  const setTab = (t: TabStatus) => setParams({ tab: t }, { replace: true });

  const [search, setSearch] = useState('');
  const settledSearch = useDebounced(search.trim());
  const searchable = tab === 'history' || tab === 'failed';
  const query = searchable ? settledSearch : '';

  const list = useList(fetchPage, tab, query);
  const { items, reload, refresh } = list;
  const [editing, setEditing] = useState<ScheduledMessage | null>(null);
  const [cancelling, setCancelling] = useState<ScheduledMessage | null>(null);
  const [deleting, setDeleting] = useState<ScheduledMessage | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  // Rows change places when an action is done, and a second tap would land on the
  // next one. So the list ignores taps meanwhile, and for a moment after.
  const quietUntil = useRef(0);
  const settle = () => {
    quietUntil.current = Date.now() + QUIET_MS;
  };
  const onRow = (act: () => void) => () => {
    if (resumingId === null && Date.now() >= quietUntil.current) act();
  };
  // Cancelled repeating messages come with the active ones, but sit below them.
  const live = items?.filter((r) => r.kind !== 'stopped') ?? [];
  const stopped = items?.filter((r) => r.kind === 'stopped') ?? [];

  // An Undo can be pressed after a change of tab, and must reload that one.
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });

  // Every half minute, and as soon as the app is back in front: messages are sent,
  // WhatsApp confirms them, and another device changes things. Rows only change
  // places while nobody is touching the page.
  const asking = editing !== null || cancelling !== null || deleting !== null;
  const steady = useSteadyRows(panelRef);
  const quietly = useCallback(async () => {
    if (document.visibilityState !== 'visible' || asking || resumingId !== null) return;
    if (await refresh(steady)) quietUntil.current = Date.now() + QUIET_MS;
  }, [asking, resumingId, refresh, steady]);
  const quietlyRef = useRef(quietly);
  useEffect(() => {
    quietlyRef.current = quietly;
  });
  useEffect(() => void quietlyRef.current(), [now]);

  // Active again, so it was resumed or put back somewhere else.
  const dropActionsFor = useUiStore((s) => s.dropActionsFor);
  useEffect(() => {
    items?.forEach((r) => r.kind === 'scheduled' && dropActionsFor(r.id));
  }, [items, dropActionsFor]);

  function compose(
    jid: string,
    displayName: string,
    messageText: string,
    resendOf: string | null = null,
  ) {
    startMessage({ jid, displayName: nameOf(displayName, jid), phone: jidToPhone(jid) }, messageText, resendOf);
  }

  /** One that may have arrived is looked up again first, and never sent again lightly. */
  async function sendAgain(m: SentMessage) {
    if (m.status === 'failed' && m.mayHaveSent) {
      await refresh(() => true);
      if (!list.peek().some((r) => r.id === m.id)) {
        pushToast({ message: CONFIRMED_SINCE, level: 'success' });
        return;
      }
      if (
        !confirm(
          'Look in the chat first. If your message is already there, they get it twice. Send it again?',
        )
      ) {
        return;
      }
    }
    compose(
      m.recipientJid,
      m.recipientName,
      m.messageTextSnapshot,
      m.status === 'failed' ? m.id : null,
    );
  }

  const focusPanel = () => panelRef.current?.focus({ preventScroll: true });

  const toastError = (err: unknown) => pushToast({ message: errorText(err), level: 'error' });

  function toastNext(word: string, m: ScheduledMessage) {
    const next = `${m.scheduleType === 'once' ? 'It will be sent' : 'Next'}: ${formatFriendly(m.nextRunAt, tz)}`;
    pushToast({
      message: `${word} ${m.nextRunAt > Date.now() ? next : 'It will be sent soon.'}`,
      level: 'success',
    });
  }

  async function cancel(m: ScheduledMessage) {
    const { canUndo, mayHaveSent } = await schedulerApi.cancel(m.id);
    const name = nameOf(m.recipientNameSnapshot, m.recipientJid);
    dropActionsFor(m.id);
    pushToast({
      message: mayHaveSent
        ? `Your message to ${name} is cancelled. But it may have been sent already. Look in the chat.`
        : `Your message to ${name} is cancelled.`,
      level: 'success',
      ...(canUndo && {
        about: m.id,
        action: { label: 'Undo', run: () => undoCancel(m.id) },
        returnFocus: () => panelRef.current,
      }),
    });
    list.setItems((rows) => rows.filter((r) => r.id !== m.id));
    settle();
    void reload();
  }

  async function undoCancel(id: string) {
    try {
      toastNext('Your message is back.', await schedulerApi.undoCancel(id));
    } catch (err) {
      toastError(err);
      // No answer, so it may be worth another try.
      if (!(err instanceof ApiError) || err.status === 0 || err.status >= 500) throw err;
    }
    void reloadRef.current();
  }

  async function resume(id: string) {
    setResumingId(id);
    try {
      const m = await schedulerApi.resume(id);
      dropActionsFor(id);
      toastNext('It repeats again.', m);
      // The row stays where it is until the list has it in its new place.
      await reloadRef.current();
      // The button that was pressed is gone.
      focusPanel();
    } catch (err) {
      toastError(err);
      void reloadRef.current();
    }
    settle();
    setResumingId(null);
  }

  const tabRefs = useRef<Partial<Record<TabStatus, HTMLButtonElement | null>>>({});

  function onTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const idx = TAB_IDS.indexOf(tab);
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_IDS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_IDS.length) % TAB_IDS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TAB_IDS.length - 1;
    else return;
    e.preventDefault();
    const next = TAB_IDS[nextIdx];
    setTab(next);
    tabRefs.current[next]?.focus();
  }

  return (
    <>
      <main className="mx-auto max-w-5xl px-4 pb-24 pt-10 sm:px-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-4xl italic leading-none text-ink">Scheduled</h1>
            <p className="mt-3 text-sm text-ink-soft">All times are in {tz}.</p>
          </div>
          <Button variant="secondary" onClick={() => navigate('/app#compose')}>
            New message
          </Button>
        </header>

        <div
          role="tablist"
          aria-label="Scheduled messages"
          onKeyDown={onTabKeyDown}
          className="mt-8 flex flex-wrap border-b border-rule"
        >
          {TAB_IDS.map((t) => {
            const active = tab === t;
            const n = t === 'upcoming' || t === 'recurring' ? list.meta?.[t] : undefined;
            return (
              <button
                key={t}
                type="button"
                role="tab"
                id={`schedule-tab-${t}`}
                aria-selected={active}
                // Only the active panel is rendered, so pointing an inactive
                // tab at a non-existent id would be a dangling reference.
                {...(active ? { 'aria-controls': `schedule-panel-${t}` } : {})}
                tabIndex={active ? 0 : -1}
                ref={(el) => {
                  tabRefs.current[t] = el;
                }}
                onClick={() => setTab(t)}
                className={cn(
                  // Wraps when it doesn't fit, so no tab is ever out of sight. On
                  // the narrowest phones that is two by two.
                  'min-h-[44px] flex-auto whitespace-nowrap border-b-2 px-2 text-sm transition-colors -outline-offset-2 hover:text-ink max-[359px]:basis-1/2 sm:flex-none sm:px-4',
                  active
                    ? 'border-ink font-medium text-ink'
                    : 'border-transparent text-ink-muted',
                )}
              >
                {TAB_LABELS[t]}
                {n ? <span className="ml-1 text-[13px] text-ink-muted">{n}</span> : null}
              </button>
            );
          })}
        </div>

        <section
          ref={panelRef}
          role="tabpanel"
          id={`schedule-panel-${tab}`}
          aria-labelledby={`schedule-tab-${tab}`}
          aria-busy={list.loading}
          // Keeps the panel reachable from the tablist even when its content is
          // an empty state with nothing else focusable inside it.
          tabIndex={0}
          // useSteadyRows does this, also where browsers don't.
          className="[overflow-anchor:none]"
        >
          {searchable && (
            <div className="pt-4">
              <Input
                type="search"
                aria-label={`Search ${TAB_LABELS[tab].toLowerCase()} messages`}
                placeholder="Name, number or message"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                maxLength={schedulerApi.MAX_SEARCH}
                className="max-w-sm"
              />
              <p role="status" className="h-5 pt-1 text-[12px] text-ink-muted">
                {items && list.loading && list.itemsQuery !== query ? 'Searching…' : ''}
              </p>
            </div>
          )}

          {list.error && (
            <ListError
              title={items ? 'Couldn’t update this list' : 'Couldn’t load this list'}
              message={list.error.message}
              busy={list.loading || list.loadingMore}
              onRetry={() => void list.retry()}
            />
          )}

          {items === null ? (
            !list.error && <ListLoading />
          ) : live.length === 0 ? (
            // An old empty answer says nothing about a load that just failed.
            !list.error && (
              <ListEmpty
                title={
                  list.itemsQuery
                    ? `No messages match “${list.itemsQuery}”`
                    : EMPTY_TITLES[tab]
                }
              />
            )
          ) : (
            <>
              <ul>
                {live.map((r) =>
                  r.kind !== 'sent' ? (
                    <ScheduledRow
                      key={r.id}
                      m={r.m}
                      tz={tz}
                      now={now}
                      waConnected={waConnected}
                      onEdit={onRow(() => setEditing(r.m))}
                      onDuplicate={onRow(() =>
                        compose(r.m.recipientJid, r.m.recipientNameSnapshot, r.m.messageText),
                      )}
                      onCancel={onRow(() => setCancelling(r.m))}
                    />
                  ) : (
                    <SentRow
                      key={r.id}
                      m={r.m}
                      tz={tz}
                      now={now}
                      onSendAgain={onRow(() => void sendAgain(r.m))}
                    />
                  ),
                )}
              </ul>
              {list.hasMore && (
                <ShowMore busy={list.loadingMore} onClick={() => void list.loadMore()} />
              )}
            </>
          )}

          {stopped.length > 0 && (
            <section aria-labelledby="stopped-heading" className="mt-10">
              <h2 id="stopped-heading" className="text-sm font-medium text-ink-muted">
                Cancelled
              </h2>
              <ul className="mt-2 border-t border-rule">
                {stopped.map(
                  (r) =>
                    r.kind === 'stopped' && (
                      <StoppedRow
                        key={r.id}
                        m={r.m}
                        tz={tz}
                        now={now}
                        busy={resumingId === r.id}
                        onResume={onRow(() => void resume(r.id))}
                        onDelete={onRow(() => setDeleting(r.m))}
                      />
                    ),
                )}
              </ul>
            </section>
          )}
        </section>
      </main>

      <EditScheduleModal
        message={editing}
        timezone={tz}
        onClose={() => setEditing(null)}
        onSaved={() => {
          if (editing) dropActionsFor(editing.id);
          setEditing(null);
          void reload();
        }}
      />

      {cancelling && (
        <ConfirmModal
          title={
            cancelling.scheduleType === 'recurring'
              ? 'Cancel this repeating message?'
              : 'Cancel this message?'
          }
          confirmLabel="Cancel message"
          cancelLabel="Keep it"
          // Undo comes and goes, so it gets focus while it is there.
          fallbackFocus={() =>
            document.querySelector<HTMLElement>('[data-toast-action]') ?? panelRef.current
          }
          onClose={() => setCancelling(null)}
          onConfirm={() => cancel(cancelling)}
        >
          <p>
            To{' '}
            <span className="font-medium text-ink">
              {nameOf(cancelling.recipientNameSnapshot, cancelling.recipientJid)}
            </span>
            {cancelling.cronExpression ? `. ${repeatText(cancelling, tz)}. Next: ` : ', '}
            {formatFriendly(cancelling.nextRunAt, tz, now)}
          </p>
          <MessageQuote text={cancelling.messageText} />
          {cancelling.scheduleType === 'recurring' ? (
            <p>It stops repeating. You can start it again or delete it later. You find it below, under Cancelled.</p>
          ) : (
            cancelling.nextRunAt <= now && <p>Its time has come, so it may be sent already.</p>
          )}
        </ConfirmModal>
      )}

      {deleting && (
        <ConfirmModal
          title="Delete this message for good?"
          confirmLabel="Delete for good"
          cancelLabel="Keep it"
          fallbackFocus={panelRef}
          onClose={() => {
            setDeleting(null);
            // It may have failed because another device was first.
            void reload();
          }}
          onConfirm={async () => {
            await schedulerApi.deleteStopped(deleting.id);
            dropActionsFor(deleting.id);
            pushToast({ message: 'Message deleted', level: 'success' });
            list.setItems((rows) => rows.filter((r) => r.id !== deleting.id));
            settle();
            void reload();
          }}
        >
          <p>
            To{' '}
            <span className="font-medium text-ink">
              {nameOf(deleting.recipientNameSnapshot, deleting.recipientJid)}
            </span>
            {`. ${repeatText(deleting, tz)}`}
          </p>
          <MessageQuote text={deleting.messageText} />
          <p>You can’t undo this. Messages that were already sent stay under Sent.</p>
        </ConfirmModal>
      )}
    </>
  );
}

function MessageQuote({ text }: { text: string }) {
  return (
    <blockquote className="line-clamp-6 whitespace-pre-wrap break-words border-l-2 border-rule-strong pl-3 text-ink">
      {text}
    </blockquote>
  );
}

const repeatText = (m: ScheduledMessage, tz: string) =>
  describeRepeat(m.cronExpression ?? '', m.timezone, tz);

function ScheduledRow({
  m,
  tz,
  now,
  waConnected,
  onEdit,
  onDuplicate,
  onCancel,
}: {
  m: ScheduledMessage;
  tz: string;
  now: number;
  waConnected: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onCancel: () => void;
}) {
  const repeats = m.scheduleType === 'recurring';
  const notes: RowNote[] = [];
  if (repeats) notes.push({ text: repeatText(m, tz) });
  if (m.nextRunAt <= now) {
    // Connected, a due message is only waiting its turn (up to a minute or so).
    // One that failed says more about itself below.
    if (!waConnected) notes.push({ text: 'Waiting for WhatsApp', tone: 'warning' });
    else if (m.retryCount === 0) notes.push({ text: 'Will be sent soon' });
  }
  if (m.retryCount > 0) {
    notes.push({
      text: `It didn’t work yet. ${causeOf(m.lastError)} Promitto will try again.`,
      tone: 'danger',
    });
  } else if (repeats && m.lastStatus === 'failed') {
    notes.push({ text: `The last one failed. ${causeOf(m.lastError)}`, tone: 'danger' });
  }

  const details: RowDetail[] = [['Phone', jidToPhone(m.recipientJid)]];
  if (m.nextRunAt > now) {
    details.push([repeats ? 'Next' : 'Will be sent', formatCountdown(m.nextRunAt, now, tz)]);
  }
  if (m.lastRunAt) {
    details.push([
      m.lastStatus === 'failed' ? 'Last failed' : 'Last sent',
      formatFriendly(m.lastRunAt, tz, now),
    ]);
  }
  details.push(['Created', formatFriendly(m.createdAt, tz, now)]);

  return (
    <MessageRow
      id={m.id}
      name={nameOf(m.recipientNameSnapshot, m.recipientJid)}
      time={formatFriendly(m.nextRunAt, tz, now)}
      text={m.messageText}
      notes={notes}
      details={details}
      actions={
        <>
          <Button variant="ghost" onClick={onEdit}>
            Edit
          </Button>
          <Button variant="ghost" onClick={onDuplicate}>
            Duplicate
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </>
      }
    />
  );
}

/** A cancelled repeating message. */
function StoppedRow({
  m,
  tz,
  now,
  busy,
  onResume,
  onDelete,
}: {
  m: ScheduledMessage;
  tz: string;
  now: number;
  busy: boolean;
  onResume: () => void;
  onDelete: () => void;
}) {
  const details: RowDetail[] = [['Phone', jidToPhone(m.recipientJid)]];
  if (m.lastRunAt) {
    details.push([
      m.lastStatus === 'failed' ? 'Last failed' : 'Last sent',
      formatFriendly(m.lastRunAt, tz, now),
    ]);
  }
  details.push(['Created', formatFriendly(m.createdAt, tz, now)]);
  return (
    <MessageRow
      quiet
      id={m.id}
      name={nameOf(m.recipientNameSnapshot, m.recipientJid)}
      time={`Cancelled ${formatFriendly(m.updatedAt, tz, now)}`}
      text={m.messageText}
      notes={[{ text: repeatText(m, tz) }]}
      details={details}
      actions={
        <>
          <Button
            variant="ghost"
            aria-label={`Start the message to ${nameOf(m.recipientNameSnapshot, m.recipientJid)} again`}
            // aria-disabled rather than disabled, which would drop keyboard focus.
            aria-disabled={busy}
            onClick={busy ? undefined : onResume}
          >
            {busy ? 'Starting…' : 'Start again'}
          </Button>
          <Button
            variant="ghost"
            aria-label={`Delete the message to ${nameOf(m.recipientNameSnapshot, m.recipientJid)}`}
            onClick={onDelete}
          >
            Delete
          </Button>
        </>
      }
    />
  );
}

/** What WhatsApp said about a sent message: on the row, and explained inside. */
function describeDelivery(
  m: SentMessage,
  tz: string,
  now: number,
): { label: string; detail: string } | null {
  switch (m.delivery) {
    case 'delivered':
      return {
        label: 'Delivered',
        detail: m.deliveryAt
          ? `It arrived on their phone: ${formatFriendly(m.deliveryAt, tz, now)}`
          : 'It arrived on their phone.',
      };
    case 'accepted':
      return {
        label: 'Sent',
        detail:
          'WhatsApp has it, but has not told us that it arrived. Their phone may be off or offline.',
      };
    case 'waiting':
      return {
        label: 'Not confirmed',
        detail:
          'WhatsApp has not confirmed it yet. If this stays, look in the chat.',
      };
    default:
      return null;
  }
}

function SentRow({
  m,
  tz,
  now,
  onSendAgain,
}: {
  m: SentMessage;
  tz: string;
  now: number;
  onSendAgain: () => void;
}) {
  const failed = m.status === 'failed';
  const delivery = failed ? null : describeDelivery(m, tz, now);
  const notes: RowNote[] = [];
  if (delivery) notes.push({ text: delivery.label });
  const failure = failed ? describeFailure(m) : null;
  const raw = failed ? rawError(m.error) : null;
  if (failure) {
    notes.push({
      text: [failure.short, failure.cause, failure.advice].filter(Boolean).join(' '),
      tone: 'danger',
    });
    // Running out of time is logged like an attempt, but nothing was sent.
    const tries = m.attempts - (m.error === 'missed_window' ? 1 : 0);
    if (tries > 0) notes.push({ text: `Tried ${tries === 1 ? 'once' : `${tries} times`}` });
  }
  return (
    <MessageRow
      id={m.id}
      name={m.recipientName}
      time={formatFriendly(m.sentAt, tz, now)}
      text={m.messageTextSnapshot}
      notes={notes}
      details={[
        ['Phone', jidToPhone(m.recipientJid)],
        [failed ? 'Last try' : 'Sent', formatFriendly(m.sentAt, tz, now)],
        ...(raw ? [['WhatsApp said', raw] satisfies RowDetail] : []),
        ...(delivery ? [['Delivery', delivery.detail] satisfies RowDetail] : []),
      ]}
      actions={
        <>
          {/* Looking comes first when it may have arrived. */}
          {failure?.advice && (
            <a
              href={chatUrl(m.recipientJid)}
              target="_blank"
              rel="noreferrer"
              className={buttonClass('ghost', 'text-ink underline underline-offset-4')}
            >
              Open the chat
            </a>
          )}
          <Button variant="ghost" onClick={onSendAgain}>
            Send again
          </Button>
        </>
      }
    />
  );
}
