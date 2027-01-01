import { useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { chip, LABEL } from '../lib/field-styles';
import {
  clock,
  phoneKind,
  spacedPhone,
  spellCode,
  timeLeftNotice,
  type PhoneKind,
} from '../lib/link-code';
import { guessE164 } from '../lib/phone';
import { Button } from './ui/Button';
import { Input } from './ui/Input';

const PROSE = 'text-sm leading-relaxed text-ink-soft';

/** Ask for the number the code is for. */
export function NumberForm({
  phone,
  onChange,
  onSubmit,
  submitLabel,
}: {
  phone: string;
  onChange: (phone: string) => void;
  onSubmit: () => void;
  submitLabel: string;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const guess = guessE164(phone);

  function submit(e: FormEvent) {
    e.preventDefault();
    // Whether it is a real number is up to the server.
    if (phone.trim()) onSubmit();
    else inputRef.current?.focus();
  }

  return (
    <form onSubmit={submit} className="max-w-sm">
      <label htmlFor={id} className={LABEL}>
        Your WhatsApp number
      </label>
      <Input
        ref={inputRef}
        id={id}
        type="tel"
        autoComplete="tel"
        placeholder="0812 3456 7890"
        maxLength={40}
        value={phone}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={`${id}-hint`}
      />
      <p id={`${id}-hint`} className="mt-1.5 text-[13px] text-ink-muted">
        {guess ? (
          <>
            The code will be for{' '}
            <span className="whitespace-nowrap font-mono text-ink">{spacedPhone(guess)}</span>
          </>
        ) : (
          'Outside Indonesia, start with + and the country code.'
        )}
      </p>
      <Button type="submit" className="mt-4 w-full sm:w-auto">
        {submitLabel}
      </Button>
    </form>
  );
}

/** The code, how long it still works, and where to type it. */
export function CodeToType({
  code,
  phone,
  secondsLeft,
  headingRef,
}: {
  code: string;
  phone: string;
  secondsLeft: number;
  headingRef: RefObject<HTMLHeadingElement>;
}) {
  const codeRef = useRef<HTMLParagraphElement>(null);
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied('yes');
      setTimeout(() => setCopied(null), 2_000);
    } catch {
      // Blocked, or not available over plain http: select it for them instead.
      setCopied('no');
      if (codeRef.current) window.getSelection()?.selectAllChildren(codeRef.current);
    }
  }

  return (
    <div>
      <h2 ref={headingRef} tabIndex={-1} className="text-base font-medium outline-none">
        Type this code into WhatsApp
      </h2>
      <p className={PROSE}>
        On the phone with{' '}
        <span className="whitespace-nowrap font-mono text-ink">{spacedPhone(phone)}</span>
      </p>

      <div className="ledger-card mt-4 px-4 py-5 text-center">
        <p className="sr-only">Your code: {spellCode(code)}</p>
        <p
          ref={codeRef}
          aria-hidden="true"
          className="select-all whitespace-nowrap font-mono text-[34px] leading-tight tracking-[0.06em] text-ink sm:text-[44px]"
        >
          {/* The dash only helps reading: WhatsApp's own field doesn't take one. */}
          {code.slice(0, 4)}
          <span className="select-none">-</span>
          {code.slice(4)}
        </p>
        <p className="mt-2 text-[13px] text-ink-soft">
          Works for another <span className="tabular-nums">{clock(secondsLeft)}</span>
        </p>
        <Button className="mt-4 w-full sm:w-auto" onClick={() => void copy()}>
          {copied === 'yes' ? 'Copied' : 'Copy code'}
        </Button>
        <p role="status" className={copied === 'no' ? 'mt-2 text-[13px] text-ink-soft' : 'sr-only'}>
          {copied === 'yes' && 'Copied'}
          {copied === 'no' && "Couldn't copy it. Type it over, or copy the selected text."}
        </p>
        <p role="status" className="sr-only">
          {timeLeftNotice(secondsLeft)}
        </p>
      </div>

      <Steps />
    </div>
  );
}

const Menu = ({ children }: { children: ReactNode }) => (
  <strong className="font-medium text-ink">{children}</strong>
);

// WhatsApp's names for these, from its help page on linking with a phone number
// (faq.whatsapp.com/1324084875126592). iPhones have "You" where "Settings" was
// since March 2026.
const FIRST_STEPS: Record<PhoneKind, ReactNode> = {
  android: (
    <>
      Open WhatsApp and tap the <Menu>three dots</Menu> at the top right.
    </>
  ),
  iphone: (
    <>
      Open WhatsApp and tap <Menu>You</Menu> at the bottom right. Older versions call it{' '}
      <Menu>Settings</Menu>.
    </>
  ),
};

function Steps() {
  const [kind, setKind] = useState(phoneKind);
  return (
    <div className="mt-6">
      <div role="group" aria-label="Which phone WhatsApp is on" className="flex gap-2">
        {(['android', 'iphone'] as const).map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={k === kind}
            onClick={() => setKind(k)}
            className={`${chip(k === kind)} px-4`}
          >
            {k === 'android' ? 'Android' : 'iPhone'}
          </button>
        ))}
      </div>
      <ol className={`mt-4 list-decimal space-y-2 pl-5 marker:text-ink-muted ${PROSE}`}>
        <li>{FIRST_STEPS[kind]}</li>
        <li>
          Tap <Menu>Linked devices</Menu>, then <Menu>Link a device</Menu>.
        </li>
        <li>
          Don't scan anything. Tap <Menu>Link with phone number instead</Menu> at the bottom.
        </li>
        <li>Type the code from above.</li>
      </ol>
      <p className={`mt-4 ${PROSE}`}>
        WhatsApp may also send a notification asking for the code. You can tap that instead. If it
        mentions a device called Chrome (Mac OS), that's Promitto.
      </p>
    </div>
  );
}
