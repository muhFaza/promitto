import { useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import * as usersApi from '../api/users';
import { Button } from '../components/ui/Button';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { Field } from '../components/ui/Field';
import { Input } from '../components/ui/Input';
import { ListError, ListLoading } from '../components/ui/ListParts';
import { Modal } from '../components/ui/Modal';
import { Select } from '../components/ui/Select';
import { Spinner } from '../components/ui/Spinner';
import { useList, type Page } from '../hooks/useList';
import { formatFriendly } from '../lib/dates';
import type { UserPublic } from '../lib/types';
import { useAuthStore } from '../stores/auth';
import { useUiStore } from '../stores/ui';

type Reveal = { email: string; url: string; expiresAt: number } | null;

type Ask = { action: 'disable' | 'reset' | 'delete'; user: UserPublic };

const ASK_COPY: Record<Ask['action'], { title: string; confirm: string; body: string }> = {
  disable: {
    title: 'Disable this account?',
    confirm: 'Disable',
    body: 'They are signed out everywhere. They can’t sign in until you enable the account again. Their messages are not sent until then. A message that is more than 6 hours late is skipped.',
  },
  reset: {
    title: 'Reset this password?',
    confirm: 'Reset password',
    body: 'Their password stops working now. You get a new link for them. With it they choose another password.',
  },
  delete: {
    title: 'Delete this account?',
    confirm: 'Delete forever',
    body: 'This also deletes their contacts, their messages and their WhatsApp link. You can’t undo this.',
  },
};

async function fetchPage(): Promise<Page<UserPublic, null>> {
  const { users } = await usersApi.list();
  return { items: users, hasMore: false, meta: null };
}

export function Admin() {
  const currentUser = useAuthStore((s) => s.user);
  const pushToast = useUiStore((s) => s.pushToast);

  const list = useList(fetchPage);
  const { items: users, reload } = list;
  const [createOpen, setCreateOpen] = useState(false);
  const [reveal, setReveal] = useState<Reveal>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const listRef = useRef<HTMLElement>(null);

  async function handleEnable(u: UserPublic) {
    try {
      await usersApi.enable(u.id);
      pushToast({ message: `${u.email} enabled`, level: 'success' });
      await reload();
    } catch (err) {
      pushToast({
        message: err instanceof ApiError ? err.message : 'Couldn’t enable. Check your connection.',
        level: 'error',
      });
    }
  }

  async function handleConfirm({ action, user: u }: Ask) {
    if (action === 'disable') {
      await usersApi.disable(u.id);
      pushToast({ message: `${u.email} disabled`, level: 'success' });
    } else if (action === 'reset') {
      const r = await usersApi.resetPassword(u.id);
      setReveal({ email: u.email, url: r.invite.url, expiresAt: r.invite.expiresAt });
    } else {
      await usersApi.remove(u.id);
      pushToast({ message: `${u.email} deleted`, level: 'success' });
      list.setItems((rows) => rows.filter((r) => r.id !== u.id));
    }
    void reload();
  }

  return (
    <>
      <main className="mx-auto max-w-5xl px-6 pb-24 pt-10">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-4xl italic leading-none text-ink">Users</h1>
            <p className="mt-3 text-sm text-ink-soft">
              Add people, reset passwords, turn accounts off.
            </p>
          </div>
          <Button
            onClick={(e) => {
              // Safari doesn't focus a button on click, and the dialog can only
              // give focus back to something that had it.
              e.currentTarget.focus();
              setCreateOpen(true);
            }}
          >
            Create user
          </Button>
        </header>

        <section
          ref={listRef}
          tabIndex={-1}
          aria-label="User list"
          aria-busy={list.loading}
          className="mt-8 focus:outline-none"
        >
          {list.error && (
            <ListError
              title={users ? 'Couldn’t update this list' : 'Couldn’t load the users'}
              message={list.error.message}
              busy={list.loading}
              onRetry={() => void list.retry()}
            />
          )}
          {users === null ? (
            !list.error && <ListLoading />
          ) : (
            <ul className="border-t border-rule">
              {users.map((u) => {
                const isSelf = u.id === currentUser?.id;
                return (
                  <li
                    key={u.id}
                    className="border-b border-rule py-3 lg:flex lg:items-center lg:gap-4"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-base font-medium text-ink sm:text-sm">
                        {u.email}
                        {isSelf && <span className="font-normal text-ink-muted"> (you)</span>}
                      </div>
                      <div className="mt-1 text-[13px] text-ink-soft">
                        {u.disabledAt ? (
                          <span className="font-medium text-amber-soft">Disabled</span>
                        ) : (
                          'Active'
                        )}
                        {u.role === 'superuser' && ' · Admin'} · {u.timezone}
                      </div>
                    </div>
                    <div className="-ml-4 mt-1 flex flex-wrap lg:ml-0 lg:mt-0">
                      {/* You can't disable or delete yourself, so those aren't offered. */}
                      {u.disabledAt ? (
                        <Button variant="ghost" onClick={() => void handleEnable(u)}>
                          Enable
                        </Button>
                      ) : (
                        !isSelf && (
                          <Button
                            variant="ghost"
                            onClick={() => setAsk({ action: 'disable', user: u })}
                          >
                            Disable
                          </Button>
                        )
                      )}
                      <Button
                        variant="ghost"
                        onClick={() => setAsk({ action: 'reset', user: u })}
                      >
                        Reset password
                      </Button>
                      {!isSelf && (
                        <Button
                          variant="ghost"
                          onClick={() => setAsk({ action: 'delete', user: u })}
                        >
                          Delete
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </main>

      {ask && (
        <ConfirmModal
          title={ASK_COPY[ask.action].title}
          confirmLabel={ASK_COPY[ask.action].confirm}
          fallbackFocus={listRef}
          onClose={() => setAsk(null)}
          onConfirm={() => handleConfirm(ask)}
        >
          <p className="break-words font-medium text-ink">{ask.user.email}</p>
          <p>{ASK_COPY[ask.action].body}</p>
        </ConfirmModal>
      )}

      <CreateUserModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(revealed) => {
          setCreateOpen(false);
          setReveal(revealed);
          void reload();
        }}
      />

      <InviteLinkModal reveal={reveal} onClose={() => setReveal(null)} />
    </>
  );
}

function CreateUserModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (revealed: NonNullable<Reveal>) => void;
}) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'user' | 'superuser'>('user');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await usersApi.create({ email, role });
      onCreated({
        email: r.user.email,
        url: r.invite.url,
        expiresAt: r.invite.expiresAt,
      });
      setEmail('');
      setRole('user');
    } catch (err) {
      pushToast({
        message: err instanceof ApiError ? err.message : 'Failed to create user',
        level: 'error',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} busy={busy} title="Create user">
      <form onSubmit={submit} className="space-y-5">
        <Field label="Email">
          <Input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </Field>
        <Field label="Role">
          <Select
            value={role}
            onChange={(e) => setRole(e.target.value as 'user' | 'superuser')}
          >
            <option value="user">Normal user</option>
            <option value="superuser">Admin (can also manage users)</option>
          </Select>
        </Field>
        <p className="text-sm text-ink-soft">
          You get a link. Send it to them. With it they choose their own password.
        </p>
        <div className="flex justify-end gap-2 border-t border-rule pt-4">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner /> : 'Create →'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function InviteLinkModal({
  reveal,
  onClose,
}: {
  reveal: Reveal;
  onClose: () => void;
}) {
  const zone = useAuthStore((s) => s.user?.timezone) ?? 'UTC';
  const [copied, setCopied] = useState(false);
  const urlRef = useRef<HTMLElement>(null);

  async function copy() {
    if (!reveal) return;
    try {
      await navigator.clipboard.writeText(reveal.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked or unavailable — select the URL so it can be copied by hand.
      const node = urlRef.current;
      if (!node) return;
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  }

  return (
    <Modal open={!!reveal} onClose={onClose} title="Link to set a password">
      {reveal && (
        <div className="space-y-5">
          <p className="text-sm text-ink-soft">
            Send this link to them, for example on WhatsApp. It works only once. With it they
            choose their own password.
          </p>
          <div>
            <div className="text-[13px] text-ink-muted">For</div>
            <div className="mt-1 break-all font-mono text-sm text-ink">{reveal.email}</div>
          </div>
          <div>
            <div className="text-[13px] text-ink-muted">Link</div>
            <div className="mt-2 flex items-start gap-2">
              <code
                ref={urlRef}
                className="flex-1 select-all break-all border border-rule bg-paper-deep px-3 py-2 font-mono text-[12px] leading-relaxed text-ink"
              >
                {reveal.url}
              </code>
              <Button type="button" variant="secondary" onClick={copy}>
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <p className="mt-2 text-[13px] text-ink-muted">
              Works until {formatFriendly(reveal.expiresAt, zone)} ({zone}).
            </p>
          </div>
          <div className="flex justify-end border-t border-rule pt-4">
            <Button type="button" onClick={onClose}>
              I&apos;ve sent it
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
