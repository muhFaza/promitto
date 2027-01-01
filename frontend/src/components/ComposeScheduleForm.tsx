import { useEffect, useRef, useState, type FormEvent } from 'react';
import { repeatProblem, useCronPreview } from '../hooks/useCronPreview';
import { useNow } from '../hooks/useNow';
import { isUnchanged, type Recipient } from '../lib/attempt';
import { clock } from '../lib/clock';
import { chip, LABEL, MAX_TEXT, TEXTAREA } from '../lib/field-styles';
import { buildCron, defaultRepeat } from '../lib/recurrence';
import { submitDraft } from '../lib/submit';
import { defaultSendTime, quickTimes, stillAsShown } from '../lib/when';
import { useAuthStore } from '../stores/auth';
import { useComposeStore } from '../stores/compose';
import { useContactsStore } from '../stores/contacts';
import { useScheduleStore } from '../stores/schedule';
import { useUiStore } from '../stores/ui';
import { ContactPicker } from './ContactPicker';
import { ContactQuickPick } from './ContactQuickPick';
import { RepeatFields, RepeatSummary } from './RepeatFields';
import { Button } from './ui/Button';
import { Modal } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { WhenField } from './WhenField';

const PENDING_WARNING_THRESHOLD = 10;
// The counter only matters once the limit is in sight.
const COUNTER_FROM = 3000;
const CHANGE_RECIPIENT_ID = 'compose-change-recipient';

type Props = {
  onCreated?: () => void;
};

