import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import * as contactsApi from '../api/contacts';
import type { Recipient } from '../lib/attempt';
import { errorText } from '../lib/error-text';
import { LABEL } from '../lib/field-styles';
import { guessE164 } from '../lib/phone';
import type { Contact } from '../lib/types';
import { Button } from './ui/Button';
import { Input } from './ui/Input';

type Props = {
  value: Recipient | null;
  onChange: (c: Recipient | null) => void;
  /** Open on focus with nothing typed. Off when a recent list is already shown. */
  browseOnFocus: boolean;
  /** Lets the form move focus here once a recipient is picked. */
  changeButtonId: string;
};

type Result = { query: string; contacts: Contact[]; failed: boolean };

// Empty search box: offer the recent list rather than a blind
// alphabetical slice. Falls back to the alphabetical list when the user has
// no interaction history yet (and when /recent is unavailable).
async function fetchOptions(search: string): Promise<Contact[]> {
  if (search) {
    // A whole number, however it was typed, is looked for as it is stored.
    const r = await contactsApi.list({ search: guessE164(search) ?? search, limit: 20 });
    return r.contacts;
  }
  const recent = await contactsApi.recent(20).catch(() => null);
  if (recent && recent.contacts.length > 0) return recent.contacts;
  const r = await contactsApi.list({ limit: 20 });
  return r.contacts;
}

