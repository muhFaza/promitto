import { useState } from 'react';
import { ApiError } from '../api/client';
import * as schedulerApi from '../api/scheduler';
import { repeatProblem, useCronPreview } from '../hooks/useCronPreview';
import { useNow } from '../hooks/useNow';
import { clock } from '../lib/clock';
import { formatFriendly } from '../lib/dates';
import { changesTo, fieldsOf, mergeInto, type EditFields } from '../lib/edit';
import { errorText } from '../lib/error-text';
import { LABEL, MAX_TEXT, TEXTAREA } from '../lib/field-styles';
import { jidToPhone, nameOf } from '../lib/phone';
import { buildCron, repeatWords } from '../lib/recurrence';
import type { ScheduledMessage } from '../lib/types';
import { stillAsShown } from '../lib/when';
import { useUiStore } from '../stores/ui';
import { RepeatFields } from './RepeatFields';
import { Button } from './ui/Button';
import { Modal } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { WhenField } from './WhenField';

type Props = {
  message: ScheduledMessage | null;
  timezone: string;
  onClose: () => void;
  onSaved: () => void;
};

/** Enough to recognise it. */
const quote = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text);

export function EditScheduleModal({ message, ...rest }: Props) {
  if (!message) return null;
  // Keyed, so every field starts from the message being opened.
  return <EditForm key={message.id} message={message} {...rest} />;
}

function EditForm({
  message,
  timezone: userTimezone,
  onClose,
  onSaved,
}: Props & { message: ScheduledMessage }) {
  // The message as the server had it when it was opened, or when it turned out to
  // have changed since.
  const [base, setBase] = useState(message);
  const [fields, setFields] = useState(() => fieldsOf(message));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pushToast = useUiStore((s) => s.pushToast);
  const now = useNow();
  const phone = jidToPhone(message.recipientJid);
  const name = nameOf(message.recipientNameSnapshot, message.recipientJid);

  const { messageText, when, repeat } = fields;
  const change = (f: Partial<EditFields>) => setFields((all) => ({ ...all, ...f }));
  const { to, was } = changesTo(base, fields);
  const changed = Object.keys(to).length > 0 || when === null;

  const once = base.scheduleType === 'once';
  // A recurring message keeps the zone it was created in, and the server saves
  // it in that zone, so the controls and the preview have to use it too.
  const timezone = once ? userTimezone : base.timezone;
  const preview = useCronPreview(once ? null : buildCron(repeat), timezone);

  const missing: string[] = [];
  if (messageText.trim() === '') missing.push('write a message');
  if (messageText.length > MAX_TEXT) missing.push(`cut the message to ${MAX_TEXT} characters`);
  if (once) {
    if (when === null) missing.push('pick a date and time');
    // Left alone, the time isn't sent. That lets the text of a message that is
    // already due (held while WhatsApp is offline) be fixed without moving it.
    else if (to.nextRunAt !== undefined && when <= now) {
      missing.push("pick a time that hasn't passed");
    }
  } else {
    const problem = repeatProblem(repeat, preview);
    if (problem) missing.push(problem);
  }
  const canSave = missing.length === 0;

  function close() {
    if (!changed || confirm('Discard your changes?')) onClose();
  }

  /** Show what it is now, keeping what was changed here. */
  async function takeOverChanges() {
    const fresh = await schedulerApi.get(base.id);
    setFields((f) => mergeInto(fresh, base, f));
    setBase(fresh);
    const theirs = [
      fresh.messageText !== base.messageText && `The text is now: “${quote(fresh.messageText)}”.`,
      once &&
        fresh.nextRunAt !== base.nextRunAt &&
        `The time is now: ${formatFriendly(fresh.nextRunAt, timezone)}.`,
      fresh.cronExpression !== base.cronExpression &&
        `It now repeats: ${repeatWords(fresh.cronExpression ?? '')}.`,
    ].filter(Boolean);
    setError(
      `This message was changed on another device. ${theirs.join(' ')} Your change is not saved yet. Press Save again to use your version.`,
    );
  }

  async function handleSave() {
    if (!canSave || busy) return;
    if (!changed) {
      onClose();
      return;
    }
    if (to.nextRunAt !== undefined && !stillAsShown(to.nextRunAt, timezone, now, clock.refresh())) {
      setError('It is a new day now, so the time has changed. Check it. Then save again.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await schedulerApi.update(base.id, { ...to, was });
      const textKept = to.messageText === undefined && saved.messageText !== base.messageText;
      pushToast({
        message: saved.mayHaveSent
          ? 'Saved. But the old version may have been sent already. Look in the chat.'
          : [
              'Saved.',
              saved.nextRunAt > Date.now() &&
                `${once ? 'It will be sent' : 'Next'}: ${formatFriendly(saved.nextRunAt, timezone)}.`,
              textKept && 'The text is the new one from your other device.',
            ]
              .filter(Boolean)
              .join(' '),
        level: 'success',
      });
      onSaved();
      onClose();
    } catch (err) {
      try {
        if (!(err instanceof ApiError) || err.code !== 'changed_elsewhere') throw err;
        await takeOverChanges();
      } catch (err2) {
        setError(errorText(err2));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={close} busy={busy} title="Edit message">
      <div className="space-y-5">
        <div>
          <div className={LABEL}>To</div>
          <div className="text-sm font-medium text-ink">{name}</div>
          {name !== phone && <div className="font-mono text-[12px] text-ink-muted">{phone}</div>}
        </div>

        <div>
          <label htmlFor="edit-message" className={LABEL}>
            Message
          </label>
          <textarea
            id="edit-message"
            className={TEXTAREA}
            rows={4}
            value={messageText}
            onChange={(e) => change({ messageText: e.target.value })}
            disabled={busy}
          />
        </div>

        {once ? (
          <WhenField
            value={when}
            onChange={(ms) => change({ when: ms })}
            timezone={timezone}
            now={now}
            disabled={busy}
            pastNote={
              to.nextRunAt !== undefined
                ? undefined
                : 'It will be sent as soon as WhatsApp is connected.'
            }
          />
        ) : (
          <RepeatFields
            value={repeat}
            onChange={(r) => change({ repeat: r })}
            timezone={timezone}
            now={now}
            preview={preview}
            disabled={busy}
          />
        )}

        <div className="border-t border-rule pt-4">
          {error && (
            <p role="alert" className="mb-3 break-words text-[13px] text-accent-warm">
              {error}
            </p>
          )}
          {!canSave && (
            <p id="edit-missing" className="mb-3 text-[13px] text-ink-soft">
              To save: {missing.join(', ')}.
            </p>
          )}
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button
              onClick={() => void handleSave()}
              disabled={!canSave || busy}
              aria-describedby={canSave ? undefined : 'edit-missing'}
            >
              {busy ? <Spinner size={16} /> : 'Save'}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
