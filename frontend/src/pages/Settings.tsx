import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import * as contactsApi from '../api/contacts';
import * as settingsApi from '../api/settings';
import { Button } from '../components/ui/Button';
import { Field } from '../components/ui/Field';
import { Input } from '../components/ui/Input';
import { Modal } from '../components/ui/Modal';
import { Select } from '../components/ui/Select';
import { Spinner } from '../components/ui/Spinner';
import { errorText } from '../lib/error-text';
import { useAuthStore } from '../stores/auth';
import { VersionPanel } from '../components/VersionPanel';
import { useContactsStore } from '../stores/contacts';
import { useUiStore } from '../stores/ui';

const RETENTION_OPTIONS = [7, 30, 60, 90, 180];

export function Settings() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const fetchMe = useAuthStore((s) => s.fetchMe);
  const pushToast = useUiStore((s) => s.pushToast);
  const mustChange = user?.mustChangePassword === true;

  const [timezones, setTimezones] = useState<string[]>([]);
  const [tz, setTz] = useState(user?.timezone ?? '');
  const [tzBusy, setTzBusy] = useState(false);

  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  const [retentionBusy, setRetentionBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [contactsBusy, setContactsBusy] = useState(false);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyPw, setHistoryPw] = useState('');
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePw, setDeletePw] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    settingsApi
      .listTimezones()
      .then((r) => setTimezones(r.timezones))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (user) setTz(user.timezone);
  }, [user]);

  async function handleTz(e: FormEvent) {
    e.preventDefault();
    if (tzBusy) return;
    setTzBusy(true);
    try {
      const updated = await settingsApi.changeTimezone(tz);
      setUser(updated);
      pushToast({ message: 'Timezone saved', level: 'success' });
    } catch (err) {
      pushToast({
        message: errorText(err),
        level: 'error',
      });
    } finally {
      setTzBusy(false);
    }
  }

  async function handlePw(e: FormEvent) {
    e.preventDefault();
    // Enter inside a still-enabled field submits even while the button is
    // disabled, so the busy flag has to be checked here, not only on the button.
    if (pwBusy) return;
    setPwError(null);
    if (newPw !== newPw2) {
      setPwError('The two new passwords are not the same.');
      return;
    }
    if (newPw.length < 12) {
      setPwError('Use at least 12 characters.');
      return;
    }
    setPwBusy(true);
    try {
      await settingsApi.changePassword(currentPw, newPw);
      setCurrentPw('');
      setNewPw('');
      setNewPw2('');
      await fetchMe();
      pushToast({
        message: 'Password changed. You are signed out on all other devices.',
        level: 'success',
      });
    } catch (err) {
      setPwError(errorText(err));
    } finally {
      setPwBusy(false);
    }
  }

  async function handleRetention(days: number) {
    setRetentionBusy(true);
    try {
      const updated = await settingsApi.setRetention(days);
      setUser(updated);
      pushToast({ message: `Messages are now kept for ${days} days`, level: 'success' });
    } catch (err) {
      pushToast({
        message: errorText(err),
        level: 'error',
      });
    } finally {
      setRetentionBusy(false);
    }
  }

  async function handleContactSync(enabled: boolean) {
    setSyncBusy(true);
    try {
      const updated = await settingsApi.setContactSync(enabled);
      setUser(updated);
      pushToast({
        message: enabled ? 'Copying contacts is on' : 'Copying contacts is off',
        level: 'success',
      });
    } catch (err) {
      pushToast({
        message: errorText(err),
        level: 'error',
      });
    } finally {
      setSyncBusy(false);
    }
  }

  async function handlePurgeContacts() {
    const ok = window.confirm(
      user?.contactSyncEnabled
        ? 'Delete all contacts that came from WhatsApp? Contacts you added yourself stay. Copying is still on, so the deleted contacts will come back.'
        : 'Delete all contacts that came from WhatsApp? Contacts you added yourself stay.',
    );
    if (!ok) return;
    setContactsBusy(true);
    try {
      const r = await contactsApi.purgeSynced();
      await useContactsStore.getState().load();
      pushToast({
        message: `${r.deleted} ${r.deleted === 1 ? 'contact' : 'contacts'} deleted`,
        level: 'success',
      });
    } catch (err) {
      pushToast({
        message: errorText(err),
        level: 'error',
      });
    } finally {
      setContactsBusy(false);
    }
  }

  function closeHistory() {
    // Closing mid-request would unmount the form and take its error state with
    // it, leaving the outcome nowhere to land.
    if (historyBusy) return;
    setHistoryOpen(false);
    setHistoryPw('');
    setHistoryError(null);
  }

  async function handlePurgeHistory(e: FormEvent) {
    e.preventDefault();
    if (historyBusy) return;
    setHistoryError(null);
    setHistoryBusy(true);
    try {
      await settingsApi.purgeData(historyPw);
      setHistoryPw('');
      setHistoryOpen(false);
      pushToast({
        message: 'Old messages deleted',
        level: 'success',
      });
    } catch (err) {
      setHistoryError(errorText(err));
    } finally {
      setHistoryBusy(false);
    }
  }

  function closeDelete() {
    setDeleteOpen(false);
    setDeletePw('');
    setDeleteConfirm('');
    setDeleteError(null);
  }

  async function handleDeleteAccount(e: FormEvent) {
    e.preventDefault();
    // A second DELETE would land after the session cookies are gone and answer
    // 401, racing the redirect with a failure that never happened.
    if (deleteBusy) return;
    if (deleteConfirm !== 'DELETE' || !deletePw) return;
    setDeleteError(null);
    setDeleteBusy(true);
    try {
      await settingsApi.deleteAccount(deletePw);
      setDeleteOpen(false);
      useAuthStore.getState().signedOut();
      navigate('/login', { replace: true });
    } catch (err) {
      // The only admin can't leave. The server says so, and what to do.
      setDeleteError(errorText(err));
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <>
      <main className="mx-auto max-w-2xl space-y-12 px-6 pb-24 pt-10">
        <header>
          <h1 className="font-display text-4xl italic leading-none text-ink">
            Settings
          </h1>
        </header>

        {mustChange && (
          <div
            className="border-l-2 border-accent-warm bg-amber-soft/30 px-4 py-3 text-[13px] text-ink"
            role="alert"
          >
            <p>First set a new password. Then you can use Promitto.</p>
          </div>
        )}

        <section className={`${mustChange ? 'opacity-40 ' : ''}border-y border-rule py-8`}>
          <h2 className="font-display text-2xl italic text-ink">Timezone</h2>
          <p className="mt-2 max-w-md text-[13px] text-ink-soft">
            The times you pick are in this timezone. If you change it, messages you already
            scheduled stay at their old time.
          </p>
          <form className="mt-6 space-y-4" onSubmit={handleTz}>
            <Field label="Your timezone">
              <Input
                type="text"
                value={tz}
                onChange={(e) => setTz(e.target.value)}
                list="timezones-list"
                placeholder="e.g. Asia/Jakarta"
                disabled={mustChange}
                required
              />
              <datalist id="timezones-list">
                {timezones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </Field>
            <Button
              type="submit"
              disabled={mustChange || tzBusy || !tz || tz === user?.timezone}
            >
              {tzBusy ? <Spinner /> : 'Save timezone'}
            </Button>
          </form>
        </section>

        <section className="border-b border-rule pb-8">
          <h2 className="font-display text-2xl italic text-ink">Password</h2>
          <p className="mt-2 max-w-md text-[13px] text-ink-soft">
            When you change your password, you are signed out on all other devices.
          </p>
          <form className="mt-6 space-y-4" onSubmit={handlePw}>
            <Field label="Current password">
              <Input
                type="password"
                value={currentPw}
                onChange={(e) => setCurrentPw(e.target.value)}
                required
                autoComplete="current-password"
              />
            </Field>
            <Field label="New password">
              <Input
                type="password"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                required
                minLength={12}
                autoComplete="new-password"
              />
            </Field>
            <Field label="New password again">
              <Input
                type="password"
                value={newPw2}
                onChange={(e) => setNewPw2(e.target.value)}
                required
                minLength={12}
                autoComplete="new-password"
              />
            </Field>
            {pwError && (
              <div
                className="border-l-2 border-accent-warm bg-accent-warm-soft/40 px-3 py-2 text-[12px] text-accent-warm"
                role="alert"
              >
                {pwError}
              </div>
            )}
            <Button type="submit" disabled={pwBusy}>
              {pwBusy ? <Spinner /> : 'Change password'}
            </Button>
          </form>
        </section>

        <section className={`${mustChange ? 'opacity-40 ' : ''}border-b border-rule pb-8`}>
          <h2 className="font-display text-2xl italic text-ink">Your data</h2>
          <p className="mt-2 max-w-md text-[13px] text-ink-soft">
            The{' '}
            <Link to="/privacy" className="underline underline-offset-2 hover:text-ink">
              privacy page
            </Link>{' '}
            says what Promitto stores and who can read it.
          </p>

          <div className="mt-6 space-y-3">
            <Field label="Keep old messages for">
              <Select
                value={String(user?.retentionDays ?? 180)}
                disabled={mustChange || retentionBusy}
                onChange={(e) => void handleRetention(Number(e.target.value))}
              >
                {RETENTION_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {d} days
                  </option>
                ))}
              </Select>
            </Field>
            <p className="max-w-md text-[13px] text-ink-soft">
              After this time Promitto deletes messages that were sent, failed or cancelled. You
              can’t keep them longer than 180 days. Cancelled repeating messages stay until you
              delete them.
            </p>
          </div>

          <hr className="my-6" />

          <label className="flex max-w-md items-start gap-3">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              checked={user?.contactSyncEnabled ?? false}
              disabled={mustChange || syncBusy}
              onChange={(e) => void handleContactSync(e.target.checked)}
            />
            <span>
              <span className="block text-[13px] font-medium text-ink">
                Copy contacts from WhatsApp
              </span>
              <span className="mt-1 block text-[13px] text-ink-soft">
                Promitto copies your contacts, your pinned chats, and when you last wrote with
                someone. If you turn this off, it stops copying. What it already has stays.
              </span>
            </span>
          </label>

          <hr className="my-6" />

          <div className="space-y-6">
            <div>
              <p className="max-w-md text-[13px] text-ink-soft">
                This deletes all contacts that came from WhatsApp, with your pins and last chat
                times. Contacts you added yourself stay. Turn off copying first, or the contacts
                come back.
              </p>
              <Button
                variant="secondary"
                className="mt-3 text-accent-warm"
                disabled={mustChange || contactsBusy}
                onClick={() => void handlePurgeContacts()}
              >
                {contactsBusy ? <Spinner /> : 'Delete copied contacts'}
              </Button>
            </div>

            <div>
              <p className="max-w-md text-[13px] text-ink-soft">
                This deletes your sent, failed and cancelled messages now. You can’t undo it.
                Messages that are still waiting stay. Cancelled repeating messages stay too.
              </p>
              {historyOpen ? (
                <form className="mt-3 max-w-sm space-y-4" onSubmit={handlePurgeHistory}>
                  <Field label="Current password">
                    <Input
                      type="password"
                      value={historyPw}
                      onChange={(e) => setHistoryPw(e.target.value)}
                      required
                      autoComplete="current-password"
                    />
                  </Field>
                  {historyError && (
                    <div
                      className="border-l-2 border-accent-warm bg-accent-warm-soft/40 px-3 py-2 text-[12px] text-accent-warm"
                      role="alert"
                    >
                      {historyError}
                    </div>
                  )}
                  <div className="flex gap-2">
                    <Button type="submit" variant="danger" disabled={historyBusy || !historyPw}>
                      {historyBusy ? <Spinner /> : 'Delete old messages'}
                    </Button>
                    <Button variant="ghost" disabled={historyBusy} onClick={closeHistory}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <Button
                  variant="secondary"
                  className="mt-3 text-accent-warm"
                  disabled={mustChange}
                  onClick={() => setHistoryOpen(true)}
                >
                  Delete old messages
                </Button>
              )}
            </div>
          </div>
        </section>

        <section className="border-b border-rule pb-8">
          <h2 className="font-display text-2xl italic text-ink">About Promitto</h2>
          <p className="mt-2 max-w-md text-[13px] text-ink-soft">
            Promitto is open source. Everyone can read its code and run their own copy.
          </p>
          <VersionPanel />
        </section>

        <section className={mustChange ? 'opacity-40' : undefined}>
          <h2 className="font-display text-2xl italic text-ink">Delete your account</h2>
          <p className="mt-2 max-w-md text-[13px] text-ink-soft">
            This deletes everything Promitto has about you. There are no backups. Nobody can bring
            it back, not even the admin.
          </p>
          <Button
            variant="danger"
            className="mt-6"
            disabled={mustChange}
            onClick={() => setDeleteOpen(true)}
          >
            Delete my account
          </Button>
        </section>
      </main>

      <Modal open={deleteOpen} onClose={closeDelete} busy={deleteBusy} title="Delete your account">
        <p className="text-[13px] leading-relaxed text-ink-soft">
          This deletes all of this. You can’t undo it.
        </p>
        <ul className="mt-3 space-y-1.5 border-l-2 border-accent-warm pl-4 text-[13px] text-ink">
          <li>your account</li>
          <li>all your contacts</li>
          <li>all messages that are waiting or repeating</li>
          <li>all messages you sent</li>
          <li>your WhatsApp link</li>
        </ul>
        <p className="mt-3 text-[13px] leading-relaxed text-ink-soft">
          Afterwards, open WhatsApp on your phone and look under Linked devices. Promitto may be
          called Chrome (Mac OS) there. If it is still in the list, remove it. Promitto can only do
          that itself while WhatsApp is connected.
        </p>
        <p className="mt-3 text-[13px] leading-relaxed text-ink-soft">There are no backups.</p>
        <form className="mt-6 space-y-4" onSubmit={handleDeleteAccount}>
          <Field label="Current password">
            <Input
              type="password"
              value={deletePw}
              onChange={(e) => setDeletePw(e.target.value)}
              required
              autoComplete="current-password"
            />
          </Field>
          <Field label="Type DELETE to confirm">
            <Input
              type="text"
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              required
            />
          </Field>
          {deleteError && (
            <div
              className="border-l-2 border-accent-warm bg-accent-warm-soft/40 px-3 py-2 text-[12px] text-accent-warm"
              role="alert"
            >
              {deleteError}
            </div>
          )}
          <div className="flex gap-2">
            <Button
              type="submit"
              variant="danger"
              disabled={deleteBusy || deleteConfirm !== 'DELETE' || !deletePw}
            >
              {deleteBusy ? <Spinner /> : 'Delete my account'}
            </Button>
            <Button variant="ghost" disabled={deleteBusy} onClick={closeDelete}>
              Cancel
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
