import { useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import * as contactsApi from '../api/contacts';
import { Button } from '../components/ui/Button';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { Field } from '../components/ui/Field';
import { Input } from '../components/ui/Input';
import { ListEmpty, ListError, ListLoading, ShowMore } from '../components/ui/ListParts';
import { Modal } from '../components/ui/Modal';
import { useDebounced } from '../hooks/useDebounced';
import { useList, type Page } from '../hooks/useList';
import { useStartMessage } from '../hooks/useStartMessage';
import { cn } from '../lib/cn';
import { guessE164 } from '../lib/phone';
import type { Contact } from '../lib/types';
import { useComposeStore } from '../stores/compose';
import { useContactsStore } from '../stores/contacts';
import { useUiStore } from '../stores/ui';

type Meta = { total: number };

/** The home screen keeps its recent contacts, and the draft whom it is for. */
function updateElsewhere(renamed?: Contact): void {
  void useContactsStore.getState().load();
  const { recipient, setRecipient } = useComposeStore.getState();
  if (renamed && recipient?.jid === renamed.jid) {
    setRecipient({ ...recipient, displayName: renamed.displayName });
  }
}

async function fetchPage(
  _scope: string,
  search: string,
  prev: Page<Contact, Meta> | null,
  limit: number,
): Promise<Page<Contact, Meta>> {
  const offset = prev?.items.length ?? 0;
  const r = await contactsApi.list({ search, limit, offset });
  return {
    items: r.contacts,
    hasMore: r.contacts.length > 0 && offset + r.contacts.length < r.total,
    meta: { total: r.total },
  };
}

export function Contacts() {
  const pushToast = useUiStore((s) => s.pushToast);
  const startMessage = useStartMessage();

  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const list = useList(fetchPage, '', query);
  const { items } = list;
  const total = list.meta?.total ?? 0;

  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<Contact | null>(null);
  const listRef = useRef<HTMLElement>(null);

  const noun = list.itemsQuery
    ? total === 1
      ? 'match'
      : 'matches'
    : total === 1
      ? 'contact'
      : 'contacts';

  return (
    <>
      <main className="mx-auto max-w-5xl px-6 pb-24 pt-10">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-4xl italic leading-none text-ink">Contacts</h1>
            <p className="mt-3 text-sm text-ink-soft">
              From WhatsApp, plus anyone you add yourself.
            </p>
          </div>
          <Button
            variant="secondary"
            onClick={(e) => {
              e.currentTarget.focus(); // Safari: see Admin.tsx
              setAdding(true);
            }}
          >
            Add contact
          </Button>
        </header>

        <section
          ref={listRef}
          tabIndex={-1}
          aria-label="Contact list"
          aria-busy={list.loading}
          className="mt-8 focus:outline-none"
        >
          <Input
            type="search"
            aria-label="Search contacts"
            placeholder="Name or number"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={contactsApi.MAX_SEARCH}
            className="max-w-sm"
          />
          <p role="status" className="min-h-[28px] pt-2 text-[13px] text-ink-muted">
            {items && list.loading && list.itemsQuery !== query
              ? 'Searching…'
              : items && items.length > 0
                ? list.hasMore
                  ? `Showing ${items.length} of ${total} ${noun}`
                  : `${total} ${noun}`
                : ''}
          </p>

          {list.error && (
            <ListError
              title={items ? 'Couldn’t update this list' : 'Couldn’t load your contacts'}
              message={list.error.message}
              busy={list.loading || list.loadingMore}
              onRetry={() => void list.retry()}
            />
          )}

          {items === null ? (
            !list.error && <ListLoading />
          ) : items.length === 0 ? (
            !list.error &&
            (list.itemsQuery ? (
              <ListEmpty title={`No contacts match “${list.itemsQuery}”`} />
            ) : (
              <ListEmpty title="No contacts yet">
                Add one, or connect WhatsApp to bring yours in.
              </ListEmpty>
            ))
          ) : (
            <>
              <ul className="mt-2 border-t border-rule">
                {items.map((c) => (
                  <ContactRow
                    key={c.id}
                    c={c}
                    onMessage={() =>
                      startMessage({ jid: c.jid, displayName: c.displayName, phone: c.phone })
                    }
                    onDelete={() => setDeleting(c)}
                    onRenamed={(updated) => {
                      list.setItems((rows) => rows.map((r) => (r.id === c.id ? updated : r)));
                      updateElsewhere(updated);
                    }}
                  />
                ))}
              </ul>
              {list.hasMore && (
                <ShowMore busy={list.loadingMore} onClick={() => void list.loadMore()} />
              )}
            </>
          )}
        </section>
      </main>

      {adding && (
        <AddContactModal
          onClose={() => setAdding(false)}
          onAdded={(c) => {
            setAdding(false);
            pushToast(
              c.verifiedOnWhatsapp === true
                ? { message: `Added ${c.displayName}`, level: 'success' }
                : c.verifiedOnWhatsapp === false
                  ? {
                      message: `Added ${c.displayName}, but that number isn’t on WhatsApp`,
                      level: 'error',
                    }
                  : {
                      message: `Added ${c.displayName}. Couldn’t check if they’re on WhatsApp.`,
                      level: 'info',
                    },
            );
            void list.reload();
          }}
        />
      )}

      {deleting && (
        <ConfirmModal
          title="Delete this contact?"
          confirmLabel="Delete contact"
          cancelLabel="Keep it"
          fallbackFocus={listRef}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const { id } = deleting;
            await contactsApi.remove(id);
            // Only the row goes: a reload would drop back to the first page.
            list.setItems((rows) => rows.filter((r) => r.id !== id));
            list.setMeta((m) => m && { total: m.total - 1 });
            updateElsewhere();
          }}
        >
          <p className="break-words">
            <span className="font-medium text-ink">{deleting.displayName}</span>,{' '}
            {deleting.phone}
          </p>
          <p>Messages already scheduled to them will still be sent.</p>
        </ConfirmModal>
      )}
    </>
  );
}