export function ContactPicker({ value, onChange, browseOnFocus, changeButtonId }: Props) {
  const id = useId();
  const [input, setInput] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  // Set when WhatsApp said the number just added has no account.
  const [notOnWhatsapp, setNotOnWhatsapp] = useState<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The empty-search branch chains up to two requests (recent → list fallback),
  // so a stale response can outlive a newer one. Only the latest query wins.
  const seqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    [],
  );

  // Adding a number takes seconds. Someone else picked meanwhile, or the page left,
  // and it must not become the recipient any more.
  const addRef = useRef(0);
  const jid = value?.jid;
  useEffect(
    () => () => {
      addRef.current += 1;
    },
    [jid],
  );

  // Close the dropdown on pointerdown outside the container. Replaces a
  // blur-based close that raced touch events on iOS Safari — blur would
  // fire before the option's onClick could register, unmounting the
  // dropdown and re-opening it on refocus.
  useEffect(() => {
    if (!open) return;
    function onDocPointerDown(e: PointerEvent) {
      const el = containerRef.current;
      if (!el) return;
      if (!el.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', onDocPointerDown);
    return () => document.removeEventListener('pointerdown', onDocPointerDown);
  }, [open]);

  const query = input.trim();
  const settled = result !== null && result.query === query;
  const options = result?.contacts ?? [];
  const failed = settled && result.failed;
  const number = guessE164(query);
  const offerNumber = number !== null && result !== null && !result.failed && options.length === 0;
  const showPopup = open && !offerNumber && (query !== '' || browseOnFocus || result !== null);
  const showOptions = showPopup && options.length > 0;
  const optionId = (i: number) => `${id}-option-${i}`;

  function search(q: string, delay = 200) {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const seq = ++seqRef.current;
    debounceRef.current = setTimeout(() => {
      fetchOptions(q)
        .then((contacts) => ({ query: q, contacts, failed: false }))
        .catch(() => ({ query: q, contacts: [], failed: true }))
        .then((r) => {
          if (seq !== seqRef.current) return;
          setResult(r);
          // Enter takes the best match, but only once something was typed.
          setActive(q && r.contacts.length > 0 ? 0 : -1);
        });
    }, delay);
  }

  function openList() {
    setOpen(true);
    if (!settled) search(query, 0);
  }

  function handleInput(v: string) {
    setInput(v);
    setAddError(null);
    setActive(-1);
    const q = v.trim();
    if (!q && !browseOnFocus) {
      // Back to the recent list below.
      seqRef.current += 1;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setResult(null);
      setOpen(false);
      return;
    }
    setOpen(true);
    search(q);
  }

  function select(c: Recipient) {
    seqRef.current += 1;
    setInput('');
    setResult(null);
    setActive(-1);
    setOpen(false);
    setNewName('');
    setAddError(null);
    onChange({ jid: c.jid, displayName: c.displayName, phone: c.phone });
  }

  async function addNumber() {
    if (!number || adding || !settled) return;
    const mine = (addRef.current += 1);
    setAdding(true);
    setAddError(null);
    try {
      // The number on the button, so what was agreed to is what is saved.
      const created = await contactsApi.create({
        phone: number,
        displayName: newName.trim() || number,
      });
      if (mine !== addRef.current) return;
      setNotOnWhatsapp(created.verifiedOnWhatsapp === false ? created.jid : null);
      select(created);
    } catch (err) {
      if (mine === addRef.current) setAddError(errorText(err));
    } finally {
      setAdding(false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    // Enter that confirms an IME composition is not ours.
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      if (!showPopup) return;
      e.preventDefault();
      setOpen(false);
      setActive(-1);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (offerNumber) return;
      e.preventDefault();
      if (!showPopup) {
        openList();
        return;
      }
      if (!settled || options.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next =
        active < 0
          ? step === 1
            ? 0
            : options.length - 1
          : (active + step + options.length) % options.length;
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      // Never submits the form from here.
      e.preventDefault();
      if (offerNumber) {
        void addNumber();
        return;
      }
      const c = showOptions && settled ? options[active] : undefined;
      if (c) select(c);
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  }

  if (value) {
    return (
      <div>
        <div className={LABEL}>To</div>
        <div
          role="group"
          aria-label="Recipient"
          className="flex items-center justify-between gap-3 rounded-sm border border-rule-field bg-paper-raised pl-3"
        >
          <div className="min-w-0 py-2">
            <div className="truncate text-sm font-medium text-ink">{value.displayName}</div>
            {value.displayName !== value.phone && (
              <div className="truncate font-mono text-[12px] text-ink-muted">{value.phone}</div>
            )}
          </div>
          <button
            id={changeButtonId}
            type="button"
            onClick={() => {
              onChange(null);
              setTimeout(() => inputRef.current?.focus(), 0);
            }}
            className="min-h-[44px] shrink-0 px-3 text-[13px] text-ink underline underline-offset-4"
            aria-label="Change recipient"
          >
            Change
          </button>
        </div>
        {notOnWhatsapp === value.jid && (
          <p role="alert" className="mt-1.5 text-[13px] text-accent-warm">
            This number is not on WhatsApp. Check it before you schedule.
          </p>
        )}
      </div>
    );
  }

  let status = '';
  if (offerNumber) status = `No contact has this number. You can send to ${number}.`;
  else if (showPopup && !settled) status = 'Searching…';
  else if (showPopup && failed) status = "Couldn't search your contacts.";
  else if (showPopup && options.length === 0) {
    status = query
      ? 'No matches. To message someone new, type their full phone number.'
      : 'No contacts yet. Type a phone number to start.';
  } else if (showOptions) {
    status = `${options.length} ${options.length === 1 ? 'contact' : 'contacts'} found.`;
  }

  return (
    <div ref={containerRef}>
      <label htmlFor={`${id}-input`} className={LABEL}>
        To
      </label>
      <div className="relative">
        <Input
          ref={inputRef}
          id={`${id}-input`}
          type="text"
          role="combobox"
          placeholder="Name or phone number"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={input}
          maxLength={contactsApi.MAX_SEARCH}
          disabled={adding}
          onFocus={() => {
            if (query || browseOnFocus) openList();
          }}
          onClick={() => {
            if (!open && (query || browseOnFocus)) openList();
          }}
          onChange={(e) => handleInput(e.target.value)}
          onKeyDown={onKeyDown}
          aria-autocomplete="list"
          aria-expanded={showOptions}
          aria-controls={showOptions ? `${id}-list` : undefined}
          aria-activedescendant={showOptions && active >= 0 ? optionId(active) : undefined}
        />
        {/* Always mounted: a live region that arrives with its text is not read out. */}
        <span role="status" className="sr-only">
          {status}
        </span>
        {showPopup && (
          <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-sm border border-rule-field bg-paper-raised shadow-hairline">
            {showOptions ? (
              <ul id={`${id}-list`} role="listbox" aria-label="Contacts">
                {options.map((c, i) => (
                  <li
                    key={c.id}
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === active}
                    // Keeps focus, and the phone keyboard, on the input.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => select(c)}
                    className={`min-h-[44px] cursor-pointer border-b border-rule/60 px-3 py-2 last:border-b-0 hover:bg-paper-deep ${
                      i === active ? 'bg-paper-deep' : ''
                    }`}
                  >
                    <div className="truncate text-sm font-medium text-ink">{c.displayName}</div>
                    {c.displayName !== c.phone && (
                      <div className="font-mono text-[12px] text-ink-muted">{c.phone}</div>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div
                className={`flex items-center justify-between gap-3 px-3 py-3 text-sm ${
                  failed ? 'text-accent-warm' : 'text-ink-muted'
                }`}
              >
                <span aria-hidden="true">{status}</span>
                {failed && (
                  <button
                    type="button"
                    onClick={() => {
                      setResult(null);
                      search(query, 0);
                      inputRef.current?.focus();
                    }}
                    className="min-h-[44px] shrink-0 text-[13px] text-ink underline underline-offset-4"
                  >
                    Try again
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {offerNumber && (
        <div className="mt-2 space-y-3 border border-rule-field bg-paper-raised p-3">
          <div>
            <label htmlFor={`${id}-name`} className={LABEL}>
              Name <span className="font-normal text-ink-muted">(optional)</span>
            </label>
            <Input
              id={`${id}-name`}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                e.preventDefault();
                void addNumber();
              }}
              maxLength={120}
              autoComplete="off"
              disabled={adding}
            />
          </div>
          <Button
            variant="secondary"
            className="w-full"
            disabled={adding || !settled}
            onClick={() => void addNumber()}
          >
            {adding ? 'Checking the number…' : `Send to ${number}`}
          </Button>
          <p className="text-[12px] text-ink-muted">
            Promitto saves it to your contacts. For a number outside Indonesia, start with + and the
            country code.
          </p>
        </div>
      )}
      {addError && (
        <p role="alert" className="mt-1.5 text-[13px] text-accent-warm">
          {addError}
        </p>
      )}
    </div>
  );
}