export function ComposeScheduleForm({ onCreated }: Props) {
  const tz = useAuthStore((s) => s.user?.timezone) ?? 'UTC';
  const pushToast = useUiStore((s) => s.pushToast);
  const compose = useComposeStore();
  const { recipient, messageText, kind, resendOf, attempt, sending, note } = compose;
  const hasRecent = useContactsStore((s) => s.recent.length > 0);
  const pendingCount = useScheduleStore((s) => s.pending);

  const now = useNow();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const messageRef = useRef<HTMLTextAreaElement | null>(null);

  // Something that should have gone out already is wanted soon, not tomorrow.
  const defaultWhen = () => (resendOf ? quickTimes(now, tz)[0]!.ms : defaultSendTime(now, tz));
  const when = compose.when === 'empty' ? null : (compose.when ?? defaultWhen());
  const repeat = compose.repeat ?? defaultRepeat(tz, now);
  const cron = buildCron(repeat);
  const preview = useCronPreview(kind === 'recurring' ? cron : null, tz);

  const missing: string[] = [];
  if (!recipient) missing.push('choose who it goes to');
  if (messageText.trim() === '') missing.push('write a message');
  if (messageText.length > MAX_TEXT) missing.push(`cut the message to ${MAX_TEXT} characters`);
  if (kind === 'once') {
    if (when === null) missing.push('pick a date and time');
    else if (when <= now) missing.push("pick a time that hasn't passed");
  } else {
    const problem = repeatProblem(repeat, preview);
    if (problem) missing.push(problem);
  }
  const canSubmit = missing.length === 0;

  // It was settled while the dialog was open, so there is nothing left to confirm.
  const confirming = confirmOpen && canSubmit;
  useEffect(() => {
    if (!canSubmit) setConfirmOpen(false);
  }, [canSubmit]);

  function pickRecipient(r: Recipient | null) {
    compose.setRecipient(r);
    if (!r) return;
    // The control just used is about to unmount, so focus has to go somewhere.
    // Writing comes next; focusing inside the tap is what opens a phone's keyboard.
    if (messageText.trim() === '') messageRef.current?.focus();
    else setTimeout(() => document.getElementById(CHANGE_RECIPIENT_ID)?.focus(), 0);
  }

  /** False, and the right time on screen, when what is there now is outdated. */
  function isTimeCurrent(): boolean {
    const first = kind === 'once' ? when : preview.runs.find((r) => r > now);
    // Without a preview there is no time on screen to be wrong about.
    if (first == null) return true;
    const fresh = clock.refresh();
    if (stillAsShown(first, tz, now, fresh)) return true;
    pushToast({
      message:
        first <= fresh
          ? 'That time has just passed. Check the time. Then press Schedule again.'
          : 'It is a new day now, so the time has changed. Check it. Then press Schedule again.',
      level: 'error',
    });
    return false;
  }

  async function submit() {
    if (!recipient || !canSubmit || !isTimeCurrent()) return;
    const common = { recipientJid: recipient.jid, messageText, timezone: tz };
    const done = await submitDraft(
      kind === 'once'
        ? { ...common, scheduleType: 'once', nextRunAt: when! }
        : { ...common, scheduleType: 'recurring', cronExpression: cron! },
      kind === 'once' ? { when, repeat: null } : { when: null, repeat },
    );
    if (!done) return;
    setConfirmOpen(false);
    onCreated?.();
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || sending) return;
    if (kind === 'recurring') {
      // What gets confirmed is what gets sent, even if the clock moves on.
      compose.setRepeat(repeat);
      setConfirmOpen(true);
      return;
    }
    void submit();
  }

  let status = '';
  if (attempt && sending && !isUnchanged(compose, attempt)) {
    status = `Your message to ${attempt.recipientName} is still being scheduled. Please wait.`;
  } else if (attempt && !sending) {
    status =
      'The connection broke while scheduling. Promitto is checking if it worked. You can also press Schedule again. It won’t be scheduled twice.';
  }

  return (
    <>
      <form onSubmit={handleSubmit} noValidate className="space-y-6">
        <div className="space-y-4">
          <ContactPicker
            value={recipient}
            onChange={pickRecipient}
            browseOnFocus={!hasRecent}
            changeButtonId={CHANGE_RECIPIENT_ID}
          />
          {/* Out of the way once someone is chosen, so the message is next. */}
          {!recipient && <ContactQuickPick onSelect={pickRecipient} />}
        </div>

        <div>
          <label htmlFor="compose-message" className={LABEL}>
            Message
          </label>
          <textarea
            id="compose-message"
            ref={messageRef}
            value={messageText}
            onChange={(e) => compose.setMessageText(e.target.value)}
            rows={4}
            className={TEXTAREA}
            placeholder="What should it say?"
            aria-describedby="compose-message-count"
          />
          <p
            id="compose-message-count"
            className={`text-[13px] ${
              messageText.length > MAX_TEXT ? 'text-accent-warm' : 'text-ink-muted'
            }`}
          >
            {messageText.length >= COUNTER_FROM &&
              `${messageText.length} of ${MAX_TEXT} characters`}
          </p>
        </div>

        <fieldset>
          <legend className={LABEL}>How often</legend>
          <div className="grid grid-cols-2 gap-2 sm:max-w-xs">
            {(
              [
                ['once', 'Once'],
                ['recurring', 'Repeat'],
              ] as const
            ).map(([value, label]) => (
              <label
                key={value}
                className={`${chip(kind === value)} cursor-pointer focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent`}
              >
                <input
                  type="radio"
                  name="compose-type"
                  value={value}
                  checked={kind === value}
                  onChange={() => compose.setKind(value)}
                  className="sr-only"
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>

        {kind === 'once' ? (
          <WhenField value={when} onChange={compose.setWhen} timezone={tz} now={now} />
        ) : (
          <RepeatFields
            value={repeat}
            onChange={compose.setRepeat}
            timezone={tz}
            now={now}
            preview={preview}
          />
        )}

        {pendingCount >= PENDING_WARNING_THRESHOLD && (
          <p className="border-l-2 border-amber-soft bg-amber-soft-bg px-4 py-3 text-[13px] text-ink">
            You already have {pendingCount} messages waiting. If you send many messages at once,
            WhatsApp may block your number.
          </p>
        )}

        <div role="status">
          {(note || status) && (
            <p className="border-l-2 border-amber-soft bg-amber-soft-bg px-4 py-3 text-[13px] text-ink">
              {note ?? status}
            </p>
          )}
        </div>

        <div className="border-t border-rule pt-5 sm:flex sm:flex-row-reverse sm:items-center sm:justify-between sm:gap-4">
          <Button
            type="submit"
            disabled={!canSubmit || sending}
            aria-describedby="compose-missing"
            className="w-full sm:w-auto"
          >
            {sending ? <Spinner /> : 'Schedule'}
          </Button>
          <p id="compose-missing" className="mt-2 text-[13px] text-ink-soft sm:mt-0">
            {!canSubmit && `To schedule: ${missing.join(', ')}.`}
          </p>
        </div>
      </form>

      <Modal
        open={confirming}
        onClose={() => setConfirmOpen(false)}
        busy={sending}
        title="Start repeating this?"
      >
        <div className="space-y-5">
          <div>
            <div className={LABEL}>To</div>
            <p className="break-words text-sm font-medium text-ink">{recipient?.displayName}</p>
          </div>
          <div>
            <div className={LABEL}>Message</div>
            <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border border-rule bg-paper px-3 py-2 text-sm text-ink">
              {messageText}
            </p>
          </div>
          {cron && <RepeatSummary cron={cron} runs={preview.runs} timezone={tz} now={now} />}
          <p className="text-[13px] text-ink-soft">It keeps going until you cancel it.</p>
          <div className="flex justify-end gap-2 border-t border-rule pt-4">
            <Button variant="secondary" onClick={() => setConfirmOpen(false)} disabled={sending}>
              Back
            </Button>
            <Button onClick={() => void submit()} disabled={sending}>
              {sending ? <Spinner /> : 'Start repeating'}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