function ContactRow({
  c,
  onMessage,
  onDelete,
  onRenamed,
}: {
  c: Contact;
  onMessage: () => void;
  onDelete: () => void;
  onRenamed: (updated: Contact) => void;
}) {
  // Phones only: from `sm` up there is room to show every action.
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const renameRef = useRef<HTMLButtonElement>(null);

  function stopRenaming() {
    setRenaming(false);
    setTimeout(() => renameRef.current?.focus(), 0);
  }

  if (renaming) {
    return (
      <li className="border-b border-rule py-3">
        <RenameForm
          c={c}
          onCancel={stopRenaming}
          onRenamed={(updated) => {
            onRenamed(updated);
            stopRenaming();
          }}
        />
      </li>
    );
  }

  return (
    <li className="flex flex-wrap items-center gap-x-2 border-b border-rule py-2">
      <div className="min-w-0 flex-1 py-1">
        <div className="break-words text-base font-medium text-ink sm:text-sm">
          {c.displayName}
        </div>
        {c.displayName !== c.phone && (
          <div className="font-mono text-[13px] text-ink-soft">{c.phone}</div>
        )}
        {c.verifiedOnWhatsapp === false && (
          <div className="text-[13px] text-accent-warm">Not on WhatsApp</div>
        )}
      </div>
      <Button variant="secondary" onClick={onMessage} aria-label={`Message ${c.displayName}`}>
        Message
      </Button>
      <Button
        variant="ghost"
        aria-label={`More for ${c.displayName}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="w-11 px-0 sm:hidden"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="h-5 w-5">
          <path d="M5 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM19 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z" />
        </svg>
      </Button>
      <div className={cn('w-full justify-end sm:flex sm:w-auto', open ? 'flex' : 'hidden')}>
        <Button ref={renameRef} variant="ghost" onClick={() => setRenaming(true)}>
          Rename
        </Button>
        <Button variant="ghost" onClick={onDelete}>
          Delete
        </Button>
      </div>
    </li>
  );
}

function RenameForm({
  c,
  onCancel,
  onRenamed,
}: {
  c: Contact;
  onCancel: () => void;
  onRenamed: (updated: Contact) => void;
}) {
  const [name, setName] = useState(c.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      onRenamed(await contactsApi.rename(c.id, name.trim()));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Couldn’t rename. Check your connection.');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <Input
        autoFocus
        aria-label={`New name for ${c.displayName}`}
        value={name}
        maxLength={120}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
        }}
        className="sm:max-w-xs"
      />
      <Button type="submit" variant="secondary" disabled={busy || !name.trim()}>
        {busy ? 'Saving…' : 'Save'}
      </Button>
      <Button variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      {error && (
        <p role="alert" className="w-full text-[13px] text-accent-warm">
          {error}
        </p>
      )}
    </form>
  );
}

function AddContactModal({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (c: Contact) => void;
}) {
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) {
      setError('Enter a name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onAdded(
        await contactsApi.create({ phone: guessE164(phone) ?? phone, displayName: name.trim() }),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Couldn’t add. Check your connection.');
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} busy={busy} title="Add contact">
      <form onSubmit={submit} className="space-y-5">
        <Field label="Phone">
          <Input
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            required
            maxLength={40}
            placeholder="0812… or +62812…"
          />
        </Field>
        <Field label="Name">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
          />
        </Field>
        {error && (
          <p role="alert" className="text-sm text-accent-warm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Checking the number…' : 'Add'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
